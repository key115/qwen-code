/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 処理中表示の先頭に置くスピナーアイコンを、状態に応じて出し分ける部品。
// 判定は次の順:
// 1. モデル応答中（Responding）または forceSpinner、かつフック実行中でない → 虹色のアニメーション
//    スピナー（ModelSpinner）。スクリーンリーダー向けには代替テキストを渡す。
// 2. それ以外で nonRespondingDisplay（確認待ちの「⠏」やフックのアイコン等）が指定されている → その文字を表示。
//    スクリーンリーダー有効時は記号の代わりに読み上げ用の文言を出す（アクセシビリティ対応）。
// 3. どちらでもない → 何も描画しない。
// 主な呼び出し元は components/LoadingIndicator.tsx。
import type React from 'react';
import { Text, useIsScreenReaderEnabled } from 'ink';
import type { SpinnerName } from 'cli-spinners';
import { useStreamingContext } from '../contexts/StreamingContext.js';
import { StreamingState } from '../types.js';
import {
  SCREEN_READER_LOADING,
  SCREEN_READER_RESPONDING,
} from '../textConstants.js';
import { theme } from '../semantic-colors.js';
import { ModelSpinner } from './ModelSpinner.js';

interface ModelRespondingSpinnerProps {
  /**
   * Optional string to display when not in Responding state.
   * If not provided and not Responding, renders null.
   */
  // 応答中以外に表示する任意の文字列。
  // 指定がなく応答中でもない場合は、何も描画しない。
  nonRespondingDisplay?: string;
  spinnerType?: SpinnerName;
  /**
   * If true, we prioritize showing the nonRespondingDisplay (hook icon)
   * even if the state is Responding.
   */
  // 真の場合は、応答中であっても nonRespondingDisplay のフックアイコンを優先する。
  isHookActive?: boolean;
  forceSpinner?: boolean;
  color?: string;
}

export const ModelRespondingSpinner: React.FC<ModelRespondingSpinnerProps> = ({
  nonRespondingDisplay,
  spinnerType = 'dots',
  isHookActive = false,
  forceSpinner = false,
  color,
}) => {
  const streamingState = useStreamingContext();
  const isScreenReaderEnabled = useIsScreenReaderEnabled();

  // If a hook is active, we want to show the hook icon (nonRespondingDisplay)
  // to be consistent, instead of the rainbow spinner which means "the model is talking".
  // フックの動作中は一貫した表示にするため、nonRespondingDisplay のフックアイコンを使う。
  // 虹色のスピナーは「モデルが応答中」を意味するため、ここでは表示しない。
  if (
    (streamingState === StreamingState.Responding || forceSpinner) &&
    !isHookActive
  ) {
    return (
      <ModelSpinner
        spinnerType={spinnerType}
        altText={
          streamingState === StreamingState.Responding
            ? SCREEN_READER_RESPONDING
            : SCREEN_READER_LOADING
        }
      />
    );
  }

  if (nonRespondingDisplay) {
    return isScreenReaderEnabled ? (
      <Text>{SCREEN_READER_LOADING}</Text>
    ) : (
      <Text color={color ?? theme.text.primary}>{nonRespondingDisplay}</Text>
    );
  }

  return null;
};
