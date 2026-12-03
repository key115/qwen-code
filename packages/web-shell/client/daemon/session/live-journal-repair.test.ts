/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import {
  findLiveJournalRepairSuffix,
  findLiveJournalRepairTarget,
} from './live-journal-repair.js';

// 【補足】このファイルの役割: live-journal-repair.ts のユニットテスト。
// 背景: daemon は実行中ターンのイベントを「ライブジャーナル（live journal）」というメモリ上のバッファに
// 保持し、Web Shell が再接続するとそれを送り直す（replay）。バッファが上限を超えると古いイベントが
// 捨てられ、代わりに history_truncated（scope: 'live_journal'）というマーカーイベントが入る。
// DaemonSessionProvider.tsx はこのマーカーを見つけたら、完全なトランスクリプトを取り直して
// 欠けたターンを補修する。このテストは
//   - どのターン（promptId）を補修対象にするか（findLiveJournalRepairTarget）
//   - 取り直したイベント列のどこからどこまでを差し替えに使うか（findLiveJournalRepairSuffix）
// の判定が、曖昧・不正なデータで誤った補修をしないことを確認する。

// 【補足】テスト用の切り詰めマーカーを作るファクトリ。promptId を省略するとキー自体を付けない
// （`...(cond ? {...} : {})` はスプレッド構文で条件付きにプロパティを足す TS/JS の定番イディオム）。
// fullTranscriptAvailable: true は「daemon 側に完全な記録が残っていて補修可能」を意味する。
const marker = (promptId?: string): DaemonEvent => ({
  v: 1,
  type: 'history_truncated',
  ...(promptId ? { promptId } : {}),
  data: {
    reason: 'replay_window_exceeded',
    scope: 'live_journal',
    truncatedEvents: 4,
    retainedEvents: 2,
    maxBytes: 1024,
    maxEvents: 2,
    fullTranscriptAvailable: true,
  },
});

// 【補足】ACP の session_update イベント（ユーザー/エージェントのメッセージ断片）を作るファクトリ。
const update = (
  id: number,
  promptId: string,
  sessionUpdate: 'user_message_chunk' | 'agent_message_chunk',
): DaemonEvent => ({
  id,
  v: 1,
  type: 'session_update',
  promptId,
  data: {
    update: {
      sessionUpdate,
      content: { type: 'text', text: `${sessionUpdate}-${id}` },
    },
  },
});

describe('live journal repair validation', () => {
  // 【補足】補修対象 promptId の決め方の 3 ケース:
  //   1. マーカー自身に promptId があれば、残存イベントの promptId と違ってもマーカーを信頼する
  //   2. マーカーに promptId が無く、残存イベントの promptId が 1 種類だけならそれを採用する
  //   3. 残存イベントの promptId が複数（prompt-a / prompt-b）ならどれか決められないので undefined
  // 引数は (sessionId, ライブジャーナルのイベント列, 最後に受信したイベント ID, replay が劣化しているか)。
  it('prefers marker promptId and falls back only to a unique retained prompt', () => {
    expect(
      findLiveJournalRepairTarget(
        'session-1',
        [
          marker('prompt-authoritative'),
          update(5, 'prompt-other', 'agent_message_chunk'),
        ],
        5,
        false,
      )?.promptId,
    ).toBe('prompt-authoritative');
    expect(
      findLiveJournalRepairTarget(
        'session-1',
        [marker(), update(5, 'prompt-fallback', 'agent_message_chunk')],
        5,
        false,
      )?.promptId,
    ).toBe('prompt-fallback');
    expect(
      findLiveJournalRepairTarget(
        'session-1',
        [
          marker(),
          update(5, 'prompt-a', 'agent_message_chunk'),
          update(6, 'prompt-b', 'agent_message_chunk'),
        ],
        6,
        false,
      ),
    ).toBeUndefined();
  });

  // 【補足】補修してはいけないケース:
  //   - 第 4 引数 replayDegraded=true（再生自体が欠損しているので補修の前提が崩れている）
  //   - fullTranscriptAvailable=false（daemon にも完全な記録が無く、取り直しても埋められない）
  //   - data の数値が不正（負数・小数・文字列）なマーカー。SDK の asKnownDaemonEvent による
  //     検証で「既知のイベント形式ではない」とみなされ、補修対象にならない
  it('rejects degraded or non-recoverable live markers', () => {
    expect(
      findLiveJournalRepairTarget('session-1', [marker('prompt-1')], 5, true),
    ).toBeUndefined();
    const unavailableMarker = marker('prompt-1');
    unavailableMarker.data = {
      reason: 'replay_window_exceeded',
      scope: 'live_journal',
      truncatedEvents: 4,
      retainedEvents: 2,
      maxBytes: 1024,
      maxEvents: 2,
      fullTranscriptAvailable: false,
    };
    expect(
      findLiveJournalRepairTarget('session-1', [unavailableMarker], 5, false),
    ).toBeUndefined();

    for (const malformedData of [
      { maxEvents: -1 },
      { maxEvents: 1.5 },
      { truncatedEvents: '4' },
    ]) {
      const malformedMarker = marker('prompt-1');
      malformedMarker.data = {
        ...(malformedMarker.data as Record<string, unknown>),
        ...malformedData,
      };
      expect(
        findLiveJournalRepairTarget('session-1', [malformedMarker], 5, false),
      ).toBeUndefined();
    }
  });

  // 【補足】差し替え範囲（suffix）の切り出し条件:
  //   - 対象ターンのユーザーメッセージ（user_message_chunk）から始まり、replay の最後までを返す
  //   - そのターンの正式な終了イベント（turn_complete）も含まれている必要がある
  // 以下は undefined になる:
  //   - 先頭のユーザーメッセージが欠けている（slice(1)）→ ターンの始まりが不明
  //   - 終了イベントが無い（slice(0, 2)）→ ターンが未完了で、不完全なまま差し替えるのは危険
  //   - prompt-2 はユーザーメッセージはあるが終了イベントが無い
  // 【補足】`satisfies DaemonEvent[]` は型チェックだけ行い、変数の型は推論結果（より具体的な型）のまま保つ構文。
  it('requires the target user input and matching formal terminal', () => {
    const replay = [
      update(1, 'prompt-1', 'user_message_chunk'),
      update(2, 'prompt-1', 'agent_message_chunk'),
      {
        id: 3,
        v: 1,
        type: 'turn_complete',
        promptId: 'prompt-1',
        data: { promptId: 'prompt-1', stopReason: 'end_turn' },
      },
      update(4, 'prompt-2', 'user_message_chunk'),
    ] satisfies DaemonEvent[];

    expect(findLiveJournalRepairSuffix(replay, 'prompt-1')).toEqual({
      events: replay,
      terminal: replay[2],
    });
    expect(
      findLiveJournalRepairSuffix(replay.slice(1), 'prompt-1'),
    ).toBeUndefined();
    expect(
      findLiveJournalRepairSuffix(replay.slice(0, 2), 'prompt-1'),
    ).toBeUndefined();
    expect(findLiveJournalRepairSuffix(replay, 'prompt-2')).toBeUndefined();
  });
});
