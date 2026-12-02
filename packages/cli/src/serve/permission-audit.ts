/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Permission audit ring.
 *
 * Writes 5 record types (`permission.requested` / `permission.voted` /
 * `permission.forbidden` / `permission.resolved` / `permission.timeout`)
 * to an in-memory bounded FIFO ring buffer on the bridge — oldest
 * record evicts on overflow regardless of access pattern. NOT
 * routed onto the per-session SSE bus — audit and wire events are
 * intentionally separate channels per the F3 plan.
 *
 * v1 does not expose a `GET /workspace/permission/audit` route — the
 * ring is held inside `createAcpSessionBridge`'s closure for future query
 * infrastructure. This file provides the writer; the bridge factory
 * constructs the ring (only when `BridgeOptions.permissionAudit` is
 * omitted; a host-supplied publisher takes the ring's place) and
 * wires it to the publisher. The ring is NOT exposed on the
 * `AcpSessionBridge` interface today — a follow-up PR adding
 * `GET /workspace/permission/audit` will need to surface it via a new
 * accessor or pass it through `BridgeOptions`.
 *
 * Contract: every `record*` method MAY throw (the underlying ring is
 * synchronous and resilient by design, but the mediator's `safeAudit`
 * wrapper guarantees throws never block Promise settle).
 *
 * 日本語
 * 権限（permission）監査リング。
 *
 * 5 種類のレコード（`permission.requested` / `permission.voted` / `permission.forbidden` /
 * `permission.resolved` / `permission.timeout`）を、ブリッジ上のメモリ内の有界 FIFO リングバッファに
 * 書き込む。あふれた場合は、アクセスのされ方に関係なく最も古いレコードが追い出される。
 * セッションごとの SSE バスには流さない。F3 計画に従い、監査とワイヤーイベントは意図的に別チャネルにしている。
 *
 * v1 では `GET /workspace/permission/audit` ルートを公開していない。リングは将来の照会基盤のために
 * `createAcpSessionBridge` のクロージャ内に保持される。このファイルは書き込み側を提供し、ブリッジの
 * ファクトリーがリングを生成して（`BridgeOptions.permissionAudit` が省略された場合のみ。ホストが
 * パブリッシャーを渡した場合はそれがリングの代わりになる）パブリッシャーに接続する。現時点ではリングは
 * `AcpSessionBridge` インターフェースに公開されていない。`GET /workspace/permission/audit` を追加する
 * 後続 PR では、新しいアクセサーか `BridgeOptions` 経由で渡す必要がある。
 *
 * 契約: すべての `record*` メソッドは例外を投げてもよい（基盤のリングは同期的で設計上堅牢だが、
 * 仲介役（mediator）の `safeAudit` ラッパーが、例外によって Promise の確定が妨げられないことを保証する）。
 *
 * 【注意: 実装との差異】現在の実装では、リングとパブリッシャーはブリッジのファクトリー内ではなく、
 * デーモンのホスト側 packages/cli/src/serve/run-qwen-serve.ts で `new PermissionAuditRing()` と
 * createPermissionAuditPublisher() により生成され、BridgeOptions.permissionAudit として渡されている
 * （run-qwen-serve.ts のコメントにも「将来の監査ルートの継ぎ目として、ブリッジのファクトリー内ではなく
 * ここで確保する」とある）。また、ブリッジのファクトリー（packages/acp-bridge/src/session-control-plane.ts）は
 * permissionAudit が省略された場合、リングではなく何もしない（no-op）パブリッシャーを使う。
 */

// 【補足】このファイルの役割: 権限要求（ツール実行の許可プロンプト）に関する出来事（要求・投票・拒否・確定・
// タイムアウト）を、メモリ内の有界リングバッファに記録する監査用パブリッシャーを提供する。
// 生成元: packages/cli/src/serve/run-qwen-serve.ts（PermissionAuditRing と createPermissionAuditPublisher）。
// 記録メソッドを呼ぶのは @qwen-code/acp-bridge 側の権限仲介処理（mediator）。
import type {
  PermissionAuditPublisher,
  PermissionDecisionReason,
} from '@qwen-code/acp-bridge';
import type {
  PermissionPolicy,
  PermissionRequestRecord,
  PermissionResolution,
  PermissionVote,
  PermissionVoteOutcome,
} from '@qwen-code/acp-bridge/permission';

/**
 * Default capacity of the audit ring. Mirrors the pre-F3
 * `MAX_RESOLVED_PERMISSION_RECORDS` (512); each row is small (≤1KB
 * with field names + UUID + decision reason) so 512 entries stays
 * well under 100 KB. Operators can override at construction time.
 *
 * 日本語
 * 監査リングの既定容量。F3 以前の `MAX_RESOLVED_PERMISSION_RECORDS`（512）に合わせている。
 * 各行は小さい（フィールド名 + UUID + 判定理由で 1KB 以下）ので、512 件でも 100KB を十分下回る。
 * 運用者は生成時に上書きできる。
 */
export const DEFAULT_PERMISSION_AUDIT_RING_SIZE = 512;

/**
 * Common shape for every audit row. The discriminator `kind` mirrors
 * the publisher method names; consumers `switch` on it to project
 * onto a per-row payload.
 *
 * 日本語
 * すべての監査行に共通する形。判別子（discriminator）`kind` はパブリッシャーのメソッド名に対応しており、
 * 利用側はこれで `switch` して行ごとのペイロードに振り分ける。
 * 【補足】TypeScript の「判別可能なユニオン型（discriminated union）」。`kind` を判定すると、その分岐内で
 * 型が該当するメンバーに自動的に絞り込まれる（Java の sealed interface + パターンマッチに近い）。
 */
export type PermissionAuditEntry =
  | {
      readonly kind: 'permission.requested';
      readonly recordedAtMs: number;
      readonly requestId: string;
      readonly sessionId: string;
      readonly originatorClientId: string | undefined;
      readonly policy: PermissionPolicy;
      readonly votersAtIssue: readonly string[];
      readonly issuedAtMs: number;
      readonly allowedOptionIds: readonly string[];
    }
  | {
      readonly kind: 'permission.voted';
      readonly recordedAtMs: number;
      readonly requestId: string;
      readonly sessionId: string;
      readonly clientId: string | undefined;
      readonly optionId: string;
      readonly fromLoopback: boolean;
      readonly receivedAtMs: number;
      readonly outcome: PermissionVoteOutcome;
    }
  | {
      readonly kind: 'permission.forbidden';
      readonly recordedAtMs: number;
      readonly requestId: string;
      readonly sessionId: string;
      readonly clientId: string | undefined;
      readonly optionId: string;
      readonly fromLoopback: boolean;
      readonly reason: 'designated_mismatch' | 'remote_not_allowed';
    }
  | {
      readonly kind: 'permission.resolved';
      readonly recordedAtMs: number;
      readonly requestId: string;
      readonly sessionId: string;
      readonly resolution: PermissionResolution;
      readonly decisionReason: PermissionDecisionReason;
    }
  | {
      readonly kind: 'permission.timeout';
      readonly recordedAtMs: number;
      readonly requestId: string;
      readonly sessionId: string;
      readonly issuedAtMs: number;
    };

// 【補足】配列の末尾 limit 件のコピーを返す（limit 省略時は全件のコピー）。limit が負や非整数なら例外。
function takeLast<T>(
  arr: readonly T[],
  limit: number | undefined,
  methodName: string,
): readonly T[] {
  if (limit === undefined) return arr.slice();
  if (!Number.isInteger(limit) || limit < 0) {
    throw new Error(
      `${methodName} limit must be a non-negative integer; got ${String(limit)}`,
    );
  }
  return arr.slice(Math.max(0, arr.length - limit));
}

/**
 * Bounded ring buffer for permission audit entries. Operates as a
 * FIFO: when the ring is full, the oldest entry is evicted to make
 * room for the newest. Two consumers:
 *   1. `PermissionAuditPublisher` writes via `push()`.
 *   2. (future) `GET /workspace/permission/audit` reads via
 *      `snapshot(limit?)` / `snapshotForSession(sessionId, limit?)`.
 *
 * 日本語
 * 権限監査エントリ用の有界リングバッファ。FIFO として動作し、満杯になると最も古いエントリを追い出して
 * 最新のエントリの場所を空ける。利用者は 2 つ:
 *   1. `PermissionAuditPublisher` が `push()` で書き込む。
 *   2. （将来）`GET /workspace/permission/audit` が `snapshot(limit?)` /
 *      `snapshotForSession(sessionId, limit?)` で読み出す。
 * 【補足】実装は通常の配列 + shift() による単純なもの（shift は O(n) だが容量が小さいので問題にならない）。
 */
export class PermissionAuditRing {
  private readonly buf: PermissionAuditEntry[] = [];
  private readonly cap: number;

  constructor(capacity: number = DEFAULT_PERMISSION_AUDIT_RING_SIZE) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new Error(
        `PermissionAuditRing capacity must be a positive integer; got ${String(capacity)}`,
      );
    }
    this.cap = capacity;
  }

  push(entry: PermissionAuditEntry): void {
    this.buf.push(entry);
    while (this.buf.length > this.cap) this.buf.shift();
  }

  /** Snapshot the most-recent `limit` entries (or all if omitted). （直近 `limit` 件のスナップショット。省略時は全件） */
  snapshot(limit?: number): readonly PermissionAuditEntry[] {
    return takeLast(this.buf, limit, 'PermissionAuditRing.snapshot');
  }

  /** Subset filtered by sessionId. （sessionId で絞り込んだ部分集合） */
  snapshotForSession(
    sessionId: string,
    limit?: number,
  ): readonly PermissionAuditEntry[] {
    return takeLast(
      this.buf.filter((e) => e.sessionId === sessionId),
      limit,
      'PermissionAuditRing.snapshotForSession',
    );
  }

  /** Current entry count (≤ capacity). For diagnostics. （現在のエントリ数（容量以下）。診断用） */
  get size(): number {
    return this.buf.length;
  }

  /** Configured capacity. （設定された容量） */
  get capacity(): number {
    return this.cap;
  }
}

/**
 * Build a `PermissionAuditPublisher` whose 5 `record*` methods push
 * a typed `PermissionAuditEntry` into the supplied ring.
 *
 * Modeled on `createAuditPublisher` in
 * `packages/cli/src/serve/fs/audit.ts:237` — same DI shape (single
 * deps object), same Omit-hidden internal fields synthesis, but
 * writes to a ring rather than the SSE bus.
 *
 * The optional `now` allows tests to inject a deterministic
 * wallclock; production passes `() => Date.now()`.
 *
 * 日本語
 * 5 つの `record*` メソッドが、型付きの `PermissionAuditEntry` を渡されたリングに push する
 * `PermissionAuditPublisher` を組み立てる。
 *
 * `packages/cli/src/serve/fs/audit.ts:237` の `createAuditPublisher` を手本にしている。同じ DI の形
 * （単一の deps オブジェクト）、同じく Omit で隠した内部フィールドの合成を行うが、書き込み先は SSE バスではなくリング。
 *
 * 任意の `now` により、テストで決定的な時計を注入できる。本番では `() => Date.now()` を使う。
 * 【補足】上記の行番号は古くなっている可能性がある。createAuditPublisher は fs/audit.ts 内で関数名で検索するとよい。
 * Set（votersAtIssue / allowedOptionIds）は Array.from で配列にコピーし、後から元の Set が変わっても
 * 記録内容が変化しないようにしている。呼び出し元: run-qwen-serve.ts。
 */
export function createPermissionAuditPublisher(deps: {
  ring: PermissionAuditRing;
  now?: () => number;
}): PermissionAuditPublisher {
  const { ring } = deps;
  const now = deps.now ?? (() => Date.now());
  return {
    recordRequested(
      record: PermissionRequestRecord,
      policy: PermissionPolicy,
      votersAtIssue: ReadonlySet<string>,
    ): void {
      ring.push({
        kind: 'permission.requested',
        recordedAtMs: now(),
        requestId: record.requestId,
        sessionId: record.sessionId,
        originatorClientId: record.originatorClientId,
        policy,
        votersAtIssue: Array.from(votersAtIssue),
        issuedAtMs: record.issuedAtMs,
        allowedOptionIds: Array.from(record.allowedOptionIds),
      });
    },
    recordVoted(
      record: PermissionRequestRecord,
      vote: PermissionVote,
      outcome: PermissionVoteOutcome,
    ): void {
      ring.push({
        kind: 'permission.voted',
        recordedAtMs: now(),
        requestId: record.requestId,
        sessionId: record.sessionId,
        clientId: vote.clientId,
        optionId: vote.optionId,
        fromLoopback: vote.fromLoopback,
        receivedAtMs: vote.receivedAtMs,
        outcome,
      });
    },
    recordForbidden(
      record: PermissionRequestRecord,
      vote: PermissionVote,
      reason: 'designated_mismatch' | 'remote_not_allowed',
    ): void {
      ring.push({
        kind: 'permission.forbidden',
        recordedAtMs: now(),
        requestId: record.requestId,
        sessionId: record.sessionId,
        clientId: vote.clientId,
        optionId: vote.optionId,
        fromLoopback: vote.fromLoopback,
        reason,
      });
    },
    recordResolved(
      record: PermissionRequestRecord,
      resolution: PermissionResolution,
      decisionReason: PermissionDecisionReason,
    ): void {
      ring.push({
        kind: 'permission.resolved',
        recordedAtMs: now(),
        requestId: record.requestId,
        sessionId: record.sessionId,
        resolution,
        decisionReason,
      });
    },
    recordTimeout(record: PermissionRequestRecord): void {
      ring.push({
        kind: 'permission.timeout',
        recordedAtMs: now(),
        requestId: record.requestId,
        sessionId: record.sessionId,
        issuedAtMs: record.issuedAtMs,
      });
    },
  };
}
