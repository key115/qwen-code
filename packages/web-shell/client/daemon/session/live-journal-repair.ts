/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモンの「ライブジャーナル」（実行中ターンのイベントを保持するメモリ上の
// バッファ）が容量超過で切り詰められた（history_truncated, scope='live_journal'）とき、
// 欠けたイベントを完全なトランスクリプトの再生（replay）から補修（repair）するための判定ヘルパー。
// 主な呼び出し元: daemon/session/DaemonSessionProvider.tsx（接続時に findLiveJournalRepairTarget で
// 補修対象を決め、replay 取得後に findLiveJournalRepairSuffix で差し替えるイベント列を取り出す）。
// 【補足】`type DaemonEvent` のように import 内で個別に `type` を付けると、その名前だけ型専用 import になる。
import { asKnownDaemonEvent, type DaemonEvent } from '@qwen-code/sdk/daemon';
import { isRecord } from './httpErrors.js';

// 【補足】補修対象。marker は切り詰めを示すイベント、promptId は補修するターン（プロンプト）の ID、
// signature は同じ補修を二重実行しないための識別文字列（sessionId:promptId:lastEventId:切り詰め件数）。
export interface LiveJournalRepairTarget {
  marker: DaemonEvent;
  promptId: string;
  signature: string;
}

// 【補足】replay から取り出した補修用イベント列。events はユーザーメッセージから最後まで、
// terminal はそのターンの終了イベント（turn_complete / turn_error）。
export interface LiveJournalRepairSuffix {
  events: DaemonEvent[];
  terminal: DaemonEvent;
}

// 【補足】ライブジャーナル内に「完全なトランスクリプトが取得可能」な切り詰めマーカーがあれば補修対象を返す。
// 手順:
//   1. replay 自体が劣化（degraded）していれば補修できないので undefined
//   2. 回復可能なマーカーを探す。無ければ undefined
//   3. promptId はマーカー自身のもの、無ければジャーナル内に残るイベントの promptId が 1 種類だけなら採用
//   4. 特定できなければ undefined（どのターンを補修すべきか曖昧なため）
export function findLiveJournalRepairTarget(
  sessionId: string,
  liveJournal: readonly DaemonEvent[],
  lastEventId: number | undefined,
  replayDegraded: boolean,
): LiveJournalRepairTarget | undefined {
  if (replayDegraded) return undefined;
  const marker = liveJournal.find(isRecoverableLiveJournalMarker);
  if (!marker) return undefined;
  const promptId =
    nonEmptyString(marker.promptId) ?? uniqueRetainedPromptId(liveJournal);
  if (!promptId) return undefined;
  const truncatedEvents = isRecord(marker.data)
    ? marker.data['truncatedEvents']
    : undefined;
  return {
    marker,
    promptId,
    signature: [
      sessionId,
      promptId,
      lastEventId ?? 'unknown',
      typeof truncatedEvents === 'number' ? truncatedEvents : 'unknown',
    ].join(':'),
  };
}

// 【補足】replay イベント列から、指定ターンのユーザーメッセージ開始位置以降を切り出す。
// そのターンの終了イベント（turn_complete / turn_error）が replay に含まれていなければ、
// まだ完結していないので undefined を返す（不完全なまま差し替えない）。
export function findLiveJournalRepairSuffix(
  replayEvents: readonly DaemonEvent[],
  promptId: string,
): LiveJournalRepairSuffix | undefined {
  const start = replayEvents.findIndex(
    (event) => eventPromptId(event) === promptId && isUserMessageChunk(event),
  );
  if (start < 0) return undefined;
  const terminal = replayEvents.find(
    (event, index) =>
      index >= start &&
      eventPromptId(event) === promptId &&
      (event.type === 'turn_complete' || event.type === 'turn_error'),
  );
  if (!terminal) return undefined;
  return { events: replayEvents.slice(start), terminal };
}

// 【補足】イベントの所属ターン ID を取り出す。エンベロープ（イベント外側）の promptId を優先し、
// 無ければ data.promptId を見る。空文字は「無し」扱い。
export function eventPromptId(event: DaemonEvent): string | undefined {
  const envelopePromptId = nonEmptyString(event.promptId);
  if (envelopePromptId) return envelopePromptId;
  return isRecord(event.data)
    ? nonEmptyString(event.data['promptId'])
    : undefined;
}

// 【補足】ライブジャーナルの切り詰めマーカーかを判定する（回復可否は問わない）。
export function isLiveJournalMarker(event: DaemonEvent): boolean {
  return (
    event.type === 'history_truncated' &&
    isRecord(event.data) &&
    event.data['scope'] === 'live_journal'
  );
}

// 【補足】回復可能なマーカーか。SDK が既知とするイベント型であり、かつ
// data.fullTranscriptAvailable === true（デーモン側に完全な記録が残っている）であること。
function isRecoverableLiveJournalMarker(event: DaemonEvent): boolean {
  const knownEvent = asKnownDaemonEvent(event);
  return (
    knownEvent?.type === 'history_truncated' &&
    isLiveJournalMarker(event) &&
    isRecord(event.data) &&
    event.data['fullTranscriptAvailable'] === true
  );
}

// 【補足】マーカー以外のイベントに含まれる promptId が 1 種類だけならそれを返す。
// 2 種類以上見つかった時点で曖昧なので undefined を返して打ち切る。
function uniqueRetainedPromptId(
  liveJournal: readonly DaemonEvent[],
): string | undefined {
  const promptIds = new Set<string>();
  for (const event of liveJournal) {
    if (isLiveJournalMarker(event)) continue;
    const promptId = eventPromptId(event);
    if (promptId) promptIds.add(promptId);
    if (promptIds.size > 1) return undefined;
  }
  return promptIds.size === 1 ? [...promptIds][0] : undefined;
}

// 【補足】ACP の session_update のうち、ユーザーメッセージ断片（user_message_chunk）か。ターンの開始点の目印。
function isUserMessageChunk(event: DaemonEvent): boolean {
  if (event.type !== 'session_update' || !isRecord(event.data)) return false;
  const update = event.data['update'];
  return isRecord(update) && update['sessionUpdate'] === 'user_message_chunk';
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
