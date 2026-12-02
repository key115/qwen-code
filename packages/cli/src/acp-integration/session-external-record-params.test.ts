/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: session-external-record-params.ts の
// parseSessionExternalRecordParams() の入力サイズ上限（size bounds）を検証する単体テスト。
// この関数は acpAgent.ts の拡張メソッド sessionExternalRecord（SERVE_CONTROL_EXT_METHODS）の
// ハンドラーから呼ばれ、外部（デーモン / 他エージェント）から送られる「外部レコード」
// （agent_mention = エージェントへの @メンション、agent_message = エージェントの返信）の
// パラメータを検証する。成功時は BridgeSessionExternalRecordRequest オブジェクト、
// 失敗時はエラーメッセージ文字列を返す（例外ではなく「オブジェクト | string」の戻り値）。
// 上限を設けるのは、巨大な入力でセッション記録やメモリを膨らませる攻撃・事故を防ぐため。
import { describe, expect, it } from 'vitest';
import {
  MAX_EXTERNAL_RECORD_DISPLAY_TEXT_LENGTH,
  MAX_EXTERNAL_RECORD_ID_LENGTH,
  MAX_EXTERNAL_RECORD_MENTION_IDS,
  MAX_EXTERNAL_RECORD_STEP_TITLE_LENGTH,
  MAX_EXTERNAL_RECORD_STEPS,
  MAX_EXTERNAL_RECORD_TEXT_LENGTH,
  parseSessionExternalRecordParams,
} from './session-external-record-params.js';

// 【補足】以下はテスト入力を作るファクトリー関数。mention() / message() は妥当な既定値に
// 引数 payload の項目を上書き（スプレッド構文 `...payload` で後勝ち）した外部レコードを返す。
// ids(n) は n 個の ID 配列、steps(n, title) は n 個の実行ステップ配列を作る。
const mention = (payload: Record<string, unknown>) => ({
  kind: 'agent_mention',
  recordKey: 'mention:client-1',
  modelText: '<agent_mention>hi</agent_mention>',
  payload: { displayText: '@claude hi', mentionedAgentIds: ['a1'], ...payload },
});

const message = (payload: Record<string, unknown>) => ({
  kind: 'agent_message',
  recordKey: 'run-1:result',
  modelText: '<agent_message from="claude">done</agent_message>',
  payload: {
    displayText: 'done',
    author: { agentId: 'a1', name: 'claude' },
    runId: 'run-1',
    status: 'completed',
    ...payload,
  },
});

const ids = (count: number) =>
  Array.from({ length: count }, (_, index) => `id-${index}`);
const steps = (count: number, title = 'Read file') =>
  Array.from({ length: count }, (_, index) => ({
    id: `step-${index}`,
    title,
    status: 'completed',
  }));

describe('parseSessionExternalRecordParams size bounds', () => {
  // 【補足】境界値テスト: 各上限ちょうどの値（ID 数、ステップ数、ステップタイトル長、表示テキスト長）は
  // 受理されることを検証する。上限を「超えたら拒否」と「ちょうどは許可」の両方を押さえて off-by-one を防ぐ。
  it('accepts lists at their caps', () => {
    for (const params of [
      mention({
        mentionedAgentIds: ids(MAX_EXTERNAL_RECORD_MENTION_IDS),
        mentionedSquadIds: ids(MAX_EXTERNAL_RECORD_MENTION_IDS),
      }),
      message({
        steps: steps(
          MAX_EXTERNAL_RECORD_STEPS,
          'x'.repeat(MAX_EXTERNAL_RECORD_STEP_TITLE_LENGTH),
        ),
      }),
      mention({ displayText: 'x'.repeat(MAX_EXTERNAL_RECORD_TEXT_LENGTH) }),
      message({
        displayText: 'x'.repeat(MAX_EXTERNAL_RECORD_DISPLAY_TEXT_LENGTH),
      }),
    ]) {
      expect(parseSessionExternalRecordParams(params)).toMatchObject({
        kind: params.kind,
      });
    }
  });

  it('accepts an agent reply as long as the daemon keeps one', () => {
    // The daemon keeps up to 262,144 characters of a run's output; a reply
    // that long must record rather than be refused.
    //
    // 日本語
    // デーモンは 1 回の実行（run）の出力を最大 262,144 文字まで保持する。
    // その長さの返信は拒否せず記録できなければならない。
    // 【補足】agent_message の displayText は、agent_mention 用の上限
    // （MAX_EXTERNAL_RECORD_TEXT_LENGTH = 65,536）より大きい専用上限を使うことを、
    // 65,536 + 1 文字でも受理されることで確認している。
    expect(MAX_EXTERNAL_RECORD_DISPLAY_TEXT_LENGTH).toBeGreaterThanOrEqual(
      262_144,
    );
    expect(
      parseSessionExternalRecordParams(
        message({
          displayText: 'x'.repeat(MAX_EXTERNAL_RECORD_TEXT_LENGTH + 1),
        }),
      ),
    ).toMatchObject({ kind: 'agent_message' });
  });

  // 【補足】上限超過や型不正の各ケースで、エラー文字列が問題のフィールド名
  // （payload.displayText など）を含む正規表現に一致することを検証する。
  // it.each の配列は [テスト名, 入力, 期待するエラーの正規表現] の組で、'rejects %s' の %s に名前が入る。
  // 'a malformed step' の status 'queued' は許可集合（running / completed / failed）に無いため拒否される。
  it.each([
    [
      'an overlong mention text',
      mention({ displayText: 'x'.repeat(MAX_EXTERNAL_RECORD_TEXT_LENGTH + 1) }),
      /payload\.displayText/,
    ],
    [
      'an overlong agent reply',
      message({
        displayText: 'x'.repeat(MAX_EXTERNAL_RECORD_DISPLAY_TEXT_LENGTH + 1),
      }),
      /payload\.displayText/,
    ],
    [
      'too many agent ids',
      mention({ mentionedAgentIds: ids(MAX_EXTERNAL_RECORD_MENTION_IDS + 1) }),
      /payload\.mentionedAgentIds/,
    ],
    [
      'an overlong agent id',
      mention({
        mentionedAgentIds: ['x'.repeat(MAX_EXTERNAL_RECORD_ID_LENGTH + 1)],
      }),
      /payload\.mentionedAgentIds/,
    ],
    [
      'too many squad ids',
      mention({ mentionedSquadIds: ids(MAX_EXTERNAL_RECORD_MENTION_IDS + 1) }),
      /payload\.mentionedSquadIds/,
    ],
    [
      'a non-string squad id',
      mention({ mentionedSquadIds: [42] }),
      /payload\.mentionedSquadIds/,
    ],
    [
      'too many steps',
      message({ steps: steps(MAX_EXTERNAL_RECORD_STEPS + 1) }),
      /payload\.steps/,
    ],
    [
      'an overlong step title',
      message({
        steps: steps(1, 'x'.repeat(MAX_EXTERNAL_RECORD_STEP_TITLE_LENGTH + 1)),
      }),
      /payload\.steps/,
    ],
    [
      'an overlong step id',
      message({
        steps: [
          {
            id: 'x'.repeat(MAX_EXTERNAL_RECORD_ID_LENGTH + 1),
            title: 'Read file',
            status: 'running',
          },
        ],
      }),
      /payload\.steps/,
    ],
    [
      'a malformed step',
      message({ steps: [{ id: 's1', title: 'Read file', status: 'queued' }] }),
      /payload\.steps/,
    ],
  ])('rejects %s', (_name, params, reason) => {
    expect(parseSessionExternalRecordParams(params)).toMatch(reason);
  });
});
