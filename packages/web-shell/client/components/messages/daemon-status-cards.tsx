/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { McpStatusMessage, parseMcpStatusMessage } from './McpStatusMessage.js';
import {
  TasksStatusMessage,
  parseTasksStatusMessage,
} from './TasksStatusMessage.js';
import type { DaemonStatusCardRenderers } from './daemon-status-cards-context.js';

// 【補足】このファイルの役割: daemon-status-cards-context.ts で宣言した描画関数の「本物の実装」。
// ../ChatPane.tsx と ../WebShellTranscript.tsx が DaemonStatusCardsContext.Provider の value として渡し、
// ./SystemMessage.tsx が MCP 状況・タスク状況のシステムメッセージをカード表示するときに呼ぶ。
// 処理: 本文を各 parse 関数で構造化データに変換し、成功すればカードコンポーネントを、
// 失敗（null）なら null を返す（呼び出し側は通常テキスト表示に戻る）。
// `Required<...>` は TypeScript のユーティリティ型で、元インターフェースの省略可能（?）プロパティを
// すべて必須にする。ここでは両方の関数を必ず実装していることを型で保証している。
export const DAEMON_STATUS_CARD_RENDERERS: Required<DaemonStatusCardRenderers> =
  {
    renderMcpStatus(content) {
      const parsed = parseMcpStatusMessage(content);
      return parsed ? <McpStatusMessage message={parsed} /> : null;
    },
    renderTasksStatus(content) {
      const parsed = parseTasksStatusMessage(content);
      return parsed ? <TasksStatusMessage message={parsed} /> : null;
    },
  };
