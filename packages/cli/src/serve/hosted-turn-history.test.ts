/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { ManagedSessionEvent } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import {
  excludedHostedPrompts,
  filterHostedTurnHistory,
  isExcludedHostedRecord,
  normalizeHostedTurnRecords,
} from './hosted-turn-history.js';
import { buildSessionHistoryFromConversation } from '@qwen-code/qwen-code-core/services/session-api-history.js';
import { getApiHistoryPromptId } from '@qwen-code/qwen-code-core/utils/api-history-metadata.js';
import { CompressionStatus } from '@qwen-code/qwen-code-core/core/turn.js';

// 【補足】このファイルの役割: hosted-turn-history.ts のユニットテスト。
// Hosted セッションでは、取り消し・失敗した Turn（1 回のユーザー指示とその応答のまとまり）の
// 入力をモデルへ再送すると同じ操作を繰り返させてしまうため、履歴から除外する必要がある。
// ここでは次の 2 点を検証する:
//   1. excludedHostedPrompts: ジャーナルの turn.settled イベントとチャット記録から
//      「除外すべき Turn ID」を正しく選ぶか。
//   2. normalizeHostedTurnRecords / filterHostedTurnHistory / isExcludedHostedRecord:
//      履歴圧縮（chat_compression）スナップショットがあっても、除外 Turn だけを取り除き、
//      後続の起床（wake）Turn の応答は残すか。また入力配列を破壊的に変更しないか。
// モックは使わず、ChatRecord / ManagedSessionEvent の最小限のオブジェクトを直接組み立てている。

// 【補足】除外判定のルール表をパラメータ化テスト（it.each、JUnit の @ParameterizedTest 相当）で検証する。
// 各行は [outcome, stopReason, その Turn にある唯一の記録の type, 除外されるべきか]。
//   - ハーネス中断（harness_interruption）でも assistant / tool_result（コミット済みの作業）があれば残す。
//   - ユーザー入力しかない中断 Turn、ユーザー取り消し、エラーは除外する。
//   - 正常完了（completed）は除外しない。
// `as const` は配列をリテラル型のタプルとして固定し、各引数の型を正確に推論させるため。
describe('Hosted committed-work exclusions', () => {
  it.each([
    ['cancelled', 'harness_interruption', 'assistant', false],
    ['cancelled', 'harness_interruption', 'tool_result', false],
    ['cancelled', 'harness_interruption', 'user', true],
    ['cancelled', 'cancelled', 'assistant', true],
    ['error', 'error', 'assistant', true],
    ['completed', 'end_turn', 'user', false],
  ] as const)(
    'exclusion for %s/%s with only %s work is %s',
    (outcome, stopReason, type, excluded) => {
      // 【補足】テストに必要なフィールドだけを持つイベントを作り、`as unknown as` で型を強制している
      // （TypeScript で無関係な型へキャストするときの定石。Java の生キャストより明示的）。
      const event = {
        kind: 'turn.settled',
        payload: { turnId: 'turn-a', outcome, stopReason },
      } as unknown as ManagedSessionEvent;
      const record = {
        uuid: 'record-a',
        parentUuid: null,
        sessionId: 'session',
        timestamp: '2026-11-10T00:00:00.000Z',
        cwd: '/workspace',
        version: 'test',
        daemonPromptId: 'turn-a',
        type,
        message: {
          role: type === 'assistant' ? 'model' : 'user',
          parts: [{ text: 'committed content' }],
        },
      } satisfies ChatRecord;
      // 【補足】`satisfies ChatRecord` は「型としては ChatRecord を満たすか検査するが、変数の型は
      // リテラルのまま保つ」構文。キャストと違い、必須フィールドが欠ければコンパイルエラーになる。
      expect(excludedHostedPrompts([event], [record]).has('turn-a')).toBe(
        excluded,
      );
    },
  );

  // 【補足】「コミット済みの作業があるか」は Turn ごとに判定されることを検証する。
  // turn-a（中断・ユーザー入力のみ）と turn-b（完了・assistant 応答あり）が同じセッションにあるとき、
  // セッション全体で判定するバグがあると turn-b の応答のせいで turn-a が残ってしまう。
  it('scopes committed work to the interrupted turn, not the whole session', () => {
    const envelope = {
      parentUuid: null,
      sessionId: 'session',
      timestamp: '2026-11-12T00:00:00.000Z',
      cwd: '/workspace',
      version: 'test',
    };
    const events = [
      {
        kind: 'turn.settled',
        payload: {
          turnId: 'turn-a',
          outcome: 'cancelled',
          stopReason: 'harness_interruption',
        },
      },
      {
        kind: 'turn.settled',
        payload: {
          turnId: 'turn-b',
          outcome: 'completed',
          stopReason: 'end_turn',
        },
      },
    ] as unknown as ManagedSessionEvent[];
    const records = [
      {
        ...envelope,
        uuid: 'a-user',
        daemonPromptId: 'turn-a',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'abandoned input' }] },
      },
      {
        ...envelope,
        uuid: 'b-assistant',
        daemonPromptId: 'turn-b',
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'committed work' }] },
      },
    ] satisfies ChatRecord[];
    const excluded = excludedHostedPrompts(events, records);
    // turn-b's committed work must not exempt turn-a's bare interrupted input.
    // turn-b のコミット済み作業によって、turn-a の中断された入力だけの Turn が除外対象から外れてはならない。
    expect(excluded.has('turn-a')).toBe(true);
    expect(excluded.has('turn-b')).toBe(false);
  });
});

// 【補足】履歴圧縮スナップショットを含む／含まない場合に、記録の Turn ID（daemonPromptId）が
// API 履歴へ正しく引き継がれ、除外 Turn だけが落ちることを検証するグループ。
describe('Hosted snapshot turn identities', () => {
  // 【補足】圧縮スナップショットが無い単純なケース。記録側でフィルタしなくても、
  // normalizeHostedTurnRecords が各メッセージに付けた Turn ID の印を filterHostedTurnHistory が
  // 読み取り、cancelled グループを API 履歴から取り除けることを確認する。
  // structuredClone で取った元データと比較し、入力配列が破壊的に変更されていないことも確認している。
  it('excludes a cancelled group from raw history without record filtering', () => {
    const raw: ChatRecord[] = (
      [
        ['cancelled-user', 'cancelled', 'user', 'cancelled instruction'],
        ['cancelled-answer', 'cancelled', 'assistant', 'cancelled answer'],
        ['completed-user', 'completed', 'user', 'completed instruction'],
        ['completed-answer', 'completed', 'assistant', 'completed answer'],
      ] as const
    ).map(([uuid, daemonPromptId, type, text]) => ({
      uuid,
      daemonPromptId,
      type,
      parentUuid: null,
      sessionId: 'session',
      timestamp: '2026-11-11T00:00:00.000Z',
      cwd: '/workspace',
      version: 'hosted-harness/1',
      message: {
        role: type === 'assistant' ? 'model' : 'user',
        parts: [{ text }],
      },
    }));
    const original = structuredClone(raw);
    const excluded = new Set(['cancelled']);
    const history = filterHostedTurnHistory(
      buildSessionHistoryFromConversation({
        messages: normalizeHostedTurnRecords(raw, excluded),
      }).apiHistory,
      excluded,
    );

    expect(history.map((entry) => entry.parts?.[0].text)).toEqual([
      'completed instruction',
      'completed answer',
    ]);
    expect(raw).toEqual(original);
  });

  // 【補足】圧縮スナップショットがあるケースを 2×2 の組み合わせで検証する。
  //   - canonical: スナップショット作成時に記録が正規化済み（Turn ID の印付き）だったか。
  //     false は印の無い旧形式スナップショットを再現している。
  //   - wake: 除外される cancelled グループがユーザー入力でなく turn_attempt（起床専用の試行記録）
  //     だけで始まるか。
  // 手順:
  //   1. cancelled Turn と、その後の wake Turn（起床による継続 Turn）の生記録を作る。
  //   2. その記録から作った API 履歴を圧縮スナップショット（要約 2 件 + 履歴）に詰める。
  //   3. normalize → 除外記録の除去 → 履歴構築 → filterHostedTurnHistory の順に通す。
  // 期待値:
  //   - canonical=true: スナップショットを信頼でき、要約と wake の応答が残る。
  //   - canonical=false: 境界が判別できないためスナップショットを捨て、生記録から再構成する
  //     （restoreRaw）。その結果、要約は消え wake の応答だけが残る。
  // どちらでも最後のエントリの Turn ID が 'wake' であり、入力が変更されていないことを確認する。
  it.each(
    [false, true].flatMap((canonical) =>
      [false, true].map((wake) => ({ canonical, wake })),
    ),
  )(
    'keeps a later wake-only group after exclusion (canonical=$canonical, excluded wake=$wake)',
    ({ canonical, wake }) => {
      const envelope = {
        parentUuid: null,
        sessionId: 'session',
        timestamp: '2026-11-10T00:00:00.000Z',
        cwd: '/workspace',
        version: 'hosted-harness/1',
      };
      const raw: ChatRecord[] = [
        {
          ...envelope,
          uuid: 'cancelled-user',
          type: 'user',
          daemonPromptId: 'cancelled',
          message: { role: 'user', parts: [{ text: 'cancelled instruction' }] },
        },
        {
          ...envelope,
          uuid: 'cancelled-answer',
          type: 'assistant',
          daemonPromptId: 'cancelled',
          message: { role: 'model', parts: [{ text: 'cancelled answer' }] },
        },
        {
          ...envelope,
          uuid: 'wake-attempt',
          type: 'system',
          subtype: 'turn_attempt',
          daemonPromptId: 'wake',
        },
        {
          ...envelope,
          uuid: 'wake-answer',
          type: 'assistant',
          daemonPromptId: 'wake',
          message: {
            role: 'model',
            parts: [{ text: 'completed wake answer' }],
          },
        },
      ];
      if (wake)
        raw[0] = {
          ...envelope,
          uuid: 'cancelled-attempt',
          type: 'system',
          subtype: 'turn_attempt',
          daemonPromptId: 'cancelled',
        };
      const projected = buildSessionHistoryFromConversation({
        messages: canonical ? normalizeHostedTurnRecords(raw) : raw,
      }).apiHistory;
      const prefix = [
        { role: 'user', parts: [{ text: 'compressed summary' }] },
        { role: 'model', parts: [{ text: 'Understood.' }] },
      ];
      // 【補足】JSON.stringify → parse で往復させ、ディスクに保存されたスナップショットを読み戻した
      // 状態（Content に付いた非列挙のメタデータ等が落ちた状態）を再現している。【推測】
      // promptIds の先頭 2 件の null は、要約プレフィックス（summaryPrefixLength: 2）に Turn ID が無いことを表す。
      const snapshot: ChatRecord = JSON.parse(
        JSON.stringify({
          ...envelope,
          uuid: 'snapshot',
          type: 'system',
          subtype: 'chat_compression',
          systemPayload: {
            info: {
              compressionStatus: CompressionStatus.COMPRESSED,
              originalTokenCount: 100,
              newTokenCount: 10,
            },
            compressedHistory: [...prefix, ...projected],
            promptIds: [
              null,
              null,
              ...projected.map((entry) => getApiHistoryPromptId(entry) ?? null),
            ],
            summaryPrefixLength: 2,
          },
        }),
      );
      const records = [...raw, snapshot];
      const original = structuredClone(records);
      const excluded = new Set(['cancelled']);
      const normalized = normalizeHostedTurnRecords(records, excluded);
      const history = filterHostedTurnHistory(
        buildSessionHistoryFromConversation({
          messages: normalized.filter(
            (record) => !isExcludedHostedRecord(record, excluded),
          ),
        }).apiHistory,
        excluded,
      );
      expect(history.map((entry) => entry.parts?.[0].text)).toEqual(
        canonical
          ? ['compressed summary', 'Understood.', 'completed wake answer']
          : ['completed wake answer'],
      );
      expect(getApiHistoryPromptId(history.at(-1)!)).toBe('wake');
      expect(records).toEqual(original);
    },
  );
});
