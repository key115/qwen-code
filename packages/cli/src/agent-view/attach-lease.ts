/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Agent View の「アタッチ・リース（attach lease）」を管理する。
// Agent View は qwen のセッションをバックグラウンドの監視プロセス（supervisor）上で動かし、
// ターミナルから後でそのセッションに「アタッチ」して画面を操作できる仕組み。
// 1 つのセッションに同時に複数のターミナルがアタッチして入力が混ざらないよう、
// セッション ID ごとに 1 件だけ有効期限付きのリース（排他ロックのようなもの）を発行する。
// 主な呼び出し元: packages/cli/src/agent-view/supervisor-process.ts の beginAttach()（acquire）、
// アタッチ中の setInterval による heartbeat()、終了時の release()。
// リースはメモリ上の Map のみで保持し、プロセス再起動で消える（永続化しない）。
import { randomUUID } from 'node:crypto';

// 【補足】リースの既定の有効期間（30 秒）と上限（1 時間）。ハートビートが途絶えると
// 既定 30 秒後に期限切れとなり、クラッシュしたクライアントのリースが永久に残るのを防ぐ。
// 数値リテラルの `_` は桁区切り（Java の 30_000 と同じ）。
export const DEFAULT_AGENT_VIEW_ATTACH_LEASE_TTL_MS = 30_000;
export const MAX_AGENT_VIEW_ATTACH_LEASE_TTL_MS = 3_600_000;

// 【補足】発行されたリース 1 件。時刻はすべて ISO 8601 文字列で保持する
// （JSON として RPC 応答にそのまま載せられるようにするためと【推測】）。
// leaseId はリース保有者だけが知る秘密の ID で、heartbeat/release の本人確認に使う。
export interface AgentViewAttachLease {
  sessionId: string;
  leaseId: string;
  clientId?: string;
  acquiredAt: string;
  lastHeartbeatAt: string;
  expiresAt: string;
}

// 【補足】Omit<T, K> は TypeScript のユーティリティ型で、型 T からプロパティ K を除いた型を作る。
// 競合時に他クライアントへ返す情報から leaseId を除くことで、
// 他者がリースを横取り（heartbeat/release）できないようにしている。
export type AgentViewAttachLeaseConflict = Omit<
  AgentViewAttachLease,
  'leaseId'
>;

// 【補足】acquire() の戻り値。`ok` の真偽で形が変わる判別可能なユニオン型
// （discriminated union）。呼び出し側は `if (!result.ok)` で分岐すると、
// TypeScript が各分岐内で reason/lease の型を自動的に絞り込む（Java の sealed interface に近い）。
export type AgentViewAttachLeaseAcquireResult =
  | { ok: true; lease: AgentViewAttachLease }
  | {
      ok: false;
      reason: 'already_attached';
      lease: AgentViewAttachLeaseConflict;
    };

export interface AgentViewAttachLeaseAcquireOptions {
  clientId?: string;
  leaseId?: string;
  ttlMs?: number;
}

export interface AgentViewAttachLeaseHeartbeatOptions {
  ttlMs?: number;
}

// 【補足】now と createLeaseId は差し替え可能な依存性で、主にテスト
// （attach-lease.test.ts）で時刻や ID を固定するために使う。
export interface AgentViewAttachLeaseManagerOptions {
  defaultTtlMs?: number;
  now?: () => Date;
  createLeaseId?: () => string;
}

// 【補足】セッション ID → リース の Map を持つリース管理クラス。
// 各公開メソッドは最初に expire() を呼んで期限切れリースを掃除してから処理する
// （タイマーで定期掃除するのではなく、アクセス時に遅延的に期限切れ判定する方式）。
export class AgentViewAttachLeaseManager {
  private readonly leases = new Map<string, AgentViewAttachLease>();
  private readonly defaultTtlMs: number;
  private readonly now: () => Date;
  private readonly createLeaseId: () => string;

  constructor(options: AgentViewAttachLeaseManagerOptions = {}) {
    this.defaultTtlMs =
      options.defaultTtlMs ?? DEFAULT_AGENT_VIEW_ATTACH_LEASE_TTL_MS;
    this.now = options.now ?? (() => new Date());
    this.createLeaseId = options.createLeaseId ?? randomUUID;
  }

  // 【補足】リースの取得。同じセッションに有効なリースが既にあれば
  // 'already_attached' で失敗し、leaseId を伏せた既存リース情報を返す。
  // 無ければ新しいリースを作り Map に登録する。
  acquire(
    sessionId: string,
    options: AgentViewAttachLeaseAcquireOptions = {},
  ): AgentViewAttachLeaseAcquireResult {
    this.requireSessionId(sessionId);
    this.expire();

    const existing = this.leases.get(sessionId);
    if (existing) {
      return {
        ok: false,
        reason: 'already_attached',
        lease: redactLeaseId(existing),
      };
    }

    const acquiredAt = this.now();
    const lease: AgentViewAttachLease = {
      sessionId,
      leaseId: options.leaseId || this.createLeaseId(),
      // 【補足】条件付きスプレッド: clientId がある時だけプロパティを追加し、
      // 無い時は `clientId: undefined` というキー自体を作らない。
      ...(options.clientId ? { clientId: options.clientId } : {}),
      acquiredAt: acquiredAt.toISOString(),
      lastHeartbeatAt: acquiredAt.toISOString(),
      expiresAt: this.expiresAt(acquiredAt, options.ttlMs).toISOString(),
    };
    this.leases.set(sessionId, lease);
    return { ok: true, lease };
  }

  // 【補足】ハートビート（生存通知）。leaseId が一致する保有者だけが
  // 有効期限を「現在時刻 + TTL」へ延長できる。期限切れ・不一致なら undefined。
  // supervisor-process.ts ではアタッチ中に一定間隔でこれを呼び続ける。
  heartbeat(
    sessionId: string,
    leaseId: string,
    options: AgentViewAttachLeaseHeartbeatOptions = {},
  ): AgentViewAttachLease | undefined {
    this.requireSessionId(sessionId);
    this.expire();

    const lease = this.leases.get(sessionId);
    if (!lease || lease.leaseId !== leaseId) {
      return undefined;
    }

    const now = this.now();
    const next: AgentViewAttachLease = {
      ...lease,
      lastHeartbeatAt: now.toISOString(),
      expiresAt: this.expiresAt(now, options.ttlMs).toISOString(),
    };
    this.leases.set(sessionId, next);
    return next;
  }

  // 【補足】リースの解放。leaseId が一致した場合だけ削除して true を返す。
  // 古いアタッチ処理の後始末が、新しいアタッチのリースを誤って消さないための本人確認。
  release(sessionId: string, leaseId: string): boolean {
    this.requireSessionId(sessionId);
    this.expire();

    const lease = this.leases.get(sessionId);
    if (!lease || lease.leaseId !== leaseId) {
      return false;
    }
    this.leases.delete(sessionId);
    return true;
  }

  // 【補足】期限切れリースを Map から削除し、削除したリースの一覧を返す。
  // expiresAt が解析できない（NaN 等）リースも安全側に倒して期限切れ扱いにする。
  // Map を for...of で走査中に delete しても、JavaScript の Map では安全に動作する
  // （Java の HashMap のような ConcurrentModificationException は起きない）。
  expire(): AgentViewAttachLease[] {
    const nowMs = this.now().getTime();
    const expired: AgentViewAttachLease[] = [];

    for (const [sessionId, lease] of this.leases) {
      const expiresAtMs = Date.parse(lease.expiresAt);
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
        this.leases.delete(sessionId);
        expired.push(lease);
      }
    }

    return expired;
  }

  get(sessionId: string): AgentViewAttachLease | undefined {
    this.requireSessionId(sessionId);
    this.expire();
    return this.leases.get(sessionId);
  }

  // 【補足】有効期限を計算する。TTL は 0 以下・非有限値・上限超過を RangeError で拒否する。
  private expiresAt(now: Date, ttlMs: number | undefined): Date {
    const resolvedTtlMs = ttlMs ?? this.defaultTtlMs;
    if (!Number.isFinite(resolvedTtlMs) || resolvedTtlMs <= 0) {
      throw new RangeError('Attach lease ttlMs must be positive.');
    }
    if (resolvedTtlMs > MAX_AGENT_VIEW_ATTACH_LEASE_TTL_MS) {
      throw new RangeError(
        `Attach lease ttlMs must not exceed ${MAX_AGENT_VIEW_ATTACH_LEASE_TTL_MS}.`,
      );
    }
    return new Date(now.getTime() + resolvedTtlMs);
  }

  private requireSessionId(sessionId: string): void {
    if (sessionId.length === 0) {
      throw new Error('Agent View session id is required.');
    }
  }
}

// 【補足】リースから leaseId を取り除いたコピーを作る（競合時に相手へ返す用）。
function redactLeaseId(
  lease: AgentViewAttachLease,
): AgentViewAttachLeaseConflict {
  return {
    sessionId: lease.sessionId,
    ...(lease.clientId ? { clientId: lease.clientId } : {}),
    acquiredAt: lease.acquiredAt,
    lastHeartbeatAt: lease.lastHeartbeatAt,
    expiresAt: lease.expiresAt,
  };
}
