/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: session-file-history-state.ts の単体テスト。
// トランスクリプトに埋め込まれた `file_history_snapshot` レコード（プロンプトごとの
// 「編集前ファイル状態」= 巻き戻し/rewind 用のスナップショット）を復元する処理を検証する。
// - SessionFileHistoryAccumulator: レコードを順に add() し finish() で最新 MAX_SNAPSHOTS 件を得る集計器
// - readFileHistorySnapshotPayload(): レコードがスナップショット記録かどうかを判定するゲート関数
// 本体はセッション復元時（sessionService.ts、session-transcript-reader.ts）に使われ、
// ここが壊れると /rewind で戻れるポイントが消えたり、壊れたデータで復元が失敗したりする。
import { describe, expect, it } from 'vitest';
import type {
  ChatRecord,
  FileHistorySnapshotRecordPayload,
} from './chatRecordingService.js';
import { MAX_SNAPSHOTS } from './fileHistoryService.js';
import {
  readFileHistorySnapshotPayload,
  SessionFileHistoryAccumulator,
} from './session-file-history-state.js';

// 【補足】file_history_snapshot 型のシステムレコードを組み立てるヘルパー。
// 戻り値型の Pick<ChatRecord, ...> は「ChatRecord から指定フィールドだけを取り出した型」
// （TypeScript のユーティリティ型。テストに必要な最小限の形だけを作るため）。
function snapshotRecord(
  snapshots: FileHistorySnapshotRecordPayload['snapshots'],
): Pick<ChatRecord, 'type' | 'subtype' | 'systemPayload'> {
  return {
    type: 'system',
    subtype: 'file_history_snapshot',
    systemPayload: { snapshots },
  };
}

// 【補足】追跡ファイルのバックアップが空のスナップショット 1 件を作るヘルパー。
function snapshot(promptId: string, timestamp: string) {
  return {
    promptId,
    timestamp,
    trackedFileBackups: {},
  };
}

describe('SessionFileHistoryAccumulator', () => {
  // 【補足】上限（MAX_SNAPSHOTS = 100）を超えたときの保持規則を検証する:
  //   1. 1 回目の add で prompt-0〜prompt-100 の 101 件を入れる（上限 + 1）
  //   2. 2 回目の add で既存の prompt-0 と prompt-50 を新しい timestamp で置き換える
  //   3. 結果は「最初に挿入された順の枠（slot）」で末尾 100 件 = prompt-1〜prompt-100
  //      （prompt-0 は置き換えられても枠の位置は先頭のままなので、上限で押し出される）
  //   4. 残った prompt-50 は置き換え後の timestamp（3 月）になり、Date 型に変換されている
  it('keeps the final 100 first-insertion slots with retained replacements', () => {
    const accumulator = new SessionFileHistoryAccumulator();
    accumulator.add(
      snapshotRecord(
        Array.from({ length: MAX_SNAPSHOTS + 1 }, (_, index) =>
          snapshot(
            `prompt-${index}`,
            `2026-01-01T00:00:${String(index % 60).padStart(2, '0')}.000Z`,
          ),
        ),
      ),
    );
    accumulator.add(
      snapshotRecord([
        snapshot('prompt-0', '2026-02-01T00:00:00.000Z'),
        snapshot('prompt-50', '2026-03-01T00:00:00.000Z'),
      ]),
    );

    const restored = accumulator.finish();

    expect(restored).toHaveLength(MAX_SNAPSHOTS);
    expect(restored?.map((item) => item.promptId)).toEqual(
      Array.from(
        { length: MAX_SNAPSHOTS },
        (_, index) => `prompt-${index + 1}`,
      ),
    );
    expect(
      restored?.find((item) => item.promptId === 'prompt-50')?.timestamp,
    ).toEqual(new Date('2026-03-01T00:00:00.000Z'));
  });

  // 【補足】1 バッチ（1 レコード）内に不正なスナップショット（trackedFileBackups: null）が
  // 含まれる場合、add は例外を投げ、同じバッチの正常な 'partial' も適用されない（全か無か）ことを確認する。
  // 途中まで反映すると、壊れたトランスクリプトから不整合な巻き戻し状態が作られてしまうため。
  // `as never` は型チェックを意図的に回避して不正データを渡すためのキャスト。
  it('does not partially apply a malformed snapshot batch', () => {
    const accumulator = new SessionFileHistoryAccumulator();
    accumulator.add(
      snapshotRecord([snapshot('before', '2026-01-01T00:00:00.000Z')]),
    );

    expect(() =>
      accumulator.add(
        snapshotRecord([
          snapshot('partial', '2026-01-02T00:00:00.000Z'),
          {
            promptId: 'malformed',
            timestamp: '2026-01-03T00:00:00.000Z',
            trackedFileBackups: null,
          } as never,
        ]),
      ),
    ).toThrow();

    expect(accumulator.finish()?.map((item) => item.promptId)).toEqual([
      'before',
    ]);
  });
});

describe('readFileHistorySnapshotPayload', () => {
  // 【補足】type が 'system'、subtype が 'file_history_snapshot'、かつ systemPayload.snapshots が
  // 配列のときだけペイロード（同一オブジェクト参照）を返し、それ以外はすべて undefined になることを確認する。
  it('gates on record type, subtype and the snapshots array', () => {
    const payload = { snapshots: [] };
    expect(
      readFileHistorySnapshotPayload({
        type: 'system',
        subtype: 'file_history_snapshot',
        systemPayload: payload,
      }),
    ).toBe(payload);
    expect(
      readFileHistorySnapshotPayload({
        type: 'user',
        subtype: 'file_history_snapshot',
        systemPayload: payload,
      }),
    ).toBeUndefined();
    expect(
      readFileHistorySnapshotPayload({
        type: 'system',
        subtype: 'ui_telemetry',
        systemPayload: payload,
      }),
    ).toBeUndefined();
    expect(
      readFileHistorySnapshotPayload({
        type: 'system',
        subtype: 'file_history_snapshot',
        systemPayload: undefined,
      }),
    ).toBeUndefined();
    expect(
      readFileHistorySnapshotPayload({
        type: 'system',
        subtype: 'file_history_snapshot',
        systemPayload: { snapshots: 'nope' } as never,
      }),
    ).toBeUndefined();
  });
});
