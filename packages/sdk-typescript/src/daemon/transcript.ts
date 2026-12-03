/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// `daemon/ui/chat-record-transcript.ts` の機能（保存済みのチャット記録 ChatRecord を
// デーモンのトランスクリプト形式へ変換する projectChatRecordsToDaemonTranscript など）を
// 再エクスポート（re-export）するだけの窓口ファイル。利用者は UI 一式を読み込まずに
// トランスクリプト変換だけを import できる（package.json の exports でサブパス `./daemon/transcript` に割り当て）。`export type` は型だけを公開する ESM の書き方で、
// コンパイル後の JavaScript には残らない。
export {
  projectChatRecordsToDaemonTranscript,
  TranscriptProjectionInputError,
} from './ui/chat-record-transcript.js';
export type {
  ChatRecordTranscriptOptions,
  ChatRecordTranscriptProjection,
  TranscriptProjectionDiagnostic,
  TranscriptProjectionInputErrorCode,
} from './ui/chat-record-transcript.js';
export type { DaemonResourceLink, DaemonTranscriptBlock } from './ui/types.js';
