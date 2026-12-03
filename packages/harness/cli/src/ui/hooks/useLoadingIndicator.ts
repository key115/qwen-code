/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデルが応答中であることを示すローディング表示（スピナー横の文言と経過時間）のデータを作るフック。
// - 経過時間: useTimer()（./useTimer.ts）で応答中だけカウントし、待機状態に戻ったらリセットする。
// - 文言: usePhraseCycler()（./usePhraseCycler.ts）が一定間隔で切り替える「Tips」や「気の利いた一言（witty phrase）」。
// - リトライ中: API 呼び出しの再試行（retryStatus）があれば、それを優先して「再試行中 (2/5)」のような文言を出す。
// 主な呼び出し元: packages/harness/cli/src/ui/AppContainer.tsx の useLoadingIndicator({...})。

import { StreamingState } from '../types.js';
import { useTimer } from './useTimer.js';
import { usePhraseCycler } from './usePhraseCycler.js';
import { useState, useEffect, useRef } from 'react';
import type { RetryAttemptPayload, UiLocale } from '@qwen-code/core';
import { useI18nService } from '../i18n/I18nServiceContext.js';

// 【補足】エラー表示を簡素にする設定（errorVerbosity = 'low'）のとき、何回目の再試行から「遅延しています」系の文言を出すかのしきい値。
const LOW_VERBOSITY_RETRY_HINT_ATTEMPT_THRESHOLD = 2;

export interface UseLoadingIndicatorProps {
  streamingState: StreamingState;
  retryStatus: RetryAttemptPayload | null;
  showTips?: boolean;
  showWit?: boolean;
  customWittyPhrases?: string[];
  errorVerbosity?: 'low' | 'full';
  maxLength?: number;
  additionalTips?: readonly string[];
  locale?: UiLocale;
}

export const useLoadingIndicator = ({
  streamingState,
  retryStatus,
  showTips = true,
  showWit = false,
  customWittyPhrases,
  errorVerbosity = 'full',
  maxLength,
  additionalTips,
  locale = 'en',
}: UseLoadingIndicatorProps) => {
  const i18n = useI18nService();
  // 【補足】timerResetKey を増やすと useTimer が経過時間を 0 に戻す（キーの値自体には意味がない）。
  const [timerResetKey, setTimerResetKey] = useState(0);
  const isTimerActive = streamingState === StreamingState.Responding;

  const elapsedTimeFromTimer = useTimer(isTimerActive, timerResetKey);

  const isPhraseCyclingActive = streamingState === StreamingState.Responding;
  const isWaiting = streamingState === StreamingState.WaitingForConfirmation;

  const { currentTip, currentWittyPhrase } = usePhraseCycler(
    isPhraseCyclingActive,
    isWaiting,
    showTips,
    showWit,
    customWittyPhrases,
    maxLength,
    additionalTips,
    locale,
  );

  // 【補足】直前の streamingState を覚えておき、「応答中などから Idle（待機）に戻った瞬間」だけタイマーをリセットする。
  // 初回描画（直前値が null）ではリセットしない。
  const prevStreamingStateRef = useRef<StreamingState | null>(null);

  useEffect(() => {
    if (
      streamingState === StreamingState.Idle &&
      prevStreamingStateRef.current !== null &&
      prevStreamingStateRef.current !== StreamingState.Idle
    ) {
      setTimerResetKey((prevKey) => prevKey + 1);
    }

    prevStreamingStateRef.current = streamingState;
  }, [streamingState]);

  // 【補足】リトライ文言の決定（三項演算子のネスト）:
  // - 応答中でない、または再試行情報が無い → null
  // - errorVerbosity が 'low' → 再試行回数がしきい値以上のときだけ簡潔な文言、未満なら null
  // - それ以外（'full'）→ モデル名と「何回目 / 最大回数」を含む詳細な文言（attempt は 0 始まりなので +1 して表示）
  // 戻り値の currentLoadingPhrase は「リトライ文言 → Tips → 一言」の順で最初に値があるものを使う。
  const retryPhrase =
    streamingState === StreamingState.Responding && retryStatus
      ? errorVerbosity === 'low'
        ? retryStatus.attempt >= LOW_VERBOSITY_RETRY_HINT_ATTEMPT_THRESHOLD
          ? i18n.get('status.retry.slow')
          : null
        : i18n.get('status.retry.attempt', {
            model: retryStatus.model,
            attempt: retryStatus.attempt + 1,
            maxAttempts: retryStatus.maxAttempts,
          })
      : null;

  return {
    elapsedTime: elapsedTimeFromTimer,
    currentLoadingPhrase: retryPhrase || currentTip || currentWittyPhrase,
    currentTip,
    currentWittyPhrase,
  };
};
