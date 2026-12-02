/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: qwen serve デーモンで、Managed 実行エンジン用の子プロセス
// （`qwen --acp --acp-execution-engine managed`）を起動するチャネルファクトリーを作る。
// ACP（Agent Client Protocol）の子プロセスとの通信路（チャネル）を生成する仕組みは
// @qwen-code/acp-bridge の createSpawnChannelFactory() に任せ、引数を 1 つ足すだけの薄いラッパー。
// 呼び出し元: managed-execution-engine.ts の createManagedExecutionEngine()。
import type { ChannelFactory } from '@qwen-code/acp-bridge/channel';
import {
  createSpawnChannelFactory,
  type SpawnChannelFactoryOptions,
} from '@qwen-code/acp-bridge/spawnChannel';

/**
 * The Managed engine's host for one paired workspace runtime: the same
 * `qwen --acp` child as Legacy, in its private Managed mode. Given the
 * runtime's Legacy factory options, both children share its process
 * registry, heap policy and idle reclamation, so the daemon budgets count the
 * Managed child too. The Bridge starts it only for a session that selects
 * Managed.
 *
 * 日本語
 * ペアになった 1 つのワークスペースランタイムにおける、Managed エンジンのホスト。Legacy と同じ
 * `qwen --acp` 子プロセスを、非公開の Managed モードで動かす。ランタイムの Legacy 用ファクトリー
 * オプションを受け取るので、2 つの子プロセスはプロセスレジストリ・ヒープ方針・アイドル時の回収を共有し、
 * デーモンの予算（プロセス数など）は Managed 側の子プロセスも数に含める。Bridge がこれを起動するのは、
 * Managed を選択したセッションに対してだけである。
 * 【補足】既存の extraArgs を保ったまま末尾に `--acp-execution-engine managed` を追加する
 * （オプション定義は packages/cli/src/config/config.ts）。`...options` はスプレッド構文で、
 * オブジェクトの浅いコピーに extraArgs だけを上書きしている。
 */
export function createManagedEngineChannelFactory(
  options: SpawnChannelFactoryOptions = {},
): ChannelFactory {
  return createSpawnChannelFactory({
    ...options,
    extraArgs: [
      ...(options.extraArgs ?? []),
      '--acp-execution-engine',
      'managed',
    ],
  });
}
