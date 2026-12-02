/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./structured-scan.ts の公開 API をそのまま再エクスポートする
// 薄い窓口（バレル: barrel）モジュール。`export * from` は Java にない構文で、
// 指定モジュールの全 named export を自モジュールの export として公開する。
// memory 配下の多くのモジュール（indexer.ts / recall.ts / dream.ts / forget.ts /
// relevanceSelector.ts / status.ts 等）は './scan.js' 経由で走査関数を import している。
// 【推測】実装を structured-scan.ts に移した後も既存の import パスを保つための互換レイヤー。
export * from './structured-scan.js';
