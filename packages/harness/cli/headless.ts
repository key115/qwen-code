/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Headless 产品扩展面：无登录基类、参数与启动失败收尾信号。 */
// 日本語訳: Headless（非対話モード）の製品向け拡張面。ログイン処理を持たない基底クラス、そのパラメーター、
// 起動失敗時の後始末を知らせるシグナルを公開する。
// 【補足】このファイルの役割: package.json の exports "./headless" の実体。
// `qwen -p "..."` のような非対話実行（TUI を出さずに結果だけ出力する）の基底クラス HeadlessSession
// （src/headless/headlessSession.ts）を製品側が継承できるよう再公開する。
// HeadlessStartupAbort は起動途中で中断する際に投げる専用の例外型（src/headless/exit.ts）。
export {
  HeadlessSession,
  type HeadlessSessionParams,
} from './src/headless/headlessSession.js';
export { HeadlessStartupAbort } from './src/headless/exit.js';
