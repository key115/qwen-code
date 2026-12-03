/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useId, type FC } from 'react';
import { Box, Text } from 'ink';
import {
  AGENT_COLORS,
  parseTeammateMessage,
  type AgentColor,
} from '@qwen-code/core';
import type { HistoryItemCustomContent } from '../../types.js';
import { FEED_MARKER } from '../../constants/feedGrammar.js';
import { theme } from '../../semantic-colors.js';
import { resolveAgentColor } from '../../utils/agentColors.js';
import { useUIState } from '../../contexts/UIStateContext.js';
import { useOverflowActions } from '../../contexts/OverflowContext.js';
import { figures } from '../../utils/figures.js';

// 【補足】このファイルの役割: エージェントチーム機能で、同じプロセス内の「チームメイト」エージェントから
// メールボックス経由で届いたメッセージを会話履歴に表示する（別セッションからのメッセージは PeerMessage.tsx が担当）。
// 呼び出し元: hooks/useLocalTuiSessionOrchestrator.ts と AppContainer.tsx の buildTeammateMessageHistoryItem()。
// メッセージ本文が JSON のプロトコルメッセージの場合は特別扱いする:
// - idle_notification: チームメイトが作業を終えて待機状態になった通知 → 「Teammate @名前 finished/failed」の 1 行
// - shutdown_approved / teammate_terminated: 内部の制御用 → 表示しない

interface IdleNotification {
  type: 'idle_notification';
  idleReason?: 'available' | 'interrupted' | 'failed';
  failureReason?: string;
}

// 【補足】本文が JSON として解析でき、type が内部制御用のものなら true。JSON でなければ普通のメッセージとして false。
function isHiddenProtocolMessage(value: string): boolean {
  try {
    const parsed = JSON.parse(value) as { type?: unknown };
    return (
      parsed.type === 'shutdown_approved' ||
      parsed.type === 'teammate_terminated'
    );
  } catch {
    return false;
  }
}

// 【補足】本文を idle_notification として解析する。外部から来る値なので、`as` による型の主張（キャスト）だけに頼らず、
// 各フィールドが想定した値・型かを実行時にも検査し、合わなければ null にする（TypeScript の型は実行時には消えるため）。
function parseIdleNotification(value: string): IdleNotification | null {
  try {
    const parsed = JSON.parse(value) as Partial<IdleNotification>;
    if (parsed.type !== 'idle_notification') return null;
    if (
      parsed.idleReason !== undefined &&
      parsed.idleReason !== 'available' &&
      parsed.idleReason !== 'interrupted' &&
      parsed.idleReason !== 'failed'
    ) {
      return null;
    }
    if (
      parsed.failureReason !== undefined &&
      typeof parsed.failureReason !== 'string'
    ) {
      return null;
    }
    return parsed as IdleNotification;
  } catch {
    return null;
  }
}

// 【補足】文字列が定義済みのエージェント色のいずれかなら AgentColor 型として返し、そうでなければ undefined。
function toAgentColor(value: string | undefined): AgentColor | undefined {
  return AGENT_COLORS.find((color) => color === value);
}

export interface TeammateMessageProps {
  value: string;
  summary?: string;
  color?: string;
}

export const TeammateMessage: FC<TeammateMessageProps> = ({
  value,
  summary,
  color,
}) => {
  const message = parseTeammateMessage(value);
  const { constrainHeight } = useUIState();
  const overflowActions = useOverflowActions();
  const uniqueId = useId();
  const overflowId = `teammate-message-${uniqueId}`;
  const idle = message ? parseIdleNotification(message.text) : null;
  const hiddenProtocol = message
    ? isHiddenProtocolMessage(message.text)
    : false;

  // 【補足】通常メッセージは、高さ制限モード（constrainHeight）で本文を隠して要約だけ出すことがあるため、
  // 「この項目には省略された内容がある」とオーバーフロー管理（OverflowContext）に登録する。
  // これにより画面下部に「展開するには…」のようなヒントが出る【推測】。アンマウント時に登録を外す。
  // useId() はコンポーネントごとに一意な ID を生成する React のフック。
  useEffect(() => {
    if (!message || idle || hiddenProtocol || !overflowActions) return;
    overflowActions.addOverflowingId(overflowId);
    return () => overflowActions.removeOverflowingId(overflowId);
  }, [message, idle, hiddenProtocol, overflowActions, overflowId]);

  if (!message || hiddenProtocol) return null;

  const agentColor = resolveAgentColor(toAgentColor(color ?? message.color));
  if (idle) {
    const state =
      idle.idleReason === 'failed'
        ? 'failed'
        : idle.idleReason === 'interrupted'
          ? 'was interrupted'
          : 'finished';
    const markerColor =
      idle.idleReason === 'failed'
        ? theme.status.error
        : idle.idleReason === 'interrupted'
          ? theme.status.warning
          : theme.status.success;
    const failureReason =
      idle.idleReason === 'failed' && idle.failureReason
        ? idle.failureReason.replace(/\s+/g, ' ').trim().slice(0, 200)
        : '';
    return (
      <Box>
        <Text>
          <Text color={markerColor}>{FEED_MARKER.subagentCompleted}</Text>
          {' Teammate '}
          <Text bold color={agentColor ?? theme.ui.focus}>
            @{message.from}
          </Text>{' '}
          {state}
          {failureReason ? <Text dimColor>: {failureReason}</Text> : null}
        </Text>
      </Box>
    );
  }

  // 【補足】通常メッセージ: 見出し行に送信者を表示し、高さ制限中は要約だけ、そうでなければ本文全体を字下げして表示する。
  return (
    <Box flexDirection="column">
      <Text>
        <Text color={theme.ui.comment}>{FEED_MARKER.info}</Text>
        <Text color={agentColor ?? theme.ui.focus}>
          @{message.from} {figures.pointer}
        </Text>
        {constrainHeight && (summary ?? message.summary)
          ? ` ${summary ?? message.summary}`
          : ''}
      </Text>
      {!constrainHeight && message.text ? (
        <Box paddingLeft={2}>
          <Text>{message.text}</Text>
        </Box>
      ) : null}
    </Box>
  );
};

// 【補足】チームメイトのメッセージを custom_content の履歴項目にする。解析できない、または内部制御用なら null（履歴に追加しない）。
export function buildTeammateMessageHistoryItem(
  value: string,
  summary?: string,
  color?: string,
): HistoryItemCustomContent | null {
  const message = parseTeammateMessage(value);
  if (!message || isHiddenProtocolMessage(message.text)) return null;
  return {
    type: 'custom_content',
    content: <TeammateMessage value={value} summary={summary} color={color} />,
  };
}
