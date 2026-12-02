/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: チャット履歴圧縮（context compression。会話が長くなったとき古い履歴を
// LLM に要約させてコンテキストウィンドウのトークン数を減らす処理）の結果を、ユーザー向けの文言に変換する。
// - packages/cli/src/ui/components/messages/CompressionMessage.tsx（履歴に表示される圧縮メッセージ）
// - packages/cli/src/ui/commands/compressCommand.ts（/compress コマンドの結果・失敗通知）
// - packages/cli/src/ui/opentui/transcript-view.tsx
// から呼ばれる。CompressionStatus の各値の意味は packages/core/src/core/turn.ts を参照。
// 文言は t()（i18n の翻訳関数）を通すため、表示言語の設定に応じて翻訳される。

import {
  CompressionStatus,
  isCompressionFailureStatus,
} from '@qwen-code/qwen-code-core';
import { t } from '../../i18n/index.js';

// 【補足】トークン数を文字列化する。isEstimated が true（正確なカウントではなく概算値）のときは
// 先頭に "~" を付けて "~12000" のように表示し、概算であることをユーザーに示す。
export const formatCompressionTokenCount = (
  count: number,
  isEstimated?: boolean,
) => (isEstimated ? `~${count}` : String(count));

// 【補足】文言生成に必要な情報。すべて省略可能（`?:`）で、null も許容する（`number | null`）。
// isPending: 圧縮処理中か / originalTokenCount・newTokenCount: 圧縮前後のトークン数 /
// compressionStatus: 圧縮結果の種別 / *IsEstimated: 各トークン数が概算値かどうか。
export interface CompressionStatusTextOptions {
  isPending?: boolean;
  originalTokenCount?: number | null;
  newTokenCount?: number | null;
  compressionStatus?: CompressionStatus | null;
  originalTokenCountIsEstimated?: boolean;
  newTokenCountIsEstimated?: boolean;
}

// 【補足】圧縮状態に応じた表示文言を返す。引数は分割代入（destructuring）でオブジェクトから
// 各プロパティを取り出している（Java の DTO を受け取って getter を呼ぶのに相当）。
// 1. 処理中なら「圧縮中」
// 2. 成功（COMPRESSED）なら圧縮前後のトークン数
// 3. 各失敗ステータスなら失敗理由
// 4. NOOP（圧縮不要）なら "Nothing to compress."（この文言だけ t() を通していない）
// 5. それ以外（status 未設定など）は空文字列
export function getCompressionStatusText({
  isPending,
  originalTokenCount,
  newTokenCount,
  compressionStatus,
  originalTokenCountIsEstimated,
  newTokenCountIsEstimated,
}: CompressionStatusTextOptions) {
  if (isPending) {
    return t('Compressing chat history');
  }

  const originalTokens = originalTokenCount ?? 0;
  const newTokens = newTokenCount ?? 0;

  switch (compressionStatus) {
    case CompressionStatus.COMPRESSED:
      return t(
        'Chat history compressed from {{originalTokens}} to {{newTokens}} tokens.',
        {
          originalTokens: formatCompressionTokenCount(
            originalTokens,
            originalTokenCountIsEstimated,
          ),
          newTokens: formatCompressionTokenCount(
            newTokens,
            newTokenCountIsEstimated,
          ),
        },
      );
    case CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT:
      // For smaller histories (< 50k tokens), compression overhead likely exceeds benefits.
      // 履歴が小さい（5 万トークン未満）場合は、圧縮のオーバーヘッドが効果を上回った可能性が高い。
      // 【補足】要約の方が元の履歴より長くなった（トークン数が膨らんだ）ケース。履歴が大きいのに
      // 膨らんだ場合は圧縮プロンプト側の問題を示唆する別の文言を返す。
      if (originalTokens < 50000) {
        return t('Compression was not beneficial for this history size.');
      }
      return t(
        'Chat history compression did not reduce size. This may indicate issues with the compression prompt.',
      );
    case CompressionStatus.COMPRESSION_FAILED_TOKEN_COUNT_ERROR:
      return t(
        'Could not compress chat history due to a token counting error.',
      );
    case CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY:
      return t(
        'Could not compress chat history because the compression summary was empty.',
      );
    case CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED:
      return t(
        'Could not compress chat history because the compression summary was truncated.',
      );
    case CompressionStatus.COMPRESSION_FAILED_API_ERROR:
      return t('Could not compress chat history due to an API error.');
    case CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE:
      return t(
        'Could not compress chat history because it is too large for the context window.',
      );
    case CompressionStatus.NOOP:
      return 'Nothing to compress.';
    default:
      return '';
  }
}

// 【補足】失敗時専用の文言を返す。compressionStatus が失敗系でない（成功・NOOP・未設定など）場合や、
// getCompressionStatusText() が空文字列を返した場合は、汎用の「圧縮に失敗しました」にフォールバックする。
// `||` は左辺が空文字列（falsy）のときに右辺を採用する。compressCommand.ts のエラー表示で使われる。
export function getCompressionFailureStatusText(
  options: CompressionStatusTextOptions,
) {
  if (!isCompressionFailureStatus(options.compressionStatus)) {
    return t('Failed to compress chat history.');
  }

  return (
    getCompressionStatusText({
      ...options,
      isPending: false,
    }) || t('Failed to compress chat history.')
  );
}
