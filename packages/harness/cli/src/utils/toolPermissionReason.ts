/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ToolPermissionReason } from '@qwen-code/core';

// 【補足】このファイルの役割: ツール実行の許可/拒否判定の理由（ToolPermissionReason）を、外部プロトコル
// （SDK の canUseTool 応答など）向けの文字列形式に変換（シリアライズ）する。
// 主な呼び出し元: packages/harness/cli/daemon-host.ts（デーモンが権限判定の結果をクライアントへ送る際）。
// 内部の判定理由の種類（attribution.type）は外部仕様より細かいので、ここで外部の値の集合に丸める。

// 【補足】外部に公開する判定理由の種類（文字列リテラルのユニオン型）。

export type CanUseToolDecisionReasonType =
  | 'rule'
  | 'mode'
  | 'subcommandResults'
  | 'permissionPromptTool'
  | 'hook'
  | 'asyncAgent'
  | 'sandboxOverride'
  | 'workingDir'
  | 'safetyCheck'
  | 'classifier'
  | 'other';

// 【補足】内部の attribution.type を外部の種類に対応付ける。
// 例: 'managedRule'（管理者が配布したルール）→ 'rule'、'interaction'（ユーザー操作）→ 'other'。
// 未知の種類は undefined を返し、外部には理由の種類を送らない。
export function serializeCanUseToolDecisionReasonType(
  reason: ToolPermissionReason | undefined,
): CanUseToolDecisionReasonType | undefined {
  if (!reason) {
    return undefined;
  }
  switch (reason.attribution.type) {
    case 'managedRule':
      return 'rule';
    case 'rule':
    case 'mode':
    case 'hook':
    case 'classifier':
    case 'workingDir':
    case 'safetyCheck':
      return reason.attribution.type;
    case 'interaction':
    case 'other':
      return 'other';
    default:
      return undefined;
  }
}

export function getCanUseToolClassifierApprovable(
  reason: ToolPermissionReason | undefined,
): boolean | undefined {
  // Only a safety objection carries this: it says whether Auto's classifier is
  // allowed to approve the call despite the objection.
  // これは安全性を理由とする異議だけが持ち、異議があっても Auto の分類器が呼び出しを承認してよいかどうかを示す。
  if (reason?.attribution.type === 'safetyCheck') {
    return reason.attribution.classifierApprovable;
  }
  return undefined;
}

// 【補足】判定理由の説明文（自由記述）を返す。ルール/モードは種類名だけで十分なので undefined、
// 管理ルールはメッセージ、フックは理由文（無ければ「Hook: フック名」）を返す。
export function serializeCanUseToolDecisionReason(
  reason: ToolPermissionReason | undefined,
): string | undefined {
  if (!reason) {
    return undefined;
  }
  // A rule or a mode speaks for itself — naming it is the whole explanation,
  // and the free-text field would only repeat the type. The rest carry prose.
  // 規則やモードについては、その名前自体が説明になる。
  // 自由記述に同じ内容を繰り返さず、それ以外の理由には説明文を持たせる。
  switch (reason.attribution.type) {
    case 'managedRule':
      return reason.message;
    case 'rule':
    case 'mode':
      return undefined;
    case 'hook':
      return (
        reason.attribution.reason ?? `Hook: ${reason.attribution.hookName}`
      );
    default:
      return reason.attribution.reason;
  }
}
