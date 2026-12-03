/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Two sessions in one process must not share a scheduler, a wakeup timer, a
 * task store or a budget.
 *
 * That is the whole reason `CronManager` exists: this state used to be
 * module-level in `scheduler-manager.ts`, where a second session's
 * `ensureSchedulerStarted` was a no-op (so it never got a scheduler and its
 * durable tasks were filtered by the *first* session's id), its ScheduleWakeup
 * overwrote the first session's pending timer, and its teardown emptied a task
 * store both sessions were using.
 *
 * Each case below is one of those failures, asserted from the side that used to
 * lose.
 *
 * 日本語
 * 1 つのプロセス内の 2 つのセッションが、スケジューラー・wakeup タイマー・タスクストア・
 * 予算（budget）を共有してはならない。
 *
 * それこそが `CronManager` が存在する理由のすべてである。以前この状態は `scheduler-manager.ts` の
 * モジュールレベル変数（プロセス全体で 1 つ）にあった。そのため:
 *   - 2 つ目のセッションの `ensureSchedulerStarted` は何もしない（no-op）ので、そのセッションには
 *     スケジューラーが割り当てられず、永続タスク（durable task）は *最初の* セッションの ID で
 *     絞り込まれていた。
 *   - 2 つ目のセッションの ScheduleWakeup が、最初のセッションの保留中タイマーを上書きしていた。
 *   - 片方の後始末（teardown）が、両セッションが使っていたタスクストアを空にしていた。
 *
 * 以下の各ケースはそれらの不具合 1 つずつに対応し、以前「被害を受けていた側」から検証している。
 *
 * 【補足】このファイルの役割: cronManager.ts の CronManager（セッション単位で cron スケジューラー・
 * 動的ループの wakeup タイマー・セッション限定タスク・クレジット予算・ユーザー操作時刻を持つクラス）の
 * 「セッション間の分離」を中心に検証する。CronManager は packages/harness/core/src/config/config.ts の
 * getCronManager() でセッションごとに生成される。実スケジューラー（cron-scheduler.ts）と
 * 通知キュー（services/messageQueueManager.ts）はモックし、渡されたオプションや投入内容だけを見る。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CronTask } from './cron-tasks.js';
import type { CronSchedulerOptions } from './cron-scheduler.js';

// 【補足】vi.mock() のファクトリーはファイル先頭へ巻き上げ（hoist）られて import より先に実行される。
// そこから参照するモック関数も vi.hoisted() で同じく先に作っておく必要がある。
const { schedulerSpy, enqueueMock, emitFeedbackMock } = vi.hoisted(() => ({
  // Captures the options of every scheduler the runtimes build, so a case can
  // read back the filter and the isLoading predicate it was handed. Each call
  // gets its own start/stop spies so "which session stopped" is answerable.
  // 日本語: ランタイムが生成するすべてのスケジューラーのオプションを記録し、テストが渡された
  // filter や isLoading 述語を読み戻せるようにする。呼び出しごとに専用の start/stop スパイを返すので、
  // 「どのセッションが停止したか」を判別できる。
  schedulerSpy: vi.fn(
    (_options: import('./cron-scheduler.js').CronSchedulerOptions) => ({
      start: vi.fn(),
      stop: vi.fn(),
      getNextFireTime: vi.fn(() => null),
    }),
  ),
  enqueueMock: vi.fn(),
  emitFeedbackMock: vi.fn(),
}));

// 【補足】実スケジューラーの代わりに schedulerSpy を返す。タイマーやファイル監視は起動しない。
vi.mock('./cron-scheduler.js', () => ({
  createCronScheduler: schedulerSpy,
}));

// 【補足】`importOriginal` で本物のモジュールを読み込んで展開し、enqueuePendingNotification だけ
// モックに差し替える（部分モック）。cron 発火時にプロンプトがキューへ積まれる内容を観測するため。
vi.mock('../services/messageQueueManager.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/messageQueueManager.js')>()),
  enqueuePendingNotification: enqueueMock,
}));

// 【補足】coreEvents.emitFeedback（UI へのフィードバック通知）を無害なモックにする。
vi.mock('../utils/events.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/events.js')>()),
  coreEvents: { emitFeedback: emitFeedbackMock },
}));

import { CronManager } from './cronManager.js';
import {
  registerUserActivityClock,
  resetUserActivityClockForTest,
} from './user-activity-clock.js';

/**
 * A manager over a session id the test can rotate, which is how /resume, /clear
 * and fork present themselves: same Config, different session.
 *
 * 日本語
 * テストから切り替え可能なセッション ID を持つマネージャーを作る。/resume・/clear・fork は
 * 「Config は同じでセッションだけが変わる」という形で現れるので、それを再現するため。
 * 【補足】state.sessionId を後から書き換えると、getSessionId() が新しい値を返す。
 */
function makeManager(initialSessionId: string) {
  const state = { sessionId: initialSessionId };
  const manager = new CronManager({ getSessionId: () => state.sessionId });
  return { manager, state };
}

// 【補足】CronTask のテスト用ファクトリー。`Partial<CronTask>` は全プロパティを省略可能にした型で、
// 必要な項目だけ上書きできる。
function makeTask(overrides: Partial<CronTask> = {}): CronTask {
  return {
    id: 'task-1',
    cron: '*/5 * * * *',
    prompt: 'do something',
    createdAt: Date.now(),
    recurring: true,
    ...overrides,
  };
}

/** The options a given `createCronScheduler` call was handed. （`createCronScheduler` の N 回目の呼び出しに渡されたオプションを返す） */
function optionsFor(call: number): CronSchedulerOptions {
  return schedulerSpy.mock.calls[call]![0];
}

// 【補足】各テスト前にモックの呼び出し履歴を消す（実装は残す）。
beforeEach(() => {
  schedulerSpy.mockClear();
  enqueueMock.mockClear();
  emitFeedbackMock.mockClear();
});

// 【補足】フェイクタイマーを使ったテストの後に本物のタイマーへ戻す。
afterEach(() => {
  vi.useRealTimers();
});

// 【補足】スケジューラーがセッションごとに独立していることの検証。
describe('CronManager — per-session scheduler', () => {
  it('gives the second session a scheduler of its own', () => {
    const a = makeManager('ses-A').manager;
    const b = makeManager('ses-B').manager;

    a.ensureStarted();
    b.ensureStarted();

    // The shared `started` flag used to make the second call a no-op, which left
    // session B with no scheduler at all: nothing of its own ever fired, and the
    // only one running filtered on A's id.
    // 日本語: 共有の `started` フラグがあったため 2 回目の呼び出しが no-op になり、セッション B には
    // スケジューラーがまったく無かった。B 自身のタスクは一切発火せず、唯一動いていたスケジューラーは
    // A の ID で絞り込んでいた。
    expect(schedulerSpy).toHaveBeenCalledTimes(2);
    expect(a.isStarted()).toBe(true);
    expect(b.isStarted()).toBe(true);
  });

  // 【補足】同一セッション内では ensureStarted() を何度呼んでもスケジューラーは 1 つ（冪等）。
  it('stays idempotent within one session', () => {
    const { manager } = makeManager('ses-A');
    manager.ensureStarted();
    manager.ensureStarted();
    expect(schedulerSpy).toHaveBeenCalledTimes(1);
  });

  // 【補足】filter(task, isSessionTask) の第 2 引数はセッション限定タスクかどうか。永続タスクは
  // createdBySessionId が自セッションと一致するものだけを発火対象にする（他セッションのタスクを横取りしない）。
  it('filters durable tasks by the session that owns the manager', () => {
    const { manager } = makeManager('ses-A');
    manager.ensureStarted();

    const { filter } = optionsFor(0);
    expect(filter).toBeDefined();
    // Session-only tasks live in this manager's own store, so ownership does not
    // apply to them.
    // 日本語: セッション限定タスクはこのマネージャー自身のストアにあるので、所有権チェックは適用しない。
    expect(filter!(makeTask(), true)).toBe(true);
    expect(filter!(makeTask({ createdBySessionId: 'ses-A' }), false)).toBe(true);
    expect(filter!(makeTask({ createdBySessionId: 'ses-B' }), false)).toBe(false);
    // A legacy task with no owner is not silently adopted either.
    // 所有者のない旧形式（legacy）のタスクも、黙って引き取ったりはしない。
    expect(filter!(makeTask(), false)).toBe(false);
  });

  // 【補足】セッション ID が途中で変わっても、スケジューラーを作り直さずに新しい ID で絞り込むことの検証。
  it('follows a session rotation without restarting the scheduler', () => {
    const { manager, state } = makeManager('ses-A');
    manager.ensureStarted();
    const { filter } = optionsFor(0);

    expect(filter!(makeTask({ createdBySessionId: 'ses-A' }), false)).toBe(true);

    // /resume, /clear and fork change the session id under a live Config. The
    // gate reads it on every check, so a durable task created after the rotation
    // fires — the frozen-snapshot behaviour it replaced made those tasks
    // silently never fire.
    // 日本語: /resume・/clear・fork は生きている Config の下でセッション ID を変える。所有権の判定は
    // チェックのたびに ID を読むので、切り替え後に作られた永続タスクも発火する。以前の
    // 「起動時のスナップショットに固定する」実装では、そうしたタスクが黙って一度も発火しなかった。
    state.sessionId = 'ses-B';

    expect(filter!(makeTask({ createdBySessionId: 'ses-A' }), false)).toBe(false);
    expect(filter!(makeTask({ createdBySessionId: 'ses-B' }), false)).toBe(true);
    expect(schedulerSpy).toHaveBeenCalledTimes(1);
  });

  // 【補足】スケジューラーには自セッションのタスクストア（manager.tasks）を渡す。ただし dir 指定で
  // 別ワークスペースを監視する場合は、そのワークスペースのファイルだけを読むので sessionTasks を渡さない。
  it('hands the scheduler its own session task store, and none when dir is set', () => {
    const { manager } = makeManager('ses-A');
    manager.ensureStarted();
    expect(optionsFor(0).sessionTasks).toBe(manager.tasks);

    // Pointing the scheduler at somebody else's workspace means that
    // workspace's file is the only store it should read.
    // 日本語: スケジューラーを他人のワークスペースに向ける場合、そのワークスペースのファイルだけが
    // 読むべき唯一のストアになる。
    const other = makeManager('ses-B').manager;
    other.ensureStarted({ dir: '/elsewhere' });
    expect(optionsFor(1).sessionTasks).toBeUndefined();
    expect(optionsFor(1).dir).toBe('/elsewhere');
  });

  // 【補足】isLoading（モデルが応答生成中か）の提供関数は、起動時ではなく発火時に読まれることを検証。
  // 生成中に発火すると割り込みになるため、スケジューラーは発火前にこれを確認する【推測】。
  it('reads the isLoading provider at fire time, not at start time', () => {
    const { manager } = makeManager('ses-A');
    // The TUI installs its provider from an effect; CronCreate can start the
    // scheduler from a tool call before that effect runs. Capturing the provider
    // once at start meant a later registration was ignored for the whole process.
    // 日本語: TUI は自分の provider を effect（React の useEffect）から登録するが、CronCreate は
    // その effect が走る前にツール呼び出しからスケジューラーを起動しうる。起動時に provider を
    // 1 度だけ取り込む実装だと、後からの登録がプロセス終了まで無視されていた。
    manager.ensureStarted();

    let loading = true;
    manager.setIsLoadingProvider(() => loading);

    const { isLoading } = optionsFor(0);
    expect(isLoading()).toBe(true);
    loading = false;
    expect(isLoading()).toBe(false);
  });

  // 【補足】stop() は呼んだセッションのスケジューラーだけを止める。mock.results[i].value は
  // i 回目の呼び出しで schedulerSpy が返したオブジェクト（そのセッション専用の start/stop スパイ）。
  it('stops only the session that asked', () => {
    const a = makeManager('ses-A').manager;
    const b = makeManager('ses-B').manager;
    a.ensureStarted();
    b.ensureStarted();

    a.stop();

    expect(a.isStarted()).toBe(false);
    expect(b.isStarted()).toBe(true);
    expect(schedulerSpy.mock.results[0]!.value.stop).toHaveBeenCalledTimes(1);
    expect(schedulerSpy.mock.results[1]!.value.stop).not.toHaveBeenCalled();
  });
});

// 【補足】セッション限定（durable: false）タスクのストアがセッションごとに独立していることの検証。
describe('CronManager — per-session task store', () => {
  // 【補足】addTask(cron, prompt, recurring, durable) の第 4 引数 false = セッション限定（ファイルに保存しない）。
  it('keeps one session\'s non-durable tasks out of the other\'s list', async () => {
    const a = makeManager('ses-A').manager;
    const b = makeManager('ses-B').manager;

    await a.addTask('* * * * *', 'A only', true, false);

    expect(a.getSessionTasks()).toHaveLength(1);
    expect(a.getSessionTasks()[0]!.prompt).toBe('A only');
    expect(b.getSessionTasks()).toHaveLength(0);
  });

  it('clears only the session that ended', async () => {
    const a = makeManager('ses-A').manager;
    const b = makeManager('ses-B').manager;

    await a.addTask('* * * * *', 'A only', true, false);
    await b.addTask('* * * * *', 'B only', true, false);

    // One session's teardown used to empty the array both were reading.
    // 以前は、片方のセッションの後始末が両者が読んでいた配列を空にしていた。
    a.clearSessionTasks();

    expect(a.getSessionTasks()).toHaveLength(0);
    expect(b.getSessionTasks()).toHaveLength(1);
    expect(b.getSessionTasks()[0]!.prompt).toBe('B only');
  });

  // 【補足】永続タスクには所有セッション（owner fingerprint）が刻まれるが、セッション限定タスクには刻まれない。
  it('stamps the owning session on durable tasks and not on session-only ones', async () => {
    const { manager } = makeManager('ses-A');
    expect(manager.getOwnerFingerprint().sessionId).toBe('ses-A');

    // Session-only tasks never leave this process, so there is nobody to
    // protect them from and nothing to stamp.
    // 日本語: セッション限定タスクはこのプロセスから出ないので、守るべき相手がおらず、刻むものもない。
    await manager.addTask('* * * * *', 'volatile', true, false);
    expect(manager.getSessionTasks()[0]!.createdBySessionId).toBeUndefined();
  });
});

// 【補足】動的ループ（/loop）用の wakeup タイマーがセッションごとに独立していることの検証。
// フェイクタイマーで時刻を固定し、advanceTimersByTimeAsync で時間を進めて発火させる。
describe('CronManager — per-session wakeup timer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-20T10:00:00.000Z'));
  });

  // 【補足】scheduleWakeup(遅延ミリ秒, プロンプト) で一回限りのタイマーを張る。発火するとプロンプトが
  // 通知キューへ投入される（enqueueMock で観測）。
  it('does not let one session re-arm over another\'s pending wakeup', async () => {
    const a = makeManager('ses-A').manager;
    const b = makeManager('ses-B').manager;

    a.scheduleWakeup(120_000, 'loop A');
    b.scheduleWakeup(120_000, 'loop B');

    // Both survive: the shared `wakeupTimer` slot used to keep only the last
    // one armed, so the second session silently killed the first's loop.
    // 日本語: どちらも残る。共有の `wakeupTimer` スロットがあった頃は最後の 1 つしか有効にならず、
    // 2 つ目のセッションが最初のセッションのループを黙って殺していた。
    expect(a.getWakeupDetails()?.prompt).toBe('loop A');
    expect(b.getWakeupDetails()?.prompt).toBe('loop B');

    await vi.advanceTimersByTimeAsync(121_000);

    const prompts = enqueueMock.mock.calls.map(
      (c) => (c[0] as { prompt: string }).prompt,
    );
    expect(prompts.some((p) => p.includes('loop A'))).toBe(true);
    expect(prompts.some((p) => p.includes('loop B'))).toBe(true);
  });

  // 【補足】cancelWakeup() は呼んだセッションの wakeup だけを取り消す。
  it('cancels only the session that asked', () => {
    const a = makeManager('ses-A').manager;
    const b = makeManager('ses-B').manager;

    a.scheduleWakeup(120_000, 'loop A');
    b.scheduleWakeup(120_000, 'loop B');

    expect(b.cancelWakeup()).toBe(true);
    expect(b.getPendingWakeupTime()).toBeNull();
    expect(a.getPendingWakeupTime()).not.toBeNull();
  });

  // 【補足】一度も wakeup を張っていないセッションは null/false を返す（例外にしない）。
  it('reports no pending wakeup for a session that never armed one', () => {
    const { manager } = makeManager('ses-A');
    expect(manager.getPendingWakeupTime()).toBeNull();
    expect(manager.getWakeupDetails()).toBeNull();
    expect(manager.cancelWakeup()).toBe(false);
  });

  // 【補足】maxCredits（クレジット上限）と消費額はセッション内に閉じる。A が 8 消費しても B のループは残る。
  it('keeps the credit ceiling and the spend inside one session', () => {
    const a = makeManager('ses-A').manager;
    const b = makeManager('ses-B').manager;

    a.scheduleWakeup(120_000, 'loop A', undefined, { maxCredits: 10 });
    b.scheduleWakeup(120_000, 'loop B', undefined, { maxCredits: 10 });

    // One session's expensive turn used to charge the shared counter, spending
    // an allowance another session's user had set.
    // 日本語: 以前は、あるセッションの高コストなターンが共有カウンターに計上され、
    // 別セッションのユーザーが設定した予算を使い込んでいた。
    a.addWakeupCredits(8);

    expect(a.getWakeupDetails()?.prompt).toBe('loop A');
    expect(b.getWakeupDetails()?.prompt).toBe('loop B');
  });

  // 【補足】ループを取り消すと上限と消費額もリセットされる。次のループは 8 + 8 = 16 を使っても止まらない。
  it('releases the ceiling and the spend when the loop ends', () => {
    const { manager } = makeManager('ses-A');
    manager.scheduleWakeup(120_000, 'loop A', undefined, { maxCredits: 10 });
    manager.addWakeupCredits(8);

    manager.cancelWakeup();

    // The allowance belongs to the loop, not to the session: the next loop must
    // start unspent and uncapped rather than inheriting this one's.
    // 日本語: 予算はセッションではなくループに属する。次のループは、前のループの消費や上限を
    // 引き継がず、未消費・上限なしで始まらなければならない。
    manager.scheduleWakeup(120_000, 'loop A2');
    manager.addWakeupCredits(8);
    expect(manager.getWakeupDetails()?.prompt).toBe('loop A2');
  });

  // 【補足】遅延は cronManager.ts の WAKEUP_MIN_DELAY_MS（1 分）〜 WAKEUP_MAX_DELAY_MS（1 時間）に
  // 丸め込まれ（clamp）、丸めたかどうかが wasClamped で返る。
  it('clamps the delay to the configured bounds', () => {
    const { manager } = makeManager('ses-A');

    const tooSoon = manager.scheduleWakeup(1_000, 'loop');
    expect(tooSoon.wasClamped).toBe(true);
    expect(tooSoon.actualDelay).toBe(60_000);

    const tooLate = manager.scheduleWakeup(10 * 60 * 60 * 1000, 'loop');
    expect(tooLate.wasClamped).toBe(true);
    expect(tooLate.actualDelay).toBe(3_600_000);

    const justRight = manager.scheduleWakeup(300_000, 'loop');
    expect(justRight.wasClamped).toBe(false);
    expect(justRight.actualDelay).toBe(300_000);
  });
});

// 【補足】getLoopStatus()（ループの状態表示用）が自セッションの wakeup だけを報告することの検証。
describe('CronManager — loop status', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-20T10:00:00.000Z'));
  });

  it('reports only this session\'s pending wakeup', () => {
    const a = makeManager('ses-A').manager;
    const b = makeManager('ses-B').manager;

    const armed = a.scheduleWakeup(120_000, 'loop A');

    expect(a.getLoopStatus().pendingWakeup).toBe(true);
    expect(a.getLoopStatus().nextFireMs).toBe(armed.scheduledAt);
    expect(b.getLoopStatus().pendingWakeup).toBe(false);
    expect(b.getLoopStatus().nextFireMs).toBeNull();
  });
});

// 【補足】通知キューへ投入されるコマンドに、正しいセッション ID が付くことの検証。
describe('CronManager — notification ownership', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-20T10:00:00.000Z'));
  });

  /**
   * The command queue is one process-wide array, and `sessionId` is the only
   * thing telling a consumer whether a notification is theirs. Cron has four
   * enqueue sites, so each one is asserted separately: the defect this covers
   * was a site being missed, not a site being wrong.
   *
   * 日本語
   * コマンドキューはプロセス全体で 1 本の配列であり、通知が自分宛てかどうかを消費側が判断する
   * 手がかりは `sessionId` しかない。Cron には投入箇所が 4 つあるので、それぞれを個別に検証する。
   * ここで防ぐ不具合は「ある箇所が間違っていた」ことではなく「ある箇所で付け忘れていた」ことだから。
   * 【補足】4 箇所 = スケジューラーの発火（onFire / onFireTask）・予算切れ通知（onBudgetExhausted）・
   * wakeup の発火・wakeup の予算切れ通知。enqueued() は投入されたコマンドから prompt と sessionId を取り出す。
   */
  function enqueued(): Array<{
    prompt: string;
    sessionId: string | undefined;
  }> {
    return enqueueMock.mock.calls.map((call) => {
      const cmd = call[0] as { prompt: string; sessionId?: string };
      return { prompt: cmd.prompt, sessionId: cmd.sessionId };
    });
  }

  // 【補足】スケジューラーに渡した onFire コールバックを直接呼び、投入コマンドに 'ses-A' が付くことを確認。
  // advanceTimersByTimeAsync(0) で、投入までの非同期処理（Promise）を消化させている。
  it('stamps a scheduler fire with the session that owns the manager', async () => {
    const { manager } = makeManager('ses-A');
    manager.ensureStarted();

    optionsFor(0).onFire('recurring ping');
    await vi.advanceTimersByTimeAsync(0);

    expect(enqueued()).toEqual([
      { prompt: expect.stringContaining('recurring ping'), sessionId: 'ses-A' },
    ]);
  });

  // 【補足】customContext（タスクを作成したターンの識別情報。例: テナント）が発火時のコマンドに
  // 引き継がれることを確認。`?.()` は onFireTask が未定義なら呼ばないオプショナル呼び出し。
  it('carries the creating turn identity on a fired cron task', async () => {
    const { manager } = makeManager('ses-A');
    const customContext = Object.freeze({ tenant: 'alpha' });
    manager.ensureStarted();

    optionsFor(0).onFireTask?.(
      makeTask({ customContext, prompt: 'recurring ping' }),
    );
    await vi.advanceTimersByTimeAsync(0);

    expect(enqueueMock).toHaveBeenCalledWith(
      expect.objectContaining({ customContext }),
    );
  });

  // 【補足】maxTurns 到達などで予算切れになったときの通知にもセッション ID が付く。
  it('stamps the budget-exhausted notice the scheduler reports', () => {
    const { manager } = makeManager('ses-A');
    manager.ensureStarted();

    optionsFor(0).onBudgetExhausted!(makeTask(), {
      reason: 'max-turns',
      limit: 3,
      reached: 3,
    });

    expect(enqueued()).toEqual([
      { prompt: expect.stringContaining('stopped'), sessionId: 'ses-A' },
    ]);
  });

  // 【補足】2 セッションの wakeup 発火がそれぞれ自分の ID 付きで投入されることを確認。
  it('keeps two sessions\' wakeups addressable to their own session', async () => {
    const a = makeManager('ses-A').manager;
    const b = makeManager('ses-B').manager;

    a.scheduleWakeup(120_000, 'loop A');
    b.scheduleWakeup(120_000, 'loop B');
    await vi.advanceTimersByTimeAsync(121_000);

    // Unstamped, the two look identical to a consumer, so whichever session
    // drained first ran the other's loop tick — and under ACP, which requires an
    // exact match, neither was ever drained at all.
    // 日本語: ID が付いていないと、消費側からは 2 つが区別できない。そのため先にキューを取り出した
    // セッションが相手のループの tick を実行してしまい、完全一致を要求する ACP 経由では、
    // どちらも一度も取り出されなかった。
    expect(enqueued()).toEqual(
      expect.arrayContaining([
        { prompt: expect.stringContaining('loop A'), sessionId: 'ses-A' },
        { prompt: expect.stringContaining('loop B'), sessionId: 'ses-B' },
      ]),
    );
  });

  // 【補足】wakeup の第 5 引数 customContext も発火時のコマンドに引き継がれる。
  it('carries the creating turn identity on a wakeup fire', async () => {
    const { manager } = makeManager('ses-A');
    const customContext = Object.freeze({ tenant: 'alpha' });
    manager.scheduleWakeup(
      120_000,
      'loop A',
      undefined,
      undefined,
      customContext,
    );

    await vi.advanceTimersByTimeAsync(121_000);

    expect(enqueueMock).toHaveBeenCalledWith(
      expect.objectContaining({ customContext }),
    );
  });

  // 【補足】wakeup の予算（maxCredits 10）を使い切ると、次の発火ではプロンプトの代わりに
  // 「Loop stopped」通知が投入される。
  it('stamps the wakeup budget notice', async () => {
    const { manager } = makeManager('ses-A');
    manager.scheduleWakeup(120_000, 'loop A', undefined, { maxCredits: 10 });
    manager.addWakeupCredits(10);

    await vi.advanceTimersByTimeAsync(121_000);

    expect(enqueued()).toEqual([
      { prompt: expect.stringContaining('Loop stopped'), sessionId: 'ses-A' },
    ]);
  });

  // 【補足】セッション ID は投入時点の値を読む（ライブ）ので、ID が変わってもスケジューラーの再起動は不要。
  it('stamps the session live, so a rotation needs no scheduler restart', async () => {
    const { manager, state } = makeManager('ses-A');
    manager.ensureStarted();
    state.sessionId = 'ses-B';

    optionsFor(0).onFire('recurring ping');
    await vi.advanceTimersByTimeAsync(0);

    expect(enqueued()[0]!.sessionId).toBe('ses-B');
    expect(schedulerSpy).toHaveBeenCalledTimes(1);
  });
});

// 【補足】ユーザーの最終操作時刻（presence）からの経過時間（idle）の計算を検証。
// 誰も見ていないのに回り続けるループを見分ける指標として使われる。
describe('CronManager — user presence clock', () => {
  // The injected host clock is process-level by design — one keyboard per process,
  // not per conversation — so a test that registers one must clear it, or every
  // later test reads that host's presence.
  // 日本語: 注入されるホスト側の時計（host clock）は設計上プロセスレベル（1 プロセスに 1 つのキーボード、
  // 会話ごとではない）なので、それを登録したテストは必ず解除しないと、以降のテストすべてが
  // そのホストの presence を読んでしまう。
  afterEach(() => {
    resetUserActivityClockForTest();
  });

  // 【補足】一度もユーザー操作がなければ undefined（「不明」であって 0 ではない）。
  it('reports nothing before the first user prompt', () => {
    expect(makeManager('ses-A').manager.getUserIdleDurationMs()).toBeUndefined();
  });

  // 【補足】markUserActivity(時刻) からの経過を getUserIdleDurationMs(現在時刻) で求める。
  it('measures the gap since the last user prompt', () => {
    const { manager } = makeManager('ses-A');
    manager.markUserActivity(1_000);

    expect(manager.getUserIdleDurationMs(61_000)).toBe(60_000);
  });

  // 【補足】時計のずれなどで「現在」が最終操作より前でも、負の値ではなく 0 に丸める。
  it('never reports a negative idle time', () => {
    const { manager } = makeManager('ses-A');
    manager.markUserActivity(10_000);

    expect(manager.getUserIdleDurationMs(9_000)).toBe(0);
  });

  // 【補足】あるセッションでの入力は、別セッションのループの「見られている」証拠にならない。
  it("does not let one session's typing vouch for another's loop", () => {
    const a = makeManager('ses-A').manager;
    const b = makeManager('ses-B').manager;

    a.markUserActivity(1_000);

    // The whole reason the clock moved off the process: the field exists to
    // separate a loop someone is watching from one they forgot to stop, and a
    // shared timestamp answers that question using somebody else's session.
    // 日本語: 時計をプロセスから移した理由のすべてがこれ。このフィールドは「誰かが見ているループ」と
    // 「止め忘れたループ」を見分けるためにあり、共有のタイムスタンプでは別セッションの情報を使って
    // その問いに答えてしまう。
    expect(a.getUserIdleDurationMs(61_000)).toBe(60_000);
    expect(b.getUserIdleDurationMs(61_000)).toBeUndefined();
  });

  // 【補足】registerUserActivityClock（user-activity-clock.ts）でホスト（TUI 等）の時計が登録されていれば、
  // プロンプト送信時刻（submission clock）よりそちらを優先する。
  it('prefers a host clock over the submission clock', () => {
    const { manager } = makeManager('ses-A');
    manager.markUserActivity(1_000);
    registerUserActivityClock(() => 50_000);

    // 60s - 50s, not 60s - 1s: the host clock knows about interaction the
    // submission clock cannot see.
    // 日本語: 60 秒 - 1 秒ではなく 60 秒 - 50 秒。ホストの時計は、送信時刻の時計からは見えない
    // 操作（キー入力など）も知っているため。
    expect(manager.getUserIdleDurationMs(60_000)).toBe(10_000);
  });

  // 【補足】ホストの時計は全セッション共通（キーボードはセッションごとではないため）。
  it('shares one host clock across sessions, because a keyboard is not per session', () => {
    const a = makeManager('ses-A').manager;
    const b = makeManager('ses-B').manager;
    registerUserActivityClock(() => 50_000);

    expect(a.getUserIdleDurationMs(60_000)).toBe(10_000);
    expect(b.getUserIdleDurationMs(60_000)).toBe(10_000);
  });

  // 【補足】ホストの時計が無ければ送信時刻の時計にフォールバックする。
  it('falls back to the submission clock when no host registers one', () => {
    const { manager } = makeManager('ses-A');
    manager.markUserActivity(1_000);

    expect(manager.getUserIdleDurationMs(60_000)).toBe(59_000);
  });

  // 【補足】ホストの時計が undefined を返し、送信記録も無ければ undefined。
  it('reports nothing when the host clock has no answer either', () => {
    const { manager } = makeManager('ses-A');
    registerUserActivityClock(() => undefined);

    expect(manager.getUserIdleDurationMs(60_000)).toBeUndefined();
  });

  // 【補足】registerUserActivityClock(undefined) で登録解除すると、再び送信時刻の時計に戻る。
  it('falls back when the host clock is unregistered again', () => {
    const { manager } = makeManager('ses-A');
    manager.markUserActivity(1_000);
    registerUserActivityClock(() => 50_000);
    registerUserActivityClock(undefined);

    expect(manager.getUserIdleDurationMs(60_000)).toBe(59_000);
  });

  /**
   * The condition the agent loop uses to decide a turn counts as user activity.
   *
   * Kept as a table rather than in an agent-loop test because the whole defect was
   * that the condition looked reasonable in isolation: it tested
   * `taskTrigger === 'user_prompt'`, which is derived from
   * `skipInitialUserMessage` and therefore describes message plumbing rather than
   * presence. Production reported 234,344 TUI turns as `continue` and 182 as
   * `user_prompt`, so the gate opened on 0.07% of turns and the idle field was
   * null on every row in the warehouse.
   *
   * Claiming a pending fire is the direct test: a scheduled run always has one,
   * an interactive turn never does.
   *
   * 日本語
   * エージェントループが「このターンはユーザー操作に数える」と判断するための条件。
   *
   * エージェントループのテストではなく表形式でここに置いているのは、不具合の本質が
   * 「条件が単体で見ると妥当に見えた」ことにあったから。以前の条件は
   * `taskTrigger === 'user_prompt'` を見ていたが、これは `skipInitialUserMessage` から導かれる値で、
   * 「人がいるか」ではなくメッセージの受け渡し方を表していた。本番では TUI のターン 234,344 件が
   * `continue`、182 件が `user_prompt` と報告されており、条件が成立したのはターンの 0.07% だけで、
   * データウェアハウスの idle フィールドは全行 null だった。
   *
   * 保留中の発火を claim したかどうかが直接的な判定になる: スケジュール実行には必ず 1 つあり、
   * 対話的なターンには決して無い。
   * 【補足】この関数は cron-turn.ts の CronTurn.prepare() にある条件
   * （`!scheduled && !input.isSubagent && !input.isRemoteWorker`）と同じ形をテスト内で再現したもの。
   */
  const countsAsUserActivity = (turn: {
    claimedFires: number;
    isSubagent?: boolean;
    remoteWorker?: boolean;
  }): boolean =>
    turn.claimedFires === 0 &&
    turn.isSubagent !== true &&
    turn.remoteWorker !== true;

  it.each([
    ['an interactive turn', { claimedFires: 0 }, true],
    ['a scheduled fire', { claimedFires: 1 }, false],
    ['a turn that merged two fires', { claimedFires: 2 }, false],
    ['a subagent turn', { claimedFires: 0, isSubagent: true }, false],
    ['a remote-worker turn', { claimedFires: 0, remoteWorker: true }, false],
  ])('treats %s correctly', (_label, turn, expected) => {
    expect(countsAsUserActivity(turn)).toBe(expected);
  });
});
