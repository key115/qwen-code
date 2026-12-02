/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useEffect, useState } from 'react';
import { Text, useIsScreenReaderEnabled } from 'ink';
import InkSpinner from 'ink-spinner';
import type { SpinnerName } from 'cli-spinners';
import { useStreamingContext } from '../contexts/StreamingContext.js';
import { StreamingState } from '../types.js';
import {
  SCREEN_READER_LOADING,
  SCREEN_READER_RESPONDING,
} from '../textConstants.js';
import { theme } from '../semantic-colors.js';

// 【補足】このファイルの役割: モデル応答中（StreamingState.Responding）に回転するスピナーを表示する
// RespondingSpinner と、その下位の汎用 Spinner を提供する。
// 主な呼び出し元: packages/cli/src/ui/components/LoadingIndicator.tsx、
// packages/cli/src/ui/components/shared/ToolStatusIndicator.tsx、
// packages/cli/src/ui/components/agent-view/AgentChatContent.tsx。
// スクリーンリーダー有効時はアニメーションの代わりに読み上げ用テキストを出し、
// tmux 内では低頻度の 2 フレームアニメーションに切り替える。

// 【補足】tmux 内用のスピナー設定。通常の ink-spinner は高頻度で再描画するため、
// tmux ではちらつきや負荷の原因になる【推測】。そこで 750ms 間隔・固定 2 文字幅のフレームにしている。
const TMUX_SPINNER_INTERVAL_MS = 750;
const TMUX_SPINNER_FRAMES = ['. ', '..'];

interface RespondingSpinnerProps {
  /**
   * Optional string to display when not in Responding state.
   * If not provided and not Responding, renders null.
   *
   * 日本語
   * 応答中以外に表示する任意の文字列。指定がなく応答中でもない場合は、何も描画しない。
   */
  nonRespondingDisplay?: string;
  spinnerType?: SpinnerName;
}

export const RespondingSpinner: React.FC<RespondingSpinnerProps> = ({
  nonRespondingDisplay,
  spinnerType = 'dots',
}) => {
  const streamingState = useStreamingContext();
  const isScreenReaderEnabled = useIsScreenReaderEnabled();
  // 【補足】分岐: 応答中ならスピナー、応答中でなく代替文字列があればそれ（スクリーンリーダー時は
  // 読み上げ用の固定文言）、どちらでもなければ何も描画しない。
  if (streamingState === StreamingState.Responding) {
    return (
      <Spinner spinnerType={spinnerType} altText={SCREEN_READER_RESPONDING} />
    );
  } else if (nonRespondingDisplay) {
    return isScreenReaderEnabled ? (
      <Text>{SCREEN_READER_LOADING}</Text>
    ) : (
      <Text color={theme.text.primary}>{nonRespondingDisplay}</Text>
    );
  }
  return null;
};

interface SpinnerProps {
  spinnerType?: SpinnerName;
  altText?: string;
}

export const Spinner: React.FC<SpinnerProps> = ({
  spinnerType = 'dots',
  altText,
}) => {
  const isScreenReaderEnabled = useIsScreenReaderEnabled();
  const isTmux = Boolean(process.env['TMUX']);
  const [tmuxFrameIndex, setTmuxFrameIndex] = useState(0);

  // 【補足】tmux 内かつスクリーンリーダー無効のときだけタイマーでフレームを進める。
  // useEffect の戻り値はクリーンアップ関数で、アンマウント時や依存値変化時に clearInterval して
  // タイマーのリーク（unmount 後の setState）を防ぐ。
  useEffect(() => {
    if (isScreenReaderEnabled || !isTmux) {
      return;
    }

    const interval = setInterval(() => {
      setTmuxFrameIndex((index) => (index + 1) % TMUX_SPINNER_FRAMES.length);
    }, TMUX_SPINNER_INTERVAL_MS);

    return () => clearInterval(interval);
  }, [isScreenReaderEnabled, isTmux]);

  if (isScreenReaderEnabled) {
    return <Text>{altText}</Text>;
  }

  if (isTmux) {
    // Note: must NOT wrap in <Box> here — Spinner is rendered inside a
    // <Text> in Footer.tsx (`<Text>...<Spinner /> {msg}</Text>`), and
    // Ink forbids <Box> nested inside <Text>. The 2-char fixed-width frames
    // already give us stable layout without an explicit width container.
    //
    // 日本語
    // 注意: ここでは <Box> で包んではならない。Spinner は Footer.tsx で <Text> の中に描画される
    // （`<Text>...<Spinner /> {msg}</Text>`）が、Ink は <Text> の中に <Box> を入れることを禁止している。
    // 2 文字の固定幅フレームなので、明示的な幅指定コンテナがなくてもレイアウトは安定する。
    return (
      <Text color={theme.text.primary}>
        {TMUX_SPINNER_FRAMES[tmuxFrameIndex]}
      </Text>
    );
  }

  return (
    <Text color={theme.text.primary}>
      <InkSpinner type={spinnerType} />
    </Text>
  );
};
