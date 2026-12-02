/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { RGBA, TextAttributes } from '@opentui/core';
import { useTerminalDimensions } from '@opentui/react';
import wrapAnsi from 'wrap-ansi';
import type { VoiceInputStatus } from '../hooks/use-voice-input.js';
import { escapeAnsiCtrlCodes, truncateToWidth } from '../utils/textUtils.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: OpenTUI 版の入力欄に表示する音声入力インジケーター。
// 録音中は音量メーター（█/░ の 16 マス）と「listening…」、録音後は「transcribing…」/「refining…」、
// 認識途中のテキスト（interimText）があれば薄い色で 1 行表示する。
// 呼び出し元: packages/cli/src/ui/opentui/input-prompt.tsx。状態は ../hooks/use-voice-input.ts の VoiceInputStatus。

// Preserve Ink's ANSI slots, including customized terminal palettes.
// Ink 版と同じ ANSI カラー番号（パレットのスロット）を使い、ユーザーが端末側でカスタマイズした配色も尊重する。
// 【補足】RGBA.fromIndex(n) は固定 RGB ではなく端末パレットの n 番を指す色指定。
const colors = {
  recording: RGBA.fromIndex(9),
  meter: RGBA.fromIndex(6),
  muted: RGBA.fromIndex(8),
  pending: RGBA.fromIndex(3),
};

export function OpenTuiVoiceIndicator({
  status,
  interimText,
  audioLevel = 0,
  screenReader = false,
}: {
  status: VoiceInputStatus;
  interimText?: string;
  audioLevel?: number;
  screenReader?: boolean;
}) {
  const { width } = useTerminalDimensions();
  if (status === 'idle') return null;
  // The meter is a 100 ms animation and the interim transcript grows per
  // recognised word, so speech takes a stable label plus the live value on
  // the replacing lane instead of a scrollback line per audio frame.
  // メーターは 100ms 周期のアニメーションで、途中経過の文字起こしは認識した単語ごとに伸びていく。
  // そのため読み上げ用には、音声フレームごとにスクロールバックへ 1 行ずつ出すのではなく、
  // 固定のラベルと最新の値を「置き換え型」の領域（screen-reader-live-voice）に出す。
  if (screenReader)
    return (
      <text id="screen-reader-live-voice">
        {status === 'recording'
          ? t('listening…')
          : status === 'refining'
            ? t('refining…')
            : t('transcribing…')}
        {interimText ? `\n${interimText}` : ''}
      </text>
    );
  // 【補足】音量レベルを 12 倍して 0〜1 の範囲に収め（増幅は小さな声でもメーターが振れるように、と【推測】）、
  // 16 マス中の塗りつぶし数にする。
  const level = Number.isFinite(audioLevel) ? audioLevel : 0;
  const filled = Math.round(Math.max(0, Math.min(1, level * 12)) * 16);
  return (
    <box flexDirection="column" paddingLeft={1}>
      <text wrapMode={status === 'recording' ? 'word' : 'none'}>
        {status === 'recording' ? (
          <>
            <span fg={colors.recording}>● </span>
            <span fg={colors.meter}>
              {'█'.repeat(filled) + '░'.repeat(16 - filled)}
            </span>
            <span fg={colors.muted}>{'  ' + t('listening…')}</span>
          </>
        ) : (
          <span fg={colors.pending}>
            {wrapAnsi(
              '◆ ' +
                (status === 'refining' ? t('refining…') : t('transcribing…')),
              Math.max(1, width - 1),
              { trim: false, hard: true },
            )}
          </span>
        )}
      </text>
      {interimText ? (
        <text attributes={TextAttributes.DIM} wrapMode="none">
          {truncateToWidth(
            escapeAnsiCtrlCodes(interimText),
            Math.max(0, width - 1),
          )}
        </text>
      ) : null}
    </box>
  );
}
