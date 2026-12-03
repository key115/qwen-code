/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `session/load` 的历史回放：把已落盘 transcript 的消息投影成 ACP session updates。
 *
 * ThreadManager 负责把历史灌回执行内核；protocol 要求的历史回显是 ACP 专属，留在
 * 这里。回放必须在 `session/load` 的 JSON-RPC 响应之前完成。
 *
 * 日本語
 * `session/load` 時の履歴の再生（リプレイ）: ディスクに保存済みの会話記録（transcript）のメッセージを、
 * ACP の session update 通知に投影（変換）して送る。
 *
 * 実行カーネルへ履歴を戻す（モデルに過去の文脈を与える）のは ThreadManager の役目。
 * プロトコルが要求する「履歴のクライアントへの再表示」は ACP 固有なので、ここに置く。
 * 再生は `session/load` の JSON-RPC 応答を返す前に完了していなければならない。
 * 【補足】このファイルの役割: acpSessionHost.ts の履歴再生処理（replayAcpHistory 呼び出し）からのみ使われる。
 * IDE が過去のセッションを開いたとき、チャット画面にユーザー発言・思考・回答・ツール呼び出しを再描画するために使う。
 * 応答前に完了が必要なのは、ACP 仕様上クライアントが「load の応答＝履歴の送信完了」とみなすため【推測】。
 */

import type * as acp from '@agentclientprotocol/sdk';
import {
  getAssistantTextBlocks,
  getUserTextBlocks,
  isMeaningfulUserPromptMessage,
  isToolResultUserMessage,
  type Config,
  type Message,
} from '@qwen-code/core';
import { projectToolCall, type RuntimeToolResult } from './toolProjection.js';

// 【補足】replayAcpHistory の引数。
//   messages: transcript から読み込んだ会話メッセージ（時系列順）
//   config: ツールレジストリ参照用（ツールの種類 kind を求めるため）
//   supportsTerminalOutput: クライアントが端末出力の埋め込みに対応しているか
//   sendUpdate: session/update 通知を送る関数
//   rememberToolName: toolCallId → ツール名 の対応を呼び出し側（acpSessionHost の state.toolCallNames）に記録させるコールバック
// `readonly` はプロパティへの再代入を禁止する（Java の final フィールドに近い。ただしコンパイル時のみのチェック）。
export interface AcpHistoryReplayParams {
  readonly messages: readonly Message[];
  readonly config: Config;
  readonly supportsTerminalOutput: boolean;
  readonly sendUpdate: (update: acp.SessionUpdate) => Promise<void>;
  readonly rememberToolName: (toolCallId: string, name: string) => void;
}

export async function replayAcpHistory(
  params: AcpHistoryReplayParams,
): Promise<void> {
  // 【補足】処理の流れ:
  //   1. 先に全メッセージを走査し、tool_use_id → ツール結果 の対応表を作る（結果はツール呼び出しより後のメッセージにあるため）
  //   2. メッセージを順に処理:
  //      - 意味のあるユーザー発言 → user_message_chunk
  //      - アシスタント → thinking ブロック（agent_thought_chunk）、本文テキスト（agent_message_chunk）、
  //        tool_use ブロック（結果を合成した tool_call）の順に送る
  //      - ツール結果だけのユーザーメッセージ → 既に tool_call に合成済みなので送らない
  // await しながら 1 件ずつ送るため、クライアントへの到着順は元の会話順と一致する。
  const { messages, config } = params;
  const toolResultMap = buildToolResultMap(messages);
  const toolRegistry = config.getToolRegistry();

  for (const message of messages) {
    if (isMeaningfulUserPromptMessage(message)) {
      const text = getUserTextBlocks(message).join('\n').trim();
      if (!text) {
        continue;
      }
      await params.sendUpdate({
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text },
        messageId: message.uuid,
      });
      continue;
    }

    if (message.type === 'assistant') {
      for (const block of message.message.content) {
        if (block.type === 'thinking' && block.thinking.trim()) {
          await params.sendUpdate({
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: block.thinking },
            messageId: message.uuid,
          });
        }
      }

      const text = getAssistantTextBlocks(message).join('').trim();
      if (text) {
        await params.sendUpdate({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text },
          messageId: message.uuid,
        });
      }

      for (const block of message.message.content) {
        if (block.type !== 'tool_use') {
          continue;
        }
        const result = toolResultMap.get(block.id);
        const tool = toolRegistry.getTool(block.name);
        params.rememberToolName(block.id, block.name);
        await params.sendUpdate({
          sessionUpdate: 'tool_call',
          ...projectToolCall({
            toolCallId: block.id,
            name: block.name,
            input: block.input,
            kind: tool?.kind,
            result,
            supportsTerminalOutput: params.supportsTerminalOutput,
          }),
        });
      }
      continue;
    }

    if (isToolResultUserMessage(message)) {
      continue;
    }
  }
}

// 【補足】ユーザーメッセージ内の tool_result ブロックを集め、tool_use_id（ツール呼び出し ID）をキーにしたマップを作る。
// toolUseResult は UI 表示用の付随データ（差分やファイルパスなど）。結果ブロックが 1 個なら単体、
// 複数なら同じ順序の配列として保存されている前提で、インデックスで対応付ける。
// filePath / file_path の両方の表記を受け付けるのは、ツールによってキー名の流儀が異なるため【推測】。
// `typeof block & { type: 'tool_result' }` は交差型（intersection type）で、型ガードにより要素型を tool_result に絞り込む。
function buildToolResultMap(
  messages: readonly Message[],
): Map<string, RuntimeToolResult> {
  const toolResultMap = new Map<string, RuntimeToolResult>();

  for (const message of messages) {
    if (
      message.type !== 'user' ||
      typeof message.message.content === 'string'
    ) {
      continue;
    }

    const toolResultBlocks = message.message.content.filter(
      (block): block is typeof block & { type: 'tool_result' } =>
        block.type === 'tool_result',
    );
    if (toolResultBlocks.length === 0) {
      continue;
    }

    const displays =
      toolResultBlocks.length === 1
        ? [message.toolUseResult]
        : Array.isArray(message.toolUseResult)
          ? message.toolUseResult
          : [];

    for (let index = 0; index < toolResultBlocks.length; index++) {
      const block = toolResultBlocks[index];
      const display = displays[index];
      let filePath: string | undefined;
      if (display && typeof display === 'object') {
        if ('filePath' in display && typeof display.filePath === 'string') {
          filePath = display.filePath;
        } else if (
          'file_path' in display &&
          typeof display.file_path === 'string'
        ) {
          filePath = display.file_path;
        }
      }

      toolResultMap.set(block.tool_use_id, {
        display,
        isError: block.is_error === true,
        filePath,
      });
    }
  }

  return toolResultMap;
}
