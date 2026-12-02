/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ManagedBackgroundShellRegistry,
  type BackgroundShellReceipt,
} from './managed-background-shell-registry.js';
import type { ManagedChildRunProcess } from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-supervisor.js';
import type {
  ManagedShellCapturePublisher,
  ManagedShellCaptureSink,
} from './managed-runtime-tool-executor.js';
import type { ToolResultExpectedIdentity } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result-store.js';

// H3 of #12827: the managed-runtime worker's registry of supervised
// Monitor watches. Monitor maintenance is physically identical to the
// background Shell's — session holds, supervisor evidence ends, finished
// receipts retained until the worker ends, ordered drains — so this class
// delegates to the Shell registry rather than copying its machinery, while
// keeping the Monitor keyspace and quota bucket entirely its own.
//
// 日本語
// #12827 の H3: Managed Runtime ワーカーが持つ、監督下の Monitor 監視（watch）のレジストリ。
// Monitor の維持管理は、バックグラウンド Shell のものと物理的に同一である
// （セッションの保持（hold）、スーパーバイザーの証拠に基づく終了、終了したレシート（receipt）を
// ワーカー終了まで保持、順序立ったドレイン）。そのためこのクラスは仕組みをコピーせず
// Shell 用レジストリに処理を委譲しつつ、Monitor のキー空間とクォータ枠は完全に独立させている。
//
// 【補足】このファイルの役割: ManagedBackgroundShellRegistry の別インスタンスを内部に持つ
// 薄いラッパー（委譲パターン）。別インスタンスにすることで Shell と Monitor の件数上限や
// unitName の名前空間が混ざらない。
// 主な利用元: managed-runtime-tool-executor.ts（Monitor 起動時の register、件数上限の
// countBySession、ワーカー終了時の stopAll）、managed-monitor-runtime.ts（status/stop 応答）、
// managed-context-worker.ts（生成）。

export class ManagedMonitorRegistry {
  private readonly physical: ManagedBackgroundShellRegistry;

  // 【補足】eofGraceMs はプロセス終了後に stdout/stderr パイプの EOF を待つ猶予（Shell レジストリへそのまま渡す。省略時 5 秒）。
  constructor(eofGraceMs?: number) {
    this.physical = new ManagedBackgroundShellRegistry(eofGraceMs);
  }

  // 【補足】`get` はゲッター（プロパティ風に registry.size と書ける。Java の getSize() に相当）。
  // hasActivity はドレイン判定（managed-runtime-tool-executor.ts）で使われる。
  get size(): number {
    return this.physical.size;
  }

  get hasActivity(): boolean {
    return this.physical.hasActivity;
  }

  /** Read-only: a watching entry holds its Session's Runtime. （読み取り専用: 監視中のエントリーは、そのセッションのランタイムを保持（hold）し続ける） */
  hasHolds(sessionId: string): boolean {
    return this.physical.hasHolds(sessionId);
  }

  // 【補足】セッションごとの監視数。セッションあたりの Monitor 数上限チェックに使われる。
  countBySession(sessionId: string): number {
    return this.physical.countBySession(sessionId);
  }

  /** Registers a watching unit started by the admission flow. （受付フローで起動された監視ユニットを登録する） */
  // 【補足】process は監督下の子プロセス、sink/publisher は出力の永続キャプチャ先、
  // identity はツール結果の期待される身元。戻り値は監視の終了（完了処理）時に解決されるレシートの Promise。
  register(params: {
    unitName: string;
    sessionId: string;
    process: ManagedChildRunProcess;
    sink: ManagedShellCaptureSink;
    publisher: ManagedShellCapturePublisher;
    identity: ToolResultExpectedIdentity;
  }): Promise<BackgroundShellReceipt> {
    return this.physical.register(params);
  }

  /** The live registration of one unit — or nothing if it already ended. （1 ユニットの生きた登録情報。既に終了していれば何も返さない） */
  describe(unitName: string): { readonly sessionId: string } | undefined {
    return this.physical.describe(unitName);
  }

  /** The retained receipt of a watch that ended on this worker. （このワーカー上で終了した監視の、保持されているレシート） */
  describeFinished(unitName: string):
    | {
        readonly sessionId: string;
        readonly receipt: BackgroundShellReceipt;
      }
    | undefined {
    return this.physical.describeFinished(unitName);
  }

  /**
   * Stops one watch with the same supervisor evidence rules as a Shell:
   * an end it cannot prove keeps every hold.
   *
   * 日本語
   * Shell と同じスーパーバイザー証拠ルールで 1 つの監視を停止する:
   * 終了を証明できない場合は、すべての保持（hold）を維持する。
   * 【補足】graceMs は強制終了に移る前の猶予時間（ミリ秒）。
   */
  async terminate(
    unitName: string,
    graceMs: number,
  ): Promise<BackgroundShellReceipt | undefined> {
    return this.physical.terminate(unitName, graceMs);
  }

  /** Ordered close of one Session's watches with the Shell-side bounds. （1 セッションの監視を、Shell 側と同じ制限のもとで順序立てて閉じる） */
  async stopSession(sessionId: string, graceMs: number): Promise<void> {
    await this.physical.stopSession(sessionId, graceMs);
  }

  /** The worker-end drain: stop every watch everywhere, like the Shells. （ワーカー終了時のドレイン: Shell と同様に全セッションのすべての監視を停止する） */
  async stopAll(graceMs: number): Promise<void> {
    await this.physical.stopAll(graceMs);
  }
}
