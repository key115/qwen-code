/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: permission-audit.ts の権限監査リングのユニットテスト。
// - PermissionAuditRing: 容量固定のインメモリ FIFO リングバッファ（溢れたら最古を捨てる）
// - createPermissionAuditPublisher(): 権限要求のライフサイクル（requested / voted / forbidden /
//   resolved / timeout）を監査エントリに変換してリングへ書き込む publisher
// 本体の利用元: run-qwen-serve.ts がリングと publisher を作って Bridge（BridgeOptions.permissionAudit）に渡し、
// acp-bridge 側の権限調停（mediator）が各 record*() を呼ぶ。now() を注入して記録時刻を固定している。
import { describe, it, expect } from 'vitest';
import {
  createPermissionAuditPublisher,
  DEFAULT_PERMISSION_AUDIT_RING_SIZE,
  PermissionAuditRing,
} from './permission-audit.js';
import type {
  PermissionRequestRecord,
  PermissionVote,
} from '@qwen-code/acp-bridge/permission';

// 【補足】RECORD は Bridge が発行した権限要求（ツール実行の許可確認）1 件、VOTE はそれに対する
// クライアント client_A からの投票（proceed_once＝今回だけ許可）。各テストはこれを複製・一部上書きして使う。
const RECORD: PermissionRequestRecord = {
  requestId: 'req-1',
  sessionId: 'sess-1',
  originatorClientId: 'client_A',
  allowedOptionIds: new Set(['proceed_once']),
  issuedAtMs: 1_000_000,
};

const VOTE: PermissionVote = {
  requestId: 'req-1',
  sessionId: 'sess-1',
  clientId: 'client_A',
  optionId: 'proceed_once',
  receivedAtMs: 1_000_010,
  fromLoopback: false,
};

// 【補足】リングバッファ自体の容量・追い出し・スナップショット取得の検証。
describe('PermissionAuditRing', () => {
  // 【補足】既定容量は DEFAULT_PERMISSION_AUDIT_RING_SIZE（512）で、作成直後は空であること。
  it('has the documented default capacity', () => {
    const ring = new PermissionAuditRing();
    expect(ring.capacity).toBe(DEFAULT_PERMISSION_AUDIT_RING_SIZE);
    expect(ring.size).toBe(0);
  });

  // 【補足】容量は正の整数のみ。0・負数・小数・NaN はコンストラクタで例外になること。
  it('throws on non-positive-integer capacity', () => {
    expect(() => new PermissionAuditRing(0)).toThrow(/positive integer/);
    expect(() => new PermissionAuditRing(-1)).toThrow(/positive integer/);
    expect(() => new PermissionAuditRing(1.5)).toThrow(/positive integer/);
    expect(() => new PermissionAuditRing(Number.NaN)).toThrow(
      /positive integer/,
    );
  });

  // 【補足】容量 3 のリングに 4 件書くと最古の req-1 が追い出され、残りが古い順に並ぶこと。
  it('evicts the oldest entry on overflow (FIFO)', () => {
    const ring = new PermissionAuditRing(3);
    const publisher = createPermissionAuditPublisher({
      ring,
      now: () => 0,
    });
    publisher.recordRequested(
      { ...RECORD, requestId: 'req-1' },
      'first-responder',
      new Set(),
    );
    publisher.recordRequested(
      { ...RECORD, requestId: 'req-2' },
      'first-responder',
      new Set(),
    );
    publisher.recordRequested(
      { ...RECORD, requestId: 'req-3' },
      'first-responder',
      new Set(),
    );
    expect(ring.size).toBe(3);

    publisher.recordRequested(
      { ...RECORD, requestId: 'req-4' },
      'first-responder',
      new Set(),
    );
    expect(ring.size).toBe(3);
    const ids = ring.snapshot().map((e) => e.requestId);
    expect(ids).toEqual(['req-2', 'req-3', 'req-4']);
  });

  // 【補足】snapshot(limit) は「最新の limit 件」を古い順で返し、引数省略時は全件。負数・小数の limit は例外。
  it('snapshot honors limit and rejects invalid limits', () => {
    const ring = new PermissionAuditRing();
    const publisher = createPermissionAuditPublisher({ ring, now: () => 0 });
    for (let i = 0; i < 10; i++) {
      publisher.recordRequested(
        { ...RECORD, requestId: `req-${i}` },
        'first-responder',
        new Set(),
      );
    }
    expect(ring.snapshot(3).map((e) => e.requestId)).toEqual([
      'req-7',
      'req-8',
      'req-9',
    ]);
    expect(ring.snapshot().length).toBe(10);
    expect(() => ring.snapshot(-1)).toThrow();
    expect(() => ring.snapshot(1.5)).toThrow();
  });

  // 【補足】snapshotForSession() は指定セッションのエントリだけを返す（該当なしは空配列）。
  it('snapshotForSession filters by sessionId', () => {
    const ring = new PermissionAuditRing();
    const publisher = createPermissionAuditPublisher({ ring, now: () => 0 });
    publisher.recordRequested(
      { ...RECORD, sessionId: 'A' },
      'first-responder',
      new Set(),
    );
    publisher.recordRequested(
      { ...RECORD, sessionId: 'B' },
      'first-responder',
      new Set(),
    );
    publisher.recordRequested(
      { ...RECORD, sessionId: 'A' },
      'first-responder',
      new Set(),
    );
    expect(ring.snapshotForSession('A').length).toBe(2);
    expect(ring.snapshotForSession('B').length).toBe(1);
    expect(ring.snapshotForSession('C').length).toBe(0);
  });
});

// 【補足】publisher の各 record*() が、種類（kind）ごとに正しい形の監査エントリを書くことの検証。
describe('createPermissionAuditPublisher', () => {
  // 【補足】requested: 記録時刻（now()）、方針（policy: consensus など）、発行時点の投票者集合
  // （votersAtIssue）と許可されたオプション ID を含むこと。Set は配列に変換されて保存される。
  // `if (entry!.kind === ...)` は判別可能なユニオン型（discriminated union）の絞り込みで、
  // その分岐内では requested 固有のフィールドに型安全にアクセスできる。
  it('writes the requested entry shape with timestamp and votersAtIssue', () => {
    const ring = new PermissionAuditRing();
    const publisher = createPermissionAuditPublisher({
      ring,
      now: () => 12_345,
    });
    publisher.recordRequested(
      RECORD,
      'consensus',
      new Set(['client_A', 'client_B']),
    );
    const [entry] = ring.snapshot();
    expect(entry).toMatchObject({
      kind: 'permission.requested',
      recordedAtMs: 12_345,
      requestId: 'req-1',
      sessionId: 'sess-1',
      originatorClientId: 'client_A',
      policy: 'consensus',
      issuedAtMs: 1_000_000,
    });
    expect(entry!.kind).toBe('permission.requested');
    if (entry!.kind === 'permission.requested') {
      expect(Array.from(entry.votersAtIssue).sort()).toEqual([
        'client_A',
        'client_B',
      ]);
      expect(entry.allowedOptionIds).toEqual(['proceed_once']);
    }
  });

  // 【補足】voted: 投票内容（投票者・選択肢・ループバック経由か・受信時刻）と、その投票による結果（outcome）を含むこと。
  it('writes the voted entry with vote shape and outcome', () => {
    const ring = new PermissionAuditRing();
    const publisher = createPermissionAuditPublisher({ ring, now: () => 0 });
    publisher.recordVoted(RECORD, VOTE, {
      kind: 'resolved',
      resolvedOptionId: 'proceed_once',
    });
    const [entry] = ring.snapshot();
    expect(entry).toMatchObject({
      kind: 'permission.voted',
      requestId: 'req-1',
      sessionId: 'sess-1',
      clientId: 'client_A',
      optionId: 'proceed_once',
      fromLoopback: false,
      receivedAtMs: 1_000_010,
      outcome: { kind: 'resolved', resolvedOptionId: 'proceed_once' },
    });
  });

  // 【補足】forbidden: 投票が拒否された理由（例: 指定された回答者と不一致 designated_mismatch）を含むこと。
  it('writes the forbidden entry with the reason', () => {
    const ring = new PermissionAuditRing();
    const publisher = createPermissionAuditPublisher({ ring, now: () => 0 });
    publisher.recordForbidden(RECORD, VOTE, 'designated_mismatch');
    const [entry] = ring.snapshot();
    expect(entry).toMatchObject({
      kind: 'permission.forbidden',
      requestId: 'req-1',
      sessionId: 'sess-1',
      clientId: 'client_A',
      reason: 'designated_mismatch',
    });
  });

  // 【補足】resolved: 最終的な解決内容（選ばれたオプション）と、構造化された決定理由
  // （どの方針で誰が決めたか）を含むこと。
  it('writes the resolved entry with structured decisionReason', () => {
    const ring = new PermissionAuditRing();
    const publisher = createPermissionAuditPublisher({ ring, now: () => 0 });
    publisher.recordResolved(
      RECORD,
      { kind: 'option', optionId: 'proceed_once' },
      { type: 'first-responder', resolverClientId: 'client_A' },
    );
    const [entry] = ring.snapshot();
    expect(entry).toMatchObject({
      kind: 'permission.resolved',
      requestId: 'req-1',
      sessionId: 'sess-1',
      resolution: { kind: 'option', optionId: 'proceed_once' },
      decisionReason: {
        type: 'first-responder',
        resolverClientId: 'client_A',
      },
    });
  });

  // 【補足】timeout: 誰も回答しないまま期限切れになった場合で、解決データは持たず時刻と ID だけを記録すること。
  it('writes the timeout entry without resolution data', () => {
    const ring = new PermissionAuditRing();
    const publisher = createPermissionAuditPublisher({
      ring,
      now: () => 5_555,
    });
    publisher.recordTimeout(RECORD);
    const [entry] = ring.snapshot();
    expect(entry).toMatchObject({
      kind: 'permission.timeout',
      recordedAtMs: 5_555,
      requestId: 'req-1',
      sessionId: 'sess-1',
      issuedAtMs: 1_000_000,
    });
  });
});
