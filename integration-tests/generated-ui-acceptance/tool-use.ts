/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 記録されたモデルリクエスト（会話履歴）から、モデルが Generated UI の
// 表示ツールを呼んだか、そのうち何回が VIEW_ERROR（生成ビューの不正による拒否）で返されたかを数える。
// live-case.ts の runLiveCase() と replay.ts から呼ばれ、レポートの Tool called / VIEW_ERROR 列になる。
import { SHOW_TOOL, messageText, type RecordedRequest } from './harness.js';

// 【補足】ツール結果メッセージが VIEW_ERROR かを判定する。2 つの形式に対応する:
//   1. 現行形式: 本文が 'VIEW_ERROR: ' で始まる
//   2. 旧形式: "MCP tool ... reported tool error ..." の後ろに functionResponse の JSON が埋め込まれ、
//      その error.isError が true かつ error.content が 'VIEW_ERROR: ' で始まる
function isViewError(content: unknown): boolean {
  const text = messageText(content);
  if (text.startsWith('VIEW_ERROR: ')) return true;

  const marker = ' with response: ';
  // Older recordings wrap the error result, including its content and isError.
  // 古い記録では、エラー結果（content と isError を含む）が包まれた形になっている。
  if (
    !text.startsWith(
      "MCP tool 'generated_ui_show' reported tool error for function call: ",
    )
  ) {
    return false;
  }
  const start = text.indexOf(`${marker}[{"functionResponse":`);
  if (start === -1) return false;

  try {
    const parts = JSON.parse(text.slice(start + marker.length)) as Array<{
      functionResponse?: {
        response?: { error?: { isError?: boolean; content?: unknown } };
      };
    }>;
    const error = parts[0]?.functionResponse?.response?.error;
    return (
      error?.isError === true &&
      messageText(error.content).startsWith('VIEW_ERROR: ')
    );
  } catch {
    return false;
  }
}

/**
 * Whether the model called `generated_ui_show`, and how many of those calls
 * came back as `VIEW_ERROR`, across every recorded main request. A case may
 * drive several sessions, so no single request holds the whole history; each
 * tool call is counted once however often its history is resent.
 *
 * 日本語
 * 記録されたすべてのメインリクエストを通して、モデルが `generated_ui_show` を呼んだか、
 * そのうち何回が `VIEW_ERROR` で返ってきたか。1 つのケースが複数のセッションを動かすこともあるので、
 * 単一のリクエストが全履歴を持つとは限らない。各ツール呼び出しは、その履歴が何度再送されても 1 回と数える。
 * 【補足】リクエストごとに会話履歴全体が再送されるため、ツール呼び出し ID の Set で重複を除いている。
 */
export function toolUse(main: RecordedRequest[]): {
  calledTool: boolean;
  viewErrors: number;
} {
  const showIds = new Set<string | undefined>();
  const rejected = new Set<string | undefined>();
  let calledTool = false;
  for (const request of main) {
    for (const message of request.messages) {
      for (const call of message.tool_calls ?? []) {
        if (call.function?.name !== SHOW_TOOL) continue;
        calledTool = true;
        showIds.add(call.id);
      }
    }
    for (const message of request.messages) {
      if (
        message.role === 'tool' &&
        showIds.has(message.tool_call_id) &&
        isViewError(message.content)
      ) {
        rejected.add(message.tool_call_id);
      }
    }
  }
  return { calledTool, viewErrors: rejected.size };
}
