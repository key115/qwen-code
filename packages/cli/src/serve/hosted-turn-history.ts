/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted セッションのチャット記録（ChatRecord）とジャーナルから、
// モデルに再送する会話履歴（API 履歴）を組み立てる際に「除外すべき Turn」を決め、記録を正規化する。
// - excludedHostedPrompts: 除外 Turn ID 集合を計算（wake-recovery.ts、hosted-context-compression.ts から）
// - normalizeHostedTurnRecords / isExcludedHostedRecord: 記録の正規化と除外判定
//   （hosted-harness-session/turn.ts、takeover-routes.ts から）
// - filterHostedTurnHistory: API 履歴（Content[]）から除外 Turn を取り除く（hosted-harness-model.ts から）
// 失敗・取り消された Turn の入力をモデルに再送して、同じ操作を繰り返させないことが目的。
import type { Content } from '@google/genai';
import type { ManagedSessionEvent } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type {
  ChatRecord,
  ChatCompressionRecordPayload,
} from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import {
  getRecordRewindId,
  isApiHistoryCompressionCandidate,
} from '@qwen-code/qwen-code-core/services/session-api-history.js';
import {
  getApiHistoryPromptId,
  markApiHistoryPrompt,
} from '@qwen-code/qwen-code-core/utils/api-history-metadata.js';

/**
 * Settlement comes from the journal. Only an interruption with committed model
 * work keeps its instruction; a bare abandoned input must not be replayed.
 *
 * 日本語
 * 確定（settlement）情報はジャーナルから得る。指示（ユーザー入力）を残すのは、コミット済みの
 * モデル作業がある中断 Turn だけ。単に放棄された入力を再生（replay）してはならない。
 *
 * 【補足】除外される Turn:
 *   - outcome が 'error' の Turn
 *   - outcome が 'cancelled' で、停止理由がハーネス中断以外（ユーザーによる取り消し等）の Turn
 *   - ハーネス中断でも、assistant / tool_result 記録が 1 件も無い Turn
 * 戻り値はプロンプト ID（= turnId）の集合。
 */
export function excludedHostedPrompts(
  events: readonly ManagedSessionEvent[],
  records: readonly ChatRecord[],
): Set<string> {
  const committedWork = new Set(
    records
      .filter(
        (entry) => entry.type === 'assistant' || entry.type === 'tool_result',
      )
      .map((entry) => entry.daemonPromptId),
  );
  const excluded = new Set<string>();
  for (const event of events) {
    if (event.kind !== 'turn.settled') continue;
    const turnId = event.payload['turnId'];
    if (typeof turnId !== 'string') continue;
    if (
      event.payload['outcome'] === 'error' ||
      (event.payload['outcome'] === 'cancelled' &&
        (event.payload['stopReason'] !== 'harness_interruption' ||
          !committedWork.has(turnId)))
    )
      excluded.add(turnId);
  }
  return excluded;
}

// 【補足】記録が除外 Turn に属するか。daemonPromptId を持たない記録（システム記録など）は除外しない。
export function isExcludedHostedRecord(
  record: ChatRecord,
  excludedPromptIds: ReadonlySet<string>,
): boolean {
  return (
    record.daemonPromptId !== undefined &&
    excludedPromptIds.has(record.daemonPromptId)
  );
}

/** Model-only copies: rewind ids in older snapshots are not journal turn ids. （モデル送信専用のコピーを作る: 古いスナップショット内の巻き戻し（rewind）ID はジャーナルの Turn ID ではないため。） */
// 【補足】記録を正規化した新しい配列を返す（元の記録は変更しない）。
//   1. owners: rewind ID → daemonPromptId（ジャーナルの Turn ID）の対応表を作る。
//   2. 最後の履歴圧縮（compression）スナップショットの promptIds を Turn ID に読み替える。
//   3. 古い形式のスナップショットで、除外 Turn の境界が判別できない（unmarkedTail）場合は
//      restoreRaw = true とし、スナップショットを捨てて生の記録から履歴を再構成させる。
//   4. 各メッセージに markApiHistoryPrompt で Turn ID の印を付け、後段の
//      filterHostedTurnHistory が Turn 単位で除外できるようにする。
// `...record` はスプレッド構文（浅いコピー）で、Java のコピーコンストラクタに近い使い方。
export function normalizeHostedTurnRecords(
  records: readonly ChatRecord[],
  excludedPromptIds?: ReadonlySet<string>,
): ChatRecord[] {
  const owners = new Map(
    records
      .filter((record) => record.daemonPromptId !== undefined)
      .map((record) => [getRecordRewindId(record), record.daemonPromptId!]),
  );
  const snapshotIndex = records.findLastIndex(isApiHistoryCompressionCandidate);
  const snapshot = records[snapshotIndex]?.systemPayload as
    | ChatCompressionRecordPayload
    | undefined;
  const snapshotIds = snapshot?.promptIds?.map(
    (id) => owners.get(id ?? '') ?? id,
  );
  const firstExcludedRecord = records.findIndex(
    (record) =>
      record.daemonPromptId !== undefined &&
      excludedPromptIds?.has(record.daemonPromptId),
  );
  const knownOwners = new Set(snapshotIds);
  // Older snapshots did not mark wake-only groups. If their boundary is lost,
  // replay raw records rather than guessing where an excluded group ends.
  // 古いスナップショットは起床専用（wake-only）グループに印を付けていなかった。その境界が
  // 失われている場合は、除外グループの終わりを推測せず、生の記録を再生する。
  const unmarkedTail =
    Array.isArray(snapshot?.compressedHistory) &&
    snapshot.compressedHistory.some(
      (_, index) =>
        index >= (snapshot.summaryPrefixLength ?? 0) &&
        snapshotIds?.[index] == null,
    );
  const restoreRaw =
    unmarkedTail &&
    firstExcludedRecord >= 0 &&
    records
      .slice(firstExcludedRecord, snapshotIndex)
      .some(
        (record) =>
          record.message &&
          record.daemonPromptId !== undefined &&
          !knownOwners.has(record.daemonPromptId),
      );
  return records.flatMap((record) => {
    if (isApiHistoryCompressionCandidate(record)) {
      if (restoreRaw) return [];
      const payload = record.systemPayload as ChatCompressionRecordPayload;
      return [
        {
          ...record,
          systemPayload: {
            ...payload,
            promptIds: payload.promptIds?.map(
              (id) => owners.get(id ?? '') ?? id,
            ),
          },
        },
      ];
    }
    if (!record.message || record.daemonPromptId === undefined) return [record];
    const message = { ...record.message };
    markApiHistoryPrompt(message, record.daemonPromptId);
    return [
      {
        ...record,
        message,
        ...(record.type === 'user' && !record.subtype
          ? { promptId: record.daemonPromptId }
          : {}),
      },
    ];
  });
}

// 【補足】API 履歴から除外 Turn のエントリを取り除く。Turn ID の印が付いたエントリで
// 「除外中かどうか」を切り替え、印の無いエントリは直前の印の状態を引き継ぐ（状態付きフィルタ）。
export function filterHostedTurnHistory(
  history: Content[],
  excludedPromptIds: ReadonlySet<string> | undefined,
): Content[] {
  let excluded = false;
  return history.filter((entry) => {
    const promptId = getApiHistoryPromptId(entry);
    // Legacy snapshots mark prompts alone. Their unmarked tool rounds and
    // queued guidance belong to that boundary until the next marked group.
    // 旧形式のスナップショットはプロンプトにだけ印を付けている。印の無いツールラウンドや
    // キュー済みのガイダンスは、次の印付きグループまでその境界に属するとみなす。
    if (promptId !== undefined)
      excluded = excludedPromptIds?.has(promptId) ?? false;
    return !excluded;
  });
}
