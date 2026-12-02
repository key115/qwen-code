/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen review save-artifact` サブコマンドの実装。
// /review スキルの最終段（SKILL.md の手順8）で、正規化済みの指摘 JSON（findings）、
// compose-review が生成した判定 JSON（composed verdict）、既に書き出した Markdown レポートの 3 つを
// 検証して束ね、`.qwen/reviews/` 配下にバージョン付き（schemaVersion: 1）の永続 JSON 文書として保存する。
// 登録元は packages/cli/src/commands/review.ts の `.command(saveArtifactCommand)`。
// 保存した文書は Web Shell の readWorkspaceFile などから、ワークスペースルート相対のパスで参照される。
// 入力はディスク上のファイル（別プロセスが書いたもの）なので、各フィールドを「許可リスト方式」で
// 1 つずつ形式検査し、未知のフィールドは成果物に持ち込まない設計になっている。
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import {
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
  toNamespacedPath,
} from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { CommandModule } from 'yargs';
import {
  ingestFixedFindings,
  type ComposeReviewResult,
  type FixedFinding,
  type ReviewEvent,
} from './compose-review.js';
import {
  buildReport,
  type FindingsReport,
  validateFindings,
} from './findings.js';
import { EFFORT_LEVELS, type ReviewEffort } from './parse-args.js';
import { REVIEWS_DIR } from './lib/paths.js';
import { isSameFile } from './lib/same-file.js';
import { volumeOf } from './lib/ledger.js';
import {
  LAND_WITH_RESIDUAL_RISK,
  RECOMMENDATION_CODES,
  type ConvergenceAssessment,
  type Recommendation,
} from './lib/convergence.js';
import { writeStderrLine, writeStdoutLine } from '../../utils/stdioHelpers.js';

// 【補足】PersistedVerdict は「ディスクに永続化する判定」の型。
// compose-review の ComposeReviewResult から、実行中にしか意味のないフィールドを
// Omit<T, K>（T から K のキーを除いた型を作る TypeScript のユーティリティ型）で除き、
// 一部を任意（`?:`）に再定義している。Java でいえば DTO から一時フィールドを外した永続用クラスに近い。
interface PersistedVerdict
  extends Omit<
    ComposeReviewResult,
    | 'postedInline'
    | 'postedFresh'
    | 'prevPostedInline'
    | 'fixedFindings'
    // Submit-time stamp inputs, live-only: the validator neither reads
    // nor writes them, so carrying them here would advertise fields no
    // artifact contains (the `prevPostedInline` precedent).
    // 投稿時のスタンプ用入力は実行中だけ使う。
    // バリデーターは読み書きしないので、型に含めれば成果物に存在しないフィールドを約束してしまう。
    // prevPostedInline と同じ扱い。
    | 'draftedIds'
    | 'mintedIds'
    // Submit-time gate input, live-only for the same reason: the
    // contradiction gate consumes the reroute entries in the same pass
    // that composed them, and the indices already persist.
    // 同じ理由で投稿時の判定入力は実行中に限る。
    // 矛盾を調べる処理は振り分け直した項目を生成時と同じ処理中に使い、インデックスはすでに保存される。
    | 'floorEnforcedEntries'
    // The clause-less body variant is the same live-only input.
    // インライン節を除いた本文の版（bodyWithoutInlineClause）も同じく実行中だけ使う入力。
    | 'bodyWithoutInlineClause'
  > {
  verdictLine: string;
  /**
   * Optional HERE, required on the composed result it is otherwise a copy
   * of: a live compose always knows how many comments the round posts, but
   * an artifact read back from disk may have been written before the field
   * existed. Absence is preserved rather than defaulted — see the validator.
   *
   * `prevPostedInline` is omitted from this type entirely rather than
   * inherited: the validator neither reads nor writes it, so carrying it
   * here would advertise a field no artifact contains and license a
   * consumer into an always-undefined branch. The two-round window stays
   * recoverable from the marker chain inside `body`.
   *
   * `residualRisk` is NOT omitted, and for the reason its sibling
   * `convergence` is not: the artifact is where a trimmed round's record
   * lives. Not the same rank, though — `convergence` is rank 0 and sheds
   * before everything, while this one is rank 2 and yields after the fold
   * and the deferral display. What they share is that both CAN go, and the
   * body is then not a copy of either. "The advisory rides the persisted body" is true of every round
   * except the ones that most need the durable copy — a maintainer reading
   * `.qwen/reviews` to make the `land-with-residual-risk` call would find a
   * "did not fit" breadcrumb and no facts. The validator carries and
   * shape-checks it below, so the type advertises nothing the artifact does
   * not hold.
   */
  // ここでは任意だが、コピー元の生成結果では必須。
  // 稼働中の生成処理は投稿件数を知っていても、ディスクから読む成果物はフィールド導入前のものかもしれないため、欠落時に値を補わない。
  // prevPostedInline はバリデーターが一切読み書きせず、型にあれば常に undefined の分岐を利用者に書かせるので除く。
  // 2ラウンド分の情報は body 内のマーカー列から復元できる。
  // 一方、短縮されたラウンドの記録は成果物に残るので、residualRisk は convergence と同じ理由で除かない。
  // ただし順位は異なり、convergence は順位0で最初に消え、residualRisk は順位2で折りたたみと保留表示の後に消える。
  // 共通点はどちらも本文から削られ得ることで、その場合本文はどちらの写しにもならない。
  // 「注意書きは永続化された本文に載る」は、永続コピーを最も必要とするラウンド以外では正しいが、
  // そのラウンドでは保守者が .qwen/reviews を読んで land-with-residual-risk を判断しようとしても「収まらなかった」という印しか残らず事実が見つからない。
  // そこでバリデーターが下で値を引き継いで形を検査し、型が成果物に無いものを約束しないようにしている。
  postedInline?: number;
  /**
   * Optional for the same reason as its sibling, and for one more: an
   * artifact written before the convergence trend measured NEW findings
   * carries only the total. Absence is preserved rather than defaulted —
   * a round that recorded no fresh count is not a round that produced none.
   */
  // 関連フィールドと同様に任意。
  // 加えて、収束傾向で新規指摘を計測する前の成果物は合計しか持たない。
  // 新規件数を記録しなかった場合とゼロだった場合を区別し、欠落を保持する。
  postedFresh?: number;
  /**
   * Optional for the same reason as its siblings: an artifact written
   * before the thread lifecycle shipped carries no fixed rulings. Absence
   * is preserved rather than defaulted to `[]` — "no rulings recorded" is
   * not "recorded: none".
   */
  // 関連フィールドと同様に任意。
  // スレッドのライフサイクル導入前の成果物には修正済みの判定を記録していない。
  // 「記録なし」と「記録した結果なし」を区別し、欠落を空配列で補わない。
  fixedFindings?: FixedFinding[];
}

// 【補足】保存する JSON 文書全体の形（バージョン 1）。`schemaVersion: 1` はリテラル型で、
// 値が 1 以外ならコンパイルエラーになる（Java の定数フィールドより強い型レベルの固定）。
// markdownReportPath はワークスペースルートからの相対パス（区切りは常に `/`）。
export interface ReviewArtifactV1 {
  schemaVersion: 1;
  target: string;
  effort: ReviewEffort;
  verdict: PersistedVerdict;
  findings: FindingsReport['findings'];
  counts: FindingsReport['counts'];
  outcomesRecorded: boolean;
  markdownReportPath: string;
}

export interface SavedReviewArtifact {
  /** Absolute path of the written document. */
  // 書き出した文書の絶対パス。
  path: string;
  /**
   * The same path relative to the workspace root. `record_artifact` now
   * accepts the absolute `path` and stores this canonical form itself;
   * keep emitting it so older runtimes and display surfaces can still
   * use the root-relative locator.
   */
  // 同じパスをワークスペースルートからの相対表記にしたもの。
  // 現在の record_artifact は絶対パスの path を受け取って正規形を保存するが、古いランタイムや表示箇所でも相対位置を使えるよう出力を続ける。
  workspacePath: string;
}

// 【補足】CLI フラグ（--findings / --composed / --report / --target / --effort / --out /
// --workspace-root）を yargs がパースした結果の型。yargs はケバブケースのフラグを
// キャメルケース（workspaceRoot）にも展開するため、このフィールド名で受け取れる。
interface SaveArtifactArgs {
  findings: string;
  composed: string;
  report: string;
  target: string;
  effort: ReviewEffort;
  out: string;
  workspaceRoot?: string;
}

// Every path resolves against the main checkout, because the durable output
// and `markdownReportPath` must stay relative to the main project for Web
// Shell's `readWorkspaceFile` to find them. That root arrives as
// `--workspace-root`: the skill passes the main project directory explicitly
// on every run (SKILL.md Step 8), because the root anchors the containment
// checks — `isWithin` and the symlink walk below — and an ambient cwd is only
// as trustworthy as wherever the command happened to run. Cwd is the fallback
// when the flag is absent, right whenever the caller runs from the main
// checkout — in PR worktree mode the worktree-resident inputs arrive as
// absolute paths that still sit under the main project's `.qwen/tmp/`.
//
// This used to prefer `QWEN_CODE_PROJECT_DIR`, believing it named that
// checkout. It never does: the harness exports it as the session-storage
// directory under the runtime base (`Storage.getProjectDir()` — where the
// harness's transcripts live), in every environment. Every measured CI review
// resolved its containment root there, refused its own inputs, and burned
// minutes working around it (DESIGN.md — The artifact root that pointed at
// qwen-home). An ambient variable that is wrong 100% of the time it is
// consulted is not a fallback; it is a trap, so it is not consulted at all.
// Web Shell の readWorkspaceFile が永続出力と markdownReportPath をメインプロジェクトからの相対パスで見つけられるよう、すべてのパスをメインチェックアウト基準で解決する。
// スキルは毎回手順8で --workspace-root にプロジェクトのディレクトリを明示する。
// isWithin とシンボリックリンクの検査の基準なので、たまたま実行した cwd だけに頼らない。
// フラグ省略時の既定は cwd で、メインチェックアウトから実行すれば正しい。
// PR 作業ツリー内の入力はメインプロジェクトの .qwen/tmp/ 配下の絶対パスで届く。
// 以前は QWEN_CODE_PROJECT_DIR がチェックアウトを指すと考えて優先したが、どの環境でも実際はハーネスの実行基盤にあるセッション記録の保存先（Storage.getProjectDir()）。
// 調査した CI レビューはすべてそこを基準にして自身の入力を拒否し、回避に数分費やした。
// 設計資料の qwen-home を指した成果物ルートの項参照。
// 参照するたびに 100% 誤っている環境変数はフォールバックではなく罠なので、一切参照しない。
function workspaceRoot(explicit?: string): string {
  return resolve(explicit ?? process.cwd());
}

// 【補足】child が parent と同じか、その配下にあるかを判定する（パストラバーサル対策の基本検査）。
// relative() の結果が空文字なら同一、`..` で始まる・絶対パス（Windows で別ドライブ）なら外側と判断する。
// `..foo` のような名前を誤検出しないよう、`..` 単独と `..${sep}` 始まりだけを外側とみなしている。
function isWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return (
    rel === '' ||
    (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
  );
}

// 【補足】CLI 引数のパスをルート基準で絶対パス化し、ワークスペース外を指していれば例外にする。
// label はエラーメッセージ用の表示名。
function workspacePath(root: string, value: string, label: string): string {
  const absolute = resolve(root, value);
  if (!isWithin(root, absolute)) {
    throw new Error(
      `${label} must be inside the workspace: ${JSON.stringify(value)}.`,
    );
  }
  return absolute;
}

// 【補足】ルートから対象パスまでの各階層を 1 つずつたどり、途中にシンボリックリンクがあれば拒否する。
// isWithin は文字列上の包含しか見ないため、リンク経由でワークスペース外へ書き込む・読み込む
// 経路（symlink 攻撃）をここで塞ぐ。lstatSync はリンク自体の情報を返す（statSync はリンク先を返す）。
function rejectSymlinkPath(root: string, path: string, label: string): void {
  const rel = relative(root, path);
  let current = root;
  for (const segment of rel.split(sep)) {
    current = join(current, segment);
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) {
      throw new Error(`${label} must not traverse a symbolic link.`);
    }
  }
}

function readText(path: string, label: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    throw new Error(
      `Could not read the ${label} file at ${JSON.stringify(path)}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function readJson(path: string, label: string): unknown {
  const text = readText(path, label);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(
      `The ${label} file at ${JSON.stringify(path)} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

// 【補足】以下 object / string / nonEmptyString / stringArray / event は、`unknown` 型の JSON 値を
// 実行時に検査して具体的な型へ絞り込む小さな検証ヘルパー。TypeScript の型はコンパイル時にしか
// 存在しないため、ディスクから読んだ値は Java のように自動で型チェックされず、こうした手書き検証が必要になる。
// 失敗時は label（例: 'Composed verdict.body'）入りのメッセージで例外を投げる。
function object(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function string(value: unknown, label: string): string {
  if (typeof value !== 'string') {
    throw new Error(`${label} must be a string.`);
  }
  return value;
}

function nonEmptyString(value: unknown, label: string): string {
  const text = string(value, label);
  if (text.trim() === '') {
    throw new Error(`${label} must be a non-empty string.`);
  }
  return text;
}

function stringArray(value: unknown, label: string): string[] {
  if (
    !Array.isArray(value) ||
    value.some((entry) => typeof entry !== 'string')
  ) {
    throw new Error(`${label} must be an array of strings.`);
  }
  return value as string[];
}

function event(value: unknown, label: string): ReviewEvent {
  if (
    value !== 'APPROVE' &&
    value !== 'COMMENT' &&
    value !== 'REQUEST_CHANGES'
  ) {
    throw new Error(`${label} has an unsupported value.`);
  }
  return value;
}

/**
 * A recommendation code, checked against the closed set rather than cast
 * into it. The set is a contract a caller wires actions to, and a cast
 * writes whatever string it was handed into the durable record under a type
 * that says otherwise — the shape every sibling closed vocabulary in this
 * validator refuses.
 */
// 推奨操作のコードは、型へキャストせず、あらかじめ決めた値に含まれることを確認する。
// 呼び出し元が操作を対応付ける契約であり、任意の文字列にその型を付けて永続記録に入れることは、他の列挙値と同様に拒否する。
function recommendationCode(
  value: unknown,
  label: string,
): Recommendation['code'] {
  const code = string(value, label);
  if (!(RECOMMENDATION_CODES as readonly string[]).includes(code)) {
    throw new Error(`${label} must be one of the known recommendation codes.`);
  }
  return code as Recommendation['code'];
}

// 【補足】compose-review の出力 JSON（判定）を検証し、永続化する PersistedVerdict を組み立てる。
// 方針:
//   1. 必須フィールド（event / body / baseEvent / cappedBy など）は形が違えば即例外。
//   2. 後から追加されたフィールドは、古いビルドが書いた JSON でも読めるよう欠落を許す。
//      ただし欠落を「既定値で補う」か「欠落のまま保持する」かはフィールドごとに意味で決めている
//      （deferredCount は 0 で補うが、postedInline は未観測なので undefined のまま、など）。
//   3. 戻り値は入力オブジェクトをそのまま返さず、許可したフィールドだけで新しく組み立てる（許可リスト方式）。
// saveReviewArtifact() から呼ばれる。
function validateVerdict(value: unknown): PersistedVerdict {
  const verdict = object(value, 'Composed verdict');
  const downgradedFrom = verdict['downgradedFrom'];
  if (
    downgradedFrom !== null &&
    downgradedFrom !== 'Approve' &&
    downgradedFrom !== 'Request changes'
  ) {
    throw new Error(
      'Composed verdict.downgradedFrom has an unsupported value.',
    );
  }
  if (typeof verdict['downgraded'] !== 'boolean') {
    throw new Error('Composed verdict.downgraded must be a boolean.');
  }
  const lowSignal = verdict['lowSignal'];
  if (lowSignal !== null) {
    const signal = object(lowSignal, 'Composed verdict.lowSignal');
    for (const key of ['agents', 'srcDiffLines'] as const) {
      if (
        typeof signal[key] !== 'number' ||
        !Number.isInteger(signal[key]) ||
        signal[key] < 0
      ) {
        throw new Error(
          `Composed verdict.lowSignal.${key} must be a non-negative integer.`,
        );
      }
    }
  }
  // Absent or null means zero, not malformed — the same absence semantics
  // compose-review's own `toCount` boundary applies to this field's siblings:
  // a composed JSON written by a build predating the convergence posture
  // carries no deferredCount, and a mid-upgrade save must not fail over a
  // count that only affects display. A PRESENT value of any other wrong
  // shape is refused like every other field here.
  // Same absence semantics as `deferredCount` below: a composed JSON written
  // by a build predating the approach signal carries no field at all, and a
  // mid-upgrade load must not fail over one that only affects display. A
  // PRESENT value of the wrong shape is refused like every other field here.
  // 値がないか null の場合はゼロとして扱い、不正形式とはしない。
  // compose-review の toCount が関連フィールドに使う規則と同じ。
  // 収束判定の導入前に書いた JSON には deferredCount がなく、取り組み方のシグナル導入前の JSON にはそのフィールドがない。
  // 表示にだけ使う値の欠落でアップグレード中の保存や読み込みを失敗させない。
  // 一方、値が存在して形が不正なら他のフィールドと同様に拒否する。
  const approachRaw = verdict['approachSignal'] ?? null;
  if (approachRaw !== null) {
    const signal = object(approachRaw, 'Composed verdict.approachSignal');
    for (const key of ['round', 'src0', 'srcDiffLines'] as const) {
      if (
        typeof signal[key] !== 'number' ||
        !Number.isInteger(signal[key]) ||
        (signal[key] as number) <= 0
      ) {
        throw new Error(
          `Composed verdict.approachSignal.${key} must be a positive integer.`,
        );
      }
    }
    if (typeof signal['growth'] !== 'number' || !(signal['growth'] >= 0)) {
      throw new Error(
        'Composed verdict.approachSignal.growth must be a non-negative number.',
      );
    }
    if (typeof signal['nonConverged'] !== 'boolean') {
      throw new Error(
        'Composed verdict.approachSignal.nonConverged must be a boolean.',
      );
    }
  }
  const deferredCount = verdict['deferredCount'] ?? 0;
  if (
    typeof deferredCount !== 'number' ||
    !Number.isInteger(deferredCount) ||
    deferredCount < 0
  ) {
    throw new Error(
      'Composed verdict.deferredCount must be a non-negative integer.',
    );
  }
  // Same absence semantics as deferredCount, and for the same reason: a
  // composed JSON persisted before floor enforcement existed carries no
  // `floorEnforced`, and it names indices this artifact only re-displays.
  // 下限を強制する機能の前に保存した JSON には floorEnforced がなく、その値は成果物で再表示するインデックスだけを示す。
  // deferredCount と同じ理由で同じ欠落規則を使う。
  const floorEnforced = verdict['floorEnforced'] ?? [];
  if (
    !Array.isArray(floorEnforced) ||
    floorEnforced.some(
      (i) => typeof i !== 'number' || !Number.isInteger(i) || i < 0,
    )
  ) {
    throw new Error(
      'Composed verdict.floorEnforced must be an array of non-negative integers.',
    );
  }
  // Absence is PRESERVED here, not defaulted — the one place this field
  // parts company with its siblings. `deferredCount: 0`, `floorEnforced: []`
  // and an untrimmed `bodyTrim` are all TRUE statements about a round that
  // predates those features: it deferred nothing, enforced nothing, trimmed
  // nothing. But a pre-telemetry round DID post comments, so writing zero
  // would assert a count nobody observed — and a converged round that really
  // posted none becomes indistinguishable from it. That is the same
  // zero-versus-absent conflation this field refuses at every other boundary
  // (the parser, the side-file recovery, the carried `prevPosted`), and
  // `lowSignal` in this very function already persists `null` rather than
  // inventing a default. A PRESENT value of the wrong shape is still refused
  // like every other field.
  // ここは例外的に、値がなければ補わず欠落のままにする。
  // 機能導入前のラウンドの deferredCount はゼロ、floorEnforced は空、bodyTrim は未短縮とするのは事実に合う。
  // 一方、計測前にも実際にコメントを投稿しており、ゼロを入れると未観測の件数を断定し、実際に投稿ゼロで収束した場合と区別できない。
  // パーサー、補助ファイルからの復元、引き継ぐ prevPosted でも同様に区別し、この関数の lowSignal も既定値を作らず null を保持する。
  // 存在する不正な値は引き続き拒否する。
  const rawPosted = verdict['postedInline'];
  const postedAbsent = rawPosted === undefined || rawPosted === null;
  const postedInline = postedAbsent ? undefined : volumeOf(rawPosted);
  if (!postedAbsent && postedInline === undefined) {
    throw new Error(
      'Composed verdict.postedInline must be a non-negative integer.',
    );
  }
  // The convergence paragraph is a clause the overflow ladder can shed —
  // its last rank, so a body that shed it shed every other rank too — and
  // the artifact is where a trimmed round's record lives. Dropped by this
  // allow-list, the durable record of a round whose body shed it held
  // neither copy.
  // 収束を示す段落は容量超過時に削除できる最後の順位で、本文から消えたラウンドでは他の順位の内容もすでに消えている。
  // 短縮後の記録を残すのは成果物なので、この許可リストからも落ちるとどちらのコピーも残らない。
  const rawConvergence = verdict['convergence'];
  let convergence: { en: string; zh: string } | undefined;
  if (rawConvergence !== undefined && rawConvergence !== null) {
    const c = object(rawConvergence, 'Composed verdict.convergence');
    convergence = {
      en: string(c['en'], 'Composed verdict.convergence.en'),
      zh: string(c['zh'], 'Composed verdict.convergence.zh'),
    };
  }
  // The machine-readable half of the observation. Dropped by this
  // allow-list, a caller reading the durable record sees the prose and not
  // the codes it would key on.
  // 観測結果の機械可読な部分。
  // 許可リストから漏れると、永続記録を読む呼び出し元には説明文しか見えず、動作の判定に使うコードが失われる。
  const rawRecs = verdict['recommendations'];
  let recommendations: Recommendation[] | undefined;
  if (rawRecs !== undefined && rawRecs !== null) {
    if (!Array.isArray(rawRecs)) {
      throw new Error('Composed verdict.recommendations must be an array.');
    }
    recommendations = rawRecs.map((entry, i) => {
      const r = object(entry, `Composed verdict.recommendations[${i}]`);
      return {
        code: recommendationCode(
          r['code'],
          `Composed verdict.recommendations[${i}].code`,
        ),
        basis: string(
          r['basis'],
          `Composed verdict.recommendations[${i}].basis`,
        ),
      };
    });
  }
  // Same reasoning as the paragraph above, and more so: this block is the
  // FIRST thing the ladder sheds.
  // 上の段落と同じ理由が、ここでは一層重要。
  // このブロックは容量超過時に最初に削られる。
  const rawHealth = verdict['health'];
  let health: { en: string; zh: string } | undefined;
  if (rawHealth !== undefined && rawHealth !== null) {
    const h = object(rawHealth, 'Composed verdict.health');
    health = {
      en: string(h['en'], 'Composed verdict.health.en'),
      zh: string(h['zh'], 'Composed verdict.health.zh'),
    };
  }
  // The residual-risk advisory, carried for the same reason its sibling
  // paragraph above is: rank 2 sheds before the not-reviewed disclosures, so
  // the rounds that fire it are exactly the long, deep-work-list rounds whose
  // body is most likely to drop it — and the durable record is then the only
  // place the facts survive. Shape-checked rather than passed through: the
  // composed JSON is a file on disk between two processes, and a consumer
  // reading `criticals` off a hand-edited artifact must not read a string.
  // The recommendation is pinned to the ONE code this module issues; a
  // future second recommendation widens this check deliberately rather than
  // arriving unannounced in a durable record.
  // 残存リスクの注意書きを上の段落同様に保持する。
  // 順位2は未レビュー項目の開示より先に削られ、この注意書きが出る長いラウンドでは特に本文から消えやすく、永続記録だけが根拠を残す。
  // 2プロセス間の JSON はディスク上で編集され得るので、criticals などをそのまま渡さず形式を調べる。
  // 推奨操作はこのモジュールが出す1種類に限定し、将来の追加は意図的に検証を拡張して対応する。
  const rawResidualRisk = verdict['residualRisk'];
  let residualRisk: ConvergenceAssessment | undefined;
  if (rawResidualRisk !== undefined && rawResidualRisk !== null) {
    const r = object(rawResidualRisk, 'Composed verdict.residualRisk');
    const shape = string(r['shape'], 'Composed verdict.residualRisk.shape');
    if (shape !== 'persistently-critical') {
      throw new Error(
        "Composed verdict.residualRisk.shape must be 'persistently-critical'.",
      );
    }
    const recommendation = string(
      r['recommendation'],
      'Composed verdict.residualRisk.recommendation',
    );
    if (recommendation !== LAND_WITH_RESIDUAL_RISK) {
      throw new Error(
        `Composed verdict.residualRisk.recommendation must be '${LAND_WITH_RESIDUAL_RISK}'.`,
      );
    }
    // Through the ledger's own volume reader, like every other count that
    // crosses this boundary: the caps are what keep a hand-edited artifact
    // from re-displaying a number no round could have posted.
    // この境界を越える他の件数と同様、台帳自身の件数読取処理を使う。
    // そこで上限を設定するため、手で編集した成果物から実際のラウンドでは投稿し得ない件数を再表示せずに済む。
    const counts: Record<'criticals' | 'fresh' | 'prevFresh', number> = {
      criticals: 0,
      fresh: 0,
      prevFresh: 0,
    };
    for (const key of ['criticals', 'fresh', 'prevFresh'] as const) {
      const n = volumeOf(r[key]);
      if (n === undefined) {
        throw new Error(
          `Composed verdict.residualRisk.${key} must be a non-negative integer.`,
        );
      }
      counts[key] = n;
    }
    // The caveat is a boolean the paragraph turns on, so absence reads as
    // "not disclosed" rather than refusing an artifact written before the
    // field existed — the same absence semantics its numeric siblings get
    // one boundary up.
    // 注意事項の有無は段落を出すか決める真偽値。
    // フィールド導入前の成果物を拒否せず、欠落は「開示なし」とする。
    // 1つ上の境界が関連する数値に適用するのと同じ扱い。
    residualRisk = {
      shape: 'persistently-critical',
      recommendation: LAND_WITH_RESIDUAL_RISK,
      ...counts,
      prevTruncated: r['prevTruncated'] === true,
    };
  }
  // The fresh count reads by the same rules as the total it is part of.
  // 新規件数は、それを含む合計と同じ規則で読み取る。
  const rawFresh = verdict['postedFresh'];
  const freshAbsent = rawFresh === undefined || rawFresh === null;
  const postedFresh = freshAbsent ? undefined : volumeOf(rawFresh);
  if (!freshAbsent && postedFresh === undefined) {
    throw new Error(
      'Composed verdict.postedFresh must be a non-negative integer.',
    );
  }
  // Absent reads as "not recorded", like the sibling counts: a composed
  // file written before the thread lifecycle shipped carries no rulings.
  // A PRESENT value goes through the compose boundary's own shape table —
  // one acceptance for the field, here and at compose time.
  // 関連する件数と同じく、欠落は「未記録」として読む。
  // スレッドのライフサイクル導入前の生成ファイルは判定を持たない。
  // 値があれば生成側の境界と同じ形式表を通し、生成時・再読込時の受理条件を揃える。
  const rawFixed = verdict['fixedFindings'];
  let fixedFindings: FixedFinding[] | undefined;
  if (rawFixed !== undefined && rawFixed !== null) {
    try {
      fixedFindings = ingestFixedFindings(rawFixed);
    } catch {
      throw new Error(
        'Composed verdict.fixedFindings must be an array of ' +
          '`{"id": "R<round>-<n>", "by": "<what fixed it>"}` rulings.',
      );
    }
  }
  // Absent reads as "no trim", the same absence semantics the sibling count
  // gets: a composed file written before the body budget shipped carries no
  // `bodyTrim`, and a mid-upgrade save must not fail over a record of
  // something that did not happen. A PRESENT value of the wrong shape is
  // refused like every other field here.
  // 本文のサイズ制限導入前の生成ファイルには bodyTrim がなく、起きなかった短縮の記録がないことを理由にアップグレード中の保存を失敗させない。
  // 関連する件数と同様に欠落は「短縮なし」、存在する不正な値は拒否する。
  const rawTrim = verdict['bodyTrim'] ?? {
    sections: 0,
    deferralList: false,
    fold: false,
    truncated: false,
  };
  const trim = object(rawTrim, 'Composed verdict.bodyTrim');
  // No per-field tolerance for `fold`: every build that writes a `bodyTrim`
  // at all writes all four fields (`git log -S bodyTrim` is this branch and
  // nothing else), so a present record missing one is malformed, not old.
  // The tolerance that IS owed lives above, on the object: a composed file
  // from a CLI predating the budget carries no `bodyTrim`, and that absence
  // is the truth rather than an error.
  // fold の欠落だけ個別に許すことはしない。
  // bodyTrim を出すすべてのビルドが4フィールドをそろえることは、このブランチの導入履歴でも確認できる。
  // 存在するレコードの一部欠落は古い形式でなく破損。
  // 互換性のために許すのは、容量制限導入前の CLI のファイルでオブジェクト全体が欠落する場合。
  if (
    typeof trim['sections'] !== 'number' ||
    !Number.isInteger(trim['sections']) ||
    trim['sections'] < 0 ||
    typeof trim['deferralList'] !== 'boolean' ||
    typeof trim['fold'] !== 'boolean' ||
    typeof trim['truncated'] !== 'boolean'
  ) {
    throw new Error(
      'Composed verdict.bodyTrim must carry a non-negative integer `sections` and boolean `deferralList` / `fold` / `truncated`.',
    );
  }
  // 【補足】`...(x === undefined ? {} : { x })` はスプレッド構文による条件付きプロパティ追加。
  // undefined のときはキー自体を作らないので、JSON.stringify 後も「欠落」がそのまま保存される。
  return {
    bodyTrim: {
      sections: trim['sections'],
      deferralList: trim['deferralList'],
      fold: trim['fold'],
      truncated: trim['truncated'],
    },
    event: event(verdict['event'], 'Composed verdict.event'),
    body: string(verdict['body'], 'Composed verdict.body'),
    baseEvent: event(verdict['baseEvent'], 'Composed verdict.baseEvent'),
    cappedBy: stringArray(verdict['cappedBy'], 'Composed verdict.cappedBy'),
    downgraded: verdict['downgraded'],
    downgradedFrom,
    remediation: stringArray(
      verdict['remediation'],
      'Composed verdict.remediation',
    ),
    // Absent from verdicts composed before the field existed: nothing was
    // withheld that those could name.
    // フィールド導入前の判定には含まれない。
    // 当時の判定が具体的に挙げられる保留項目はなかった。
    waivedFixes:
      verdict['waivedFixes'] === undefined
        ? []
        : stringArray(verdict['waivedFixes'], 'Composed verdict.waivedFixes'),
    deferredCount,
    floorEnforced: floorEnforced as number[],
    ...(postedInline === undefined ? {} : { postedInline }),
    ...(postedFresh === undefined ? {} : { postedFresh }),
    ...(fixedFindings === undefined ? {} : { fixedFindings }),
    ...(convergence === undefined ? {} : { convergence }),
    ...(recommendations === undefined ? {} : { recommendations }),
    ...(health === undefined ? {} : { health }),
    ...(residualRisk === undefined ? {} : { residualRisk }),
    lowSignal:
      lowSignal === null
        ? null
        : {
            agents: (lowSignal as Record<string, number>)['agents']!,
            srcDiffLines: (lowSignal as Record<string, number>)[
              'srcDiffLines'
            ]!,
          },
    approachSignal:
      approachRaw === null
        ? null
        : {
            round: (approachRaw as Record<string, number>)['round']!,
            src0: (approachRaw as Record<string, number>)['src0']!,
            srcDiffLines: (approachRaw as Record<string, number>)[
              'srcDiffLines'
            ]!,
            growth: (approachRaw as Record<string, number>)['growth']!,
            nonConverged: (approachRaw as Record<string, unknown>)[
              'nonConverged'
            ] as boolean,
          },
    verdictLine: nonEmptyString(
      verdict['verdictLine'],
      'Composed verdict.verdictLine',
    ),
  };
}

// 【補足】指摘レポート JSON の検証。findings 配列を findings.ts の validateFindings/buildReport で
// 正規形に作り直し、渡された counts 等と isDeepStrictEqual（深い構造比較）で完全一致するかを確かめる。
// 件数を手で書き換えた・findings と counts が食い違うといった不整合なレポートの永続化を防ぐ。
function validateFindingsReport(value: unknown): FindingsReport {
  const report = object(value, 'Canonical findings report');
  if (typeof report['outcomesRecorded'] !== 'boolean') {
    throw new Error(
      'Canonical findings report.outcomesRecorded must be a boolean.',
    );
  }
  const canonical = buildReport(validateFindings(report['findings']));
  const supplied: FindingsReport = {
    findings: report['findings'] as FindingsReport['findings'],
    counts: report['counts'] as FindingsReport['counts'],
    outcomesRecorded: report['outcomesRecorded'],
  };
  if (!isDeepStrictEqual(supplied, canonical)) {
    throw new Error(
      'Canonical findings report is malformed or inconsistent with its findings.',
    );
  }
  return supplied;
}

// 【補足】このコマンドの本体。処理手順:
//   1. ルートを決め、4 つのパス（findings / composed / report / out）をワークスペース内に限定して絶対化。
//   2. report と out は `.qwen/reviews/` 配下のファイルであることを要求（ディレクトリ自体は不可）。
//   3. 出力が入力ファイルを上書きしないこと（isSameFile でハードリンク等も考慮）、経路にシンボリックリンクがないことを確認。
//   4. effort を検証（low は composed 判定を持たないので非対応）。
//   5. findings / composed を読み込んで検証し、Markdown レポートが読めるファイルであることを確認。
//   6. ReviewArtifactV1 を組み立て、atomicWriteFileSync（一時ファイル→リネームの原子的書き込み、
//      noFollow でリンク追従なし）で保存し、絶対パスと相対パスを返す。
// 呼び出し元は下の saveArtifactCommand.handler と save-artifact.test.ts。
export function saveReviewArtifact(
  args: SaveArtifactArgs,
): SavedReviewArtifact {
  const root = workspaceRoot(args.workspaceRoot);
  const findingsPath = workspacePath(root, args.findings, 'Findings input');
  const composedPath = workspacePath(root, args.composed, 'Composed input');
  const reportPath = workspacePath(root, args.report, 'Markdown report');
  const outputPath = workspacePath(root, args.out, 'Output');
  const reviewsRoot = resolve(root, REVIEWS_DIR);

  if (!isWithin(reviewsRoot, reportPath) || reportPath === reviewsRoot) {
    throw new Error(
      `Markdown report must be a file under ${JSON.stringify(REVIEWS_DIR)}: ${JSON.stringify(args.report)}.`,
    );
  }
  if (!isWithin(reviewsRoot, outputPath) || outputPath === reviewsRoot) {
    throw new Error(
      `Output must be a file under ${JSON.stringify(REVIEWS_DIR)}: ${JSON.stringify(args.out)}.`,
    );
  }
  for (const [label, inputPath] of [
    ['findings input', findingsPath],
    ['composed input', composedPath],
    ['Markdown report', reportPath],
  ] as const) {
    if (isSameFile(outputPath, inputPath)) {
      throw new Error(`Output must not overwrite the ${label}.`);
    }
  }
  rejectSymlinkPath(root, findingsPath, 'Findings input');
  rejectSymlinkPath(root, composedPath, 'Composed input');
  rejectSymlinkPath(root, reportPath, 'Markdown report');
  rejectSymlinkPath(root, outputPath, 'Output');
  if (!EFFORT_LEVELS.has(args.effort)) {
    throw new Error(
      `Unsupported review effort: ${JSON.stringify(args.effort)}.`,
    );
  }
  if (args.effort === 'low') {
    throw new Error(
      'save-artifact does not support low-effort reviews: low has no canonical composed verdict to persist.',
    );
  }
  nonEmptyString(args.target, 'Target');

  const findings = validateFindingsReport(
    readJson(findingsPath, 'canonical findings'),
  );
  const verdict = validateVerdict(readJson(composedPath, 'composed verdict'));
  let reportIsFile: boolean | undefined;
  try {
    reportIsFile = statSync(reportPath).isFile();
  } catch {
    // Missing or unreadable: readText below reports it with context.
    // 欠落または読取不能。
    // 下の readText が文脈を添えて報告する。
  }
  if (reportIsFile === false) {
    throw new Error(
      `Markdown report is not a file: ${JSON.stringify(args.report)}.`,
    );
  }
  readText(reportPath, 'Markdown report');

  const markdownReportPath = relative(root, reportPath).split(sep).join('/');
  const document: ReviewArtifactV1 = {
    schemaVersion: 1,
    target: args.target,
    effort: args.effort,
    verdict,
    findings: findings.findings,
    counts: findings.counts,
    outcomesRecorded: findings.outcomesRecorded,
    markdownReportPath,
  };

  mkdirSync(dirname(outputPath), { recursive: true });
  atomicWriteFileSync(
    toNamespacedPath(outputPath),
    `${JSON.stringify(document, null, 2)}\n`,
    { encoding: 'utf8', noFollow: true },
  );
  return {
    path: outputPath,
    workspacePath: relative(root, outputPath).split(sep).join('/'),
  };
}

// 【補足】yargs の CommandModule 定義。builder でフラグを宣言し、handler で saveReviewArtifact を実行して
// 結果 JSON（path / workspacePath）を stdout に、人向けのログを stderr に出す。
// stdout を機械可読に保つことで、スキル側がそのまま record_artifact などに渡せる。
// effort の choices から low を除くのは、saveReviewArtifact 内の low 拒否と同じ理由。
export const saveArtifactCommand: CommandModule = {
  command: 'save-artifact',
  describe:
    'Create a durable versioned code-review JSON document from canonical review artifacts',
  builder: (yargs) =>
    yargs
      .option('findings', {
        type: 'string',
        demandOption: true,
        describe: 'Canonical findings JSON',
      })
      .option('composed', {
        type: 'string',
        demandOption: true,
        describe: 'Composed verdict JSON',
      })
      .option('report', {
        type: 'string',
        demandOption: true,
        describe: 'Existing durable Markdown report',
      })
      .option('target', {
        type: 'string',
        demandOption: true,
        describe: 'Review target label',
      })
      .option('effort', {
        type: 'string',
        choices: [...EFFORT_LEVELS].filter((effort) => effort !== 'low'),
        demandOption: true,
        describe: 'Resolved review effort',
      })
      .option('out', {
        type: 'string',
        demandOption: true,
        describe: 'Output path under .qwen/reviews/',
      })
      .option('workspace-root', {
        type: 'string',
        describe:
          'Root that containment and relative paths resolve against ' +
          '(default: the working directory — run from the main checkout)',
      }),
  handler: (argv) => {
    const saved = saveReviewArtifact(argv as unknown as SaveArtifactArgs);
    writeStdoutLine(JSON.stringify(saved));
    writeStderrLine(`save-artifact: wrote ${saved.path}`);
  },
};
