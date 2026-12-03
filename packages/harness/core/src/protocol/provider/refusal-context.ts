/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AssistantMessage,
  ContentBlockParam,
  Message,
  UserMessage,
} from '../transcript/message.js';
import type { ModelToolUseBlock } from '../../provider/event/modelCompleteEvent.js';

// 【補足】このファイルの役割: 会話履歴中の「拒否（refusal）された応答」を、モデルに再送する前に
// 整理する projectRefusalContext() を提供する（./request-converter.ts から呼ばれる）。

/**
 * 为 Provider 投影 refusal 历史，同时保留 durable transcript 中的事实。
 *
 * refusal marker 前最后一组 Assistant 消息属于失败的模型响应。该组只保留
 * 已有配对 tool_result 的 tool_use；自然语言、思考块和孤立工具调用不会再次
 * 发送给模型。触发 refusal 的用户输入和更早已经闭合的工具事实保持不变。
 *
 * 日本語
 * プロバイダーに送る用に refusal（拒否応答）の履歴を投影（射影）しつつ、永続化された会話記録
 * （durable transcript）の事実自体はそのまま残す。
 *
 * refusal マーカーの直前にあるアシスタントメッセージ群は、失敗したモデル応答に属する。その群からは
 * 対になる tool_result がすでにある tool_use だけを残し、自然言語の本文・思考ブロック・対の無い
 * ツール呼び出しはモデルに再送しない。refusal を引き起こしたユーザー入力と、それより前に完結している
 * ツールの事実はそのまま変えない。
 *
 * 【補足】背景: コンテンツフィルター等でモデルの応答が拒否されると、会話履歴には
 * 「isContentFilteredMessage=true のアシスタントメッセージ（マーカー）」が入る。そのまま次のリクエストに
 * 含めると、拒否された中途半端な応答をモデルが再び読んでしまう。そこで送信直前に次のように書き換える:
 *   変換前: [user入力, assistant(本文+tool_use A, B), user(tool_result A), マーカー]
 *   変換後: [user入力, assistant(tool_use A のみ), user(tool_result A)]
 * tool_use と tool_result は API 上必ず対で存在する必要があるため、結果のある A だけを残し、
 * 結果の無い B と本文は捨てる。マーカー自体も取り除く。
 * 呼び出し元: ./request-converter.ts の normalizeMessagesForAPI()。元の配列は変更しない（コピーを返す）。
 */
export function projectRefusalContext(
  messages: readonly Message[],
): readonly Message[] {
  const projected = [...messages];

  // 【補足】後ろから前へマーカーを探す。各マーカーについて:
  // 1. 直前の失敗応答（連続するアシスタントメッセージ群）の範囲 [start, end] を特定。無ければマーカーだけ削除
  // 2. 応答の後〜マーカーの前にある tool_result の tool_use_id を集める
  // 3. 応答群から、結果のある tool_use だけを残したアシスタントメッセージを作る
  // 4. 応答の後〜マーカー前のメッセージは、残した tool_use に対応する tool_result だけを残す
  // 5. [start, マーカー] の範囲を置換結果で差し替え、markerIndex を start に戻して探索を続ける
  //    （差し替えで配列長が変わるため、for のデクリメントで start-1 から再開する）
  for (
    let markerIndex = projected.length - 1;
    markerIndex >= 0;
    markerIndex--
  ) {
    const marker = projected[markerIndex];
    if (!marker || !isRefusalMarker(marker)) continue;

    const response = findRefusalResponse(projected, markerIndex);
    if (!response) {
      projected.splice(markerIndex, 1);
      continue;
    }

    const resultToolUseIds = collectResultToolUseIds(
      projected,
      response.end + 1,
      markerIndex,
    );
    const retainedToolUseIds = new Set<string>();
    const replacement: Message[] = [];

    for (let index = response.start; index <= response.end; index++) {
      const message = projected[index];
      if (message?.type !== 'assistant') continue;
      const toolUses = message.message.content.filter(
        (block): block is ModelToolUseBlock =>
          block.type === 'tool_use' && resultToolUseIds.has(block.id),
      );
      if (toolUses.length === 0) continue;
      for (const toolUse of toolUses) retainedToolUseIds.add(toolUse.id);
      replacement.push({
        ...message,
        message: {
          ...message.message,
          content: toolUses,
        },
      });
    }

    for (let index = response.end + 1; index < markerIndex; index++) {
      const message = projected[index];
      if (!message) continue;
      if (message.type !== 'user' || !isToolResultMessage(message)) {
        replacement.push(message);
        continue;
      }

      const retainedContent = message.message.content.filter(
        (block) =>
          block.type !== 'tool_result' ||
          retainedToolUseIds.has(block.tool_use_id),
      );
      if (retainedContent.length === 0) continue;
      replacement.push(cloneToolResultMessage(message, retainedContent));
    }

    projected.splice(
      response.start,
      markerIndex - response.start + 1,
      ...replacement,
    );
    markerIndex = response.start;
  }

  return projected;
}

// 【補足】コンテンツフィルターで拒否されたことを示すアシスタントメッセージ（マーカー）か。
function isRefusalMarker(message: Message): message is AssistantMessage {
  return (
    message.type === 'assistant' && message.isContentFilteredMessage === true
  );
}

// 【補足】マーカーの直前から tool_result メッセージを読み飛ばし、そこが assistant なら end とする。
// さらに連続する assistant を遡って start を決める。assistant が見つからなければ undefined。
function findRefusalResponse(
  messages: readonly Message[],
  markerIndex: number,
): { start: number; end: number } | undefined {
  let end = markerIndex - 1;
  while (end >= 0 && isToolResultMessage(messages[end])) end--;
  if (end < 0 || messages[end]?.type !== 'assistant') return undefined;

  let start = end;
  while (start > 0 && messages[start - 1]?.type === 'assistant') start--;
  return { start, end };
}

// 【補足】[start, end) の範囲にある tool_result が参照する tool_use_id を集める。
function collectResultToolUseIds(
  messages: readonly Message[],
  start: number,
  end: number,
): Set<string> {
  const result = new Set<string>();
  for (let index = start; index < end; index++) {
    const message = messages[index];
    if (!isToolResultMessage(message)) continue;
    for (const block of message.message.content) {
      if (block.type === 'tool_result') result.add(block.tool_use_id);
    }
  }
  return result;
}

// 【補足】tool_result ブロックを 1 つ以上含むユーザーメッセージか（型ガード。true なら content が配列だと確定する）。
function isToolResultMessage(
  message: Message | undefined,
): message is UserMessage & { message: { content: ContentBlockParam[] } } {
  return (
    message?.type === 'user' &&
    Array.isArray(message.message.content) &&
    message.message.content.some((block) => block.type === 'tool_result')
  );
}

// 【補足】content を差し替えたコピーを返す。何も削られていなければ元のオブジェクトをそのまま返す（無駄なコピーを避ける）。
function cloneToolResultMessage(
  message: UserMessage & { message: { content: ContentBlockParam[] } },
  content: ContentBlockParam[],
): UserMessage {
  if (content.length === message.message.content.length) return message;
  return {
    ...message,
    message: {
      ...message.message,
      content,
    },
  };
}
