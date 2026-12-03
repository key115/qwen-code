/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type { ToolPermissionDenial } from '../../core/tool-result.js';
import type { SystemMessage } from '../../protocol/transcript/message.js';

// 【補足】このファイルの役割: ツール実行が権限ゲートで拒否された情報（ToolPermissionDenial）を、
// トランスクリプト（会話記録）に流す `system` / `permission_denied` メッセージへ変換する。
// 呼び出し元: packages/harness/core/src/event-bus/conversation/tools-settled.ts（ツール結果確定後に
// 拒否ごとに ctx.emit() する）。SDK 利用者や UI は、このメッセージで「どのツールがなぜ拒否されたか」を知る。
//
// 【補足】引数 denial は拒否内容（ツール名・入力・理由）、sessionId は所属セッション。
// 戻り値の uuid / timestamp は毎回新しく生成されるため、同じ拒否でも呼ぶたびに別メッセージになる。
// `...(cond ? { key: v } : {})` はスプレッド構文による「値があるときだけプロパティを付ける」書き方で、
// tool_denial_kind が未設定なら JSON にキー自体を出さない（undefined を出力しないため）。
export function createPermissionDeniedSystemMessage(
  denial: ToolPermissionDenial,
  sessionId: string,
): SystemMessage {
  return {
    type: 'system',
    subtype: 'permission_denied',
    content: denial.message,
    level: 'error',
    tool_name: denial.tool_name,
    tool_use_id: denial.tool_use_id,
    tool_input: denial.tool_input,
    message: denial.message,
    decision_reason_type: denial.decision_reason_type,
    decision_reason: denial.decision_reason,
    ...(denial.tool_denial_kind
      ? { tool_denial_kind: denial.tool_denial_kind }
      : {}),
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    sessionId,
  };
}
