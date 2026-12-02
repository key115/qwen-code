/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part } from '@google/genai';
import { ApprovalMode } from '../config/approval-mode.js';
import { wrapSystemReminder } from './environmentContext.js';
import { isUserPromptSubmitContextPartText } from '../hooks/user-prompt-submit-context.js';

// 【補足】このファイルの役割: 現在の承認モード（ApprovalMode: default / auto-edit / auto / yolo / plan）を
// モデルに伝える「権限コンテキストのスナップショット」を、会話履歴の user メッセージに
// <system-reminder> として差し込む。モデルが設定ファイルや過去のツール成功から現在のモードを
// 誤推測しないようにするのが目的。パートの partMetadata にモード名を記録し、前回と同じなら再送しない。
// 主な呼び出し元: ./llm-chat.ts（getRequestHistoryForRoute() でリクエスト用履歴に追加）、
// services/session-api-history.ts。
// 【補足】PERMISSION_CONTEXT_METADATA は、履歴中のどのパートが権限スナップショットかを識別する
// partMetadata のキー。
export const PERMISSION_CONTEXT_METADATA = 'qwen-code:permission-context';

// 【補足】モードごとにモデルへ伝える説明文（英語のまま LLM に送られる）。`Record<ApprovalMode, string>` は
// 「すべての ApprovalMode をキーに持つ」マップ型で、モード追加時に記述漏れがあるとコンパイルエラーになる。
const MODE_GUIDANCE: Record<ApprovalMode, string> = {
  [ApprovalMode.DEFAULT]:
    'Tool defaults and permission rules determine which actions require approval. Read-only or explicitly allowed actions may run without a prompt.',
  [ApprovalMode.AUTO_EDIT]:
    'File edits may be auto-approved. Other actions still follow permission rules and confirmation checks.',
  [ApprovalMode.AUTO]:
    'An automatic reviewer can evaluate actions that require review. Runtime checks may still deny an action or require manual approval.',
  [ApprovalMode.YOLO]:
    'Tool approvals are bypassed where permitted. Explicit deny rules and other runtime restrictions still apply.',
  [ApprovalMode.PLAN]:
    'Plan-mode restrictions apply. Only operations permitted by the plan-mode runtime may execute.',
};

// 【補足】履歴を末尾から遡り、user メッセージ内で最後に差し込まれた権限スナップショットのパートを返す
// （無ければ undefined）。findLast は配列を後ろから探す ES2023 のメソッド。
// llm-chat.ts では「権限コンテキスト機能が有効か」の判定（permissionContextEnabled）にも使われる。
export function findLatestPermissionContext(
  history: readonly Content[],
): Part | undefined {
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role !== 'user') continue;
    const snapshot = history[i].parts?.findLast((part) => {
      const mode = part.partMetadata?.[PERMISSION_CONTEXT_METADATA];
      return typeof mode === 'string' && Object.hasOwn(MODE_GUIDANCE, mode);
    });
    if (snapshot) return snapshot;
  }
  return undefined;
}

// 【補足】現在のモードに対応するスナップショットのパートを生成する。直前のスナップショットとモード・
// 本文が完全に同じなら undefined（＝追加不要）を返し、同じ内容を毎ターン重複させない。
export function getPermissionContextSnapshot(
  history: readonly Content[],
  mode: ApprovalMode,
): Part | undefined {
  const text = wrapSystemReminder(
    `Effective permissions (runtime snapshot; supersedes earlier permission-mode context):
The current runtime approval mode is \`${mode}\`.
${MODE_GUIDANCE[mode]}
Use this runtime state instead of inferring the current mode from settings files or successful tool calls. A successful tool call alone does not establish whether a user approved it. The runtime enforces permissions for each tool call; this context does not grant additional permissions.`,
  );
  const previous = findLatestPermissionContext(history);
  if (
    previous?.partMetadata?.[PERMISSION_CONTEXT_METADATA] === mode &&
    previous.text === text
  )
    return undefined;
  return { text, partMetadata: { [PERMISSION_CONTEXT_METADATA]: mode } };
}

// 【補足】スナップショットを履歴に追加する（引数の配列を直接変更する）。末尾が user メッセージで
// なければ新しい user メッセージとして追加し、user メッセージならそのパート列に挿入する。
// 末尾のパートが UserPromptSubmit フックのコンテキスト（受領記録）なら、その直前に入れる。
export function appendPermissionContext(
  history: Content[],
  snapshot: Part,
): void {
  const last = history.at(-1);
  if (last?.role !== 'user') {
    history.push({ role: 'user', parts: [snapshot] });
    return;
  }
  const parts = last.parts ?? [];
  const offset = isUserPromptSubmitContextPartText(parts.at(-1)?.text ?? '')
    ? parts.length - 1
    : parts.length;
  // 按发生顺序追加，保留前导工具结果和末尾 UserPromptSubmit 收据；只复制当前消息。
  // （発生順に追加し、先頭側のツール結果と末尾の UserPromptSubmit 受領記録は保持する。コピーするのは
  // 現在のメッセージだけ（元のメッセージオブジェクトは変更せず、スプレッド構文で新しいオブジェクトを作る））
  history[history.length - 1] = {
    ...last,
    parts: [...parts.slice(0, offset), snapshot, ...parts.slice(offset)],
  };
}
