/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type ConfirmationRequest,
  type HistoryItemWithoutId,
} from '../types.js';
import {
  ASK_USER_TOOL_NAME,
  CoreToolCallStatus,
} from '@qwen-code/core';
import { type ReactNode } from 'react';
import { type RunEventNotificationEvent } from '../../utils/terminalNotifications.js';

// 【補足】このファイルの役割: 「ユーザーの操作待ち」状態を検出して、端末通知（デスクトップ通知や
// ベル）として送るイベントを組み立てる。hooks/useRunEventNotifications.ts から呼ばれる。
// ユーザーが別ウィンドウで作業していても、エージェントが承認や回答を待っていることに気づけるようにする。

// 【補足】key は同じ待ち状態に対して通知を重複送信しないための識別子（呼び出し側で前回値と比較）。
export interface PendingAttentionNotification {
  key: string;
  event: RunEventNotificationEvent;
}

// 【補足】確認プロンプトは ReactNode（文字列・数値・配列・JSX 要素など）なので、そこから
// 重複判定用の文字列キーを作る。JSX 要素は中身を文字列化できないので固定の 'react-node' にする。
function keyFromReactNode(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map((item) => keyFromReactNode(item)).join('|');
  }
  return 'react-node';
}

export function getPendingAttentionNotification(
  pendingHistoryItems: HistoryItemWithoutId[],
  commandConfirmationRequest: ConfirmationRequest | null,
  authConsentRequest: ConfirmationRequest | null,
  hasConfirmUpdateExtensionRequests: boolean,
): PendingAttentionNotification | null {
  // 【補足】優先順位: (1) ツールの承認待ち（ask_user ツールなら「質問への回答待ち」として区別）、
  // (2) スラッシュコマンドの確認、(3) 認証の同意、(4) 拡張機能アップデートの確認。最初に該当したものだけを返す。
  for (const item of pendingHistoryItems) {
    if (item.type !== 'tool_group') continue;
    const awaitingTool = item.tools.find(
      (tool) => tool.status === CoreToolCallStatus.AwaitingApproval,
    );
    if (!awaitingTool) continue;

    if (awaitingTool.confirmationDetails?.type === ASK_USER_TOOL_NAME) {
      const firstQuestion =
        awaitingTool.confirmationDetails.questions[0]?.header ??
        awaitingTool.confirmationDetails.title;
      return {
        key: `ask_user:${awaitingTool.callId}`,
        event: {
          type: 'attention',
          heading: 'Answer requested by agent',
          detail: firstQuestion,
        },
      };
    }

    return {
      key: `tool_confirmation:${awaitingTool.callId}`,
      event: {
        type: 'attention',
        heading: 'Tool confirmation required',
        detail: 'A tool is waiting for your confirmation.',
      },
    };
  }

  if (commandConfirmationRequest) {
    const promptKey = keyFromReactNode(commandConfirmationRequest.prompt);
    return {
      key: `command_confirmation:${promptKey}`,
      event: {
        type: 'attention',
        heading: 'Confirmation required',
        detail: 'A command is waiting for your confirmation.',
      },
    };
  }

  if (authConsentRequest) {
    const promptKey = keyFromReactNode(authConsentRequest.prompt);
    return {
      key: `auth_consent:${promptKey}`,
      event: {
        type: 'attention',
        heading: 'Authentication confirmation required',
        detail: 'Authentication is waiting for your confirmation.',
      },
    };
  }

  if (hasConfirmUpdateExtensionRequests) {
    return {
      key: 'extension_update_confirmation',
      event: {
        type: 'attention',
        heading: 'Extension update confirmation required',
        detail: 'An extension update is waiting for your confirmation.',
      },
    };
  }

  return null;
}
