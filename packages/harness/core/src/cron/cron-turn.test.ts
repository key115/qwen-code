/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: cron-turn.ts の CronTurn（ターン開始・終了フックで Cron の
// 「発火の受け取り（claim）」「ユーザー操作の記録」「クレジット計上」を行うモジュール）のテスト。
//   - private メソッドを直接呼ばず、本物の QueryTurn（core/query-turn.ts）にフックモジュールとして
//     登録し、runStart()/runEnd() 経由でフックチェーンを動かして検証する。
//   - CronManager は 4 メソッドだけを持つモックで代用し、発火の保留キューだけは本物の
//     CronFireRegistry（cron-fire-registry.ts）を使う。マーカー数に応じた claim の挙動を本物で確かめるため。
//   - 大きく 2 グループ: 「準備（prepare = turn.run.start）」と「精算（settlement = turn.run.end）」。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryTurn } from '../core/query-turn.js';
import type { Terminal } from '../core/query-event.js';
import type { TurnRunStartInput, TurnRunEndInput } from '../core/turn-hooks.js';
import { cloneUsage } from '../protocol/provider/empty-usage.js';
import { CronFireRegistry } from './cron-fire-registry.js';
import { CronTurn } from './cron-turn.js';

// 【補足】Date.now の spy などを各テスト後に元へ戻し、モックの状態を初期化する。
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

// 【補足】スケジュール実行時にプロンプトへ埋め込まれるマーカー文字列。CronFireRegistry は
// プロンプト内の '[Running scheduled task (' の出現回数だけ保留中の発火を受け取る。
// 【補足】`Omit<T, 'a' | 'b'>` は T から指定プロパティを除いた型。turnId/agentId は QueryTurn が埋めるため除外。
const marker = '[Running scheduled task (fixture)]';
const input: Omit<TurnRunStartInput, 'turnId' | 'agentId'> = {
  taskId: 'query-task',
  promptText: 'hello',
  isSubagent: false,
  isWorkflow: false,
  isRemoteWorker: false,
  trigger: 'user_prompt',
};
// 【補足】ターンの終了情報（Terminal）のフィクスチャ。トークン使用量は計上テストでは直接使わないが、
// 型を満たし、recordTerminal() に渡すために用意している。
const terminal: Terminal = {
  reason: 'end_turn',
  numTurns: 2,
  durationMs: 50,
  usage: {
    ...cloneUsage(),
    input_tokens: 10,
    output_tokens: 3,
    cache_read_input_tokens: 7,
    cache_creation: {
      ephemeral_1h_input_tokens: 2,
      ephemeral_5m_input_tokens: 4,
    },
  },
};
// 【補足】turn.run.end に渡す完了情報。statistics.totalCredits = 4 が計上テストで分割される元のコスト。
const completion = {
  taskId: 'query-task',
  promptId: 'prompt',
  terminal,
  requestIndex: 5,
  model: 'final-model',
  statistics: {
    totalCredits: 4,
    totalOriginalCredits: 6,
    firstRequestCacheReadTokens: 7,
  },
};

// 【補足】戻り値の prepare は turn.run.start を実行して決まった trigger（発生源）を返し、
// finish は turn.run.end を実行する。`ConstructorParameters<typeof CronTurn>[0]` は
// CronTurn のコンストラクター第 1 引数（getCronManager 関数）の型を取り出すユーティリティ型。
/** Drives the real hook chain so the tests do not reach into private methods. （本物のフックチェーンを動かし、テストが private メソッドに直接触れずに済むようにする） */
function lifecycle(getManager: ConstructorParameters<typeof CronTurn>[0]) {
  const module = new CronTurn(getManager).turnHookModule;
  const turn = new QueryTurn({
    turnId: 'turn',
    sessionId: 'session',
    signal: new AbortController().signal,
    modules: [module],
  });
  return {
    turn,
    turnHookModule: module,
    prepare: (input: Omit<TurnRunStartInput, 'turnId' | 'agentId'>) =>
      turn.runStart(input).trigger,
    finish: (input: Omit<TurnRunEndInput, 'turnId' | 'agentId'>) =>
      turn.runEnd(input),
  };
}

// 【補足】各テストで使う一式を作るファクトリー。テストごとに新しい registry/manager を作るので
// テスト間で状態が漏れない。seed(id, wakeup) は「発火済みでプロンプト投入待ち」の発火を 1 件登録する。
// claimPendingFires はモックだが中身は本物の registry に委譲し、呼び出し回数だけ観測できるようにしている。
function fixture() {
  const registry = new CronFireRegistry();
  const manager = {
    claimPendingFires: vi.fn((text: string) =>
      registry.claimPendingFires(text),
    ),
    markUserActivity: vi.fn(),
    addTaskCredits: vi.fn().mockResolvedValue(undefined),
    addWakeupCredits: vi.fn(),
  };
  const getManager = vi.fn(() => manager);
  const cron = lifecycle(getManager);
  const { turn } = cron;
  const seed = (id = 'task', wakeup = false) =>
    registry.registerFire({ taskId: id, isWakeup: wakeup });
  return { registry, manager, getManager, cron, turn, seed };
}

// 【補足】ターン開始時（prepare）の振る舞い: 発生源（trigger）の決定と、ユーザー操作（presence）の記録。
describe('Cron turn preparation', () => {
  // 【補足】マネージャー取得・claim・activity 記録のどこで例外が起きても、握りつぶさず呼び出し元へ
  // そのまま伝播し、かつ再試行（replay）しないことを確認する。getManager の呼び出し回数で
  // 「どこまで処理が進んだか」を検証している（activity は claim 後に 2 回目の取得をするので 2）。
  it.each(['manager', 'claim', 'activity'] as const)(
    'preserves preparation failure from %s without replay',
    (source) => {
      const { cron, manager, getManager } = fixture();
      const failure = new Error(source);
      if (source === 'manager')
        getManager.mockImplementation(() => {
          throw failure;
        });
      else if (source === 'claim')
        manager.claimPendingFires.mockImplementation(() => {
          throw failure;
        });
      else
        manager.markUserActivity.mockImplementation(() => {
          throw failure;
        });
      expect(() => cron.prepare(input)).toThrow(failure);
      expect(getManager).toHaveBeenCalledTimes(source === 'activity' ? 2 : 1);
      expect(manager.claimPendingFires).toHaveBeenCalledTimes(
        source === 'manager' ? 0 : 1,
      );
    },
  );

  // 【補足】turn.start()（ターン開始イベント）だけでは claim も presence 記録も起きず、
  // フックの run.start（prepare）まで遅延されることを確認。発火は保留されたまま残る（pendingFireCount = 1）。
  it('does not claim or mark presence at turn.start before preparation', async () => {
    const { cron, turn, seed, registry, manager, getManager } = fixture();
    seed();
    await turn.start(marker);
    await turn.complete('abort');
    cron.finish(completion);
    expect(registry.pendingFireCount()).toBe(1);
    expect(getManager).not.toHaveBeenCalled();
    expect(manager.markUserActivity).not.toHaveBeenCalled();
  });

  // 【補足】入力の組み合わせごとの trigger と presence（markUserActivity の呼び出し回数）の表。
  // 優先順位は subagent → workflow → scheduled（claim できた）→ 入力の trigger。
  // presence は「claim なし・サブエージェントでない・リモートワーカーでない」ときだけ 1。
  // 例: workflow でも人間が起動したもの（scheduled: false）は presence 1。
  // `%j` は vitest の it.each で引数を JSON 形式でテスト名に埋め込む書式。
  it.each([
    {
      scheduled: false,
      child: false,
      workflow: false,
      remote: false,
      trigger: 'user_prompt',
      presence: 1,
    },
    {
      scheduled: true,
      child: false,
      workflow: false,
      remote: false,
      trigger: 'scheduled',
      presence: 0,
    },
    {
      scheduled: true,
      child: true,
      workflow: true,
      remote: false,
      trigger: 'subagent',
      presence: 0,
    },
    {
      scheduled: true,
      child: false,
      workflow: true,
      remote: false,
      trigger: 'workflow',
      presence: 0,
    },
    {
      scheduled: false,
      child: false,
      workflow: true,
      remote: false,
      trigger: 'workflow',
      presence: 1,
    },
    {
      scheduled: false,
      child: false,
      workflow: false,
      remote: true,
      trigger: 'user_prompt',
      presence: 0,
    },
    {
      scheduled: false,
      child: true,
      workflow: false,
      remote: false,
      trigger: 'subagent',
      presence: 0,
    },
  ])(
    'preserves source and presence for %j',
    ({ scheduled, child, workflow, remote, trigger, presence }) => {
      const { cron, seed, manager } = fixture();
      if (scheduled) seed();
      expect(
        cron.prepare({
          ...input,
          promptText: marker,
          isSubagent: child,
          isWorkflow: workflow,
          isRemoteWorker: remote,
        }),
      ).toBe(trigger);
      expect(manager.markUserActivity).toHaveBeenCalledTimes(presence);
    },
  );

  // 【補足】presence の判定はプロンプト上のマーカーや入力の trigger: 'scheduled' ではなく、
  // 実際に claim できた発火があるかで決まる。保留中の発火がなければ、マーカーがあっても人間操作扱い。
  it('uses actual claims, not prompt markers or explicit source labels, for presence', () => {
    const { cron, manager } = fixture();
    expect(
      cron.prepare({ ...input, promptText: marker, trigger: 'scheduled' }),
    ).toBe('scheduled');
    expect(manager.markUserActivity).toHaveBeenCalledOnce();
  });

  // 【補足】入力の trigger が未指定なら 'unknown'、'continuation'（継続ターン）ならそのまま保持される。
  it('preserves unknown and continuation sources', () => {
    expect(fixture().cron.prepare({ ...input, trigger: undefined })).toBe(
      'unknown',
    );
    expect(fixture().cron.prepare({ ...input, trigger: 'continuation' })).toBe(
      'continuation',
    );
  });

  // 【補足】(1) マーカー 1 個なら 2 件保留中でも 1 件だけ claim し、残りは保留のまま。
  // (2) マーカーのないプロンプトは何も claim しない。(3) fixture ごとの registry は独立しており、
  // セッションをまたいで発火を横取りしない。
  it('leaves unrelated and excess fires parked and isolates session registries', () => {
    const first = fixture();
    const second = fixture();
    first.seed('a');
    first.seed('b');
    second.seed('c');
    expect(second.cron.prepare(input)).toBe('user_prompt');
    expect(first.cron.prepare({ ...input, promptText: marker })).toBe(
      'scheduled',
    );
    expect(first.registry.pendingFireCount()).toBe(1);
    expect(second.registry.pendingFireCount()).toBe(1);
  });

  // 【補足】発火の有効期限（TTL、cron-fire-registry.ts の PENDING_FIRE_TTL_MS = 2 時間）切れの
  // 削除は turn.start ではなく prepare の時点で行われることを確認。Date.now を 3 時間進めるので
  // 期限切れになり、claim できず 'user_prompt' 扱い＋presence 記録となる。
  it('prunes expired fires at preparation time rather than turn.start', async () => {
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { cron, turn, seed, manager } = fixture();
    seed();
    await turn.start(marker);
    now += 3 * 60 * 60 * 1000;
    expect(cron.prepare({ ...input, promptText: marker })).toBe('user_prompt');
    expect(manager.markUserActivity).toHaveBeenCalledOnce();
  });
});

// 【補足】ターン終了時（finish）のクレジット精算の振る舞い。
describe('Cron turn settlement', () => {
  // 【補足】1 ターンにタスクと wakeup の 2 件が相乗りした場合、totalCredits 4 を 2 等分して
  // それぞれの予算枠（addTaskCredits / addWakeupCredits）に 2 ずつ計上する。
  it('splits the turn cost across a claimed task and a claimed wakeup', () => {
    const { cron, seed, manager } = fixture();
    seed('task');
    seed('wakeup', true);
    cron.prepare({ ...input, promptText: `${marker}\n${marker}` });
    cron.finish(completion);

    expect(manager.addWakeupCredits).toHaveBeenCalledExactlyOnceWith(2);
    expect(manager.addTaskCredits).toHaveBeenCalledExactlyOnceWith('task', 2);
  });

  // 【補足】クレジットが 0 以下なら何も計上しない（負の値で予算が増えるのを防ぐ）。
  it.each([0, -1])(
    'charges nothing when the turn reports no credits (%i)',
    (totalCredits) => {
      const { cron, seed, manager } = fixture();
      seed('task');
      cron.prepare({ ...input, promptText: marker });
      cron.finish({
        ...completion,
        statistics: { ...completion.statistics, totalCredits },
      });
      expect(manager.addTaskCredits).not.toHaveBeenCalled();
    },
  );

  // 【補足】計上は turn.run.end フック（finish）の中で同期的に行われ、turn.complete では
  // 二重計上されないことを確認する。
  it('charges synchronously at the run.end hook boundary, not at turn.complete', async () => {
    const { cron, turn, seed, manager } = fixture();
    seed('wakeup', true);
    await turn.start(marker);
    cron.prepare({ ...input, promptText: marker });
    turn.recordTerminal(terminal);
    expect(manager.addWakeupCredits).not.toHaveBeenCalled();
    cron.finish(completion);
    expect(manager.addWakeupCredits).toHaveBeenCalledExactlyOnceWith(4);
    await turn.complete('end_turn');
    expect(manager.addWakeupCredits).toHaveBeenCalledOnce();
  });

  // 【補足】addTaskCredits（非同期のファイル更新）は待たずに finish が即座に戻り、
  // その Promise が reject されても未処理の rejection にならない（catch で握りつぶされる）ことを確認。
  // `let reject!:` の `!` は「後で必ず代入される」と TS に伝える明確な代入アサーション。
  it('does not wait for asynchronous accounting and suppresses its rejection', async () => {
    const { cron, seed, manager } = fixture();
    seed();
    seed('wakeup', true);
    let reject!: (reason: Error) => void;
    manager.addTaskCredits.mockReturnValue(
      new Promise((_resolve, fail) => {
        reject = fail;
      }),
    );
    cron.prepare({ ...input, promptText: `${marker}\n${marker}` });
    expect(cron.finish(completion)).toBeUndefined();
    expect(manager.addWakeupCredits).toHaveBeenCalledExactlyOnceWith(2);
    reject(new Error('store failed'));
    await Promise.resolve();
  });

  // 【補足】CronManager が存在しない（cron 未使用のセッション）場合は何もせず、例外も出さない。
  it('does nothing when no manager is available', () => {
    const cron = lifecycle(() => undefined);
    expect(cron.prepare(input)).toBe('user_prompt');
    expect(cron.finish(completion)).toBeUndefined();
  });
});
