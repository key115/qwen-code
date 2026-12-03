/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CompressionStatus,
  formatApiErrorDisplayMessage,
  QODER_PROVIDER_ID,
} from '@qwen-code/core';

// 【補足】このファイルの役割: 会話履歴の圧縮（/compact。コンテキストウィンドウが溢れないよう、古い会話を
// LLM に要約させて短くする処理）が失敗したときに、ユーザーへ見せるエラー文を組み立てる。
// 主な呼び出し元: ui/commands/compressCommand.ts、ui/hooks/useCompressionProgress.ts、
// ui/components/messages/CompressionMessage.tsx、thread-manager/thread-session/turn/compactWireFrames.ts。

// 【補足】圧縮失敗の表示に必要な情報。failureReason は分類済みの失敗理由（'quota_exhausted' 等）、
// providerStatus は HTTP ステータス、providerSource は失敗したモデルプロバイダーの ID、
// displayErrorCode/errorFallbackMessage はプロバイダー固有のエラーコード表示用。
export interface CompressionFailureDisplayInfo {
  failureReason?: string;
  providerStatus?: number;
  providerSource?: string;
  displayErrorCode?: string | number;
  errorFallbackMessage?: string;
}

export const COMPACT_NOOP_TEXT =
  'Nothing to compress yet. /compact needs at least one model response in the current conversation.';

// 【補足】圧縮処理の戻りステータスからエラー文を作る（SDK 応答や -p 非対話モード用）。
// 「モデル呼び出しの失敗」以外のステータスは、数値をそのまま含めた汎用文にする。
export function getCompactErrorText(
  compressionStatus: number,
  failure: CompressionFailureDisplayInfo = {},
): string {
  if (compressionStatus === CompressionStatus.COMPRESSION_FAILED_MODEL_REQUEST) {
    // The SDK result and -p text share this legacy projection.
    // SDK の結果と -p のテキスト出力は、この従来形式への変換を共有する。
    return formatCompressionFailureText(
      failure,
      getFailureReasonText(failure.failureReason),
    );
  }
  return `Compaction returned no result (status=${compressionStatus}).`;
}

// 【補足】失敗理由ごとの既定メッセージ（クレジット枯渇・混雑・認証・レート制限・その他）。
function getFailureReasonText(failureReason: string | undefined): string {
  switch (failureReason) {
    case 'quota_exhausted':
      return 'Compression failed because your credits or usage quota are exhausted. Run /usage to check your account usage.';
    case 'model_queued':
      return 'Compression failed because the model is queued or temporarily unavailable. Please try again later.';
    case 'auth_error':
      return 'Compression failed because authentication failed. Please sign in again.';
    case 'rate_limited':
      return 'Compression failed because the model request was rate limited. Please try again later.';
    default:
      return 'Compression failed because the model request failed. Please try again.';
  }
}

// 【補足】TUI 表示用の失敗文。プロバイダーによって文面を変える:
// - Qoder 以外のプロバイダー: 認証（403 はアクセス拒否、それ以外は資格情報の不備）とクォータ枯渇は
//   「プロバイダー側の設定を確認して」という汎用的な文面にする（/usage は Qoder アカウント用のため案内しない）。
// - Qoder プロバイダー: エラーコード付きの整形メッセージ（formatCompressionFailureText）を返す。
export function getCompressionModelRequestFailureText(
  failure: CompressionFailureDisplayInfo,
): string {
  if (failure.providerSource !== QODER_PROVIDER_ID) {
    switch (failure.failureReason) {
      case 'auth_error':
        return failure.providerStatus === 403
          ? 'Compression failed because the model service denied access. Please check your provider permissions.'
          : 'Compression failed because authentication failed. Please check your provider credentials.';
      case 'quota_exhausted':
        return 'Compression failed because the model service quota was exhausted. Please check your provider usage and limits.';
      default:
        return getFailureReasonText(failure.failureReason);
    }
  }
  return formatCompressionFailureText(
    failure,
    getFailureReasonText(failure.failureReason),
  );
}

// 【補足】プロバイダー固有のエラーコードがあれば、core の formatApiErrorDisplayMessage() で
// 「コード + メッセージ」形式に整形する。無ければ既定の文面をそのまま返す。
function formatCompressionFailureText(
  failure: CompressionFailureDisplayInfo,
  fallbackText: string,
): string {
  if (failure.displayErrorCode !== undefined) {
    return formatApiErrorDisplayMessage(
      failure.displayErrorCode,
      failure.errorFallbackMessage || fallbackText,
    );
  }

  return fallbackText;
}
