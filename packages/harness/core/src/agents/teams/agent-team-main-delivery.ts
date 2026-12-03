/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: チームメイトからメインエージェント（チームリーダー = ユーザーと
// 対話しているセッション本体）へメッセージを届ける処理と、チームメイトの「アイドル通知」の生成・送信。
// メインエージェントは受信箱をポーリングしないため、メッセージはグローバルなコマンドキュー
// （services/messageQueueManager.ts）に直接積まれ、メインの次のターンで会話に挿入される。
// 主な呼び出し元:
//   - agents/teams/agent-team-tools.ts（SendMessage の宛先がリーダーの場合）
//   - agents/subagent-tool.ts / agent-team-wakeup.ts（ターン完了後のアイドル通知）
//   - agents/run-agent.ts（アイドル時の要約 deriveTeammateIdleSummary）

import type { Config } from '../../config/config.js';
import {
  getCustomContextFromContext,
  snapshotCustomContext,
} from '../../utils/sessionIdContext.js';
import type { AgentColor } from '../types.js';
import type { Message } from '../../protocol/transcript/message.js';
import { enqueue } from '../../services/messageQueueManager.js';
import { SEND_MESSAGE_TOOL_NAME } from '../../tools/tool-names.js';
import {
  formatAgentMessage,
  formatTeammateMessage,
} from './agent-team-peer-message.js';
import {
  markTeamMessageRead,
  readAgentTeamConfig,
  sendTeamMessage,
  TEAM_LEAD_MEMBER_NAME,
} from './agent-team-runtime.js';

// 【補足】アイドル通知に含める要約・失敗理由の最大文字数。通知がコンテキストを圧迫しないための上限。
const TEAMMATE_IDLE_DETAIL_LIMIT = 200;

// 【補足】SendMessage ツールの入力のうち、プレーンテキストのメッセージ（構造化プロトコルではないもの）の形。
interface PlainSendMessageInput {
  to: string;
  message: string;
  summary?: string;
}

// 【補足】unknown な値が PlainSendMessageInput の形をしているか実行時に検査する型ガード。
// ツール呼び出しの input はモデルが生成した任意の JSON なので、プロパティの型を 1 つずつ確認する。
function isPlainSendMessageInput(
  value: unknown,
): value is PlainSendMessageInput {
  if (typeof value !== 'object' || value === null) return false;
  const { to, message, summary } = value as Partial<PlainSendMessageInput>;
  return (
    typeof to === 'string' &&
    typeof message === 'string' &&
    (summary === undefined || typeof summary === 'string')
  );
}

// 【補足】チームメイトのトランスクリプトから、アイドル通知に添える要約を作る。
// 末尾から遡り、直近の「文字列の user メッセージ」（＝今回のターンの入力）に当たったら打ち切る。
// その間の assistant メッセージに含まれる SendMessage ツール呼び出しのうち、
// 全員宛て（'*'）とリーダー宛てを除いた最後のもの（＝他のチームメイト宛て）を
// `[to <宛先>] <要約 or 本文先頭 80 文字>` として返す。
// 目的: リーダーが「このチームメイトは誰に何を伝えてアイドルになったか」を把握できるようにする。
export function deriveTeammateIdleSummary(
  messages: readonly Message[],
): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message) continue;
    if (
      message.type === 'user' &&
      typeof message.message?.content === 'string'
    ) {
      break;
    }
    if (message.type !== 'assistant') continue;

    const content = message.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (
        block.type !== 'tool_use' ||
        block.name !== SEND_MESSAGE_TOOL_NAME ||
        !isPlainSendMessageInput(block.input)
      ) {
        continue;
      }
      const input = block.input;
      if (
        input.to === '*' ||
        input.to.toLowerCase() === TEAM_LEAD_MEMBER_NAME.toLowerCase()
      ) {
        continue;
      }
      const detail = (input.summary ?? input.message.slice(0, 80)).slice(
        0,
        TEAMMATE_IDLE_DETAIL_LIMIT,
      );
      return `[to ${input.to}] ${detail}`;
    }
  }
  return undefined;
}

// 【補足】失敗理由は 1 行目だけを取り、最大文字数で切り詰める（スタックトレース等の長文を避ける）。
function normalizeTeammateFailureReason(
  failureReason: string | undefined,
): string | undefined {
  return failureReason?.split('\n', 1)[0]?.slice(0, TEAMMATE_IDLE_DETAIL_LIMIT);
}

// 【補足】チームメイト（またはエージェント）からのメッセージをメインエージェント宛てにキューへ積む。
// frame === 'agent' なら <agent-message>、それ以外は <teammate-message> タグで包む。
// targetAgentId を指定しないので、メインエージェントのループが受け取る。
// displaySummary / displayColor は UI 表示用、origin は送り手（peer）の情報で、
// 受信側の表示やルーティングに使われる。
export function enqueueTeammateMessageForMain(params: {
  config: Config;
  from: string;
  senderTaskId?: string;
  text: string;
  summary?: string;
  color?: AgentColor;
  frame?: 'agent' | 'teammate';
  customContext?: Readonly<Record<string, string>>;
}): void {
  const prompt =
    params.frame === 'agent'
      ? formatAgentMessage({ from: params.from, text: params.text })
      : formatTeammateMessage({
          from: params.from,
          text: params.text,
          summary: params.summary,
          color: params.color,
        });
  enqueue({
    prompt,
    commandMode: 'prompt',
    priority: 'next',
    isMeta: true,
    displaySummary: params.summary,
    displayColor: params.color,
    sessionId: params.config.getSessionId(),
    ...(params.customContext !== undefined
      ? { customContext: snapshotCustomContext(params.customContext) }
      : {}),
    origin: {
      kind: 'peer',
      from: params.from,
      name: params.from,
      body: params.text,
      ...(params.senderTaskId ? { senderTaskId: params.senderTaskId } : {}),
    },
  });
}

// 【補足】チームメイトがアイドルになった（作業完了 'available' / 中断 'interrupted' / 失敗 'failed'）ことを
// リーダーへ通知する。手順:
//   1. チーム設定から自分のメンバー情報（表示色）を取得
//   2. 通知本文を JSON（type: 'idle_notification'）で作成
//   3. リーダーの受信箱にファイルとして保存（記録・永続化のため）
//   4. 同じ内容をメインエージェントのキューにも積む（即時に会話へ届けるため）
//   5. 二重配信を避けるため、受信箱側のメッセージはすぐ既読にする
export async function publishTeammateIdleNotification(params: {
  config: Config;
  teamName: string;
  memberName: string;
  agentId: string;
  taskId: string;
  idleReason: 'available' | 'interrupted' | 'failed';
  summary?: string;
  failureReason?: string;
}): Promise<void> {
  const member = (await readAgentTeamConfig(params.teamName))?.members.find(
    (candidate) => candidate.agentId === params.agentId,
  );
  const text = JSON.stringify({
    type: 'idle_notification',
    from: params.memberName,
    timestamp: new Date().toISOString(),
    idleReason: params.idleReason,
    summary: params.summary,
    failureReason: normalizeTeammateFailureReason(params.failureReason),
  });
  const customContext = snapshotCustomContext(getCustomContextFromContext());
  const mailboxMessage = await sendTeamMessage({
    customContext,
    teamName: params.teamName,
    from: params.memberName,
    to: TEAM_LEAD_MEMBER_NAME,
    text,
    color: member?.color,
  });
  enqueueTeammateMessageForMain({
    config: params.config,
    from: params.memberName,
    senderTaskId: params.taskId,
    text,
    color: member?.color,
    customContext,
  });
  await markTeamMessageRead({
    teamName: params.teamName,
    memberName: TEAM_LEAD_MEMBER_NAME,
    messageId: mailboxMessage.id,
  });
}
