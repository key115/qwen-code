/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 1 つのワークスペースランタイム用の「Managed 実行エンジン」オブジェクトを作る。
// エンジンは 2 つの要素からなる:
// - factory: Managed モードの ACP 子プロセスを起動するチャネルファクトリー（managed-engine-channel-factory.ts）
// - evaluate: セッションを Managed で動かしてよいかの互換性評価（config/managed-compatibility.ts）
// 呼び出し元: run-qwen-serve.ts（ランタイムごとに createManagedExecutionEngine を呼ぶ）。
// 実際にどちらのエンジンを使うかは session-execution-engine-selector.ts が evaluate の結果を見て決める。
// 【推測】M2 / M3 は Managed 実行エンジン導入計画のマイルストーン名（M2 = 子プロセスホスト、M3 = 互換性評価）。
import type { SpawnChannelFactoryOptions } from '@qwen-code/acp-bridge/spawnChannel';
import {
  evaluateManagedCompatibility,
  type ManagedCompatibilityRuntime,
} from '../config/managed-compatibility.js';
import { createManagedEngineChannelFactory } from './managed-engine-channel-factory.js';
import type { ManagedExecutionEngine } from './session-execution-engine-selector.js';

export interface ManagedExecutionEngineOptions {
  /**
   * The runtime's own Legacy factory options. Both children then share its
   * process registry, heap policy, idle reclamation, pipe limits and
   * diagnostics, and the daemon's process budget counts both.
   *
   * 日本語
   * そのランタイム自身の Legacy 用ファクトリーオプション。これにより 2 つの子プロセスはプロセスレジストリ・
   * ヒープ方針・アイドル時の回収・パイプ上限・診断情報を共有し、デーモンのプロセス予算は両方を数える。
   */
  readonly legacy: SpawnChannelFactoryOptions;
  /** The M3 evaluation's view of the runtime, read once per selection. （M3 評価から見たランタイムの情報。選択 1 回につき 1 度読まれる。） */
  readonly host: ManagedCompatibilityRuntime;
}

/**
 * The Managed engine of one paired workspace runtime: the M2 child host plus
 * the M3 evaluation the selector consults before it lets a new session, or a
 * Managed owner's restore, run here. Building it starts no host, worker or
 * compatibility scan; the Bridge starts the child only for a session that
 * selects Managed.
 *
 * 日本語
 * ペアになった 1 つのワークスペースランタイムの Managed エンジン。M2 の子プロセスホストと、
 * 新しいセッション（または Managed 所有セッションの復元）をここで動かしてよいか選択器が事前に問い合わせる
 * M3 評価から成る。これを組み立てても、ホスト・ワーカー・互換性スキャンは何も起動しない（遅延実行）。
 * 子プロセスを起動するのは、Managed を選択したセッションに対して Bridge が行うときだけである。
 * 【補足】evaluate はセッション要求の workspaceCwd と（指定されていれば）approvalMode を互換性評価に渡す。
 * `...(cond ? { approvalMode } : {})` は、値が undefined のときにキー自体を含めないための定番の書き方
 * （「キーあり・値 undefined」と「キーなし」は JS では区別されうるため、後者に揃えている）。
 */
export function createManagedExecutionEngine(
  options: ManagedExecutionEngineOptions,
): ManagedExecutionEngine {
  return {
    factory: createManagedEngineChannelFactory(options.legacy),
    evaluate: (selection) =>
      evaluateManagedCompatibility(
        {
          workspaceCwd: selection.request.workspaceCwd,
          ...(selection.request.approvalMode !== undefined
            ? { approvalMode: selection.request.approvalMode }
            : {}),
        },
        options.host,
      ),
  };
}
