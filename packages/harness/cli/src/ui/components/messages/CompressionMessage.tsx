/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Text } from 'ink';
import type { CompressionProps } from '../../types.js';
import { CliSpinner } from '../CliSpinner.js';
import { theme } from '../../semantic-colors.js';
import { SCREEN_READER_MODEL_PREFIX } from '../../textConstants.js';
import { CompressionStatus } from '@qwen-code/core';
import { PrefixedMessage } from './PrefixedMessage.js';
import { INDENT } from '../../constants/messageLayout.js';
import { getCompressionModelRequestFailureText } from '../../../utils/compressionFailureText.js';

// 【補足】このファイルの役割: 会話履歴の圧縮（compression / compaction）の進行状況と結果を表示する。
// 圧縮 = コンテキストウィンドウ（モデルが一度に読めるトークン数の上限）に収まるよう、
// 古い会話を LLM に要約させて短くする処理。/compress による手動実行と、上限に近づいたときの自動実行がある。
// 呼び出し元: HistoryItemDisplay.tsx（履歴項目の type が 'compression' のとき）。
// 失敗理由（CompressionStatus）ごとにユーザー向けの説明文を出し分ける。

export interface CompressionDisplayProps {
  compression: CompressionProps;
}

/*
 * Compression messages appear when the /compress command is run, and show a loading spinner
 * while compression is in progress, followed by a completion or error message.
 */
// /compress を実行すると、圧縮中はスピナーを表示し、終了後に完了またはエラーのメッセージを表示する。
export function CompressionMessage({
  compression,
}: CompressionDisplayProps): React.JSX.Element {
  const { isPending, originalTokenCount, newTokenCount, compressionStatus } =
    compression;

  // 【補足】`??` は左辺が null/undefined のときだけ右辺を使う演算子（0 や空文字はそのまま残る点が || と違う）。
  const originalTokens = originalTokenCount ?? 0;
  const newTokens = newTokenCount ?? 0;

  // Compression success: compressionStatus === COMPRESSED, OR, for the
  // auto-compact path, compressionStatus is null (the boundary item is added
  // by applyPostCompact's onCompactionPersisted callback after the JSONL
  // write succeeds, and carries only token counts).
  // compressionStatus が COMPRESSED なら圧縮は成功。
  // 自動圧縮の場合は null でも成功を表す。
  // 境界項目は JSONL の書き込み成功後に applyPostCompact の onCompactionPersisted が追加し、トークン数だけを記録するため。
  const isSuccessfulFinish =
    !isPending &&
    (compressionStatus === CompressionStatus.COMPRESSED ||
      (compressionStatus === null && originalTokens > 0 && newTokens > 0));

  const getCompressionText = () => {
    if (isPending) {
      return 'Compressing chat history';
    }

    if (isSuccessfulFinish) {
      return `Conversation compacted`;
    }

    // 【補足】失敗ステータスごとの文言。
    // INFLATED_TOKEN_COUNT = 要約後の方がトークン数が増えた、TOKEN_COUNT_ERROR = トークン数の計測に失敗、
    // MODEL_REQUEST = 要約を頼んだ LLM 呼び出し自体が失敗、EMPTY_SUMMARY = 要約が空、NOOP = 圧縮対象なし。
    switch (compressionStatus) {
      case CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT:
        // For smaller histories (< 50k tokens), compression overhead likely exceeds benefits
        // 履歴が5万トークン未満なら、圧縮にかかる負担が得られる効果を上回る可能性がある。
        if (originalTokens < 50000) {
          return 'Compression was not beneficial for this history size.';
        }
        // For larger histories where compression should work but didn't,
        // this suggests an issue with the compression process itself
        // 圧縮の効果が見込めるほど大きい履歴でも減らなければ、圧縮処理に問題がある可能性を示す。
        return 'Chat history compression did not reduce size. This may indicate issues with the compression prompt.';
      case CompressionStatus.COMPRESSION_FAILED_TOKEN_COUNT_ERROR:
        return 'Could not compress chat history due to a token counting error.';
      case CompressionStatus.COMPRESSION_FAILED_MODEL_REQUEST:
        return getCompressionModelRequestFailureText(compression);
      case CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY:
        return 'Chat history compression failed: the model returned an empty summary.';
      case CompressionStatus.NOOP:
        return 'Nothing to compress.';
      default:
        return '';
    }
  };

  const text = getCompressionText();

  const prefixNode = isPending ? (
    <CliSpinner type="dots" />
  ) : (
    <Text color={isSuccessfulFinish ? theme.ui.comment : theme.text.accent}>
      ✻
    </Text>
  );

  return (
    <PrefixedMessage
      prefix={prefixNode}
      prefixWidth={INDENT.PREFIX_WIDTH_STANDARD}
    >
      <Text
        color={
          isPending
            ? theme.text.accent
            : isSuccessfulFinish
              ? theme.ui.comment
              : theme.status.warning
        }
        aria-label={SCREEN_READER_MODEL_PREFIX}
      >
        {text}
      </Text>
    </PrefixedMessage>
  );
}
