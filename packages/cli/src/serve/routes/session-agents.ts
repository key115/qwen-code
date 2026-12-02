/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * HTTP surface of session multi-agent collaboration (agents answering
 * @-mentions inside an ordinary chat session). Mounted next to
 * `registerWorkspaceAgentRoutes` under the same prefix, opt-in and gates:
 * bearer auth (global), trusted workspace, per-workspace
 * `experimental.agentCollaboration` (404 `agent_collaboration_disabled`),
 * and strict `mutate` on every POST.
 *
 *   GET  /workspaces/:workspace/agent/sessions/:sessionId/runs
 *   GET  /workspaces/:workspace/agent/session-events?sessionId=
 *   POST /workspaces/:workspace/agent/sessions/:sessionId/mentions
 *   POST /workspaces/:workspace/agent/sessions/:sessionId/runs/:runId/cancel
 *   POST /workspaces/:workspace/agent/sessions/:sessionId/runs/:runId/retry
 *   POST /workspaces/:workspace/agent/sessions/:sessionId/stop
 *   POST /workspaces/:workspace/agent/sessions/:sessionId/runs/:runId/permission/:requestId
 *
 * Mounted separately, BEFORE the daemon bearer gate (see
 * {@link registerSessionAgentSendRoute}), authenticated by the
 * (chat session, agent) binding's `session_send` token:
 *
 *   POST /workspaces/:workspace/agent/sessions/:sessionId/agents/:agentId/send
 *
 * 日本語
 * セッション内マルチエージェント協調（通常のチャットセッションの中で、@メンションされた
 * エージェントが応答する機能）の HTTP 窓口。`registerWorkspaceAgentRoutes` と同じプレフィックス・
 * オプトイン・ゲートの下に並べてマウントされる: ベアラー認証（グローバル）、信頼済みワークスペース、
 * ワークスペースごとの `experimental.agentCollaboration`（無効なら 404 `agent_collaboration_disabled`）、
 * そしてすべての POST に対する厳格な `mutate`。
 *
 *   GET  .../sessions/:sessionId/runs                           （実行（run）一覧のスナップショット）
 *   GET  .../session-events?sessionId=                          （実行状況の SSE ストリーム）
 *   POST .../sessions/:sessionId/mentions                       （@メンションを送って実行を開始）
 *   POST .../sessions/:sessionId/runs/:runId/cancel             （実行の取り消し）
 *   POST .../sessions/:sessionId/runs/:runId/retry              （失敗した実行の再試行）
 *   POST .../sessions/:sessionId/stop                           （セッション内の全実行を停止）
 *   POST .../sessions/:sessionId/runs/:runId/permission/:requestId（ツール実行許可への回答）
 *
 * 次のルートは別途、デーモンのベアラー認証ゲートより「前」にマウントされ
 * （{@link registerSessionAgentSendRoute} 参照）、（チャットセッション, エージェント）の
 * 紐付け（binding）ごとの `session_send` トークンで認証される:
 *
 *   POST .../sessions/:sessionId/agents/:agentId/send
 */

// 【補足】このファイルの役割: セッション内マルチエージェント機能の HTTP ルートを登録し、
// ワークスペースごとのオーケストレーター（SessionAgentOrchestrator。エージェント実行の管理役）の
// 生成・破棄のライフサイクルも管理する。
// - 登録元: packages/cli/src/serve/server.ts
//   - registerSessionAgentRoutes(): agentCollaboration がどこかで有効なときに認証後のルートとして登録
//   - registerSessionAgentSendRoute(): 認証ゲート（app.use(authenticate)）より前に登録
// - オーケストレーター本体: packages/cli/src/serve/session-agents/orchestrator.ts
// - イベント配信: packages/cli/src/serve/session-agents/events.ts（getSessionAgentEventHub）
// - ensureSessionAgentOrchestratorForRuntime() は routes/agent-hosts.ts（リモート Host 連携）や
//   routes/workspace-agents.ts からも呼ばれる。
// 用語: 「run」= 1 つのエージェントが 1 つのメンションに応答する 1 回の実行単位。
// 「frame」= クライアントへ送る run の状態などのイベント 1 件。
import express from 'express';
import type { Application, Request, RequestHandler, Response } from 'express';
import { resolveRuntimeWorktreeRootSetting } from '../server/worktree-root.js';
import type { SessionAgentEventFrame } from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';
import {
  isTerminalSessionAgentRunStatus,
  isValidSessionAgentsSessionId,
} from '@qwen-code/qwen-code-core/agents/session-agents/binding-store.js';
import {
  disposeAllSessionAgentOrchestrators,
  disposeSessionAgentOrchestrator,
  ensureSessionAgentOrchestrator,
  getSessionAgentOrchestrator,
  SessionAgentError,
  type SessionAgentOrchestrator,
  type SessionAgentStopReason,
} from '../session-agents/orchestrator.js';
import { getSessionAgentEventHub } from '../session-agents/events.js';
import { AGENT_SESSION_SOURCE_TYPE } from '../../runtime/agent-session-source.js';
import { detectFromLoopback } from '../server/request-helpers.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParam,
} from '../workspace-route-runtime.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import type { RateLimiterInstance } from '../rate-limit.js';
import type { StandaloneSessionService } from '../conversations/standalone-session-service.js';
import { isLoopbackAddress } from '../loopback-binds.js';
import type { DaemonLogger } from '../daemon-logger.js';
import type { SseAdmissionCaps } from '../daemon-status.js';
import { checkSseAdmission, countSseStream } from '../sse-occupancy.js';

// 【補足】モジュールレベルの可変変数。registerSessionAgentRoutes() が呼ばれたときに、
// deps を閉じ込めたオーケストレーター生成関数がここに設定される。ルートが未登録（機能無効）なら
// undefined のままで、下の ensureSessionAgentOrchestratorForRuntime() は常に undefined を返す。
let orchestratorFactory:
  | ((runtime: WorkspaceRuntime) => SessionAgentOrchestrator | undefined)
  | undefined;

/**
 * The workspace's orchestrator, created on demand with the same wiring the
 * session-agent routes use. Host transport routes call this rather than
 * `getSessionAgentOrchestrator`, so a Host renewing a lease right after a
 * daemon restart reaches the orchestrator whose startup recovery re-adopts
 * that run, instead of being told every lease is gone.
 *
 * 日本語
 * ワークスペースのオーケストレーターを、セッションエージェントのルートと同じ配線で必要に応じて生成して返す。
 * Host 転送ルートは `getSessionAgentOrchestrator`（既存を取得するだけ）ではなくこちらを呼ぶ。
 * これにより、デーモン再起動直後にリース（lease）を更新しに来た Host が、起動時リカバリでその run を
 * 引き取り直すオーケストレーターに到達でき、「すべてのリースが消えた」と返されずに済む。
 *
 * 【補足】機能が無効・ランタイムが閉じている場合は undefined を返す（呼び出し側は 404 等で扱う）。
 */
export function ensureSessionAgentOrchestratorForRuntime(
  runtime: WorkspaceRuntime,
): SessionAgentOrchestrator | undefined {
  return orchestratorFactory?.(runtime);
}

// 【補足】registerSessionAgentRoutes() の依存。設定値は「ワークスペース cwd を受け取って値を返す関数」で
// 渡され、呼ばれるたびに最新の設定を読む（設定変更をデーモン再起動なしで反映できる）。
export interface RegisterSessionAgentRoutesDeps {
  workspaceRegistry: WorkspaceRegistry;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  /** Same per-workspace opt-in check `registerWorkspaceAgentRoutes` uses. （`registerWorkspaceAgentRoutes` と同じ、ワークスペース単位のオプトイン判定。） */
  isAgentCollaborationEnabledFor: (workspaceCwd: string) => boolean;
  /** `experimental.agentChainLimit` for a workspace; absent means unlimited. （ワークスペースの `experimental.agentChainLimit`。未指定なら無制限。） */
  // 【補足】チェーン上限 = エージェントが別のエージェントをメンションして連鎖的に起動できる回数の上限。
  // 未指定時は下の orchestratorFor() で `?? 0` となり、0 が無制限を意味する。
  agentChainLimitFor?: (workspaceCwd: string) => number;
  /** `experimental.agentTokenBudget` per workspace (default 1M, 0 = unlimited). （ワークスペースごとの `experimental.agentTokenBudget`。既定 100 万、0 は無制限。） */
  agentTokenBudgetFor?: (workspaceCwd: string) => number;
  /**
   * This daemon's loopback base URL (e.g. `http://127.0.0.1:<port>`), where
   * a program's `session_send` MCP child reaches the binding's send route.
   * Absent (or not loopback) means local turns (qwen, Claude, Codex) get no
   * `session_send` tool.
   * server.ts passes `relayBaseUrl(...)`, which is undefined for a bind to
   * one non-loopback address or under TLS.
   * TODO(multi-agent): confirm on a live daemon that `hostAllowlist` accepts
   * `Host: 127.0.0.1:<port>` for a wildcard or `localhost` bind.
   *
   * 日本語
   * このデーモンのループバック用ベース URL（例: `http://127.0.0.1:<port>`）。プログラムの
   * `session_send` MCP 子プロセスは、ここを使って紐付けの send ルートに到達する。
   * 未指定（またはループバックでない）なら、ローカルのターン（qwen, Claude, Codex）には
   * `session_send` ツールが与えられない。
   * server.ts は `relayBaseUrl(...)` を渡す。これはループバック以外の単一アドレスへの bind、
   * または TLS 使用時には undefined になる。
   * TODO(multi-agent): ワイルドカードまたは `localhost` への bind で、`hostAllowlist` が
   * `Host: 127.0.0.1:<port>` を受け入れることを実デーモンで確認する。
   */
  daemonLoopbackBaseUrl?: () => string | undefined;
  /**
   * The daemon's standalone (daemon-owned) chat session service, when it has
   * one. Those sessions live in the Conversations runtime and are restored
   * through it (pinned working directory), not with `bridge.resumeSession`.
   *
   * 日本語
   * デーモンのスタンドアロン（デーモン所有の）チャットセッションサービス（ある場合）。
   * そうしたセッションは Conversations ランタイムに属し、`bridge.resumeSession` ではなく
   * そのサービス経由で（作業ディレクトリを固定したまま）復元される。
   * 【補足】`Pick<T, 'resume'>` は型 T から resume メソッドだけを抜き出した型。
   * 必要最小限の依存だけを要求し、テストでモックしやすくする。
   */
  standaloneSessionService?: () =>
    | Pick<StandaloneSessionService, 'resume'>
    | undefined;
  // 【補足】SSE（Server-Sent Events）接続数の受け入れ上限と、それを超えたときのログ出力先。
  sseAdmissionCaps?: SseAdmissionCaps;
  daemonLog?: DaemonLogger;
}

/**
 * Path of one (chat session, agent) binding's `session_send` endpoint,
 * relative to the daemon.
 *
 * 日本語
 * （チャットセッション, エージェント）紐付け 1 つ分の `session_send` エンドポイントの、
 * デーモンからの相対パス。
 * 【補足】各要素は encodeURIComponent でエスケープし、ID 内の `/` などでパスが壊れないようにする。
 */
export function sessionSendPath(
  workspaceId: string,
  sessionId: string,
  agentId: string,
): string {
  return `/workspaces/${encodeURIComponent(workspaceId)}/agent/sessions/${encodeURIComponent(
    sessionId,
  )}/agents/${encodeURIComponent(agentId)}/send`;
}

// 【補足】オーケストレーターの起動・破棄要否を定期点検する間隔（5 秒）と、
// SSE 接続を維持するためのハートビート（コメント行 `: ping`）送信間隔（20 秒）。
// `5_000` の `_` は数値リテラルの桁区切り（Java と同じ）。
const TEARDOWN_CHECK_MS = 5_000;
const SSE_HEARTBEAT_MS = 20_000;

// 【補足】認証済みのセッションエージェント用ルートを登録し、同時にオーケストレーターの
// ライフサイクル管理（定期点検タイマー）を開始する。停止は app.locals.stopSessionAgentOrchestrators()
// （server.ts のシャットダウン処理から呼ばれる）で行う。
export function registerSessionAgentRoutes(
  app: Application,
  deps: RegisterSessionAgentRoutesDeps,
): void {
  const prefix = '/workspaces/:workspace/agent';
  /** Which runtime each live orchestrator was built for. （稼働中の各オーケストレーターが、どのランタイム向けに作られたか。） */
  // 【補足】キーは workspaceCwd。生成時の bridge と generationGuard を覚えておき、
  // teardownCheck() で現在のランタイムと比較して「ランタイムが入れ替わったか」を判定する。
  const owners = new Map<
    string,
    {
      bridge: WorkspaceRuntime['bridge'];
      generationGuard: WorkspaceRuntime['generationGuard'];
    }
  >();

  // 【補足】リクエストの :workspace からランタイムを解決し、共通ゲート（信頼・機能有効・
  // ランタイム未閉鎖）を検査する。不合格ならエラー応答済みで undefined を返す。
  const runtimeFor = (
    req: Request,
    res: Response,
  ): WorkspaceRuntime | undefined => {
    const runtime = resolveWorkspaceRuntimeFromParam(
      deps.workspaceRegistry,
      req,
      res,
    );
    if (!runtime) return undefined;
    if (!requireTrustedWorkspaceRuntime(runtime, res)) return undefined;
    if (!deps.isAgentCollaborationEnabledFor(runtime.workspaceCwd)) {
      res.status(404).json({ error: 'agent_collaboration_disabled' });
      return undefined;
    }
    if (runtime.generationGuard?.closed) {
      res.status(503).json({ error: 'workspace_runtime_closed' });
      return undefined;
    }
    return runtime;
  };

  // 【補足】ランタイムに対応するオーケストレーターを取得（無ければ生成）し、owners に記録する。
  // ensureSessionAgentOrchestrator() は同じ bridge なら既存を返し、bridge が変わっていれば
  // 古いものを破棄して作り直す。渡すオプションはすべて関数（遅延評価）なので、設定変更が都度反映される:
  // - getWorktreeRoot: エージェント用 git worktree の置き場所
  // - chainLimit / tokenBudget: 連鎖上限・トークン予算
  // - sessionSendUrl: エージェントの MCP 子プロセスに教える session_send の URL
  //   （ループバック URL が無ければ undefined = session_send ツール無し）
  // - restoreSession: 停止中のチャットセッションを再開する方法
  const orchestratorFor = (
    runtime: WorkspaceRuntime,
  ): SessionAgentOrchestrator => {
    const workspaceCwd = runtime.workspaceCwd;
    const workspaceId = runtime.workspaceId;
    const orchestrator = ensureSessionAgentOrchestrator({
      workspaceCwd,
      bridge: runtime.bridge,
      getWorktreeRoot: () => resolveRuntimeWorktreeRootSetting(runtime),
      chainLimit: () => deps.agentChainLimitFor?.(workspaceCwd) ?? 0,
      ...(deps.agentTokenBudgetFor
        ? { tokenBudget: () => deps.agentTokenBudgetFor!(workspaceCwd) }
        : {}),
      sessionSendUrl: (sessionId, agentId) => {
        const base = deps.daemonLoopbackBaseUrl?.();
        if (!base) return undefined;
        return `${base.replace(/\/+$/, '')}${sessionSendPath(workspaceId, sessionId, agentId)}`;
      },
      restoreSession: async (sessionId) => {
        // The Conversations runtime owns the standalone chat sessions; it
        // restores one the way create-sub-session.ts restores a parent (the
        // attached client is left to the idle reaper).
        // スタンドアロンのチャットセッションは Conversations ランタイムが所有する。
        // create-sub-session.ts が親セッションを復元するのと同じ方法で復元する
        // （接続されたクライアントの後始末はアイドル回収処理（idle reaper）に任せる）。
        // 【補足】それ以外のランタイムでは通常の ACP ブリッジの resumeSession() で再開する。
        const standalone =
          runtime.provenance === 'live-conversation'
            ? deps.standaloneSessionService?.()
            : undefined;
        if (standalone) {
          await standalone.resume(sessionId);
          return;
        }
        await runtime.bridge.resumeSession({ sessionId, workspaceCwd });
      },
    });
    owners.set(workspaceCwd, {
      bridge: runtime.bridge,
      generationGuard: runtime.generationGuard,
    });
    return orchestrator;
  };
  // 【補足】モジュール変数に生成関数を公開し、他ルート（agent-hosts.ts 等）から
  // ensureSessionAgentOrchestratorForRuntime() 経由で使えるようにする。
  orchestratorFactory = (runtime) =>
    deps.isAgentCollaborationEnabledFor(runtime.workspaceCwd) &&
    !runtime.generationGuard?.closed
      ? orchestratorFor(runtime)
      : undefined;

  // 【補足】URL の :sessionId を検証（不正なら 400）。ファイルパスにも使われるため形式を厳しく確認する。
  const sessionIdParam = (req: Request, res: Response): string | undefined => {
    const sessionId = req.params['sessionId'];
    if (!isValidSessionAgentsSessionId(sessionId)) {
      res.status(400).json({ error: 'invalid_session_id' });
      return undefined;
    }
    return sessionId;
  };

  // 【補足】例外を HTTP 応答に変換する。SessionAgentError はオーケストレーターが意図的に投げる
  // 業務エラー（status/code/details 付き）。ワークスペースロック競合は 503 workspace_busy と
  // Retry-After: 11 秒で再試行を促す。それ以外は 500。
  const fail = (res: Response, error: unknown) => {
    if (error instanceof SessionAgentError) {
      res.status(error.status).json({
        error: error.code,
        message: error.message,
        ...(error.details ?? {}),
      });
      return;
    }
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

  /**
   * Stops a workspace's agents when its runtime goes away, is replaced,
   * becomes untrusted, or opts out. Opting out also cancels and closes every
   * `sourceType: 'agent'` session (the agents' hidden native sessions):
   * nothing resumes them, and the bridge would otherwise keep them until its
   * idle reaper.
   *
   * 日本語
   * ワークスペースのランタイムが消えた・置き換わった・未信頼になった・オプトアウトされたときに、
   * そのワークスペースのエージェントを停止する。オプトアウト時は、すべての `sourceType: 'agent'`
   * セッション（エージェントの隠しネイティブセッション）も取り消して閉じる。それらを再開するものは
   * 無く、放置するとブリッジはアイドル回収処理まで保持し続けてしまうため。
   *
   * 【補足】実装上この関数自体は「エージェントセッションを閉じる」部分だけで、停止判定は下の
   * teardownCheck() が行い、collaboration_disabled（オプトアウト）のときだけこれを呼ぶ。
   * 個々の取り消し・クローズの失敗は無視して（catch(() => {})）、残りのセッションの処理を続ける。
   */
  const closeAgentSessions = async (runtime: WorkspaceRuntime) => {
    const { bridge } = runtime;
    await Promise.all(
      bridge
        .listWorkspaceSessions(runtime.workspaceCwd)
        .filter((session) => session.sourceType === AGENT_SESSION_SOURCE_TYPE)
        .map(async (session) => {
          await bridge.cancelSession(session.sessionId).catch(() => {});
          await bridge.closeSession(session.sessionId).catch(() => {});
        }),
    );
  };
  // 【補足】TEARDOWN_CHECK_MS ごとに実行される定期点検。2 段階:
  // 1. 起動: 信頼済み・未閉鎖・機能有効なのにオーケストレーターが無いワークスペースで生成する
  // 2. 停止: owners の各ワークスペースについて停止理由を判定し、理由があれば破棄する
  //    理由の優先順位: workspace_closed（消えた／閉じた）> workspace_untrusted >
  //    runtime_replaced（bridge か generationGuard が別物になった）> collaboration_disabled
  //    判定中に例外が出たら shutdown 扱い。オプトアウト時のみ隠しエージェントセッションも閉じる。
  const teardownCheck = () => {
    const runtimes = deps.workspaceRegistry.list();
    // Bring up each enabled workspace's orchestrator without waiting for a
    // first mention: its startup recovery closes runs a previous daemon left
    // live and makes queued remote runs available to Host pickup.
    // 最初のメンションを待たずに、有効な各ワークスペースのオーケストレーターを起動する。
    // その起動時リカバリが、前回のデーモンが実行中のまま残した run を閉じ、キュー済みの
    // リモート run を Host が受け取れる状態にする。
    for (const runtime of runtimes) {
      if (owners.has(runtime.workspaceCwd)) continue;
      try {
        if (
          runtime.trusted &&
          !runtime.generationGuard?.closed &&
          deps.isAgentCollaborationEnabledFor(runtime.workspaceCwd)
        ) {
          orchestratorFor(runtime);
        }
      } catch {
        // Retried on the next tick.
        // 次回の点検で再試行される。
      }
    }
    // 【補足】`[...owners]` でエントリを配列にコピーしてから回す。ループ中に owners.delete() するため。
    for (const [workspaceCwd, owner] of [...owners]) {
      const runtime = runtimes.find(
        (candidate) => candidate.workspaceCwd === workspaceCwd,
      );
      // Why the orchestrator stops: the error its interrupted runs show.
      // オーケストレーターが停止する理由。中断された run に表示されるエラーになる。
      let reason: SessionAgentStopReason | undefined;
      try {
        if (!runtime || runtime.generationGuard?.closed === true) {
          reason = 'workspace_closed';
        } else if (!runtime.trusted) {
          reason = 'workspace_untrusted';
        } else if (
          runtime.bridge !== owner.bridge ||
          runtime.generationGuard !== owner.generationGuard
        ) {
          reason = 'runtime_replaced';
        } else if (!deps.isAgentCollaborationEnabledFor(workspaceCwd)) {
          reason = 'collaboration_disabled';
        }
      } catch {
        reason = 'shutdown';
      }
      if (!reason) continue;
      // 【補足】owners からは即座に外し、破棄自体は非同期で進める（`void` は Promise を待たない明示）。
      // 破棄やセッションクローズの失敗は握りつぶす（タイマー処理を止めないため）。
      owners.delete(workspaceCwd);
      const optedOut =
        reason === 'collaboration_disabled' ? runtime : undefined;
      void disposeSessionAgentOrchestrator(workspaceCwd, reason)
        .catch(() => {})
        .then(() => optedOut && closeAgentSessions(optedOut))
        .catch(() => {});
    }
  };
  // 【補足】unref() はこのタイマーだけが残っていてもプロセス終了を妨げないようにする Node.js の機能。
  // 登録直後にも 1 回点検し、デーモン起動時のリカバリを待たせない。
  // app.locals に停止関数を置き、server.ts のシャットダウン処理から呼べるようにする。
  const teardownTimer = setInterval(teardownCheck, TEARDOWN_CHECK_MS);
  teardownTimer.unref?.();
  teardownCheck();
  app.locals['stopSessionAgentOrchestrators'] = () => {
    clearInterval(teardownTimer);
    owners.clear();
    void disposeAllSessionAgentOrchestrators().catch(() => {});
  };

  app.get(
    `${prefix}/sessions/:sessionId/runs`,
    async (req: Request, res: Response) => {
      const runtime = runtimeFor(req, res);
      if (!runtime) return;
      const sessionId = sessionIdParam(req, res);
      if (!sessionId) return;
      // A read never creates an orchestrator: no orchestrator, no runs.
      // 読み取りではオーケストレーターを生成しない: オーケストレーターが無ければ run も無い。
      const orchestrator = getSessionAgentOrchestrator(runtime.workspaceCwd);
      try {
        res.json({
          frames: orchestrator ? await orchestrator.snapshot(sessionId) : [],
        });
      } catch (error) {
        fail(res, error);
      }
    },
  );

  /**
   * Live run frames for one chat session. Nothing is replayed: the stream
   * opens with the current snapshot, then follows. A congested client skips
   * intermediate streaming frames (the next one carries the whole text) but
   * never a status change.
   *
   * 日本語
   * 1 つのチャットセッションの run フレームをライブ配信する。過去分の再送（replay）はしない:
   * ストリームは現在のスナップショットで始まり、その後の変化を追う。混雑した（書き込みが詰まった）
   * クライアントは途中のストリーミングフレームを飛ばす（次のフレームが全文を運ぶので問題ない）が、
   * 状態変化のフレームは決して飛ばさない。
   *
   * 【補足】SSE（Server-Sent Events）の処理の流れ:
   * 1. checkSseAdmission で同時接続数の上限を確認し、超えていれば拒否
   * 2. text/event-stream のヘッダーを即時送出（flushHeaders）
   * 3. イベントハブを購読 → スナップショットを送信 → 以降はハブからのフレームを send() で転送
   * 4. 20 秒ごとに `: ping` を送って中継プロキシの切断を防ぐ
   * 5. クライアント切断（req 'close'）やランタイム閉鎖で stop() し、購読とタイマーを解放
   * 背圧（backpressure）制御: res.write() が false を返したら congested=true とし、'drain' イベントで解除。
   * 混雑中は「状態が変わらない run フレーム」だけを捨てる。lastStatus は runId ごとの最後に送った状態で、
   * 終了状態（terminal）になったら削除する（マップの肥大化防止）。
   */
  app.get(`${prefix}/session-events`, async (req: Request, res: Response) => {
    const runtime = runtimeFor(req, res);
    if (!runtime) return;
    const sessionId = req.query['sessionId'];
    if (!isValidSessionAgentsSessionId(sessionId)) {
      res.status(400).json({ error: 'invalid_session_id' });
      return;
    }
    if (
      !checkSseAdmission({
        surface: 'agentEvents',
        req,
        res,
        caps: deps.sseAdmissionCaps,
        daemonLog: deps.daemonLog,
        logContext: { sessionId },
      })
    ) {
      return;
    }
    countSseStream('agentEvents', req, res);
    res.status(200).set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    let closed = false;
    let congested = false;
    const lastStatus = new Map<string, string>();
    const stop = (endResponse = false) => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
      if (endResponse && !res.writableEnded) res.end();
    };
    res.on('drain', () => {
      congested = false;
    });
    const send = (frame: SessionAgentEventFrame) => {
      if (runtime.generationGuard?.closed) {
        stop(true);
        return;
      }
      if (closed) return;
      if (frame.type === 'run') {
        const statusChanged = lastStatus.get(frame.runId) !== frame.status;
        if (congested && !statusChanged) return;
        if (isTerminalSessionAgentRunStatus(frame.status)) {
          lastStatus.delete(frame.runId);
        } else {
          lastStatus.set(frame.runId, frame.status);
        }
      }
      congested = !res.write(
        `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`,
      );
    };
    const heartbeat = setInterval(() => {
      if (runtime.generationGuard?.closed) stop(true);
      else if (!closed) res.write(': ping\n\n');
    }, SSE_HEARTBEAT_MS);
    heartbeat.unref?.();
    // Subscribe before the snapshot so nothing falls between the two; a
    // frame seen twice is harmless (the client keys frames by runId).
    // スナップショットより先に購読し、両者の間でフレームを取りこぼさないようにする。
    // 同じフレームを 2 回受け取っても害はない（クライアントは runId をキーにフレームを扱う）。
    // 【補足】`const unsubscribe` は上の stop() からも参照される。【推測】stop() が呼ばれるのは
    // 購読完了後（クライアント切断・ランタイム閉鎖時）を想定しており、TDZ（宣言前アクセス）エラーにはならない前提。
    const unsubscribe = getSessionAgentEventHub(runtime.workspaceCwd).subscribe(
      send,
      sessionId,
    );
    req.on('close', () => stop());
    const orchestrator = getSessionAgentOrchestrator(runtime.workspaceCwd);
    if (!orchestrator) return;
    try {
      for (const frame of await orchestrator.snapshot(sessionId)) send(frame);
    } catch {
      // The snapshot is a convenience; the stream itself is still valid.
      // スナップショットは便宜上のもの。失敗してもストリーム自体は有効なまま。
    }
  });

  // 【補足】@メンションの投稿。チャット本文を受け取り、オーケストレーターがメンションされた
  // エージェントの run を開始（またはキュー投入）する。非同期処理の受付なので 202 Accepted を返す。
  // 書き込み系なのでオーケストレーターが無ければ生成する（orchestratorFor）。
  app.post(
    `${prefix}/sessions/:sessionId/mentions`,
    deps.mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const runtime = runtimeFor(req, res);
      if (!runtime) return;
      const sessionId = sessionIdParam(req, res);
      if (!sessionId) return;
      const orchestrator = orchestratorFor(runtime);
      const body = (req.body ?? {}) as {
        text?: unknown;
        clientMessageId?: unknown;
      };
      try {
        // TODO(multi-agent): attachments on an @-mention are refused for now
        // (session-multi-agent design §8-6); the body carries text only.
        // TODO(multi-agent): @メンションへの添付ファイルは当面拒否する
        // （session-multi-agent 設計 §8-6）。ボディはテキストのみを運ぶ。
        // 【補足】clientMessageId はクライアント側で採番したメッセージ ID。orchestrator.mention() は
        // これについて冪等（idempotent）で、同じ ID の再送で run が二重に作られない。
        const result = await orchestrator.mention(sessionId, {
          text: body.text,
          clientMessageId: body.clientMessageId,
        });
        res.status(202).json(result);
      } catch (error) {
        fail(res, error);
      }
    },
  );

  // 【補足】run の取り消し。既存オーケストレーターだけを使い（生成しない）、
  // 対象 run が無い／取り消せなければ 404 run_not_found。
  app.post(
    `${prefix}/sessions/:sessionId/runs/:runId/cancel`,
    deps.mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const runtime = runtimeFor(req, res);
      if (!runtime) return;
      const sessionId = sessionIdParam(req, res);
      if (!sessionId) return;
      const orchestrator = getSessionAgentOrchestrator(runtime.workspaceCwd);
      try {
        const cancelled = orchestrator
          ? await orchestrator.cancel(sessionId, req.params['runId'] ?? '')
          : false;
        if (!cancelled) {
          res.status(404).json({ error: 'run_not_found' });
          return;
        }
        res.json({ cancelled: true });
      } catch (error) {
        fail(res, error);
      }
    },
  );

  /**
   * Re-queues a failed / offline run (one a daemon restart interrupted shows
   * `retryable: true` on its frame) as a new run. 202 `{runId, agentId,
   * status}`; 404 `run_not_found`; 409 `run_not_retryable` /
   * `run_already_retried` / `agent_unavailable`.
   *
   * 日本語
   * 失敗した／オフラインの run（デーモン再起動で中断されたものはフレームに `retryable: true` が付く）を
   * 新しい run として再投入する。202 `{runId, agentId, status}`、404 `run_not_found`、
   * 409 `run_not_retryable` / `run_already_retried` / `agent_unavailable`。
   * 【補足】再起動直後はオーケストレーターが未生成のことがあるため、orchestratorFor で生成してから呼ぶ。
   */
  app.post(
    `${prefix}/sessions/:sessionId/runs/:runId/retry`,
    deps.mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const runtime = runtimeFor(req, res);
      if (!runtime) return;
      const sessionId = sessionIdParam(req, res);
      if (!sessionId) return;
      const orchestrator = orchestratorFor(runtime);
      try {
        const run = await orchestrator.retry(
          sessionId,
          req.params['runId'] ?? '',
        );
        res.status(202).json(run);
      } catch (error) {
        fail(res, error);
      }
    },
  );

  // 【補足】セッション内の全 run を停止し、停止した runId の配列を返す（オーケストレーターが無ければ空配列）。
  app.post(
    `${prefix}/sessions/:sessionId/stop`,
    deps.mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const runtime = runtimeFor(req, res);
      if (!runtime) return;
      const sessionId = sessionIdParam(req, res);
      if (!sessionId) return;
      const orchestrator = getSessionAgentOrchestrator(runtime.workspaceCwd);
      try {
        const runIds = orchestrator
          ? await orchestrator.stopAll(sessionId)
          : [];
        res.json({ stopped: runIds });
      } catch (error) {
        fail(res, error);
      }
    },
  );

  // 【補足】エージェントがツール実行の許可を求めたとき（権限リクエスト）に、ユーザーの選択（optionId）を
  // 返すルート。オーケストレーターが該当 run の保留中リクエストを解決し、エージェントの処理が再開する。
  app.post(
    `${prefix}/sessions/:sessionId/runs/:runId/permission/:requestId`,
    deps.mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const runtime = runtimeFor(req, res);
      if (!runtime) return;
      const sessionId = sessionIdParam(req, res);
      if (!sessionId) return;
      const orchestrator = getSessionAgentOrchestrator(runtime.workspaceCwd);
      if (!orchestrator) {
        res.status(404).json({ error: 'run_not_found' });
        return;
      }
      const body = (req.body ?? {}) as { optionId?: unknown };
      try {
        // Only the loopback bit travels: the hidden session validates client
        // ids against its own registry, where this browser is not attached.
        // 伝えるのは「ループバックからの要求か」の情報だけ。隠しセッションはクライアント ID を
        // 自身の登録簿で検証するが、このブラウザはそこに接続していないため、クライアント ID は渡さない。
        orchestrator.resolvePermission(
          sessionId,
          req.params['runId'] ?? '',
          req.params['requestId'] ?? '',
          body.optionId,
          { fromLoopback: detectFromLoopback(req) },
        );
        res.json({});
      } catch (error) {
        fail(res, error);
      }
    },
  );
}

// 【補足】session_send ルート用の依存。mutate は含まない（デーモンのベアラー認証の外側で動くため、
// 独自のトークンゲートで認証する）。rateLimiter はレート制限（任意）。
export interface RegisterSessionAgentSendRouteDeps {
  workspaceRegistry: WorkspaceRegistry;
  isAgentCollaborationEnabledFor: (workspaceCwd: string) => boolean;
  rateLimiter?: Pick<RateLimiterInstance, 'checkRate'>;
}

// 【補足】session_send トークンの形式: `Bearer ` + 64 桁の 16 進数（オーケストレーターが
// randomBytes(32) で発行し、timingSafeEqual で照合する）。
// キャプチャグループ 1 がトークン本体。
const SESSION_SEND_AUTH = /^Bearer ([0-9a-f]{64})$/;

/**
 * `POST /workspaces/:workspace/agent/sessions/:sessionId/agents/:agentId/send`
 * `{ text }` — a session agent's `session_send` tool call, made by the
 * `qwen agents session-send-mcp` child of a local run (the hidden qwen
 * session's MCP server, or a Claude / Codex process's).
 *
 * Authenticated by the (chat session, agent) binding's bearer token (minted
 * by the orchestrator when it creates the native session or process),
 * NOT by the daemon bearer, which that child does not hold; the post goes
 * to the agent's current executing run in that session. So this must be
 * mounted BEFORE `app.use(authenticate)` in server.ts, next to
 * `registerAgentHostTransportRoutes`, and only when agent collaboration is
 * enabled anywhere. It never creates an orchestrator.
 *
 * 200 `{sent: true}`; 401 `invalid_session_send_token`; 403
 * `loopback_only`; 400 `invalid_text`; 409 `run_not_running`; 429.
 *
 * 日本語
 * `POST .../sessions/:sessionId/agents/:agentId/send` `{ text }` — セッションエージェントの
 * `session_send` ツール呼び出し。ローカル run の `qwen agents session-send-mcp` 子プロセス
 * （隠し qwen セッションの MCP サーバー、または Claude / Codex プロセスのもの）が送ってくる。
 *
 * 認証は（チャットセッション, エージェント）紐付けのベアラートークン（オーケストレーターが
 * ネイティブセッションやプロセスを作るときに発行）で行い、その子プロセスが持たないデーモンの
 * ベアラーは使わない。投稿はそのセッションでエージェントが現在実行中の run に届く。
 * そのため server.ts の `app.use(authenticate)` より「前」に、`registerAgentHostTransportRoutes` と
 * 並べて、かつエージェント協調がどこかで有効なときだけマウントしなければならない。
 * このルートがオーケストレーターを生成することはない。
 *
 * 200 `{sent: true}`、401 `invalid_session_send_token`、403 `loopback_only`、
 * 400 `invalid_text`、409 `run_not_running`、429。
 *
 * 【補足】ミドルウェアの順序: tokenGate（レート制限 → ループバック確認 → トークン形式確認）→
 * express.json（ボディ解析、上限 512kb）→ ハンドラ。トークン値そのものの照合は
 * orchestrator.postFromAgent() 内で行われる。オーケストレーターが無い場合は、トークンを
 * 発行した主体が存在しないので 401 として扱う。
 */
export function registerSessionAgentSendRoute(
  app: Application,
  deps: RegisterSessionAgentSendRouteDeps,
): void {
  const json = express.json({ limit: '512kb' });
  // Token shape first, so a request without one is never parsed.
  // まずトークンの形式を確認し、トークンの無いリクエストのボディは決して解析しない。
  // 【補足】未認証の大きなボディで JSON 解析のコストを払わされる（DoS）のを防ぐ。
  const tokenGate: RequestHandler = (req, res, next) => {
    const source = req.ip || req.socket.remoteAddress || 'unknown';
    if (
      deps.rateLimiter &&
      !deps.rateLimiter.checkRate(`session-send:${source}`, 'mutation')
    ) {
      res.status(429).json({
        error: 'Rate limit exceeded',
        code: 'rate_limit_exceeded',
        tier: 'mutation',
      });
      return;
    }
    // The MCP child runs on this machine (same rule as the Host relay).
    // MCP 子プロセスはこのマシン上で動く（Host リレーと同じ規則）。
    // 【補足】IPv4 射影 IPv6 アドレス（`::ffff:127.0.0.1`）の接頭辞を外してからループバック判定する。
    // 【推測】req.ip ではなくソケットの実アドレスを使うのは、X-Forwarded-For 等のヘッダーによる偽装を避けるため。
    const peer = (req.socket.remoteAddress ?? '').replace(/^::ffff:/i, '');
    if (!isLoopbackAddress(peer)) {
      res.status(403).json({ error: 'loopback_only' });
      return;
    }
    const match = SESSION_SEND_AUTH.exec(req.get('authorization') ?? '');
    if (!match) {
      res.status(401).json({ error: 'invalid_session_send_token' });
      return;
    }
    // 【補足】res.locals はリクエスト単位の受け渡し領域。後段のハンドラでトークンを取り出す。
    res.locals['sessionSendToken'] = match[1];
    next();
  };
  app.post(
    '/workspaces/:workspace/agent/sessions/:sessionId/agents/:agentId/send',
    tokenGate,
    json,
    async (req: Request, res: Response) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime) return;
      if (!requireTrustedWorkspaceRuntime(runtime, res)) return;
      if (!deps.isAgentCollaborationEnabledFor(runtime.workspaceCwd)) {
        res.status(404).json({ error: 'agent_collaboration_disabled' });
        return;
      }
      const sessionId = req.params['sessionId'];
      if (!isValidSessionAgentsSessionId(sessionId)) {
        res.status(400).json({ error: 'invalid_session_id' });
        return;
      }
      const orchestrator = getSessionAgentOrchestrator(runtime.workspaceCwd);
      if (!orchestrator) {
        res.status(401).json({ error: 'invalid_session_send_token' });
        return;
      }
      const body = (
        typeof req.body === 'object' && req.body !== null ? req.body : {}
      ) as { text?: unknown };
      try {
        await orchestrator.postFromAgent(
          sessionId,
          req.params['agentId'] ?? '',
          String(res.locals['sessionSendToken']),
          body.text,
        );
        res.json({ sent: true });
      } catch (error) {
        if (error instanceof SessionAgentError) {
          res.status(error.status).json({
            error: error.code,
            message: error.message,
            ...(error.details ?? {}),
          });
          return;
        }
        res.status(500).json({
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  );
}
