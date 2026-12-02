/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { QueryEvent } from '../core/query-event.js';
import type { Message } from '../protocol/transcript/message.js';

// 【補足】このファイルの役割: サブエージェントが生成したメッセージ／クエリイベントに
// 「どのセッションの、どの親 Agent ツール呼び出し（tool_use_id）から生まれたか」を刻印する。
// これによりトランスクリプト保存・セッション再開（resume）・SDK への投影で親子関係が失われない。
// 呼び出し元: agents/run-subagent.ts の runSubagent()（通常のサブエージェント）と
// core/forkedAgent.ts（fork 実行）。どちらも子のイベントを親へ流す直前にこの関数を通す。

// 【補足】刻印する情報。sessionId はルート（メイン）セッションの ID、
// parentToolUseId はこのサブエージェントを起動した Agent ツール呼び出しの tool_use_id。
// `?:` はオプショナルプロパティ（undefined を許す）。Java の nullable フィールドに近い。
export interface SubagentMessageContext {
  sessionId: string;
  parentToolUseId?: string;
}

/**
 * Stamp subagent-emitted messages with the root session ID and the parent
 * Agent tool_use_id so transcript persistence, resume, and SDK projection all
 * preserve the parent-child relationship.
 *
 * 日本語
 * サブエージェントが出力したメッセージに、ルートセッション ID と親 Agent ツールの
 * tool_use_id を刻印する。これでトランスクリプトの永続化・再開・SDK への投影の
 * いずれでも親子関係が保たれる。
 * 【補足】元の message は変更せず、スプレッド構文 `{ ...message }` で浅いコピーを作って返す
 * （イミュータブル更新）。message.type で分岐すると TypeScript がユニオン型を絞り込む
 * （判別可能ユニオン / discriminated union）ので、型ごとに存在するフィールドだけを設定できる。
 * - assistant: sessionId（内部用 camelCase）と session_id（SDK 互換の snake_case）の両方を付ける。
 * - user: sessionId と parent_tool_use_id。
 * - それ以外（system 等）: sessionId のみ。
 * `?? null` は parentToolUseId が undefined のとき null にする（SDK 側は null で「親なし」を表す）。
 */
export function attachSubagentMessageContext(
  message: Message,
  context: SubagentMessageContext,
): Message {
  const { sessionId, parentToolUseId } = context;

  if (message.type === 'assistant') {
    return {
      ...message,
      sessionId,
      session_id: sessionId,
      parent_tool_use_id: parentToolUseId ?? null,
    };
  }

  if (message.type === 'user') {
    return {
      ...message,
      sessionId,
      parent_tool_use_id: parentToolUseId ?? null,
    };
  }

  return {
    ...message,
    sessionId,
  };
}

// 【補足】QueryEvent（クエリループが流すイベントのユニオン型）版。
// assistant/user/system は永続化される Message なので上の関数に委譲する。
// stream_event（ストリーミング中の部分出力）は Message ではないが SDK に転送されるため、
// session_id と parent_tool_use_id を付けて親子関係を示す。
// それ以外の一時的なイベント（request_start 等）はそのまま返す。
export function attachSubagentQueryEventContext(
  event: QueryEvent,
  context: SubagentMessageContext,
): QueryEvent {
  if (
    event.type === 'assistant' ||
    event.type === 'user' ||
    event.type === 'system'
  ) {
    return attachSubagentMessageContext(event, context);
  }

  if (event.type === 'stream_event') {
    return {
      ...event,
      session_id: context.sessionId,
      parent_tool_use_id: context.parentToolUseId ?? null,
    };
  }

  return event;
}
