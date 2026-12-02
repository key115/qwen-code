/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// CLI 在解析进程配置前就要运行守护进程源码，不能经过 Core 主入口加载整个包。
// （日本語訳）CLI はプロセス設定を解析する前に監視（ガード）プロセスのソースを実行する必要があるため、
// Core のメイン入口を経由してパッケージ全体を読み込むことはできない。
// 【補足】このファイルの役割: `@qwen-code/core/process-guard` サブパスの公開窓口。
// 切り離された（detached）バックグラウンドプロセス群を CLI 終了時に片付けるガード用ソース文字列
// DETACHED_PROCESS_GUARD_SOURCE だけを公開する。packages/harness/cli/src/startup/runCli.ts の
// runCli() が `--internal-process-guard` 引数で起動されたとき（Bun コンパイル版）に読み込んで実行する。
// 起動直後の軽量な経路で使うため、index.ts（core 全体）を読み込まない構成にしている。
export { DETACHED_PROCESS_GUARD_SOURCE } from './src/services/detachedProcessGuard.js';
