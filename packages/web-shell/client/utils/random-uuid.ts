/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 実行環境を問わず UUID 形式の一意 ID を生成する共通関数。
// セッション ID、保留中プロンプトの ID などクライアント側で採番する ID に使う。

// crypto.randomUUID is only exposed in secure contexts (HTTPS or loopback).
// The shell is also served over plain HTTP from remote hosts, so id minting
// must fall back to getRandomValues, which non-secure contexts still expose.
// Realms without the crypto global at all (stubbed in provider tests) get a
// last-resort id, matching the contract of the guarded factories this helper
// consolidates.
//
// 日本語
// crypto.randomUUID はセキュアコンテキスト（HTTPS またはループバック＝localhost）でしか使えない。
// Web Shell はリモートホストから素の HTTP で配信されることもあるので、ID 生成は
// 非セキュアコンテキストでも使える getRandomValues にフォールバックしなければならない。
// crypto グローバル自体が存在しない実行環境（プロバイダーのテストでスタブ化された場合など）では
// 最終手段の ID を返す。これは、このヘルパーに統合された以前の個別ガード付き生成関数の契約と同じ。
//
// 【補足】getRandomValues 版の手順（RFC 4122 の UUID v4 形式を手作りしている）:
// 1. 16 バイトの乱数を作る。
// 2. bytes[6] の上位 4 ビットを 0100 にしてバージョン 4 を示す。
// 3. bytes[8] の上位 2 ビットを 10 にしてバリアント（RFC 4122）を示す。
// 4. 16 進文字列にして 8-4-4-4-12 桁でハイフン区切りにする。
// 主な呼び出し元: components/SplitView.tsx、components/managed/managed-session-storage.ts など。
export function randomUUID(): string {
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    return crypto.randomUUID();
  }
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.getRandomValues === 'function'
  ) {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0'));
    return [
      hex.slice(0, 4).join(''),
      hex.slice(4, 6).join(''),
      hex.slice(6, 8).join(''),
      hex.slice(8, 10).join(''),
      hex.slice(10, 16).join(''),
    ].join('-');
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}
