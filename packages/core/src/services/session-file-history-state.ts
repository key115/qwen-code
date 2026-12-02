/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ChatRecord,
  FileHistorySnapshotRecordPayload,
} from './chatRecordingService.js';
import {
  deserializeSnapshots,
  MAX_SNAPSHOTS,
  type FileHistorySnapshot,
} from './fileHistoryService.js';

// 【補足】このファイルの役割: トランスクリプト（ChatRecord の列）に埋め込まれた
// `file_history_snapshot` システムレコードから、ファイル履歴スナップショット
// （プロンプトごとの「編集前ファイル状態」。巻き戻し/rewind に使う）を復元する。
// - readFileHistorySnapshotPayload(): レコードの種別判定だけを共通化したゲート関数
//   （sessionService.ts、session-turn-state.ts から利用）。
// - SessionFileHistoryAccumulator: レコードを先頭から順に add() して、最後に finish() で
//   最新 MAX_SNAPSHOTS 件のスナップショット配列を得る集計器
//   （session-transcript-reader.ts、sessionService.ts のセッション復元処理から利用）。

/**
 * The shared record/array gate for `file_history_snapshot` records: returns
 * the payload only when the record is a system record of that subtype whose
 * payload carries a snapshots array. Deserialization, error tolerance and
 * per-entry validation stay with each consumer — the accumulator propagates
 * a throw, the fork remap falls back to the original payload, and the
 * collectors skip what they cannot read.
 *
 * 日本語
 * `file_history_snapshot` レコード用の共通ゲート（レコード種別と配列の判定）。レコードが
 * そのサブタイプのシステムレコードで、ペイロードが snapshots 配列を持つ場合のみペイロードを返す。
 * デシリアライズ、エラー許容、エントリごとの検証は各利用側に任せる — 集計器（accumulator）は
 * 例外をそのまま伝播し、フォーク時の再マッピングは元のペイロードにフォールバックし、
 * 収集処理（collector）は読めないものを読み飛ばす。
 * 【補足】引数型 `Pick<ChatRecord, 'type' | 'subtype' | 'systemPayload'>` は ChatRecord から
 * 3 プロパティだけを抜き出した型。必要なフィールドだけを要求することで、テストや他の
 * 呼び出し側が完全な ChatRecord を用意しなくて済む。
 */
export function readFileHistorySnapshotPayload(
  record: Pick<ChatRecord, 'type' | 'subtype' | 'systemPayload'>,
): FileHistorySnapshotRecordPayload | undefined {
  if (
    record.type !== 'system' ||
    record.subtype !== 'file_history_snapshot' ||
    !record.systemPayload
  ) {
    return undefined;
  }
  const payload = record.systemPayload as FileHistorySnapshotRecordPayload;
  return Array.isArray(payload.snapshots) ? payload : undefined;
}

// 【補足】トランスクリプトを先頭から走査しながらスナップショットを集める集計クラス。
// 状態:
// - seenPromptIds: 一度でも登場したプロンプト ID（追い出し済みも含む）
// - retainedPromptIds: 保持中のプロンプト ID を初出順に並べたもの（FIFO キュー）
// - snapshotsByPromptId: 保持中のプロンプト ID → 最新スナップショット
// ルール:
// 1. 同じプロンプト ID が再登場したら、まだ保持中なら内容を上書き（順序は初出のまま）。
//    すでに追い出し済みなら復活させない（無視）。
// 2. 新しいプロンプト ID は末尾に追加し、MAX_SNAPSHOTS を超えたら最古のものを追い出す。
// これによりメモリ使用量が上限に抑えられ、fileHistoryService 側の保持数と一致する。
export class SessionFileHistoryAccumulator {
  private readonly seenPromptIds = new Set<string>();
  private readonly retainedPromptIds: string[] = [];
  private readonly snapshotsByPromptId = new Map<string, FileHistorySnapshot>();

  // 【補足】1 レコードを取り込む。対象外のレコードは無視。deserializeSnapshots が throw した
  // 場合は例外がそのまま呼び出し側へ伝播する（上の JSDoc の「accumulator propagates a throw」）。
  add(record: Pick<ChatRecord, 'type' | 'subtype' | 'systemPayload'>): void {
    const payload = readFileHistorySnapshotPayload(record);
    if (!payload) return;
    const deserialized = deserializeSnapshots(payload.snapshots);
    for (const snapshot of deserialized) {
      if (this.seenPromptIds.has(snapshot.promptId)) {
        if (this.snapshotsByPromptId.has(snapshot.promptId)) {
          this.snapshotsByPromptId.set(snapshot.promptId, snapshot);
        }
        continue;
      }
      this.seenPromptIds.add(snapshot.promptId);
      this.retainedPromptIds.push(snapshot.promptId);
      this.snapshotsByPromptId.set(snapshot.promptId, snapshot);
      if (this.retainedPromptIds.length > MAX_SNAPSHOTS) {
        const evictedPromptId = this.retainedPromptIds.shift()!;
        this.snapshotsByPromptId.delete(evictedPromptId);
      }
    }
  }

  // 【補足】保持中のスナップショットを初出順の配列で返す。1 件も無ければ undefined。
  // `!`（非 null アサーション）は「retainedPromptIds にある ID は必ず Map にもある」という
  // 不変条件をコンパイラに伝えるためのもの。
  finish(): FileHistorySnapshot[] | undefined {
    const snapshots = this.retainedPromptIds.map(
      (promptId) => this.snapshotsByPromptId.get(promptId)!,
    );
    return snapshots.length > 0 ? snapshots : undefined;
  }
}
