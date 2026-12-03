/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import {
  hasBlockingBackgroundWork,
  resetBackgroundStateForSessionSwitch,
  describeBlockingBackgroundWork,
  buildBackgroundWorkBlockedMessage,
} from './backgroundWorkUtils.js';

// 【補足】このファイルの役割: ./backgroundWorkUtils.ts の単体テスト。
// backgroundWorkUtils.ts は「バックグラウンドでまだ動いている作業（バックグラウンドのサブエージェント、
// モニター、バックグラウンドシェル、ワークフロー実行）があるか」を判定し、あれば /clear・セッション
// 再開（/resume）・ブランチ切替をブロックしてユーザーに理由を表示するためのユーティリティ。
// 呼び出し元: ../hooks/useResumeCommand.ts、../hooks/useBranchCommand.ts、../opentui/session-switch.ts。
// 実行中の作業を放置したままセッションを切り替えると、実行ループが孤立（orphan）したり
// 結果通知が別セッションに届いたりするため、このゲートが必要になる。

// 【補足】hasBlockingBackgroundWork() 用のモック Config。本物の Config は巨大なので、テストで
// 使う 4 つのレジストリ取得メソッドだけを持つオブジェクトを作り `as unknown as Config` で
// 型を強制変換している（Java で言えば必要なメソッドだけ実装したスタブ）。
// overrides?: の `?` は省略可能な引数、`??` は左辺が null/undefined のときだけ右辺を使う演算子。
function createMockConfig(overrides?: {
  hasRunningTasks?: boolean;
  runningMonitors?: unknown[];
  hasRunningEntries?: boolean;
  hasRunningWorkflows?: boolean;
}): Config {
  return {
    getBackgroundTaskRegistry: () => ({
      hasRunningTasks: () => overrides?.hasRunningTasks ?? false,
      reset: vi.fn(),
    }),
    getMonitorRegistry: () => ({
      getRunning: () => overrides?.runningMonitors ?? [],
      reset: vi.fn(),
    }),
    getBackgroundShellRegistry: () => ({
      hasRunningEntries: () => overrides?.hasRunningEntries ?? false,
      reset: vi.fn(),
    }),
    getWorkflowRunRegistry: () => ({
      hasRunningEntries: () => overrides?.hasRunningWorkflows ?? false,
      reset: vi.fn(),
    }),
  } as unknown as Config;
}

describe('hasBlockingBackgroundWork', () => {
  it('returns false when nothing is running', () => {
    expect(hasBlockingBackgroundWork(createMockConfig())).toBe(false);
  });

  // #5949: the gate keys off hasRunningTasks(), NOT hasUnfinalizedTasks()
  // — a cancelled task whose finalize callback hasn't fired yet must not
  // block /clear or session resume (both abort-and-reset right after the
  // gate, suppressing the pending notification anyway).
  //
  // 日本語
  // #5949: このゲートは hasUnfinalizedTasks() ではなく hasRunningTasks() を基準に判定する。
  // キャンセル済みでまだ終了処理（finalize）コールバックが走っていないだけのタスクで、
  // /clear やセッション再開をブロックしてはならない（どちらもゲート直後に中断＆リセットするので、
  // 保留中の通知はいずれにせよ抑止される）。
  it('returns true when background tasks are still running', () => {
    expect(
      hasBlockingBackgroundWork(createMockConfig({ hasRunningTasks: true })),
    ).toBe(true);
  });

  it('returns true when monitors are running', () => {
    expect(
      hasBlockingBackgroundWork(
        createMockConfig({ runningMonitors: [{ id: 'm1' }] }),
      ),
    ).toBe(true);
  });

  it('returns true when shell entries are running', () => {
    expect(
      hasBlockingBackgroundWork(createMockConfig({ hasRunningEntries: true })),
    ).toBe(true);
  });

  // R7 (wenshao): workflow registry is the 4th sibling. Without
  // including it in the OR chain, /clear and session-resume happily
  // ran while a workflow was mid-run, orphaning the dispatch loop.
  //
  // 日本語
  // R7（レビュー指摘, wenshao）: ワークフローのレジストリは 4 つ目の兄弟レジストリ。これを OR 条件に
  // 含めていなかったため、ワークフロー実行中でも /clear やセッション再開が通ってしまい、
  // ディスパッチループ（ワークフローの実行ループ）が孤立していた。
  it('returns true when a workflow is still running', () => {
    expect(
      hasBlockingBackgroundWork(
        createMockConfig({ hasRunningWorkflows: true }),
      ),
    ).toBe(true);
  });

  // 【補足】以下 2 件は短絡評価（short-circuit: `a || b` で a が true なら b を評価しない）の確認。
  // 後ろのレジストリ取得メソッドは呼ばれたら例外を投げるよう仕込んであり、例外が出ずに true が
  // 返れば「前のレジストリで判定が確定したら後ろは参照しない」ことが証明できる。
  it('short-circuits: does not check monitors or shells when tasks are running', () => {
    const config = {
      getBackgroundTaskRegistry: () => ({
        hasRunningTasks: () => true,
        reset: vi.fn(),
      }),
      getMonitorRegistry: () => {
        throw new Error('should not be called');
      },
      getBackgroundShellRegistry: () => {
        throw new Error('should not be called');
      },
    } as unknown as Config;

    expect(hasBlockingBackgroundWork(config)).toBe(true);
  });

  it('short-circuits: does not check shells when monitors are running', () => {
    const config = {
      getBackgroundTaskRegistry: () => ({
        hasRunningTasks: () => false,
        reset: vi.fn(),
      }),
      getMonitorRegistry: () => ({
        getRunning: () => [{ id: 'm1' }],
        reset: vi.fn(),
      }),
      getBackgroundShellRegistry: () => {
        throw new Error('should not be called');
      },
    } as unknown as Config;

    expect(hasBlockingBackgroundWork(config)).toBe(true);
  });
});

// 【補足】resetBackgroundStateForSessionSwitch() はセッション切替時に 4 つのレジストリを空にする。
// 各 reset を vi.fn()（呼び出しを記録するモック関数）にして、全部が 1 回ずつ呼ばれること、
// ワークフローは reset() より前に abortAll() で中断されることを検証する。
describe('resetBackgroundStateForSessionSwitch', () => {
  it('calls reset on all four registries', () => {
    const resetTasks = vi.fn();
    const resetMonitors = vi.fn();
    const resetShells = vi.fn();
    const resetWorkflows = vi.fn();
    const abortWorkflows = vi.fn();

    const config = {
      getBackgroundTaskRegistry: () => ({ reset: resetTasks }),
      getMonitorRegistry: () => ({ reset: resetMonitors }),
      getBackgroundShellRegistry: () => ({ reset: resetShells }),
      getWorkflowRunRegistry: () => ({
        reset: resetWorkflows,
        abortAll: abortWorkflows,
      }),
    } as unknown as Config;

    resetBackgroundStateForSessionSwitch(config);

    expect(resetTasks).toHaveBeenCalledOnce();
    expect(resetMonitors).toHaveBeenCalledOnce();
    expect(resetShells).toHaveBeenCalledOnce();
    expect(resetWorkflows).toHaveBeenCalledOnce();
    // R12 (doudouOUC): paused runs no longer block the switch, so they
    // must be cancelled before reset() drops their entries — aborting
    // after reset would find nothing and leak the gated script.
    //
    // 日本語
    // R12（レビュー指摘, doudouOUC）: 一時停止（paused）中の実行は切替をブロックしなくなったので、
    // reset() がエントリを捨てる前にキャンセルしなければならない。reset の後に中断しようとしても
    // 何も見つからず、停止中のスクリプトが放置（リーク）されてしまう。
    expect(abortWorkflows).toHaveBeenCalledOnce();
    expect(abortWorkflows).toHaveBeenCalledBefore(resetWorkflows);
  });
});

// 【補足】describeBlockingBackgroundWork() / buildBackgroundWorkBlockedMessage() 用のモック Config。
// こちらは真偽値ではなく各レジストリの「エントリ一覧」（getAll / getRunning / list /
// listStartingRunIds）を返すので、一覧からの絞り込み・整形ロジックを検証できる。
// startingWorkflows は「起動処理中でまだ registry.list() に登録されていない」ワークフロー実行の ID。
function createEnumeratingMockConfig(overrides?: {
  agents?: unknown[];
  monitors?: unknown[];
  shells?: unknown[];
  workflows?: unknown[];
  startingWorkflows?: string[];
}): Config {
  return {
    getBackgroundTaskRegistry: () => ({
      getAll: () => overrides?.agents ?? [],
    }),
    getMonitorRegistry: () => ({
      getRunning: () => overrides?.monitors ?? [],
    }),
    getBackgroundShellRegistry: () => ({
      getAll: () => overrides?.shells ?? [],
    }),
    getWorkflowRunRegistry: () => ({
      list: () => overrides?.workflows ?? [],
      listStartingRunIds: () => overrides?.startingWorkflows ?? [],
    }),
  } as unknown as Config;
}

// 【補足】describeBlockingBackgroundWork() は、ブロック理由として表示する「実行中エントリの一覧」
// （lines: 表示行の配列）と、どの案内（/tasks か /workflows か）を出すかのフラグ
// （hasTaskEntries / hasInspectableWorkflowRuns / hasStartingWorkflowRuns）を返す。
// #8741 は「なぜブロックされたのか分からない」問題への対応で、具体的な一覧を出すようにした。
describe('describeBlockingBackgroundWork (#8741)', () => {
  const now = Date.now();

  // 【補足】完了済み（completed）のエントリしかなければ undefined（ブロック対象なし）になる。
  it('returns undefined when no entry is running', () => {
    const config = createEnumeratingMockConfig({
      agents: [
        {
          agentId: 'bg_done',
          isBackgrounded: true,
          status: 'completed',
          description: 'done',
          startTime: now,
        },
      ],
      shells: [
        {
          shellId: 'shell_done',
          status: 'completed',
          command: 'echo hi',
          startTime: now,
        },
      ],
      workflows: [
        { runId: 'wf_done', status: 'completed', meta: null, startTime: now },
      ],
    });
    expect(describeBlockingBackgroundWork(config)).toBeUndefined();
  });

  // 【補足】サブエージェントは「バックグラウンド化されていて running のもの」だけを列挙する。
  // フォアグラウンド実行中（isBackgrounded=false）や一時停止中（paused）は除外される。
  // 行の書式（[ID]・"種類: 説明"・"(running 21h)" の経過時間）もここで確認している。
  // 75_600_000 ms = 21 時間（数値リテラル中の `_` は桁区切りで、Java と同じ書き方）。
  it('lists running backgrounded agents, skipping foreground and paused ones', () => {
    const config = createEnumeratingMockConfig({
      agents: [
        {
          agentId: 'bg_run',
          isBackgrounded: true,
          status: 'running',
          description: 'research the codebase',
          subagentType: 'Explore',
          // Stamped at call time, not from the describe-scope `now`: the
          // rendered duration is measured against the `Date.now()` taken
          // inside `describeBlockingBackgroundWork`, so a collection-time
          // stamp reads 21h plus however long collecting took.
          // （訳）describe スコープの `now` ではなく呼び出し時点で時刻を刻む。表示される経過時間は
          // `describeBlockingBackgroundWork` 内部で取得した `Date.now()` を基準に測られるため、
          // テスト収集時の時刻を使うと「21h ＋収集にかかった時間」になってしまう。
          startTime: Date.now() - 75_600_000,
        },
        {
          agentId: 'fg_run',
          isBackgrounded: false,
          status: 'running',
          description: 'foreground work',
          startTime: now,
        },
        {
          agentId: 'bg_paused',
          isBackgrounded: true,
          status: 'paused',
          description: 'paused work',
          startTime: now,
        },
      ],
    });
    const summary = describeBlockingBackgroundWork(config);
    expect(summary?.lines).toHaveLength(1);
    expect(summary?.lines[0]).toContain('[bg_run]');
    expect(summary?.lines[0]).toContain('Explore: research the codebase');
    expect(summary?.lines[0]).toContain('(running 21h)');
    expect(summary?.hasTaskEntries).toBe(true);
    expect(summary?.hasStartingWorkflowRuns).toBe(false);
  });

  // 【補足】モニター・実行中シェル・running/pausing（一時停止へ移行中）のワークフローが列挙され、
  // キャンセル済みシェル（shell_2）と一時停止済みワークフロー（wf_3）は除外されることを確認。
  it('lists monitors, running shells, and running/pausing workflow runs', () => {
    const config = createEnumeratingMockConfig({
      monitors: [
        {
          monitorId: 'mon_1',
          status: 'running',
          description: 'tail -f app.log',
          startTime: now,
        },
      ],
      shells: [
        {
          shellId: 'shell_1',
          status: 'running',
          command: 'npm run dev',
          startTime: now,
        },
        {
          shellId: 'shell_2',
          status: 'cancelled',
          command: 'echo gone',
          startTime: now,
        },
      ],
      workflows: [
        {
          runId: 'wf_1',
          status: 'running',
          meta: { name: 'nightly' },
          startTime: now,
        },
        { runId: 'wf_2', status: 'pausing', meta: null, startTime: now },
        { runId: 'wf_3', status: 'paused', meta: null, startTime: now },
      ],
    });
    const summary = describeBlockingBackgroundWork(config);
    expect(summary?.lines).toHaveLength(4);
    const joined = summary?.lines.join('\n');
    expect(joined).toContain('[mon_1]');
    expect(joined).toContain('[shell_1]');
    expect(joined).toContain('npm run dev');
    expect(joined).toContain('[wf_1]');
    expect(joined).toContain('nightly');
    // meta-less runs fall back to the runId as their label
    // （訳）meta（名前などのメタ情報）を持たない実行は、runId をラベルとして代用する
    expect(joined).toContain('[wf_2]');
    expect(joined).not.toContain('shell_2');
    expect(joined).not.toContain('wf_3');
    expect(summary?.hasTaskEntries).toBe(true);
    expect(summary?.hasInspectableWorkflowRuns).toBe(true);
    expect(summary?.hasStartingWorkflowRuns).toBe(false);
  });

  // 【補足】起動処理中（starting）のワークフローも "(starting)" 付きで列挙されること、
  // それが /tasks 系のエントリではない（hasTaskEntries=false）ことを確認。
  it('lists workflow runs that are still starting', () => {
    const summary = describeBlockingBackgroundWork(
      createEnumeratingMockConfig({ startingWorkflows: ['wf_starting'] }),
    );

    expect(summary?.lines).toEqual(['  [wf_starting] (starting)']);
    expect(summary?.hasTaskEntries).toBe(false);
    expect(summary?.hasStartingWorkflowRuns).toBe(true);
  });

  it('renders a starting run without a fabricated duration', () => {
    const summary = describeBlockingBackgroundWork(
      createEnumeratingMockConfig({ startingWorkflows: ['wf_a', 'wf_b'] }),
    );
    expect(summary?.lines).toHaveLength(2);
    for (const line of summary!.lines) {
      // A reservation has no registered startTime; printing one would
      // report a duration the run has not run for.
      // （訳）予約（起動処理中）の段階では startTime が登録されていない。経過時間を表示すると、
      // 実際には走っていない時間を報告することになってしまう。
      expect(line).not.toMatch(/\d+s\)/);
      expect(line).toMatch(/\(starting\)$/);
    }
  });

  // 【補足】登録済みの実行と起動中の実行が混在する場合、起動中（最も新しい）は末尾に並ぶ。
  it('lists a starting run alongside a registered one, newest last', () => {
    const summary = describeBlockingBackgroundWork(
      createEnumeratingMockConfig({
        workflows: [
          {
            runId: 'wf_running',
            status: 'running',
            meta: { name: 'build' },
            startTime: 1_000,
          },
        ],
        startingWorkflows: ['wf_starting'],
      }),
    );
    expect(summary?.lines).toHaveLength(2);
    expect(summary!.lines[0]).toContain('[wf_running]');
    expect(summary!.lines[1]).toBe('  [wf_starting] (starting)');
  });

  // 【補足】ブロック理由が起動中の実行だけなら「/workflows で確認して」とは案内せず、
  // 「起動完了後に再試行して」とだけ案内することを確認する。
  it('does not send /clear to /workflows for a run it cannot show', () => {
    const message = buildBackgroundWorkBlockedMessage(
      createEnumeratingMockConfig({ startingWorkflows: ['wf_starting'] }),
      'Cannot clear.',
    );
    expect(message).toContain('Cannot clear.');
    expect(message).toContain('  [wf_starting] (starting)');
    // `/workflows` reads registry.list(), which a reservation has not
    // entered — pointing there would name a list that cannot show it.
    // （訳）`/workflows` は registry.list() を読むが、予約段階の実行はまだそこに入っていない。
    // そこを案内すると、その実行を表示できない一覧を指し示すことになる。
    expect(message).not.toContain('Use ');
    expect(message).toContain('Retry once the run has finished starting.');
  });

  // 【補足】登録済みの実行も同時にブロックしているなら /workflows の案内と再試行の案内を両方出す。
  it('still points at /workflows when a registered run also blocks', () => {
    const message = buildBackgroundWorkBlockedMessage(
      createEnumeratingMockConfig({
        workflows: [
          {
            runId: 'wf_running',
            status: 'running',
            meta: { name: 'build' },
            startTime: 1_000,
          },
        ],
        startingWorkflows: ['wf_starting'],
      }),
      'Cannot clear.',
    );
    expect(message).toContain('Use /workflows to inspect them, then retry.');
    expect(message).toContain('Retry once the run has finished starting.');
  });

  // 【補足】一覧は最大 10 行。シェル 10 件で枠が埋まり起動中の行が「…and 1 more」に押し出されても、
  // 「起動完了後に再試行して」の案内は消えないことを確認する。
  it('keeps the starting-run hint when the starting row overflows', () => {
    const shells = Array.from({ length: 10 }, (_, i) => ({
      shellId: `shell_${i}`,
      status: 'running',
      command: `cmd ${i}`,
      startTime: now - (10 - i) * 1_000,
    }));
    const message = buildBackgroundWorkBlockedMessage(
      createEnumeratingMockConfig({
        shells,
        startingWorkflows: ['wf_starting'],
      }),
      'Cannot clear.',
    );

    expect(message).not.toContain('[wf_starting]');
    expect(message).toContain('  …and 1 more');
    expect(message).toContain('Retry once the run has finished starting.');
  });

  // 【補足】行は開始時刻の古い順に並ぶ。
  it('sorts lines by start time', () => {
    const config = createEnumeratingMockConfig({
      shells: [
        {
          shellId: 'shell_new',
          status: 'running',
          command: 'new',
          startTime: now - 1_000,
        },
        {
          shellId: 'shell_old',
          status: 'running',
          command: 'old',
          startTime: now - 60_000,
        },
      ],
    });
    const summary = describeBlockingBackgroundWork(config);
    expect(summary?.lines[0]).toContain('[shell_old]');
    expect(summary?.lines[1]).toContain('[shell_new]');
  });

  // 【補足】セキュリティ・表示崩れ対策。コマンド文字列などユーザー由来のラベルに含まれる
  // ANSI エスケープシーケンス（\u001b[31m = 文字色を赤にする制御コード）や BEL（\u0007 = ベル音）を
  // 除去し、ターミナル表示を乗っ取られないことを確認する。
  it('sanitizes user-supplied labels', () => {
    const config = createEnumeratingMockConfig({
      shells: [
        {
          shellId: 'shell_evil',
          status: 'running',
          command: 'npm run dev\u001b[31m\u0007',
          startTime: now,
        },
      ],
    });
    const summary = describeBlockingBackgroundWork(config);
    expect(summary?.lines[0]).toContain('npm run dev');
    expect(summary?.lines[0]).not.toContain('\u001b');
    expect(summary?.lines[0]).not.toContain('\u0007');
  });

  // 【補足】ラベル中の改行を空白に置き換え、1 エントリ＝1 行を保つ。改行を許すと
  // "echo forged line" のように偽の行を一覧に紛れ込ませられてしまう。
  it('flattens newlines in labels so one entry stays one line', () => {
    const config = createEnumeratingMockConfig({
      shells: [
        {
          shellId: 'shell_multi',
          status: 'running',
          command: 'npm run dev\necho forged line',
          startTime: now,
        },
      ],
    });
    const summary = describeBlockingBackgroundWork(config);
    expect(summary?.lines).toHaveLength(1);
    expect(summary?.lines[0]).toContain('npm run dev echo forged line');
    expect(summary?.lines[0]).not.toContain('\n');
  });

  // 【補足】長いラベルは 79 文字＋省略記号「…」に切り詰められる。
  it('caps label width', () => {
    const config = createEnumeratingMockConfig({
      shells: [
        {
          shellId: 'shell_long',
          status: 'running',
          command: 'x'.repeat(100),
          startTime: now,
        },
      ],
    });
    expect(describeBlockingBackgroundWork(config)?.lines[0]).toContain(
      `${'x'.repeat(79)}…`,
    );
  });

  // 【補足】12 件あっても表示は 10 行＋「…and 2 more」の計 11 行。古い順なので shell_0 は表示される。
  // Array.from({ length: 12 }, (_, i) => ...) は 0〜11 の連番から配列を作る JS の定番イディオム。
  it('caps enumeration at 10 lines plus an overflow tail', () => {
    const shells = Array.from({ length: 12 }, (_, i) => ({
      shellId: `shell_${i}`,
      status: 'running',
      command: `cmd ${i}`,
      startTime: now - (12 - i) * 1_000,
    }));
    const summary = describeBlockingBackgroundWork(
      createEnumeratingMockConfig({ shells }),
    );
    expect(summary?.lines).toHaveLength(11);
    expect(summary?.lines[10]).toBe('  …and 2 more');
    expect(summary?.lines.join('\n')).toContain('[shell_0]');
  });
});

// 【補足】buildBackgroundWorkBlockedMessage(config, base) は、呼び出し側が渡す基本メッセージ（base）に
// 実行中エントリの一覧と「どのコマンドで確認すべきか」の案内を付け足して、最終的な表示文を作る。
// 案内の出し分け: タスク系（エージェント/モニター/シェル）→ /tasks、ワークフロー → /workflows、両方 → 両方。
describe('buildBackgroundWorkBlockedMessage (#8741)', () => {
  const base = 'base blocked message';
  const now = Date.now();

  it('returns the bare base message when nothing is enumerated', () => {
    expect(
      buildBackgroundWorkBlockedMessage(createEnumeratingMockConfig(), base),
    ).toBe(base);
  });

  it('appends the entries and a /tasks hint for task-kind blockers', () => {
    const config = createEnumeratingMockConfig({
      shells: [
        {
          shellId: 'shell_1',
          status: 'running',
          command: 'npm run dev',
          startTime: now,
        },
      ],
    });
    const message = buildBackgroundWorkBlockedMessage(config, base);
    expect(message.startsWith(base)).toBe(true);
    expect(message).toContain('[shell_1]');
    expect(message).toContain('Use /tasks to inspect them, then retry.');
    expect(message).not.toContain('Retry once the run has finished starting.');
  });

  it('points at /workflows when only workflow runs block', () => {
    const config = createEnumeratingMockConfig({
      workflows: [
        { runId: 'wf_1', status: 'running', meta: null, startTime: now },
      ],
    });
    const message = buildBackgroundWorkBlockedMessage(config, base);
    expect(message).toContain('Use /workflows to inspect them, then retry.');
    expect(message).not.toContain('/tasks');
  });

  it('points at both surfaces when both kinds block', () => {
    const config = createEnumeratingMockConfig({
      monitors: [
        {
          monitorId: 'mon_1',
          status: 'running',
          description: 'watch',
          startTime: now,
        },
      ],
      workflows: [
        { runId: 'wf_1', status: 'running', meta: null, startTime: now },
      ],
    });
    const message = buildBackgroundWorkBlockedMessage(config, base);
    expect(message).toContain(
      'Use /tasks and /workflows to inspect them, then retry.',
    );
  });
});
