/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qoder クライアントの公開インターフェース QoderClient を定義する。
// 実装は qoderClientImpl.ts、生成は qoderClientFactory.ts の createQoderClient()。
// CLI 側（packages/harness/cli/src/auth/qoderProviders.ts など）がこの型でクライアントを扱う。

import type { CustomClient } from '../../../client/customClient.js';
import type { QoderApi } from './api/qoder.js';

/**
 * The client-facing Qoder facade: server capabilities plus lifecycle.
 *
 * Extends the generic `CustomClient` shape so the shared `ResponsesTransport`
 * can consume it without a Qoder-specific transport.
 *
 * 日本語
 * クライアント利用者向けの Qoder ファサード: サーバー機能（api）とライフサイクル操作をまとめたもの。
 * 汎用の `CustomClient` の形を拡張しているので、共通の `ResponsesTransport` が
 * Qoder 専用のトランスポートなしでそのまま利用できる。
 */
export interface QoderClient extends CustomClient {
  readonly api: QoderApi;

  /** Starts client-owned resources once. Idempotent. （クライアントが所有するリソースを一度だけ開始する。冪等（何度呼んでも結果は同じ）。） */
  start(): Promise<void>;

  /** Stops client-owned resources; repeated calls share the result. （クライアントが所有するリソースを停止する。複数回呼んでも同じ結果（同じ Promise）を共有する。） */
  stop(): Promise<void>;

  /** Signals that login state changed (sign-in, sign-out, token rotation). （ログイン状態が変わった（サインイン・サインアウト・トークン更新）ことを通知する。） */
  notifyLoginStateChanged(): Promise<void>;
}
