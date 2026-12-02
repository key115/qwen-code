/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッション再開時に Goal（/goal で設定する長期目標）の状態を復元し、
// クライアントへ送る更新（goal_state / goal_status カード）を作る renderPreparedGoalUpdate()
// （./recovered-goal-update.ts）の単体テスト。本体は acpAgent.ts のセッション読み込み処理と
// session/Session.ts から呼ばれる。
// 主な検証観点:
// - 通常の復元では goal_state を 1 件送る／既に送った bootstrap と同じなら重複送信しない
// - 復元できない（GoalPersistenceUnavailableError）・旧形式の記録しか無い場合は、
//   履歴再生の末尾に残った「実行中」カードを打ち消す `cleared` カードを送る
// - 打ち消してはいけないケース（再開後に新しく設定した Goal、goal_state が後続する、部分再生）では送らない
import { describe, expect, it, vi } from 'vitest';
import {
  GoalPersistenceUnavailableError,
  type ChatRecord,
  type GoalRuntime,
  type GoalSnapshotV2,
} from '@qwen-code/qwen-code-core';
import {
  LEGACY_GOAL_REASON,
  renderPreparedGoalUpdate,
  UNREADABLE_GOAL_REASON,
} from './recovered-goal-update.js';

// 【補足】ランタイムが復元した Goal のスナップショット（v2 形式）のテスト用固定値。
// 'hidden-goal' は publicationKey（重複排除キー）に含まれることの確認にも使う。
const hiddenSnapshot: GoalSnapshotV2 = {
  v: 2,
  activity: 'idle',
  goal: {
    goalId: 'hidden-goal',
    revision: 1,
    objective: 'hidden objective',
    status: 'active',
    evidenceCursor: { recordId: 'hidden-record' },
    turnCount: 1,
    activeTimeMs: 10,
    tokensUsed: 0,
    createdAt: 1,
    updatedAt: 2,
  },
};

// 【補足】旧形式（Goal 状態をジャーナル記録する前のバージョン）のトランスクリプトに残る
// `/goal` スラッシュコマンド結果レコードを作るヘルパー。outputHistoryItems の
// goal_status（kind: 'set'）が「実行中の Goal カード」として再生される。
// `as unknown as ChatRecord` は部分的なオブジェクトを型に合わせるための二段キャスト。
function legacySetCard(condition: string, iterations: number): ChatRecord {
  return {
    uuid: `goal-${iterations}`,
    parentUuid: null,
    sessionId: 'session-1',
    timestamp: new Date(0).toISOString(),
    type: 'system' as const,
    subtype: 'slash_command',
    cwd: '/tmp',
    version: 'test',
    systemPayload: {
      phase: 'result',
      rawCommand: '/goal',
      outputHistoryItems: [
        { type: 'goal_status', kind: 'set', condition, iterations },
      ],
    },
  } as unknown as ChatRecord;
}

// 【補足】復元に成功した GoalRuntime のモック。getRecoveryCause が 'create' を返すので
// 「復元によって Goal が存在する」状態を表す。
function runtime(): GoalRuntime {
  return {
    getSnapshot: vi.fn(() => hiddenSnapshot),
    getRecoveryCause: vi.fn(() => 'create'),
  } as unknown as GoalRuntime;
}

describe('renderPreparedGoalUpdate', () => {
  // 【補足】通常の読み込み: 復元したスナップショットを goal_state として 1 件送り、重複排除キーを返す。
  it('renders the prepared runtime state for an ordinary load', async () => {
    const result = await renderPreparedGoalUpdate(async () => runtime());

    expect(result.publicationKey).toContain('hidden-goal');
    expect(result.updates).toEqual([
      expect.objectContaining({
        _meta: expect.objectContaining({ goalState: hiddenSnapshot }),
      }),
    ]);
  });

  // 【補足】hideRuntimeGoal=true（継承された履歴でランタイムの Goal を表に出さない場合）では
  // 更新を送らず、抑止した Goal ID（suppressedGoalId）だけ返すこと。
  it('does not duplicate the visible bootstrap for hidden-inherited history', async () => {
    const bootstrap = {
      goalStatus: { kind: 'set' as const, condition: 'visible objective' },
    };

    const result = await renderPreparedGoalUpdate(async () => runtime(), {
      hideRuntimeGoal: true,
      bootstrap,
    });

    expect(result.publicationKey).toContain('hidden-goal');
    expect(result.suppressedGoalId).toBe('hidden-goal');
    expect(result.updates).toEqual([]);
  });

  // 【補足】履歴再生側が既に同じ v2 の goalState を送っている（bootstrap が一致）なら二重送信しない。
  it('does not duplicate a v2 bootstrap that matches the runtime', async () => {
    const result = await renderPreparedGoalUpdate(async () => runtime(), {
      bootstrap: {
        goalStatus: { kind: 'set', condition: 'hidden objective' },
        goalState: hiddenSnapshot,
      },
    });

    expect(result.updates).toEqual([]);
  });

  // 【補足】bootstrap が旧形式（goalStatus のみで goalState が無い）なら、ランタイムの正しい状態を
  // 追加で送って補正する。
  it('appends the runtime correction after a legacy bootstrap', async () => {
    const result = await renderPreparedGoalUpdate(async () => runtime(), {
      bootstrap: {
        goalStatus: { kind: 'set', condition: 'hidden objective' },
      },
    });

    expect(result.updates).toEqual([
      expect.objectContaining({
        _meta: expect.objectContaining({ goalState: hiddenSnapshot }),
      }),
    ]);
  });

  // 【補足】ランタイム取得が GoalPersistenceUnavailableError で失敗（保存状態を読めない）した場合、
  // 画面に出ている bootstrap の Goal を kind: 'cleared' のカードで打ち消す。
  // condition / iterations / setAt は元カードの値を引き継ぐ。
  it('clears a visible legacy bootstrap when recovery is unavailable', async () => {
    const result = await renderPreparedGoalUpdate(
      async () => {
        throw new GoalPersistenceUnavailableError('unsupported record');
      },
      {
        bootstrap: {
          goalStatus: {
            kind: 'checking',
            condition: 'visible objective',
            iterations: 2,
            setAt: 123,
          },
        },
      },
    );

    expect(result.updates).toEqual([
      expect.objectContaining({
        _meta: {
          goalStatus: expect.objectContaining({
            kind: 'cleared',
            condition: 'visible objective',
            iterations: 2,
            setAt: 123,
          }),
        },
      }),
    ]);
  });

  // 【補足】bootstrap ではなく、再生したレコード（replayedRecords）中の旧形式 set カードを打ち消すケース。
  it('clears a replayed legacy Goal when recovery is unavailable', async () => {
    const result = await renderPreparedGoalUpdate(
      async () => {
        throw new GoalPersistenceUnavailableError('unsupported record');
      },
      {
        replayedRecords: [
          {
            uuid: 'goal-result',
            parentUuid: null,
            sessionId: 'session-1',
            timestamp: new Date(0).toISOString(),
            type: 'system',
            subtype: 'slash_command',
            cwd: '/tmp',
            version: 'test',
            systemPayload: {
              phase: 'result',
              rawCommand: '/goal',
              outputHistoryItems: [
                {
                  type: 'goal_status',
                  kind: 'set',
                  condition: 'replayed objective',
                  iterations: 3,
                  setAt: 456,
                },
              ],
            },
          },
        ],
      },
    );

    expect(result.updates).toEqual([
      expect.objectContaining({
        _meta: {
          goalStatus: expect.objectContaining({
            kind: 'cleared',
            condition: 'replayed objective',
            iterations: 3,
            setAt: 456,
          }),
        },
      }),
    ]);
  });

  it('sets the unreadable goal_state records aside when it looks for the running card', async () => {
    // Recovery is unavailable this way only when no goal_state record
    // parses. The replay skipped them all, so the card it ended on is the
    // pre-#7895 one before them, and that is the card to supersede.
    //
    // 日本語
    // この経路で復元不可になるのは、goal_state レコードが 1 件もパースできない場合だけ。
    // 再生処理はそれらをすべて読み飛ばしたので、最後に表示されたカードはそれより前にある
    // #7895 以前の形式のカードであり、打ち消すべきなのはそのカードである。
    // 【補足】v: 99 は未知のバージョン＝読めない goal_state レコードを表す。lastReason が
    // UNREADABLE_GOAL_REASON になることで「読めなかった」理由をユーザーに伝える。
    const unreadable = {
      uuid: 'state-1',
      parentUuid: null,
      sessionId: 'session-1',
      timestamp: new Date(0).toISOString(),
      type: 'system',
      subtype: 'goal_state',
      cwd: '/tmp',
      version: 'test',
      systemPayload: { v: 99 },
    } as unknown as ChatRecord;

    const result = await renderPreparedGoalUpdate(
      async () => {
        throw new GoalPersistenceUnavailableError('unsupported record');
      },
      { replayedRecords: [legacySetCard('older objective', 2), unreadable] },
    );

    expect(result.updates).toEqual([
      expect.objectContaining({
        _meta: {
          goalStatus: expect.objectContaining({
            kind: 'cleared',
            condition: 'older objective',
            iterations: 2,
            lastReason: UNREADABLE_GOAL_REASON,
          }),
        },
      }),
    ]);
  });

  it('clears a replayed legacy Goal that the runtime did not recover', async () => {
    // A transcript from before Goal state was journaled restores with no
    // Goal and no cause. Its newest card can still be a `set`, which the
    // replay showed as history; the trailing `cleared` card says nothing is
    // driving it.
    //
    // 日本語
    // Goal 状態がジャーナル記録される前のトランスクリプトは、Goal も復元原因（cause）も無い状態で復元される。
    // それでも最新カードが `set` のままのことがあり、再生ではそれが履歴として表示された。
    // 末尾に付ける `cleared` カードは「それを駆動しているものは何もない」ことを示す。
    // 【補足】このとき lastReason は LEGACY_GOAL_REASON で、読めない場合の理由とは別の値であることも確認する。
    const idle = {
      getSnapshot: vi.fn(() => ({ v: 2, activity: 'idle', goal: null })),
      getRecoveryCause: vi.fn(() => undefined),
    } as unknown as GoalRuntime;

    const result = await renderPreparedGoalUpdate(async () => idle, {
      replayedRecords: [legacySetCard('older objective', 2)],
    });

    expect(result.updates).toEqual([
      expect.objectContaining({
        _meta: {
          goalStatus: expect.objectContaining({
            kind: 'cleared',
            condition: 'older objective',
            iterations: 2,
            lastReason: LEGACY_GOAL_REASON,
          }),
        },
      }),
    ]);
    expect(LEGACY_GOAL_REASON).not.toBe(UNREADABLE_GOAL_REASON);
  });

  // 【補足】最新の旧形式カードが achieved（達成済み）など「実行中」でなければ、打ち消す必要がないので何も送らない。
  it('emits nothing when the runtime recovered no Goal and the replay holds no running legacy card', async () => {
    const idle = {
      getSnapshot: vi.fn(() => ({ v: 2, activity: 'idle', goal: null })),
      getRecoveryCause: vi.fn(() => undefined),
    } as unknown as GoalRuntime;

    const result = await renderPreparedGoalUpdate(async () => idle, {
      replayedRecords: [
        {
          ...legacySetCard('finished objective', 4),
          systemPayload: {
            phase: 'result',
            rawCommand: '/goal',
            outputHistoryItems: [
              {
                type: 'goal_status',
                kind: 'achieved',
                condition: 'finished objective',
              },
            ],
          },
        } as unknown as ChatRecord,
      ],
    });

    expect(result.updates).toEqual([]);
  });

  it('leaves a Goal set after the resume alone, whatever the legacy card says', async () => {
    // `getRecoveryCause` is only set by a restore, so a session that resumed
    // a legacy transcript and then ran `/goal set` has no cause and a live
    // Goal. The card must not be superseded, and the live Goal not cleared.
    //
    // 日本語
    // `getRecoveryCause` は復元時にしか設定されないので、旧形式トランスクリプトを再開した後に
    // `/goal set` を実行したセッションは、cause が無いのに稼働中の Goal を持つ。
    // この場合カードを打ち消してはならず、稼働中の Goal をクリアしてもならない。
    const live = {
      getSnapshot: vi.fn(() => hiddenSnapshot),
      getRecoveryCause: vi.fn(() => undefined),
    } as unknown as GoalRuntime;

    const result = await renderPreparedGoalUpdate(async () => live, {
      replayedRecords: [legacySetCard('older objective', 2)],
    });

    expect(result.updates).toEqual([]);
  });

  it('leaves a legacy card alone once a goal_state record follows it', async () => {
    // A journaling build decided the Goal after the card: here it cleared
    // one. The runtime drives nothing, the transcript says so, and the card
    // is history the replay already showed.
    //
    // 日本語
    // ジャーナル記録に対応したビルドが、カードの後で Goal の状態を確定させている（ここではクリアした）。
    // ランタイムは何も駆動しておらず、トランスクリプトもそう記録しているので、
    // そのカードは再生で既に表示された単なる履歴である（打ち消し不要）。
    const idle = {
      getSnapshot: vi.fn(() => ({ v: 2, activity: 'idle', goal: null })),
      getRecoveryCause: vi.fn(() => undefined),
    } as unknown as GoalRuntime;

    const result = await renderPreparedGoalUpdate(async () => idle, {
      replayedRecords: [
        legacySetCard('older objective', 2),
        {
          uuid: 'state-1',
          parentUuid: null,
          sessionId: 'session-1',
          timestamp: new Date(0).toISOString(),
          type: 'system',
          subtype: 'goal_state',
          cwd: '/tmp',
          version: 'test',
          systemPayload: {
            v: 2,
            cause: 'clear',
            snapshot: { v: 2, activity: 'idle', goal: null },
          },
        } as unknown as ChatRecord,
      ],
    });

    expect(result.updates).toEqual([]);
  });

  // 【補足】partialReplay=true（再生ページがトランスクリプト末尾まで達していない）では、
  // 打ち消し対象のカードがページに無い可能性があるので cleared カードは出さない。
  // 一方、ランタイムが復元した状態は従来どおり送る（2 つ目の呼び出しで 1 件送られることを確認）。
  it('does not supersede a legacy card behind a partial replay, but still publishes recovered state', async () => {
    const idle = {
      getSnapshot: vi.fn(() => ({ v: 2, activity: 'idle', goal: null })),
      getRecoveryCause: vi.fn(() => undefined),
    } as unknown as GoalRuntime;
    const withoutCard = await renderPreparedGoalUpdate(async () => idle, {
      replayedRecords: [legacySetCard('older objective', 2)],
      partialReplay: true,
    });
    expect(withoutCard.updates).toEqual([]);

    // Recovered state is the runtime's, not the page's: it publishes
    // whatever the page did.
    //
    // 日本語
    // 復元された状態はページではなくランタイムのものなので、ページがどうであれ送信される。
    const recovered = await renderPreparedGoalUpdate(async () => runtime(), {
      replayedRecords: [legacySetCard('older objective', 2)],
      partialReplay: true,
    });
    expect(recovered.updates).toHaveLength(1);
  });

  // 【補足】再生ページ内に Goal カードが無い（ページの外に押し出された）場合は、
  // bootstrap の Goal 情報を打ち消し対象として使うフォールバック。
  it('falls back to a page-out bootstrap when replay has no Goal card', async () => {
    const result = await renderPreparedGoalUpdate(
      async () => {
        throw new GoalPersistenceUnavailableError('unsupported record');
      },
      {
        replayedRecords: [
          {
            uuid: 'user-1',
            parentUuid: null,
            sessionId: 'session-1',
            timestamp: new Date(0).toISOString(),
            type: 'user',
            cwd: '/tmp',
            version: 'test',
            message: { role: 'user', parts: [{ text: 'continue' }] },
          },
        ],
        bootstrap: {
          goalStatus: {
            kind: 'set',
            condition: 'page-out objective',
            iterations: 1,
          },
        },
      },
    );

    expect(result.updates).toEqual([
      expect.objectContaining({
        _meta: {
          goalStatus: expect.objectContaining({
            kind: 'cleared',
            condition: 'page-out objective',
            iterations: 1,
          }),
        },
      }),
    ]);
  });

  // 【補足】GoalPersistenceUnavailableError 以外の想定外の例外は握りつぶさず呼び出し元へ伝播すること。
  it('propagates unexpected runtime failures', async () => {
    await expect(
      renderPreparedGoalUpdate(async () => {
        throw new Error('snapshot failed');
      }),
    ).rejects.toThrow('snapshot failed');
  });
});
