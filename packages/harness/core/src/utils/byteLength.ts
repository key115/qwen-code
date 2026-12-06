/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 文字列を UTF-8 にエンコードしたときのバイト数を返す。
// JavaScript の `string.length` は UTF-16 のコード単位数なので、日本語や絵文字を含むと
// 実際のバイト数（ファイルサイズ・通信量・上限チェックで必要な値）と一致しない。
// 例: 'あ'.length === 1 だが byteLength('あ') === 3。
// TextEncoder はブラウザ/Node 共通の Web 標準 API なので、Node 専用の Buffer.byteLength を使わずに済む。
// エンコーダーは使い回せるためモジュールで 1 つだけ生成している。
const textEncoder = new TextEncoder();

export function byteLength(value: string): number {
  return textEncoder.encode(value).length;
}
