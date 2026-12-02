/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 物理的な監視がワーカー側（リモートの cgroup）で既に起動している Monitor 向けの
// MonitorWatchExecutor 実装。行と終了イベントは HostedShellPublisher（hosted-shell-publisher.ts）の
// モニター用ファンアウトから届くので、start() はオブザーバーを登録するだけで、実際のプロセス起動は行わない。
// 停止は HostedWorkspaceBroker.monitorControl() に 'monitor-stop' を送り、ワーカーが 'exited' を返した場合だけ
// 停止が証明されたとみなす。
// 主な呼び出し元: hosted-workspace-tool-turn.ts（new HostedMonitorRemoteExecutor(...) を HostedMonitorLoop に注入）。
import type { ManagedSessionKey } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { HostedShellPublisher } from './hosted-shell-publisher.js';
import type { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import type {
  MonitorWatchExecutor,
  MonitorWatchHandle,
} from './hosted-monitor-loop.js';

// H3 of #12827: the hosted observation loop's executor for a remote watch
// whose physical side already started (worker-side cgroup spawn). Lines
// and its end arrive backwards through the session publisher's monitor
// fan-out; this bridge binds those to the loop's executor shape. The watch
// runs nowhere in this process, so the handle carries no supervised unit
// and its terminate asks the worker through the Runtime's `monitor-stop`:
// only the worker's exit evidence proves the stop, and anything else —
// an unproven answer, a refusal, no answer — parks the record instead of
// settling a stop the physical side never confirmed (#13896).
//
// 日本語
// #12827 の H3: 物理側が既に起動している（ワーカー側の cgroup で spawn 済みの）リモート監視のための、
// hosted 観測ループの実行器。行と終了はセッション発行側（publisher）のモニターファンアウトを通って逆向きに届き、
// このブリッジはそれらをループの実行器の形に結び付ける。監視はこのプロセス内のどこでも動いていないので、
// ハンドルは監視下のユニットを持たず、terminate はランタイムの `monitor-stop` を通じてワーカーに依頼する:
// 停止を証明するのはワーカーの終了証跡だけであり、それ以外 — 証明のない応答、拒否、無応答 — は、
// 物理側が確認していない停止を確定させる代わりに記録を保留（park）させる（#13896）。

export class HostedMonitorRemoteExecutor implements MonitorWatchExecutor {
  constructor(
    private readonly publisher: HostedShellPublisher,
    private readonly watch: {
      readonly broker: Pick<HostedWorkspaceBroker, 'monitorControl'>;
      readonly sessionKey: ManagedSessionKey;
      /** The execution that started the watch. （監視を開始した実行） */
      readonly executionCallId: string;
      /** The Runtime call the worker derived the watch's unit from. （ワーカーが監視のユニットを導出した元のランタイム呼び出し） */
      readonly runtimeCallId: string;
    },
  ) {}

  // 【補足】既に物理側で開始済みなので、オブザーバー（onLine/onExit）を unitName で登録し、
  // 開始済みの受領証とハンドルを即座に返す。
  start(
    command: Readonly<Record<string, unknown>>,
    onLine: (line: string) => void,
    onExit: (failed: boolean) => Promise<void> | void,
    identity: { readonly unitName: string; readonly cwd?: string },
  ): Promise<MonitorWatchHandle> {
    this.publisher.setMonitorObserver(identity.unitName, { onLine, onExit });
    return Promise.resolve({
      receipt: {
        unitName: identity.unitName,
        started: true,
      },
      terminate: () => this.stop(),
    });
  }

  // 【補足】停止要求。ワーカーが 'exited' と答えたときだけ true（停止証明あり）。
  // 例外（拒否・通信失敗）も false として扱い、呼び出し側（HostedMonitorLoop）が記録を保留させる。
  private async stop(): Promise<boolean> {
    try {
      const view = await this.watch.broker.monitorControl({
        kind: 'monitor-stop',
        sessionKey: this.watch.sessionKey,
        operationId: this.watch.executionCallId,
        targetOperationId: this.watch.runtimeCallId,
      });
      return view.state === 'exited';
    } catch {
      return false;
    }
  }
}
