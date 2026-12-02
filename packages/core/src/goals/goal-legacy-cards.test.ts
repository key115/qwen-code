/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { findRunningLegacyGoalCard } from './goal-legacy-cards.js';
import type { GoalRecoveryRecord } from './goal-persistence.js';

// 【補足】このファイルの役割: packages/core/src/goals/goal-legacy-cards.ts の findRunningLegacyGoalCard() の単体テスト。
// #7895 より前のビルドは、ゴールの状態を `/goal` スラッシュコマンドの結果レコード（slash_command）に
// 表示用カード（goal_status）として記録していた。この関数は、トランスクリプト（会話記録）を新しい方から見て
// 「まだ実行中（set / checking）のまま終わっている旧形式カード」を探す。結果はセッション一覧のラベルや
// ACP の履歴再生で表示用にのみ使われ、ランタイムがゴールを復元するわけではない。
// 検証の観点: 最新カードが終端なら無し、より新しい goal_state（新形式の状態記録）があれば無し、
// setAt は同じ実行の set カードからのみ引き継ぐ、不正なデータや未知の種類は読み飛ばす、など。

// 【補足】旧形式のゴールカード 1 枚を作るヘルパー（extra で iterations / setAt などを追加できる）。
function card(
  kind: string,
  condition: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { type: 'goal_status', kind, condition, ...extra };
}

// 【補足】カード群を outputHistoryItems に持つ `/goal` スラッシュコマンドのレコードを作るヘルパー。
// phase は 'result'（コマンド結果）が既定。'invocation'（コマンド呼び出し時）のレコードは関数側で無視される。
function cardRecord(
  uuid: string,
  cards: unknown[],
  phase: 'invocation' | 'result' = 'result',
): GoalRecoveryRecord {
  return {
    uuid,
    type: 'system',
    subtype: 'slash_command',
    systemPayload: {
      phase,
      rawCommand: '/goal',
      outputHistoryItems: cards,
    },
  };
}

// 【補足】新形式（v2）の goal_state レコードを作るヘルパー。中身（ここでは clear）に関係なく、
// これより古いカードは「履歴」扱いになることを検証するために使う。
function stateRecord(uuid: string): GoalRecoveryRecord {
  return {
    uuid,
    type: 'system',
    subtype: 'goal_state',
    systemPayload: { v: 2, cause: 'clear', snapshot: { goal: null } },
  };
}

describe('findRunningLegacyGoalCard', () => {
  // 【補足】ユーザーメッセージを挟んでいても、最新の実行中カード（checking, iterations: 3）の内容が返ること。
  it('returns the newest running card with its iteration count', () => {
    expect(
      findRunningLegacyGoalCard([
        cardRecord('r1', [card('set', 'ship it', { iterations: 0 })]),
        { uuid: 'u1', type: 'user' },
        cardRecord('r2', [card('checking', 'ship it', { iterations: 3 })]),
      ]),
    ).toEqual({ condition: 'ship it', iterations: 3 });
  });

  // 【補足】最新カードが終端種別（achieved / cleared / aborted / failed / paused）なら、実行は終わっているので undefined。
  it('returns nothing when the newest card ended the run', () => {
    for (const kind of ['achieved', 'cleared', 'aborted', 'failed', 'paused']) {
      expect(
        findRunningLegacyGoalCard([
          cardRecord('r1', [card('set', 'ship it')]),
          cardRecord('r2', [card(kind, 'ship it')]),
        ]),
      ).toBeUndefined();
    }
  });

  it('returns nothing once a goal_state record follows the card', () => {
    // A build that journals Goal state has decided the Goal since the card,
    // whatever that record holds; the card is history.
    //
    // 日本語
    // ゴール状態を記録するビルドが、カードより後にゴールの状態を確定しています。
    // 記録内容にかかわらず、カードは履歴になります。
    expect(
      findRunningLegacyGoalCard([
        cardRecord('r1', [card('set', 'ship it')]),
        stateRecord('s1'),
      ]),
    ).toBeUndefined();
  });

  // 【補足】逆に goal_state がカードより古い場合はカードの判断を妨げない。iterations が無いカードは 0 として返る。
  it('ignores a goal_state record older than the running card', () => {
    expect(
      findRunningLegacyGoalCard([
        stateRecord('s1'),
        cardRecord('r1', [card('set', 'ship it')]),
      ]),
    ).toEqual({ condition: 'ship it', iterations: 0 });
  });

  // 【補足】setAt（ゴール設定時刻）は set カードにしか書かれないため、同じ実行を開始した set カードまで遡って引き継ぐこと。
  it('carries setAt from the set card that opened the run', () => {
    expect(
      findRunningLegacyGoalCard([
        cardRecord('r1', [card('set', 'ship it', { setAt: 100 })]),
        cardRecord('r2', [card('checking', 'ship it', { iterations: 1 })]),
        cardRecord('r3', [card('checking', 'ship it', { iterations: 2 })]),
      ]),
    ).toEqual({ condition: 'ship it', iterations: 2, setAt: 100 });
  });

  // 【補足】別の実行（終端カードで区切られた前の実行、または条件文が異なる set カード）の setAt は借りないこと。
  // 実行の区切りは終端カードが無くても「条件文（condition）の違い」で判定する。
  it('does not borrow setAt from an earlier run', () => {
    expect(
      findRunningLegacyGoalCard([
        cardRecord('r1', [card('set', 'earlier', { setAt: 100 })]),
        cardRecord('r2', [card('achieved', 'earlier')]),
        cardRecord('r3', [card('checking', 'ship it', { iterations: 1 })]),
      ]),
    ).toEqual({ condition: 'ship it', iterations: 1 });
    expect(
      findRunningLegacyGoalCard([
        cardRecord('r1', [card('set', 'earlier', { setAt: 100 })]),
        cardRecord('r2', [card('checking', 'ship it', { iterations: 1 })]),
      ]),
    ).toEqual({ condition: 'ship it', iterations: 1 });
  });

  it('does not borrow setAt from across a goal_state record', () => {
    // The run the running card belongs to started after the journaled
    // transition; a same-condition set card before it is an earlier run.
    //
    // 日本語
    // 実行中のカードに対応する実行は、記録済みの状態遷移の後に始まりました。
    // それより前にある同じ条件の set カードは、以前の実行に属します。
    expect(
      findRunningLegacyGoalCard([
        cardRecord('r1', [card('set', 'ship it', { setAt: 100 })]),
        stateRecord('s1'),
        cardRecord('r2', [card('checking', 'ship it', { iterations: 1 })]),
      ]),
    ).toEqual({ condition: 'ship it', iterations: 1 });
  });

  // 【補足】1 レコードに複数カードがある場合、その中の最新（配列の末尾）を採用し、同じレコード内の set から setAt を引き継ぐこと。
  it('reads the newest card of a record that holds several', () => {
    expect(
      findRunningLegacyGoalCard([
        cardRecord('r1', [
          card('set', 'ship it', { setAt: 5 }),
          card('checking', 'ship it', { iterations: 4 }),
        ]),
      ]),
    ).toEqual({ condition: 'ship it', iterations: 4, setAt: 5 });
  });

  // 【補足】トランスクリプトはファイルなので壊れたデータも想定する。invocation フェーズのレコード、
  // outputHistoryItems が配列でないレコード、null や数値・condition の無いカード、system 以外のレコードは
  // すべて読み飛ばし、例外を投げずに有効な最新カード（r1 の set）を返すこと。
  it('skips invocation records, malformed entries and other record kinds', () => {
    expect(
      findRunningLegacyGoalCard([
        cardRecord('r1', [card('set', 'ship it')]),
        cardRecord('r2', [card('cleared', 'ship it')], 'invocation'),
        {
          uuid: 'r3',
          type: 'system',
          subtype: 'slash_command',
          systemPayload: { phase: 'result', outputHistoryItems: 'nope' },
        },
        cardRecord('r4', [null, 7, { type: 'goal_status', kind: 'set' }]),
        { uuid: 'u1', type: 'user', subtype: 'slash_command' },
      ]),
    ).toEqual({ condition: 'ship it', iterations: 0 });
  });

  it('skips a card of a kind no replay shows', () => {
    // The replay drops it, so the card before it is still the newest shown.
    //
    // 日本語
    // 履歴の再生でこのカードを省くため、その前のカードが表示される最新のカードです。
    expect(
      findRunningLegacyGoalCard([
        cardRecord('r1', [card('set', 'ship it')]),
        cardRecord('r2', [card('retired-kind', 'ship it')]),
      ]),
    ).toEqual({ condition: 'ship it', iterations: 0 });
  });

  // 【補足】条件文が空のカードも有効なカードとして扱うこと。空の cleared は前の実行を終わらせ、
  // 空の set は前のゴール A を復活させずに空文字の条件として返す（拒否するかは呼び出し側が決める）。
  it('lets a card with an empty condition still end the run before it', () => {
    expect(
      findRunningLegacyGoalCard([
        cardRecord('r1', [card('set', 'goal A')]),
        cardRecord('r2', [card('cleared', '')]),
      ]),
    ).toBeUndefined();
    // The newest card wins, so goal A must not come back; the empty
    // condition is reported as it is for the caller to refuse.
    //
    // 日本語
    // 最新のカードを優先するため、ゴール A を復活させてはいけません。
    // 空の条件はそのまま返し、呼び出し元が拒否できます。
    expect(
      findRunningLegacyGoalCard([
        cardRecord('r1', [card('set', 'goal A')]),
        cardRecord('r2', [card('set', '')]),
      ])?.condition,
    ).toBe('');
  });

  // 【補足】空のトランスクリプトやカードを含まないトランスクリプトでは undefined。
  it('returns nothing for a transcript with no card', () => {
    expect(findRunningLegacyGoalCard([])).toBeUndefined();
    expect(
      findRunningLegacyGoalCard([{ uuid: 'u1', type: 'user' }]),
    ).toBeUndefined();
  });
});
