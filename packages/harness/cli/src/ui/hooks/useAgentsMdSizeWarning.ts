/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect } from 'react';
import {
  CoreEvent,
  coreEvents,
  formatAgentsMdSizeWarning,
  type Config,
  type AgentsMdSizeSnapshot,
} from '@qwen-code/core';
import { MessageType } from '../types.js';
import type { UseFeedbackEventsParams } from './useFeedbackEvents.js';

// 【補足】このファイルの役割: プロジェクトの AGENTS.md（モデルへの指示ファイル）チェーンの合計サイズが上限
// （size budget）に達したとき、履歴に警告メッセージを 1 件表示するフック。
// - 呼び出し元: packages/harness/cli/src/ui/AppContainer.tsx（historyManager.addItem を渡す）。
// - 警告文は core の utils/agentsMdSize.ts の formatAgentsMdSizeWarning() が作る（内容は切り詰めず、短くするよう促すだけ）。
// - 指示ファイルが大きすぎるとコンテキストウィンドウ（トークン）を圧迫し性能に影響するため、ユーザーに気付かせる目的。
export function useAgentsMdSizeWarning(
  config: Config,
  addItem: UseFeedbackEventsParams['addItem'],
): void {
  useEffect(() => {
    const show = (snapshot?: AgentsMdSizeSnapshot) => {
      if (snapshot?.thresholdReached) {
        const item = {
          type: MessageType.WARNING,
          text: formatAgentsMdSizeWarning(snapshot),
          omitFromTranscript: true,
        };
        addItem(item, Date.now());
      }
    };
    // 【補足】2 つの経路で警告する:
    // 1. core のイベントバス（coreEvents）の AgentsMdSizeEvaluated イベントを購読し、サイズ評価のたびに判定する
    //    （他のセッションのイベントや、notifyWarning: false のイベントは無視する）。
    // 2. マウント直後に、すでに評価済みのスナップショット（getAgentsMdSizeSnapshot）があれば即座に判定する。
    // omitFromTranscript: true なので、この警告は会話記録には保存されず画面表示だけになる。
    const handle = (event: {
      sessionId: string;
      snapshot: AgentsMdSizeSnapshot;
      notifyWarning?: boolean;
    }) => {
      if (
        event.sessionId === config.getSessionId() &&
        event.notifyWarning !== false
      )
        show(event.snapshot);
    };
    coreEvents.on(CoreEvent.AgentsMdSizeEvaluated, handle);
    show(config.getMemoryContextManager()?.getAgentsMdSizeSnapshot?.());
    return () => {
      coreEvents.off(CoreEvent.AgentsMdSizeEvaluated, handle);
    };
  }, [config, addItem]);
}
