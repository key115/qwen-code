/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { TranscriptMessage } from '../../protocol/transcript/entry.js';
import { selectHistoricalLineage } from './historical-lineage.js';

// 【補足】このファイルの役割: historical-lineage.ts の selectHistoricalLineage（会話の系譜＝lineage を対象メッセージで分割する関数）の単体テスト。
// lineage は根から末端までの 1 本のメッセージ列。対象メッセージを境に「残す部分（retainedChain）」と「捨てる部分（discardedChain）」に分ける。
// 分割方法は 2 種類:
//   - 'through-target': 対象を含めて残す（Fork＝分岐作成や Resume＝その時点から再開で使う）
//   - 'before-target' : 対象の直前まで残す（Rewind＝その入力をやり直すために使う）
// runtimeMessages は残した部分から作る実行時の会話履歴、retainedLeafUuid は新しい末端。
//
// 【補足】user / assistant のメッセージを作るヘルパー。共通フィールドを common にまとめ、スプレッド構文（...common）で展開している。
// 戻り値の型が判別可能ユニオン（type で user/assistant を区別する型）なので、type ごとに別のオブジェクトを返す。
function message(
  uuid: string,
  type: 'user' | 'assistant',
  parentUuid: string | null,
): TranscriptMessage {
  const common = {
    uuid,
    parentUuid,
    sessionId: 'session-id',
    timestamp: '2026-08-23T00:00:00.000Z',
    cwd: '/project',
    version: 'test',
    gitBranch: 'main',
    userType: 'external',
    isSidechain: false,
  };
  return type === 'user'
    ? {
        ...common,
        type,
        message: { role: 'user', content: uuid },
      }
    : {
        ...common,
        type,
        requestId: `request-${uuid}`,
        message: {
          type: 'message',
          role: 'assistant',
          stop_sequence: null,
          container: null,
          context_management: null,
          id: `provider-${uuid}`,

          model: 'test-model',
          stop_reason: 'end_turn',

          content: [],
        },
      };
}

describe('selectHistoricalLineage', () => {
  const firstUser = message('first-user', 'user', null);
  const firstAssistant = message(
    'first-assistant',
    'assistant',
    firstUser.uuid,
  );
  const secondUser = message('second-user', 'user', firstAssistant.uuid);
  const secondAssistant = message(
    'second-assistant',
    'assistant',
    secondUser.uuid,
  );
  const lineage = [firstUser, firstAssistant, secondUser, secondAssistant];

  // 【補足】secondUser を対象に 'through-target' で分割すると、secondUser まで残り、その応答（secondAssistant）だけが捨てられる。
  it('partitions through the target for Fork and Resume', () => {
    const selection = selectHistoricalLineage(
      lineage,
      secondUser.uuid,
      'through-target',
    );

    expect(selection?.retainedChain).toEqual([
      firstUser,
      firstAssistant,
      secondUser,
    ]);
    expect(selection?.discardedChain).toEqual([secondAssistant]);
    expect(selection?.runtimeMessages.map(({ uuid }) => uuid)).toEqual([
      firstUser.uuid,
      firstAssistant.uuid,
      secondUser.uuid,
    ]);
    expect(selection?.retainedLeafUuid).toBe(secondUser.uuid);
  });

  // 【補足】'before-target' では対象 secondUser 自身も捨てられ、新しい末端は直前の firstAssistant になる。target には対象メッセージが入る。
  it('partitions from the target for Rewind', () => {
    const selection = selectHistoricalLineage(
      lineage,
      secondUser.uuid,
      'before-target',
    );

    expect(selection?.target).toBe(secondUser);
    expect(selection?.retainedChain).toEqual([firstUser, firstAssistant]);
    expect(selection?.discardedChain).toEqual([secondUser, secondAssistant]);
    expect(selection?.runtimeMessages.map(({ uuid }) => uuid)).toEqual([
      firstUser.uuid,
      firstAssistant.uuid,
    ]);
    expect(selection?.retainedLeafUuid).toBe(firstAssistant.uuid);
  });

  // 【補足】対象が lineage に無ければ例外ではなく undefined を返す（呼び出し側でエラー種別を決めるため）。
  it('returns undefined when the target is outside the active lineage', () => {
    expect(
      selectHistoricalLineage(lineage, 'missing', 'through-target'),
    ).toBeUndefined();
  });
});
