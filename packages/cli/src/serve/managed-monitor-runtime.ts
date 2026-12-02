/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  MANAGED_MONITOR_ROUTE,
  monitorUnitNameOf,
  type ManagedMonitorOperationView,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-monitor-protocol.js';
import type { ManagedMonitorRegistry } from './managed-monitor-registry.js';

// H3 of #12827: the worker-side answerer of the monitor maintenance route,
// mirroring the shell route's discipline: status reports what the registry
// itself physically knows (running, or what it retained after a proven
// end), and stop terminates with the same evidence rules — an end it
// cannot prove is `unknown`, never a claimed exit.
//
// 日本語
// #12827 の H3: Monitor 維持管理ルートに応答するワーカー側の処理。Shell ルートと同じ規律に従う:
// status はレジストリ自身が物理的に把握していること（実行中か、証明された終了の後に
// 保持しているもの）だけを報告し、stop も同じ証拠ルールで停止する。証明できない終了は
// `unknown` とし、決して「終了した」とは主張しない。
//
// 【補足】このファイルの役割: managed-monitor-routes.ts から呼ばれる ManagedMonitorRuntime を定義する。
// 状態は持たず、managed-monitor-registry.ts の ManagedMonitorRegistry を参照して応答を組み立てる。
// 生成元: managed-context-worker.ts（new ManagedMonitorRuntime(monitorRegistry)）。

// 【補足】機械可読な code（'managed_monitor_*'）を持つ例外。ルート側で HTTP ステータスに変換される。
export class ManagedMonitorError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ManagedMonitorError';
  }
}

interface ParsedOperation {
  readonly kind: 'monitor-status' | 'monitor-stop';
  readonly operationId: string;
  readonly targetOperationId: string;
}

const KEYS = ['kind', 'operationId', 'sessionKey', 'targetOperationId'];

// 【補足】operation の検証。キー集合が KEYS と完全一致、kind が status/stop のいずれか、
// sessionKey に tenantId/sessionId（文字列）があること、操作 ID が 1〜512 文字であることを確認する。
// 【注意: 実装との差異】sessionKey の中身は型のみ確認しており、値がこのワーカーのテナントと
// 一致するかは見ていない（セッションの照合は runtimeSessionId で行う）。
function parseOperation(value: unknown): ParsedOperation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ManagedMonitorError(
      'managed_monitor_invalid',
      'Monitor operation is invalid.',
    );
  }
  const object = value as Record<string, unknown>;
  if (Object.keys(object).sort().join(',') !== [...KEYS].sort().join(',')) {
    throw new ManagedMonitorError(
      'managed_monitor_invalid',
      'Monitor operation is invalid.',
    );
  }
  const kind = object['kind'];
  if (kind !== 'monitor-status' && kind !== 'monitor-stop') {
    throw new ManagedMonitorError(
      'managed_monitor_invalid',
      'Monitor operation is invalid.',
    );
  }
  const sessionKey = object['sessionKey'];
  if (
    !sessionKey ||
    typeof sessionKey !== 'object' ||
    typeof (sessionKey as Record<string, unknown>)['tenantId'] !== 'string' ||
    typeof (sessionKey as Record<string, unknown>)['sessionId'] !== 'string'
  ) {
    throw new ManagedMonitorError(
      'managed_monitor_invalid',
      'Monitor operation scope is invalid.',
    );
  }
  for (const key of ['operationId', 'targetOperationId'] as const) {
    const field = object[key];
    if (typeof field !== 'string' || !field || field.length > 512) {
      throw new ManagedMonitorError(
        'managed_monitor_invalid',
        `Monitor operation ${key} is invalid.`,
      );
    }
  }
  return {
    kind,
    operationId: object['operationId'] as string,
    targetOperationId: object['targetOperationId'] as string,
  };
}

export class ManagedMonitorRuntime {
  constructor(private readonly registry: ManagedMonitorRegistry) {}

  // 【補足】応答の決め方:
  //   1. targetOperationId から unitName を導出（monitorUnitNameOf）
  //   2. 実行中で、かつ要求元セッションの監視なら
  //      - status → 'running'
  //      - stop   → 最大 5 秒の猶予で停止。終了の証拠（evidence）が得られれば 'exited'、
  //                 得られなければ 'unknown'
  //   3. 既に終了済みで、要求元セッションのもので証拠が保持されていれば 'exited'
  //   4. それ以外（他セッション・不明）は 'unknown'
  // 他セッションの監視には触れず存在も明かさない（'unknown' と区別がつかない）。
  async control(
    runtimeSessionId: string,
    value: unknown,
  ): Promise<ManagedMonitorOperationView> {
    const operation = parseOperation(value);
    const unitName = monitorUnitNameOf(operation.targetOperationId);
    const registered = this.registry.describe(unitName);
    if (registered && registered.sessionId === runtimeSessionId) {
      if (operation.kind === 'monitor-status') {
        return {
          operationId: operation.targetOperationId,
          state: 'running',
          unitName,
        };
      }
      const receipt = await this.registry.terminate(unitName, 5_000);
      if (!receipt || receipt.evidence === null) {
        return { operationId: operation.targetOperationId, state: 'unknown' };
      }
      return {
        operationId: operation.targetOperationId,
        state: 'exited',
        unitName,
        evidence: receipt.evidence,
      };
    }
    const finished = this.registry.describeFinished(unitName);
    if (
      finished &&
      finished.sessionId === runtimeSessionId &&
      finished.receipt.evidence !== null
    ) {
      // A watch that ended on this worker answers from its retained
      // receipt, for status and stop alike: both are idempotent.
      // このワーカー上で終了した監視は、status でも stop でも保持済みのレシートから応答する:
      // どちらも冪等（何度呼んでも同じ結果）である。
      return {
        operationId: operation.targetOperationId,
        state: 'exited',
        unitName,
        evidence: finished.receipt.evidence,
      };
    }
    return { operationId: operation.targetOperationId, state: 'unknown' };
  }
}

// 【補足】core のルート定数を再エクスポートする（利用側がこのモジュールだけ import すれば済むように）。
export { MANAGED_MONITOR_ROUTE };
