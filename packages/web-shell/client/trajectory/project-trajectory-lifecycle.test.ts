/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import {
  createExecutionLifecycleState,
  createToolLifecycleState,
  reduceExecutionLifecycle,
  reduceToolLifecycle,
  type DaemonEvent,
} from '@qwen-code/sdk/daemon';
import {
  projectHistoricalLifecycle,
  projectTrajectoryLifecycle,
} from './project-trajectory-lifecycle';
import { buildTrajectory } from './buildTrajectory';
import type { TrajectoryLiveSnapshot } from './trajectory-live-store';
// 【補足】このファイルの役割: trajectory/project-trajectory-lifecycle.ts を検証する。
// - projectHistoricalLifecycle(events): 過去のデーモンイベント列（session_update の _meta.executionLifecycle 等）を
//   SDK のリデューサーで畳み込み、リクエスト/ツールのライフサイクル状態を作る。壊れたイベントは飛ばして incomplete を立て、
//   SDK の上限（256 件）を超えて古い記録が追い出されたら truncated を立てる
// - projectTrajectoryLifecycle(history, trajectory, identity, live): 過去分とライブ（リアルタイム）分を統合し、
//   トラジェクトリの行（executionId で対応）ごとの状態（byRowKey）と、表示範囲外の実行（outsideWindow）に振り分ける
// 重要な方針: 別ワークスペース・scope 不明のライブ状態は混ぜない。終了済みの記録をライブの開始イベントで上書きしない。
// 【補足】started / ended はリクエストの開始・終了ライフサイクルイベント、wrap / event はそれをデーモンイベントの形に包むヘルパー。
// trajectory は executionId 'e' のリクエスト行を 1 つ持つトラジェクトリ、live() はそのリクエストが実行中のライブ状態。
const started = {
  v: 1,
  kind: 'request',
  phase: 'started',
  executionId: 'e',
  sessionId: 's',
  promptId: 'p',
  model: 'm',
  startedAt: 1,
};
const ended = {
  ...started,
  phase: 'ended',
  endedAt: 3,
  durationMs: 2,
  outcome: 'success',
};
const wrap = (value: unknown) => ({ _meta: { executionLifecycle: value } });
const event = (value: unknown): DaemonEvent => ({
  type: 'session_update',
  v: 1,
  id: 1,
  data: wrap(value),
});
const trajectory = buildTrajectory([
  {
    kind: 'timing',
    timing: {
      kind: 'request',
      executionId: 'e',
      durationMs: 2,
      startedAt: 1,
    },
  },
]);
function live(): TrajectoryLiveSnapshot {
  return {
    sessionId: 's',
    scope: 'workspace:a',
    status: 'live',
    requests: reduceExecutionLifecycle(
      createExecutionLifecycleState(),
      wrap(started),
      { source: 'live' },
    ),
    tools: createToolLifecycleState(),
    hooks: { entries: new Map() },
    hookPromptIds: new Map(),
    incomplete: false,
    truncated: false,
  };
}
describe('projectTrajectoryLifecycle', () => {
  // 【補足】過去記録では終了済み（success）なのに、ライブ側に同じ実行の開始イベントが重複して残っている場合、
  // 終了済みの方を優先する。トラジェクトリ行の記録済み所要時間も書き換えない。
  it('preserves historical terminal over duplicate live start without changing recorded metrics', () => {
    const result = projectTrajectoryLifecycle(
      projectHistoricalLifecycle([event(ended)]),
      trajectory,
      { sessionId: 's', scope: 'workspace:a' },
      live(),
    );
    expect([...result.byRowKey.values()][0]?.status).toBe('success');
    expect(result.outsideWindow).toEqual([]);
    expect(trajectory.rows[0]).toMatchObject({ timing: { durationMs: 2 } });
  });
  // 【補足】ライブ状態が別ワークスペース（workspace:b）のもの、または読み込み側の scope が不明な場合は、
  // ライブ状態を一切統合せず状態を 'unavailable' にする（他のワークスペースの情報が混入するのを防ぐ）。
  it('never merges another workspace or an unscoped loader', () => {
    for (const scope of [undefined, 'workspace:b']) {
      const result = projectTrajectoryLifecycle(
        projectHistoricalLifecycle([]),
        trajectory,
        { sessionId: 's', scope },
        live(),
      );
      expect(result.byRowKey.size).toBe(0);
      expect(result.status).toBe('unavailable');
    }
  });
  // 【補足】過去記録（リプレイ）にしか無い開始イベントや、接続が古く（stale）なったライブの開始イベントは、
  // 本当に実行中か分からないので 'unknown' にする。
  it('makes replay-only starts unknown and stale live starts unknown', () => {
    const identity = { sessionId: 's', scope: 'workspace:a' };
    expect(
      [
        ...projectTrajectoryLifecycle(
          projectHistoricalLifecycle([event(started)]),
          trajectory,
          identity,
          { ...live(), requests: createExecutionLifecycleState() },
        ).byRowKey.values(),
      ][0]?.status,
    ).toBe('unknown');
    expect(
      [
        ...projectTrajectoryLifecycle(
          projectHistoricalLifecycle([]),
          trajectory,
          identity,
          { ...live(), status: 'stale' },
        ).byRowKey.values(),
      ][0]?.status,
    ).toBe('unknown');
  });
  // 【補足】getter が例外を投げる壊れたイベントがあっても、そこだけ飛ばして後続のイベントは読み取り、
  // incomplete（不完全）フラグを立てて結果にも伝えることを確認する。
  it('isolates malformed metadata and keeps later lifecycle records readable', () => {
    const malformed: DaemonEvent = {
      v: 1,
      type: 'session_update',
      data: {
        get update() {
          throw new Error('bad metadata');
        },
      },
    };
    const history = projectHistoricalLifecycle([malformed, event(ended)]);
    expect(history.incomplete).toBe(true);
    expect([...history.requests.entries.values()][0]?.status).toBe('success');
    expect(
      projectTrajectoryLifecycle(
        history,
        trajectory,
        { sessionId: 's', scope: 'workspace:a' },
        live(),
      ).incomplete,
    ).toBe(true);
  });

  // 【補足】257 件目で SDK の上限 256 件を超えると古い記録が追い出され truncated = true。
  // ちょうど 256 件なら追い出しは起きないので false。
  it('reports historical lifecycle eviction without growing beyond the SDK cap', () => {
    const history = projectHistoricalLifecycle(
      Array.from({ length: 257 }, (_, index) =>
        event({ ...ended, executionId: `e-${index}` }),
      ),
    );
    expect(history.requests.entries.size).toBe(256);
    expect(history.truncated).toBe(true);
    expect(
      projectHistoricalLifecycle(
        Array.from({ length: 256 }, (_, index) =>
          event({ ...ended, executionId: `e-${index}` }),
        ),
      ).truncated,
    ).toBe(false);
  });

  // 【補足】トラジェクトリのツール行は executionId を持たないので、ツールの実行記録は行に対応付けず
  // outsideWindow（範囲外の実行一覧）側に残す。リクエストの方は通常どおり行に対応付く（byRowKey が 1 件）。
  it('retains tool executions separately when historical tool rows have no execution identity', () => {
    const snapshot = live();
    const tools = reduceToolLifecycle(
      createToolLifecycleState(),
      {
        _meta: {
          toolLifecycle: {
            v: 1,
            kind: 'tool',
            executionId: 'tool-e',
            sessionId: 's',
            callId: 'call',
            toolName: 'shell',
            phase: 'ended',
            executionStatus: 'not_started',
            endedAt: 3,
            outcome: 'cancelled',
          },
        },
      },
      { source: 'replay' },
    );
    const result = projectTrajectoryLifecycle(
      projectHistoricalLifecycle([]),
      trajectory,
      { sessionId: 's', scope: 'workspace:a' },
      { ...snapshot, tools },
    );
    expect(result.outsideWindow).toHaveLength(1);
    expect(result.outsideWindow[0]?.event).toMatchObject({
      kind: 'tool',
      executionId: 'tool-e',
    });
    expect([...result.byRowKey.values()]).toHaveLength(1);
  });

  // 【補足】トラジェクトリが空（対応する行が読み込まれていない）なら、実行中のリクエストは outsideWindow に入る。
  it('keeps executions outside the window separate from historical rows', () => {
    const result = projectTrajectoryLifecycle(
      projectHistoricalLifecycle([]),
      buildTrajectory([]),
      { sessionId: 's', scope: 'workspace:a' },
      live(),
    );
    expect(result.byRowKey.size).toBe(0);
    expect(result.outsideWindow).toHaveLength(1);
  });
});
