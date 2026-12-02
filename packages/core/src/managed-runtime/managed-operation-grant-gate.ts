/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ランタイム側で「この操作をいま実行してよいか」を判定する操作許可ゲート。
// ワークスペース（制御面）が発行した OperationGrant（操作単位の許可証。改訂番号・有効期限・許可フェーズを持つ）を
// メモリ上に保持し、取り消し（revoke）された改訂以下の許可を二度と受け付けない。
// 主な利用箇所: packages/cli/src/serve/managed-hook-runtime.ts、managed-mcp-runtime.ts、
// managed-extension-command-runtime.ts（いずれも `new ManagedOperationGrantGate()` を保持）。
import {
  isOperationGrantSuccessor,
  parseOperationGrant,
  type OperationGrant,
} from './managed-extension-record.js';
import { ManagedSessionConflictError } from './managed-session-authority.js';
import {
  assertManagedSessionKey,
  assertManagedSessionSequence,
  assertManagedSessionStableId,
  ManagedSessionRecordError,
  type ManagedSessionJsonValue,
  type ManagedSessionKey,
} from './managed-session-records.js';

// 【補足】操作 1 つ分のゲート状態。
interface GateEntry {
  /**
   * The latest grant installed. A revocation keeps it, so the next grant
   * still has to be its successor.
   *
   * 日本語
   * 最後にインストールされた許可。取り消し後も保持するので、次の許可もこれの後継でなければならない。
   */
  grant: OperationGrant | undefined;
  /** No revision at or below this one admits or installs again. （この改訂以下の許可は、二度と実行を許可せず、インストールもできない。） */
  revokedThrough: number;
}

/**
 * A malformed key is refused rather than looked up, so a revocation can never
 * miss the grant it names.
 *
 * 日本語
 * 不正な形式のキーは検索せずに拒否する。そのため、取り消しが対象の許可を取り逃すことはない。
 *
 * 【補足】テナント・ワークスペース・セッション・操作 ID を NUL 文字（\0）で連結して Map のキーにする。
 */
function gateKey(sessionKey: ManagedSessionKey, operationId: string): string {
  const key = assertManagedSessionKey(
    sessionKey as unknown as ManagedSessionJsonValue,
  );
  const id = assertManagedSessionStableId(operationId, 'operationId');
  return `${key.tenantId}\0${key.workspaceId}\0${key.sessionId}\0${id}`;
}

/**
 * The Runtime's per-operation gate. It holds the one OperationGrant an
 * operation may act under: installing the same grant again is idempotent, a
 * renewal or a later revision replaces it, and anything older is refused. A
 * revoked revision never reopens, and the grant it revoked still bounds the
 * next one, so a revocation cannot let an older Workspace generation back in.
 * The gate lives in the Runtime's memory: a restarted Runtime starts with none,
 * and an entry stays until the process ends.
 *
 * 日本語
 * ランタイムの操作単位のゲート。1 つの操作が従うことのできる OperationGrant を 1 つだけ保持する。
 * 同じ許可の再インストールは冪等（idempotent）で、更新（renewal）や新しい改訂は置き換え、それより古いものは
 * 拒否する。取り消された改訂は二度と再開せず、取り消された許可は次の許可の基準として残るので、取り消しによって
 * 古いワークスペース世代が戻ってくることはない。ゲートはランタイムのメモリ上にあり、再起動したランタイムは
 * 空の状態から始まり、エントリはプロセス終了まで残る。
 */
export class ManagedOperationGrantGate {
  private readonly entries = new Map<string, GateEntry>();

  // 【補足】許可をインストールする。取り消し済み改訂なら競合エラー、同一内容なら 'unchanged'、
  // 現在の許可の正当な後継でなければ競合エラー、それ以外は置き換えて 'installed'。
  install(value: unknown): 'installed' | 'unchanged' {
    const grant = parseOperationGrant(value);
    const key = gateKey(grant.sessionKey, grant.operationId);
    const entry = this.entries.get(key);
    if (
      entry !== undefined &&
      grant.operationRevision <= entry.revokedThrough
    ) {
      throw new ManagedSessionConflictError(
        `operation ${grant.operationId} revision ${grant.operationRevision} was revoked.`,
      );
    }
    const current = entry?.grant;
    if (current !== undefined) {
      if (JSON.stringify(current) === JSON.stringify(grant)) {
        return 'unchanged';
      }
      if (!isOperationGrantSuccessor(current, grant)) {
        throw new ManagedSessionConflictError(
          `grant revision ${grant.operationRevision} of operation ${grant.operationId} cannot replace revision ${current.operationRevision}.`,
        );
      }
    }
    this.entries.set(key, {
      grant,
      revokedThrough: entry?.revokedThrough ?? 0,
    });
    return 'installed';
  }

  // 【補足】指定改訂以下を取り消す。許可がまだない操作でもエントリを作り、先回りで取り消せる。
  revoke(
    sessionKey: ManagedSessionKey,
    operationId: string,
    operationRevision: number,
  ): void {
    const key = gateKey(sessionKey, operationId);
    // Both sides of the gate agree on the ceiling: a revocation parked
    // above every representable revision could never be overtaken.
    // ゲートの両側で上限について合意している: 表現可能なすべての改訂より上に置かれた取り消しは、
    // 二度と追い越せなくなるため（安全な整数の範囲内であることを検証する）。
    assertManagedSessionSequence(operationRevision, 'operationRevision');
    if (operationRevision < 1) {
      throw new ManagedSessionRecordError(
        'operationRevision must be a positive safe integer.',
      );
    }
    const entry = this.entries.get(key) ?? {
      grant: undefined,
      revokedThrough: 0,
    };
    entry.revokedThrough = Math.max(entry.revokedThrough, operationRevision);
    this.entries.set(key, entry);
  }

  /** Whether the installed grant admits `phase` of the operation at `now`. （インストール済みの許可が、時刻 `now` において操作の `phase` を許可するか。） */
  // 【補足】取り消されておらず、有効期限内で、許可フェーズに含まれる場合のみ true。
  admits(
    sessionKey: ManagedSessionKey,
    operationId: string,
    phase: string,
    now: number,
  ): boolean {
    const entry = this.entries.get(gateKey(sessionKey, operationId));
    if (entry?.grant === undefined) return false;
    const { grant } = entry;
    return (
      grant.operationRevision > entry.revokedThrough &&
      now < grant.expiresAt &&
      grant.resourceScope.phases.includes(phase)
    );
  }
}
