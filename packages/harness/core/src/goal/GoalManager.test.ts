/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GoalManager } from './GoalManager.js';
import type { GoalStorage } from './GoalStorage.js';
import { GoalStatus, validateObjective, validateMaxTurns } from './types.js';

// 【補足】このファイルの役割:
// - GoalManager.ts（/goal 機能の中核。セッションごとのゴールの作成・更新・一時停止・再開・消去と、
//   消費ターン数・経過時間・ターン上限の管理を行うクラス）の単体テスト。
// - GoalManager は Config.getGoalManager() 経由で、Stop フック（registerGoalHooks.ts）、
//   /goal スラッシュコマンド、モデル向けの UpdateGoal ツールなどから使われる。
// - 主な検証項目:
//   1. 変更スナップショット（change.before / after）が目的文を含まない凍結コピーであること
//   2. 同じ目的なら進捗を引き継ぎ、違う目的なら作り直す（置き換え）こと
//   3. ソフト上限（isOverTurnLimit）とハード上限（isOverHardTurnLimit = 安全装置）の判定
//   4. setGoalMaxTurns()（クエリ単位で設定される既定ターン上限）の適用範囲
//   5. 永続化（GoalStorage への save/delete/load）とセッション単位の分離
//   6. /goal resume 時に、使い切った予算を追加付与（grantFreshBudget）する条件
// - GoalStorage は下の createMockStorage() でメモリ上の偽物に差し替え、ファイル I/O を避けている。

// Mock coreEvents so event emissions don't cause side-effects in tests.
// coreEvents（UI などへ状態変化を通知するイベントバス）をモックし、テスト中のイベント発行が副作用を起こさないようにする。
// 【補足】vi.mock はファイル先頭に巻き上げ（hoist）られ、GoalManager.ts が import する events.js も差し替わる。
// emitGoalUpdated などが vi.fn() になるので、「どんな内容で通知したか」を後から検証できる。
vi.mock('../utils/events.js', () => ({
  coreEvents: {
    emitGoalUpdated: vi.fn(),
    emitGoalCleared: vi.fn(),
  },
}));

/**
 * Build a mock GoalStorage whose methods are Vitest spies backed by a real
 * in-memory value, mirroring the disk file. This keeps `refresh()` (which
 * re-reads persisted state before every mutation) behaving like production.
 *
 * 日本語
 * GoalStorage のモックを作る。各メソッドは Vitest のスパイ（呼び出し記録付き関数）だが、
 * 中身はディスク上のファイルを模したメモリ上の値で実際に動く。これにより、変更のたびに永続化済みの
 * 状態を読み直す `refresh()` が本番と同じように振る舞う。
 *
 * 【補足】戻り値には `_state` を付けて返すので、テストから保存内容を直接書き換えられる
 * （例: 外部でファイルが消された状況の再現）。Object.assign は既存オブジェクトにプロパティを追加する関数。
 * `ReturnType<GoalStorage['load']>` は「GoalStorage.load の戻り値の型（Goal | null）」、
 * NonNullable はそこから null を除いた型。
 */
function createMockStorage(
  initialGoal: ReturnType<GoalStorage['load']> = null,
) {
  const state = { stored: initialGoal };
  const storage = {
    save: vi.fn((goal: NonNullable<ReturnType<GoalStorage['load']>>) => {
      state.stored = { ...goal };
    }),
    load: vi.fn(() => state.stored),
    delete: vi.fn(() => {
      state.stored = null;
    }),
  } as unknown as GoalStorage;
  return Object.assign(storage, { _state: state });
}

describe('GoalManager', () => {
  let storage: GoalStorage;
  let manager: GoalManager;

  beforeEach(() => {
    storage = createMockStorage();
    manager = new GoalManager(storage, 'test-session');
  });

  // 【補足】setGoal / clearGoal などの戻り値 `{ value, change }` の change（変更前後のスナップショット）を検証する。
  // - スナップショットは目的文（objective）を含まない（機密になり得るユーザー入力を外部通知に載せないため）
  // - Object.freeze で凍結され、後でゴールが変わってもスナップショットは変わらない（切り離されたコピー）
  // - 何も変わらない操作（一時停止中の再 pause、ゴール無しでの clear）は change なしで `{ value: false }` を返す
  it('returns detached business snapshots, including clear and no-op results', async () => {
    const context = { triggerSource: 'slash_set' as const, reason: 'user' as const };
    const created = manager.setGoal(
      { objective: 'private objective' },
      context,
    );
    expect(created.change?.before).toBeNull();
    expect(created.change?.after?.status).toBe(GoalStatus.Active);
    expect(created.change?.after).not.toHaveProperty('objective');
    expect(Object.isFrozen(created.change?.after)).toBe(true);
    manager.setGoal({ status: GoalStatus.Paused });
    expect(created.change?.after?.status).toBe(GoalStatus.Active);
    expect(await manager.pauseForInterrupt()).toEqual({ value: false });
    const cleared = manager.clearGoal();
    expect(cleared.value).toBe(true);
    expect(cleared.change?.before?.id).toBe(created.value.id);
    expect(cleared.change?.before?.status).toBe(GoalStatus.Paused);
    expect(cleared.change?.after).toBeNull();
    expect(manager.clearGoal()).toEqual({ value: false });
  });

  // 【補足】describe 名（中国語）の訳: 「ユーザーによる再開時の、設定ターン数での予算付与」。
  // ユーザー操作（/goal resume や SDK からの resume）で再開したときだけ、設定上限ぶんのターン予算を追加する仕様を検証する。
  describe('用户恢复配置轮次', () => {
    // 【補足】it.each は同じテストを引数を変えて繰り返す（JUnit の @ParameterizedTest 相当）。%s に source が入る。
    // テスト名の訳: 「%s の再開は設定どおりに予算を追加し、再開を繰り返しても重ねて追加されず、再起動後も累積使用量を保持する」。
    // 手順:
    //   1. 上限 20 でゴールを作り 23 ターン消費 → 安全上限で一時停止
    //   2. resume を 2 回呼ぶ → 1 回目で maxTurns = 23 + 20 = 43、2 回目は既に Active なので追加されない
    //   3. GoalManager を作り直す（プロセス再起動の模擬）→ turnsUsed 23 / maxTurns 43 がストレージから復元される
    //   4. さらに 20 ターン消費して上限 43 に達し一時停止 → 再開で 43 + 20 = 63
    it.each(['slash_resume', 'sdk_resume'] as const)(
      '%s 恢复按配置续额，重复恢复不叠加且重启保留累计用量',
      async (source) => {
        manager.setGoalMaxTurns(20);
        manager.setGoal({ objective: '持续工作' });
        for (let turn = 0; turn < 23; turn++) manager.recordTurn();
        await manager.pauseForSafetyLimit();
        const before = manager.getGoal()!;
        const resume = async () => {
          await manager.activateAfterResume({
            grantFreshBudget: true,
            triggerSource: source,
            reason: 'user',
          });
        };
        await resume();
        await resume();
        expect(manager.getGoal()).toMatchObject({
          id: before.id,
          status: GoalStatus.Active,
          turnsUsed: 23,
          maxTurns: 43,
          creditsUsed: before.creditsUsed,
        });
        manager = new GoalManager(storage, 'test-session');
        manager.setGoalMaxTurns(20);
        expect(manager.getGoal()).toMatchObject({
          turnsUsed: 23,
          maxTurns: 43,
        });
        manager.recordTurn();
        expect(manager.isOverHardTurnLimit()).toBe(false);
        for (let turn = 0; turn < 19; turn++) manager.recordTurn();
        await manager.pauseForSafetyLimit();
        await resume();
        expect(manager.getGoal()).toMatchObject({
          turnsUsed: 43,
          maxTurns: 63,
        });
      },
    );

    // 【補足】テスト名の訳: 「明示的な再開は最新の設定値を使い、setGoal による有効化やモデル操作では予算を追加しない」。
    // - 予算が残っている（1/20）うちの再開では追加しない
    // - 予算を使い切った後に setGoal({ status: Active }) で戻しても追加しない（20/20 のまま）
    // - ユーザー再開（grantFreshBudget）では、その時点の設定値 10 を使って 20 + 10 = 30 になる
    it('显式恢复使用最新配置，setGoal 激活和模型均不续额', async () => {
      manager.setGoalMaxTurns(20);
      manager.setGoal({ objective: '持续工作' });
      manager.recordTurn();
      await manager.pauseForInterrupt();
      manager.setGoalMaxTurns(10);
      await manager.activateAfterResume({
        grantFreshBudget: true,
      });
      expect(manager.getGoal()).toMatchObject({ turnsUsed: 1, maxTurns: 20 });
      for (let turn = 0; turn < 19; turn++) manager.recordTurn();
      await manager.pauseForSafetyLimit();
      manager.setGoal({ status: GoalStatus.Active });
      expect(manager.getGoal()).toMatchObject({ turnsUsed: 20, maxTurns: 20 });
      await manager.pauseForSafetyLimit();
      await manager.activateAfterResume({
        grantFreshBudget: true,
      });
      expect(manager.getGoal()).toMatchObject({ turnsUsed: 20, maxTurns: 30 });
    });
  });

  // ── Basic operations ─────────────────────────────────────────────────
  // （訳）基本的な操作

  describe('basic operations', () => {
    it('setGoal creates a new goal and returns it', () => {
      const goal = manager.setGoal(
        { objective: 'Write unit tests' },
        { triggerSource: 'slash_set', reason: 'user' },
      ).value;
      expect(goal).toMatchObject({
        objective: 'Write unit tests',
        status: GoalStatus.Active,
        turnsUsed: 0,
        timeUsedSeconds: 0,
      });
      expect(goal.id).toBeDefined();
      expect(goal.createdAt).toBeGreaterThan(0);
    });

    // 【補足】作成時に渡した customContext（呼び出し側の任意の付帯情報）が、状態更新や目的の置き換えをしても
    // 引き継がれることを確認する。
    it('persists the creation-turn customContext across updates and replacement', () => {
      const customContext = Object.freeze({ tenant: 'alpha' });
      const goal = manager.setGoal({
        objective: 'Keep identity',
        customContext,
      }).value;
      expect(goal.customContext).toEqual(customContext);

      manager.setGoal({ status: GoalStatus.Paused });
      expect(manager.getGoal()?.customContext).toEqual(customContext);

      const replaced = manager.setGoal({ objective: 'New objective' }).value;
      expect(replaced.customContext).toEqual(customContext);
    });

    it('getGoal returns null when no goal exists', () => {
      expect(manager.getGoal()).toBeNull();
    });

    // 【補足】vi.useFakeTimers() で Date.now() やタイマーを偽の時計に置き換え、5 秒進めたら
    // 経過時間（timeUsedSeconds）がリアルタイムに 5 と計算されることを確認する。最後に useRealTimers で戻す。
    it('getGoal returns goal with real-time timeUsedSeconds', () => {
      vi.useFakeTimers();
      try {
        manager.setGoal({ objective: 'Timed goal' });
        // Advance 5 seconds
        // 5 秒進める
        vi.advanceTimersByTime(5000);
        const goal = manager.getGoal();
        expect(goal).not.toBeNull();
        expect(goal!.timeUsedSeconds).toBe(5);
      } finally {
        vi.useRealTimers();
      }
    });

  // 【補足】markBlocked はモデルが UpdateGoal ツールで「blocked（外部要因で進められない）」と報告したときの遷移。
  // Active のときだけ Blocked に変わり、それ以外（例: Paused）では何もしない。
  describe('markBlocked', () => {
    it('transitions an Active goal to Blocked', async () => {
      manager.setGoal({ objective: 'Blocked goal' });

        expect((await manager.markBlocked()).value).toBe(true);
        expect(manager.getGoal()!.status).toBe(GoalStatus.Blocked);
      });

    it('is a no-op when the goal is not active', async () => {
      manager.setGoal({ objective: 'Paused goal' });
      await manager.pauseForInterrupt();

        expect((await manager.markBlocked()).value).toBe(false);
        expect(manager.getGoal()!.status).toBe(GoalStatus.Paused);
      });
    });

    it('clearGoal clears the goal so getGoal returns null', () => {
      manager.setGoal({ objective: 'To be cleared' });

      expect(
        manager.clearGoal({
          reason: 'user',
          triggerSource: 'session_reset',
          cause: 'session_reset',
        }).value,
      ).toBe(true);
      expect(manager.getGoal()).toBeNull();
    });

    it('clearGoal returns false when no goal exists', () => {
      expect(manager.clearGoal().value).toBe(false);
    });
  });

  // ── Conditional update vs replacement ────────────────────────────────
  // （訳）条件付き更新と置き換えの違い
  // 【補足】setGoal は「同じ目的なら既存ゴールの更新」「違う目的なら新しいゴールへの置き換え」「目的省略なら状態だけ更新」
  // と振る舞いが変わる。置き換え時は進捗がリセットされ、既定上限 100 が適用される。

  describe('conditional update vs replacement', () => {
    it('same objective preserves turnsUsed and timeUsedSeconds', () => {
      vi.useFakeTimers();
      try {
        manager.setGoal({ objective: 'Build feature' });
        manager.recordTurn();
        manager.recordTurn();
        vi.advanceTimersByTime(3000);

        const updated = manager.setGoal({ objective: 'Build feature' }).value;
        expect(updated.turnsUsed).toBe(2);
        expect(updated.timeUsedSeconds).toBeGreaterThanOrEqual(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('different objective resets turnsUsed and timeUsedSeconds', () => {
      manager.setGoal({ objective: 'Old objective' });
      manager.recordTurn();

      const replaced = manager.setGoal({ objective: 'New objective' }).value;
      expect(replaced.turnsUsed).toBe(0);
      expect(replaced.timeUsedSeconds).toBe(0);
      expect(replaced.objective).toBe('New objective');
      expect(replaced.maxTurns).toBe(100);
    });

    it('omitting objective with status performs incremental update', () => {
      manager.setGoal({ objective: 'Keep me' });
      manager.recordTurn();

      const updated = manager.setGoal({ status: GoalStatus.Paused }).value;
      expect(updated.objective).toBe('Keep me');
      expect(updated.turnsUsed).toBe(1);
    });

    it('setGoal without objective and no existing goal throws', () => {
      expect(
        () => manager.setGoal({ status: GoalStatus.Active }).value,
      ).toThrow('An objective is required when creating a new goal.');
    });
  });

  // ── Status management ────────────────────────────────────────────────
  // （訳）状態の管理

  describe('status management', () => {
    it('setGoal with Paused status transitions to Paused', () => {
      manager.setGoal({ objective: 'Pausable' });
      const paused = manager.setGoal({ status: GoalStatus.Paused }).value;
      expect(paused.status).toBe(GoalStatus.Paused);
    });

    it('setGoal with Active status resumes from Paused', () => {
      manager.setGoal({ objective: 'Resumable' });
      manager.setGoal({ status: GoalStatus.Paused });
      const resumed = manager.setGoal({ status: GoalStatus.Active }).value;
      expect(resumed.status).toBe(GoalStatus.Active);
    });
  });

  // ── Turn limit ──────────────────────────────────────────────────────
  // （訳）ターン上限
  // 【補足】ここでいう「ソフト上限」は maxTurns に達したことを示すだけで、状態は Active のまま
  // （実際の停止はハード上限や Stop フック側で行う）。

  describe('turn limit', () => {
    it('recordTurn accumulates turnsUsed', () => {
      manager.setGoal({ objective: 'Counting turns' });
      manager.recordTurn();
      manager.recordTurn();
      manager.recordTurn();
      const goal = manager.getGoal();
      expect(goal!.turnsUsed).toBe(3);
    });

    // 【補足】ターンを記録するたびに GoalUpdated イベントが発行され、UI に最新の進捗（ターン数・経過秒数）が届くことを確認する。
    // vi.setSystemTime で偽の時計の現在時刻を直接設定し、12 秒後・30 秒後の値を検証している。
    // `await import(...)` は動的 import で、モック済みの coreEvents を取り出すため。
    it('emits GoalUpdated for every recorded turn with live progress', async () => {
      const { coreEvents } = await import('../utils/events.js');
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
        manager.setGoal({ objective: 'Reporting progress' });
        vi.mocked(coreEvents.emitGoalUpdated).mockClear();

        vi.setSystemTime(new Date('2026-01-01T00:00:12Z'));
        manager.recordTurn();
        vi.setSystemTime(new Date('2026-01-01T00:00:30Z'));
        manager.recordTurn();

        expect(coreEvents.emitGoalUpdated).toHaveBeenCalledTimes(2);
        expect(coreEvents.emitGoalUpdated).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({
            sessionId: 'test-session',
            goal: expect.objectContaining({
              status: GoalStatus.Active,
              turnsUsed: 1,
              timeUsedSeconds: 12,
            }),
          }),
        );
        expect(coreEvents.emitGoalUpdated).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({
            sessionId: 'test-session',
            goal: expect.objectContaining({
              status: GoalStatus.Active,
              turnsUsed: 2,
              timeUsedSeconds: 30,
            }),
          }),
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('stays Active when turnsUsed reaches maxTurns (soft limit)', () => {
      manager.setGoal({ objective: 'Limited goal', maxTurns: 3 });
      manager.recordTurn();
      manager.recordTurn();
      manager.recordTurn();
      const goal = manager.getGoal();
      expect(goal!.status).toBe(GoalStatus.Active);
      expect(goal!.turnsUsed).toBe(3);
    });

    it('isOverTurnLimit returns false when under limit', () => {
      manager.setGoal({ objective: 'Under limit', maxTurns: 5 });
      manager.recordTurn();
      expect(manager.isOverTurnLimit()).toBe(false);
    });

    it('isOverTurnLimit returns true when at limit', () => {
      manager.setGoal({ objective: 'At limit', maxTurns: 2 });
      manager.recordTurn();
      manager.recordTurn();
      expect(manager.isOverTurnLimit()).toBe(true);
    });

    it('persists and applies the default turn limit (100) when maxTurns is not given', () => {
      manager.setGoal({ objective: 'No explicit limit' });
      expect(manager.getGoal()!.maxTurns).toBe(100);
      expect(manager.hardTurnLimit()).toBe(100);
      manager.recordTurn();
      manager.recordTurn();
      expect(manager.isOverTurnLimit()).toBe(false);
    });

    // 【補足】setGoalMaxTurns()（クエリ／セッション設定から渡される既定のターン上限）は、既存のゴールには遡って適用されない。
    // 既存ゴールは変わらず、保存もイベント発行もされない。以降に作られるゴールにだけ 250 が使われ、
    // 明示的に maxTurns を渡した場合はそちら（300）が優先される。
    it('applies a query max-turn value only to goals created afterwards', async () => {
      const current = manager.setGoal({ objective: 'Current goal' }).value;
      manager.recordTurn();
      const before = manager.getGoal()!;
      const { coreEvents } = await import('../utils/events.js');
      vi.mocked(coreEvents.emitGoalUpdated).mockClear();

      vi.mocked(storage.save).mockClear();

      expect(manager.setGoalMaxTurns(250)).toBe(250);
      expect(manager.getGoal()).toMatchObject({
        id: current.id,
        maxTurns: before.maxTurns,
        turnsUsed: before.turnsUsed,
        updatedAt: before.updatedAt,
      });
      expect(storage.save).not.toHaveBeenCalled();
      expect(coreEvents.emitGoalUpdated).not.toHaveBeenCalled();

      manager.clearGoal();
      expect(manager.setGoal({ objective: 'Next goal' }).value.maxTurns).toBe(
        250,
      );
      expect(
        manager.setGoal({ objective: 'Explicit goal', maxTurns: 300 }).value
          .maxTurns,
      ).toBe(300);
    });

    // 【補足】目的の置き換え（新しいゴール扱い）では新しい既定値 240 を使うが、状態だけの更新では元の 12 を保つ。
    it('uses the query max-turn value for replacements but not incremental updates', () => {
      manager.setGoal({ objective: 'First goal', maxTurns: 12 });
      manager.setGoalMaxTurns(240);

      expect(
        manager.setGoal({ status: GoalStatus.Paused }).value.maxTurns,
      ).toBe(12);
      expect(
        manager.setGoal({ objective: 'Replacement goal' }).value.maxTurns,
      ).toBe(240);
    });

    // 【補足】不正な値（0、-1 以外の負数、小数、NaN、Infinity、安全な整数範囲外の 2^53）は例外になり、
    // 直前の有効値 220 が保たれる。null を渡すと既定値 100 に戻る。-1 だけは「無制限」として有効。
    it('resets to 100 and keeps the previous value after invalid updates', () => {
      manager.setGoalMaxTurns(220);
      for (const invalid of [0, -2, 1.5, Number.NaN, Infinity, 2 ** 53]) {
        expect(() => manager.setGoalMaxTurns(invalid)).toThrow(
          'Goal maxTurns must be a positive safe integer or -1',
        );
        expect(
          manager.setGoal({ objective: 'After invalid update' }).value.maxTurns,
        ).toBe(220);
        manager.clearGoal();
      }

      expect(manager.setGoalMaxTurns(null)).toBe(100);
      expect(manager.setGoal({ objective: 'After reset' }).value.maxTurns).toBe(
        100,
      );
    });

    it('does not record turns when goal is not Active', async () => {
      manager.setGoal({ objective: 'Paused goal' });
      manager.setGoal({ status: GoalStatus.Paused });
      const { coreEvents } = await import('../utils/events.js');
      vi.mocked(coreEvents.emitGoalUpdated).mockClear();
      manager.recordTurn();
      const goal = manager.getGoal();
      expect(goal!.turnsUsed).toBe(0);
      expect(coreEvents.emitGoalUpdated).not.toHaveBeenCalled();
    });
  });

  // ── Hard turn limit (safety circuit breaker) ─────────────────────────
  // （訳）ハードターン上限（安全のためのサーキットブレーカー）
  // 【補足】ハード上限に達すると Stop フックが pauseForSafetyLimit() でゴールを強制的に一時停止する。
  // モデルが完了を宣言しないまま無限にループしてトークンを使い続けるのを防ぐための仕組み。

  describe('hard turn limit', () => {
    it('equals maxTurns when maxTurns is set (no grace)', () => {
      manager.setGoal({ objective: 'Bounded goal', maxTurns: 5 });
      expect(manager.hardTurnLimit()).toBe(5);
    });

    it('isOverHardTurnLimit is false below the ceiling', () => {
      manager.setGoal({ objective: 'Bounded goal', maxTurns: 3 });
      // hard ceiling equals maxTurns (3); one turn recorded → still below
      // ハード上限は maxTurns と同じ 3。1 ターン記録しただけなのでまだ下回っている。
      manager.recordTurn();
      expect(manager.isOverHardTurnLimit()).toBe(false);
    });

    it('isOverHardTurnLimit trips once turnsUsed reaches the ceiling', () => {
      manager.setGoal({ objective: 'Bounded goal', maxTurns: 2 });
      // hard ceiling = maxTurns = 2
      // ハード上限 = maxTurns = 2
      manager.recordTurn();
      manager.recordTurn();
      expect(manager.isOverHardTurnLimit()).toBe(true);
    });

    // 【補足】setGoalMaxTurns(-1) で無制限にすると、150 ターン使ってもソフト・ハードどちらの上限にも達しない。
    it('never reaches the hard turn limit for an explicitly unlimited goal', () => {
      manager.setGoalMaxTurns(-1);
      manager.setGoal({ objective: 'Unbounded goal' });
      for (let turn = 0; turn < 150; turn++) manager.recordTurn();

      expect(manager.getGoal()).toMatchObject({
        maxTurns: -1,
        turnsUsed: 150,
      });
      expect(manager.isOverTurnLimit()).toBe(false);
      expect(manager.isOverHardTurnLimit()).toBe(false);
    });

    it('pauseForSafetyLimit force-pauses an owned active goal and emits event', async () => {
      const { coreEvents } = await import('../utils/events.js');
      manager.setGoal({ objective: 'Spinning goal' });

      const paused = (await manager.pauseForSafetyLimit()).value;

      expect(paused).toBe(true);
      expect(manager.getGoal()!.status).toBe(GoalStatus.Paused);
      expect(coreEvents.emitGoalUpdated).toHaveBeenCalledWith(
        expect.objectContaining({
          goal: expect.objectContaining({ status: GoalStatus.Paused }),
        }),
      );
    });

    it('pauseForSafetyLimit is a no-op when there is no active goal', async () => {
      expect((await manager.pauseForSafetyLimit()).value).toBe(false);
    });
  });

  // ── Persistence integration ──────────────────────────────────────────
  // （訳）永続化との連携

  describe('persistence integration', () => {
    it('setGoal calls storage.save', () => {
      manager.setGoal({ objective: 'Persist me' });
      expect(storage.save).toHaveBeenCalled();
    });

    it('clearGoal calls storage.delete', () => {
      manager.setGoal({ objective: 'Delete me' });
      manager.clearGoal();
      expect(storage.delete).toHaveBeenCalled();
    });

    // 【補足】コンストラクタで保存済みゴールを読み込むこと、読み込んだだけでは再保存（save）しないことを確認する。
    it('constructor restores goal from storage.load', () => {
      const persisted = {
        id: 'test-id',
        objective: 'Restored goal',
        status: GoalStatus.Active,
        maxTurns: 20,
        turnsUsed: 3,
        timeUsedSeconds: 10,
        createdAt: Date.now() - 60000,
        updatedAt: Date.now() - 30000,
      };
      const restoringStorage = createMockStorage(persisted);
      const restoringManager = new GoalManager(restoringStorage, 'test-session');

      const goal = restoringManager.getGoal();
      expect(goal).not.toBeNull();
      expect(goal!.objective).toBe('Restored goal');
      expect(goal!.turnsUsed).toBe(3);
      expect(goal!.maxTurns).toBe(20);
      expect(restoringManager.hardTurnLimit()).toBe(20);
      expect(restoringStorage.save).not.toHaveBeenCalled();
    });

    // 【補足】maxTurns を持たない古い形式（legacy）のゴールは、実効上限として新しい既定値 100 を使う。
    // ただしファイルは書き換えず、maxTurns は undefined のまま残す（後方互換）。
    it('uses the new default as the effective limit for a legacy goal without rewriting it', () => {
      const persisted = {
        id: 'legacy-id',
        objective: 'Legacy goal',
        status: GoalStatus.Active,
        turnsUsed: 99,
        timeUsedSeconds: 10,
        createdAt: Date.now() - 60_000,
        updatedAt: Date.now() - 30_000,
      };
      const restoringStorage = createMockStorage(persisted);
      const restoringManager = new GoalManager(restoringStorage, 'test-session');

      expect(restoringManager.getGoal()!.maxTurns).toBeUndefined();
      expect(restoringManager.hardTurnLimit()).toBe(100);
      expect(restoringStorage.save).not.toHaveBeenCalled();
    });
  });

  // ── Session-scoped goals ─────────────────────────────────────────────
  // （訳）セッション単位のゴール
  // 【補足】ゴールはセッション ID ごとに別ファイルに保存されるので、セッション間で取り合いや衝突が起きない設計。

  describe('session-scoped goals', () => {
    it('a resumed process of the same session picks up the goal and can mutate it directly', () => {
      // Session A creates a goal, then its process dies. A new process resumes
      // the SAME session (same goal file) — no take/claim step is needed.
      //
      // 日本語
      // セッション A がゴールを作った後にプロセスが終了する。新しいプロセスが「同じ」セッション
      // （同じゴールファイル）を再開する。所有権を取得（take/claim）する手順は不要。
      const persisted = {
        id: 'goal-from-prior-process',
        objective: 'Survived a Ctrl+C restart',
        status: GoalStatus.Paused,
        turnsUsed: 4,
        timeUsedSeconds: 30,
        createdAt: Date.now() - 60_000,
        updatedAt: Date.now() - 30_000,
      };
      const sameSessionStorage = createMockStorage(persisted);
      const resumedProcess = new GoalManager(sameSessionStorage, 'session-a');

      // The goal is immediately usable — clear works without any claiming.
      // ゴールはすぐに使える。所有権取得なしで clear も成功する。
      expect(resumedProcess.getGoal()!.objective).toBe(
        'Survived a Ctrl+C restart',
      );
      expect(resumedProcess.clearGoal().value).toBe(true);
    });

    it('two different sessions have fully isolated goals (separate storages)', () => {
      // Each session gets its own storage (its own file on disk), so goals can
      // never collide by construction.
      //
      // 日本語
      // セッションごとに専用のストレージ（ディスク上の専用ファイル）を持つので、構造上ゴールが衝突することはない。
      const storageA = createMockStorage();
      const storageB = createMockStorage();
      const sessionA = new GoalManager(storageA, 'session-a');
      const sessionB = new GoalManager(storageB, 'session-b');

      sessionA.setGoal({ objective: 'Goal of A' });
      expect(sessionB.getGoal()).toBeNull();

      sessionB.setGoal({ objective: 'Goal of B' });
      expect(sessionA.getGoal()!.objective).toBe('Goal of A');
      expect(sessionB.getGoal()!.objective).toBe('Goal of B');

      sessionB.clearGoal();
      expect(sessionA.getGoal()).not.toBeNull();
    });

    it('refresh picks up out-of-band deletion of the goal file', () => {
      const sharedStorage = createMockStorage();
      const mgr = new GoalManager(sharedStorage, 'session-a');
      mgr.setGoal({ objective: 'About to vanish' });

      // Simulate external cleanup of this session's goal file.
      // このセッションのゴールファイルが外部で削除された状況を模擬する。
      // 【補足】refresh() はストレージを読み直すので、メモリ上の古いゴールが残らないことを確認する。
      sharedStorage._state.stored = null;

      mgr.refresh();
      expect(mgr.getGoal()).toBeNull();
    });
  });

  // ── Badge status ─────────────────────────────────────────────────────
  // （訳）バッジ表示用の状態
  // 【補足】getBadgeStatus() は UI（ステータス行など）にゴールのバッジを出すための状態を返す。
  // Active / Paused は表示し、完了済みやゴール無しでは null（バッジ非表示）。

  describe('getBadgeStatus', () => {
    it('returns Active for an owned active goal', () => {
      manager.setGoal({ objective: 'Show badge' });
      expect(manager.getBadgeStatus()).toBe(GoalStatus.Active);
    });

    it('returns Paused for an owned paused goal (badge persists)', async () => {
      manager.setGoal({ objective: 'Pause badge' });
      await manager.pauseForInterrupt();
      expect(manager.getBadgeStatus()).toBe(GoalStatus.Paused);
    });

    it('returns null for a completed goal', () => {
      manager.setGoal({ objective: 'Done badge' });
      manager.setGoal({ status: GoalStatus.Complete });
      expect(manager.getBadgeStatus()).toBeNull();
    });

    it('returns null when no goal exists', () => {
      expect(manager.getBadgeStatus()).toBeNull();
    });
  });

  // ── Resume ──────────────────────────────────────────────────────────
  // （訳）再開の処理

  describe('activateAfterResume', () => {
    // A process restart re-loads this session's Paused goal; resuming just
    // reactivates it — no ownership transfer exists in the session-scoped
    // model.
    //
    // 日本語
    // プロセスを再起動すると、このセッションの一時停止中ゴールが読み込み直される。再開は単に再有効化するだけで、
    // セッション単位のモデルには所有権の移譲という概念は存在しない。
    it('reactivates a paused goal restored from a previous process', async () => {
      const persisted = {
        id: 'goal-from-prior-process',
        objective: 'Survived a Ctrl+C restart',
        status: GoalStatus.Paused,
        turnsUsed: 4,
        timeUsedSeconds: 30,
        createdAt: Date.now() - 60_000,
        updatedAt: Date.now() - 30_000,
      };
      const restoringStorage = createMockStorage(persisted);
      const resumedProcess = new GoalManager(restoringStorage, 'session-a');

      const activated = (await resumedProcess.activateAfterResume()).value;
      expect(activated).toBe(true);

      const goal = resumedProcess.getGoal();
      expect(goal!.status).toBe(GoalStatus.Active);
      expect(restoringStorage.save).toHaveBeenCalled();
    });

    it('is a no-op when there is no goal to resume', async () => {
      const activated = (await manager.activateAfterResume()).value;
      expect(activated).toBe(false);
    });

    // Regression: after a hard-turn-limit auto-pause, turnsUsed >= maxTurns.
    // Without a fresh budget the very next stop hook would trip the breaker
    // again, making /goal resume useless ("chain-tripping"). Only the
    // user-initiated resume path may grant the fresh budget.
    //
    // 日本語
    // 回帰テスト: ハード上限で自動一時停止した後は turnsUsed >= maxTurns になっている。
    // 新しい予算を与えないと、次の Stop フックで即座にブレーカーが再び作動し、/goal resume が無意味になる
    // （連鎖的な作動 "chain-tripping"）。新しい予算を付与してよいのは、ユーザーが起動した再開経路だけ。
    it('grants a fresh turn budget when the user resumes an exhausted goal', async () => {
      manager.setGoal({ objective: 'Long runner', maxTurns: 2 });
      manager.recordTurn();
      manager.recordTurn();
      expect(manager.isOverHardTurnLimit()).toBe(true);
      await manager.pauseForSafetyLimit();

      const activated = (
        await manager.activateAfterResume({
          grantFreshBudget: true,
        })
      ).value;
      expect(activated).toBe(true);

      const goal = manager.getGoal()!;
      // 2 used + DEFAULT_GOAL_MAX_TURNS (100) fresh budget
      // 使用済み 2 + 新しい予算として既定値 100 = 102
      expect(goal.maxTurns).toBe(102);
      expect(manager.isOverHardTurnLimit()).toBe(false);
    });

    // 【補足】使い切ったゴールを、設定が無制限（-1）の状態で再開すると、maxTurns も -1（無制限）になる。
    it('grants unlimited turns when an exhausted goal resumes under unlimited configuration', async () => {
      manager.setGoal({ objective: 'Long runner', maxTurns: 2 });
      manager.recordTurn();
      manager.recordTurn();
      await manager.pauseForSafetyLimit();
      manager.setGoalMaxTurns(-1);

      const activated = (
        await manager.activateAfterResume({
          grantFreshBudget: true,
        })
      ).value;

      expect(activated).toBe(true);
      expect(manager.getGoal()).toMatchObject({
        status: GoalStatus.Active,
        turnsUsed: 2,
        maxTurns: -1,
      });
      expect(manager.isOverHardTurnLimit()).toBe(false);
    });

    // 【補足】maxTurns 無しの legacy ゴールでも、実効上限 100 を使い切っていれば 100 + 100 = 200 が付与される。
    it('grants a fresh turn budget when the user resumes an exhausted legacy goal', async () => {
      const persisted = {
        id: 'legacy-id',
        objective: 'Legacy long runner',
        status: GoalStatus.Paused,
        turnsUsed: 100,
        timeUsedSeconds: 30,
        createdAt: Date.now() - 60_000,
        updatedAt: Date.now() - 30_000,
      };
      const restoringStorage = createMockStorage(persisted);
      const restoringManager = new GoalManager(
        restoringStorage,
        'test-session',
      );

      const activated = (
        await restoringManager.activateAfterResume({
          grantFreshBudget: true,
        })
      ).value;

      expect(activated).toBe(true);
      expect(restoringManager.getGoal()!.maxTurns).toBe(200);
      expect(restoringManager.isOverHardTurnLimit()).toBe(false);
    });

    // The agent-facing resume path (UpdateGoal "active") must never extend
    // the budget — the hard-limit breaker cannot be bypassed by the model.
    //
    // 日本語
    // エージェント（モデル）向けの再開経路（UpdateGoal で "active" にする）は決して予算を延長してはならない。
    // モデル自身がハード上限のブレーカーを迂回できないようにするため。
    it('does not extend the budget when resuming without grantFreshBudget', async () => {
      manager.setGoal({ objective: 'Long runner', maxTurns: 2 });
      manager.recordTurn();
      manager.recordTurn();
      await manager.pauseForSafetyLimit();

      const activated = (await manager.activateAfterResume()).value;
      expect(activated).toBe(true);
      expect(manager.getGoal()!.maxTurns).toBe(2);
      expect(manager.isOverHardTurnLimit()).toBe(true);
    });

    // 【補足】まだ予算が残っている（1/10）ときは、ユーザー再開でも延長しない。
    it('does not extend the budget when resuming with turns remaining', async () => {
      manager.setGoal({ objective: 'Paused early', maxTurns: 10 });
      manager.recordTurn();
      await manager.pauseForInterrupt();

      await manager.activateAfterResume({ grantFreshBudget: true });
      expect(manager.getGoal()!.maxTurns).toBe(10);
    });

    // Regression (feedback 75dbb1ca): UpdateGoal("blocked") halts the goal and
    // tells the user to revive it with /goal resume. activateAfterResume must
    // therefore accept a Blocked goal, not only a Paused one — otherwise the
    // goal is stuck in Blocked forever.
    //
    // 日本語
    // 回帰テスト（フィードバック 75dbb1ca）: UpdateGoal("blocked") はゴールを停止し、ユーザーに /goal resume で
    // 再開するよう案内する。よって activateAfterResume は Paused だけでなく Blocked のゴールも受け付ける必要がある。
    // そうしないとゴールが永遠に Blocked のまま抜け出せなくなる。
    it('reactivates a blocked goal so /goal resume can revive it', async () => {
      manager.setGoal({ objective: 'Blocked runner', maxTurns: 10 });
      manager.recordTurn();
      const blocked = (
        await manager.markBlocked({
          triggerSource: 'update_goal_tool',
          reason: 'blocked',
        })
      ).value;
      expect(blocked).toBe(true);
      expect(manager.getGoal()!.status).toBe(GoalStatus.Blocked);

      const activated = (
        await manager.activateAfterResume({
          grantFreshBudget: true,
          triggerSource: 'slash_resume',
          reason: 'user',
        })
      ).value;
      expect(activated).toBe(true);

      const goal = manager.getGoal()!;
      expect(goal.status).toBe(GoalStatus.Active);
      // Turns were not exhausted, so the budget must not be extended.
      // ターンを使い切っていないので、予算は延長されないはず。
      expect(goal.maxTurns).toBe(10);
      expect(storage.save).toHaveBeenCalled();
    });

    it('grants a fresh turn budget when resuming an exhausted blocked goal', async () => {
      manager.setGoal({ objective: 'Blocked long runner', maxTurns: 2 });
      manager.recordTurn();
      manager.recordTurn();
      await manager.markBlocked({
        triggerSource: 'update_goal_tool',
        reason: 'blocked',
      });

      const activated = (
        await manager.activateAfterResume({
          grantFreshBudget: true,
        })
      ).value;
      expect(activated).toBe(true);
      expect(manager.getGoal()!.maxTurns).toBe(102);
      expect(manager.isOverHardTurnLimit()).toBe(false);
    });

    // 【補足】完了済みゴールは再開できない（false を返し、状態も Complete のまま）。
    it('still refuses to resume a completed goal', async () => {
      manager.setGoal({ objective: 'Done' });
      manager.setGoal({ status: GoalStatus.Complete });

      const activated = (await manager.activateAfterResume()).value;
      expect(activated).toBe(false);
      expect(manager.getGoal()!.status).toBe(GoalStatus.Complete);
    });
  });

  // ── Safety-limit pause event reason ───────────────────────────────────
  // （訳）安全上限による一時停止イベントの理由
  // 【補足】UI 側が「ユーザーが止めた」のか「安全装置で止まった」のかを区別して表示できるよう、
  // イベントに reason: 'safety-limit' が付くことを確認する。

  describe('pauseForSafetyLimit event reason', () => {
    it('emits GoalUpdated with reason "safety-limit"', async () => {
      const { coreEvents } = await import('../utils/events.js');
      manager.setGoal({ objective: 'Runaway goal' });

      await manager.pauseForSafetyLimit();

      expect(coreEvents.emitGoalUpdated).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'safety-limit' }),
      );
    });

    // 【注意: 実装との差異】テスト名は「legacy ゴールの実効既定上限を報告する」だが、expect が 1 つも無く、
    // pauseForSafetyLimit() が例外を投げずに完了することしか確認していない。
    it('reports the effective default limit for a legacy goal', async () => {
      const persisted = {
        id: 'legacy-id',
        objective: 'Legacy runaway goal',
        status: GoalStatus.Active,
        turnsUsed: 100,
        timeUsedSeconds: 30,
        createdAt: Date.now() - 60_000,
        updatedAt: Date.now() - 30_000,
      };
      const restoringManager = new GoalManager(
        createMockStorage(persisted),
        'test-session',
      );

      await restoringManager.pauseForSafetyLimit();
    });
  });
});

// ── Validation function tests ────────────────────────────────────────────
// （訳）検証関数のテスト
// 【補足】types.ts の validateObjective（目的文が空や空白のみでないか）と
// validateMaxTurns（正の整数か。-1 の無制限はここでは扱っていない）を確認する。

describe('validateObjective', () => {
  it('throws on empty string', () => {
    expect(() => validateObjective('')).toThrow();
  });

  it('throws on whitespace-only string', () => {
    expect(() => validateObjective('   ')).toThrow();
  });

  it('does not throw on valid text', () => {
    expect(() => validateObjective('valid text')).not.toThrow();
  });
});

describe('validateMaxTurns', () => {
  it('throws on zero', () => {
    expect(() => validateMaxTurns(0)).toThrow();
  });

  it('throws on negative number', () => {
    expect(() => validateMaxTurns(-2)).toThrow();
  });

  it('throws on non-integer', () => {
    expect(() => validateMaxTurns(1.5)).toThrow();
  });

  it('does not throw on positive integer', () => {
    expect(() => validateMaxTurns(10)).not.toThrow();
  });
});
