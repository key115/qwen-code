/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Hook that evaluates contextual tips after each model response
 * and injects them as INFO messages into the conversation history.
 *
 * 日本語
 * モデルの応答が終わるたびに状況に応じたヒント（tips）を評価し、
 * INFO メッセージとして会話履歴に差し込むフック。
 */

// 【補足】このファイルの役割: 応答完了（ストリーミング状態が Idle に戻った時点）をトリガーに、
// services/tips/ のヒント登録簿（tipRegistry）から selectTip() で 1 件選び、"★ ..." 形式で履歴に追加する。
// ヒント選択にはトークン使用量・コンテキストウィンドウサイズ・自動圧縮しきい値などを渡すので、
// 「コンテキストが埋まってきたら /compress を勧める」といった状況依存のヒントが出せる。
// 主な呼び出し元: ui/AppContainer.tsx。

import { useEffect, useRef } from 'react';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { DEFAULT_TOKEN_LIMIT } from '@qwen-code/qwen-code-core/core/tokenLimits.js';
import { computeThresholds } from '@qwen-code/qwen-code-core/services/chatCompressionService.js';
import {
  StreamingState,
  MessageType,
  type HistoryItemWithoutId,
} from '../types.js';
import { t } from '../../i18n/index.js';
import {
  selectTip,
  tipRegistry,
  type TipContext,
  type TipHistory,
} from '../../services/tips/index.js';

interface UseContextualTipsOptions {
  streamingState: StreamingState;
  lastPromptTokenCount: number;
  sessionPromptCount: number;
  config: Config;
  tipHistory: TipHistory | null;
  addItem: (item: HistoryItemWithoutId, timestamp: number) => void;
  hideTips: boolean;
}

export function useContextualTips({
  streamingState,
  lastPromptTokenCount,
  sessionPromptCount,
  config,
  tipHistory,
  addItem,
  hideTips,
}: UseContextualTipsOptions): void {
  const prevStreamingState = useRef<StreamingState>(StreamingState.Idle);
  // Track whether the model was responding at any point before going idle,
  // so we catch Responding → WaitingForConfirmation → Idle transitions too.
  //
  // 日本語
  // Idle に戻る前のどこかでモデルが応答中だったかを記録する。
  // これにより Responding → WaitingForConfirmation（ツール実行の承認待ち）→ Idle という遷移も拾える。
  const hadResponsePhase = useRef(false);

  useEffect(() => {
    if (
      streamingState === StreamingState.Responding ||
      (prevStreamingState.current === StreamingState.Responding &&
        streamingState === StreamingState.WaitingForConfirmation)
    ) {
      hadResponsePhase.current = true;
    }

    const isNowIdle = streamingState === StreamingState.Idle;
    prevStreamingState.current = streamingState;

    // Only evaluate tips when transitioning to Idle after a response phase
    // 応答フェーズを経て Idle に遷移したときだけヒントを評価する。
    if (!hadResponsePhase.current || !isNowIdle) {
      return;
    }
    // Reset regardless of hideTips to prevent stale state accumulation
    // 古い状態が残り続けないよう、hideTips の値にかかわらずリセットする。
    hadResponsePhase.current = false;

    if (hideTips || !tipHistory) {
      return;
    }

    const contentGeneratorConfig = config.getContentGeneratorConfig();
    const contextWindowSize =
      contentGeneratorConfig?.contextWindowSize ?? DEFAULT_TOKEN_LIMIT;

    const tipContext: TipContext = {
      lastPromptTokenCount,
      contextWindowSize,
      sessionPromptCount,
      sessionCount: tipHistory.sessionCount,
      platform: process.platform,
      thresholds: computeThresholds(
        contextWindowSize,
        config.getAutoCompactThreshold(),
      ),
    };

    // 【補足】'post-response' は「応答後に表示するヒント」のトリガー種別。表示したヒントは
    // tipHistory.recordShown() で記録し、同じヒントが短期間に繰り返し出ないようにする（【推測】selectTip 側で参照）。
    const tip = selectTip('post-response', tipContext, tipRegistry, tipHistory);
    if (tip) {
      tipHistory.recordShown(tip.id, sessionPromptCount);
      addItem(
        {
          type: MessageType.INFO,
          text: `★ ${t(tip.content)}`,
        },
        Date.now(),
      );
    }
  }, [
    streamingState,
    lastPromptTokenCount,
    sessionPromptCount,
    config,
    tipHistory,
    addItem,
    hideTips,
  ]);
}
