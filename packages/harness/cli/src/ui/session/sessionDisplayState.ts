/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  extractDisplayableUserContent,
  isSyntheticUserPayload,
} from '../utils/userMessageContent.js';
import type {
  SessionApproval,
  SessionState,
  SessionHistoryRecord,
} from '../../session/session.js';
import {
  CoreToolCallStatus,
  MessageType,
  type IndividualToolCallDisplay,
  type HistoryItemWithoutId,
} from '../types.js';
import type { CliSessionDisplayInitialState } from './cliSessionBridge.js';

// 【補足】このファイルの役割: セッション側のデータ（SessionState、SessionHistoryRecord、SessionApproval）を
// TUI の表示用データ（HistoryItemWithoutId、IndividualToolCallDisplay）に変換する純粋関数群。
// 主な呼び出し元: ./prepareSessionUi.ts（初期状態）、./useSession.ts（セッション更新の受信時）、
// ui/AppContainer.tsx（再開したセッションの初期履歴の表示）。

// 【補足】承認待ちのツール呼び出し 1 件を、ツール呼び出し表示（状態 AwaitingApproval）に変換する。
export function approvalDisplay(
  approval: SessionApproval,
): IndividualToolCallDisplay {
  return {
    callId: approval.callId,
    name: approval.name,
    args: approval.input,
    description: approval.description,
    ...(approval.title ? { displayTitle: approval.title } : {}),
    resultDisplay: undefined,
    status: CoreToolCallStatus.AwaitingApproval,
    confirmationDetails: approval.details,
    correlationId: approval.id,
  };
}
/** Render generic conversation messages or existing stored display records. */
// 汎用の会話メッセージ、または既に保存されている表示用レコードを描画する。
// 【補足】変換規則（flatMap なので 1 レコード → 0 件または 1 件）:
// 1. user メッセージ: メタ情報・システムが合成したメッセージ・ツール結果（tool_result）を含むものは表示しない。
//    それ以外は本文テキストと画像を取り出し、どちらもなければ表示しない。
// 2. assistant メッセージ: テキストブロックだけを連結し、空白のみなら表示しない（MessageType.GEMINI はモデル応答の表示種別名）。
// 3. system レコード（content が文字列）: level が error なら ERROR、それ以外は INFO として表示する。
// 4. それ以外: すでに表示用の形で保存されたレコードとみなし、そのまま返す（as unknown as による型の強制変換で、実行時の検査はない）。
// record['type'] のようにブラケットで読んでいるのは、レコードが型の決まっていない JSON 由来のデータだから。
export function historyDisplay(
  records: readonly SessionHistoryRecord[],
): HistoryItemWithoutId[] {
  return records.flatMap((record): HistoryItemWithoutId[] => {
    const message = asRecord(record['message']);
    if (message && record['type'] === 'user') {
      const content = message['content'];
      if (
        record['isMeta'] === true ||
        isSyntheticUserPayload(record) ||
        (Array.isArray(content) &&
          content.some((block) => asRecord(block)?.['type'] === 'tool_result'))
      )
        return [];
      const display = extractDisplayableUserContent(content);
      return display.text || display.images.length
        ? [
            {
              type: MessageType.USER,
              text: display.text,
              ...(display.images.length ? { images: display.images } : {}),
            },
          ]
        : [];
    }
    if (message && record['type'] === 'assistant') {
      const text = extractText(message['content']);
      return text.trim() ? [{ type: MessageType.GEMINI, text }] : [];
    }
    const notice = asString(record['content']);
    if (record['type'] === 'system' && notice !== undefined) {
      return [
        {
          type:
            record['level'] === 'error' ? MessageType.ERROR : MessageType.INFO,
          text: notice,
        },
      ];
    }
    return [record as unknown as HistoryItemWithoutId];
  });
}
// 【補足】セッション状態から CliSessionBridge の初期状態を作る。state が undefined（まだ状態がない）でも
// `?.` と `??` で安全な既定値（空文字、'idle'、空配列、null、false）になる。
export function getSessionDisplayState(
  state?: SessionState,
  kind: 'local' | 'external' = 'external',
): CliSessionDisplayInitialState {
  return {
    pendingAssistantText: state?.initialMessages.pendingAssistantText ?? '',
    workerStatus: state?.initialMessages.activityStatus ?? 'idle',
    // The native permission queue renders local requests outside pending history.
    // ローカルの権限要求は、ネイティブの権限キューが保留中の履歴とは別に描画する。
    pendingApprovalTools:
      kind === 'local' ? [] : (state?.approvals.map(approvalDisplay) ?? []),
    pendingDisplayHistory: state?.pendingHistory
      ? historyDisplay(state.pendingHistory)
      : null,
    historyAvailable: state?.historyAvailable === true,
  };
}

// 【補足】以下は unknown 型の値を安全に絞り込むための小さな補助関数。TypeScript の unknown は Java の Object に近いが、
// typeof などで型を確かめるまでプロパティにアクセスできない。
function asRecord(
  value: unknown,
): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}
function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  return Array.isArray(content)
    ? content
        .map((block) => {
          const value = asRecord(block);
          return value?.['type'] === 'text'
            ? (asString(value['text']) ?? '')
            : '';
        })
        .join('')
    : '';
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
