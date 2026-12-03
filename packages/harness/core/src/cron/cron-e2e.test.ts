/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * End-to-end tests for the cron pipeline: tool → cron-tasks → cron-scheduler
 * → cron manager → message queue.
 *
 * Mock surface (kept minimal and limited to environment seams):
 *   - chokidar:                 watcher is captured but does not touch fs.
 *   - messageQueueManager:      enqueuePendingNotification is replaced with a
 *                               spy so we can assert what would have been
 *                               injected into the conversation queue.
 *   - utils/events, runLogger:  silenced (noisy and irrelevant here).
 *
 * Real surface (NOT mocked):
 *   - cron-tasks (session-only path; no fs needed)
 *   - cron-scheduler (full check loop with fake timers)
 *   - CronManager (per-session lifecycle)
 *   - the three cron tools (CronCreate / CronDelete / CronList)
 *   - registerLoopSkill (skill body assertions for the /loop interval mapping)
 *
 * 日本語
 * cron パイプライン全体のエンドツーエンド（E2E）テスト: ツール → cron-tasks → cron-scheduler
 * → cron マネージャー → メッセージキュー。
 *
 * モックする範囲（最小限、実行環境との境目だけ）:
 *   - chokidar: 監視オブジェクトは捕捉するが、ファイルシステムには触れない。
 *   - messageQueueManager: enqueuePendingNotification を spy に置き換え、会話キューに
 *     何が投入されるはずだったかを検証できるようにする。
 *   - utils/events, runLogger: 出力を抑止する（うるさく、ここでは無関係なため）。
 *
 * 本物を使う範囲（モックしない）:
 *   - cron-tasks（セッション専用の経路。ファイルシステム不要）
 *   - cron-scheduler（偽タイマーで動くチェックループ全体）
 *   - CronManager（セッションごとのライフサイクル）
 *   - 3 つの cron ツール（CronCreate / CronDelete / CronList。モデルが Tool Calling で呼ぶツール）
 *   - registerLoopSkill（/loop の間隔 → cron 対応表に関するスキル本文の検証）
 *
 * 【補足】発火したタスクは「会話キューへの通知（task-notification）」として投入され、エージェントが手空きになったときに
 * 次のターンのプロンプトとして処理される。このテストはキュー投入までを検証する。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// Hoisted mock state — shared between the vi.mock factories and the test body.
// ---------------------------------------------------------------------------
// （巻き上げ（hoist）されたモックの状態。vi.mock の工場関数とテスト本体の間で共有する）

const { watcherCapture, enqueueMock, emitFeedbackMock } = vi.hoisted(() => ({
  watcherCapture: {
    changeHandler: null as null | (() => void),
    addHandler: null as null | (() => void),
    unlinkHandler: null as null | (() => void),
  },
  enqueueMock: vi.fn(),
  emitFeedbackMock: vi.fn(),
}));

// 【補足】chokidar.watch() のモック。登録されたハンドラーを watcherCapture に保存する（cron-integration.test.ts と同じ手法）。
vi.mock('chokidar', () => ({
  default: {
    watch: vi.fn(() => {
      const watcher: {
        on: (event: string, handler: () => void) => typeof watcher;
        close: () => Promise<void>;
      } = {
        on: vi.fn((event: string, handler: () => void) => {
          if (event === 'change') watcherCapture.changeHandler = handler;
          else if (event === 'add') watcherCapture.addHandler = handler;
          else if (event === 'unlink') watcherCapture.unlinkHandler = handler;
          return watcher;
        }),
        close: vi.fn().mockResolvedValue(undefined),
      };
      return watcher;
    }),
  },
}));

// 【補足】会話キューへの投入関数を spy にし、発火時に何が投入されたかを検証する。
vi.mock('../services/messageQueueManager.js', () => ({
  enqueuePendingNotification: enqueueMock,
}));

// 【補足】UI へのフィードバック通知とログ出力は、このテストでは関心外なので空の関数にする。
vi.mock('../utils/events.js', () => ({
  coreEvents: {
    emitFeedback: emitFeedbackMock,
  },
}));

vi.mock('../utils/runLogger.js', () => ({
  runLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

// ---------------------------------------------------------------------------
// Imports — must come after vi.mock above.
// ---------------------------------------------------------------------------
// （import 群。上の vi.mock より後に書く必要がある）
// 【補足】実際には vi.mock は巻き上げられるので順序に依存しないが、読み手に「モック後に読み込まれる」ことを明示する意図。【推測】

import { CronCreateTool } from '../tools/cron-create.js';
import { CronDeleteTool } from '../tools/cron-delete.js';
import { CronListTool } from '../tools/cron-list.js';
import { CronManager } from './cronManager.js';
import { registerLoopSkill } from '../skills/bundled/loop.js';
import type { CronCreateResultDisplay } from '../tools/tools.js';
import type { SkillDefinition } from '@qwen-code/resource';

/**
 * One real manager standing in for one real session.
 *
 * The tools no longer reach the scheduler through module-level functions, so
 * the seam is the Config they are built with. A real manager keeps this an
 * end-to-end test: create → schedule → fire → enqueue all run for real, and
 * only the queue, the feedback bus and the file watcher stay mocked.
 *
 * 日本語
 * 1 つの本物のセッションの代わりとなる、1 つの本物のマネージャー。
 *
 * ツールはもうモジュールレベルの関数経由でスケジューラにアクセスしないので、差し替えの境目は
 * ツールを作るときに渡す Config になる。本物のマネージャーを使うことで、これを E2E テストとして保てる:
 * 作成 → スケジュール → 発火 → キュー投入はすべて本物が動き、モックのままなのはキュー・フィードバック通知・
 * ファイル監視だけ。
 */
const cronManager = new CronManager({
  getSessionId: () => 'test-session',
});

/** Minimal Config stand-in: the cron tools only need the manager. （最小限の Config の代役。cron ツールが必要とするのはマネージャーだけ） */
const fakeConfig = {
  getSessionId: () => 'test-session',
  getProjectRoot: () => process.cwd(),
  getCronManager: () => cronManager,
// 【補足】`as unknown as import('../config/config.js').Config` は、必要なメソッドだけ持つオブジェクトを
// Config 型として扱うための二段キャスト。`import('...')` を型の位置で使うと、そのモジュールの型を直接参照できる。
} as unknown as import('../config/config.js').Config;

const clearSessionTasks = (): void => cronManager.clearSessionTasks();

// ---------------------------------------------------------------------------
// Helpers — same patterns used by cron-integration.test.ts.
// ---------------------------------------------------------------------------
// （ヘルパー。cron-integration.test.ts と同じパターン）

/**
 * Yield to libuv so real fs callbacks can complete even while
 * setInterval/setTimeout are mocked. setImmediate is intentionally left real
 * (see toFake list) so this loop actually drains.
 *
 * The leading `await import('chokidar')` works around vitest's fake-timer
 * interaction with the scheduler's dynamic chokidar import — forcing a fresh
 * resolution unblocks the scheduler's pending `await import()` inside enable().
 *
 * 日本語
 * libuv（Node.js のイベントループ）に制御を譲り、setInterval / setTimeout をモックしている間も
 * 実際のファイル I/O コールバックが完了できるようにする。setImmediate は意図的に本物のまま残している
 * （toFake の一覧を参照）ので、このループで実際に処理が流れる。
 *
 * 先頭の `await import('chokidar')` は、vitest の偽タイマーとスケジューラ内の chokidar 動的 import との
 * 相互作用への回避策。改めて解決させることで、enable() 内で保留中の `await import()` が進む。
 */
async function flushAsync(): Promise<void> {
  await import('chokidar');
  for (let i = 0; i < 60; i++) {
    await new Promise(resolve => setImmediate(resolve));
    await Promise.resolve();
  }
}

/**
 * Block until the scheduler's enable() finishes (it captures chokidar
 * handlers only after `await import()` and the lock acquisition resolve).
 *
 * 日本語
 * スケジューラの enable() が完了するまで待つ（chokidar のハンドラーは `await import()` とロック取得が
 * 完了した後にしか登録されない）。
 */
async function waitForSchedulerReady(): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (watcherCapture.changeHandler) {
      await flushAsync();
      return;
    }
    await import('chokidar');
    await new Promise(resolve => setImmediate(resolve));
    await Promise.resolve();
  }
  throw new Error('scheduler enable() did not complete in time');
}

/**
 * Advance the fake clock in 1s slices so every check-tick can flush its
 * fire-and-forget IO before the next tick lands.
 *
 * 日本語
 * 偽の時計を 1 秒刻みで進め、各チェック tick が投げっぱなし（fire-and-forget）の I/O を
 * 次の tick が来る前に流し切れるようにする。
 */
async function advanceChunked(totalMs: number): Promise<void> {
  let remaining = totalMs;
  while (remaining > 0) {
    const step = Math.min(remaining, 1000);
    await vi.advanceTimersByTimeAsync(step);
    await flushAsync();
    remaining -= step;
  }
}

function makeAbortSignal(): AbortSignal {
  return new AbortController().signal;
}

// ---------------------------------------------------------------------------
// Test lifecycle
// ---------------------------------------------------------------------------
// （テストのライフサイクル）

beforeEach(() => {
  // Reset mocks / hoisted capture between tests so cross-test bleed cannot
  // mask a failure.
  // （訳）テスト間でモックと巻き上げた捕捉状態をリセットし、前のテストの影響が失敗を覆い隠さないようにする。
  enqueueMock.mockClear();
  emitFeedbackMock.mockClear();
  watcherCapture.changeHandler = null;
  watcherCapture.addHandler = null;
  watcherCapture.unlinkHandler = null;

  // Drop any session tasks left behind by an earlier scenario. （前のシナリオで残ったセッションタスクを捨てる）
  clearSessionTasks();

  // Match cron-integration.test.ts: keep setImmediate real so libuv work
  // (hypothetical fs callbacks, etc.) can still drain between ticks.
  // （訳）cron-integration.test.ts に合わせ、setImmediate は本物のまま残して、libuv の処理
  // （想定されるファイル I/O のコールバックなど）が tick の間に流れるようにする。
  vi.useFakeTimers({
    toFake: [
      'setInterval',
      'clearInterval',
      'setTimeout',
      'clearTimeout',
      'Date',
    ],
  });
  // Anchored before a top-of-minute for a `* * * * *` cron — first match is
  // the next minute boundary.
  // （訳）`* * * * *` に対して「分の頭」より前の時刻に固定する。最初の一致は次の分の境目（10:01:00）になる。
  vi.setSystemTime(new Date('2026-05-20T10:00:30Z'));
});

afterEach(() => {
  // Reset this session's cron manager so the next test starts cleanly. （次のテストがきれいな状態で始まるよう、このセッションの cron マネージャーをリセットする）
  cronManager.stop();
  clearSessionTasks();
  vi.useRealTimers();
});

// ===========================================================================
// Scenario 1 — create → trigger → enqueue
// ===========================================================================
// （シナリオ 1: 作成 → 発火 → キュー投入）

describe('cron E2E', () => {
  describe('Scenario 1: create → trigger → enqueue', () => {
    it('drives a recurring task end-to-end into enqueuePendingNotification', async () => {
      // Step 1 — invoke the public CronCreate tool. This exercises:
      //   • addTask    (session-only because durable=false)
      //   • manager.ensureStarted (lazy per-session bring-up)
      //   • scheduler.start → enable → check timer
      // （訳）ステップ 1: 公開されている CronCreate ツールを呼ぶ。これで以下が動く:
      //   • addTask（durable=false なのでセッション専用）
      //   • manager.ensureStarted（セッションごとの遅延起動）
      //   • scheduler.start → enable → チェック用タイマー
      const createInv = new CronCreateTool(fakeConfig).build({
        cron: '* * * * *',
        prompt: 'recurring ping',
        recurring: true,
        durable: false,
      });
      const createResult = await createInv.execute(makeAbortSignal());
      expect(createResult.error).toBeUndefined();

      // Step 2 — wait for enable() to finish (chokidar handler captured). （ステップ 2: enable() の完了（chokidar ハンドラーの捕捉）を待つ）
      await waitForSchedulerReady();

      // Step 3 — advance ~40s so we cross the 10:01:00 boundary plus the
      // jitter cap (~6s) for `* * * * *` under DEFAULT_CRON_JITTER_CONFIG.
      // （訳）ステップ 3: 約 40 秒進め、10:01:00 の境目と、DEFAULT_CRON_JITTER_CONFIG 下での
      // `* * * * *` のジッター上限（約 6 秒）を越える。
      await advanceChunked(40_000);

      // Step 4 — assert the manager forwarded the fire to the message queue
      // with the dedicated commandMode the agent uses to recognize cron
      // injections.
      // （訳）ステップ 4: マネージャーが発火をメッセージキューに転送したことを確認する。その際、エージェントが
      // cron による投入だと見分けるための専用の commandMode（'task-notification'）が付いていること。
      // priority 'later' は、ユーザーの入力より後回しにする優先度。
      expect(enqueueMock).toHaveBeenCalled();
      const call = enqueueMock.mock.calls[0][0] as {
        prompt: string;
        commandMode: string;
        priority: string;
        sessionId: string | undefined;
      };
      // Fired prompts carry a "[Running scheduled task (...)]" timestamp prefix. （発火したプロンプトには "[Running scheduled task (...)]" という時刻付きの接頭辞が付く）
      expect(call.prompt).toMatch(/^\[Running scheduled task \(.+\)\]\nrecurring ping$/);
      expect(call.commandMode).toBe('task-notification');
      expect(call.priority).toBe('later');
      // Ownership stamp, so the fire is drained by this session and not by
      // whichever session happens to be idle.
      // （訳）所有者の刻印。これにより、この発火はたまたま手空きの別セッションではなく、このセッションが処理する。
      expect(call.sessionId).toBe('test-session');
    });
  });

  // =========================================================================
  // Scenario 2 — create → delete → no fire
  // =========================================================================
  // （シナリオ 2: 作成 → 削除 → 発火しない）

  describe('Scenario 2: create → delete → no fire', () => {
    it('does not enqueue after a task is deleted via CronDelete', async () => {
      // Step 1 — create. （ステップ 1: 作成）
      const createInv = new CronCreateTool(fakeConfig).build({
        cron: '* * * * *',
        prompt: 'doomed',
        recurring: true,
        durable: false,
      });
      const createResult = await createInv.execute(makeAbortSignal());
      const createDisplay = createResult.returnDisplay as CronCreateResultDisplay;
      expect(createDisplay.cronResultType).toBe('create');
      const id = createDisplay.id;

      await waitForSchedulerReady();

      // Sanity: CronList sees the new task before deletion. （確認: 削除前に CronList が新しいタスクを見られること）
      const listBefore = await new CronListTool(fakeConfig)
        .build({})
        .execute(makeAbortSignal());
      const listDisplayBefore = listBefore.returnDisplay as {
        cronResultType: string;
        jobs: Array<{ id: string }>;
      };
      expect(listDisplayBefore.jobs.some(j => j.id === id)).toBe(true);

      // Step 2 — delete via the CronDelete tool. （ステップ 2: CronDelete ツールで削除）
      const deleteInv = new CronDeleteTool(fakeConfig).build({ id });
      const deleteResult = await deleteInv.execute(makeAbortSignal());
      expect(deleteResult.error).toBeUndefined();
      expect(deleteResult.returnDisplay).toMatchObject({
        cronResultType: 'delete',
        id,
      });

      // CronList should now be empty. （この時点で CronList は空のはず）
      const listAfter = await new CronListTool(fakeConfig)
        .build({})
        .execute(makeAbortSignal());
      const listDisplayAfter = listAfter.returnDisplay as {
        cronResultType: string;
        jobs: Array<{ id: string }>;
      };
      expect(listDisplayAfter.jobs.some(j => j.id === id)).toBe(false);

      // Step 3 — advance well past the trigger boundary; nothing should fire. （ステップ 3: 発火時刻の境目を大きく越えて進める。何も発火しないはず）
      await advanceChunked(90_000);
      expect(enqueueMock).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // Scenario 3 — /loop skill: interval → cron mapping & "every" clause
  // =========================================================================
  // （シナリオ 3: /loop スキル。間隔 → cron 式の対応と「every」句の扱い）
  // 【補足】/loop は「5m run tests」のように間隔とプロンプトを渡して繰り返し実行させるスラッシュコマンド（スキル）。
  // スキル本文（getBody の戻り値）は LLM に渡すプロンプトのテンプレートで、モデルはそれを読んで CronCreate ツールを呼ぶ。

  describe('Scenario 3: /loop skill interval → cron mapping', () => {
    it('skill body documents the leading-token, every-clause, and cron table rules', async () => {
      // Capture whatever registerLoopSkill registers; the body is a prompt
      // template, so we assert its instructions to the LLM are well-formed.
      // （訳）registerLoopSkill が登録するものを捕捉する。本文はプロンプトのテンプレートなので、
      // LLM への指示が正しい形になっているかを検証する。
      const captured: SkillDefinition[] = [];
      const registrar = {
        registerBundledSkill: (skill: SkillDefinition) => {
          captured.push(skill);
        },
      };
      registerLoopSkill(registrar);

      expect(captured).toHaveLength(1);
      const skill = captured[0];
      expect(skill.name).toBe('loop');
      expect(skill.userInvocable).toBe(true);
      expect(typeof skill.getBody).toBe('function');

      const getBody = skill.getBody as (args: string) => Promise<string>;

      // Empty input → usage message (the skill's documented escape hatch). （空入力 → 使い方メッセージ（スキルが用意している逃げ道））
      const usage = await getBody('');
      expect(usage).toMatch(/Usage:\s*\/loop/);
      expect(usage).toContain('Ns, Nm, Nh, Nd');

      // Non-empty input → full prompt template. Parsing now happens in TS
      // (parseLoopArgs): the skill body receives the already-extracted
      // interval + prompt and only documents the interval → cron table.
      // （訳）空でない入力 → 完全なプロンプトテンプレート。解析は今は TS 側（parseLoopArgs）で行うので、
      // スキル本文は抽出済みの間隔とプロンプトを受け取り、間隔 → cron の対応表だけを記載する。
      const body = await getBody('5m run tests');

      // The pre-parsed interval and prompt are stated explicitly. （事前に解析された間隔とプロンプトが明示されている）
      expect(body).toContain('The interval is: `5m`');
      expect(body).toContain('The prompt is: `run tests`');

      // The interval → cron conversion table rows. （間隔 → cron 変換表の各行）
      expect(body).toContain('`*/N * * * *`'); // every N minutes row （N 分ごとの行）
      expect(body).toContain('`0 */N * * *`'); // every N hours row （N 時間ごとの行）
      expect(body).toContain('`0 0 */N * *`'); // every N days row （N 日ごとの行）

      // Trailing-every parsing is a TS-layer concern now — verify it end to
      // end: an "every" clause input must land in fixed mode with the clause
      // stripped from the prompt.
      // （訳）末尾の every 句の解析は今は TS 層の責務なので、E2E で確認する: 「every」句を含む入力は
      // 固定間隔モードになり、プロンプトからその句が取り除かれていなければならない。
      const everyBody = await getBody('check the deploy every 20m');
      expect(everyBody).toContain('The interval is: `20m`');
      expect(everyBody).toContain('The prompt is: `check the deploy`');

      // "every PR" is not a time expression — must fall through to dynamic mode. （"every PR" は時間表現ではないので、動的ペースモード（dynamic-pacing mode）にフォールスルーしなければならない）
      const dynamicBody = await getBody('check every PR');
      expect(dynamicBody).toContain('dynamic-pacing mode');
      expect(dynamicBody).toContain('check every PR');
    });
  });

  // =========================================================================
  // Scenario 4 — isLoading delays fire until the agent is idle
  // =========================================================================
  // （シナリオ 4: isLoading によりエージェントが手空きになるまで発火を遅らせる）

  describe('Scenario 4: isLoading delays fire', () => {
    it('suppresses enqueue while loading=true and resumes after the gate flips', async () => {
      // Step 1 — pre-start the scheduler with our gated isLoading. The tool's
      // own ensureStarted() call later is a no-op because this manager is
      // already started, so the provider installed here is the one it uses.
      // （訳）ステップ 1: 制御可能な isLoading を設定してスケジューラを先に起動しておく。後でツールが呼ぶ
      // ensureStarted() は、このマネージャーが既に起動済みなので何もしない。よってここで設定した提供関数が使われる。
      let loading = true;
      cronManager.setIsLoadingProvider(() => loading);
      cronManager.ensureStarted();

      // Step 2 — create the task. （ステップ 2: タスクを作成する）
      const inv = new CronCreateTool(fakeConfig).build({
        cron: '* * * * *',
        prompt: 'busy-prompt',
        recurring: true,
        durable: false,
      });
      const createResult = await inv.execute(makeAbortSignal());
      expect(createResult.error).toBeUndefined();

      await waitForSchedulerReady();

      // Step 3 — advance well past the first minute boundary while loading.
      // check() bails before any fire while isLoading() is true, so no
      // enqueue should land.
      // （訳）ステップ 3: 読み込み中のまま最初の分の境目を大きく越えて進める。isLoading() が true の間、
      // check() は発火前に抜けるので、キュー投入は起きないはず。
      await advanceChunked(60_000);
      expect(enqueueMock).not.toHaveBeenCalled();

      // Step 4 — flip the gate; the next tick observes loading=false and
      // fires (the task is by now well past its scheduled time).
      // （訳）ステップ 4: ゲートを切り替える。次の tick で loading=false を観測し、発火する
      // （この時点でタスクは予定時刻を大きく過ぎている）。
      loading = false;
      await advanceChunked(2_000);

      expect(enqueueMock).toHaveBeenCalled();
      const call = enqueueMock.mock.calls[0][0] as {
        prompt: string;
        commandMode: string;
      };
      // Fired prompts carry a "[Running scheduled task (...)]" timestamp prefix. （発火したプロンプトには "[Running scheduled task (...)]" という時刻付きの接頭辞が付く）
      expect(call.prompt).toMatch(/^\[Running scheduled task \(.+\)\]\nbusy-prompt$/);
      expect(call.commandMode).toBe('task-notification');
    });
  });
});
