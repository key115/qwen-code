/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP サーバー接続で発生したエラーの「入れ子」を掘り下げ、
// 認証・認可が必要なことを示すエラーを見つけ出すユーティリティ。
// - 接続処理（プロトコルバージョン交渉や transport 層）はエラーを cause で包み直すため、
//   最上位のエラーだけを instanceof で判定すると認証エラーを見落とす。
// - 主な呼び出し元: client/mcpClient.ts の接続失敗処理、connector/connectMcpServer.ts の
//   再試行判定、connector/httpAuthentication.ts の認証失敗分類。
// - 見つかった場合は「OAuth が必要」「ホスト側の認可が必要」として UI へ案内される。
import { UnauthorizedError } from '@modelcontextprotocol/client';
import { isAuthenticationError } from '../utils/errors.js';
import { McpAuthorizationRequiredError } from './authorization.js';

/**
 * Finds an authorization failure even when it is wrapped. Era negotiation and
 * transport layers bury the original error under `cause` or `data.cause`, so
 * callers cannot rely on the top-level error being the typed one.
 *
 * 日本語
 * 包まれた（wrap された）状態でも認可失敗エラーを見つける。プロトコル世代（era）の交渉や
 * transport 層が元のエラーを `cause` や `data.cause` の下に埋めてしまうため、
 * 呼び出し側は「最上位のエラーが型付きのエラーである」ことを前提にできない。
 *
 * 【補足】探索の手順:
 * 1. null/非オブジェクト、または探索済み（循環参照）なら undefined。
 * 2. 自分自身が McpAuthorizationRequiredError / UnauthorizedError / 認証エラーならそれを返す。
 * 3. causeOf() で 1 段下の原因エラーを再帰的に調べる。
 * 4. AggregateError（複数エラーの束）なら中身を 1 つずつ再帰的に調べる。
 * `seen` は循環参照（a.cause = b, b.cause = a）で無限再帰しないための訪問済み集合。
 * 引数の Set を直接変更せずコピーしているので、兄弟の枝の探索が互いに影響しない。
 */
export function findAuthRequiredError(
  error: unknown,
  seen: ReadonlySet<unknown> = new Set(),
): Error | undefined {
  if (error === null || typeof error !== 'object' || seen.has(error)) {
    return undefined;
  }
  const visited = new Set(seen).add(error);
  if (error instanceof McpAuthorizationRequiredError) return error;
  if (error instanceof UnauthorizedError || isAuthenticationError(error)) {
    return error as Error;
  }
  const fromCause = findAuthRequiredError(causeOf(error), visited);
  if (fromCause) return fromCause;
  if (error instanceof AggregateError) {
    for (const nested of error.errors) {
      const found = findAuthRequiredError(nested, visited);
      if (found) return found;
    }
  }
  return undefined;
}

/**
 * Finds the typed authorization action even when a generic UnauthorizedError or
 * an SDK wrapper comes first, so the retry path cannot replace it with a plain
 * auth failure.
 *
 * 日本語
 * 汎用の UnauthorizedError や SDK のラッパーエラーが先（外側）にあっても、型付きの
 * 認可アクション（McpAuthorizationRequiredError）を見つけ出す。これにより、再試行の
 * 経路がそれを「ただの認証失敗」に置き換えてしまうことを防ぐ。
 *
 * 【補足】findAuthRequiredError() との違い: あちらは最初に見つかった「何らかの認証エラー」を
 * 返すため、外側に UnauthorizedError があるとそこで止まる。こちらは
 * McpAuthorizationRequiredError だけを探すので、ブラウザで開くべき URL などの
 * アクション情報（action）を確実に取り出せる。mcpClient.ts ではまずこちらを試し、
 * 見つからなければ findAuthRequiredError() にフォールバックしている。
 */
export function findAuthorizationActionError(
  error: unknown,
  seen: ReadonlySet<unknown> = new Set(),
): McpAuthorizationRequiredError | undefined {
  if (error === null || typeof error !== 'object' || seen.has(error)) {
    return undefined;
  }
  const visited = new Set(seen).add(error);
  if (error instanceof McpAuthorizationRequiredError) return error;
  const fromCause = findAuthorizationActionError(causeOf(error), visited);
  if (fromCause) return fromCause;
  if (error instanceof AggregateError) {
    for (const nested of error.errors) {
      const found = findAuthorizationActionError(nested, visited);
      if (found) return found;
    }
  }
  return undefined;
}

/** The wrapped error of one level, for both Error.cause and SDK data.cause. （1 段だけ内側の包まれたエラーを返す。標準の Error.cause と SDK 独自の data.cause の両方に対応） */
// 【補足】`??` は左辺が null/undefined のときだけ右辺を使う演算子（Java の Objects.requireNonNullElse に近い）。
// `?.` はオプショナルチェーンで、data が無ければ例外にせず undefined を返す。
export function causeOf(error: object): unknown {
  return (
    (error as { cause?: unknown }).cause ??
    (error as { data?: { cause?: unknown } }).data?.cause
  );
}
