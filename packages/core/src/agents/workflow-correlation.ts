/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ワークフロー実行を外部の呼び出し元と突き合わせる（相関付ける）ための
// 識別子（sourceRef / stepId）の型定義と検証関数を提供する。
// 主な利用箇所:
//   - packages/core/src/agents/runtime/workflow-runner.ts（readWorkflowSourceRef で sourceRef を検証）
//   - packages/core/src/agents/runtime/workflow-orchestrator.ts / workflow-sandbox.ts（readWorkflowStepId）
//   - packages/core/src/agents/runtime/workflow-journal.ts（ジャーナル復元時の再検証）
// 外部から渡される値（unknown）を信頼せず、ここで形と長さと制御文字を厳密にチェックする。
// 【推測】不正なデータがチェックポイントやジャーナルに混入するのを防ぐため。

// 【補足】ワークフロー定義の出所（どの定義のどのリビジョンか）を示す参照。
// id と revision の 2 フィールドのみを許可する（isWorkflowSourceRef で余分なキーを拒否）。
export interface WorkflowSourceRef {
  id: string;
  revision: string;
}

// 【補足】ワークフロー内から別ワークフローを呼び出した 1 回分の追跡記録。
// status は文字列リテラルのユニオン型（union type）で、Java の enum に近いが実体はただの文字列。
// 末尾 `?` のフィールドはオプショナル（undefined を許容）を意味する。
export interface WorkflowCallTrace {
  id: string;
  stepId?: string;
  workflowName?: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  startedAt: number;
  endedAt?: number;
  error?: string;
}

// 【補足】記録するワークフロー呼び出し追跡（WorkflowCallTrace）の上限件数。
// workflow-orchestrator.ts で、これを超えた呼び出しは記録せず、超えた最初の 1 回だけ
// workflowCallsTruncated イベントを通知する。workflow-snapshot.ts / workflow-run-registry.ts でも上限として使う。
// 【推測】記録データの肥大化を防ぐための上限。
export const MAX_WORKFLOW_CALL_TRACES = 1_000;

// 【補足】相関 ID として妥当な文字列かを判定する型ガード（戻り値型 `value is string`）。
// true を返すと、呼び出し側では value が string 型に絞り込まれる（Java の instanceof 後のキャストを
// コンパイラが自動で行うイメージ）。条件: 空でない / maxLength 以下 / 前後に空白がない /
// C0・C1 制御文字（\u0000-\u001f, \u007f-\u009f）を含まない。【推測】ログ偽装や改行注入を防ぐ目的。
function isCorrelationId(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLength &&
    value === value.trim() &&
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f\u007f-\u009f]/u.test(value)
  );
}

// 【補足】value が WorkflowSourceRef の形（キーがちょうど id と revision の 2 つ）かを判定する型ガード。
// null・非オブジェクト・配列を先に除外し、Object.hasOwn で自身のプロパティであること
// （プロトタイプ経由の継承プロパティではないこと）を確認している。
export function isWorkflowSourceRef(
  value: unknown,
): value is WorkflowSourceRef {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const ref = value as Record<string, unknown>;
  return (
    Object.keys(ref).length === 2 &&
    Object.hasOwn(ref, 'id') &&
    Object.hasOwn(ref, 'revision') &&
    isCorrelationId(ref['id'], 256) &&
    isCorrelationId(ref['revision'], 256)
  );
}

// 【補足】任意入力から sourceRef を読み取る。undefined なら「指定なし」として undefined を返し、
// 不正な形なら例外を投げる。成功時は余分な参照を持たない新しいオブジェクトを Object.freeze で
// 不変化して返す（【推測】呼び出し元が後から書き換えても記録済みデータが変わらないようにするため）。
export function readWorkflowSourceRef(
  value: unknown,
): WorkflowSourceRef | undefined {
  if (value === undefined) return undefined;
  if (!isWorkflowSourceRef(value)) {
    throw new Error(
      'Workflow sourceRef must contain only id and revision, each a non-empty string of at most 256 characters without surrounding whitespace or control characters.',
    );
  }
  return Object.freeze({ id: value.id, revision: value.revision });
}

// 【補足】ワークフロー内のステップ識別子（stepId）を検証して返す。上限は 128 文字。
// undefined は「指定なし」として許容し、それ以外の不正値は例外にする。
export function readWorkflowStepId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (!isCorrelationId(value, 128)) {
    throw new Error(
      'Workflow stepId must be a non-empty string of at most 128 characters without surrounding whitespace or control characters.',
    );
  }
  return value;
}
