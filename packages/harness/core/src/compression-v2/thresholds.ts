/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: コンテキストウィンドウとトークン使用量から、自動圧縮しきい値や
// 警告・エラー・ブロック（これ以上ターンを送らない）の段階を計算する純粋な数値ヘルパー群。
// 主な利用元: auto-compact.ts（自動圧縮の発火判定）、event-bus/llm/request-preparation.ts、
// CLI 側の packages/harness/cli/src/ui/utils/contextUsage.ts、ContextUsageDisplay.tsx、StatusLine.tsx（使用率表示）。
// 計算の流れ（例: ウィンドウ 200k、出力上限 32k のモデル）:
//   raw = 200,000 → effective = raw - min(出力上限, 20,000) = 180,000
//   buffer = max(13,000, floor(180,000 × 0.05)=9,000) = 13,000 → 自動圧縮しきい値 = 167,000
//   警告／エラー = 167,000 - 20,000 = 147,000、ブロック = 180,000 - 3,000 = 177,000
// 環境変数（brand.ts の ENV_* 定数）でデバッグ用にウィンドウ・しきい値・ブロック上限を上書きできる。
import { outputTokenLimit, tokenLimit } from '../core/tokenLimits.js';
import type { Model } from '../provider/model/model.js';
import {
  ENV_AUTOCOMPACT_WINDOW,
  ENV_AUTOCOMPACT_PCT_OVERRIDE,
  ENV_BLOCKING_LIMIT_OVERRIDE,
} from '../config/brand.js';

/**
 * Headroom kept above the auto-compact trigger so that compression has a
 * chance to fire before the model's context window is fully consumed.
 *
 * 日本語
 * モデルのコンテキストウィンドウを使い切る前に圧縮が発火する余地を残すため、
 * 自動圧縮のトリガーより上に確保しておく余裕（最小値）。
 * 【補足】数値リテラルの `_` は桁区切り（Java と同じ）。
 */
export const MIN_AUTOCOMPACT_BUFFER_TOKENS = 13_000;
// 【補足】余裕は「有効ウィンドウの 5%」と上記最小値の大きい方。要約応答のために予約する出力トークンは最大 20k。
export const AUTOCOMPACT_BUFFER_RATIO = 0.05;
export const MAX_OUTPUT_TOKENS_FOR_SUMMARY = 20_000;

/**
 * Buffer between the compress threshold and the "warning" UI state.
 *
 * Intentionally equal to ERROR_THRESHOLD_BUFFER_TOKENS: the same
 * value is used for both, creating a single band where both warning and error
 * UI states are active simultaneously.  This is by design — the warning badge and error
 * colour appear together right below the auto-compact trigger, leaving the user
 * no ambiguity about needing to compress.
 *
 * 日本語
 * 圧縮しきい値と UI の「警告」状態との間の幅。
 *
 * 意図的に ERROR_THRESHOLD_BUFFER_TOKENS と同じ値にしている: 両方に同じ値を使うことで、
 * 警告とエラーの UI 状態が同時に有効になる一つの帯域ができる。これは設計どおりで、
 * 警告バッジとエラー色が自動圧縮トリガーの直下で同時に現れ、圧縮が必要なことをユーザーに曖昧さなく伝える。
 */
export const WARNING_THRESHOLD_BUFFER_TOKENS = 20_000;

/**
 * Buffer between the compress threshold and the "error" UI state.
 * Currently identical to the warning buffer.
 *
 * 日本語
 * 圧縮しきい値と UI の「エラー」状態との間の幅。現在は警告用の幅と同じ値。
 */
export const ERROR_THRESHOLD_BUFFER_TOKENS = 20_000;

/**
 * Headroom kept above the absolute blocking limit. When usage exceeds
 * (effective context window - this buffer), we refuse to start another
 * turn until the user runs `/compact` manually.
 *
 * 日本語
 * 絶対的なブロック上限の手前に確保する余裕。使用量が（有効コンテキストウィンドウ − この余裕）を超えると、
 * ユーザーが手動で `/compact` を実行するまで次のターンの開始を拒否する。
 */
export const MANUAL_COMPACT_BUFFER_TOKENS = 3_000;

/**
 * The one session fact the threshold helpers need but cannot derive: which
 * context window this session selected for a model. Narrowed rather than a full
 * `Config` so these stay plain numeric helpers with no session dependency.
 *
 * 日本語
 * しきい値ヘルパーが必要とするが自力では導けない唯一のセッション情報: そのセッションがモデルに対して
 * どのコンテキストウィンドウを選んだか。完全な `Config` ではなく絞り込んだ型にすることで、
 * これらをセッションに依存しない単純な数値ヘルパーのままにしている。
 * 【注意: 実装との差異】この JSDoc が説明していた型（セッションのウィンドウ情報）は既に削除されており、
 * 直後に対応する宣言が無い（宙に浮いたコメント）。現在はウィンドウを resolvedContextWindow 引数で受け取る。
 */
/**
 * Returns the current request's input context window before compaction output
 * reservation. When the caller already resolved a window for the request, that
 * value is authoritative; otherwise the session's configured window is used, and
 * only a caller that supplies neither falls back to the session's listed model
 * limit. UI display should use this raw window.
 *
 * The session window and model snapshot arrive as arguments, never from a
 * process global: this module cannot tell which session is asking, and a
 * process serving several would otherwise read whichever session came last.
 *
 * Honors the ENV_AUTOCOMPACT_WINDOW env override (clamps the raw context
 * window down) so debugging can simulate smaller windows without rebuilds.
 *
 * 日本語
 * 圧縮出力分を予約する前の、現在のリクエストの入力コンテキストウィンドウを返す。
 * 呼び出し側がリクエスト用のウィンドウをすでに決めていればその値が優先され、そうでなければ
 * セッションで設定されたウィンドウが使われ、どちらも渡さない呼び出し側だけがセッションのモデル一覧上の上限にフォールバックする。
 * UI 表示にはこの生（raw）のウィンドウを使うこと。
 *
 * セッションのウィンドウとモデルのスナップショットは引数で受け取り、プロセスグローバルからは決して読まない:
 * このモジュールはどのセッションからの問い合わせかを判別できず、複数セッションを扱うプロセスでは
 * 最後に来たセッションの値を読んでしまうからである。
 *
 * ENV_AUTOCOMPACT_WINDOW 環境変数による上書き（生のウィンドウを小さい方へ制限する）に対応しており、
 * 再ビルドせずに小さいウィンドウをデバッグで再現できる。
 * 【注意: 実装との差異】実装の引数は model と resolvedContextWindow の 2 つだけで、「セッションで設定されたウィンドウ」を
 * 受け取る引数は無い。resolvedContextWindow が無ければ直接 tokenLimit(model) にフォールバックする。
 */
export function getRawContextWindowSize(
  model: Model | undefined,
  resolvedContextWindow?: number,
): number {
  let contextWindow = resolvedContextWindow ?? tokenLimit(model);

  const overrideRaw = process.env[ENV_AUTOCOMPACT_WINDOW];
  if (overrideRaw) {
    const parsed = Number.parseInt(overrideRaw, 10);
    if (!Number.isNaN(parsed) && parsed > 0) {
      contextWindow = Math.min(contextWindow, parsed);
    }
  }

  return contextWindow;
}

// 【補足】要約応答のために予約する出力トークン数 = min(モデルの出力上限, 20,000)。
export function getSummaryReserveTokens(model: Model | undefined): number {
  return Math.min(outputTokenLimit(model), MAX_OUTPUT_TOKENS_FOR_SUMMARY);
}

/**
 * Returns the input budget available before auto-compact should account for
 * the compact summary response.
 *
 * 日本語
 * 圧縮要約の応答分を差し引いた、自動圧縮判定に使う入力予算（有効コンテキストウィンドウ）を返す。負にはならない。
 */
export function getEffectiveContextWindowSize(
  model: Model | undefined,
  resolvedContextWindow?: number,
): number {
  return Math.max(
    0,
    getRawContextWindowSize(model, resolvedContextWindow) -
      getSummaryReserveTokens(model),
  );
}

// 【補足】有効ウィンドウに応じた自動圧縮の余裕 = max(13,000, 有効ウィンドウ × 5%)。
export function getAutoCompactBufferTokens(
  effectiveContextWindow: number,
): number {
  return Math.max(
    MIN_AUTOCOMPACT_BUFFER_TOKENS,
    Math.floor(effectiveContextWindow * AUTOCOMPACT_BUFFER_RATIO),
  );
}

// 【補足】自動圧縮しきい値 = 有効ウィンドウ − 余裕。ENV_AUTOCOMPACT_PCT_OVERRIDE（0 超 100 以下の割合）があれば
// 「有効ウィンドウ × 割合」と比べて小さい方を採る（上書きでしきい値を上げることはできない）。
export function getAutoCompactThresholdForContextWindow(
  effectiveContextWindow: number,
): number {
  if (effectiveContextWindow <= 0) return 0;

  const baseThreshold = Math.max(
    0,
    effectiveContextWindow - getAutoCompactBufferTokens(effectiveContextWindow),
  );

  const envPercent = process.env[ENV_AUTOCOMPACT_PCT_OVERRIDE];
  if (envPercent) {
    const parsed = Number.parseFloat(envPercent);
    if (!Number.isNaN(parsed) && parsed > 0 && parsed <= 100) {
      const percentageThreshold = Math.floor(
        effectiveContextWindow * (parsed / 100),
      );
      return Math.min(percentageThreshold, baseThreshold);
    }
  }

  return baseThreshold;
}

/**
 * The token count above which auto-compact should fire.
 *
 * Honors the ENV_AUTOCOMPACT_PCT_OVERRIDE env override (0–100) for
 * debugging — the override can only LOWER the threshold, never raise it.
 *
 * 日本語
 * これを超えたら自動圧縮を発火すべきトークン数。
 *
 * デバッグ用の ENV_AUTOCOMPACT_PCT_OVERRIDE 環境変数（0〜100）に対応する。上書きはしきい値を下げることしかできず、上げることはない。
 */
export function getAutoCompactThreshold(
  model: Model | undefined,
  resolvedContextWindow?: number,
): number {
  const effectiveContextWindow = getEffectiveContextWindowSize(
    model,
    resolvedContextWindow,
  );
  return getAutoCompactThresholdForContextWindow(effectiveContextWindow);
}

export interface TokenWarningState {
  /** Percentage of remaining headroom against the auto-compact threshold. （自動圧縮しきい値に対する残り余裕の割合（%）。） */
  percentLeft: number;
  isAboveWarningThreshold: boolean;
  isAboveErrorThreshold: boolean;
  isAboveAutoCompactThreshold: boolean;
  /** Hard wall — refuse to send another turn until manual compaction. （越えられない壁。手動圧縮するまで次のターンの送信を拒否する。） */
  isAtBlockingLimit: boolean;
}

/**
 * Compute the warning ladder for a given token usage. UI consumes
 * `percentLeft` plus the boolean flags; the auto-compact stage consumes
 * `isAboveAutoCompactThreshold`.
 *
 * Honors ENV_BLOCKING_LIMIT_OVERRIDE for debugging the blocking-limit path.
 *
 * 日本語
 * 与えられたトークン使用量に対する警告の段階（ladder）を計算する。UI は `percentLeft` と各真偽フラグを使い、
 * 自動圧縮ステージは `isAboveAutoCompactThreshold` を使う。
 *
 * ブロック上限の経路をデバッグするため、ENV_BLOCKING_LIMIT_OVERRIDE 環境変数に対応する。
 */
export function calculateTokenWarningState(
  tokenUsage: number,
  model: Model | undefined,
  resolvedContextWindow?: number,
): TokenWarningState {
  const effectiveContextWindow = getEffectiveContextWindowSize(
    model,
    resolvedContextWindow,
  );
  return calculateTokenWarningStateForContextWindow(
    tokenUsage,
    effectiveContextWindow,
  );
}

// 【補足】有効ウィンドウを直接受け取る版（呼び出し側がウィンドウを既に計算済みの場合に使う。CLI の StatusLine 等）。
// ブロック上限は既定で「有効ウィンドウ − 3,000」。環境変数の上書きは正の整数のときだけ有効（しきい値と違い上げることもできる）。
export function calculateTokenWarningStateForContextWindow(
  tokenUsage: number,
  effectiveContextWindow: number,
): TokenWarningState {
  const autoCompactThreshold = getAutoCompactThresholdForContextWindow(
    effectiveContextWindow,
  );

  const percentLeft =
    autoCompactThreshold > 0
      ? Math.max(
          0,
          Math.round(
            ((autoCompactThreshold - tokenUsage) / autoCompactThreshold) * 100,
          ),
        )
      : 0;

  const warningThreshold =
    autoCompactThreshold - WARNING_THRESHOLD_BUFFER_TOKENS;
  const errorThreshold = autoCompactThreshold - ERROR_THRESHOLD_BUFFER_TOKENS;

  const defaultBlockingLimit =
    effectiveContextWindow - MANUAL_COMPACT_BUFFER_TOKENS;

  const blockingOverrideRaw = process.env[ENV_BLOCKING_LIMIT_OVERRIDE];
  const blockingOverride = blockingOverrideRaw
    ? Number.parseInt(blockingOverrideRaw, 10)
    : Number.NaN;
  const blockingLimit =
    !Number.isNaN(blockingOverride) && blockingOverride > 0
      ? blockingOverride
      : defaultBlockingLimit;

  return {
    percentLeft,
    isAboveWarningThreshold: tokenUsage >= warningThreshold,
    isAboveErrorThreshold: tokenUsage >= errorThreshold,
    isAboveAutoCompactThreshold: tokenUsage >= autoCompactThreshold,
    isAtBlockingLimit: tokenUsage >= blockingLimit,
  };
}
