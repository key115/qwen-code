/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Workspace-wide `/goal` listing — the daemon-side surface behind the Web Shell
 * "Goals" page.
 *
 * The canonical Goal runtime is session scoped and owned by each `qwen --acp`
 * child. The serve process holds no mutable copy, so this route fans out one
 * `sessionGoalGet` ext-method call per live session and collects the answers.
 *
 * A session whose child is wedged or dying rejects; those are dropped (and
 * logged) rather than failing the whole list, so one bad session can't hide the
 * others. The per-call timeout is the bridge's, and the calls run concurrently
 * (up to `PROBE_CONCURRENCY`), so a wedged child costs one timeout rather than
 * one per session.
 *
 * Controls use the canonical `POST /session/:id/goal` route. This listing stays
 * read-only and only projects each live runtime's current snapshot.
 *
 * Two surfaces share the listing: the primary `GET /goals` (bound to the
 * primary workspace, with its trust gate) and the workspace-qualified
 * `GET /workspaces/:workspace/goals`, which resolves any registered runtime
 * and requires trust — the same split the scheduled-tasks routes use, so a
 * multi-workspace Web Shell can aggregate every project's goals.
 *
 * 日本語
 * ワークスペース全体の `/goal` 一覧。Web Shell の「Goals」ページを支えるデーモン側の窓口。
 *
 * 正規の Goal ランタイムはセッション単位で、各 `qwen --acp` 子プロセスが所有する。
 * serve プロセスは変更可能なコピーを持たないので、このルートは生きているセッションごとに
 * `sessionGoalGet` 拡張メソッド（ext-method）呼び出しを 1 回ずつ発行（ファンアウト）し、回答を集める。
 *
 * 子プロセスが固まっている、あるいは終了しかけているセッションは reject する。それらは一覧全体を
 * 失敗させずに除外（してログ出力）するので、1 つの不調なセッションが他を隠すことはない。
 * 呼び出しごとのタイムアウトはブリッジのものを使い、呼び出しは並行に（最大 `PROBE_CONCURRENCY` 件まで）
 * 実行されるので、固まった子プロセスがあってもコストはセッション数分ではなくタイムアウト 1 回分で済む。
 *
 * 操作（設定・解除など）は正規の `POST /session/:id/goal` ルートを使う。この一覧は読み取り専用で、
 * 各ライブランタイムの現在のスナップショットを射影（projection）するだけである。
 *
 * 一覧は 2 つの窓口で共有される: プライマリの `GET /goals`（プライマリワークスペースに紐づき、
 * その信頼ゲートを持つ）と、ワークスペース指定の `GET /workspaces/:workspace/goals`
 * （登録済みの任意のランタイムを解決し、信頼を要求する）。これは scheduled-tasks ルートと同じ
 * 分け方で、複数ワークスペース対応の Web Shell が全プロジェクトのゴールを集約できる。
 */

// 【補足】このファイルの役割: 上記 JSDoc のとおり、Goal（セッションに設定した「達成条件まで
// 自律的にループを続ける目標」）の一覧 API を提供する。登録元は packages/cli/src/serve/server.ts
// （registerGoalsRoutes / registerWorkspaceQualifiedGoalsRoutes）。
// 処理の流れ: セッション一覧取得 → 各セッションへ並列数制限付きで Goal を問い合わせ →
// 完了済み・未設定を除外 → 新しい順に並べて { v: 1, goals, droppedCount } を返す。
import type { Application, Response } from 'express';
import type {
  BridgeSessionGoal,
  BridgeSessionSummary,
} from '@qwen-code/acp-bridge';
import { AGENT_HOST_SESSION_SOURCE_TYPE } from '../../runtime/agent-session-source.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import type { ConversationRuntimeActivityGate } from '../conversations/conversation-runtime-activity.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeWithLiveCompatibilityFromParam,
  sendConversationRuntimeUnavailable,
  sendDaemonDrainingError,
  sendGenerationClosedError,
  sendUntrustedWorkspaceResponse,
} from '../workspace-route-runtime.js';

/**
 * The slice of the session bridge this route needs. Narrowed to a structural
 * type so tests can stub it without the full bridge.
 *
 * 日本語
 * このルートが必要とするセッションブリッジの一部分。構造的型（structural type）に絞っているので、
 * テストではブリッジ全体を用意せずにスタブできる。
 * 【補足】実体は AcpSessionBridge（@qwen-code/acp-bridge の createAcpSessionBridge が生成し、
 * packages/cli/src/serve/acp-session-bridge.ts から再エクスポート）など。
 * TypeScript はメソッドの形が合えば implements 宣言なしで代入できる（Java の公称型との違い）。
 */
export interface GoalsSessionBridge {
  listWorkspaceSessions(workspaceCwd: string): BridgeSessionSummary[];
  getSessionGoal(sessionId: string): Promise<BridgeSessionGoal>;
}

// 【補足】プライマリ用ルートの依存。isWorkspaceTrusted が false を返せば 403。
// captureGenerationAssertion は「リクエスト受付時点の世代（generation）がまだ有効か」を後で
// 確認する関数を返す。ランタイムの再構築（世代交代）中に古い世代のデータを返さないための仕組み。
export interface RegisterGoalsRoutesDeps {
  boundWorkspace: string;
  bridge: GoalsSessionBridge;
  isWorkspaceTrusted?: () => boolean;
  captureGenerationAssertion?: () => (() => void) | undefined;
}

export interface RegisterWorkspaceQualifiedGoalsRoutesDeps {
  workspaceRegistry: WorkspaceRegistry;
  /** Required to list a live-conversation runtime: the listing must run
   * inside the gate so a drain waits for it (and seals it with 503) instead
   * of shutting the bridge down under an in-flight probe fan-out.
   * （live-conversation ランタイムの一覧に必須。一覧処理はこのゲートの内側で実行する必要がある。
   * そうすればドレイン（drain: 停止前の処理待ち）はそれを待ってから 503 で封印する。
   * ゲートが無いと、問い合わせのファンアウト中にブリッジが停止されてしまう。） */
  conversationRuntimeActivity?: ConversationRuntimeActivityGate;
}

/**
 * Ceiling on in-flight `sessionGoalGet` probes. Each is an IPC round-trip to a
 * separate child process, so a workspace with dozens of live sessions would
 * otherwise open dozens at once every poll.
 *
 * 日本語
 * 同時実行中の `sessionGoalGet` 問い合わせ数の上限。各問い合わせは別の子プロセスへの IPC 往復なので、
 * 制限しないと、数十のライブセッションを持つワークスペースではポーリングのたびに数十件を一斉に開いてしまう。
 */
const PROBE_CONCURRENCY = 10;

/**
 * `Promise.allSettled` over `items`, but with at most `limit` calls in flight.
 * Results stay index-aligned with `items` so the caller can still name the
 * session behind a rejection.
 *
 * 日本語
 * `items` に対する `Promise.allSettled` だが、同時に実行中の呼び出しは最大 `limit` 件まで。
 * 結果は `items` とインデックスが揃ったままなので、呼び出し側は reject の原因となったセッションを特定できる。
 * 【補足】仕組み: workers 個の非同期ワーカーを起動し、各ワーカーは共有カウンタ next から次の
 * インデックスを取って処理を繰り返す（簡易ワーカープール）。JS はシングルスレッドで `next++` は
 * await を挟まず実行されるため、ロックなしでも同じインデックスを二重に取ることはない
 * （Java のスレッドプールと違い、競合は await の境界でしか起きない）。
 * ジェネリクス <T, R> は入力要素型と結果型。
 */
async function allSettledWithLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<Array<PromiseSettledResult<R>>> {
  const results = new Array<PromiseSettledResult<R>>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      try {
        results[index] = { status: 'fulfilled', value: await fn(items[index]) };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }
  };
  // `Math.max(1, …)` so a zero limit can never leave the array sparse: the
  // caller reads `outcome.status` off every index.
  // `Math.max(1, …)` により、limit が 0 でも配列に穴（未設定要素）が残らないようにする。
  // 呼び出し側はすべてのインデックスで `outcome.status` を読むため。
  const workers = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: workers }, worker));
  return results;
}

/** One non-terminal Goal shown on the Goals page. （Goals ページに表示する、未完了の Goal 1 件） */
// 【補足】condition = 目標（objective）文、iterations = これまでのターン数、setAt = 設定時刻（ミリ秒）。
// snapshot は子プロセスが返した生のスナップショット（`BridgeSessionGoal['snapshot']` は
// インデックスアクセス型で、BridgeSessionGoal の snapshot プロパティの型を取り出している）。
interface GoalView {
  sessionId: string;
  /** The session's label, when it has one — otherwise the client shows the id. （セッションのラベル。無ければクライアントは id を表示する） */
  displayName: string | null;
  condition: string;
  iterations: number;
  setAt: number;
  lastReason?: string;
  /**
   * The owning session is mid-turn. For a goal session that is almost always
   * the loop working, but a manual prompt in the same session sets it too — so
   * this reports what the daemon actually knows rather than claiming to know
   * that the goal specifically is running.
   *
   * 日本語
   * 所有セッションがターンの途中である。Goal セッションならほぼ常にループが動いているためだが、
   * 同じセッションで手動のプロンプトを送った場合も true になる。そのため「Goal そのものが実行中」と
   * 主張するのではなく、デーモンが実際に知っている事実だけを報告する。
   */
  hasActivePrompt: boolean;
  snapshot: BridgeSessionGoal['snapshot'];
}

/** One resolved listing target: a workspace's live sessions and its bridge. （解決済みの一覧対象 1 件: ワークスペースとそのブリッジ） */
interface GoalsListingTarget {
  workspaceCwd: string;
  bridge: GoalsSessionBridge;
  /** Re-checked before the response so a mid-list generation close 503s. （応答前に再確認し、一覧作成中に世代が閉じられたら 503 にする） */
  assertGenerationOpen?: () => void;
  /** Route name used in diagnostics, so drops are attributed to a surface. （診断ログ用のルート名。除外がどの窓口で起きたかを示す） */
  routeLabel: string;
}

// 【補足】両窓口共通の一覧生成処理。
//   1. 世代が有効か確認し、ワークスペースのセッションを列挙（agent-host セッションは非表示扱いなので除外）
//   2. allSettledWithLimit で各セッションの Goal を並列取得
//   3. 失敗したものは dropped に記録、Goal 無し・complete のものは除外し、残りを GoalView に変換
//   4. 新しい順にソートし、もう一度世代を確認してから 200 で返す
// 世代が閉じていた場合の例外は sendGenerationClosedError が 503 に変換する。それ以外は 500。
async function respondWithGoals(
  res: Response,
  target: GoalsListingTarget,
): Promise<void> {
  const { workspaceCwd, bridge, assertGenerationOpen, routeLabel } = target;
  try {
    assertGenerationOpen?.();
    const sessions = bridge
      .listWorkspaceSessions(workspaceCwd)
      .filter(
        (session) => session.sourceType !== AGENT_HOST_SESSION_SOURCE_TYPE,
      );
    const settled = await allSettledWithLimit(
      sessions,
      PROBE_CONCURRENCY,
      async (session) => ({
        session,
        goal: await bridge.getSessionGoal(session.sessionId),
      }),
    );

    const goals: GoalView[] = [];
    const dropped: string[] = [];
    for (const [index, outcome] of settled.entries()) {
      // A session that died between the list and the probe simply has no
      // goal to report. Dropping it keeps one bad session from hiding the
      // others, but do not drop it silently: an empty page and a page whose
      // probes all failed look identical from the client.
      //
      // 日本語
      // 一覧取得から問い合わせまでの間に終了したセッションは、報告すべき Goal を持たないだけである。
      // 除外することで 1 つの不調なセッションが他を隠すのを防ぐが、黙って捨ててはいけない。
      // クライアントからは「空のページ」と「問い合わせが全部失敗したページ」が同じに見えるからだ。
      if (outcome.status !== 'fulfilled') {
        const sessionId = sessions[index]?.sessionId ?? '(unknown)';
        const reason =
          outcome.reason instanceof Error
            ? outcome.reason.message
            : String(outcome.reason);
        dropped.push(`${sessionId}: ${reason}`);
        continue;
      }
      const { session, goal } = outcome.value;
      const record = goal.snapshot.goal;
      if (!record || record.status === 'complete') continue;
      goals.push({
        sessionId: session.sessionId,
        displayName: session.displayName ?? null,
        condition: record.objective,
        iterations: record.turnCount,
        setAt: record.createdAt,
        ...(record.lastReason !== undefined
          ? { lastReason: record.lastReason }
          : {}),
        hasActivePrompt: session.hasActivePrompt,
        snapshot: goal.snapshot,
      });
    }
    if (dropped.length > 0) {
      writeStderrLine(
        `qwen serve: ${routeLabel} could not probe ${dropped.length} of ${sessions.length} session(s): ${dropped.join('; ')}`,
      );
    }

    // Newest first, matching the scheduled-tasks page.
    // 新しい順。scheduled-tasks ページに合わせている。
    goals.sort((a, b) => b.setAt - a.setAt);

    // `droppedCount` lets the client tell "no goals" apart from "we could not
    // ask". Without it a brownout looks like an empty workspace, and the user
    // re-creates goals that are already running.
    //
    // 日本語
    // `droppedCount` によりクライアントは「Goal が無い」と「問い合わせられなかった」を区別できる。
    // これが無いと部分障害（brownout）が空のワークスペースに見え、ユーザーが既に動いている Goal を
    // 作り直してしまう。
    // 【補足】レスポンスの `v: 1` はペイロード形式のバージョン番号。
    assertGenerationOpen?.();
    res.status(200).json({ v: 1, goals, droppedCount: dropped.length });
  } catch (err) {
    if (sendGenerationClosedError(res, err)) return;
    writeStderrLine(
      `qwen serve: ${routeLabel} failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    res.status(500).json({
      error: 'Failed to list active goals',
      code: 'goals_read_failed',
    });
  }
}

export function registerGoalsRoutes(
  app: Application,
  deps: RegisterGoalsRoutesDeps,
): void {
  const { boundWorkspace, bridge } = deps;

  // 【補足】プライマリワークスペースの一覧。`?.() === false` とすることで、isWorkspaceTrusted が
  // 未提供（undefined）の場合は信頼済みとして扱い、明示的に false のときだけ 403 にする。
  app.get('/goals', async (_req, res) => {
    if (deps.isWorkspaceTrusted?.() === false) {
      sendUntrustedWorkspaceResponse(res);
      return;
    }
    const assertGenerationOpen = deps.captureGenerationAssertion?.();
    await respondWithGoals(res, {
      workspaceCwd: boundWorkspace,
      bridge,
      ...(assertGenerationOpen ? { assertGenerationOpen } : {}),
      routeLabel: 'GET /goals',
    });
  });
}

/**
 * The workspace-qualified `GET /workspaces/:workspace/goals` surface. Each
 * request resolves `:workspace` (a workspace id or absolute path) to a
 * registered runtime and requires trust before listing — the same gate the
 * other qualified routes use. Read-only, like the primary surface; the Web
 * Shell Goals page fans out over these to aggregate every project's goals.
 *
 * 日本語
 * ワークスペース指定の `GET /workspaces/:workspace/goals` 窓口。各リクエストは `:workspace`
 * （ワークスペース id または絶対パス）を登録済みランタイムへ解決し、一覧の前に信頼を要求する
 * （他のワークスペース指定ルートと同じゲート）。プライマリ窓口と同様に読み取り専用で、
 * Web Shell の Goals ページはこれらを横断的に呼び出して全プロジェクトの Goal を集約する。
 */
export function registerWorkspaceQualifiedGoalsRoutes(
  app: Application,
  deps: RegisterWorkspaceQualifiedGoalsRoutesDeps,
): void {
  const { workspaceRegistry } = deps;

  app.get('/workspaces/:workspace/goals', async (req, res) => {
    const runtime = resolveWorkspaceRuntimeWithLiveCompatibilityFromParam(
      workspaceRegistry,
      req,
      res,
    );
    if (!runtime) return;
    if (!requireTrustedWorkspaceRuntime(runtime, res)) return;
    // 【補足】一覧処理をクロージャ（関数）として用意しておき、通常のワークスペースならそのまま、
    // live-conversation ならゲート経由で実行する。
    const listing = () =>
      respondWithGoals(res, {
        workspaceCwd: runtime.workspaceCwd,
        bridge: runtime.bridge,
        ...(runtime.generationGuard
          ? {
              assertGenerationOpen: () => runtime.generationGuard?.assertOpen(),
            }
          : {}),
        routeLabel: `GET /workspaces/${runtime.workspaceId}/goals`,
      });
    if (runtime.provenance !== 'live-conversation') {
      await listing();
      return;
    }
    // Mirror the qualified scheduled-tasks surface: a Conversations listing
    // runs inside the activity gate so sealAndWait() counts it, and a sealed
    // gate answers the declared 503 instead of a partial probe page.
    //
    // 日本語
    // ワークスペース指定の scheduled-tasks 窓口と同じ扱い: Conversations の一覧はアクティビティゲートの
    // 内側で実行し、sealAndWait()（封印して実行中の処理を待つ）がこれを数えるようにする。封印済みの
    // ゲートは、途中までしか問い合わせられていないページではなく、宣言どおりの 503 を返す。
    // 【補足】ゲートが提供されていない構成では一覧を出さず「Conversations ランタイム利用不可」を返す。
    // ドレイン中の例外は sendDaemonDrainingError が 503 に変換し、それ以外は再スローして
    // Express のエラーハンドラへ任せる。
    const gate = deps.conversationRuntimeActivity;
    if (!gate) {
      sendConversationRuntimeUnavailable(res);
      return;
    }
    try {
      await gate.run(listing);
    } catch (err) {
      if (sendDaemonDrainingError(res, err)) return;
      throw err;
    }
  });
}
