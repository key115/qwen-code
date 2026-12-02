/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ランタイムツール呼び出し（executionCallId 単位）の二重送出（dispatch）を防ぐ
// プロセス内のゲート。状態は dispatch（送出中）→ handed_off（Harness から切り離された後もランタイムが保持）→
// settled（確定）と進む。セッションごとに 1 つのゲートをモジュールレベルの Map で共有する。
// 主な利用箇所: managed-harness-factory.ts（ツール実行の送出前に claim、終了時に settle）。
import { ManagedSessionConflictError } from './managed-session-authority.js';
import type { ManagedSessionKey } from './managed-session-records.js';

export type ManagedRuntimeDispatchState = 'dispatch' | 'handed_off' | 'settled';

/**
 * Settled entries are a fast in-process tripwire only. Inside an open turn the
 * checkpoint's `tools.items` refuses a repeat dispatch; across a turn boundary
 * `tools` is reset to null, so for an older id this window is the only
 * in-process refusal and nothing durable re-refuses it. Its size is therefore
 * a replay-protection decision as well as a memory one.
 *
 * 日本語
 * settled のエントリは、プロセス内の高速な仕掛け線（tripwire）にすぎない。開いているターンの中では、
 * チェックポイントの `tools.items` が繰り返しの送出を拒否する。しかしターン境界をまたぐと `tools` は null に
 * リセットされるので、古い ID についてはこのウィンドウがプロセス内で唯一の拒否手段であり、永続的に再拒否する
 * ものは何もない。したがってこのサイズは、メモリの判断であると同時にリプレイ防止の判断でもある。
 */
export const MANAGED_RUNTIME_DISPATCH_SETTLED_LIMIT = 1024;

/**
 * Process-local coordinator gate: one executionCallId is dispatched at most
 * once while its state is retained; settled states past
 * MANAGED_RUNTIME_DISPATCH_SETTLED_LIMIT are pruned, so the in-process
 * refusal is a bounded window, not a durable fence. Handoff keeps the
 * original invocation after Harness detach; settle is the only legal end.
 * Worker loss across process restart is recovery blocked, not a second
 * dispatch.
 *
 * 日本語
 * プロセスローカルなコーディネーターのゲート: 状態が保持されている間、1 つの executionCallId は高々 1 回だけ
 * 送出される。MANAGED_RUNTIME_DISPATCH_SETTLED_LIMIT を超えた settled 状態は刈り込まれるので、プロセス内の拒否は
 * 有限のウィンドウであって、永続的なフェンスではない。ハンドオフは Harness の切り離し後も元の呼び出しを保持し、
 * settle が唯一の正当な終了である。プロセス再起動をまたいだワーカー喪失は「回復ブロック」となり、
 * 2 回目の送出にはならない。
 */
export class ManagedRuntimeDispatchGate {
  private readonly states = new Map<string, ManagedRuntimeDispatchState>();

  // 【補足】送出権を取る。既に何らかの状態があれば（送出中・ハンドオフ済み・確定済み）競合エラー。
  claim(executionCallId: string): void {
    const current = this.states.get(executionCallId);
    if (current !== undefined) {
      throw new ManagedSessionConflictError(
        'runtime invocation already dispatched.',
      );
    }
    this.states.set(executionCallId, 'dispatch');
  }

  // 【補足】送出前に中止した場合に権利を返す（dispatch 状態のときだけ削除）。
  unclaim(executionCallId: string): void {
    if (this.states.get(executionCallId) === 'dispatch') {
      this.states.delete(executionCallId);
    }
  }

  // 【補足】ハンドオフ済みにする（既にハンドオフ済み・確定済みなら何もしない）。
  handoff(executionCallId: string): void {
    const current = this.states.get(executionCallId);
    if (current === 'handed_off' || current === 'settled') return;
    this.states.set(executionCallId, 'handed_off');
  }

  settle(executionCallId: string): void {
    const current = this.states.get(executionCallId);
    if (current === 'settled') return;
    // Move the id to the tail: the window is pruned by map order, and an id
    // claimed early but settled late must not be the first one evicted.
    // ID を末尾へ移す: ウィンドウは Map の挿入順で刈り込まれるので、早く claim されて遅く確定した ID が
    // 最初に追い出されてはならない（JS の Map は挿入順を保持する。delete → set で末尾に移動）。
    this.states.delete(executionCallId);
    this.states.set(executionCallId, 'settled');
    this.pruneSettled();
  }

  /**
   * In-flight and handed-off entries are never dropped: they are what refuses
   * a second dispatch before the durable checkpoint records the call. Only
   * settled ones are pruned, oldest first.
   *
   * 日本語
   * 実行中とハンドオフ済みのエントリは決して削除しない: 永続チェックポイントが呼び出しを記録する前に
   * 2 回目の送出を拒否するのはこれらだから。刈り込むのは settled のものだけで、古い順に削除する。
   */
  private pruneSettled(): void {
    if (this.states.size <= MANAGED_RUNTIME_DISPATCH_SETTLED_LIMIT) return;
    for (const [executionCallId, state] of this.states) {
      if (this.states.size <= MANAGED_RUNTIME_DISPATCH_SETTLED_LIMIT) return;
      if (state === 'settled') this.states.delete(executionCallId);
    }
  }

  state(executionCallId: string): ManagedRuntimeDispatchState | undefined {
    return this.states.get(executionCallId);
  }

  isHandedOff(executionCallId: string): boolean {
    return this.states.get(executionCallId) === 'handed_off';
  }
}

// 【補足】セッションキー（テナント・ワークスペース・セッション）ごとのゲート。プロセス終了まで残る。
const gates = new Map<string, ManagedRuntimeDispatchGate>();

function gateKey(sessionKey: ManagedSessionKey): string {
  return `${sessionKey.tenantId}\0${sessionKey.workspaceId}\0${sessionKey.sessionId}`;
}

// 【補足】セッションのゲートを取得（なければ作成）する。
export function managedRuntimeDispatchGate(
  sessionKey: ManagedSessionKey,
): ManagedRuntimeDispatchGate {
  const id = gateKey(sessionKey);
  const existing = gates.get(id);
  if (existing !== undefined) return existing;
  const created = new ManagedRuntimeDispatchGate();
  gates.set(id, created);
  return created;
}

// 【補足】テスト間でグローバル状態を消すためのテスト専用関数。
export function resetManagedRuntimeDispatchGatesForTest(): void {
  gates.clear();
}
