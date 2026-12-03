/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデル API が混雑していてリクエストが「順番待ち（queue）」になったときに、
// 通常のスピナーの代わりに出す 3 行の進捗表示。
//   ⠋ Model request queued (esc to cancel, 15s)
//     ███████░░░░░░░ moving
//     Estimated wait: ~30s
// 待ち行列の情報（status / progress / waitTimeMs など。型は ui/types.ts の ModelQueueProps）は
// プロバイダーから届くキュー状態イベントを元に作られる【推測】。呼び出し元は components/StatusRow.tsx。
// status が 'ready' になると ✓ と「Model is available / Continuing request...」に切り替わる。
import type React from 'react';
import { useCallback, useEffect, useRef } from 'react';
import { Box, ResizeObserver, Text, type DOMElement } from 'ink';
import type { ModelQueueProps } from '../types.js';
import { theme } from '../semantic-colors.js';
import { formatDuration } from '../utils/formatters.js';
import {
  formatEstimatedQueueWait,
  getModelQueueBarWidth,
} from '../utils/modelQueueDisplay.js';
import { CliSpinner } from './CliSpinner.js';
import { ProgressBar } from './ProgressBar.js';

interface ModelQueueProgressIndicatorProps {
  modelQueue: ModelQueueProps;
  terminalWidth: number;
  isNarrow: boolean;
  elapsedTime: number;
  onResize?: (width: number) => void;
}

// 【補足】PREFIX_WIDTH はスピナー/✓ を置く左端の幅。PROGRESS_RESERVED_WIDTH は進捗バーの横に
// ラベル等を置くために確保する幅で、getModelQueueBarWidth() でバーの長さを決めるときに差し引く。
const PREFIX_WIDTH = 2;
const PROGRESS_RESERVED_WIDTH = 10;

function formatElapsedTime(elapsedTime: number): string {
  return elapsedTime < 60
    ? `${elapsedTime}s`
    : formatDuration(elapsedTime * 1000);
}

export function ModelQueueProgressIndicator({
  modelQueue,
  terminalWidth,
  isNarrow,
  elapsedTime,
  onResize,
}: ModelQueueProgressIndicatorProps): React.JSX.Element {
  // 【補足】この表示の実際の幅を ResizeObserver（Ink 版。ブラウザの同名 API と同様に要素サイズの変化を通知）で
  // 監視し、onResize で親に知らせる。親（StatusRow）は残り幅のレイアウト計算に使う【推測】。
  // ref にコールバック関数（onRefChange）を渡すと、要素のマウント/差し替え時に DOM ノードを受け取れる。
  // そのたびに古い監視を解除してから新しく監視を始める。アンマウント時は下の useEffect の cleanup で解除。
  const observerRef = useRef<ResizeObserver | null>(null);

  useEffect(
    () => () => {
      observerRef.current?.disconnect();
    },
    [],
  );

  const onRefChange = useCallback(
    (node: DOMElement | null) => {
      observerRef.current?.disconnect();
      observerRef.current = null;

      if (node && onResize) {
        const observer = new ResizeObserver((entries) => {
          const entry = entries[0];
          if (entry) onResize(Math.round(entry.contentRect.width));
        });
        observer.observe(node);
        observerRef.current = observer;
      }
    },
    [onResize],
  );

  // 【補足】端末幅が狭い（isNarrow）ときは文言を短縮し、「esc to cancel」も省いて経過時間だけ出す。
  // 推定待ち時間が分からないとき（formatEstimatedQueueWait が undefined）は汎用の待機文言にする。
  const isReady = modelQueue.status === 'ready';
  const title = isReady
    ? isNarrow
      ? 'Model available'
      : 'Model is available'
    : isNarrow
      ? 'Model queued'
      : 'Model request queued';
  const detail = isReady
    ? 'Continuing request...'
    : (formatEstimatedQueueWait(modelQueue.waitTimeMs) ??
      'Waiting for model availability...');
  const elapsed = formatElapsedTime(elapsedTime);
  const activityText = isNarrow
    ? `(${elapsed})`
    : `(esc to cancel, ${elapsed})`;
  const color = isReady ? theme.status.success : theme.text.accent;
  const barWidth = getModelQueueBarWidth(
    terminalWidth,
    PROGRESS_RESERVED_WIDTH,
  );

  return (
    <Box ref={onRefChange} flexDirection="column" flexShrink={1} overflow="hidden">
      <Box flexDirection="row" flexWrap="nowrap" overflow="hidden">
        <Box width={PREFIX_WIDTH} flexShrink={0}>
          {isReady ? <Text color={color}>✓</Text> : <CliSpinner type="dots" />}
        </Box>
        <Box flexShrink={1} overflow="hidden">
          <Text color={color} wrap="truncate-end">
            {title}
          </Text>
        </Box>
        <Box marginLeft={1} flexShrink={0}>
          <Text color={theme.text.secondary}>{activityText}</Text>
        </Box>
      </Box>
      <Box marginLeft={PREFIX_WIDTH} overflow="hidden">
        <ProgressBar
          value={modelQueue.progress}
          width={barWidth}
          label={isReady ? 'ready' : 'moving'}
          activeColor={color}
          inactiveColor={theme.ui.dark}
          activeChar="█"
          inactiveChar="░"
        />
      </Box>
      <Box marginLeft={PREFIX_WIDTH} overflow="hidden">
        <Text color={theme.text.secondary} wrap="truncate-end">
          {detail}
        </Text>
      </Box>
    </Box>
  );
}
