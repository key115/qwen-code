/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { Box, Text } from 'ink';
import type { VoiceInputStatus } from '../hooks/use-voice-input.js';
import { t } from '../../i18n/index.js';
import { escapeAnsiCtrlCodes } from '../utils/textUtils.js';

// 【補足】このファイルの役割: 音声入力（音声ディクテーション）中に入力欄付近へ表示するインジケーター。
// 録音中は「● 音量メーター listening…」、文字起こし中・整形中は「◆ transcribing… / refining…」を表示し、
// ストリーミング文字起こしの途中結果（interimText）があれば薄い色で併記する。
// - 呼び出し元: packages/cli/src/ui/components/InputPrompt.tsx（voiceInput フックの状態を渡す）。
// - 状態管理と録音・文字起こし処理: packages/cli/src/ui/hooks/use-voice-input.ts
//   （VoiceInputStatus = 'idle' | 'recording' | 'transcribing' | 'refining'）。

// 【補足】props: status = 音声入力の状態、interimText = 途中の文字起こし結果、audioLevel = 直近の入力音量。
interface VoiceIndicatorProps {
  status: VoiceInputStatus;
  /** Live partial transcript (streaming only). （リアルタイムの途中文字起こし結果。ストリーミング時のみ。） */
  interimText?: string;
  /** Recent input level 0..1. （直近の入力レベル。0〜1 の値。） */
  audioLevel?: number;
}

// 【補足】音量メーターの文字数。
const METER_WIDTH = 16;
// Speech mean-abs level is small (~0.03–0.1 of full scale); amplify for display.
// 音声の平均絶対値レベルは小さい（フルスケールの約 0.03〜0.1）ので、表示用に増幅する。
const LEVEL_GAIN = 12;

// 【補足】入力レベルを █（塗り）と ░（空き）の 16 文字のバーに変換する。
// NaN・Infinity は 0 とみなし、増幅後の値を 0〜1 に丸めて（clamp）から塗り数を決める。
function meter(level: number): string {
  if (!Number.isFinite(level)) level = 0;
  const norm = Math.max(0, Math.min(1, level * LEVEL_GAIN));
  const filled = Math.round(norm * METER_WIDTH);
  return '█'.repeat(filled) + '░'.repeat(METER_WIDTH - filled);
}

/** Live voice dictation indicator: state, input-level meter, and partial text. （音声ディクテーションのライブ表示: 状態、入力レベルメーター、途中のテキスト。） */
export function VoiceIndicator({
  status,
  interimText,
  audioLevel = 0,
}: VoiceIndicatorProps): React.JSX.Element | null {
  // 【補足】待機中（idle）は何も表示しない。
  if (status === 'idle') {
    return null;
  }

  // 【補足】途中の文字起こし結果は外部（音声認識サービス）から来る文字列なので、
  // escapeAnsiCtrlCodes() で ANSI 制御コードを無害化してから表示する（端末エスケープの注入対策）。

  return (
    <Box flexDirection="column" paddingLeft={1}>
      <Box>
        {status === 'recording' ? (
          <>
            <Text color="redBright">{'● '}</Text>
            <Text color="cyan">{meter(audioLevel)}</Text>
            <Text color="gray">{'  ' + t('listening…')}</Text>
          </>
        ) : status === 'refining' ? (
          <Text color="yellow">{'◆ ' + t('refining…')}</Text>
        ) : (
          <Text color="yellow">{'◆ ' + t('transcribing…')}</Text>
        )}
      </Box>
      {interimText ? (
        <Text dimColor wrap="truncate-end">
          {escapeAnsiCtrlCodes(interimText)}
        </Text>
      ) : null}
    </Box>
  );
}
