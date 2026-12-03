/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { ChatRecord } from './chatRecordingService.js';
import { computeInitialTurnFromHistory } from './session-turn-state.js';

// 【補足】このファイルの役割: session-turn-state.ts の computeInitialTurnFromHistory() の単体テスト。
// この関数はセッション再開（resume）時に、保存済み記録に残るプロンプト ID
// `${sessionId}########N` の最大 N を調べ、次のプロンプトの連番をどこから続けるかを決める
// （packages/cli/src/ui/utils/resumeHistoryUtils.ts などから呼ばれる）。
// 誤った値を返すとプロンプト ID が重複し、巻き戻し（rewind）やファイル履歴の対応付けが壊れる。

// 【補足】テストで使う固定タイムスタンプ（値自体は検証対象ではない）。

const T0 = '2026-01-01T00:00:00.000Z';

// 【補足】ファイル履歴スナップショット（subtype: 'file_history_snapshot'）の system 記録を組み立てる
// テスト用ヘルパー。promptIds の各 ID を 1 件ずつスナップショットとして payload に入れる。
// 実運用では fileHistoryService がこの形の記録を書き出し、各スナップショットの promptId が
// ターン番号の手掛かりになる。
function snapshotRecord(sessionId: string, promptIds: string[]): ChatRecord {
  return {
    uuid: 'snapshot-1',
    parentUuid: null,
    sessionId,
    timestamp: T0,
    cwd: '/tmp/session-turn-state',
    version: '1.0.0',
    type: 'system',
    subtype: 'file_history_snapshot',
    systemPayload: {
      snapshots: promptIds.map((promptId) => ({
        promptId,
        timestamp: T0,
        trackedFileBackups: {},
      })),
    },
  };
}

describe('computeInitialTurnFromHistory', () => {
  // 【補足】「残っているスナップショットの連番のうち、次の番号（N+1）が安全な整数として表せる
  // 最大値」を採ることを検証する。入力の内訳:
  // - 4, 7, 12: 通常の値。正しい答えは 12
  // - '9' × 400 桁 / 9007199254740992（2^53）: Number で正確に表せない巨大値 → 除外されるべき
  // - Number.MAX_SAFE_INTEGER（2^53-1）: 値自体は安全だが N+1 が安全範囲を超える → 除外されるべき
  // 除外しないと次のプロンプト ID の採番で精度が失われ、ID が重複・破損する。
  it('takes the highest retained snapshot ordinal with a safe successor', () => {
    const sessionId = 's';
    // Deliberate fixture order, not production's: retained ids ascend there,
    // so the max sits last. Parking it mid-array fails both first-match and
    // last-wins scans; re-sorting ascending un-pins the last-wins one.
    //
    // 日本語
    // 本番とは異なる、意図的なフィクスチャの並び順。本番では残っている ID は昇順なので最大値は末尾に来る。
    // 最大値（12）を配列の途中に置くことで、「最初に一致したものを採る」走査も「最後のものを採る」走査も
    // 失敗させられる。昇順に並べ直すと「最後のものを採る」誤実装を検出できなくなる。
    const record = snapshotRecord(sessionId, [
      `${sessionId}########4`,
      `${sessionId}########${'9'.repeat(400)}`,
      `${sessionId}########12`,
      `${sessionId}########9007199254740992`,
      `${sessionId}########${Number.MAX_SAFE_INTEGER}`,
      `${sessionId}########7`,
    ]);

    expect(computeInitialTurnFromHistory([record], sessionId)).toBe(12);
  });
});
