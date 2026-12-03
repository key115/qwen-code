/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  GOAL_PAUSE_REASON_COMMAND,
  type GoalRecord,
} from '@qwen-code/sdk/daemon';
import { buildGoalControlRequest } from './goalControlRequest';

// 【補足】このファイルの役割: utils/goalControlRequest.ts の buildGoalControlRequest() の単体テスト。
// Goal（/goal で設定する自律目標）を作成・置換・編集・一時停止・再開・解除するとき、
// daemon（バックエンドプロセス）へ送る制御リクエストを組み立てる関数。
// 対象 Goal の `expectedGoalId` / `expectedRevision` を付けることで、楽観的排他制御
// （optimistic concurrency: 送信時点の版と daemon 側の版が違えば拒否される）を行う。
// メイン入力欄と分割ビューのペインの両方がこの関数を使うため、組み立て方の仕様をここで固定している。

// 【補足】エラーメッセージ文言は呼び出し元（UI の i18n 文言）から渡す設計なので、テストでは固定文字列を使う。
const errors = {
  emptyObjective: 'empty objective',
  goalUnavailable: 'goal unavailable',
};

const goal = (over: Partial<GoalRecord> = {}): GoalRecord => ({
  goalId: 'g1',
  revision: 3,
  objective: 'ship it',
  status: 'active',
  evidenceCursor: { recordId: null },
  turnCount: 0,
  activeTimeMs: 0,
  createdAt: 0,
  updatedAt: 0,
  ...over,
});

describe('buildGoalControlRequest', () => {
  it('names the reason on a pause', () => {
    // A pause with no reason clears `lastReason`, and the Web Shell card
    // renders that field -- so an unreasoned pause here blanks the line the
    // user is reading.
    //
    // 日本語
    // 理由なしで一時停止すると `lastReason` が消え、Web Shell の Goal カードはその項目を
    // 表示しているので、ユーザーが読んでいる行が空になってしまう。そのため理由を必ず付ける。
    expect(buildGoalControlRequest('pause', goal(), undefined, errors)).toEqual(
      {
        action: 'pause',
        reason: GOAL_PAUSE_REASON_COMMAND,
        expectedGoalId: 'g1',
        expectedRevision: 3,
      },
    );
  });

  it('sends no reason on resume or clear', () => {
    // The daemon's parser rejects any key beyond the three on these actions,
    // so a reason must never leak onto them.
    // （訳）daemon のパーサーはこれらの操作で 3 つ（action / expectedGoalId / expectedRevision）
    // 以外のキーを拒否するので、reason が紛れ込んではならない。
    // 【補足】`as const` は配列をリテラル型の読み取り専用タプルにする指定で、
    // action が string ではなく 'resume' | 'clear' 型として扱われる。
    for (const action of ['resume', 'clear'] as const) {
      const request = buildGoalControlRequest(
        action,
        goal(),
        undefined,
        errors,
      );
      expect(request).toEqual({
        action,
        expectedGoalId: 'g1',
        expectedRevision: 3,
      });
      expect('reason' in request).toBe(false);
    }
  });

  // 【補足】目標文（objective）を持つ create / replace / edit の組み立て結果を確認する。
  // create は既存 Goal がないので版情報を付けず、replace / edit は版情報を付ける。
  it('leaves the objective-bearing actions unchanged', () => {
    expect(buildGoalControlRequest('create', null, 'ship it', errors)).toEqual({
      action: 'create',
      objective: 'ship it',
    });
    expect(
      buildGoalControlRequest('replace', goal(), 'ship harder', errors),
    ).toEqual({
      action: 'replace',
      objective: 'ship harder',
      expectedGoalId: 'g1',
      expectedRevision: 3,
    });
    expect(buildGoalControlRequest('edit', goal(), 'refine', errors)).toEqual({
      action: 'edit',
      objective: 'refine',
      expectedGoalId: 'g1',
      expectedRevision: 3,
    });
  });

  // 【補足】前提を満たさない場合は例外を投げる: 対象 Goal がないのに pause、目標文なしで create。
  it('refuses an action that needs a goal it does not have', () => {
    expect(() =>
      buildGoalControlRequest('pause', null, undefined, errors),
    ).toThrow(errors.goalUnavailable);
    expect(() =>
      buildGoalControlRequest('create', null, undefined, errors),
    ).toThrow(errors.emptyObjective);
  });
});
