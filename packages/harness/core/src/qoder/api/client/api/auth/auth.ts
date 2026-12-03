/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qoder アカウント認証 API（QoderClient.api.auth）の公開インターフェースを定義する。
// 実装は impl/auth/auth.ts の QoderAuthApiImpl で、qoderClientFactory.ts の createQoderClient() が組み立てる。
// 主な利用者は packages/harness/cli/src/auth/authPlugin.ts（/auth ログイン UI）など。
// ここは型（interface）だけで実行コードを持たない。Java の interface と同様に「何ができるか」の契約だけを示す。

import type {
  QoderAccessToken,
  QoderAuthStatus,
  QoderDeviceLoginHandle,
} from '../../../auth-service.js';
import type { QoderAccountSummary } from '../../../account.js';
import type { QoderAccountRegion } from '../../../regions.js';

// 【補足】デバイスログイン（device authorization flow）のオプション。
// signal: 中断シグナル（AbortSignal）。ユーザーがログインを取り消したときにポーリングを止める。
// pollIntervalMs / timeoutMs: 認可完了を確認するポーリング間隔と全体のタイムアウト。
// persist: 取得したトークンを資格情報ストア（credential-store.ts）に保存するかどうか。
// `readonly` は Java の final フィールド相当、`?` は省略可能なプロパティを表す。
export interface QoderLoginOptions {
  readonly signal?: AbortSignal;
  readonly pollIntervalMs?: number;
  readonly timeoutMs?: number;
  readonly persist?: boolean;
}

/** Qoder account access: device login, login-state checks, and refresh. （Qoder アカウントへのアクセス: デバイスログイン、ログイン状態の確認、トークン更新。） */
// 【補足】各メソッドの役割:
// - startDeviceLogin: ブラウザで承認するためのコード/URL を発行し、完了待ちのハンドルを即座に返す（Promise ではない点に注意）。
// - getStatus: 保存済み資格情報からログイン状態を返す。
// - ensureAccessToken: 有効なアクセストークンを返す（期限切れなら更新する）。
// - refresh: リフレッシュトークンで強制的に更新し、アカウント概要を返す。
// - logout: 資格情報を削除する。
// - listAccounts: リージョン（cn / intl など）ごとのログイン済みアカウント一覧。
//   `Partial<Record<K, V>>` は「キー K の一部だけを持つマップ」（Java の Map<K, V> でキーが欠けていてもよいもの）。
export interface QoderAuthApi {
  startDeviceLogin(options?: QoderLoginOptions): QoderDeviceLoginHandle;
  getStatus(): Promise<QoderAuthStatus>;
  ensureAccessToken(): Promise<QoderAccessToken>;
  refresh(): Promise<QoderAccountSummary>;
  logout(): Promise<void>;
  listAccounts(): Promise<
    Partial<Record<QoderAccountRegion, QoderAccountSummary>>
  >;
}
