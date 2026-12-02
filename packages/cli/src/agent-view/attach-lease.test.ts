/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./attach-lease.ts の AgentViewAttachLeaseManager の単体テスト。
// Agent View（バックグラウンドの監視プロセス上で動くセッションにターミナルから後でアタッチする仕組み）で、
// 1 セッションに同時に 1 つのターミナルだけがアタッチできるよう、有効期限付きのリース（排他ロック）を発行・
// 延長（heartbeat）・解放（release）・期限切れ（expire）させる処理を検証する。
// 本体は supervisor-process.ts の beginAttach() などから使われる。
// 時刻は fakeClock（ファイル末尾）で注入し、実時間に依存せず期限切れを決定的に再現する。
import { describe, expect, it } from 'vitest';
import {
  AgentViewAttachLeaseManager,
  MAX_AGENT_VIEW_ATTACH_LEASE_TTL_MS,
} from './attach-lease.js';

describe('AgentViewAttachLeaseManager', () => {
  // 【補足】未アタッチのセッションでリースを取得すると、取得時刻・最終ハートビート時刻・期限（+defaultTtlMs）が
  // ISO 8601 文字列で返ること。
  it('acquires a lease for an unattached session', () => {
    const clock = fakeClock('2026-07-17T00:00:00.000Z');
    const manager = new AgentViewAttachLeaseManager({
      now: clock.now,
      createLeaseId: () => 'lease-1',
      defaultTtlMs: 1000,
    });

    expect(manager.acquire('session-1', { clientId: 'terminal-1' })).toEqual({
      ok: true,
      lease: {
        sessionId: 'session-1',
        leaseId: 'lease-1',
        clientId: 'terminal-1',
        acquiredAt: '2026-07-17T00:00:00.000Z',
        lastHeartbeatAt: '2026-07-17T00:00:00.000Z',
        expiresAt: '2026-07-17T00:00:01.000Z',
      },
    });
  });

  // 【補足】ID 生成関数を注入しなければ UUID（randomUUID）形式のリース ID が使われる。
  // `if (result.ok)` は判別可能ユニオンの絞り込みで、ok が true のときだけ result.lease.leaseId に型安全にアクセスできる。
  it('uses a random lease id when no id factory is provided', () => {
    const manager = new AgentViewAttachLeaseManager();
    const result = manager.acquire('session-1');

    expect(result).toMatchObject({
      ok: true,
      lease: {
        sessionId: 'session-1',
      },
    });
    if (result.ok) {
      expect(result.lease.leaseId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      );
    }
  });

  // 【補足】リースはセッション ID ごとに独立していること。
  it('isolates leases across sessions', () => {
    const clock = fakeClock('2026-07-17T00:00:00.000Z');
    let idCounter = 0;
    const manager = new AgentViewAttachLeaseManager({
      now: clock.now,
      createLeaseId: () => `lease-${++idCounter}`,
    });

    const first = manager.acquire('session-a', { clientId: 'terminal-a' });
    const second = manager.acquire('session-b', { clientId: 'terminal-b' });

    expect(first.ok && first.lease.leaseId).toBe('lease-1');
    expect(second.ok && second.lease.leaseId).toBe('lease-2');

    // Session B's lease must not disturb session A's.
    //
    // 日本語
    // セッション B のリースはセッション A に影響しない。
    expect(manager.get('session-a')?.leaseId).toBe('lease-1');
    expect(manager.heartbeat('session-a', 'lease-1')?.leaseId).toBe('lease-1');

    // Releasing session A must not affect session B.
    //
    // 日本語
    // セッション A のリースを解放してもセッション B には影響しない。
    expect(manager.release('session-a', 'lease-1')).toBe(true);
    expect(manager.get('session-a')).toBeUndefined();
    expect(manager.get('session-b')?.leaseId).toBe('lease-2');
  });

  // 【補足】有効なリースがある間の 2 回目の取得は reason: 'already_attached' で拒否され、
  // 既存リースの情報（ID を除く）が返ること。
  it('rejects a second acquire while a lease is active', () => {
    const clock = fakeClock('2026-07-17T00:00:00.000Z');
    const manager = new AgentViewAttachLeaseManager({
      now: clock.now,
      createLeaseId: () => 'lease-1',
    });
    const first = manager.acquire('session-1');

    expect(
      manager.acquire('session-1', {
        leaseId: 'lease-2',
      }),
    ).toEqual({
      ok: false,
      reason: 'already_attached',
      lease: {
        sessionId: first.lease.sessionId,
        acquiredAt: first.lease.acquiredAt,
        lastHeartbeatAt: first.lease.lastHeartbeatAt,
        expiresAt: first.lease.expiresAt,
      },
    });
  });

  // 【補足】セキュリティ: 競合時の応答に既存の leaseId を含めないこと。leaseId は heartbeat / release の
  // 本人確認に使う秘密なので、漏れると他のクライアントがリースを解放・横取りできてしまう。
  it('does not disclose the active lease id on contested acquire', () => {
    const manager = new AgentViewAttachLeaseManager({
      createLeaseId: () => 'lease-1',
    });
    manager.acquire('session-1');

    const result = manager.acquire('session-1', { leaseId: 'lease-2' });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect('leaseId' in result.lease).toBe(false);
    }
  });

  // 【補足】呼び出し側が空文字の leaseId を指定した場合は無視して生成する（空 ID のリースを作らない）。
  it('generates a lease id when the provided id is empty', () => {
    const manager = new AgentViewAttachLeaseManager({
      createLeaseId: () => 'generated-lease',
    });

    expect(manager.acquire('session-1', { leaseId: '' })).toMatchObject({
      ok: true,
      lease: {
        leaseId: 'generated-lease',
      },
    });
  });

  // 【補足】解放はリース ID が一致する場合だけ成功し、不一致なら false でリースは残る。
  it('releases only the matching lease', () => {
    const manager = new AgentViewAttachLeaseManager({
      createLeaseId: () => 'lease-1',
    });
    manager.acquire('session-1');

    expect(manager.release('session-1', 'other-lease')).toBe(false);
    expect(manager.get('session-1')).toMatchObject({ leaseId: 'lease-1' });
    expect(manager.release('session-1', 'lease-1')).toBe(true);
    expect(manager.get('session-1')).toBeUndefined();
  });

  // 【補足】入力検証: ttlMs が 0 以下・NaN・上限（MAX_AGENT_VIEW_ATTACH_LEASE_TTL_MS）超過、
  // またはセッション ID が空なら例外（RangeError 等）を投げ、リースは作られないこと。
  it('rejects non-positive, oversized, and non-finite ttls', () => {
    const manager = new AgentViewAttachLeaseManager();

    expect(() => manager.acquire('session-1', { ttlMs: 0 })).toThrow(
      'Attach lease ttlMs must be positive.',
    );
    expect(() => manager.acquire('session-1', { ttlMs: Number.NaN })).toThrow(
      RangeError,
    );
    expect(() =>
      manager.acquire('session-1', {
        ttlMs: MAX_AGENT_VIEW_ATTACH_LEASE_TTL_MS + 1,
      }),
    ).toThrow('Attach lease ttlMs must not exceed');
    expect(() => manager.acquire('')).toThrow(
      'Agent View session id is required.',
    );
    expect(manager.get('session-1')).toBeUndefined();
  });

  // 【補足】呼び出しごとの ttlMs（取得時 2 秒、ハートビート時 3 秒）が既定値より優先されること、
  // そして期限切れはタイマーではなく get / release の呼び出し時に遅延評価（lazy）で判定されることを検証する。
  // 1.5 秒時点のハートビートで期限は 1.5 + 3 = 4.5 秒、その 3 秒後（4.5 秒）には期限切れ。
  it('honors per-call ttls and expires lazily through get and release', () => {
    const clock = fakeClock('2026-07-17T00:00:00.000Z');
    const manager = new AgentViewAttachLeaseManager({
      now: clock.now,
      createLeaseId: () => 'lease-1',
      defaultTtlMs: 1000,
    });
    manager.acquire('session-1', { ttlMs: 2000 });

    clock.advance(1500);
    expect(manager.get('session-1')).toMatchObject({ leaseId: 'lease-1' });
    expect(
      manager.heartbeat('session-1', 'lease-1', { ttlMs: 3000 }),
    ).toMatchObject({ expiresAt: '2026-07-17T00:00:04.500Z' });

    clock.advance(3000);
    expect(manager.get('session-1')).toBeUndefined();
    expect(manager.release('session-1', 'lease-1')).toBe(false);
  });

  // 【補足】expire() は期限切れリースを取り除いて返し、その後は同じセッションを再取得できること。
  // 期限ちょうど（1000ms 経過）で期限切れ扱いになる点にも注意。
  it('expires stale leases and allows reacquire', () => {
    const clock = fakeClock('2026-07-17T00:00:00.000Z');
    const leaseIds = ['lease-1', 'lease-2'];
    const manager = new AgentViewAttachLeaseManager({
      now: clock.now,
      createLeaseId: () => leaseIds.shift() ?? 'missing-lease',
      defaultTtlMs: 1000,
    });
    const first = manager.acquire('session-1');

    clock.advance(1000);

    expect(manager.expire()).toEqual([first.lease]);
    expect(manager.acquire('session-1')).toMatchObject({
      ok: true,
      lease: {
        leaseId: 'lease-2',
        acquiredAt: '2026-07-17T00:00:01.000Z',
      },
    });
  });

  // 【補足】内部の Map を直接書き換えて expiresAt を不正な日付にし、そのような壊れたリースも
  // 期限切れとして回収されること（永久にロックされたままになるのを防ぐ fail-safe）。
  // private フィールドへのアクセスは `as unknown as {...}` のキャストでテスト用に行っている。
  it('expires corrupted leases with invalid timestamps', () => {
    const manager = new AgentViewAttachLeaseManager({
      createLeaseId: () => 'lease-1',
    });
    manager.acquire('session-1');
    (
      manager as unknown as {
        leases: Map<string, { expiresAt: string }>;
      }
    ).leases.get('session-1')!.expiresAt = 'not-a-date';

    expect(manager.expire()).toEqual([
      expect.objectContaining({
        sessionId: 'session-1',
        leaseId: 'lease-1',
        expiresAt: 'not-a-date',
      }),
    ]);
    expect(manager.get('session-1')).toBeUndefined();
  });

  // 【補足】ハートビートは一致するリース ID のときだけ期限を「その時点 + TTL」に延長し、
  // 不一致なら undefined を返す。延長後は元の期限（1 秒）を過ぎても有効なまま。
  it('heartbeat extends the matching lease', () => {
    const clock = fakeClock('2026-07-17T00:00:00.000Z');
    const manager = new AgentViewAttachLeaseManager({
      now: clock.now,
      createLeaseId: () => 'lease-1',
      defaultTtlMs: 1000,
    });
    manager.acquire('session-1');
    clock.advance(500);

    expect(manager.heartbeat('session-1', 'wrong-lease')).toBeUndefined();
    expect(manager.heartbeat('session-1', 'lease-1')).toMatchObject({
      sessionId: 'session-1',
      leaseId: 'lease-1',
      acquiredAt: '2026-07-17T00:00:00.000Z',
      lastHeartbeatAt: '2026-07-17T00:00:00.500Z',
      expiresAt: '2026-07-17T00:00:01.500Z',
    });

    clock.advance(999);
    expect(manager.get('session-1')).toMatchObject({ leaseId: 'lease-1' });
  });
});

// 【補足】テスト用の偽時計。now() は現在の仮想時刻を返し、advance(ms) で時刻を進める。
// クロージャで nowMs を保持する（Java なら小さなクラスのフィールドに相当）。
function fakeClock(start: string): {
  now: () => Date;
  advance: (ms: number) => void;
} {
  let nowMs = Date.parse(start);
  return {
    now: () => new Date(nowMs),
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}
