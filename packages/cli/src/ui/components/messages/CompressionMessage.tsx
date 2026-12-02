/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /compress（チャット履歴の圧縮）実行時に履歴へ表示される 1 行のステータス表示。
// 圧縮中はスピナー、完了後は圧縮前後のトークン数などの結果テキストを出す。
// 表示文言の組み立ては ../../utils/compression-text.ts の getCompressionStatusText() に委譲しており、
// OpenTUI 版（packages/cli/src/ui/opentui/transcript-view.tsx）と文言を共有している。
// 呼び出し元: packages/cli/src/ui/components/HistoryItemDisplay.tsx（履歴アイテム type === 'compression'）。
import { Box, Text } from 'ink';
import type { CompressionProps } from '../../types.js';
import Spinner from 'ink-spinner';
import { theme } from '../../semantic-colors.js';
import { SCREEN_READER_MODEL_PREFIX } from '../../textConstants.js';
import { ICON } from '../../constants.js';
import { getCompressionStatusText } from '../../utils/compression-text.js';

export interface CompressionDisplayProps {
  compression: CompressionProps;
}

/*
 * Compression messages appear when the /compress command is run, and show a loading spinner
 * while compression is in progress, followed up by some compression stats.
 *
 * 日本語
 * 圧縮メッセージは /compress コマンド実行時に表示される。圧縮中はローディングスピナーを表示し、
 * 完了後は圧縮の統計（トークン数の変化など）を表示する。
 */
export function CompressionMessage({
  compression,
}: CompressionDisplayProps): React.JSX.Element {
  const {
    isPending,
    originalTokenCount,
    newTokenCount,
    compressionStatus,
    originalTokenCountIsEstimated,
    newTokenCountIsEstimated,
  } = compression;

  const text = getCompressionStatusText({
    isPending,
    originalTokenCount,
    newTokenCount,
    compressionStatus,
    originalTokenCountIsEstimated,
    newTokenCountIsEstimated,
  });

  return (
    <Box flexDirection="row">
      <Box width={2} flexShrink={0}>
        {isPending ? (
          <Spinner type="dots" />
        ) : (
          <Text color={theme.text.accent}>{ICON.DIAMOND}</Text>
        )}
      </Box>
      <Box flexGrow={1}>
        <Text
          color={
            compression.isPending ? theme.text.accent : theme.status.success
          }
          // 【補足】aria-label はスクリーンリーダーモード向けの読み上げ用接頭辞。
          aria-label={SCREEN_READER_MODEL_PREFIX}
        >
          {text}
        </Text>
      </Box>
    </Box>
  );
}
