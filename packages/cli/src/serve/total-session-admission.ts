/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン全体（全ワークスペースのブリッジ合計）での「新規セッション」
// 受け入れ制御。新しいセッションを作る/読み込む前にブリッジから admit() が呼ばれ、
// 1. そのワークスペースが排出（drain、削除・置き換えのための終了処理）中なら WorkspaceDrainingError、
// 2. CPU 負荷やイベントループ遅延で過負荷なら SystemOverloadedError、
// 3. 稼働中セッション数 + 受け入れ処理中の数が上限（maxTotalSessions）以上なら
//    TotalSessionLimitExceededError
// を投げる。通過すると予約（reservation）を返し、ブリッジはセッション確立後や失敗時に release() する。
// 生成: run-qwen-serve.ts（runtime.createTotalSessionAdmissionController）と server.ts（createServeApp）。
// admit は各ブリッジの
// BridgeOptions.freshSessionAdmission に渡され、drain 系メソッドはワークスペース削除処理から呼ばれる。

import {
  SystemOverloadedError,
  TotalSessionLimitExceededError,
  WorkspaceDrainingError,
  type BridgeFreshSessionAdmission,
  type BridgeFreshSessionAdmissionContext,
  type BridgeFreshSessionReservation,
} from './acp-session-bridge.js';
import type { LoadAdmissionSnapshot } from './load-admission.js';

// 【補足】稼働中セッション数を持つもの（実体は AcpSessionBridge）。必要なプロパティだけの小さな型にして、
// テストでモックしやすくしている。
interface SessionCountSource {
  readonly sessionCount: number;
}

// 【補足】maxTotalSessions: 未指定・0・Infinity は無制限。getBridges: 現在の全ブリッジを返す関数
// （ワークスペースの追加・削除に追従するため値でなく関数で受け取る）。loadAdmission: 負荷状況の取得元。
export interface TotalSessionAdmissionOptions {
  readonly maxTotalSessions?: number;
  readonly getBridges: () => readonly SessionCountSource[];
  readonly loadAdmission?: { snapshot: () => LoadAdmissionSnapshot };
}

// 【補足】liveCount: 稼働中セッション数、inFlight: 受け入れ済みでまだ確立していない（予約中の）数。
export interface TotalSessionAdmissionSnapshot {
  readonly liveCount: number;
  readonly inFlight: number;
}

export interface TotalSessionAdmissionController {
  readonly admit: BridgeFreshSessionAdmission;
  readonly snapshot: () => TotalSessionAdmissionSnapshot;
  readonly snapshotForWorkspace: (
    workspaceCwd: string,
  ) => TotalSessionAdmissionSnapshot;
  readonly beginWorkspaceDrain: (workspaceCwd: string) => void;
  readonly cancelWorkspaceDrain: (workspaceCwd: string) => void;
  readonly completeWorkspaceDrain: (workspaceCwd: string) => void;
}

// 【補足】状態（inFlight 等）はクロージャ内に閉じ込め、メソッド群をまとめたオブジェクトを返す
// ファクトリ関数（Java ならクラスの private フィールド + public メソッドに相当）。
export function createTotalSessionAdmissionController({
  maxTotalSessions,
  getBridges,
  loadAdmission,
}: TotalSessionAdmissionOptions): TotalSessionAdmissionController {
  let inFlight = 0;
  const inFlightByWorkspace = new Map<string, number>();
  const drainingWorkspaces = new Set<string>();
  const limit =
    maxTotalSessions === undefined ||
    maxTotalSessions === 0 ||
    maxTotalSessions === Number.POSITIVE_INFINITY
      ? Number.POSITIVE_INFINITY
      : maxTotalSessions;

  return {
    admit(
      context: BridgeFreshSessionAdmissionContext,
    ): BridgeFreshSessionReservation {
      if (drainingWorkspaces.has(context.workspaceCwd)) {
        throw new WorkspaceDrainingError(context.workspaceCwd);
      }
      // 【補足】`Object.assign(new Error(...), {...})` はエラーオブジェクトに操作種別やワークスペースなどの
      // 文脈情報を後付けする書き方（HTTP エラー応答やログに使われる）【推測】。
      const load = loadAdmission?.snapshot();
      if (load?.overloaded) {
        throw Object.assign(
          new SystemOverloadedError(
            load.reason ?? 'cpu_load',
            load.loadRatio,
            load.eventLoopLagP99Ms,
          ),
          {
            operation: context.operation,
            workspaceCwd: context.workspaceCwd,
            ...(context.sessionId ? { sessionId: context.sessionId } : {}),
            ...(context.sourceSessionId
              ? { sourceSessionId: context.sourceSessionId }
              : {}),
          },
        );
      }
      if (limit !== Number.POSITIVE_INFINITY) {
        if (getLiveCount(getBridges()) + inFlight >= limit) {
          throw Object.assign(new TotalSessionLimitExceededError(limit), {
            operation: context.operation,
            workspaceCwd: context.workspaceCwd,
            ...(context.sessionId ? { sessionId: context.sessionId } : {}),
            ...(context.sourceSessionId
              ? { sourceSessionId: context.sourceSessionId }
              : {}),
          });
        }
      }

      // 【補足】予約を記録し、冪等な release() を持つ予約ハンドルを返す。ワークスペース別の数は
      // 0 になったら Map から消す（削除済みワークスペースのキーが残り続けないように）。
      inFlight++;
      inFlightByWorkspace.set(
        context.workspaceCwd,
        (inFlightByWorkspace.get(context.workspaceCwd) ?? 0) + 1,
      );
      let released = false;
      return {
        release() {
          if (released) return;
          released = true;
          inFlight--;
          const workspaceInFlight =
            (inFlightByWorkspace.get(context.workspaceCwd) ?? 1) - 1;
          if (workspaceInFlight <= 0) {
            inFlightByWorkspace.delete(context.workspaceCwd);
          } else {
            inFlightByWorkspace.set(context.workspaceCwd, workspaceInFlight);
          }
        },
      };
    },
    snapshot() {
      return { liveCount: getLiveCount(getBridges()), inFlight };
    },
    snapshotForWorkspace(workspaceCwd) {
      return {
        // Per-workspace live sessions remain bridge-owned; removal reads
        // `runtime.bridge.sessionCount`. This controller only owns admission
        // reservations, so the aggregate snapshot shape uses zero here.
        // ワークスペース単位の稼働中セッション数は引き続きブリッジの管理下にある。削除処理は
        // `runtime.bridge.sessionCount` を読む。このコントローラーが所有するのは受け入れの予約だけなので、
        // 合計用スナップショットと同じ形にそろえるため、ここでは 0 を入れている。
        liveCount: 0,
        inFlight: inFlightByWorkspace.get(workspaceCwd) ?? 0,
      };
    },
    // 【補足】排出の開始/取り消し/完了。開始すると、そのワークスペースへの新規受け入れを拒否する。
    // 取り消しと完了はどちらも拒否を解除する（完了後は同じパスのワークスペースを再登録できる【推測】）。
    beginWorkspaceDrain(workspaceCwd) {
      drainingWorkspaces.add(workspaceCwd);
    },
    cancelWorkspaceDrain(workspaceCwd) {
      drainingWorkspaces.delete(workspaceCwd);
    },
    completeWorkspaceDrain(workspaceCwd) {
      drainingWorkspaces.delete(workspaceCwd);
    },
  };
}

function getLiveCount(bridges: readonly SessionCountSource[]): number {
  return bridges.reduce((sum, bridge) => sum + bridge.sessionCount, 0);
}
