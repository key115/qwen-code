/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OS の安全な秘密情報ストレージ（macOS Keychain / Windows 資格情報
// マネージャー / Linux Secret Service など）を扱うための共通インターフェースと定数を定義する。
// - Keychain インターフェースは npm パッケージ keytar の API 形状に合わせてある。
// - keychainService.ts が keytar を動的 import した後、KeychainSchema で形状を検証する。
// - fileKeychain.ts（暗号化ファイルによるフォールバック）も同じ Keychain を実装する。
// - mcp/token-storage/keychain-token-storage.ts（MCP の OAuth トークン保存）が主な利用者。
import { z } from 'zod';

/**
 * Interface for OS-level secure storage operations.
 * Note: Method names must match the underlying library (e.g. keytar)
 * to support correct dynamic loading and schema validation.
 *
 * 日本語
 * OS レベルの安全なストレージ操作のためのインターフェース。
 * 注意: メソッド名は実体のライブラリ（例: keytar）と一致させる必要がある。
 * 動的ロードしたモジュールをそのまま Keychain として使い、スキーマ検証もメソッド名で行うため。
 * 【補足】Java のインターフェースと違い、TypeScript の interface は構造的型付け（structural typing）
 * なので、implements 宣言がなくても同じ形のメソッドを持つオブジェクトなら Keychain として扱える。
 * service はアプリ識別子、account はキー名に相当する（service+account で 1 つの秘密値）。
 */
export interface Keychain {
  getPassword(service: string, account: string): Promise<string | null>;
  setPassword(
    service: string,
    account: string,
    password: string,
  ): Promise<void>;
  deletePassword(service: string, account: string): Promise<boolean>;
  findCredentials(
    service: string,
  ): Promise<Array<{ account: string; password: string }>>;
}

/**
 * Zod schema to validate that a module satisfies the Keychain interface.
 *
 * 日本語
 * あるモジュールが Keychain インターフェースを満たしているかを実行時に検証する Zod スキーマ。
 * 【補足】TypeScript の型は実行時に消えるため、動的 import した keytar が本当に
 * 4 つの関数を持つかは、このような実行時スキーマで確かめる必要がある。
 */
export const KeychainSchema = z.object({
  getPassword: z.function(),
  setPassword: z.function(),
  deletePassword: z.function(),
  findCredentials: z.function(),
});

// 【補足】KEYCHAIN_TEST_PREFIX: keychainService.ts の動作確認（書き込み→読み出し→削除）で使う
// 一時アカウント名の接頭辞。SECRET_PREFIX: OAuth トークン以外の任意の秘密値を保存する際の
// アカウント名接頭辞。mcp/token-storage/keychain-token-storage.ts でトークン一覧から除外するのに使う。
export const KEYCHAIN_TEST_PREFIX = '__keychain_test__';
export const SECRET_PREFIX = '__secret__';
