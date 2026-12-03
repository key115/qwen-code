/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Unit tests for the three cron tools (CronCreate / CronDelete / CronList).
 *
 * Strategy:
 *   - The tools reach the cron subsystem only through
 *     `config.getCronManager()`, so the seam is a fake Config carrying a fake
 *     manager. Nothing touches the real fs, and no scheduler or watcher is
 *     spun up.
 *   - Tools are exercised through their public Tool API (build → execute) so
 *     we cover param validation in addition to the invocation path.
 *
 * 日本語
 * 3 つの cron ツール（CronCreate / CronDelete / CronList）の単体テスト。
 *
 * 方針:
 *   - ツールが cron サブシステムに触れる経路は `config.getCronManager()` だけなので、
 *     偽の Config に偽のマネージャーを持たせ、そこを差し替え口（seam）にする。
 *     実ファイルシステムには一切触れず、スケジューラーやファイル監視（watcher）も起動しない。
 *   - ツールは公開 Tool API（build → execute）経由で動かすので、実行経路に加えて
 *     パラメータ検証（validateToolParams）もまとめてカバーできる。
 *
 * 【補足】このファイルの役割:
 *   - 対象は packages/harness/core/src/tools/cron-create.ts / cron-delete.ts / cron-list.ts。
 *     これらは LLM が Tool Calling で呼ぶ「定期実行ジョブ（cron ジョブ）」の作成・削除・一覧ツール。
 *   - 実際の永続化やタイマー起動は cronManager.ts 側の責務なので、ここではマネージャーを
 *     メモリ上の配列（taskStore）で代用し、「ツールがマネージャーをどう呼び、結果を
 *     どんな形（returnDisplay / llmContent / error）で返すか」という契約だけを検証する。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

import type { CronTask } from './cron-tasks.js';
// `CronTask` is referenced inside vi.hoisted; its erased import keeps the
// hoisted factory typed without forcing a runtime dependency cycle.
// （訳）`CronTask` は vi.hoisted の中で参照される。型だけの import は実行時に消える
// （erased）ため、実行時の循環依存を生まずに hoist されたファクトリーへ型を付けられる。
// 【補足】`import type` は型チェック専用の import で、コンパイル後の JS からは消える
// （Java にはない概念。実行時の依存関係を作らない）。

// ---------------------------------------------------------------------------
// Fake cron manager (hoisted so the fake Config below can reference it).
// ---------------------------------------------------------------------------
// 偽の cron マネージャー（下の偽 Config から参照できるよう hoist している）。
// 【補足】vi.hoisted() の中身はファイル内のどの import よりも先に評価される。
// 通常は vi.mock() のファクトリーから参照する値を用意するための仕組み。このファイルに vi.mock は無いが、
// 同じ書き方でモック一式を 1 か所で作り、分割代入（const { a, b } = ...）で取り出している。

const {
  taskStore,
  ensureStartedMock,
  addTaskMock,
  removeTasksMock,
  listTasksMock,
  fakeConfig,
} = vi.hoisted(() => {
  // Single shared task store so addTask / removeTasks / listTasks reflect each
  // other across calls (mirroring real semantics).
  // addTask / removeTasks / listTasks の結果が呼び出しをまたいで互いに反映されるよう、
  // タスクストアを 1 つだけ共有する（本物のマネージャーと同じ振る舞いを再現するため）。
  // 【補足】recurring/durable の扱いは本物の CronTask の表現に合わせている:
  // recurring は true のときだけプロパティを付け、durable は false のときだけ `durable: false` を付ける。
  const taskStore: CronTask[] = [];
  const ensureStartedMock = vi.fn();
  const addTaskMock = vi.fn(
    async (
      cron: string,
      prompt: string,
      recurring: boolean,
      durable: boolean,
    ) => {
      const id = `id-${taskStore.length + 1}`;
      taskStore.push({
        id,
        cron,
        prompt,
        createdAt: Date.now(),
        ...(recurring ? { recurring: true } : {}),
        ...(durable ? {} : { durable: false }),
      });
      return id;
    },
  );
  const removeTasksMock = vi.fn(async (ids: string[]) => {
    for (const id of ids) {
      const idx = taskStore.findIndex((t) => t.id === id);
      if (idx >= 0) taskStore.splice(idx, 1);
    }
  });
  const listTasksMock = vi.fn(async () => taskStore.slice());

  const manager = {
    ensureStarted: ensureStartedMock,
    addTask: addTaskMock,
    removeTasks: removeTasksMock,
    listTasks: listTasksMock,
  };

  /**
   * Minimal Config stand-in. Every cron tool now goes through
   * `getCronManager()`; CronCreate additionally reads the session id,
   * ScheduleWakeup nothing else.
   *
   * 日本語
   * 最小限の Config の代役。cron ツールはどれも `getCronManager()` を経由するようになった。
   * CronCreate はそれに加えてセッション ID を読み、ScheduleWakeup はそれ以外何も読まない。
   * 【補足】本物の Config（../config/config.ts）は巨大なので、テストで使うメソッドだけを持つ
   * オブジェクトを作り、下で `as unknown as Config` と二段キャストして型を合わせている。
   */
  const fakeConfig = {
    getSessionId: () => 'test-session',
    getProjectRoot: () => '/test-project',
    getCronManager: () => manager,
  };

  return {
    taskStore,
    ensureStartedMock,
    addTaskMock,
    removeTasksMock,
    listTasksMock,
    fakeConfig,
  };
});

// ---------------------------------------------------------------------------
// Imports
// 依存モジュールの読み込み（import）
// ---------------------------------------------------------------------------

import { CronCreateTool } from '../tools/cron-create.js';
import { CronDeleteTool } from '../tools/cron-delete.js';
import { CronListTool } from '../tools/cron-list.js';
import type { Config } from '../config/config.js';

// 【補足】`as unknown as Config` は「いったん unknown にしてから Config とみなす」強制キャスト。
// 構造が一致しないオブジェクトを TypeScript に受け入れさせるテスト用の常套手段。
const config = fakeConfig as unknown as Config;

// ---------------------------------------------------------------------------
// Helpers
// ヘルパー
// ---------------------------------------------------------------------------

// 【補足】execute() は中断シグナル（AbortSignal）を必須引数に取るので、
// 一度も abort されないシグナルを毎回新しく作って渡す。
function makeAbortSignal(): AbortSignal {
  return new AbortController().signal;
}

// 【補足】各テストの前にストアを空にし、モックの呼び出し履歴をリセットする。
// taskStore は const 配列なので再代入せず length = 0 で中身だけ消している。
beforeEach(() => {
  taskStore.length = 0;
  ensureStartedMock.mockClear();
  addTaskMock.mockClear();
  removeTasksMock.mockClear();
  listTasksMock.mockClear();
});

// ===========================================================================
// CronCreateTool
// CronCreateTool（ジョブ作成ツール）
// ===========================================================================

describe('CronCreateTool', () => {
  // 【補足】不正な cron 式は例外（throw）ではなく result.error として返り、
  // addTask もスケジューラー起動も行われないことを確認する。LLM にエラーを文章で返すため。
  it('rejects an invalid cron expression with a structured error', async () => {
    const tool = new CronCreateTool(config);
    const inv = tool.build({ cron: 'not-a-cron', prompt: 'hi' });
    const result = await inv.execute(makeAbortSignal());

    // Should produce a tool-level error, not throw.
    // 例外を投げるのではなく、ツールレベルのエラーとして返すべき。
    expect(result.error).toBeDefined();
    expect(result.error?.message).toContain('Invalid cron expression');
    // Side effects should not have run on the error path.
    // エラー経路では副作用（タスク追加・スケジューラー起動）が走ってはいけない。
    expect(addTaskMock).not.toHaveBeenCalled();
    expect(ensureStartedMock).not.toHaveBeenCalled();
  });

  // 【補足】空文字・空白だけの値は execute 前の validateToolParams（build 時の入力検証）で弾かれる。
  it('rejects empty params via validateToolParams', () => {
    const tool = new CronCreateTool(config);
    expect(tool.validateToolParams({ cron: '', prompt: 'x' })).toMatch(
      /cron.*cannot be empty/i,
    );
    expect(tool.validateToolParams({ cron: '* * * * *', prompt: '   ' })).toMatch(
      /prompt.*cannot be empty/i,
    );
  });

  // 【補足】正常系。returnDisplay（UI 表示用の構造化データ）の形と、
  // addTask へ渡る引数（5 番目はオプション: permanent/expiresAt/customContext）を検証する。
  it('creates a recurring task and returns the create result-display shape', async () => {
    const tool = new CronCreateTool(config);
    const inv = tool.build({
      cron: '*/5 * * * *',
      prompt: 'ping',
      recurring: true,
      durable: false,
    });
    const result = await inv.execute(makeAbortSignal());

    // Public contract: a CronCreateResultDisplay carries the discriminator
    // 'create' plus echo of the inputs.
    // 公開契約: CronCreateResultDisplay は判別子（discriminator）'create' と
    // 入力値のエコーを持つ。
    // 【補足】cronResultType はタグ付きユニオン型（discriminated union）の判別フィールド。
    // UI 側はこの値を見て create/delete/list のどの表示かを切り替える。
    expect(result.error).toBeUndefined();
    expect(result.returnDisplay).toMatchObject({
      cronResultType: 'create',
      cron: '*/5 * * * *',
      prompt: 'ping',
      recurring: true,
      durable: false,
    });
    expect(addTaskMock).toHaveBeenCalledWith(
      '*/5 * * * *',
      'ping',
      true,
      false,
      { permanent: false, expiresAt: undefined, customContext: undefined },
    );
    // Scheduler must be lazily started after the first successful create.
    // スケジューラーは最初の作成成功後に遅延起動（lazy start）されなければならない。
    expect(ensureStartedMock).toHaveBeenCalledTimes(1);
  });

  // 【補足】境界値: 空プロンプトは拒否、4KB の長いプロンプトは切り詰めずにそのまま通ることを確認。
  // 省略時のデフォルトが recurring=true / durable=false であることもここで固定している。
  it('handles edge inputs: empty prompt rejected; very long prompt accepted', async () => {
    const tool = new CronCreateTool(config);

    // Empty prompt is rejected at validateToolParams level.
    // 空のプロンプトは validateToolParams の段階で拒否される。
    expect(tool.validateToolParams({ cron: '* * * * *', prompt: '' })).toMatch(
      /prompt.*cannot be empty/i,
    );

    // Long prompts (4KB) flow through unchanged — no truncation here.
    // 長いプロンプト（4KB）は変更されずに通る — ここでは切り詰めない。
    const longPrompt = 'x'.repeat(4096);
    const inv = tool.build({ cron: '* * * * *', prompt: longPrompt });
    const result = await inv.execute(makeAbortSignal());
    expect(result.error).toBeUndefined();
    expect(addTaskMock).toHaveBeenCalledWith(
      '* * * * *',
      longPrompt,
      true, // default recurring （recurring の既定値）
      false, // default durable （durable の既定値）
      { permanent: false, expiresAt: undefined, customContext: undefined },
    );
  });

  // 【補足】1 プロジェクトあたりのジョブ上限（cron-create.ts の MAX_JOBS = 50）に達していると
  // 作成を拒否することを確認。暴走した LLM がジョブを無限に作るのを防ぐための制限。
  it('blocks creation when the project already has 50 tasks', async () => {
    // Pre-load the store right at the cap.
    // ちょうど上限の数だけ事前にストアへ詰めておく。
    for (let i = 0; i < 50; i++) {
      taskStore.push({
        id: `pre-${i}`,
        cron: '* * * * *',
        prompt: 'pre',
        createdAt: 0,
        recurring: true,
      });
    }

    const tool = new CronCreateTool(config);
    const inv = tool.build({ cron: '* * * * *', prompt: 'overflow' });
    const result = await inv.execute(makeAbortSignal());

    expect(result.error?.message).toMatch(/Too many scheduled jobs/i);
    expect(addTaskMock).not.toHaveBeenCalled();
    expect(ensureStartedMock).not.toHaveBeenCalled();
  });
});

// ===========================================================================
// CronDeleteTool
// CronDeleteTool（ジョブ削除ツール）
// ===========================================================================

describe('CronDeleteTool', () => {
  // 【補足】既存 ID を削除すると returnDisplay が 'delete' 形になり、ストアからも消えることを確認。
  it('returns the delete result-display shape and removes the task', async () => {
    taskStore.push({
      id: 'abc12345',
      cron: '* * * * *',
      prompt: 'doomed',
      createdAt: 0,
      recurring: true,
    });

    const tool = new CronDeleteTool(config);
    const inv = tool.build({ id: 'abc12345' });
    const result = await inv.execute(makeAbortSignal());

    expect(result.error).toBeUndefined();
    expect(result.returnDisplay).toMatchObject({
      cronResultType: 'delete',
      id: 'abc12345',
    });
    expect(removeTasksMock).toHaveBeenCalledWith(['abc12345']);
    expect(taskStore.find(t => t.id === 'abc12345')).toBeUndefined();
  });

  // 【補足】存在しない ID は例外ではなく構造化エラーで返し、removeTasks を呼ばないことを確認。
  it('returns a structured error for an unknown id', async () => {
    const tool = new CronDeleteTool(config);
    const inv = tool.build({ id: 'does-not-exist' });
    const result = await inv.execute(makeAbortSignal());

    expect(result.error).toBeDefined();
    expect(result.error?.message).toMatch(/No scheduled job with id/i);
    expect(removeTasksMock).not.toHaveBeenCalled();
  });

  // 【補足】空文字・空白だけの ID は入力検証で拒否される。
  it('rejects empty id via validateToolParams', () => {
    const tool = new CronDeleteTool(config);
    expect(tool.validateToolParams({ id: '' })).toMatch(
      /id.*cannot be empty/i,
    );
    expect(tool.validateToolParams({ id: '   ' })).toMatch(
      /id.*cannot be empty/i,
    );
  });
});

// ===========================================================================
// CronListTool
// CronListTool（ジョブ一覧ツール）
// ===========================================================================

describe('CronListTool', () => {
  // 【補足】タスクが 0 件のとき、空配列の表示データと LLM 向けの文言 'No scheduled jobs.' を返す。
  it('returns an empty list result-display when no tasks exist', async () => {
    const tool = new CronListTool(config);
    const inv = tool.build({});
    const result = await inv.execute(makeAbortSignal());

    expect(result.error).toBeUndefined();
    expect(result.returnDisplay).toEqual({
      cronResultType: 'list',
      jobs: [],
    });
    expect(result.llmContent).toBe('No scheduled jobs.');
  });

  // 【補足】タスクがあるとき、各ジョブに cron 式・recurring・人間向けスケジュール文字列
  // （humanSchedule、例: "every 5 minutes"）が入ることを確認。recurring 未設定は false 扱い。
  it('returns the full list shape when tasks exist', async () => {
    taskStore.push(
      {
        id: 'job-a',
        cron: '*/5 * * * *',
        prompt: 'task A',
        createdAt: 0,
        recurring: true,
      },
      {
        id: 'job-b',
        cron: '0 9 * * 1',
        prompt: 'task B',
        createdAt: 0,
      },
    );

    const tool = new CronListTool(config);
    const inv = tool.build({});
    const result = await inv.execute(makeAbortSignal());

    expect(result.error).toBeUndefined();
    // 【補足】returnDisplay はユニオン型なので、テスト内で list 形の型に絞り込んで（as で）扱う。
    const display = result.returnDisplay as {
      cronResultType: string;
      jobs: Array<{
        id: string;
        cron: string;
        humanSchedule: string;
        prompt: string;
        recurring: boolean;
        durable: boolean;
      }>;
    };
    expect(display.cronResultType).toBe('list');
    expect(display.jobs).toHaveLength(2);

    // 【補足】末尾の `!` は非 null アサーション（non-null assertion）。「undefined ではない」と
    // コンパイラに伝えるだけで実行時チェックはしない。
    const a = display.jobs.find(j => j.id === 'job-a')!;
    expect(a.cron).toBe('*/5 * * * *');
    expect(a.recurring).toBe(true);
    expect(typeof a.humanSchedule).toBe('string');
    expect(a.humanSchedule.length).toBeGreaterThan(0);

    const b = display.jobs.find(j => j.id === 'job-b')!;
    expect(b.recurring).toBe(false);
  });
});
