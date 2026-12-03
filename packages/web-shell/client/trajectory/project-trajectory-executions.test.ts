/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import type {
  ExecutionLifecycleEntry,
  ToolLifecycleEntry,
} from '@qwen-code/sdk/daemon';
import type {
  TrajectoryLifecycleEntry,
  TrajectoryLifecycleProjection,
} from './project-trajectory-lifecycle';
import { projectTrajectoryExecutions } from './project-trajectory-executions';

// 【補足】このファイルの役割: trajectory/project-trajectory-executions.ts の projectTrajectoryExecutions() を検証する。
// デーモンは LLM リクエストやツールの「実行ライフサイクル」（started → ended のイベント）を配信しており、
// project-trajectory-lifecycle.ts がそれを集約した結果（TrajectoryLifecycleProjection）を作る。
// projectTrajectoryExecutions() はそこから、パネルに表示する「実行一覧」の行（TrajectoryExecutionRow）を作る:
//   1. 表示中のセッション（identity.sessionId）以外のイベントは除外する。identity が無ければ何も出さない
//   2. 状態を決める: 衝突（conflicted）→ 'conflict'、終了済み → 記録された結果、開始のみ → 接続が live なら 'running'、それ以外 'unknown'
//   3. 所要時間は記録された値だけを使い、推測しない
//   4. 実行中を先頭に、その後は新しい順に並べ、リクエスト/ツールそれぞれ最大 256 件に制限する（超過分は omitted）
// 行キーは [scope, kind, sessionId, subagentId, executionId] の JSON で、開始→終了でも変わらない安定したキーになる。

// 【補足】identity は「どのワークスペース（scope）のどのセッションを見ているか」。request() は開始済み（started）の
// リクエストのライフサイクルエントリ、projection() はエントリ群から入力の射影（projection）を作るヘルパー。
const identity = { sessionId: 'session', scope: 'workspace:a' };
function request(id = 'request', startedAt = 100): ExecutionLifecycleEntry {
  return {
    event: {
      v: 1,
      kind: 'request',
      phase: 'started',
      executionId: id,
      sessionId: identity.sessionId,
      promptId: 'prompt',
      model: 'model',
      startedAt,
    },
    status: 'running',
    conflicted: false,
  };
}
function projection(
  entries: TrajectoryLifecycleEntry[],
  status: TrajectoryLifecycleProjection['status'] = 'live',
): TrajectoryLifecycleProjection {
  return {
    byExecution: new Map(entries.map((entry, index) => [String(index), entry])),
    byRowKey: new Map(),
    outsideWindow: entries,
    status,
    incomplete: false,
    truncated: false,
  };
}

describe('projectTrajectoryExecutions', () => {
  // 【補足】identity 無しなら空、別セッション（foreign）は除外、サブエージェントの同じ executionId は別行になり、
  // scope が違えば行キーも変わる（別ワークスペースの行と混ざらない）ことを確認する。
  it('isolates owner and includes scope, kind and subagent in stable identity', () => {
    const a = request();
    const child = { ...a, event: { ...a.event, subagentId: 'child' } };
    const foreign = { ...a, event: { ...a.event, sessionId: 'other' } };
    const input = projection([a, child, foreign]);
    expect(projectTrajectoryExecutions(input)).toEqual({
      rows: [],
      omitted: 0,
    });
    const { rows } = projectTrajectoryExecutions(input, identity);
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((row) => row.key)).size).toBe(2);
    expect(rows[0]!.key).not.toBe(
      projectTrajectoryExecutions(input, { ...identity, scope: 'b' }).rows[0]!
        .key,
    );
  });

  // 【補足】「実行中」と表示してよいのは接続状態が 'live'（リアルタイム追従中）のときだけ。追いつき中・古い・
  // 利用不可の状態や、リプレイ（過去記録の再生）由来の開始イベントは本当に動いているか分からないので 'unknown'。
  // 終了していないので所要時間・終了時刻は付けない。
  it('trusts only live running and never invents a recorded duration', () => {
    for (const status of [
      'live',
      'catching-up',
      'stale',
      'unavailable',
    ] as const) {
      const row = projectTrajectoryExecutions(
        projection([request()], status),
        identity,
      ).rows[0]!;
      expect(row.status).toBe(status === 'live' ? 'running' : 'unknown');
      expect(row.durationMs).toBeUndefined();
      expect(row.endedAt).toBeUndefined();
    }
    const replay = { ...request(), status: 'unknown' as const };
    expect(
      projectTrajectoryExecutions(projection([replay]), identity).rows[0]!
        .status,
    ).toBe('unknown');
  });

  // 【補足】終了イベントが来たら記録された状態・終了時刻・所要時間を使い、行キーは開始時と同じまま。
  // トラジェクトリの履歴行との対応（historyRowKey）も保つ。開始と終了の記録が矛盾する（conflicted）場合は
  // 'conflict' とし、所要時間は信用できないので出さない。
  it('replaces start with recorded terminal while keeping key and historical association', () => {
    const start = request();
    const end: ExecutionLifecycleEntry = {
      ...start,
      event: {
        ...start.event,
        phase: 'ended',
        endedAt: 300,
        durationMs: 150,
        outcome: 'interrupted',
      },
      status: 'interrupted',
    };
    const input = projection([end]);
    input.byRowKey = new Map([['history', end]]);
    const row = projectTrajectoryExecutions(input, identity).rows[0]!;
    expect(row).toMatchObject({
      status: 'interrupted',
      startedAt: 100,
      endedAt: 300,
      durationMs: 150,
      historyRowKey: 'history',
    });
    expect(row.key).toBe(
      projectTrajectoryExecutions(projection([start]), identity).rows[0]!.key,
    );
    expect(row.entry).toBe(end);
    const conflict = { ...end, conflicted: true };
    expect(
      projectTrajectoryExecutions(projection([conflict]), identity).rows[0],
    ).toMatchObject({ status: 'conflict' });
    expect(
      projectTrajectoryExecutions(projection([conflict]), identity).rows[0]!
        .durationMs,
    ).toBeUndefined();
  });

  // 【補足】ツールでは「実行自体の結果」（executionStatus）と「最終的な扱い」（outcome）を区別する。
  // 例: 実行は成功したが後でキャンセル扱いになった場合、状態は 'success'、所要時間は実行時間（80ms）。
  // 一度も開始されなかったツール（not_started）は開始時刻・所要時間を持たない。
  // また historyRowKey はリクエストにだけ付け、ツールには付けない（ツールの履歴対応は誤解を招くため）。
  it('separates tool execution result from final outcome and preserves not-started', () => {
    const tool: ToolLifecycleEntry = {
      event: {
        v: 1,
        kind: 'tool',
        phase: 'ended',
        executionId: 'tool',
        sessionId: identity.sessionId,
        callId: 'call',
        toolName: 'shell',
        startedAt: 100,
        endedAt: 200,
        executionDurationMs: 80,
        executionStatus: 'success',
        outcome: 'cancelled',
      },
      status: 'success',
      conflicted: false,
    };
    const skipped: ToolLifecycleEntry = {
      event: {
        v: 1,
        kind: 'tool',
        phase: 'ended',
        executionId: 'skipped',
        sessionId: identity.sessionId,
        callId: 'call',
        toolName: 'shell',
        endedAt: 200,
        executionStatus: 'not_started',
        outcome: 'cancelled',
      },
      status: 'not_started',
      conflicted: false,
    };
    const input = projection([tool, skipped]);
    input.byRowKey = new Map([['misleading-tool-history', tool]]);
    const rows = projectTrajectoryExecutions(input, identity).rows;
    expect(rows.find((row) => row.entry === tool)).toMatchObject({
      status: 'success',
      durationMs: 80,
      entry: { event: { outcome: 'cancelled' } },
    });
    expect(
      rows.find((row) => row.entry === tool)!.historyRowKey,
    ).toBeUndefined();
    const skippedRow = rows.find((row) => row.entry === skipped)!;
    expect(skippedRow.status).toBe('not_started');
    expect(skippedRow.startedAt).toBeUndefined();
    expect(skippedRow.durationMs).toBeUndefined();
  });

  // 【補足】リクエスト 301 件（うち実行中 1 件）とツール 300 件を入れると、種類ごとに 256 件ずつ残り合計 512 件、
  // 省略は 45 + 44 = 89 件。最も古い実行中のリクエストが先頭に残り、古い記録（r0）から捨てられる。
  // 入力の順序を逆にしても同じ結果になる（並び順が決定的）ことも確認する。
  it('caps each kind independently, retaining running before newest records deterministically', () => {
    const requests = Array.from({ length: 300 }, (_, index) => ({
      ...request(`r${index}`, index),
      status: 'unknown' as const,
    }));
    const running = request('old-running', 0);
    const tools: ToolLifecycleEntry[] = Array.from(
      { length: 300 },
      (_, index) => ({
        event: {
          v: 1,
          kind: 'tool',
          phase: 'started',
          executionStatus: 'running',
          executionId: `t${index}`,
          sessionId: identity.sessionId,
          callId: 'same-call',
          toolName: 'shell',
          startedAt: index,
        },
        status: 'unknown',
        conflicted: false,
      }),
    );
    const entries = [...requests, running, ...tools];
    const result = projectTrajectoryExecutions(projection(entries), identity);
    expect(result.rows).toHaveLength(512);
    expect(result.omitted).toBe(89);
    expect(result.rows[0]!.entry).toBe(running);
    expect(
      result.rows.filter((row) => row.entry.event.kind === 'tool'),
    ).toHaveLength(256);
    expect(
      result.rows.some((row) => row.entry.event.executionId === 'r0'),
    ).toBe(false);
    expect(
      projectTrajectoryExecutions(projection([...entries].reverse()), identity),
    ).toEqual(result);
  });
});
