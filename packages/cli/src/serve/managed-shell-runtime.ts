/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Shell 保守ルート（managed-shell-routes.ts）の実処理。
// バックグラウンドシェルの状態照会（shell-status）と終了（shell-terminate）を、
// ManagedBackgroundShellRegistry（managed-background-shell-registry.ts）が把握する事実だけに基づいて答える。
// 生成元: packages/cli/src/serve/managed-context-worker.ts の `new ManagedShellRuntime(backgroundRegistry)`。
import {
  MANAGED_SHELL_ROUTE,
  shellUnitNameOf,
  type ManagedShellOperationView,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-shell-protocol.js';
import type { ManagedBackgroundShellRegistry } from './managed-background-shell-registry.js';

// H3 of #12827: the worker-side answerer of the shell maintenance route.
// It is deliberately narrow: status reports what the registry itself
// physically knows (running, or what it retained after a proven end),
// and terminate drains with the same evidence rules as the supervisor —
// an end it cannot prove is `unknown`, never a claimed exit.
//
// 日本語
// #12827 の H3: Shell 保守ルートに応答するワーカー側の実装。
// 意図的に機能を絞っている。status はレジストリ自身が物理的に把握していること
// （実行中か、終了が証明された後に保持している情報）だけを報告し、terminate は supervisor と
// 同じ証拠ルールで終了処理を行う。証明できない終了は `unknown` とし、終了したとは決して主張しない。

// 【補足】機械可読な code（例: managed_shell_invalid）を持つ例外。ルート側で HTTP ステータスの決定に使う。
// `readonly code` はコンストラクタ引数でフィールド宣言を兼ねる TypeScript の省略記法。
export class ManagedShellError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ManagedShellError';
  }
}

interface ParsedOperation {
  readonly kind: 'shell-status' | 'shell-terminate';
  readonly operationId: string;
  readonly targetOperationId: string;
}

// 【補足】operation オブジェクトに許されるキーの完全な集合（過不足があれば invalid）。
const KEYS = ['kind', 'operationId', 'sessionKey', 'targetOperationId'];

// 【補足】未検証の operation を厳格に検査して ParsedOperation に変換する。
// kind は 2 種のみ、sessionKey は tenantId/sessionId の文字列を持つこと、
// operationId/targetOperationId は 1〜512 文字の文字列であることを要求する。
// sessionKey は形式検証のみで戻り値には含めない（スコープ照合は runtimeSessionId で行う）。
function parseOperation(value: unknown): ParsedOperation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ManagedShellError(
      'managed_shell_invalid',
      'Shell operation is invalid.',
    );
  }
  const object = value as Record<string, unknown>;
  if (Object.keys(object).sort().join(',') !== [...KEYS].sort().join(',')) {
    throw new ManagedShellError(
      'managed_shell_invalid',
      'Shell operation is invalid.',
    );
  }
  const kind = object['kind'];
  if (kind !== 'shell-status' && kind !== 'shell-terminate') {
    throw new ManagedShellError(
      'managed_shell_invalid',
      'Shell operation is invalid.',
    );
  }
  const sessionKey = object['sessionKey'];
  if (
    !sessionKey ||
    typeof sessionKey !== 'object' ||
    typeof (sessionKey as Record<string, unknown>)['tenantId'] !== 'string' ||
    typeof (sessionKey as Record<string, unknown>)['sessionId'] !== 'string'
  ) {
    throw new ManagedShellError(
      'managed_shell_invalid',
      'Shell operation scope is invalid.',
    );
  }
  for (const key of ['operationId', 'targetOperationId'] as const) {
    const field = object[key];
    if (typeof field !== 'string' || !field || field.length > 512) {
      throw new ManagedShellError(
        'managed_shell_invalid',
        `Shell operation ${key} is invalid.`,
      );
    }
  }
  return {
    kind,
    operationId: object['operationId'] as string,
    targetOperationId: object['targetOperationId'] as string,
  };
}

export class ManagedShellRuntime {
  constructor(private readonly registry: ManagedBackgroundShellRegistry) {}

  // 【補足】判定の流れ:
  // 1. targetOperationId から shellUnitNameOf() でユニット名を求める。
  // 2. 同じセッションで実行中なら、status は 'running'、terminate は最大 5 秒かけて終了させ、
  //    終了の証拠（evidence）があれば 'exited'、無ければ 'unknown'。
  // 3. 既に終了済みで受領証（receipt）を保持していれば、status/terminate とも 'exited' を返す（冪等）。
  // 4. それ以外（別セッション・未知・証拠なし）は 'unknown'。他セッションの存在は漏らさない。
  async control(
    runtimeSessionId: string,
    value: unknown,
  ): Promise<ManagedShellOperationView> {
    const operation = parseOperation(value);
    const unitName = shellUnitNameOf(operation.targetOperationId);
    const registered = this.registry.describe(unitName);
    if (registered && registered.sessionId === runtimeSessionId) {
      if (operation.kind === 'shell-status') {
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
      // A Shell that ended on this worker answers from its retained
      // receipt, for status and terminate alike: both are idempotent.
      // このワーカー上で終了した Shell は、status でも terminate でも保持している受領証から応答する。
      // どちらの操作も冪等（idempotent）である。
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

export { MANAGED_SHELL_ROUTE };
