/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-history-maintenance-record.ts の単体テスト。
// コンテキスト圧縮（context_compression）操作の永続レコード HistoryMaintenance について、
// parseHistoryMaintenance()（形式・不変条件の検証）、isHistoryMaintenanceStart()（開始レコード判定）、
// isHistoryMaintenanceSuccessor()（状態遷移の妥当性判定）を検証する。
// phase の流れ: admitted → generating → candidate → settled。

import { describe, expect, it } from 'vitest';
import {
  isHistoryMaintenanceStart,
  isHistoryMaintenanceSuccessor,
  parseHistoryMaintenance,
  type HistoryMaintenance,
} from './managed-history-maintenance-record.js';

// 【補足】テスト用の永続参照（ダミーの圧縮リクエスト）。digest は 64 桁 hex の形式だけ満たす。
const ref = {
  resourceId: 'request',
  kind: 'managed-compaction-request',
  schemaVersion: 1,
  byteLength: 2,
  digest: 'a'.repeat(64),
};
// 【補足】以下 4 つは状態遷移の各段階を表すフィクスチャ。スプレッド構文 `...` で
// 前段階のオブジェクトをコピーし、変わるフィールドだけ上書きしている（Java のビルダーの toBuilder() 的な使い方）。
// - admitted: 受付直後（attempt=0、run は admitted）
// - generating: 要約生成中（attempt=1、run は running）
// - candidate: 要約候補を保存済み（candidateRef あり）
// - completed: 圧縮完了で確定（outcome=compressed、compactionRevision あり）
const admitted: HistoryMaintenance = {
  schemaVersion: 1,
  kind: 'context_compression',
  operationId: 'compression',
  expectedCompactionRevision: 0,
  historyCutSequence: 5,
  requestRef: ref,
  phase: 'admitted',
  attempt: 0,
  candidateRef: null,
  outcome: null,
  failureCode: null,
  compactionRevision: null,
  run: {
    state: 'admitted',
    reason: null,
    definition: null,
    executionCallId: null,
    effectId: null,
    dispatchId: null,
    deliveryId: null,
    execution: null,
    runtime: null,
    delivery: null,
  },
};
const generating: HistoryMaintenance = {
  ...admitted,
  phase: 'generating',
  attempt: 1,
  run: { ...admitted.run, state: 'running' },
};
const candidate: HistoryMaintenance = {
  ...generating,
  phase: 'candidate',
  candidateRef: { ...ref, resourceId: 'candidate' },
};
const completed: HistoryMaintenance = {
  ...candidate,
  phase: 'settled',
  outcome: 'compressed',
  compactionRevision: 9,
  run: { ...candidate.run, state: 'settled' },
};

describe('Managed history maintenance record', () => {
  // 【補足】正常なライフサイクルの遷移が許され、飛び越し・逆戻りが拒否されることを検証する。
  // - admitted だけが開始レコードとして認められる
  // - generating → generating（attempt+1）は要約生成の再試行として許される
  // - generating → settled(compressed) は candidate を経ていないので不可
  // - settled からはどこにも遷移できない
  it('accepts the durable compression lifecycle and fenced summary retry', () => {
    expect(isHistoryMaintenanceStart(admitted)).toBe(true);
    expect(isHistoryMaintenanceStart(generating)).toBe(false);
    expect(isHistoryMaintenanceSuccessor(admitted, generating)).toBe(true);
    expect(
      isHistoryMaintenanceSuccessor(generating, { ...generating, attempt: 2 }),
    ).toBe(true);
    expect(isHistoryMaintenanceSuccessor(generating, candidate)).toBe(true);
    expect(isHistoryMaintenanceSuccessor(generating, completed)).toBe(false);
    expect(isHistoryMaintenanceSuccessor(candidate, completed)).toBe(true);
    expect(isHistoryMaintenanceSuccessor(completed, completed)).toBe(false);
  });

  // 【補足】形式不正や不変条件違反のレコードが parse で例外になることを検証する。
  // 例: 未知のキー、admitted なのに attempt=1、generating なのに候補あり、candidate なのに候補なし、
  // compressed なのに compactionRevision なし、成功なのに failureCode あり、
  // 純粋に論理的であるべき run に実行系 ID（effectId）がある、など。
  // `%j` はテスト名にレコードを JSON で埋め込む vitest の書式指定子。
  it.each([
    { ...admitted, unexpected: true },
    { ...admitted, attempt: 1 },
    { ...generating, candidateRef: ref },
    { ...candidate, candidateRef: null },
    { ...candidate, outcome: 'noop' },
    { ...completed, compactionRevision: null },
    { ...completed, failureCode: 'failure' },
    { ...completed, outcome: 'noop' },
    { ...admitted, run: { ...admitted.run, effectId: 'tool-effect' } },
  ])('rejects malformed or falsely terminal records %j', (record) => {
    expect(() => parseHistoryMaintenance(record)).toThrow();
  });

  // 【補足】操作の固定値（historyCutSequence / expectedCompactionRevision）や
  // 一度保存した candidateRef は遷移中に変更できないこと、
  // attempt を 2 つ以上飛ばす遷移が拒否されることを検証する。
  it('keeps operation pins and a saved candidate immutable across revisions', () => {
    expect(
      isHistoryMaintenanceSuccessor(generating, {
        ...candidate,
        historyCutSequence: 6,
      }),
    ).toBe(false);
    expect(
      isHistoryMaintenanceSuccessor(generating, {
        ...candidate,
        expectedCompactionRevision: 1,
      }),
    ).toBe(false);
    expect(
      isHistoryMaintenanceSuccessor(generating, { ...generating, attempt: 3 }),
    ).toBe(false);
    expect(
      isHistoryMaintenanceSuccessor(candidate, {
        ...completed,
        candidateRef: ref,
      }),
    ).toBe(false);
  });

  // 【補足】generating から直接 settled へ遷移できるのは noop（圧縮不要）と failed（失敗）だけで、
  // そのどちらも compactionRevision を持たずに確定できることを検証する。
  it('records no-op and failure without a compaction revision', () => {
    const noop = {
      ...generating,
      phase: 'settled',
      outcome: 'noop',
      run: { ...generating.run, state: 'settled' },
    };
    const failure = {
      ...generating,
      phase: 'settled',
      outcome: 'failed',
      failureCode: 'provider_unavailable',
      run: { ...generating.run, state: 'failed' },
    };
    expect(isHistoryMaintenanceSuccessor(generating, noop)).toBe(true);
    expect(isHistoryMaintenanceSuccessor(generating, failure)).toBe(true);
  });
});
