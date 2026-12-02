/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen review` が参照する settings.json の `review.*` 設定を、
// 運用者（レビューを実行する人）が管理するスコープだけから読み、型を再検査して返す。
// 呼び出し元: fetch-pr.ts / plan-diff.ts / capture-local.ts（計画取得時）、submit.ts（投稿時）、
// lib/sandboxed-exec.ts（サンドボックス方針）。設定の実体は packages/cli/src/config/settings.ts の loadSettings()。
// セキュリティ上の要点は「レビュー対象リポジトリ自身の .qwen/settings.json を読まない」こと。

import { loadSettings } from '../../../config/settings.js';
import { writeStderrLineSafe } from '../../../utils/stdioHelpers.js';

/** What every field reads as when the settings cannot be loaded at all. */
// 設定をまったく読み込めない場合に使う各フィールドの値。
const SAFE_DEFAULTS: OperatorReviewSettings = {
  attribution: true,
  comment: false,
  effort: undefined,
  reverseAuditRounds: undefined,
  approachRounds: undefined,
  sandbox: undefined,
};

// 【補足】`effort?: string` の `?` は省略可能プロパティ（値は string | undefined）。
// ここでは生の値を返すだけで、'low' | 'medium' などへの正規化は呼び出し側が行う。
export interface OperatorReviewSettings {
  attribution: boolean;
  comment: boolean;
  /**
   * The raw `review.effort` value when set — still `'auto'`, and settings
   * loading performs no per-value enum validation, so possibly not a level
   * at all. Callers normalize.
   */
  // 設定済みの場合の `review.effort` の生の値。
  // `'auto'` のままのこともあり、設定の読み込み時には列挙値を個別に検証しないため、有効なレベルとは限らない。
  // 正規化は呼び出し元で行う。
  effort?: string;
  /** The raw `review.severityFloor` value when set — same caveats as effort. */
  // 指定されていれば `review.severityFloor` の生の値。
  // 注意点は effort と同じ。
  severityFloor?: string;
  /**
   * The raw `review.sandbox` value when set — `off` | `auto` | `required`,
   * unvalidated here for the same reason as the two above.
   *
   * Read through THIS loader on purpose: it skips the workspace scope, so a
   * repository cannot ship a `.qwen/settings.json` that switches off the
   * containment which exists to contain that repository's own code.
   */
  // 指定されていれば `review.sandbox` の生の値（`off`、`auto`、`required`）。
  // 上の二項目と同じ理由でここでは未検証。
  // このローダーはワークスペースのスコープを除外するので、リポジトリ自身の `.qwen/settings.json` が、そのリポジトリ内のコードを隔離する機能を無効化できない。
  sandbox?: string;
  /**
   * The operator's reverse-audit round ceiling, when they set a real one.
   *
   * Only a positive integer survives; `0` (the schema default, meaning "not
   * set"), a fraction, a negative, a string and a `NaN` all read as absent,
   * because the difference between "the operator chose a number" and "the
   * operator chose nothing" is the whole meaning of this field — a garbled
   * value that fell through as `0` would otherwise read as a request for a
   * zero-round audit.
   *
   * Whether the number is *usable* is not decided here: this module reports
   * what the operator asked for, and `reviewBudget` decides what the plan's
   * topology can honour (it may only lower a tier, never raise it).
   */
  // 運用者が明示した逆監査のラウンド数の上限。
  // 正の整数だけを有効とし、0（スキーマの既定値で「未指定」）、小数、負数、文字列、NaN は未指定とみなす。
  // 壊れた値が 0 として渡ると、運用者がゼロ回を指示したことになり、「値を選んだ」と「何も選ばなかった」の区別が消えてしまう。
  // ここでは要求された数を返し、計画の構成で実現できるかどうかは `reviewBudget` が判断する。
  // 区分を下げることはできても上げることはできない。
  reverseAuditRounds?: number;
  /**
   * How many rounds a PR must reach before the review may say the approach
   * itself is the open question, when the operator sets a real number.
   *
   * Only a positive integer survives re-validation; anything else reads as
   * absent and the built-in default applies. Raising it makes the signal
   * later; a large value effectively silences it.
   */
  // レビュー方針そのものを検討すべきという合図を出せるようになるまでの PR のラウンド数。
  // 運用者が設定した正の整数を再検査して使い、それ以外なら未指定として既定値を適用する。
  // 大きくすると合図が遅くなり、非常に大きい値なら実質的に出なくなる。
  approachRounds?: number;
}

/**
 * The `review.*` policy settings resolved from operator-controlled scopes
 * only (system defaults → user → system). The workspace scope is excluded
 * because `.qwen/settings.json` is repository-controlled content that the
 * review reads: a repository must not decide, for every reviewer who opens
 * it, whether findings publish (`comment`), whether the posted review names
 * its model (`attribution`), or how deeply the pipeline verifies (`effort`).
 */
// 運用者が管理する範囲（システム既定 → ユーザー → システム）だけから解決した `review.*` の方針設定。
// レビューが読むリポジトリ自身の `.qwen/settings.json` は対象外とする。
// 開いた人全員について、指摘を投稿するか（`comment`）、モデル名を表示するか（`attribution`）、どの程度詳しく検証するか（`effort`）を、レビュー対象が決められないようにするため。
export function operatorReviewSettings(): OperatorReviewSettings {
  // `loadSettings` throws a FatalConfigError when a settings file cannot be
  // READ (or its migration fails) — malformed JSON does not reach that path,
  // it is copied aside and recovered ("Never crash due to a corrupted settings
  // file"). An unreadable file is enough: this is read while a plan is being
  // captured, the review's first step, so the throw would end the whole review
  // over a permissions bit on a file none of these settings had to come from.
  // Degrade to the defaults instead and say so. Most of them are the
  // conservative side outright — attribution on, no auto-posting, no round
  // ceiling — so a review that loses those loses them toward doing more work
  // and writing nothing public. `effort` is the honest exception: dropping an
  // operator's `high` returns the built-in rule, which is medium on a local
  // target, so that one field can degrade to LESS work. It is disclosed on
  // stderr for exactly that reason rather than being silently absorbed.
  // `loadSettings` は設定ファイルを読めない場合や移行失敗時に FatalConfigError を投げる。
  // 壊れた JSON はこの経路ではなく退避して復旧する（「Never crash due to a corrupted settings file」）。
  // 設定はレビューの最初の計画取得時に読むので、その設定を含むとは限らないファイルの権限一つでレビュー全体が終了しかねない。
  // そこで既定値に戻し、その旨を知らせる。
  // 大半はモデル名の表示あり、自動投稿なし、回数上限なしといった保守的な値で、作業は多めになり公開先には書き込まない。
  // 例外は `effort`。
  // 運用者の `high` が失われると組み込み規則に戻り、ローカルの対象では medium になって作業量が減り得るため、黙って続けず標準エラーに知らせる。
  // 【補足】`let review;` は型注釈なしの宣言。TypeScript は代入から型を推論する（制御フロー解析）。
  // skipWorkspaceSettings: true がワークスペース（リポジトリ）スコープを除外する要のオプション。
  let review;
  try {
    review = loadSettings(undefined, { skipWorkspaceSettings: true }).merged
      .review;
  } catch (error) {
    // The SAFE writer, not the throwing one. `process.stderr.write` throws on
    // EPIPE or a closed fd, and this NOTE is incidental to the degrade — a
    // throw here would propagate out of the catch and end the review by the
    // very path added to stop a broken settings file from ending it.
    // 例外を捕捉する標準エラー出力を使う。
    // `process.stderr.write` は EPIPE や閉じたファイル記述子で例外になり得る。
    // 既定値に戻したことを知らせる補足の通知で例外を投げると、壊れた設定からレビューを救うための catch 自体を抜けてレビューを終了させてしまう。
    writeStderrLineSafe(
      `NOTE: review settings could not be loaded (${
        error instanceof Error ? error.message.split('\n')[0] : String(error)
      }); this review uses the defaults — attribution on, no auto-posting, no ` +
        `effort or round-cap override. Fix the settings file to restore them.`,
    );
    // 【補足】スプレッドでコピーを返し、呼び出し側が書き換えても共有の SAFE_DEFAULTS が汚れないようにする。
    return { ...SAFE_DEFAULTS };
  }
  // Settings loading performs no per-value type validation — the inferred
  // `boolean` types do not hold for hand-edited files (`"false"` as a quoted
  // string is the classic mistake), so each value is re-checked here. A
  // non-boolean `attribution` falls back to the schema default (on); a
  // non-boolean `comment` never enables auto-posting.
  // 設定の読み込みではフィールドごとの型を検証しない。
  // 手編集したファイルでは推論上の `boolean` と実際の値が違う場合があり、引用符付きの `"false"` は典型例なので、各値をここで再検査する。
  // `attribution` が真偽値でなければスキーマの既定値（有効）を使い、`comment` が真偽値でなければ自動投稿を有効にしない。
  // 【補足】`review?.x` はオプショナルチェーン。review が null/undefined なら例外にせず undefined を返す
  // （Java の Optional.map に近い）。下の各フィールドは typeof で実際の型を確かめてから採用する。
  const rounds = review?.reverseAuditRounds;
  const approach = review?.approachRounds;
  return {
    attribution:
      typeof review?.attribution === 'boolean' ? review.attribution : true,
    comment: review?.comment === true,
    effort: typeof review?.effort === 'string' ? review.effort : undefined,
    severityFloor:
      typeof review?.severityFloor === 'string'
        ? review.severityFloor
        : undefined,
    sandbox: typeof review?.sandbox === 'string' ? review.sandbox : undefined,
    reverseAuditRounds:
      typeof rounds === 'number' && Number.isInteger(rounds) && rounds > 0
        ? rounds
        : undefined,
    approachRounds:
      typeof approach === 'number' && Number.isInteger(approach) && approach > 0
        ? approach
        : undefined,
  };
}
