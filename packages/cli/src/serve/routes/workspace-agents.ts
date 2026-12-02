/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The workspace agent roster behind the Web Shell agents pages: agents CRUD,
 * Agent Host enrollment and removal, and A2A shares.
 *
 * Agents answer @-mentions inside chat sessions through the session-agents
 * orchestrator (`routes/session-agents.ts`); this layer only reads its live
 * runs to report status and to refuse roster changes that would strand one.
 *
 * 日本語
 * Web Shell の「エージェント」画面の裏側にある、ワークスペース単位のエージェント名簿（roster）API。
 * エージェントの CRUD、Agent Host の登録（enrollment）と削除、A2A 共有（shares）を扱う。
 *
 * エージェントはチャットセッション内の @メンションに、session-agents オーケストレーター
 * （`routes/session-agents.ts`）を通じて応答する。この層はオーケストレーターの実行中の run を
 * 読み取って状態を報告し、run を宙に浮かせてしまう名簿変更を拒否するだけである。
 */

// 【補足】このファイルの役割: `/workspaces/:workspace/agent/...` 配下の HTTP ルートを Express に登録する。
// 呼び出し元は packages/cli/src/serve/server.ts の `registerWorkspaceAgentRoutes(app, {...})`
// （エージェント協調機能 `anyAgentCollaborationEnabled()` が有効なときだけ登録される）。
// 永続化は packages/core/src/agents/workspace-agents/store.ts（名簿・Host）と a2a-grants.ts（共有）、
// 実行状態は ../session-agents/orchestrator.ts のオーケストレーターに委譲している。
// 主なエンドポイント:
//   GET    /agents                 名簿＋ランタイム（ローカル/外部 Host）一覧と稼働状況
//   POST   /hosts/enrollment       Agent Host の登録トークン発行（既存 Host の置き換えも可）
//   DELETE /hosts/:hostId          Host の削除（＝資格情報の失効）
//   POST/PATCH/DELETE /agents      エージェントの作成・更新・引退（retire）
//   GET/POST/DELETE /agents/:id/shares  A2A 共有の一覧・発行・失効

import { randomBytes } from 'node:crypto';
import type { Application, Request, RequestHandler, Response } from 'express';
import type {
  WorkspaceAgent,
  WorkspaceAgentExecution,
} from '@qwen-code/qwen-code-core';
import {
  HOST_PROTOCOL_VERSION,
  type SessionAgentProgram,
} from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';
import { updateWorkspaceAgentsWithSquads } from '@qwen-code/qwen-code-core/agents/session-agents/squad-store.js';
import {
  generateAgentId,
  isValidAgentName,
  issueAgentHostEnrollment,
  isValidId,
  readAgentHosts,
  readWorkspaceAgents,
  removeAgentHost,
  retireWorkspaceAgent,
  isAgentAddressable,
  isAgentLocal,
  maxConcurrentRunsFor,
  updateWorkspaceAgent,
} from '@qwen-code/qwen-code-core/agents/workspace-agents/store.js';
import {
  LOCAL_AGENT_RUNTIME_ID,
  AGENT_PROGRAM_LABELS,
  hostAvailablePrograms,
  type AgentHostView,
  isAgentProgram,
} from '@qwen-code/qwen-code-core/agents/workspace-agents/types.js';
import {
  issueA2AGrant,
  listA2AGrants,
  revokeA2AGrant,
} from '@qwen-code/qwen-code-core/agents/workspace-agents/a2a-grants.js';
import { AGENT_SESSION_SOURCE_TYPE } from '../../runtime/agent-session-source.js';
import {
  getSessionAgentOrchestrator,
  type SessionAgentLiveRunSummary,
} from '../session-agents/orchestrator.js';
import { probeAgentPrograms } from '../session-agents/program-probe.js';
import { availablePrograms } from '../agent-host-programs.js';
import { registerAgentHostRemoteConnectRoute } from './agent-host-connection.js';
import { ensureSessionAgentOrchestratorForRuntime } from './session-agents.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParam,
} from '../workspace-route-runtime.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';

// 【補足】registerWorkspaceAgentRoutes に渡す依存（DI）。server.ts で組み立てられる。
// - workspaceRegistry: URL の :workspace からワークスペースランタイムを解決するためのレジストリ
// - mutate: 書き込み系ルート用のミドルウェア工場（server.ts の createMutationGate、実体は ../auth.ts）。
//   `strict: true` では信頼済みループバック以外に検証済み資格情報を要求する。
export interface RegisterWorkspaceAgentRoutesDeps {
  workspaceRegistry: WorkspaceRegistry;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  /**
   * Per-workspace opt-in check, resolved from the same settings merge a
   * hosted session sees (workspace scope wins), with the env var as the
   * operator's process-wide override. Consulted per request, never
   * snapshotted, so a workspace can flip the feature off without a daemon
   * restart.
   *
   * 日本語
   * ワークスペース単位のオプトイン判定。ホストされたセッションが見るのと同じ設定マージ結果
   * （ワークスペーススコープが優先）から解決され、環境変数はオペレーターによるプロセス全体の
   * 上書き設定として働く。スナップショットせずリクエストごとに参照するので、デーモンを
   * 再起動しなくてもワークスペース側で機能をオフにできる。
   */
  isAgentCollaborationEnabledFor: (workspaceCwd: string) => boolean;
}

/** A runtime counts as online while its last heartbeat is this recent. （最後のハートビートからこの時間以内ならランタイムをオンラインとみなす。） */
const AGENT_HOST_ONLINE_WINDOW_MS = 15_000;

/** Executing (not queued) session-agent run statuses. （実行中（キュー待ちではない）とみなす session-agent の run 状態。） */
// 【補足】`ReadonlySet<string>` は TypeScript の読み取り専用ビュー型。Java の
// `Collections.unmodifiableSet` に近いが、実行時ではなくコンパイル時だけの制約である。
const EXECUTING_RUN_STATUSES: ReadonlySet<string> = new Set([
  'running',
  'awaiting_approval',
]);

// 【補足】Host が実行できるプログラム（qwen / claude 等のエージェント CLI）を返す。
// Host のプロトコルバージョンがこのデーモンと一致しない場合は、セッション用には
// 何も実行できない（空配列）として扱う。古い Host を誤って選ばないための防御。
function sessionHostPrograms(host: AgentHostView): SessionAgentProgram[] {
  return host.protocol === HOST_PROTOCOL_VERSION
    ? hostAvailablePrograms(host)
    : [];
}

/** The programs this machine can run agents with, as ids. （このマシンでエージェント実行に使えるプログラムを ID で返す。） */
// 【補足】probeAgentPrograms()（../session-agents/program-probe.ts）が PATH 上の CLI を調べ、
// availablePrograms()（../agent-host-programs.ts）が利用可能なものだけに絞る。
async function localPrograms(): Promise<SessionAgentProgram[]> {
  return availablePrograms(await probeAgentPrograms());
}

/** This workspace's live session-agent runs; none without an orchestrator. （このワークスペースで生きている session-agent の run。オーケストレーターが無ければ空。） */
// 【補足】一覧表示（GET /agents）用。オーケストレーターを新規作成しない点が下の
// liveRunsForRosterChange() との違い（読み取りだけで副作用を起こさない）。
async function liveRunsOf(
  runtime: WorkspaceRuntime,
): Promise<SessionAgentLiveRunSummary[]> {
  const orchestrator = getSessionAgentOrchestrator(runtime.workspaceCwd);
  return orchestrator ? orchestrator.liveRuns() : [];
}

/**
 * The live runs a roster change has to respect.
 *
 * The orchestrator is created on demand here, the way the Host routes do it.
 * `liveRunsOf` answers "none" for a workspace whose orchestrator this daemon
 * has not created yet — which is the state right after a restart — and a run a
 * previous daemon left queued is only counted once a new orchestrator's
 * startup recovery has adopted it, which `liveRuns()` waits for.
 *
 * 日本語
 * 名簿の変更時に考慮しなければならない、生きている run の一覧。
 *
 * ここでは Host 系ルートと同じように、オーケストレーターを必要に応じて生成する。
 * `liveRunsOf` は、このデーモンがまだオーケストレーターを作っていないワークスペース
 * （再起動直後はまさにこの状態）に対して「無し」と答えてしまう。また、前のデーモンが
 * キューに残した run は、新しいオーケストレーターの起動時リカバリーが引き取った後で
 * 初めて数えられ、`liveRuns()` はそのリカバリー完了を待つ。
 *
 * 【補足】`??`（Null 合体演算子）は左辺が null/undefined のときだけ右辺を評価する。
 * つまり既存のオーケストレーターがあればそれを使い、無いときだけ生成する。
 */
async function liveRunsForRosterChange(
  runtime: WorkspaceRuntime,
): Promise<SessionAgentLiveRunSummary[]> {
  const orchestrator =
    getSessionAgentOrchestrator(runtime.workspaceCwd) ??
    ensureSessionAgentOrchestratorForRuntime(runtime);
  return orchestrator ? orchestrator.liveRuns() : [];
}

// 【補足】指定エージェントに生きている run（実行中・承認待ち・キュー待ち）が 1 つでもあるか。
// DELETE /agents/:id（引退）の可否判定に使う。
async function hasLiveRuns(
  runtime: WorkspaceRuntime,
  agentId: string,
): Promise<boolean> {
  return (await liveRunsForRosterChange(runtime)).some(
    (run) => run.agentId === agentId,
  );
}

/**
 * Reads the editable half of an agent from a PATCH body.
 *
 * Three states per field, and they are not the same thing. Absent leaves the
 * value alone, so editing one field cannot blank the others. `null` clears the
 * override and returns the agent to what its definition says. A value sets it.
 * Anything else is rejected rather than coerced, because a colour that is not
 * a colour or a concurrency that is not a number would be written to the
 * roster and read back by the orchestrator.
 *
 * 日本語
 * PATCH ボディから、エージェントの「編集可能な部分」を読み取る。
 *
 * 各フィールドには 3 つの状態があり、それぞれ意味が異なる。キーが無い（absent）場合は値を
 * そのままにするので、1 項目の編集が他の項目を消してしまうことはない。`null` は上書き設定を
 * 消して、エージェント定義が示す値に戻す。値があればそれを設定する。それ以外は型変換せずに
 * 拒否する。色でない色やら数値でない並行数やらが名簿に書き込まれ、オーケストレーターに
 * 読み戻されてしまうからだ。
 *
 * 【補足】戻り値は判別可能ユニオン（discriminated union）風の型:
 *   - 失敗時 `{ error }`（touched/apply は undefined）
 *   - 成功時 `{ touched, apply }`。apply は「エージェントを受け取り、変更を順に適用した
 *     新しいエージェントを返す関数」。変更内容を関数の配列 `steps` として貯め、
 *     reduce で畳み込む（Java の Stream.reduce と同じ発想）。
 *   ロックを取ったストア更新コールバックの中で apply を呼べるよう、即時適用ではなく関数で返す。
 * 呼び出し元: 同ファイルの POST /agents と PATCH /agents/:id。
 */
function readAgentConfigPatch(payload: {
  description?: unknown;
  color?: unknown;
  model?: unknown;
  instructions?: unknown;
  agentType?: unknown;
  maxConcurrentRuns?: unknown;
}):
  | { error: string; touched?: undefined; apply?: undefined }
  | {
      error?: undefined;
      touched: boolean;
      apply: (agent: WorkspaceAgent) => WorkspaceAgent;
    } {
  const steps: Array<(agent: WorkspaceAgent) => WorkspaceAgent> = [];

  // 【補足】文字列フィールド 1 つを検査し、適用ステップを steps に積むヘルパー。
  // エラー時はエラーコード文字列（例: `color_invalid`）、問題なければ undefined を返す。
  // null / 空白文字列は「上書き解除」: 分割代入 `{ [key]: _dropped, ...rest }` で
  // そのキーだけを取り除いた新オブジェクトを作る（元オブジェクトは変更しないイミュータブル更新）。
  const text = (
    key: 'description' | 'color' | 'model' | 'instructions' | 'agentType',
    check?: (value: string) => boolean,
  ): string | undefined => {
    const raw = payload[key];
    if (raw === undefined) return undefined;
    if (raw === null || (typeof raw === 'string' && raw.trim() === '')) {
      steps.push((agent) => {
        const { [key]: _dropped, ...rest } = agent;
        return rest as WorkspaceAgent;
      });
      return undefined;
    }
    if (typeof raw !== 'string') return `${key}_invalid`;
    const value = raw.trim();
    if (check && !check(value)) return `${key}_invalid`;
    steps.push((agent) => ({ ...agent, [key]: value }));
    return undefined;
  };

  for (const error of [
    text('description'),
    text('color', (value) => /^#[0-9a-fA-F]{6}$/.test(value)),
    text('model'),
    text('instructions'),
    text('agentType'),
  ]) {
    if (error) return { error };
  }

  // 【補足】同時実行数は 1〜MAX_CONCURRENT_RUNS_CEILING の整数のみ許可。null は上書き解除。
  const runs = payload.maxConcurrentRuns;
  if (runs !== undefined) {
    if (runs === null) {
      steps.push((agent) => {
        const { maxConcurrentRuns: _dropped, ...rest } = agent;
        return rest as WorkspaceAgent;
      });
    } else if (
      typeof runs !== 'number' ||
      !Number.isInteger(runs) ||
      runs < 1 ||
      runs > MAX_CONCURRENT_RUNS_CEILING
    ) {
      return { error: 'maxConcurrentRuns_invalid' };
    } else {
      steps.push((agent) => ({ ...agent, maxConcurrentRuns: runs }));
    }
  }

  return {
    touched: steps.length > 0,
    apply: (agent) => steps.reduce((current, step) => step(current), agent),
  };
}

// 【補足】リクエストの `execution`（エージェントをどこで実行するか）を検証して正規化する。
// 戻り値: undefined=指定なし / 'invalid'=不正 / それ以外=正規化済みの設定。
//   - `{ mode: 'local', provider? }`: このデーモン上で実行
//   - `{ mode: 'managed-host', hostIds: [...], provider? }`: 登録済み Agent Host 上で実行。
//     hostIds は空でない文字列配列のみ許可し、`new Set` で重複を除去する。
// provider は isAgentProgram()（型ガード）で既知のプログラム名か確認する。
function readAgentExecution(
  value: unknown,
): WorkspaceAgentExecution | undefined | 'invalid' {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null) return 'invalid';
  const input = value as Record<string, unknown>;
  const provider = input['provider'];
  if (input['mode'] === 'local') {
    if (provider !== undefined && !isAgentProgram(provider)) return 'invalid';
    return { mode: 'local', ...(provider ? { provider } : {}) };
  }
  const hostIds = input['hostIds'];
  if (
    input['mode'] !== 'managed-host' ||
    !Array.isArray(hostIds) ||
    hostIds.length === 0 ||
    !hostIds.every(
      (hostId) => typeof hostId === 'string' && hostId.length > 0,
    ) ||
    (provider !== undefined && !isAgentProgram(provider))
  ) {
    return 'invalid';
  }
  return {
    mode: 'managed-host',
    hostIds: [...new Set(hostIds)],
    ...(provider ? { provider } : {}),
  };
}

/**
 * The most runs one agent may be set to execute at once.
 *
 * A ceiling on the setting, not on the machine: every concurrent run is a
 * prompt in flight against the same session, and a number typed with an extra
 * digit would book work nobody can read the results of.
 *
 * 日本語
 * 1 つのエージェントに同時実行を許可できる run 数の上限。
 *
 * これは設定値の上限であってマシン性能の上限ではない。並行する run はそれぞれ同じセッションに
 * 対して処理中のプロンプトとなるため、桁を 1 つ多く打ち間違えた数値を許すと、誰も結果を
 * 読み切れない量の作業を予約してしまう。
 *
 * 【補足】`const` は宣言前に参照すると TDZ（一時的デッドゾーン）エラーになるが、readAgentConfigPatch() は
 * リクエスト処理時（モジュール初期化後）にしか呼ばれないので、宣言順が後ろでも問題ない。
 */
const MAX_CONCURRENT_RUNS_CEILING = 8;

// 【補足】エージェント名簿関連ルートを登録するエントリーポイント。
// server.ts から、エージェント協調機能が 1 つ以上のワークスペースで有効な場合のみ呼ばれる。
export function registerWorkspaceAgentRoutes(
  app: Application,
  deps: RegisterWorkspaceAgentRoutesDeps,
): void {
  // /agents/:agentType already belongs to reusable agent definitions.
  // （/agents/:agentType は再利用可能なエージェント定義用に既に使われているため、ここでは単数形 /agent を使う。）
  const prefix = '/workspaces/:workspace/agent';

  // 【補足】全ハンドラー共通の前処理。次の順に検査し、失敗時はレスポンスを書いて undefined を返す:
  //   1. URL の :workspace をランタイムに解決（未知なら resolveWorkspaceRuntimeFromParam が 4xx を返す）
  //   2. ワークスペースが信頼済み（trusted folder）か確認
  //   3. そのワークスペースでエージェント協調機能が有効か確認（無効なら 404）
  // 呼び出し側は `if (!runtime) return;` で早期リターンする。
  const runtimeFor = (
    req: Request,
    res: Response,
  ): WorkspaceRuntime | undefined => {
    const runtime = resolveWorkspaceRuntimeFromParam(
      deps.workspaceRegistry,
      req,
      res,
    );
    if (!runtime) return;
    if (!requireTrustedWorkspaceRuntime(runtime, res)) return;
    // The opt-in is per workspace: a workspace whose settings never enabled
    // collaboration answers exactly like an unmounted route, so clients read
    // "absent" the same way on either side of the flag.
    // （オプトインはワークスペース単位。設定で協調機能を有効にしていないワークスペースは、
    // ルートが未登録の場合とまったく同じ応答を返す。これによりクライアントは、フラグの
    // どちら側でも「機能なし」を同じように解釈できる。）
    if (!deps.isAgentCollaborationEnabledFor(runtime.workspaceCwd)) {
      res.status(404).json({ error: 'agent_collaboration_disabled' });
      return undefined;
    }
    return runtime;
  };

  // `hosts/service` and `hosts/connect` (being joined as a runtime) are
  // mounted by server.ts regardless of the opt-in; only the coordinator-side
  // pull stays behind it.
  // （`hosts/service` と `hosts/connect`（ランタイムとして参加される側）はオプトインに関係なく
  // server.ts が登録する。オプトインの後ろに残るのはコーディネーター側のプル操作だけである。）
  // 【補足】registerAgentHostRemoteConnectRoute は ./agent-host-connection.ts に定義。
  registerAgentHostRemoteConnectRoute(app, prefix, runtimeFor, deps.mutate);

  /**
   * A writer killed while holding the workspace lock wedges writes until the
   * lock goes stale — measured at about ten seconds, since the retry window is
   * well under a second and the staleness window is ten. Nothing is lost and
   * it clears itself, so this is a wait, not a fault: it answers 503 with a
   * Retry-After a caller can act on rather than a 500 quoting a lock file at
   * someone who never asked about one.
   *
   * 日本語
   * ワークスペースのロックを保持したまま書き込み側プロセスが強制終了されると、ロックが
   * 古い（stale）と判定されるまで書き込みが詰まる。リトライ窓は 1 秒を大きく下回り、
   * stale 判定の窓は 10 秒なので、実測で約 10 秒かかる。データは失われず自然に解消するので、
   * これは障害ではなく「待ち」である。そのため、ロックファイルのことなど尋ねていない相手に
   * それを引用した 500 を返すのではなく、呼び出し側が対処できる Retry-After 付きの 503 を返す。
   *
   * 【補足】共通のエラー応答関数。ロック競合のメッセージなら 503 + `Retry-After: 11`、
   * それ以外は 500 にエラーメッセージを載せる。11 秒は【推測】stale 窓 10 秒に余裕 1 秒を足した値。
   */
  const fail = (res: Response, error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    if (/lock file is already being held/i.test(message)) {
      res
        .set('Retry-After', '11')
        .status(503)
        .json({ error: 'workspace_busy' });
      return;
    }
    res.status(500).json({ error: message });
  };

  // 【補足】GET /agents: 名簿と実行環境（ランタイム）の一覧を返す。処理の流れ:
  //   1. 名簿・Host 一覧・生きている run・ローカルで使えるプログラムを Promise.all で並列取得
  //   2. ローカルデーモンを 1 つのランタイム（localRuntime）として組み立てる
  //   3. 登録済み Host ごとにランタイム（hostRuntimes）を組み立て、ハートビートで online/offline 判定
  //   4. 各エージェントについて、状態（offline / working / error / idle）と割り当てランタイムを算出
  // Web Shell のエージェント画面がこのレスポンスをそのまま描画する。
  app.get(`${prefix}/agents`, async (req: Request, res: Response) => {
    const runtime = runtimeFor(req, res);
    if (!runtime) return;
    const root = runtime.workspaceCwd;
    try {
      // 【補足】Promise.all は複数の非同期処理を並行に走らせ、全完了を待つ（1 つでも失敗すれば
      // 即座に reject され catch へ）。配列の分割代入で結果を順番どおりに受け取る。
      const [agents, hosts, liveRuns, programs] = await Promise.all([
        readWorkspaceAgents(root),
        readAgentHosts(root),
        liveRunsOf(runtime),
        localPrograms(),
      ]);
      const sessions = runtime.bridge.listWorkspaceSessions(root);
      const agentSessions = sessions.filter(
        (candidate) => candidate.sourceType === AGENT_SESSION_SOURCE_TYPE,
      );
      // 【補足】指定エージェント集合の run 件数を集計する。hostId 省略時はローカル実行
      // （run.hostId が無いもの）、指定時はその Host 上の run だけを実行中としてカウントする。
      const runsOf = (agentIds: ReadonlySet<string>, hostId?: string) => {
        const runs = liveRuns.filter(
          (run) =>
            agentIds.has(run.agentId) &&
            (hostId === undefined ? !run.hostId : run.hostId === hostId),
        );
        return {
          runningTaskCount: runs.filter((run) =>
            EXECUTING_RUN_STATUSES.has(run.status),
          ).length,
          // A queued run has no runtime yet; it counts where the agent lives.
          // （キュー待ちの run にはまだランタイムが無いので、エージェントの所属先で数える。）
          queuedTaskCount: liveRuns.filter(
            (run) => agentIds.has(run.agentId) && run.status === 'queued',
          ).length,
        };
      };
      const localAgentIds = new Set(
        agents
          .filter(
            (agent) => agent.retiredAt === undefined && isAgentLocal(agent),
          )
          .map((agent) => agent.id),
      );
      // 【補足】`'local' as const` はリテラル型として固定する指定（string に広がらない）。
      // 【推測】下の hostRuntimes（kind: 'external'）と並べたときに kind を 'local' | 'external' の
      // リテラルユニオンとして保ち、`execution.mode === 'local' ? localRuntime : ...` の型を正確にするため。
      const localRuntime = {
        id: LOCAL_AGENT_RUNTIME_ID,
        kind: 'local' as const,
        label: 'Local daemon',
        provider: programs
          .map((program) => AGENT_PROGRAM_LABELS[program])
          .join(', '),
        programs,
        status: 'online' as const,
        workspaceId: runtime.workspaceId,
        workspaceCwd: root,
        agentCount: localAgentIds.size,
        sessionCount: agentSessions.length,
        ...runsOf(localAgentIds),
      };
      // 【補足】Host が online と判定される条件: プロトコル一致、かつ最後のハートビートが
      // AGENT_HOST_ONLINE_WINDOW_MS（15 秒）以内。
      const now = Date.now();
      const hostRuntimes = hosts.map((host) => {
        const agentIds = new Set(
          agents
            .filter(
              (agent) =>
                agent.retiredAt === undefined &&
                agent.execution?.mode === 'managed-host' &&
                agent.execution.hostIds.includes(host.id),
            )
            .map((agent) => agent.id),
        );
        return {
          id: host.id,
          kind: 'external' as const,
          label: host.name,
          provider: host.providers.join(', '),
          programs: sessionHostPrograms(host),
          status:
            host.protocol === HOST_PROTOCOL_VERSION &&
            host.lastSeenAt !== undefined &&
            now - host.lastSeenAt <= AGENT_HOST_ONLINE_WINDOW_MS
              ? ('online' as const)
              : ('offline' as const),
          workspaceId: runtime.workspaceId,
          workspaceCwd: host.workspaceCwd,
          ...(host.lastSeenAt !== undefined
            ? { lastSeenAt: host.lastSeenAt }
            : {}),
          agentCount: agentIds.size,
          sessionCount: 0,
          ...runsOf(agentIds, host.id),
        };
      });
      res.json({
        agents: agents.map((agent) => {
          const runs = liveRuns.filter((run) => run.agentId === agent.id);
          const executing = runs.find((run) =>
            EXECUTING_RUN_STATUSES.has(run.status),
          );
          const waiting = runs.filter((run) => run.status === 'queued').length;
          const sessionsForAgent = agentSessions.filter(
            (candidate) => candidate.sourceId === agent.id,
          );
          // 【補足】execution 未設定のエージェントはローカル実行とみなす。
          // managed-host の場合、割り当て Host のうち「online かつ指定プログラムを実行できる」
          // 最初の Host を利用可能 Host とする。表示用の selectedHostId は
          // 実行中 run の Host → 利用可能 Host → 先頭の割り当て Host の順で決める。
          const execution = agent.execution ?? { mode: 'local' as const };
          const availableHost =
            execution.mode === 'managed-host'
              ? hostRuntimes.find(
                  (host) =>
                    execution.hostIds.includes(host.id) &&
                    host.status === 'online' &&
                    (!execution.provider ||
                      host.programs.includes(execution.provider)),
                )
              : undefined;
          const selectedHostId =
            executing?.hostId ??
            availableHost?.id ??
            (execution.mode === 'managed-host'
              ? execution.hostIds[0]
              : undefined);
          const selectedHost = hostRuntimes.find(
            (host) => host.id === selectedHostId,
          );
          const runtimeAvailable =
            execution.mode === 'local'
              ? !execution.provider || programs.includes(execution.provider)
              : availableHost !== undefined;
          // 【補足】状態の優先順位: 引退済み・無効・実行環境なし → 'offline'、
          // 実行中 run かアクティブなプロンプトあり → 'working'、
          // 直近ターンがエラー → 'error'、それ以外 → 'idle'（ネストした三項演算子）。
          const status =
            agent.retiredAt !== undefined ||
            agent.enabled === false ||
            !runtimeAvailable
              ? 'offline'
              : executing ||
                  sessionsForAgent.some((entry) => entry.hasActivePrompt)
                ? 'working'
                : sessionsForAgent.some((entry) => entry.hasTurnError)
                  ? 'error'
                  : 'idle';
          // 【補足】`...(cond ? { key } : {})` は条件が真（truthy）のときだけプロパティを含める定型句。
          // 条件が偽ならキー自体を作らないので、空文字列などもレスポンスから省かれる。
          return {
            id: agent.id,
            name: agent.name,
            ...(agent.description ? { description: agent.description } : {}),
            ...(agent.color ? { color: agent.color } : {}),
            ...(agent.agentType ? { agentType: agent.agentType } : {}),
            ...(agent.model ? { model: agent.model } : {}),
            ...(agent.instructions ? { instructions: agent.instructions } : {}),
            maxConcurrentRuns: maxConcurrentRunsFor(agent),
            execution,
            enabled: agent.enabled !== false,
            status,
            runtime:
              execution.mode === 'local'
                ? localRuntime
                : (selectedHost ?? {
                    id: selectedHostId ?? 'managed-host',
                    kind: 'external' as const,
                    label: 'Managed Host',
                    provider: 'Unregistered',
                    status: 'offline' as const,
                  }),
            // A retired agent is listed, not hidden. Its messages are still in
            // the chat sessions, and a reader who meets its name needs
            // somewhere to look it up. `enabled` stays a separate answer: a
            // retired agent is not merely paused.
            // （引退したエージェントは隠さず一覧に出す。そのメッセージはチャットセッションに
            // 残っており、名前を見かけた読者が調べる場所が必要だからだ。`enabled` は別の答えとして
            // 残す。引退は単なる一時停止ではない。）
            ...(agent.retiredAt !== undefined
              ? { retiredAt: agent.retiredAt }
              : {}),
            waiting,
          };
        }),
        runtime: localRuntime,
        runtimes: [localRuntime, ...hostRuntimes],
      });
    } catch (error) {
      fail(res, error);
    }
  });

  // 【補足】POST /hosts/enrollment: Agent Host 登録用の資格情報を発行する（201）。
  // ボディに `supersedesHostId` がある場合は既存 Host の置き換えであり、より強い認可
  // （strict な mutation ゲート）を要求する。そのため、ゲートをリクエストごとに選び分ける
  // 小さなミドルウェアを先頭に挟んでいる（Express は引数に並べたハンドラーを next() で順に実行する）。
  const enrollMutation = deps.mutate();
  const replaceMutation = deps.mutate({ strict: true });
  app.post(
    `${prefix}/hosts/enrollment`,
    (req, res, next) =>
      (req.body?.supersedesHostId !== undefined
        ? replaceMutation
        : enrollMutation)(req, res, next),
    async (req: Request, res: Response) => {
      const runtime = runtimeFor(req, res);
      if (!runtime) return;
      const supersedesHostId: unknown = req.body?.supersedesHostId;
      if (
        supersedesHostId !== undefined &&
        (typeof supersedesHostId !== 'string' || !isValidId(supersedesHostId))
      ) {
        res
          .status(400)
          .json({ error: 'Invalid Agent Host replacement target.' });
        return;
      }
      try {
        res.status(201).json({
          ...(await issueAgentHostEnrollment(
            runtime.workspaceCwd,
            supersedesHostId,
          )),
          workspaceId: runtime.workspaceId,
        });
      } catch (error) {
        fail(res, error);
      }
    },
  );

  // Removing a Host is also how its credential is revoked: a lost machine or
  // a leaked host file stops authenticating on the next request.
  // （Host の削除は、その資格情報の失効手段も兼ねる。紛失したマシンや漏えいした Host ファイルは、
  // 次のリクエストから認証に通らなくなる。）
  // 【補足】レスポンスの agentsMadeLocal は、この Host にしか割り当てられておらず
  // ローカル実行へ戻されたエージェントの一覧（removeAgentHost の戻り値）。
  app.delete(
    `${prefix}/hosts/:hostId`,
    deps.mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const runtime = runtimeFor(req, res);
      if (!runtime) return;
      try {
        const result = await removeAgentHost(
          runtime.workspaceCwd,
          String(req.params['hostId']),
        );
        if (!result.removed) {
          res.status(404).json({ error: 'host_not_found' });
          return;
        }
        // Its runs, and queued runs nothing can start any more, end now
        // rather than wait for a lease that a revoked Host cannot renew.
        // The removal has already committed: a cleanup failure is logged and
        // must not turn this answer into a 5xx, which the caller would read
        // as "the Host is still enrolled", leaving the stranded runs live
        // with no signal.
        // （その Host の run と、もう誰も開始できなくなったキュー待ちの run は、失効した Host が
        // 更新できないリース（lease）の期限切れを待たず、ここで終了させる。削除自体は既に確定して
        // いるので、後片付けの失敗はログに残すだけにし、この応答を 5xx にしてはならない。
        // 5xx にすると呼び出し側は「Host はまだ登録されている」と解釈し、取り残された run が
        // 何の合図もなく生き続けてしまう。）
        // 【補足】`?.` によりオーケストレーター未生成なら何もしない。`.catch` で失敗を握りつぶし、
        // stderr にだけ記録する。
        await getSessionAgentOrchestrator(runtime.workspaceCwd)
          ?.endRunsForRemovedHost(
            String(req.params['hostId']),
            result.agentsMadeLocal,
          )
          .catch((error) => {
            writeStderrLine(
              `qwen serve: ending the runs of removed Host ${String(req.params['hostId'])} failed: ` +
                (error instanceof Error ? error.message : String(error)),
            );
          });
        res.json({ agentsMadeLocal: result.agentsMadeLocal });
      } catch (error) {
        fail(res, error);
      }
    },
  );

  // 【補足】POST /agents: エージェントを新規作成する。検証の順序:
  //   1. 名前の必須・形式チェック（isValidAgentName）
  //   2. 設定パッチ（readAgentConfigPatch）と execution（readAgentExecution）の検証
  //   3. ローカル実行ならプログラムがこのマシンにあるか、managed-host なら
  //      全 Host が存在し、少なくとも 1 台が指定プログラムを実行できるか
  //      （managed-host では agentType / model の指定は未対応のため 400）
  //   4. ロック下で squad 名・既存エージェント名（引退済み含む）との重複を確認して追記
  // 名前の比較は大文字小文字を区別しない。
  app.post(
    `${prefix}/agents`,
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = runtimeFor(req, res);
      if (!runtime) return;
      const root = runtime.workspaceCwd;
      try {
        const payload = (req.body ?? {}) as {
          name?: unknown;
          description?: unknown;
          agentType?: unknown;
          color?: unknown;
          model?: unknown;
          instructions?: unknown;
          maxConcurrentRuns?: unknown;
          execution?: unknown;
        };
        const name = String(payload.name ?? '').trim();
        if (!name) {
          res.status(400).json({ error: 'name_required' });
          return;
        }
        if (!isValidAgentName(name)) {
          res.status(400).json({
            error:
              'Agent names must start with a letter or number and contain at most 48 letters, numbers, underscores, or hyphens.',
          });
          return;
        }
        const config = readAgentConfigPatch(payload);
        if (config.error) {
          res.status(400).json({ error: config.error });
          return;
        }
        const execution = readAgentExecution(payload.execution);
        if (execution === 'invalid') {
          res.status(400).json({ error: 'execution_invalid' });
          return;
        }
        if (
          execution?.mode === 'local' &&
          execution.provider !== undefined &&
          !(await localPrograms()).includes(execution.provider)
        ) {
          res.status(400).json({ error: 'program_unavailable' });
          return;
        }
        if (execution?.mode === 'managed-host') {
          if (
            (typeof payload.agentType === 'string' &&
              payload.agentType.trim()) ||
            (typeof payload.model === 'string' && payload.model.trim())
          ) {
            res.status(400).json({ error: 'managed_host_persona_unsupported' });
            return;
          }
          const placed = (await readAgentHosts(root)).filter((host) =>
            execution.hostIds.includes(host.id),
          );
          if (placed.length !== execution.hostIds.length) {
            res.status(400).json({ error: 'agent_host_not_found' });
            return;
          }
          if (
            !placed.some((host) => {
              const programs = sessionHostPrograms(host);
              return execution.provider === undefined
                ? programs.length > 0
                : programs.includes(execution.provider);
            })
          ) {
            res.status(400).json({ error: 'program_unavailable' });
            return;
          }
        }
        // Narrowed on `apply` rather than on `error`: the success branch types
        // `error` as an optional undefined, which never discriminated the
        // union, so the guard above reads well and proves nothing to the
        // compiler. This one both proves it and survives into the callback.
        // （`error` ではなく `apply` で型を絞り込む。成功側の分岐では `error` がオプショナルな
        // undefined と型付けされており、ユニオンの判別に使えていないため、上のガードは読みやすい
        // だけでコンパイラーには何も証明しない。こちらは証明にもなり、コールバック内でも
        // 絞り込みが維持される。）
        // 【補足】TypeScript の型の絞り込み（narrowing）は、クロージャー内ではプロパティアクセス
        // `config.apply` に対して保持されないことがある。ローカル変数に取り出すのはそのため。
        const applyConfig = config.apply;
        if (!applyConfig) {
          res.status(500).json({ error: 'config_patch_unavailable' });
          return;
        }
        let created: WorkspaceAgent | undefined;
        let duplicate = false;
        // A retired agent still holds its name. Saying so is the difference
        // between a person renaming and a person hunting for an agent that is
        // not in the list.
        // （引退したエージェントも名前を保持し続ける。それを伝えるかどうかで、利用者が
        // 名前を変えるのか、一覧に見当たらないエージェントを探し回るのかが分かれる。）
        let duplicateRetired = false;
        let squadClash = false;
        // Agents and squads share one @-name space; the squads are read under
        // the same lock as this roster write, so neither can take the name in
        // between.
        // （エージェントと squad（エージェントのグループ）は 1 つの @名前空間を共有する。squad は
        // この名簿書き込みと同じロック下で読むので、その間にどちらかが名前を取ることはない。）
        // 【補足】コールバックは「現在の配列を受け取り、新しい配列を返す」形式。重複時は
        // 元の配列をそのまま返し、外側のフラグ変数で結果を伝える。
        await updateWorkspaceAgentsWithSquads(root, (agents, squads) => {
          if (
            squads.some(
              (squad) => squad.name.toLowerCase() === name.toLowerCase(),
            )
          ) {
            squadClash = true;
            return agents;
          }
          const clash = agents.find(
            (agent) => agent.name.toLowerCase() === name.toLowerCase(),
          );
          if (clash) {
            duplicate = true;
            duplicateRetired = clash.retiredAt !== undefined;
            return agents;
          }
          created = applyConfig({
            id: generateAgentId(),
            name,
            createdAt: Date.now(),
            ...(execution ? { execution } : {}),
          });
          return [...agents, created];
        });
        if (squadClash) {
          res
            .status(409)
            .json({ error: `A squad named "${name}" already exists.` });
          return;
        }
        if (duplicate) {
          res.status(409).json({
            error: duplicateRetired
              ? `A retired agent is named "${name}". Retired names stay taken so its old posts still read as its own.`
              : `An agent named "${name}" already exists.`,
          });
          return;
        }
        res.json({ id: created?.id });
      } catch (error) {
        fail(res, error);
      }
    },
  );

  // 【補足】DELETE /agents/:id: 物理削除ではなく「引退（retire）」させる。名簿には残り
  // （名前は予約されたまま）、アドレス指定できなくなる。紐づく隠しセッションは閉じる。
  app.delete(
    `${prefix}/agents/:id`,
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = runtimeFor(req, res);
      if (!runtime) return;
      const agentId = String(req.params['id']);
      try {
        // An agent cannot be retired out from under a run in flight.
        // TODO(multi-agent): check-then-retire is not atomic with the
        // orchestrator; a mention landing in between still starts a run.
        // （実行中の run があるエージェントは引退させられない。
        // TODO(multi-agent): 「確認してから引退」はオーケストレーターに対して原子的ではない。
        // その隙間に届いたメンションは run を開始してしまう。）
        if (await hasLiveRuns(runtime, agentId)) {
          res.status(409).json({ error: 'agent_has_live_work' });
          return;
        }
        const result = await retireWorkspaceAgent(
          runtime.workspaceCwd,
          agentId,
        );
        if (result === 'not_found') {
          res.status(404).json({ error: 'agent_not_found' });
          return;
        }
        // A retired agent's hidden sessions are closed: nothing resumes them.
        // （引退したエージェントの隠しセッションは閉じる。もう誰も再開しないため。）
        // 【補足】個々の closeSession の失敗は `.catch(() => {})` で無視し、全体を止めない。
        await Promise.all(
          runtime.bridge
            .listWorkspaceSessions(runtime.workspaceCwd)
            .filter(
              (session) =>
                session.sourceType === AGENT_SESSION_SOURCE_TYPE &&
                session.sourceId === agentId,
            )
            .map((session) =>
              runtime.bridge.closeSession(session.sessionId).catch(() => {}),
            ),
        );
        res.json({
          id: agentId,
          // The identity is gone from the roster's point of view and its
          // messages are still readable. `deleted` stays for callers that read
          // it, and says what actually happened alongside it.
          // （名簿から見ればこの ID は消えたが、メッセージは引き続き読める。`deleted` はそれを
          // 読む既存の呼び出し元のために残し、実際に起きたこと（retired）を並べて伝える。）
          deleted: true,
          retired: true,
        });
      } catch (error) {
        fail(res, error);
      }
    },
  );

  /**
   * Shares: A2A grants for one agent, so a caller outside this workspace can
   * message it. Each share is its own caller id, so revoking one leaves the
   * others working; the secret is returned once and only its hash is kept.
   *
   * 日本語
   * 共有（shares）: 1 つのエージェントに対する A2A（Agent-to-Agent）付与で、このワークスペースの
   * 外にいる呼び出し元がそのエージェントにメッセージを送れるようにする。共有ごとに別の
   * caller id を持つので、1 つを失効させても他は動き続ける。シークレットは一度だけ返され、
   * 保存されるのはそのハッシュのみ。
   *
   * 【補足】有効期限は 7 日（SHARE_TTL_MS）。knownAgent は、共有対象が存在し
   * アドレス指定可能（引退・無効でない）かを確認するヘルパー。
   */
  const SHARE_TTL_MS = 7 * 24 * 60 * 60_000;
  const knownAgent = async (runtime: WorkspaceRuntime, agentId: string) =>
    (await readWorkspaceAgents(runtime.workspaceCwd)).some(
      (agent) => agent.id === agentId && isAgentAddressable(agent),
    );

  // 【補足】GET /agents/:id/shares: 期限切れでない共有の一覧。シークレット（ハッシュ含む）は返さない。
  app.get(`${prefix}/agents/:id/shares`, async (req, res) => {
    const runtime = runtimeFor(req, res);
    if (!runtime) return;
    const agentId = String(req.params['id']);
    try {
      const now = Date.now();
      const shares = (await listA2AGrants(runtime.workspaceCwd))
        .filter(
          (grant) =>
            grant.agentId === agentId &&
            (grant.expiresAt === undefined || grant.expiresAt > now),
        )
        .map(({ callerId, createdAt, expiresAt }) => ({
          callerId,
          createdAt,
          ...(expiresAt !== undefined ? { expiresAt } : {}),
        }));
      res.json({ shares });
    } catch (error) {
      fail(res, error);
    }
  });

  // 【補足】POST /agents/:id/shares: 新しい共有を発行する。caller id は `share_` + ランダム 12 桁 16 進。
  // 応答には A2A エンドポイント URL（リクエストの Host ヘッダーから組み立てる）と、
  // この時だけ平文で返るシークレットを含む。
  app.post(
    `${prefix}/agents/:id/shares`,
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = runtimeFor(req, res);
      if (!runtime) return;
      const agentId = String(req.params['id']);
      try {
        if (!(await knownAgent(runtime, agentId))) {
          res.status(404).json({ error: 'agent_not_found' });
          return;
        }
        const callerId = `share_${randomBytes(6).toString('hex')}`;
        const expiresAt = Date.now() + SHARE_TTL_MS;
        const { secret } = await issueA2AGrant(runtime.workspaceCwd, {
          callerId,
          agentId,
          expiresAt,
        });
        res.status(201).json({
          endpoint: `${req.protocol}://${req.get('host') ?? '127.0.0.1'}/a2a/v1`,
          workspaceId: runtime.workspaceId,
          callerId,
          agentId,
          secret,
          expiresAt,
        });
      } catch (error) {
        fail(res, error);
      }
    },
  );

  // 【補足】DELETE /agents/:id/shares/:callerId: 指定共有を失効させる。
  app.delete(
    `${prefix}/agents/:id/shares/:callerId`,
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = runtimeFor(req, res);
      if (!runtime) return;
      try {
        const removed = await revokeA2AGrant(runtime.workspaceCwd, {
          agentId: String(req.params['id']),
          callerId: String(req.params['callerId']),
        });
        if (!removed) {
          res.status(404).json({ error: 'share_not_found' });
          return;
        }
        res.json({ revoked: true });
      } catch (error) {
        fail(res, error);
      }
    },
  );

  // 【補足】PATCH /agents/:id: エージェントの部分更新（enabled・設定項目・execution）。
  // 何も変更指定が無ければ 400 nothing_to_update。実行環境の変更や無効化が生きている run を
  // 取り残す場合は 409 agent_has_live_work。ストア側の結果コードを HTTP ステータスに対応付けて返す。
  app.patch(
    `${prefix}/agents/:id`,
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = runtimeFor(req, res);
      if (!runtime) return;
      const payload = (req.body ?? {}) as {
        enabled?: unknown;
        description?: unknown;
        color?: unknown;
        model?: unknown;
        instructions?: unknown;
        agentType?: unknown;
        maxConcurrentRuns?: unknown;
        execution?: unknown;
      };
      const enabled = payload.enabled;
      if (enabled !== undefined && typeof enabled !== 'boolean') {
        res.status(400).json({ error: 'enabled_invalid' });
        return;
      }
      // Every configurable field is optional and a missing one is left alone,
      // so a form that edits one thing cannot blank the rest. Clearing is
      // still possible, and says so: an explicit null removes the override.
      // （設定可能な項目はすべて任意で、無い項目はそのまま残す。これで 1 項目だけを編集する
      // フォームが他の項目を消してしまうことはない。消去も可能で、明示的な null が上書きを外す。）
      const config = readAgentConfigPatch(payload);
      if (config.error) {
        res.status(400).json({ error: config.error });
        return;
      }
      const execution = readAgentExecution(payload.execution);
      if (execution === 'invalid') {
        res.status(400).json({ error: 'execution_invalid' });
        return;
      }
      if (enabled === undefined && !config.touched && execution === undefined) {
        res.status(400).json({ error: 'nothing_to_update' });
        return;
      }
      const applyConfig = config.apply;
      if (!applyConfig) {
        res.status(500).json({ error: 'config_patch_unavailable' });
        return;
      }
      try {
        const agentId = String(req.params['id']);
        // Moving an agent under a live run would leave that run on a runtime
        // the agent no longer names. Disabling one strands the runs it has
        // queued: a disabled agent is not addressable, so a queued run can
        // never start, and nothing settles it — leaving the agent unable to
        // run and refused (`409 agent_has_live_work`) when it is deleted.
        // A run already executing does not block the disable: it finishes.
        // （実行中の run の下でエージェントを移動させると、その run はエージェントがもう指していない
        // ランタイム上に取り残される。無効化は、そのエージェントがキューに積んだ run を宙に浮かせる:
        // 無効なエージェントはアドレス指定できないので、キュー待ちの run は決して開始されず、
        // 何もそれを決着させない。結果、エージェントは実行できず、削除しようとしても
        // `409 agent_has_live_work` で拒否される状態になる。既に実行中の run は無効化を妨げない
        // （そのまま完了する）。）
        // 【補足】つまり execution 変更時はすべての run が、無効化時は queued の run だけが阻害要因。
        if (execution !== undefined || enabled === false) {
          const strands = (await liveRunsForRosterChange(runtime)).some(
            (run) =>
              run.agentId === agentId &&
              (execution !== undefined || run.status === 'queued'),
          );
          if (strands) {
            res.status(409).json({ error: 'agent_has_live_work' });
            return;
          }
        }
        if (
          execution?.mode === 'local' &&
          execution.provider !== undefined &&
          !(await localPrograms()).includes(execution.provider)
        ) {
          res.status(400).json({ error: 'program_unavailable' });
          return;
        }
        if (execution?.mode === 'managed-host') {
          const hosts = await readAgentHosts(runtime.workspaceCwd);
          const placed = hosts.filter((host) =>
            execution.hostIds.includes(host.id),
          );
          if (placed.length !== execution.hostIds.length) {
            res.status(400).json({ error: 'agent_host_not_found' });
            return;
          }
          if (
            !placed.some((host) => {
              const programs = sessionHostPrograms(host);
              return execution.provider === undefined
                ? programs.length > 0
                : programs.includes(execution.provider);
            })
          ) {
            res.status(400).json({ error: 'program_unavailable' });
            return;
          }
        }
        const result = await updateWorkspaceAgent(
          runtime.workspaceCwd,
          agentId,
          {
            ...(config.touched ? { applyConfig } : {}),
            ...(execution !== undefined ? { execution } : {}),
            ...(enabled !== undefined ? { enabled } : {}),
          },
        );
        // 【補足】updateWorkspaceAgent（core の store.ts）はロック下で再検証し、結果を文字列コードで返す。
        // ルート側の事前検証と、ロック取得後の状態変化の両方に備えた二重チェックになっている。
        if (result !== 'updated') {
          const [status, error] =
            result === 'not_found'
              ? ([404, 'agent_not_found'] as const)
              : result === 'retired'
                ? ([409, 'agent_retired'] as const)
                : result === 'host_not_found'
                  ? ([400, 'agent_host_not_found'] as const)
                  : result === 'program_unavailable'
                    ? ([400, 'program_unavailable'] as const)
                    : ([400, 'managed_host_persona_unsupported'] as const);
          res.status(status).json({ error });
          return;
        }
        res.json({
          id: agentId,
          ...(enabled !== undefined ? { enabled } : {}),
          updated: true,
        });
      } catch (error) {
        fail(res, error);
      }
    },
  );
}
