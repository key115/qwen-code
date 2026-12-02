/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./tasksSnapshot.ts の単体テスト。
// セッションのバックグラウンドタスク（サブエージェント・シェル・モニター・ワークフロー・スケジュール済みタスク）を
// ACP / serve デーモンの状態取得 API 用 JSON（@qwen-code/acp-bridge/status の型）へ変換する処理を検証する。
// - buildSessionAgentsStatus: メモリ上のレジストリに加え、ディスク上のサイドカー（agent-<id>.meta.json）も
//   読む非同期処理。キャッシュ（ディレクトリ mtime とファイル内容の署名で無効化）の正しさが主な観点。
// - buildSessionTasksStatus: メモリ上の各レジストリから現在のタスク一覧を作る処理。
// 本体の呼び出し元は acpAgent.ts の同名 private メソッド（状態取得の拡張メソッド）。
// Config は必要なメソッドだけを持つ偽オブジェクト（configWith）で代用し、実際の一時ディレクトリにファイルを書いて検証する。
import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  AgentTask,
  Config,
  MonitorTask,
  WorkflowSnapshot,
  WorkflowTask,
} from '@qwen-code/qwen-code-core';
import { snapshotArgsUnavailable } from '@qwen-code/qwen-code-core';
import {
  buildSessionAgentsStatus,
  buildSessionTasksStatus,
} from './tasksSnapshot.js';
import type { ServeSessionAgentTaskStatus } from '@qwen-code/acp-bridge/status';

// 【補足】実行中のサブエージェントタスクを作るファクトリ。overrides で一部のフィールドだけ上書きできる
// （`Partial<T>` は全プロパティを省略可能にする TypeScript のユーティリティ型）。
function agentTask(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    kind: 'agent',
    id: 'agent-1',
    agentId: 'agent-1',
    description: 'test agent',
    status: 'running',
    startTime: 1_000,
    outputFile: '/tmp/agent-1.jsonl',
    subagentType: 'general-purpose',
    isBackgrounded: false,
    pendingMessages: [],
    ...overrides,
  } as AgentTask;
}

// 【補足】tasksSnapshot.ts が参照する Config のメソッドだけを実装した偽オブジェクト。
// agents はバックグラウンドタスクレジストリ、workflows はワークフロー実行レジストリの中身になり、
// projectDir はサイドカー（subagents/<sessionId>/）を探すプロジェクトディレクトリになる。
function configWith(
  agents: AgentTask[],
  workflows: WorkflowTask[] = [],
  projectDir = '/tmp',
): Config {
  return {
    storage: { getProjectDir: () => projectDir },
    getBackgroundTaskRegistry: () => ({ getAll: () => agents }),
    getBackgroundShellRegistry: () => ({ getAll: () => [] }),
    getMonitorRegistry: () => ({ getAll: () => [] }),
    getWorkflowRunRegistry: () => ({ list: () => workflows }),
  } as unknown as Config;
}

describe('buildSessionAgentsStatus', () => {
  // 【補足】ディスク上のサイドカーとメモリ上のライブなエントリを id でマージすることを検証する。
  // - 'live' はライブ側が優先（サイドカーの failed ではなく running / 'live entry'）
  // - バックグラウンドで running のまま保存された 'background-running' は、今は誰も動かしていないので paused 扱い
  // - フォアグラウンドで running のもの、status 欠落、別セッション（wrong-parent）のものは除外
  // - 保存済み 'stored' の outputFile はサイドカーと同じディレクトリの agent-stored.jsonl になる
  it('merges persisted agents with live registry entries by id', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-status-'));
    const sessionDir = path.join(projectDir, 'subagents', 'session-1');
    fs.mkdirSync(sessionDir, { recursive: true });
    const writeMeta = (id: string, value: Record<string, unknown>) =>
      fs.writeFileSync(
        path.join(sessionDir, `agent-${id}.meta.json`),
        JSON.stringify({
          agentId: id,
          agentType: 'general-purpose',
          description: `stored ${id}`,
          parentSessionId: 'session-1',
          parentAgentId: null,
          createdAt: '2026-08-26T00:00:00.000Z',
          status: 'completed',
          isBackgrounded: true,
          lastUpdatedAt: '2026-08-26T00:00:01.000Z',
          ...value,
        }),
      );
    try {
      writeMeta('stored', {});
      writeMeta('live', { status: 'failed' });
      writeMeta('background-running', { status: 'running' });
      writeMeta('foreground-running', {
        status: 'running',
        isBackgrounded: false,
      });
      writeMeta('missing-status', { status: undefined });
      writeMeta('wrong-parent', { parentSessionId: 'session-2' });
      const snapshot = await buildSessionAgentsStatus(
        'session-1',
        configWith(
          [
            agentTask({
              id: 'live',
              agentId: 'live',
              description: 'live entry',
            }),
          ],
          [],
          projectDir,
        ),
        Date.parse('2026-08-26T00:00:02.000Z'),
      );

      expect(snapshot.tasks.map((task) => task.id).sort()).toEqual([
        'background-running',
        'live',
        'stored',
      ]);
      expect(
        snapshot.tasks.find((task) => task.id === 'background-running'),
      ).toMatchObject({ status: 'paused', isBackgrounded: true });
      expect(snapshot.tasks.find((task) => task.id === 'stored')).toMatchObject(
        {
          status: 'completed',
          outputFile: path.join(sessionDir, 'agent-stored.jsonl'),
        },
      );
      expect(snapshot.tasks.find((task) => task.id === 'live')).toMatchObject({
        status: 'running',
        description: 'live entry',
      });
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  // 【補足】終了済み（terminal）サイドカーは最新 32 件（MAX_RETAINED_TERMINAL_AGENTS）だけ残し、
  // lastUpdatedAt が最も古い agent-0 が捨てられることを検証する。応答サイズの肥大化を防ぐ上限。
  it('retains only the newest terminal sidecars', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-status-'));
    const sessionDir = path.join(projectDir, 'subagents', 'session-1');
    fs.mkdirSync(sessionDir, { recursive: true });
    try {
      for (let index = 0; index < 33; index += 1) {
        fs.writeFileSync(
          path.join(sessionDir, `agent-agent-${index}.meta.json`),
          JSON.stringify({
            agentId: `agent-${index}`,
            agentType: 'general-purpose',
            description: `stored ${index}`,
            parentSessionId: 'session-1',
            parentAgentId: null,
            createdAt: '2026-08-26T00:00:00.000Z',
            status: 'completed',
            isBackgrounded: true,
            lastUpdatedAt: new Date(
              Date.parse('2026-08-26T00:00:00.000Z') + index,
            ).toISOString(),
          }),
        );
      }

      const snapshot = await buildSessionAgentsStatus(
        'session-1',
        configWith([], [], projectDir),
      );

      expect(snapshot.tasks).toHaveLength(32);
      expect(snapshot.tasks.some((task) => task.id === 'agent-0')).toBe(false);
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  // 【補足】キャッシュ無効化の検証: ファイルの上書きではディレクトリの mtime は変わらない
  // （expect でそれを明示的に確認している）。それでもファイル内容の変化を検知して
  // paused → completed に更新されること。ディレクトリ mtime だけでキャッシュ判定すると古い状態を返してしまう。
  it('refreshes a cached sidecar after an in-place status update', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-status-'));
    const sessionDir = path.join(projectDir, 'subagents', 'session-1');
    const metaPath = path.join(sessionDir, 'agent-stored.meta.json');
    const meta = {
      agentId: 'stored',
      agentType: 'general-purpose',
      description: 'stored agent',
      parentSessionId: 'session-1',
      parentAgentId: null,
      createdAt: '2026-08-26T00:00:00.000Z',
      status: 'running' as const,
      isBackgrounded: true,
    };
    try {
      fs.mkdirSync(sessionDir, { recursive: true });
      fs.writeFileSync(metaPath, JSON.stringify(meta));
      const first = await buildSessionAgentsStatus(
        'session-1',
        configWith([], [], projectDir),
      );
      expect(first.tasks[0]?.status).toBe('paused');

      const directoryMtimeNs = fs.statSync(sessionDir, {
        bigint: true,
      }).mtimeNs;
      fs.writeFileSync(
        metaPath,
        JSON.stringify({
          ...meta,
          status: 'completed',
          lastUpdatedAt: '2026-08-26T00:00:01.000Z',
        }),
      );
      expect(fs.statSync(sessionDir, { bigint: true }).mtimeNs).toBe(
        directoryMtimeNs,
      );
      const second = await buildSessionAgentsStatus(
        'session-1',
        configWith([], [], projectDir),
      );
      expect(second.tasks[0]?.status).toBe('completed');
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  // 【補足】一時的な読み込み失敗（EMFILE: 開いているファイルが多すぎる）を vi.spyOn で 1 回だけ発生させ、
  // その失敗結果（空一覧）がキャッシュされず、次回呼び出しで正しく読めることを検証する。
  it('does not cache a transient sidecar read failure', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-status-'));
    const sessionDir = path.join(projectDir, 'subagents', 'session-1');
    const metaPath = path.join(sessionDir, 'agent-stored.meta.json');
    try {
      fs.mkdirSync(sessionDir, { recursive: true });
      fs.writeFileSync(
        metaPath,
        JSON.stringify({
          agentId: 'stored',
          agentType: 'general-purpose',
          description: 'stored agent',
          parentSessionId: 'session-1',
          parentAgentId: null,
          createdAt: '2026-08-26T00:00:00.000Z',
          status: 'completed',
          isBackgrounded: true,
        }),
      );
      vi.spyOn(fs.promises, 'readFile').mockRejectedValueOnce(
        Object.assign(new Error('too many open files'), { code: 'EMFILE' }),
      );

      const first = await buildSessionAgentsStatus(
        'session-1',
        configWith([], [], projectDir),
      );
      vi.restoreAllMocks();
      const second = await buildSessionAgentsStatus(
        'session-1',
        configWith([], [], projectDir),
      );

      expect(first.tasks).toEqual([]);
      expect(second.tasks.map((task) => task.id)).toEqual(['stored']);
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  // 【補足】書きかけ等で壊れた JSON（'{'）のサイドカーを「無効」としてキャッシュしないこと。
  // ディレクトリ mtime が変わらない上書き修復でも、次回は 'repaired' が一覧に現れる。
  it('does not cache an invalid sidecar', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-status-'));
    const sessionDir = path.join(projectDir, 'subagents', 'session-1');
    const repairedMetaPath = path.join(sessionDir, 'agent-repaired.meta.json');
    const meta = (agentId: string) => ({
      agentId,
      agentType: 'general-purpose',
      description: `${agentId} agent`,
      parentSessionId: 'session-1',
      parentAgentId: null,
      createdAt: '2026-08-26T00:00:00.000Z',
      status: 'completed',
      isBackgrounded: true,
    });
    try {
      fs.mkdirSync(sessionDir, { recursive: true });
      fs.writeFileSync(
        path.join(sessionDir, 'agent-stored.meta.json'),
        JSON.stringify(meta('stored')),
      );
      fs.writeFileSync(repairedMetaPath, '{');

      const first = await buildSessionAgentsStatus(
        'session-1',
        configWith([], [], projectDir),
      );
      const directoryMtimeNs = fs.statSync(sessionDir, {
        bigint: true,
      }).mtimeNs;
      fs.writeFileSync(repairedMetaPath, JSON.stringify(meta('repaired')));
      expect(fs.statSync(sessionDir, { bigint: true }).mtimeNs).toBe(
        directoryMtimeNs,
      );
      const second = await buildSessionAgentsStatus(
        'session-1',
        configWith([], [], projectDir),
      );

      expect(first.tasks.map((task) => task.id)).toEqual(['stored']);
      expect(second.tasks.map((task) => task.id).sort()).toEqual([
        'repaired',
        'stored',
      ]);
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  // 【補足】セッション ID はファイル名用にサニタイズされるため、'feat.x' と 'feat_x' は同じディレクトリ
  // （subagents/feat_x）に対応してしまう。キャッシュキーにセッション ID 自体も含め、さらに
  // parentSessionId を照合することで、別セッションのサイドカーが混ざらないことを検証する。
  it('does not share cached sidecars between colliding session directories', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-status-'));
    const sessionDir = path.join(projectDir, 'subagents', 'feat_x');
    try {
      fs.mkdirSync(sessionDir, { recursive: true });
      fs.writeFileSync(
        path.join(sessionDir, 'agent-stored.meta.json'),
        JSON.stringify({
          agentId: 'stored',
          agentType: 'general-purpose',
          description: 'stored agent',
          parentSessionId: 'feat.x',
          parentAgentId: null,
          createdAt: '2026-08-26T00:00:00.000Z',
          status: 'completed',
          isBackgrounded: true,
        }),
      );

      expect(
        (
          await buildSessionAgentsStatus(
            'feat.x',
            configWith([], [], projectDir),
          )
        ).tasks,
      ).toHaveLength(1);
      expect(
        (
          await buildSessionAgentsStatus(
            'feat_x',
            configWith([], [], projectDir),
          )
        ).tasks,
      ).toEqual([]);
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  // 【補足】一時停止（paused）扱いのエージェントの実行時間（runtimeMs）は、現在時刻ではなく
  // 最終更新時刻（lastUpdatedAt）までで固定されること。第 3 引数の now を 1 分後に進めても、
  // キャッシュ経由の 2 回目も 1,000ms のまま（止まっているのに時間が増え続ける表示を防ぐ）。
  it('freezes a persisted paused agent duration at its last update', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-status-'));
    const sessionDir = path.join(projectDir, 'subagents', 'session-1');
    try {
      fs.mkdirSync(sessionDir, { recursive: true });
      fs.writeFileSync(
        path.join(sessionDir, 'agent-paused.meta.json'),
        JSON.stringify({
          agentId: 'paused',
          agentType: 'general-purpose',
          description: 'paused agent',
          parentSessionId: 'session-1',
          parentAgentId: null,
          createdAt: '2026-08-26T00:00:00.000Z',
          lastUpdatedAt: '2026-08-26T00:00:01.000Z',
          status: 'running',
          isBackgrounded: true,
        }),
      );

      const first = await buildSessionAgentsStatus(
        'session-1',
        configWith([], [], projectDir),
        Date.parse('2026-08-26T00:00:02.000Z'),
      );
      const cached = await buildSessionAgentsStatus(
        'session-1',
        configWith([], [], projectDir),
        Date.parse('2026-08-26T00:01:00.000Z'),
      );

      expect(first.tasks[0]).toMatchObject({
        status: 'paused',
        runtimeMs: 1_000,
      });
      expect(cached.tasks[0]).toMatchObject({
        status: 'paused',
        runtimeMs: 1_000,
      });
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  // 【補足】paused のサイドカーにも終了済みと同様に 32 件の上限がかかることを検証する。
  it('retains only the newest paused sidecars', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-status-'));
    const sessionDir = path.join(projectDir, 'subagents', 'session-1');
    try {
      fs.mkdirSync(sessionDir, { recursive: true });
      for (let index = 0; index < 33; index += 1) {
        fs.writeFileSync(
          path.join(sessionDir, `agent-paused-${index}.meta.json`),
          JSON.stringify({
            agentId: `paused-${index}`,
            agentType: 'general-purpose',
            description: `paused ${index}`,
            parentSessionId: 'session-1',
            parentAgentId: null,
            createdAt: '2026-08-26T00:00:00.000Z',
            lastUpdatedAt: new Date(
              Date.parse('2026-08-26T00:00:00.000Z') + index,
            ).toISOString(),
            status: 'paused',
            isBackgrounded: true,
          }),
        );
      }

      const snapshot = await buildSessionAgentsStatus(
        'session-1',
        configWith([], [], projectDir),
      );

      expect(snapshot.tasks).toHaveLength(32);
      expect(snapshot.tasks.some((task) => task.id === 'paused-0')).toBe(false);
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });
});

// 【補足】ディスクに保存済みのワークフロー実行（失敗で終了した 'wf_saved'）のスナップショットを作るファクトリ。
// buildSessionTasksStatus の第 4 引数（履歴として渡す保存済みスナップショット）に使う。
function workflowSnapshot(
  overrides: Partial<WorkflowSnapshot> = {},
): WorkflowSnapshot {
  return {
    runId: 'wf_saved',
    meta: { name: 'review-and-fix', description: 'Review and fix' },
    status: 'failed',
    script: 'return 1;',
    phases: ['Inspect'],
    phaseVisits: [
      {
        id: 'phase-1',
        index: 0,
        title: 'Inspect',
        startedAt: 500,
        endedAt: 900,
      },
    ],
    dispatches: [],
    agentsDispatched: 2,
    agentsCompleted: 1,
    agentsRespawned: 1,
    tokensSpent: 900,
    tokenBudgetTotal: 4_000,
    perPhaseTokens: [],
    recentLogs: [],
    events: [
      {
        id: 'event-1',
        type: 'workflow-failed',
        at: 1_000,
        error: 'Review failed',
      },
    ],
    startTime: 500,
    endTime: 1_000,
    ...overrides,
  };
}

// 【補足】モニタータスク 1 件だけを登録した Config で buildSessionTasksStatus を実行し、
// monitor 種別のエントリを取り出すヘルパー。戻り値型の `Extract<..., { kind: 'monitor' }>` は、
// 判別可能ユニオン（discriminated union）から kind が 'monitor' のメンバー型だけを取り出す型演算
// （Java の instanceof による絞り込みを型レベルで行うイメージ）。
function serializedMonitor(
  monitor: MonitorTask,
): Extract<
  ReturnType<typeof buildSessionTasksStatus>['tasks'][number],
  { kind: 'monitor' }
> {
  const config = {
    getBackgroundTaskRegistry: () => ({ getAll: () => [] }),
    getBackgroundShellRegistry: () => ({ getAll: () => [] }),
    getMonitorRegistry: () => ({ getAll: () => [monitor] }),
    getWorkflowRunRegistry: () => ({ list: () => [] }),
  } as unknown as Config;
  return buildSessionTasksStatus('session-1', config, 2_000).tasks.find(
    (task) => task.kind === 'monitor',
  ) as Extract<
    ReturnType<typeof buildSessionTasksStatus>['tasks'][number],
    { kind: 'monitor' }
  >;
}

// 【補足】エージェントタスクをシリアライズし、agent 種別だけを返すヘルパー。
// filter のコールバック `(t): t is ServeSessionAgentTaskStatus => ...` は型ガード（type predicate）で、
// 戻り値の配列型を絞り込むために使う。
function serializedAgents(agents: AgentTask[]): ServeSessionAgentTaskStatus[] {
  const snapshot = buildSessionTasksStatus(
    'session-1',
    configWith(agents),
    2_000,
  );
  return snapshot.tasks.filter(
    (t): t is ServeSessionAgentTaskStatus => t.kind === 'agent',
  );
}

// 【補足】エージェントの系譜（lineage: 親エージェント ID・親の名前・入れ子の深さ）のシリアライズを検証する。
// クライアントがサブエージェントの入れ子構造をツリー表示するために使う情報。
describe('buildSessionTasksStatus agent lineage', () => {
  // 【補足】入れ子のエージェント（子）には parentAgentId / parentName / depth が載り、トップレベルには載らない。
  it('carries parentAgentId, parentName and depth for a nested agent', () => {
    const [parent, child] = serializedAgents([
      agentTask({ id: 'parent-1', agentId: 'parent-1' }),
      agentTask({
        id: 'child-1',
        agentId: 'child-1',
        parentAgentId: 'parent-1',
        parentName: 'general-purpose',
        depth: 1,
        startTime: 1_500,
      }),
    ]);
    expect(parent.parentAgentId).toBeUndefined();
    expect(child.parentAgentId).toBe('parent-1');
    expect(child.parentName).toBe('general-purpose');
    expect(child.depth).toBe(1);
  });

  // 【補足】null（トップレベル起動）はキー自体を出さない（`'key' in obj` で存在しないことを確認）。
  it('normalizes a null parentAgentId (top-level launch) to absent', () => {
    const [task] = serializedAgents([agentTask({ parentAgentId: null })]);
    expect('parentAgentId' in task).toBe(false);
  });

  // 【補足】系譜情報を持たない旧エントリでは、系譜のキーを一切出さない（undefined キーを含めない）。
  it('omits all lineage keys for legacy entries without them', () => {
    const [task] = serializedAgents([agentTask()]);
    expect('parentAgentId' in task).toBe(false);
    expect('parentName' in task).toBe(false);
    expect('depth' in task).toBe(false);
  });

  // 【補足】depth: 0 は falsy だが「欠落」ではないので落とさずに出力すること
  // （`if (depth)` のような判定で 0 を捨てるバグを防ぐ回帰テスト）。
  it('serializes depth 0 explicitly rather than dropping it', () => {
    const [task] = serializedAgents([
      agentTask({ parentAgentId: null, depth: 0 }),
    ]);
    expect(task.depth).toBe(0);
  });

  // 【補足】エージェントを起動したツール呼び出しの ID（toolUseId）を出し、クライアントがツール呼び出しと対応付けられるようにする。
  it('exposes the parent tool call that launched an agent', () => {
    const [task] = serializedAgents([agentTask({ toolUseId: 'call-1' })]);
    expect(task.toolUseId).toBe('call-1');
  });
});

// 【補足】モニタータスク（ログ監視などのバックグラウンド監視）とツール呼び出しの対応付けを検証する。
describe('buildSessionTasksStatus monitor correlation', () => {
  it('exposes the tool call that launched a monitor', () => {
    const task = serializedMonitor({
      kind: 'monitor',
      id: 'mon_0123456789abcdef',
      description: 'watch logs',
      status: 'running',
      startTime: 1_000,
      command: 'tail -f app.log',
      eventCount: 0,
      lastEventTime: 1_000,
      droppedLines: 0,
      toolUseId: 'monitor-call-1',
    } as MonitorTask);

    expect(task.toolUseId).toBe('monitor-call-1');
  });
});

// 【補足】ワークフロー実行（フェーズ・ディスパッチ・呼び出しのグラフ）のシリアライズを検証する。
// ライブ（実行中レジストリ）と保存済み履歴（第 4 引数）の両方を扱い、includeWorkflows で出力を切り替える。
describe('buildSessionTasksStatus workflow graph', () => {
  // 【補足】別のチャットから閲覧したプロジェクト履歴では、元の所有セッション（parentSessionId）を保持する。
  // parentSessionId を持たない旧スナップショットではプロパティ自体を出さない。
  it('preserves the owner of project history viewed from another chat', () => {
    const source = { ...workflowSnapshot(), parentSessionId: 'original-chat' };
    const result = buildSessionTasksStatus(
      'viewing-chat',
      configWith([]),
      2_000,
      [source],
      { includeWorkflows: true },
    );
    expect(result.tasks[0]).toMatchObject({ parentSessionId: 'original-chat' });
    const legacy = buildSessionTasksStatus(
      'viewing-chat',
      configWith([]),
      2_000,
      [workflowSnapshot()],
      { includeWorkflows: true },
    );
    expect(legacy.tasks[0]).not.toHaveProperty('parentSessionId');
  });

  // 【補足】履歴スナップショットの相関情報（toolUseId・sourceRef・workflowCalls・dispatches の stepId 等）が
  // 出力に引き継がれ、かつ元オブジェクトとは別インスタンス（not.toBe）＝コピーであることを検証する。
  // 内部状態を外部へ参照共有すると、後でクライアント向けデータが書き換わる危険があるため。
  it('preserves independent correlation records in historical task snapshots', () => {
    const source = workflowSnapshot({
      toolUseId: 'exact-tool-call',
      sourceRef: { id: 'flow', revision: 'rev-1' },
      workflowCalls: [
        {
          id: 'call-1',
          stepId: 'outer',
          workflowName: 'ext:check',
          status: 'completed',
          startedAt: 500,
          endedAt: 900,
        },
      ],
      workflowCallsTruncated: true,
      dispatches: [
        {
          id: 'dispatch-1',
          phaseVisitId: null,
          label: 'check',
          prompt: 'check',
          status: 'cached',
          stepId: 'inner',
          workflowCallId: 'call-1',
          dependsOn: [],
          queuedAt: 600,
        },
      ],
    });
    const snapshot = buildSessionTasksStatus(
      'session-1',
      configWith([]),
      2_000,
      [source],
      { includeWorkflows: true },
    );
    const entry = snapshot.tasks.find((task) => task.kind === 'workflow');
    expect(entry).toMatchObject({
      id: source.runId,
      toolUseId: 'exact-tool-call',
      sourceRef: { id: 'flow', revision: 'rev-1' },
      workflowCalls: [{ id: 'call-1', stepId: 'outer', status: 'completed' }],
      workflowCallsTruncated: true,
      dispatches: [
        { stepId: 'inner', workflowCallId: 'call-1', status: 'cached' },
      ],
    });
    expect(entry?.sourceRef).not.toBe(source.sourceRef);
    expect(entry?.workflowCalls?.[0]).not.toBe(source.workflowCalls?.[0]);
    expect(entry?.dispatches[0]).not.toBe(source.dispatches?.[0]);
  });

  // 【補足】ワークフロー定義（meta.phases）で宣言されたフェーズを plannedPhases として出す。
  // 出すのは title と detail だけで、model など内部向けの項目は除く。meta.phases が無ければキー自体を出さない。
  it('carries the declared phases of live and saved runs, title and detail only', () => {
    const meta = {
      name: 'review-and-fix',
      description: 'Review and fix',
      phases: [
        {
          title: 'Review',
          detail: 'One reviewer per dimension',
          model: 'fast',
        },
        { title: 'Fix' },
      ],
    };
    const live = {
      kind: 'workflow',
      id: 'wf_live',
      runId: 'wf_live',
      description: 'review-and-fix',
      meta,
      status: 'running',
      startTime: 1_000,
      isBackgrounded: true,
      currentPhase: null,
      phases: [],
      phaseVisits: [],
      dispatches: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      tokensSpent: 0,
      tokenBudgetTotal: null,
      recentLogs: [],
      events: [],
      pendingApprovals: [],
    } as unknown as WorkflowTask;
    const expected = [
      { title: 'Review', detail: 'One reviewer per dimension' },
      { title: 'Fix' },
    ];

    const snapshot = buildSessionTasksStatus(
      'session-1',
      configWith([], [live]),
      2_000,
      [workflowSnapshot({ meta })],
      { includeWorkflows: true },
    );

    const byId = new Map(snapshot.tasks.map((task) => [task.id, task]));
    expect(byId.get('wf_live')).toMatchObject({ plannedPhases: expected });
    expect(byId.get('wf_saved')).toMatchObject({ plannedPhases: expected });
    expect(
      buildSessionTasksStatus(
        'session-1',
        configWith([]),
        2_000,
        [workflowSnapshot()],
        {
          includeWorkflows: true,
        },
      ).tasks[0],
    ).not.toHaveProperty('plannedPhases');
  });

  // 【補足】includeWorkflows を指定しない呼び出し元にはワークフローを含めない（オプトイン方式）。
  it('omits workflow tasks unless the caller opts in', () => {
    const snapshot = buildSessionTasksStatus(
      'session-1',
      configWith([]),
      2_000,
      [workflowSnapshot()],
    );

    expect(snapshot.tasks).toEqual([]);
  });

  // 【補足】実行中ワークフローのグラフ全体（フェーズ訪問 phaseVisits・ディスパッチの依存関係 dependsOn・
  // 承認待ち pendingApprovals・イベント）をシリアライズできることを検証する。
  // meta がまだ無い（スクリプトがメタデータを宣言する前）場合は、保存名 workflowName を label に使う。
  // abortController や perPhaseTokens（Map）など内部専用の値は出力に含めない前提【推測】。
  it('uses the saved name before metadata is available and exposes the workflow graph', () => {
    const workflow = {
      kind: 'workflow',
      id: 'wf_graph',
      runId: 'wf_graph',
      parentSessionId: 'live-chat',
      toolUseId: 'workflow-call-1',
      description: 'wf_graph',
      meta: null,
      status: 'running',
      startTime: 1_000,
      isBackgrounded: true,
      currentPhase: 'Review',
      phases: ['Inspect', 'Review'],
      phaseVisits: [
        {
          id: 'phase-1',
          index: 0,
          title: 'Inspect',
          startedAt: 1_000,
          endedAt: 1_200,
        },
        { id: 'phase-2', index: 1, title: 'Review', startedAt: 1_200 },
      ],
      currentPhaseVisitId: 'phase-2',
      dispatches: [
        {
          id: 'dispatch-1',
          phaseVisitId: 'phase-1',
          label: 'Scope mapper',
          prompt: 'Inspect the repository',
          status: 'completed',
          dependsOn: [],
          queuedAt: 1_010,
          startedAt: 1_020,
          endedAt: 1_100,
        },
        {
          id: 'dispatch-2',
          phaseVisitId: 'phase-2',
          label: 'Correctness',
          prompt: 'Review correctness',
          subagentId: 'correctness-agent-1',
          status: 'running',
          dependsOn: ['dispatch-1'],
          queuedAt: 1_210,
          startedAt: 1_220,
        },
      ],
      agentsDispatched: 2,
      agentsCompleted: 1,
      agentsRespawned: 3,
      recentLogs: ['Review started'],
      events: [
        {
          id: 'event-1',
          type: 'log',
          at: 1_250,
          message: 'Review started',
        },
        {
          id: 'event-2',
          type: 'approval-requested',
          at: 1_300,
          name: 'write_file',
          dispatchId: 'dispatch-2',
        },
      ],
      tokensSpent: 1_200,
      tokenBudgetTotal: 8_000,
      perPhaseTokens: new Map(),
      script: '',
      workflowName: 'review-and-fix',
      sourceRunId: 'wf_source',
      startMode: 'rerun',
      pendingApprovals: [
        {
          approvalId: 'wfap-1',
          subagentId: 'correctness-agent-1',
          callId: 'call-1',
          name: 'write_file',
          description: 'Update the implementation',
          confirmationDetails: {} as never,
          at: 1_300,
        },
      ],
      outputOffset: 0,
      notified: false,
      outputFile: '',
      abortController: new AbortController(),
    } as WorkflowTask;

    const snapshot = buildSessionTasksStatus(
      'session-1',
      configWith([], [workflow]),
      2_000,
      [],
      { includeWorkflows: true },
    );
    const task = snapshot.tasks.find(
      (candidate) => candidate.kind === 'workflow',
    );

    expect(task).toMatchObject({
      kind: 'workflow',
      id: 'wf_graph',
      parentSessionId: 'live-chat',
      toolUseId: 'workflow-call-1',
      workflowName: 'review-and-fix',
      label: 'review-and-fix',
      currentPhase: 'Review',
      agentsDispatched: 2,
      agentsCompleted: 1,
      agentsRespawned: 3,
      tokensSpent: 1_200,
      tokenBudgetTotal: 8_000,
      sourceRunId: 'wf_source',
      startMode: 'rerun',
      phaseVisits: [
        { id: 'phase-1', title: 'Inspect' },
        { id: 'phase-2', title: 'Review' },
      ],
      dispatches: [
        { id: 'dispatch-1', status: 'completed', dependsOn: [] },
        {
          id: 'dispatch-2',
          status: 'running',
          subagentId: 'correctness-agent-1',
          dependsOn: ['dispatch-1'],
        },
      ],
      pendingApprovalCount: 1,
      pendingApprovals: [
        {
          approvalId: 'wfap-1',
          subagentId: 'correctness-agent-1',
          name: 'write_file',
          description: 'Update the implementation',
        },
      ],
      events: [
        {
          id: 'event-1',
          type: 'log',
          at: 1_250,
          message: 'Review started',
        },
        {
          id: 'event-2',
          type: 'approval-requested',
          at: 1_300,
          name: 'write_file',
          dispatchId: 'dispatch-2',
        },
      ],
    });
  });

  // 【補足】保存済みのワークフロー実行を isHistorical: true の読み取り専用履歴として復元する。
  // runtimeMs は endTime - startTime（1,000 - 500 = 500）で計算される。
  it('restores persisted workflow runs as read-only task history', () => {
    const snapshot = buildSessionTasksStatus(
      'session-1',
      configWith([]),
      2_000,
      [
        workflowSnapshot({
          meta: null,
          toolUseId: 'workflow-call-1',
          workflowName: 'review-and-fix',
          description: 'wf_saved',
        }),
      ],
      { includeWorkflows: true },
    );

    expect(snapshot.tasks).toEqual([
      expect.objectContaining({
        kind: 'workflow',
        id: 'wf_saved',
        toolUseId: 'workflow-call-1',
        label: 'review-and-fix',
        status: 'failed',
        runtimeMs: 500,
        isHistorical: true,
        agentsDispatched: 2,
        agentsCompleted: 1,
        agentsRespawned: 1,
        tokensSpent: 900,
        events: [
          {
            id: 'event-1',
            type: 'workflow-failed',
            at: 1_000,
            error: 'Review failed',
          },
        ],
      }),
    ]);
  });

  // A host decides before asking whether a history entry can be restarted;
  // the args themselves stay on disk, since they can be large.
  //
  // 日本語
  // ホストは、履歴エントリを再実行できるかを（問い合わせる前に）判断する。
  // 引数（args）自体は大きくなりうるのでディスクに残し、送信しない。
  // 【補足】4 パターンを検証する:
  // - wf_kept: 引数を記録済み → 再実行可能。args そのものは送らない
  // - wf_none: 引数なしで記録済み → 再実行可能
  // - wf_omitted: 大きすぎる等で省略された → argsOmitted（理由）と argsUnavailable（結論）の両方
  // - wf_legacy: 引数保存導入前の記録 → 有無を判断できないので argsUnavailable のみ
  it('says when a history entry could not keep its args, and never carries the args', () => {
    const { tasks } = buildSessionTasksStatus(
      'session-1',
      configWith([]),
      2_000,
      [
        workflowSnapshot({
          runId: 'wf_kept',
          args: { prompt: 'secret' },
          argsRecorded: true,
        }),
        workflowSnapshot({ runId: 'wf_none', argsRecorded: true }),
        workflowSnapshot({ runId: 'wf_omitted', argsOmitted: true }),
        // Written before args were kept: it cannot say whether there were any.
        // 引数を保存するようになる前に書かれた記録: 引数があったかどうかを判断できない。
        workflowSnapshot({ runId: 'wf_legacy' }),
      ],
      { includeWorkflows: true },
    );
    const at = (id: string) => tasks.find((task) => task.id === id);

    expect(at('wf_kept')).not.toHaveProperty('args');
    expect(at('wf_kept')).not.toHaveProperty('argsOmitted');
    expect(at('wf_kept')).not.toHaveProperty('argsUnavailable');
    expect(at('wf_none')).not.toHaveProperty('argsUnavailable');
    // `argsOmitted` stays as the reason; `argsUnavailable` is the answer.
    // `argsOmitted` は理由として残し、`argsUnavailable` が（再実行できるかへの）答えとなる。
    expect(at('wf_omitted')).toMatchObject({
      id: 'wf_omitted',
      argsOmitted: true,
      argsUnavailable: true,
    });
    expect(at('wf_omitted')).not.toHaveProperty('args');
    expect(at('wf_legacy')).toMatchObject({ argsUnavailable: true });
    expect(at('wf_legacy')).not.toHaveProperty('argsOmitted');
  });

  // The other end of the contract `acpAgent.test.ts` pins: the daemon
  // refuses on `snapshotArgsUnavailable`, and what a client sees has to be
  // that same answer rather than a second spelling of the question.
  //
  // 日本語
  // `acpAgent.test.ts` が固定している契約のもう一方の端。デーモンは `snapshotArgsUnavailable` を
  // 根拠に（再実行を）拒否するので、クライアントが目にする値も同じ判定結果でなければならず、
  // 同じ問いを別の書き方で再実装したものであってはならない。
  // 【補足】各スナップショットについて、出力の argsUnavailable と core の snapshotArgsUnavailable() の結果が
  // 一致することをループで確認する（判定ロジックの二重実装による食い違いを防ぐ）。
  it('puts the daemon-side predicate on the wire, computed rather than restated', () => {
    const snapshots = [
      workflowSnapshot({ runId: 'wf_a', args: { q: 1 }, argsRecorded: true }),
      workflowSnapshot({ runId: 'wf_b', argsRecorded: true }),
      workflowSnapshot({ runId: 'wf_c', argsOmitted: true }),
      workflowSnapshot({ runId: 'wf_d' }),
    ];
    const { tasks } = buildSessionTasksStatus(
      'session-1',
      configWith([]),
      2_000,
      snapshots,
      { includeWorkflows: true },
    );

    for (const snapshot of snapshots) {
      const task = tasks.find((entry) => entry.id === snapshot.runId);
      expect({
        runId: snapshot.runId,
        marked: (task as { argsUnavailable?: true }).argsUnavailable === true,
      }).toEqual({
        runId: snapshot.runId,
        marked: snapshotArgsUnavailable(snapshot) !== undefined,
      });
    }
  });

  // 【補足】同じ runId がメモリ上（ライブ）と保存済み履歴の両方にある場合、ライブ側を優先して 1 件にまとめ、
  // isHistorical を付けないことを検証する（重複表示と古い値の表示を防ぐ）。
  it('prefers the in-memory workflow task over a persisted duplicate', () => {
    const workflow = {
      kind: 'workflow',
      id: 'wf_saved',
      runId: 'wf_saved',
      description: 'Live entry',
      meta: { name: 'review-and-fix', description: 'Review and fix' },
      status: 'completed',
      startTime: 500,
      endTime: 1_100,
      isBackgrounded: true,
      currentPhase: null,
      phases: [],
      phaseVisits: [],
      currentPhaseVisitId: null,
      dispatches: [],
      agentsDispatched: 3,
      agentsCompleted: 3,
      recentLogs: [],
      events: [],
      tokensSpent: 1_200,
      tokenBudgetTotal: 4_000,
      perPhaseTokens: new Map(),
      script: '',
      pendingApprovals: [],
      outputOffset: 0,
      notified: true,
      outputFile: '',
      abortController: new AbortController(),
    } as WorkflowTask;

    const snapshot = buildSessionTasksStatus(
      'session-1',
      configWith([], [workflow]),
      2_000,
      [workflowSnapshot()],
      { includeWorkflows: true },
    );
    const workflows = snapshot.tasks.filter(
      (candidate) => candidate.kind === 'workflow',
    );

    expect(workflows).toHaveLength(1);
    expect(workflows[0]).toMatchObject({
      id: 'wf_saved',
      agentsCompleted: 3,
      tokensSpent: 1_200,
    });
    expect(workflows[0]).not.toHaveProperty('isHistorical');
  });

  // 【補足】スケジュール済みタスク（scheduledTasks）の検証。セッションスコープの cron ジョブと
  // ウェイクアップ（'@wakeup': 指定時刻に 1 回だけ起こす予約）を含め、永続（durable）ジョブは除外する。
  // - cron の nextRunAt は cron 式から計算（ここでは */5 で 08:00 ちょうど = now）
  // - wakeup の nextRunAt は fireAtMs、expiresAt が Infinity なら null に正規化（JSON は Infinity を表せないため）
  it('includes active session-scoped cron jobs and wakeups while excluding durable jobs', () => {
    const now = Date.parse('2026-06-01T08:00:00Z');
    const cfg = {
      ...configWith([]),
      isCronEnabled: () => true,
      getCronScheduler: () => ({
        list: () => [
          {
            id: 'durable-1',
            cronExpr: '*/5 * * * *',
            prompt: 'durable check',
            recurring: true,
            durable: true,
            createdAt: now - 60_000,
            expiresAt: Infinity,
            jitterMs: 0,
          },
          {
            id: 'wakeup-1',
            cronExpr: '@wakeup',
            prompt: 'check deploy again',
            recurring: false,
            durable: false,
            createdAt: now - 10_000,
            expiresAt: Infinity,
            jitterMs: 0,
            fireAtMs: now + 90_000,
          },
          {
            id: 'session-cron-1',
            cronExpr: '*/5 * * * *',
            prompt: 'poll build status',
            recurring: true,
            durable: false,
            createdAt: now - 30_000,
            expiresAt: now + 3_600_000,
            lastFiredAt: now - 15_000,
            jitterMs: 0,
            gate: 'git status -s',
          },
        ],
      }),
    } as unknown as Config;

    const snapshot = buildSessionTasksStatus('session-1', cfg, now);
    expect(snapshot.scheduledTasks).toHaveLength(2);
    expect(snapshot.scheduledTasks?.[0]).toMatchObject({
      id: 'session-cron-1',
      source: 'cron',
      cronExpr: '*/5 * * * *',
      prompt: 'poll build status',
      recurring: true,
      expiresAt: now + 3_600_000,
      lastFiredAt: now - 15_000,
      gate: 'git status -s',
    });
    expect(snapshot.scheduledTasks?.[0]?.nextRunAt).toBe(now);
    expect(snapshot.scheduledTasks?.[1]).toEqual({
      id: 'wakeup-1',
      source: 'wakeup',
      cronExpr: '@wakeup',
      prompt: 'check deploy again',
      recurring: false,
      createdAt: now - 10_000,
      expiresAt: null,
      lastFiredAt: null,
      nextRunAt: now + 90_000,
      enabled: true,
    });
  });

  // 【補足】cron 機能が無効なら、スケジューラにジョブが残っていても scheduledTasks を空配列で返す。
  // undefined ではなく空配列にすることで、クライアントは「無い」と確定的に判断できる（authoritative）。
  it('returns an authoritative empty scheduledTasks snapshot when cron is disabled', () => {
    const cfg = {
      ...configWith([]),
      isCronEnabled: () => false,
      getCronScheduler: () => ({
        list: () => [
          {
            id: 'session-cron-1',
            cronExpr: '*/5 * * * *',
            prompt: 'ignored',
            recurring: true,
            durable: false,
            createdAt: 100,
            expiresAt: Infinity,
            jitterMs: 0,
          },
        ],
      }),
    } as unknown as Config;

    const snapshot = buildSessionTasksStatus('session-1', cfg, 2_000);
    expect(snapshot.scheduledTasks).toEqual([]);
  });

  // 【補足】スケジューラ自体が停止（disabled: true）していれば、待機中の cron を enabled: false として示す
  // （一覧には出すが、実行されないことをクライアントに伝える）。
  it('marks a scheduler-disabled pending cron as not enabled', () => {
    const cfg = {
      ...configWith([]),
      isCronEnabled: () => true,
      getCronScheduler: () => ({
        disabled: true,
        list: () => [
          {
            id: 'stopped-cron',
            cronExpr: '*/5 * * * *',
            prompt: 'must not run',
            recurring: true,
            durable: false,
            createdAt: 100,
            expiresAt: Infinity,
            jitterMs: 0,
          },
        ],
      }),
    } as unknown as Config;

    const snapshot = buildSessionTasksStatus('session-1', cfg, 2_000);
    expect(snapshot.scheduledTasks).toEqual([
      expect.objectContaining({
        id: 'stopped-cron',
        source: 'cron',
        enabled: false,
      }),
    ]);
  });
});
