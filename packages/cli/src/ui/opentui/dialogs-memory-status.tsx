/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: メモリ（QWEN.md 等の記憶ファイル）ダイアログ関連の公開窓口（再エクスポート専用）。
// 実体は ./MemoryDialog.tsx にあり、ここでは名前を変えずにそのまま export し直しているだけ。
// 主な利用元: packages/cli/src/ui/opentui/opentui-dialog-mount.tsx（OpenTuiMemoryDialog を import）。
// 【推測】以前はこのファイル自体に実装があり、MemoryDialog.tsx へ分割した際に既存の import パスを
// 壊さないよう残された互換モジュール。
// TypeScript の `export { X } from './y.js'` は Java にはない「再エクスポート」構文で、
// import せずにそのまま外部へ公開できる（ESM なので拡張子 .js を付けて書く）。
export {
  OpenTuiMemoryDialog,
  readMemoryToggle,
  resolvePreferredMemoryFile,
} from './MemoryDialog.js';
