/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SDK などの制御要求に含まれるコンテキストウィンドウ指定
// （contextWindow / context_window）を解釈するユーティリティ。
// 主な呼び出し元:
//   - packages/harness/cli/src/thread-manager/thread-session/threadSession.ts
//     （initialize 要求の宣言から parseContextWindowControlValue() で読む）
//   - packages/harness/cli/src/thread-manager/thread-session/handlers/modelHandlers.ts（parseContextWindow）
//   - packages/harness/cli/daemon-host.ts から製品側デーモンへ再公開もされている

// 【補足】解釈結果の判別可能なユニオン型:
//   'missing' = キー自体がない（変更しない）、'clear' = null が明示された（設定を消す）、
//   'set' = 正の整数が指定された、'invalid' = それ以外の不正な値（raw に元の値を保持）。
// 「未指定」と「null 指定」を区別するのがポイント。
export type ParsedContextWindowControlValue =
  | { kind: 'missing' }
  | { kind: 'clear' }
  | { kind: 'set'; value: number }
  | { kind: 'invalid'; raw: unknown };

// 【補足】正の整数ならその値、それ以外は undefined。
export function parseContextWindow(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : undefined;
}

export function parseContextWindowControlValue(
  request: Record<string, unknown>,
): ParsedContextWindowControlValue {
  // 【補足】camelCase と snake_case の両方のキー名を受け付ける（両方あれば camelCase 優先）。
  // hasOwnProperty を Object.prototype 経由で呼ぶのは、request 自身が同名プロパティで
  // 上書きしていても正しく判定できるようにする定石。
  const hasCamel = Object.prototype.hasOwnProperty.call(
    request,
    'contextWindow',
  );
  const hasSnake = Object.prototype.hasOwnProperty.call(
    request,
    'context_window',
  );
  if (!hasCamel && !hasSnake) {
    return { kind: 'missing' };
  }

  const raw = hasCamel ? request['contextWindow'] : request['context_window'];
  if (raw === null) {
    return { kind: 'clear' };
  }

  const parsed = parseContextWindow(raw);
  return parsed === undefined
    ? { kind: 'invalid', raw }
    : { kind: 'set', value: parsed };
}
