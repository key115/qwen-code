/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ToolErrorType } from './tool-error.js';
import type { SubscriptionQuotaDisplay } from '../utils/subscription-quota.js';

// 【補足】このファイルの役割: web_search ツールの「検索バックエンド」抽象の型定義と共通ユーティリティ。
// - バックエンド設定（WebSearchBackendConfig）、検索結果（WebSearchOutcome）、成功/失敗の戻り値
//   （WebSearchBackendResult）、バックエンドのインターフェース（WebSearchBackend）を定義する。
// - 実装は packages/core/src/tools/web-search-dashscope.ts（DashScope の検索モデル経由）と
//   packages/core/src/tools/web-search-subscription.ts（Qwen Subscription の MCP 検索サービス経由）。
// - packages/core/src/tools/web-search.ts の createWebSearchBackend() が config.kind を見て実装を選び、
//   同ファイルの結果フォーマッターが sliceAtCharBoundary() を使って出力を切り詰める。
// - このファイル自体は型と純粋関数のみで、副作用（通信・I/O）は持たない。

/**
 * Resolved endpoint and credentials for the search side request, as produced
 * by the gate in `web-search.ts` and consumed by a backend implementation.
 * `kind` selects that implementation.
 *
 * 日本語
 * 検索用サイドリクエストの解決済みエンドポイントと認証情報。`web-search.ts` のゲート処理が
 * 生成し、バックエンド実装が消費する。`kind` で実装を選択する。
 * 【補足】`kind: 'dashscope'` は文字列リテラル型で、下の WebSearchBackendConfig のような
 * 判別可能ユニオン（discriminated union）の判別子になる。Java の sealed interface + instanceof に近い。
 */
export interface DashScopeWebSearchBackendConfig {
  kind: 'dashscope';
  // 【補足】検索側で使うモデル ID（メインの会話モデルとは別のサイドリクエスト用）。
  modelId: string;
  /** Environment variable name holding the API key. （API キーを保持する環境変数名。） */
  apiKeyEnvKey?: string;
  /** Resolved literal credential when the primary model did not use an env var. （メインモデルが環境変数を使っていない場合に解決済みのリテラル認証情報。） */
  apiKey?: string;
  baseUrl: string;
  /** Whether the search agent may open result pages (web_extractor). （検索エージェントが結果ページを開いてよいか（web_extractor）。） */
  webExtractor: boolean;
  /**
   * Total wall-clock budget for one search in ms, covering every attempt.
   * Resolved by the gate from `tools.webSearch.timeoutMs`.
   *
   * 日本語
   * 1 回の検索全体（すべての試行を含む）に許す実時間の予算（ミリ秒）。
   * ゲート処理が設定 `tools.webSearch.timeoutMs` から解決する。
   */
  timeoutMs: number;
  /**
   * Custom headers from the entry's generationConfig — internal gateways
   * accepted by the baseUrl check may require routing/auth headers.
   *
   * 日本語
   * モデルエントリの generationConfig 由来のカスタムヘッダー。baseUrl チェックを通過する
   * 社内ゲートウェイは、ルーティングや認証用のヘッダーを必要とする場合がある。
   */
  customHeaders?: Record<string, string>;
}

// 【補足】バックエンド設定のユニオン型。`kind` の値で TypeScript が型を絞り込む（narrowing）ため、
// switch (config.kind) の各分岐で固有フィールドに型安全にアクセスできる。
// 'qwen-subscription' はタイムアウトのみを持ち、認証は QwenSubscriptionSession が担う。
export type WebSearchBackendConfig =
  | DashScopeWebSearchBackendConfig
  | { kind: 'qwen-subscription'; timeoutMs: number };

/** One page the search produced. （検索が生成した 1 ページ分の情報。） */
export interface WebSearchSource {
  url: string;
  /**
   * True when the backend's extractor opened the page and did not report
   * failure — treated as stronger evidence.
   *
   * 日本語
   * バックエンドの抽出器（extractor）がページを開き、失敗を報告しなかった場合に true。
   * より強い根拠（evidence）として扱われる。
   */
  opened: boolean;
}

/** What a successful search hands back to the tool for formatting. （検索成功時にバックエンドがツールへ返す、整形前のデータ。） */
export interface WebSearchOutcome {
  /**
   * Narrated answer from the search side model, or salvaged extracted page
   * text when no narration arrived; may be empty.
   *
   * 日本語
   * 検索側モデルが文章で語った回答。語りが届かなかった場合は、救出（salvage）した
   * 抽出ページテキスト。空のこともある。
   */
  answerText: string;
  /** Opened pages first, then the unopened candidates. De-duplicated. （開いたページを先に、続いて未オープンの候補。重複排除済み。） */
  sources: WebSearchSource[];
  // 【補足】実際に実行された検索クエリの一覧（モデルが言い換えたクエリを含みうる）。
  executedQueries: string[];
  /** Search calls performed — the count shown in the tool's display line. （実行された検索呼び出し回数。ツールの表示行に出る件数。） */
  searchCount: number;
  /**
   * Set when the backend salvaged an incomplete or interrupted response, so
   * the model is told the evidence may be missing pieces.
   *
   * 日本語
   * バックエンドが不完全・中断された応答を救出した場合に設定される。これにより、
   * 根拠の一部が欠けている可能性があることをモデルに伝える。
   */
  partialNote?: string;
}

// 【補足】成功/失敗の結果型。例外を投げる代わりに `ok` フラグで判別するユニオン（Result 型パターン）。
// 失敗時は ToolErrorType と、サブスクリプションのクォータ情報（あれば）を返す。
export type WebSearchBackendResult =
  | { ok: true; outcome: WebSearchOutcome }
  | {
      ok: false;
      message: string;
      errorType: ToolErrorType;
      quota?: SubscriptionQuotaDisplay;
    };

// 【補足】バックエンドへの検索リクエスト。web-search.ts の実行処理から渡される。
export interface WebSearchBackendRequest {
  query: string;
  /** Caller cancellation. Backends combine it with their own budgets. （呼び出し元からのキャンセル。バックエンドは自前のタイムアウト予算と組み合わせて使う。） */
  signal: AbortSignal;
  /** Streaming progress for the tool's live display line. （ツールのライブ表示行に流す進捗テキスト。） */
  onProgress?: (text: string) => void;
}

/**
 * A provider-side web search implementation.
 *
 * The tool owns everything a user sees — permissions, the result envelope,
 * truncation, the citation policy and the safety footer — and a backend owns
 * only how one provider is asked to search and how its response maps onto
 * {@link WebSearchOutcome}. Backends report failure as a message plus a
 * {@link ToolErrorType} rather than a formatted result, so every provider's
 * errors reach the model through the same envelope.
 *
 * 日本語
 * プロバイダー側の Web 検索実装。
 *
 * ユーザーに見えるもの（権限確認、結果のエンベロープ、切り詰め、引用ポリシー、安全性フッター）は
 * すべてツール側が担当し、バックエンドは「1 つのプロバイダーにどう検索を依頼し、その応答を
 * {@link WebSearchOutcome} にどう対応付けるか」だけを担当する。バックエンドは失敗を整形済みの結果
 * ではなく、メッセージと {@link ToolErrorType} で報告する。これにより、どのプロバイダーのエラーも
 * 同じエンベロープを通ってモデルに届く。
 */
export interface WebSearchBackend {
  search(request: WebSearchBackendRequest): Promise<WebSearchBackendResult>;
}

/**
 * `String#slice` counts UTF-16 code units and can cut a surrogate pair in
 * half, leaving a lone surrogate that breaks serialization of the next model
 * request. Back off one unit when the cut lands after a high surrogate.
 *
 * Shared by the result formatter and by backends that bound text they relay.
 *
 * 日本語
 * `String#slice` は UTF-16 のコードユニット単位で数えるため、サロゲートペア（surrogate pair、
 * 絵文字など BMP 外の文字）を半分に切ってしまい、孤立サロゲートが残ることがある。これは次のモデル
 * リクエストのシリアライズを壊す。切断位置が上位サロゲート（high surrogate）の直後になった場合は
 * 1 ユニット手前に戻す。
 *
 * 結果フォーマッターと、中継するテキストに上限を設けるバックエンドの両方で共有される。
 * 【補足】Java の String も UTF-16 なので同じ問題がある（Character.isHighSurrogate 相当の判定）。
 * 0xD800〜0xDBFF が上位サロゲートの範囲。
 */
export function sliceAtCharBoundary(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let end = limit;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end--;
  return text.slice(0, end);
}
