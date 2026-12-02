/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッションで動いているバックグラウンドタスク（サブエージェント・シェル・モニター・
// ワークフロー・スケジュール済みタスク）の状態を、ACP / HTTP デーモン（serve）の状態取得 API 用の
// JSON 形式（acp-bridge/status の ServeSession*Status 型）にシリアライズする。
// - buildSessionTasksStatus(): メモリ上の各レジストリから現在のタスク一覧を作る（同期処理）。
// - buildSessionAgentsStatus(): メモリ上のエージェントに加えて、ディスク上のサブエージェントのメタデータ
//   （サイドカーファイル `agent-<id>.meta.json`）も読み、過去・停止中のエージェントも含めた一覧を作る。
// 呼び出し元: packages/cli/src/acp-integration/acpAgent.ts の同名 private メソッド（状態取得の拡張メソッド処理）。
// 出力は外部（クライアント）へ送るため、内部オブジェクトをそのまま渡さずスプレッド等でコピーして共有を断つ。
import {
  buildBackgroundEntryLabel,
  getSubagentSessionDir,
  MAX_AGENT_TRACE_NODES,
  MAX_RETAINED_TERMINAL_AGENTS,
  readAgentMetaAsync,
  sanitizeFilenameComponent,
  snapshotArgsUnavailable,
  type AgentTask,
  type Config,
  type MonitorTask,
  type ShellTask,
  type WorkflowSnapshot,
  type WorkflowTask,
} from '@qwen-code/qwen-code-core';
import {
  nextCronJobFireMs,
  type CronJob,
} from '@qwen-code/qwen-code-core/services/cronScheduler.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import pLimit from 'p-limit';
import {
  STATUS_SCHEMA_VERSION,
  type ServeSessionAgentsStatus,
  type ServeSessionAgentTaskStatus,
  type ServeSessionMonitorTaskStatus,
  type ServeSessionScheduledTaskStatus,
  type ServeSessionShellTaskStatus,
  type ServeSessionTaskStatus,
  type ServeSessionTasksStatus,
  type ServeSessionWorkflowTaskStatus,
} from '@qwen-code/acp-bridge/status';

// 【補足】サイドカー読み込み結果のキャッシュ（モジュールレベルのシングルトン）。
// キー: `<ディレクトリ>\0<セッションID>`。ディレクトリの更新時刻（ナノ秒、bigint）と各メタファイルの内容
// （JSON 文字列の署名）が変わっていなければ、前回のタスク一覧を再利用してディスク走査を省く。
// 最大 20 エントリで、超えたら挿入順が最も古いものから捨てる（Map は挿入順を保つので簡易 LRU になる）。
// 同時に読むメタファイルは最大 8 個（p-limit で並行数を制限し、ファイルディスクリプタの枯渇を防ぐ）。
const MAX_AGENT_SIDECAR_CACHE_ENTRIES = 20;
const MAX_AGENT_SIDECAR_READ_CONCURRENCY = 8;
const agentSidecarCache = new Map<
  string,
  {
    directoryMtimeNs: bigint;
    tasks: ServeSessionAgentTaskStatus[];
    metaSignatures: Map<string, string>;
  }
>();

// 【補足】実行時間（ミリ秒）。終了していなければ now までの経過時間。負にならないよう 0 で下限を取る。
function runtimeMs(
  entry: { startTime: number; endTime?: number },
  now: number,
): number {
  return Math.max(0, (entry.endTime ?? now) - entry.startTime);
}

/** Include `{key: value}` in a spread only when `value` is defined; empty object otherwise. （`value` が定義されているときだけスプレッドに `{key: value}` を含め、そうでなければ空オブジェクトを返す） */
// 【補足】`{ [P in K]: V }` はマップ型（mapped type）で、キー名 K を持つオブジェクト型を表す。
// JSON に `"key": undefined` を残さないための小道具で、このファイルの ...optionalField(...) で多用される。
function optionalField<K extends string, V>(
  key: K,
  value: V | undefined,
): { [P in K]: V } | Record<string, never> {
  return value !== undefined
    ? ({ [key]: value } as { [P in K]: V })
    : ({} as Record<string, never>);
}

// 【補足】表示するエージェントタスクを絞り込み、開始時刻順に並べる。
// - running（実行中）はすべて残す。
// - paused（一時停止）と、終了済み（completed / failed / cancelled）は、それぞれ新しい順に最大
//   MAX_RETAINED_TERMINAL_AGENTS 件だけ残す（古い履歴で一覧が膨らみ続けないように）。
// 並び替えの `a || b` は、前の比較が 0（同順）のときだけ次のキーで比較する多段ソートのイディオム。
function retainAgentTasks(
  tasks: ServeSessionAgentTaskStatus[],
): ServeSessionAgentTaskStatus[] {
  const pausedIds = new Set(
    tasks
      .filter((task) => task.status === 'paused')
      .sort(
        (a, b) =>
          (b.endTime ?? b.startTime) - (a.endTime ?? a.startTime) ||
          b.id.localeCompare(a.id),
      )
      .slice(0, MAX_RETAINED_TERMINAL_AGENTS)
      .map((task) => task.id),
  );
  const terminalIds = new Set(
    tasks
      .filter(
        (task) =>
          task.status === 'completed' ||
          task.status === 'failed' ||
          task.status === 'cancelled',
      )
      .sort(
        (a, b) =>
          (b.endTime ?? b.startTime) - (a.endTime ?? a.startTime) ||
          b.startTime - a.startTime ||
          b.id.localeCompare(a.id),
      )
      .slice(0, MAX_RETAINED_TERMINAL_AGENTS)
      .map((task) => task.id),
  );
  return tasks
    .filter(
      (task) =>
        task.status === 'running' ||
        pausedIds.has(task.id) ||
        terminalIds.has(task.id),
    )
    .sort((a, b) => a.startTime - b.startTime || a.id.localeCompare(b.id));
}

// 【補足】メモリ上のサブエージェントタスク（AgentTask）を状態 API 用の形に変換する。
function serializeAgentTask(
  entry: AgentTask,
  now: number,
): ServeSessionAgentTaskStatus {
  return {
    kind: 'agent',
    id: entry.id,
    label: buildBackgroundEntryLabel(entry),
    description: entry.description,
    status: entry.status,
    startTime: entry.startTime,
    runtimeMs: runtimeMs(entry, now),
    outputFile: entry.outputFile,
    ...optionalField('endTime', entry.endTime),
    ...optionalField('subagentType', entry.subagentType),
    isBackgrounded: entry.isBackgrounded,
    // Nested-agent lineage for client-side tree rendering. AgentTask uses
    // `null` parentAgentId for top-level launches — normalize to absent.
    // 日本語: クライアント側で木構造を描画するための、入れ子エージェントの系譜情報。AgentTask は
    // トップレベルで起動したものの parentAgentId に `null` を使うので、未設定（キーなし）に正規化する。
    ...optionalField('parentAgentId', entry.parentAgentId ?? undefined),
    ...optionalField('parentName', entry.parentName),
    ...optionalField('depth', entry.depth),
    ...optionalField('error', entry.error),
    ...optionalField('resumeBlockedReason', entry.resumeBlockedReason),
    ...optionalField('stats', entry.stats),
    ...(entry.recentActivities && entry.recentActivities.length > 0
      ? {
          recentActivities: entry.recentActivities.map((a) => ({
            name: a.name,
            description: a.description,
            at: a.at,
          })),
        }
      : {}),
    ...optionalField('prompt', entry.prompt),
    ...optionalField('toolUseId', entry.toolUseId),
  };
}

// 【補足】バックグラウンドシェルタスクを変換する。ラベルには実行コマンドをそのまま使う。
function serializeShellTask(
  entry: ShellTask,
  now: number,
): ServeSessionShellTaskStatus {
  return {
    kind: 'shell',
    id: entry.id,
    label: entry.command,
    description: entry.description,
    status: entry.status,
    startTime: entry.startTime,
    runtimeMs: runtimeMs(entry, now),
    outputFile: entry.outputFile,
    command: entry.command,
    cwd: entry.cwd,
    ...optionalField('endTime', entry.endTime),
    ...optionalField('pid', entry.pid),
    ...optionalField('exitCode', entry.exitCode),
    ...optionalField('error', entry.error),
  };
}

// 【補足】モニタータスク（コマンド出力を監視してイベント化するもの）を変換する。
function serializeMonitorTask(
  entry: MonitorTask,
  now: number,
): ServeSessionMonitorTaskStatus {
  return {
    kind: 'monitor',
    id: entry.id,
    label: entry.description,
    description: entry.description,
    status: entry.status,
    startTime: entry.startTime,
    runtimeMs: runtimeMs(entry, now),
    command: entry.command,
    eventCount: entry.eventCount,
    lastEventTime: entry.lastEventTime,
    droppedLines: entry.droppedLines,
    ...optionalField('endTime', entry.endTime),
    ...optionalField('pid', entry.pid),
    ...optionalField('exitCode', entry.exitCode),
    ...optionalField('error', entry.error),
    ...optionalField('ownerAgentId', entry.ownerAgentId),
    ...optionalField('toolUseId', entry.toolUseId),
  };
}

// 【補足】ワークフロー定義のメタデータから予定フェーズ一覧（title と任意の detail）を取り出す。無ければ undefined。
function plannedPhases(
  meta: WorkflowTask['meta'] | undefined,
): ServeSessionWorkflowTaskStatus['plannedPhases'] {
  if (!meta?.phases?.length) return undefined;
  return meta.phases.map(({ title, detail }) =>
    detail === undefined ? { title } : { title, detail },
  );
}

// 【補足】実行中（メモリ上）のワークフロー実行を変換する。ID には runId を使い、ラベルは
// 定義名 → ワークフロー名 → 説明 → runId の順で最初に見つかったものを使う（`??` の連鎖）。
// 配列・ネストしたオブジェクトはコピーして、送信後にレジストリ側の変更が混ざらないようにする。
function serializeWorkflowTask(
  entry: WorkflowTask,
  now: number,
): ServeSessionWorkflowTaskStatus {
  return {
    kind: 'workflow',
    id: entry.runId,
    ...optionalField('parentSessionId', entry.parentSessionId),
    ...optionalField('toolUseId', entry.toolUseId),
    ...optionalField('workflowName', entry.workflowName),
    ...optionalField('sourceRef', entry.sourceRef && { ...entry.sourceRef }),
    ...optionalField(
      'workflowCalls',
      entry.workflowCalls?.map((call) => ({ ...call })),
    ),
    ...optionalField('workflowCallsTruncated', entry.workflowCallsTruncated),
    ...optionalField('sourceRunId', entry.sourceRunId),
    ...optionalField('startMode', entry.startMode),
    label:
      entry.meta?.name ??
      entry.workflowName ??
      entry.description ??
      entry.runId,
    description: entry.meta?.description ?? entry.description,
    status: entry.status,
    startTime: entry.startTime,
    runtimeMs: runtimeMs(entry, now),
    outputFile: entry.outputFile,
    ...optionalField('endTime', entry.endTime),
    isBackgrounded: entry.isBackgrounded === true,
    currentPhase: entry.currentPhase,
    phaseVisits: entry.phaseVisits.map((visit) => ({ ...visit })),
    ...optionalField('plannedPhases', plannedPhases(entry.meta)),
    dispatches: entry.dispatches.map((dispatch) => ({
      ...dispatch,
      dependsOn: [...dispatch.dependsOn],
    })),
    agentsDispatched: entry.agentsDispatched,
    agentsCompleted: entry.agentsCompleted,
    agentsRespawned: entry.agentsRespawned ?? 0,
    ...optionalField(
      'sizeWarning',
      entry.sizeWarning ? { ...entry.sizeWarning } : undefined,
    ),
    tokensSpent: entry.tokensSpent,
    tokenBudgetTotal: entry.tokenBudgetTotal,
    recentLogs: [...entry.recentLogs],
    events: entry.events.map((event) => ({ ...event })),
    pendingApprovalCount: entry.pendingApprovals.length,
    pendingApprovals: entry.pendingApprovals.map((approval) => ({
      approvalId: approval.approvalId,
      subagentId: approval.subagentId,
      name: approval.name,
      description: approval.description,
      at: approval.at,
    })),
    ...optionalField('error', entry.error),
  };
}

// 【補足】ディスクに保存された過去のワークフロー実行（スナップショット）を変換する。isHistorical: true を付け、
// 承認待ちは常に 0、現在フェーズは記録された最後のフェーズとする。実行時間は終了時刻（無ければ開始時刻）基準。
function serializeWorkflowSnapshot(
  snapshot: WorkflowSnapshot,
): ServeSessionWorkflowTaskStatus {
  return {
    kind: 'workflow',
    id: snapshot.runId,
    ...optionalField('parentSessionId', snapshot.parentSessionId),
    isHistorical: true,
    ...optionalField('argsOmitted', snapshot.argsOmitted),
    // The daemon's own answer, so a client never offers a retry or rerun it
    // would refuse. `args` itself stays off the wire: it can be 256 KiB, and
    // it is the caller's data.
    // 日本語: デーモン自身の判断結果を伝えるので、クライアントはデーモンが拒否するようなリトライや再実行を
    // 提示しない。`args` そのものは送信しない。最大 256 KiB になり得るうえ、呼び出し元のデータだから。
    ...optionalField(
      'argsUnavailable',
      // `true as const`: the field is `true | undefined`, and a plain `true`
      // in this position widens to `boolean`.
      // 日本語: `true as const` とする理由: このフィールドの型は `true | undefined` だが、この位置で
      // 素の `true` を書くと型が `boolean` に広がって（widening）しまうため。
      snapshotArgsUnavailable(snapshot) === undefined
        ? undefined
        : (true as const),
    ),
    ...optionalField('toolUseId', snapshot.toolUseId),
    ...optionalField('workflowName', snapshot.workflowName),
    ...optionalField(
      'sourceRef',
      snapshot.sourceRef && { ...snapshot.sourceRef },
    ),
    ...optionalField(
      'workflowCalls',
      snapshot.workflowCalls?.map((call) => ({ ...call })),
    ),
    ...optionalField('workflowCallsTruncated', snapshot.workflowCallsTruncated),
    ...optionalField('sourceRunId', snapshot.sourceRunId),
    ...optionalField('startMode', snapshot.startMode),
    label:
      snapshot.meta?.name ??
      snapshot.workflowName ??
      snapshot.description ??
      snapshot.runId,
    description:
      snapshot.meta?.description ?? snapshot.description ?? snapshot.runId,
    status: snapshot.status,
    startTime: snapshot.startTime,
    ...optionalField('endTime', snapshot.endTime),
    runtimeMs: runtimeMs(snapshot, snapshot.endTime ?? snapshot.startTime),
    isBackgrounded: false,
    currentPhase: snapshot.phases.at(-1) ?? null,
    phaseVisits: (snapshot.phaseVisits ?? []).map((visit) => ({ ...visit })),
    ...optionalField('plannedPhases', plannedPhases(snapshot.meta)),
    dispatches: (snapshot.dispatches ?? []).map((dispatch) => ({
      ...dispatch,
      dependsOn: [...dispatch.dependsOn],
    })),
    agentsDispatched: snapshot.agentsDispatched,
    agentsCompleted: snapshot.agentsCompleted,
    agentsRespawned: snapshot.agentsRespawned ?? 0,
    ...optionalField(
      'sizeWarning',
      snapshot.sizeWarning ? { ...snapshot.sizeWarning } : undefined,
    ),
    tokensSpent: snapshot.tokensSpent,
    tokenBudgetTotal: snapshot.tokenBudgetTotal,
    recentLogs: [...snapshot.recentLogs],
    ...optionalField(
      'events',
      snapshot.events?.map((event) => ({ ...event })),
    ),
    pendingApprovalCount: 0,
    ...optionalField('error', snapshot.error),
  };
}

// 【補足】セッション内のスケジュール済みタスク（cron ジョブ、または '@wakeup' の自己起床）を変換する。
// expiresAt が無限大（期限なし）なら null、次回実行時刻は cron 式から計算する。スケジューラーが無効なら enabled=false。
function serializeSessionScheduledTask(
  job: CronJob,
  schedulerDisabled: boolean,
): ServeSessionScheduledTaskStatus {
  return {
    id: job.id,
    source: job.cronExpr === '@wakeup' ? 'wakeup' : 'cron',
    cronExpr: job.cronExpr,
    prompt: job.prompt,
    recurring: job.recurring,
    createdAt: job.createdAt,
    expiresAt: Number.isFinite(job.expiresAt) ? job.expiresAt : null,
    lastFiredAt: job.lastFiredAt ?? null,
    nextRunAt: nextCronJobFireMs(job),
    enabled: !schedulerDisabled,
    ...optionalField('gate', job.gate),
  };
}

// 【補足】セッションのタスク一覧の状態を組み立てる。
// 1. バックグラウンドエージェント・シェル・モニターの各レジストリから全件を変換する。
// 2. includeWorkflows が true のときだけワークフロー（実行中＋履歴）を含める。履歴のうち
//    メモリ上にも存在する runId は重複するので除外する。
// 3. 全タスクを開始時刻順に並べる。
// 4. cron が有効なら、永続化されない（durable でない＝セッション限定の）スケジュール済みタスクを作成時刻順に加える。
// now や workflowHistory は既定値付き引数（テストで固定値を渡せるようにしている）。
export function buildSessionTasksStatus(
  sessionId: string,
  config: Config,
  now = Date.now(),
  workflowHistory: readonly WorkflowSnapshot[] = [],
  options: { includeWorkflows?: boolean } = {},
): ServeSessionTasksStatus {
  const includeWorkflows = options.includeWorkflows === true;
  const workflowTasks = includeWorkflows
    ? config.getWorkflowRunRegistry().list()
    : [];
  const inMemoryWorkflowIds = new Set(
    workflowTasks.map((entry) => entry.runId),
  );
  const tasks: ServeSessionTaskStatus[] = [
    ...config
      .getBackgroundTaskRegistry()
      .getAll()
      .map((entry) => serializeAgentTask(entry, now)),
    ...config
      .getBackgroundShellRegistry()
      .getAll()
      .map((entry) => serializeShellTask(entry, now)),
    ...config
      .getMonitorRegistry()
      .getAll()
      .map((entry) => serializeMonitorTask(entry, now)),
    ...(includeWorkflows
      ? workflowTasks.map((entry) => serializeWorkflowTask(entry, now))
      : []),
    ...(includeWorkflows
      ? workflowHistory
          .filter((snapshot) => !inMemoryWorkflowIds.has(snapshot.runId))
          .map(serializeWorkflowSnapshot)
      : []),
  ].sort((a, b) => a.startTime - b.startTime);

  const scheduler = config.isCronEnabled?.()
    ? config.getCronScheduler?.()
    : undefined;
  const scheduledTasks: ServeSessionScheduledTaskStatus[] = (
    scheduler?.list() ?? []
  )
    .filter((job) => !job.durable)
    .map((job) =>
      serializeSessionScheduledTask(job, scheduler?.disabled === true),
    )
    .sort((a, b) => a.createdAt - b.createdAt);

  return {
    v: STATUS_SCHEMA_VERSION,
    sessionId,
    now,
    tasks,
    scheduledTasks,
  };
}

// 【補足】セッションのサブエージェント一覧の状態を組み立てる（ディスク上の履歴も含む）。処理の流れ:
// 1. サブエージェントのセッションディレクトリの mtime（ナノ秒）を取得し、キャッシュと比較する。
//    ディレクトリ mtime が同じでも、既知のメタファイルの中身が変わり得るので、各メタファイルを読み直して
//    JSON 署名が一致するかも確認する。一致すればキャッシュのタスク一覧を使う。
// 2. キャッシュが使えなければ `*.meta.json` を名前順に最大 MAX_AGENT_TRACE_NODES 件列挙する。
//    ディレクトリが無い（ENOENT）場合はサイドカーなしとして続行し、それ以外のエラーは投げる。
// 3. 並行数を制限しながら各メタファイルを読み、型・値・ファイル名・親セッション ID を厳密に検証する。
//    不正なものは捨て、「走査が不完全」フラグを立てる（その場合はキャッシュに保存しない）。
// 4. フォアグラウンドで実行中のまま記録されたものは表示しない。バックグラウンドで実行中と記録されたものは
//    paused として表示する（【推測】ディスク上の記録はプロセス再起動などで止まった可能性があり、実行中のものは
//    手順 6 でメモリ上の情報に上書きされるため）。
// 5. 走査が完全ならキャッシュを更新し、上限超過分を古い順に捨てる。
// 6. 最後にメモリ上の現在のエージェントタスクで上書きし（ライブ情報を優先）、retainAgentTasks で絞り込む。
export async function buildSessionAgentsStatus(
  sessionId: string,
  config: Config,
  now = Date.now(),
): Promise<ServeSessionAgentsStatus> {
  const projectDir = config.storage.getProjectDir();
  const dir = getSubagentSessionDir(projectDir, sessionId);
  const cacheKey = `${dir}\0${sessionId}`;
  const agents = new Map<string, ServeSessionAgentTaskStatus>();
  const metaSignatures = new Map<string, string>();
  let directoryMtimeNs: bigint | undefined;
  let files: string[] = [];
  try {
    directoryMtimeNs = (await fs.promises.stat(dir, { bigint: true })).mtimeNs;
    const cached = agentSidecarCache.get(cacheKey);
    const cachedSidecarsUnchanged =
      cached?.directoryMtimeNs === directoryMtimeNs &&
      (
        await Promise.all(
          [...cached.metaSignatures].map(async ([agentId, signature]) => {
            const meta = await readAgentMetaAsync(
              path.join(
                dir,
                `agent-${sanitizeFilenameComponent(agentId)}.meta.json`,
              ),
            );
            return meta !== undefined && JSON.stringify(meta) === signature;
          }),
        )
      ).every(Boolean);
    if (cached && cachedSidecarsUnchanged) {
      for (const task of cached.tasks) {
        agents.set(task.id, task);
      }
    } else {
      files = (await fs.promises.readdir(dir))
        .filter((fileName) => fileName.endsWith('.meta.json'))
        .sort()
        .slice(0, MAX_AGENT_TRACE_NODES);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  // 【補足】pLimit は「同時実行数を制限した関数ラッパー」を作るライブラリ。Promise.all で全件を投げても、
  // 実際に同時に走るのは最大 8 件になる（Java の固定サイズスレッドプールに投げるイメージ）。
  const limitAgentSidecarRead = pLimit(MAX_AGENT_SIDECAR_READ_CONCURRENCY);
  let sidecarScanIncomplete = false;
  await Promise.all(
    files.map((fileName) =>
      limitAgentSidecarRead(async () => {
        if (!fileName.endsWith('.meta.json')) return;
        let meta;
        try {
          meta = await readAgentMetaAsync(path.join(dir, fileName), {
            throwOnReadError: true,
          });
        } catch {
          sidecarScanIncomplete = true;
          return;
        }
        if (
          !meta ||
          typeof meta.agentId !== 'string' ||
          meta.agentId.length === 0 ||
          typeof meta.agentType !== 'string' ||
          typeof meta.description !== 'string' ||
          typeof meta.createdAt !== 'string' ||
          meta.parentSessionId !== sessionId ||
          (meta.subagentName !== undefined &&
            typeof meta.subagentName !== 'string') ||
          (meta.lastUpdatedAt !== undefined &&
            typeof meta.lastUpdatedAt !== 'string') ||
          (meta.lastError !== undefined &&
            typeof meta.lastError !== 'string') ||
          (meta.toolUseId !== undefined &&
            typeof meta.toolUseId !== 'string') ||
          (meta.parentAgentId !== null &&
            typeof meta.parentAgentId !== 'string') ||
          (meta.depth !== undefined && !Number.isFinite(meta.depth)) ||
          (meta.isBackgrounded !== undefined &&
            typeof meta.isBackgrounded !== 'boolean') ||
          fileName !==
            `agent-${sanitizeFilenameComponent(meta.agentId)}.meta.json` ||
          (meta.status !== undefined &&
            !['running', 'paused', 'completed', 'failed', 'cancelled'].includes(
              meta.status,
            ))
        ) {
          sidecarScanIncomplete = true;
          return;
        }
        metaSignatures.set(meta.agentId, JSON.stringify(meta));
        const startTime = Date.parse(meta.createdAt);
        if (!Number.isFinite(startTime) || !meta.status) {
          sidecarScanIncomplete = true;
          return;
        }
        if (meta.status === 'running' && meta.isBackgrounded !== true) return;
        const status = meta.status === 'running' ? 'paused' : meta.status;
        const endTime = Date.parse(meta.lastUpdatedAt ?? meta.createdAt);
        const subagentType = meta.subagentName ?? meta.agentType;
        agents.set(meta.agentId, {
          kind: 'agent',
          id: meta.agentId,
          label: buildBackgroundEntryLabel({
            description: meta.description,
            subagentType,
          }),
          description: meta.description,
          status,
          startTime,
          ...(Number.isFinite(endTime) ? { endTime } : {}),
          runtimeMs: Math.max(
            0,
            (Number.isFinite(endTime) ? endTime : startTime) - startTime,
          ),
          outputFile: path.join(
            dir,
            `agent-${sanitizeFilenameComponent(meta.agentId)}.jsonl`,
          ),
          subagentType,
          isBackgrounded: meta.isBackgrounded === true,
          ...optionalField('error', meta.lastError),
          ...optionalField('toolUseId', meta.toolUseId),
          ...optionalField('parentAgentId', meta.parentAgentId ?? undefined),
          ...optionalField('depth', meta.depth),
        });
      }),
    ),
  );

  if (
    directoryMtimeNs !== undefined &&
    files.length > 0 &&
    !sidecarScanIncomplete
  ) {
    const tasks = retainAgentTasks([...agents.values()]);
    agentSidecarCache.delete(cacheKey);
    agentSidecarCache.set(cacheKey, {
      directoryMtimeNs,
      tasks,
      metaSignatures,
    });
    // 【補足】直前に delete → set したので、このキーは最新（末尾）になる。先頭（最古）から上限まで削る。
    while (agentSidecarCache.size > MAX_AGENT_SIDECAR_CACHE_ENTRIES) {
      const oldest = agentSidecarCache.keys().next().value;
      if (!oldest) break;
      agentSidecarCache.delete(oldest);
    }
  }

  for (const entry of config.getBackgroundTaskRegistry().getAll()) {
    agents.set(entry.id, serializeAgentTask(entry, now));
  }

  return {
    v: STATUS_SCHEMA_VERSION,
    sessionId,
    now,
    tasks: retainAgentTasks([...agents.values()]),
  };
}
