/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: workspace-voice-coordinator.ts の WorkspaceVoiceCoordinator
// （音声セッションの同時実行数上限と、ワークスペースランタイムの停止処理との連携を担う）の単体テスト。
// - acquire() で得るリース（lease: 使用権）の容量共有・二重解放の安全性
// - drain（新規受付停止）/ complete（停止確定）/ cancel（停止取り消し）/ dispose（破棄）の状態遷移
// - 同じ workspaceId でも別インスタンス（再追加されたランタイム）は独立して扱うこと
// を検証する。本番では packages/cli/src/serve/server.ts と voice-ws.ts から使われる。
import { describe, expect, it, vi } from 'vitest';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import {
  MAX_CONCURRENT_VOICE_SESSIONS,
  VoiceLeaseAbortError,
  WorkspaceVoiceCoordinator,
} from './workspace-voice-coordinator.js';

// 【補足】WorkspaceRuntime の最小限の偽物。コーディネーターはオブジェクトの同一性（参照）を
// キーに状態を持つため、workspaceId 以外のプロパティは不要。
function runtime(id: string): WorkspaceRuntime {
  return { workspaceId: id } as WorkspaceRuntime;
}

describe('WorkspaceVoiceCoordinator', () => {
  // 【補足】上限（MAX_CONCURRENT_VOICE_SESSIONS）はランタイムをまたいで共有される。1 つ目の
  // ランタイムで上限まで取ると 2 つ目は 'capacity' で拒否される。release() を 2 回呼んでも
  // 1 枠しか戻らない（冪等）が、その 1 枠で 2 つ目が受け付けられることを確認する。
  it('shares capacity across runtimes and releases it exactly once', () => {
    const coordinator = new WorkspaceVoiceCoordinator();
    const first = runtime('first');
    const second = runtime('second');
    const leases = Array.from({ length: MAX_CONCURRENT_VOICE_SESSIONS }, () =>
      coordinator.acquire(first),
    );
    expect(leases.every((item) => item.kind === 'admitted')).toBe(true);
    expect(coordinator.acquire(second)).toEqual({
      kind: 'rejected',
      reason: 'capacity',
    });
    const lease = leases[0];
    if (!lease || lease.kind !== 'admitted') throw new Error('expected lease');
    lease.lease.release();
    lease.lease.release();
    expect(coordinator.acquire(second).kind).toBe('admitted');
  });

  // 【補足】beginWorkspaceDrain() は新規 acquire を 'draining' で拒否するが、既存リースは
  // 中断しない。その後 disposeRuntime() で既存リースの signal が VoiceLeaseAbortError
  // （kind = 破棄理由）付きで中断される。dispose の Promise はリース解放後に解決する。
  it('drains new work without aborting existing work and aborts on disposal', async () => {
    const coordinator = new WorkspaceVoiceCoordinator();
    const target = runtime('target');
    const admitted = coordinator.acquire(target);
    if (admitted.kind !== 'admitted') throw new Error('expected lease');
    coordinator.beginWorkspaceDrain(target);
    expect(admitted.lease.signal.aborted).toBe(false);
    expect(coordinator.getWorkspaceActivity(target)).toBe(1);
    expect(coordinator.acquire(target)).toEqual({
      kind: 'rejected',
      reason: 'draining',
    });
    const dispose = coordinator.disposeRuntime(target, 'workspace_removed');
    expect(admitted.lease.signal.aborted).toBe(true);
    expect(admitted.lease.signal.reason).toMatchObject({
      name: 'VoiceLeaseAbortError',
      kind: 'workspace_removed',
    });
    admitted.lease.release();
    await dispose;
  });

  // 【補足】解放されないリースがあっても disposeRuntime() は 5 秒（DISPOSE_WAIT_MS）で待機を
  // 打ち切る。ただしリースを勝手に解放はせず（activity は 1 のまま）、タイマーも残さない。
  // 後で release() されたら状態が片付く（private な states を ['states'] で覗いて確認）。
  it('stops disposal waiting after five seconds without releasing an active lease', async () => {
    vi.useFakeTimers();
    try {
      const coordinator = new WorkspaceVoiceCoordinator();
      const target = runtime('target');
      const admitted = coordinator.acquire(target);
      if (admitted.kind !== 'admitted') throw new Error('expected lease');

      const dispose = coordinator.disposeRuntime(target, 'workspace_removed');
      await vi.advanceTimersByTimeAsync(5_000);
      await dispose;

      expect(coordinator.getWorkspaceActivity(target)).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
      admitted.lease.release();
      expect(coordinator.getWorkspaceActivity(target)).toBe(0);
      expect(coordinator['states'].has(target)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】completeWorkspaceDrain()（停止確定）で既存リースが中断され、最後のリース解放時に
  // ランタイムの状態エントリが削除される（メモリリーク防止）。
  it('aborts active leases when a workspace drain completes', () => {
    const coordinator = new WorkspaceVoiceCoordinator();
    const target = runtime('target');
    const admitted = coordinator.acquire(target);
    if (admitted.kind !== 'admitted') throw new Error('expected lease');

    coordinator.completeWorkspaceDrain(target);

    expect(admitted.lease.signal.aborted).toBe(true);
    expect(coordinator.getWorkspaceActivity(target)).toBe(1);
    admitted.lease.release();
    expect(coordinator.getWorkspaceActivity(target)).toBe(0);
    expect(coordinator['states'].has(target)).toBe(false);
  });

  // 【補足】未確定の drain は cancelWorkspaceDrain() で取り消せ、再び受け付けるようになる。
  // 一方、completeWorkspaceDrain() 後の cancel は無視され、draining のまま拒否が続く。
  it('cancels an unfinished drain but cannot reactivate a completed drain', () => {
    const coordinator = new WorkspaceVoiceCoordinator();
    const target = runtime('target');

    coordinator.beginWorkspaceDrain(target);
    expect(coordinator.acquire(target)).toEqual({
      kind: 'rejected',
      reason: 'draining',
    });

    coordinator.cancelWorkspaceDrain(target);
    expect(coordinator['states'].has(target)).toBe(false);
    const admitted = coordinator.acquire(target);
    if (admitted.kind !== 'admitted') throw new Error('expected lease');

    coordinator.completeWorkspaceDrain(target);
    coordinator.cancelWorkspaceDrain(target);
    expect(coordinator['states'].get(target)?.draining).toBe(true);
    expect(coordinator.acquire(target)).toEqual({
      kind: 'rejected',
      reason: 'draining',
    });
    admitted.lease.release();
  });

  // 【補足】同じ workspaceId でワークスペースが削除→再追加された場合、新旧ランタイムは
  // 別オブジェクトとして独立に管理される。旧ランタイムの drain/dispose が新ランタイムの
  // 受付やリース数に影響しないことを検証する。
  it('keeps a re-added runtime generation independent from old leases', async () => {
    const coordinator = new WorkspaceVoiceCoordinator();
    const oldRuntime = runtime('same-id');
    const newRuntime = runtime('same-id');
    const oldAdmission = coordinator.acquire(oldRuntime);
    if (oldAdmission.kind !== 'admitted') throw new Error('expected lease');

    coordinator.beginWorkspaceDrain(oldRuntime);
    const newAdmission = coordinator.acquire(newRuntime);
    expect(newAdmission.kind).toBe('admitted');
    const disposal = coordinator.disposeRuntime(
      oldRuntime,
      'workspace_removed',
    );
    oldAdmission.lease.release();
    await disposal;

    expect(coordinator.getWorkspaceActivity(oldRuntime)).toBe(0);
    expect(coordinator.getWorkspaceActivity(newRuntime)).toBe(1);
    if (newAdmission.kind === 'admitted') newAdmission.lease.release();
  });

  // 【補足】一度もリースを取得していないランタイム（構築に失敗した等）を破棄しても、
  // 以後そのランタイムへの acquire は 'draining' で拒否される。
  it('rejects a disposed runtime that never acquired a lease', async () => {
    const coordinator = new WorkspaceVoiceCoordinator();
    const target = runtime('failed-construction');

    await coordinator.disposeRuntime(target, 'workspace_removed');

    expect(coordinator.getWorkspaceActivity(target)).toBe(0);
    expect(coordinator.acquire(target)).toEqual({
      kind: 'rejected',
      reason: 'draining',
    });
  });

  // 【補足】デーモン停止による中断は、メッセージ文字列ではなく kind: 'daemon_shutdown' で
  // 判別できることを検証する。voice-ws.ts は kind を見て close 理由を決めるため。
  it('tags daemon shutdown aborts independently of their message', async () => {
    const coordinator = new WorkspaceVoiceCoordinator();
    const target = runtime('target');
    const admitted = coordinator.acquire(target);
    if (admitted.kind !== 'admitted') throw new Error('expected lease');

    const disposal = coordinator.disposeRuntime(target, 'daemon_shutdown');

    expect(admitted.lease.signal.reason).toBeInstanceOf(VoiceLeaseAbortError);
    expect(admitted.lease.signal.reason).toMatchObject({
      kind: 'daemon_shutdown',
    });
    admitted.lease.release();
    await disposal;
  });
});
