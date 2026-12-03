/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qoder（商用版のログインアカウント）の認証情報を表すデータ型を定義する。
// - QoderAccountRecord: ディスクに保存する完全な情報（アクセストークン・リフレッシュトークンを含む）。
// - QoderAccountSummary: UI 表示用の安全なサブセット（トークンを含まない）。
// - 利用元: qoder/api/credential-store.ts（保存ファイルの読み書き）、qoder/api/auth-service.ts（ログイン処理）。
// - リージョン（'global' / 'cn'）ごとに 1 アカウントを保持できる（regions.ts 参照）。

import type { QoderAccountRegion } from './regions.js';

// 【補足】保存ファイル形式のバージョン番号。形式を変えたときに古いファイルを判別するために使う。
const CREDENTIAL_VERSION = 1;

/** Persisted Qoder account for one region. Never exposed to UI as-is. （1 リージョン分の保存済み Qoder アカウント。トークンを含むため、そのまま UI に出してはいけない。） */
export interface QoderAccountRecord {
  readonly region: QoderAccountRegion;
  readonly userId: string;
  readonly userName: string;
  readonly email?: string;
  readonly organizationId?: string;
  readonly organizationName?: string;
  // 【補足】accessToken は API 呼び出しに付ける短命のトークン、refreshToken はそれを再発行するための長命トークン（OAuth の一般的な構成）。
  readonly accessToken: string;
  readonly refreshToken: string;
  /** Epoch milliseconds. （UNIX エポックからのミリ秒。accessToken の有効期限。） */
  readonly expiresAt: number;
  /** Epoch milliseconds. （UNIX エポックからのミリ秒。refreshToken の有効期限。） */
  readonly refreshTokenExpiresAt?: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** Account fields supplied when a login or refresh is persisted. （ログインやトークン更新の結果を保存するときに渡すフィールド。） */
// 【補足】`Omit<T, K>` は型 T からプロパティ K を除いた型を作るユーティリティ型。
// createdAt / updatedAt は保存処理（credential-store.ts）側で付与するので、呼び出し側は渡さない。
export type QoderAccountInput = Omit<
  QoderAccountRecord,
  'createdAt' | 'updatedAt'
>;

/** Safe for UI display; never contains credentials. （UI 表示用で安全。認証情報（トークン）は決して含まない。） */
export interface QoderAccountSummary {
  readonly region: QoderAccountRegion;
  readonly userId: string;
  readonly userName: string;
  readonly email?: string;
  readonly organizationName?: string;
  /** Epoch milliseconds. （UNIX エポックからのミリ秒。） */
  readonly expiresAt: number;
}

// 【補足】認証情報ファイル全体の形。`Partial<Record<Region, Record>>` は
// 「キーが 'global' / 'cn' で、どちらも省略可能なオブジェクト」を表す（Java の EnumMap に近い）。
// version は `typeof CREDENTIAL_VERSION`、つまりリテラル型 1 なので、1 以外の値は型エラーになる。
export interface QoderCredentialsSnapshot {
  readonly version: typeof CREDENTIAL_VERSION;
  readonly accounts: Partial<Record<QoderAccountRegion, QoderAccountRecord>>;
}

export const QODER_CREDENTIAL_VERSION = CREDENTIAL_VERSION;

// 【補足】保存レコードから UI 用サマリーを作る。トークン類はコピーしない。
// `...(cond ? { email } : {})` は「値があるときだけプロパティを追加する」スプレッド構文の定番パターン
// （undefined のプロパティ自体を作らないため）。credential-store.ts の一覧取得処理から呼ばれる。
export function toQoderAccountSummary(
  account: QoderAccountRecord,
): QoderAccountSummary {
  return {
    region: account.region,
    userId: account.userId,
    userName: account.userName,
    ...(account.email ? { email: account.email } : {}),
    ...(account.organizationName
      ? { organizationName: account.organizationName }
      : {}),
    expiresAt: account.expiresAt,
  };
}
