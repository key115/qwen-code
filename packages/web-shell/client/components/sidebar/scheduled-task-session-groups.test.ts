import { describe, expect, it } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  collectScheduledTaskSession,
  getScheduledTaskSessionGroup,
} from './scheduled-task-session-groups';
// 【補足】このファイルの役割: scheduled-task-session-groups.ts の単体テスト。
// スケジュールタスク（定期実行タスク）の実行ごとに作られるセッションを、サイドバー上で
// 「タスク単位のグループ」にまとめるロジックを検証する。実行セッションは
// sourceId が 'scheduled_task_run:<taskId>'、表示名が '<タスク名> · MM-DD HH:mm' という形で作られる。
// `{ ... } as DaemonSessionSummary` は型アサーション（Java のキャストに近いが実行時チェックは無い）で、
// テストに必要なフィールドだけを持つオブジェクトを渡すために使っている。

describe('getScheduledTaskSessionGroup', () => {
  // 【補足】グループ id がタスク id から作られ、ラベルからは自動付与された実行時刻の接尾辞
  // （' · 08-31 09:30'）が取り除かれることを確認する。
  it('uses the task id and removes the generated run-time suffix', () => {
    expect(
      getScheduledTaskSessionGroup({
        sessionId: 'run-1',
        sourceType: 'default',
        sourceId: 'scheduled_task_run:task-1',
        displayName: 'Review PRs · 08-31 09:30',
      } as DaemonSessionSummary),
    ).toEqual({
      id: 'scheduled-task:task-1',
      label: 'Review PRs',
    });
  });

  // 【補足】表示名が無い・空白だけの場合、ラベルはタスク id で代用されることを確認する
  // （サイドバーに空のグループ見出しが出ないようにするため）。
  it('falls back to the task id when the display name is missing or blank', () => {
    expect(
      getScheduledTaskSessionGroup({
        sessionId: 'run-1',
        sourceType: 'default',
        sourceId: 'scheduled_task_run:task-1',
      } as DaemonSessionSummary),
    ).toEqual({ id: 'scheduled-task:task-1', label: 'task-1' });
    expect(
      getScheduledTaskSessionGroup({
        sessionId: 'run-1',
        sourceType: 'default',
        sourceId: 'scheduled_task_run:task-1',
        displayName: '   ',
      } as DaemonSessionSummary),
    ).toEqual({ id: 'scheduled-task:task-1', label: 'task-1' });
  });

  // 【補足】通常のセッション（sourceId 無し）、タスク id が空の不正な sourceId、
  // sourceType が 'channel' のセッションはグループ化されない（undefined）ことを確認する。
  it('does not group ordinary or malformed sessions', () => {
    const base = { sessionId: 'run-1', sourceType: 'default' };
    expect(
      getScheduledTaskSessionGroup(base as DaemonSessionSummary),
    ).toBeUndefined();
    expect(
      getScheduledTaskSessionGroup({
        ...base,
        sourceId: 'scheduled_task_run:',
      } as DaemonSessionSummary),
    ).toBeUndefined();
    expect(
      getScheduledTaskSessionGroup({
        ...base,
        sourceType: 'channel',
        sourceId: 'scheduled_task_run:task-1',
      } as DaemonSessionSummary),
    ).toBeUndefined();
  });
});

describe('collectScheduledTaskSession', () => {
  // 【補足】collectScheduledTaskSession() は、セッションを Map（グループ id → { label, sessions }）に
  // 1 件ずつ集約する関数。`run` はテスト用のセッションを作る小さなファクトリ。
  const run = (sessionId: string, displayName: string) =>
    ({
      sessionId,
      sourceType: 'default',
      sourceId: 'scheduled_task_run:task-1',
      displayName,
    }) as DaemonSessionSummary;

  // 【補足】ユーザーが一部の実行セッションをリネームしていても、グループのラベルには
  // 自動生成形式（接尾辞付き）の名前から得たタスク名が優先されること、しかもそれが
  // 集約の順序に依存しないことを確認する。sessions 配列は投入順のまま保持される。
  it('prefers the generated task title over a rename regardless of collection order', () => {
    const renamedFirst = new Map();
    collectScheduledTaskSession(
      renamedFirst,
      run('run-1', 'Investigate flake'),
    );
    collectScheduledTaskSession(
      renamedFirst,
      run('run-2', 'Hourly review · 08-31 09:30'),
    );
    expect(renamedFirst.get('scheduled-task:task-1')?.label).toBe(
      'Hourly review',
    );
    expect(
      renamedFirst
        .get('scheduled-task:task-1')
        ?.sessions.map((s) => s.sessionId),
    ).toEqual(['run-1', 'run-2']);

    const generatedFirst = new Map();
    collectScheduledTaskSession(
      generatedFirst,
      run('run-2', 'Hourly review · 08-31 09:30'),
    );
    collectScheduledTaskSession(
      generatedFirst,
      run('run-1', 'Investigate flake'),
    );
    expect(generatedFirst.get('scheduled-task:task-1')?.label).toBe(
      'Hourly review',
    );
    expect(
      generatedFirst
        .get('scheduled-task:task-1')
        ?.sessions.map((s) => s.sessionId),
    ).toEqual(['run-2', 'run-1']);
  });

  it('treats a rename matching the suffix shape as a generated name', () => {
    // Pins the known limit documented above SCHEDULED_TASK_RUN_TIME_SUFFIX
    // in scheduled-task-session-groups.ts:
    // shape-based classification cannot tell such a rename from a generated
    // run name, so it outranks other renames and loses its suffix.
    //
    // 日本語
    // scheduled-task-session-groups.ts の SCHEDULED_TASK_RUN_TIME_SUFFIX の上に記載された既知の制約を固定する:
    // 名前の「形」だけで判定するため、こうしたリネームと自動生成された実行名を区別できない。
    // そのため、他のリネームより優先され、接尾辞も取り除かれてしまう。
    const sections = new Map();
    collectScheduledTaskSession(sections, run('run-1', 'Investigate flake'));
    collectScheduledTaskSession(
      sections,
      run('run-2', 'Follow-up · 08-31 09:30'),
    );
    expect(sections.get('scheduled-task:task-1')?.label).toBe('Follow-up');
  });

  // 【補足】自動生成形式の名前を持つ実行が 1 つも無い場合は、最初に集約されたリネーム名がラベルになり、
  // 2 件とも同じグループにまとめられることを確認する。
  it('keeps the first rename as the label when no run carries the generated shape', () => {
    const sections = new Map();
    collectScheduledTaskSession(sections, run('run-1', 'First rename'));
    collectScheduledTaskSession(sections, run('run-2', 'Second rename'));
    expect(sections.get('scheduled-task:task-1')?.label).toBe('First rename');
    expect(sections.get('scheduled-task:task-1')?.sessions).toHaveLength(2);
  });
});
