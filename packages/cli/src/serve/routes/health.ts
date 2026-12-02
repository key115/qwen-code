/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { gradeActiveWorkCoverage } from '@qwen-code/acp-bridge/bridgeTypes';
import type { Application, Request, Response } from 'express';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import { sseMaxConnections, type SseAdmissionCaps } from '../daemon-status.js';
import { isDeepHealthQuery } from '../health-query.js';
import { listenerIdentityOf } from '../local-control/listener-identity.js';
import { isLoopbackBind } from '../loopback-binds.js';
import type { RateLimiterInstance } from '../rate-limit.js';
import type { StreamOccupancySnapshot } from '../sse-occupancy.js';
import type { ServeOptions } from '../types.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';

// 【補足】このファイルの役割: ヘルスチェック用の `GET /health` ルートを生成する。
// - クエリなし: 実行時状態に触れず常に 200 { status: 'ok' }（高頻度の死活監視向けに軽量）
// - `?deep=1`（'1' / 'true' / 空文字）: 全ワークスペースのブリッジのカウンタを集計して返す
//   （セッション数、承認待ち数、実行中プロンプト数、SSE 接続の占有状況、レート制限ヒット数など）
// 呼び出し元は packages/cli/src/serve/server.ts。exposeHealthPreAuth が true なら認証ミドルウェア
// （bearerAuth）より前に、false なら後に register() される（下の長い英語コメント参照）。

// 【補足】opts は ServeOptions から必要な 4 項目だけを Pick で取り出した型。
interface CreateHealthRoutesDeps {
  opts: Pick<
    ServeOptions,
    'hostname' | 'requireAuth' | 'maxConnections' | 'maxSseConnections'
  >;
  workspaceRegistry: WorkspaceRegistry;
  /**
   * Long-lived stream occupancy (issue #17554). The aggregate total pairs
   * with the daemon-wide cap; the arriving listener's pair counts the
   * population its governing bound caps — the daemon total when the
   * aggregate cap binds, the listener's own count when its clamp binds —
   * against the tighter of the aggregate cap and that clamp, since a
   * lower aggregate binds first (review R1-6).
   *
   * 日本語
   * 長寿命ストリーム（SSE 等）の占有状況（issue #17554）。全体合計はデーモン全体の上限と対にする。
   * 到着したリスナー側の対は、そのリスナーを支配する上限が制限する母集団を数える
   * ── 全体上限が効いているならデーモン合計、リスナー自身の制限（clamp）が効いているならそのリスナーの数 ──
   * そしてそれを「全体上限とその clamp のうち厳しい方」と比較する。全体上限の方が低ければ先に効くためである
   * （レビュー R1-6）。
   */
  getStreamOccupancy: () => StreamOccupancySnapshot;
  sseAdmissionCaps?: SseAdmissionCaps;
  getRateLimiter: () => RateLimiterInstance | undefined;
}

// 【補足】createHealthRoutes の戻り値。exposeHealthPreAuth で登録位置（認証前/後）を呼び出し側に伝え、
// register() で実際にルートを登録してもらう（登録タイミングの決定を server.ts に委ねる設計）。
interface HealthRoutes {
  exposeHealthPreAuth: boolean;
  register(app: Application): void;
}

export function createHealthRoutes(deps: CreateHealthRoutesDeps): HealthRoutes {
  const {
    opts,
    workspaceRegistry,
    getStreamOccupancy,
    sseAdmissionCaps,
    getRateLimiter,
  } = deps;

  // `/health` is exempted from `bearerAuth` ONLY on loopback binds —
  // the canonical liveness-probe case (k8s/Compose probes don't
  // carry the daemon's bearer; round-tripping a 401 just to know
  // the listener is up is waste). On non-loopback binds the
  // exemption becomes a low-severity info leak (attacker can probe
  // arbitrary IP:port to confirm a `qwen serve` is listening), so
  // we register `/health` AFTER `bearerAuth` and let it 401 like
  // every other route. Operators using the loopback default get the
  // probe-friendly behavior; operators exposing the daemon publicly
  // gate `/health` behind their token alongside everything else.
  // CORS deny + Host allowlist still apply to `/health` in both
  // cases.
  // Shared handler so loopback (pre-auth) and non-loopback (post-auth)
  // routes return the same shape. `?deep=1` exposes daemon-wide bridge
  // counters for observability, but the accessors don't ping child
  // processes or channels, so this is not a true liveness probe. An
  // unexpected registry or bridge read failure degrades the whole probe
  // instead of returning partial totals. Default (no query) stays cheap so
  // high-frequency liveness probes don't access runtime state.
  //
  // 日本語
  // `/health` が `bearerAuth` の対象外になるのはループバック（127.0.0.1 等）にバインドした場合だけである。
  // これは典型的な死活監視（liveness probe）のケースで、k8s/Compose のプローブはデーモンの Bearer
  // トークンを持たず、リスナーが起動しているか知るためだけに 401 を往復させるのは無駄だからだ。
  // ループバック以外へのバインドでは、この例外は軽微な情報漏えいになる（攻撃者が任意の IP:port を
  // 探って `qwen serve` が待ち受けていることを確認できる）ので、`/health` を `bearerAuth` の後に登録し、
  // 他のルートと同様に 401 を返させる。ループバックの既定構成を使う運用者はプローブしやすい挙動を得て、
  // デーモンを公開する運用者は他と同じくトークンで `/health` を保護する。
  // CORS 拒否と Host 許可リストはどちらの場合も `/health` に適用される。
  // ループバック（認証前）と非ループバック（認証後）のルートが同じ形を返すよう、ハンドラは共有する。
  // `?deep=1` は観測用にデーモン全体のブリッジのカウンタを公開するが、アクセサは子プロセスや
  // チャネルへ ping しないので、本当の意味での死活監視ではない。レジストリやブリッジの読み取りで
  // 想定外の失敗が起きたら、部分的な合計を返すのではなくプローブ全体を degraded にする。
  // 既定（クエリなし）は軽量なままにして、高頻度の死活監視が実行時状態に触れないようにする。
  const healthHandler = (req: Request, res: Response): void => {
    if (!isDeepHealthQuery(req.query['deep'])) {
      res.status(200).json({ status: 'ok' });
      return;
    }
    // 【補足】failedWorkspaceId は集計ループ中に処理しているワークスペース id を保持し、
    // 例外が起きた際のログにどのワークスペースで失敗したかを含めるために使う。
    // いずれかのワークスペースのランタイムが blocked 状態なら、集計せず 503 degraded を返す。
    let failedWorkspaceId: string | undefined;
    try {
      if (
        workspaceRegistry
          .listAllEntries()
          .some((entry) => entry.state === 'blocked')
      ) {
        res.status(503).json({
          status: 'degraded',
          reason: 'workspace_runtime_blocked',
        });
        return;
      }
      const runtimes = workspaceRegistry.listManaged();
      let sessions = 0;
      let pendingPermissions = 0;
      let activePrompts = 0;
      let activeWork = false;
      let channelAlive = false;
      let lastActivity: number | null = null;
      // Coverage is summed as counts and graded once, at the end. Grading per
      // runtime and combining the grades does not work: a runtime with zero
      // Sessions is vacuously `full`, and treating that as evidence let an
      // empty workspace vouch for another workspace's unreported Sessions.
      //
      // 日本語
      // カバレッジ（活動状況を報告できているセッションの割合）は件数として合算し、最後に一度だけ評価する。
      // ランタイムごとに評価してその結果を組み合わせる方法はうまくいかない。セッション 0 件のランタイムは
      // 自明に `full` となり、それを根拠として扱うと、空のワークスペースが別のワークスペースの
      // 未報告セッションを保証してしまったからだ。
      // 【補足】評価は acp-bridge の gradeActiveWorkCoverage()（full / partial / none）が行う。
      let coveredSessions = 0;
      let sessionsOnNegotiatedChannel = 0;
      let oldestReportAt: number | null = null;

      // 【補足】管理対象の各ランタイム（ワークスペース）のブリッジからカウンタを読み、
      // 件数は合計、activeWork / channelAlive は OR、oldestReportAt は最小、lastActivity は最大を取る。
      // 読み取り中に例外が出た場合は catch で全体を 503 degraded にするため、部分的な合計は返らない。
      // 各ランタイムの値を先にローカル変数へ読み出してから合算しているのは、読み取りと集計を分けて
      // 見通しをよくするためと考えられる【推測】。
      for (const runtime of runtimes) {
        failedWorkspaceId = runtime.workspaceId;
        const bridge = runtime.bridge;
        const runtimeSessions = bridge.sessionCount;
        const runtimePendingPermissions = bridge.pendingPermissionCount;
        const runtimeActivePrompts = bridge.activePromptCount;
        const runtimeActiveWork = bridge.activeWork;
        const runtimeCoverage = bridge.activeWorkCoverage;
        const runtimeOldestReportAt = runtimeCoverage.oldestCoveredReportAt;
        const runtimeChannelAlive = bridge.isChannelLive();
        const runtimeLastActivity = bridge.lastActivityAt;

        sessions += runtimeSessions;
        pendingPermissions += runtimePendingPermissions;
        activePrompts += runtimeActivePrompts;
        activeWork = activeWork || runtimeActiveWork;
        coveredSessions += runtimeCoverage.covered;
        sessionsOnNegotiatedChannel += runtimeCoverage.onNegotiatedChannel;
        if (
          runtimeOldestReportAt !== null &&
          (oldestReportAt === null || runtimeOldestReportAt < oldestReportAt)
        ) {
          oldestReportAt = runtimeOldestReportAt;
        }
        channelAlive = channelAlive || runtimeChannelAlive;
        if (
          runtimeLastActivity !== null &&
          (lastActivity === null || runtimeLastActivity > lastActivity)
        ) {
          lastActivity = runtimeLastActivity;
        }
        failedWorkspaceId = undefined;
      }

      const now = Date.now();
      const rateLimiter = getRateLimiter();
      const occupancy = getStreamOccupancy();
      const aggregateCap = sseMaxConnections(
        opts.maxConnections,
        opts.maxSseConnections,
      );
      const listener = listenerIdentityOf(req).kind;
      // The bound that governs this listener's admissions: the tighter of
      // the aggregate cap and its own clamp. The gate tests the aggregate
      // first, so an aggregate below the pairing clamp binds on every
      // listener and must be the reported max (review R1-6, round 2).
      // null = unlimited on both sides.
      //
      // 日本語
      // このリスナーの受け入れ（admission）を支配する上限: 全体上限とリスナー自身の clamp のうち厳しい方。
      // ゲートは全体上限を先に判定するので、ペアリング用 clamp より低い全体上限はすべてのリスナーで効き、
      // それを報告すべき最大値としなければならない（レビュー R1-6、第 2 ラウンド）。
      // null は両側とも無制限を意味する。
      // 【補足】listener は 'primary'（通常の待ち受け）やペアリング用リスナーなどの種別。
      const listenerClamp = sseAdmissionCaps?.byListener[listener] ?? null;
      const listenerMax =
        aggregateCap === null
          ? listenerClamp
          : listenerClamp === null
            ? aggregateCap
            : Math.min(aggregateCap, listenerClamp);
      // The population that bound governs: when the aggregate cap is the
      // governing bound (always on the primary listener, and on pairing
      // listeners under a low explicit cap) the gate sheds on the daemon
      // total, so the pair must count the total — a listener-local
      // numerator would read as free headroom on a listener that is
      // already refusing (review R1-6, round 3). Only a binding pairing
      // clamp governs a listener-local population.
      //
      // 日本語
      // その上限が支配する母集団: 全体上限が支配的な上限である場合（プライマリリスナーでは常に、
      // ペアリング用リスナーでは明示的に低い上限が設定された場合）、ゲートはデーモン合計で接続を
      // 切り捨てるので、対の分子も合計を数えなければならない。リスナー単位の分子にすると、既に拒否を
      // 始めているリスナーなのに余裕があるように見えてしまう（レビュー R1-6、第 3 ラウンド）。
      // リスナー単位の母集団を支配するのは、ペアリング用 clamp が効いている場合だけである。
      const listenerOccupancy =
        listenerMax === aggregateCap
          ? occupancy.total
          : occupancy.byListener[listener];
      res.status(200).json({
        status: 'ok',
        workspaceCount: runtimes.length,
        sessions,
        pendingPermissions,
        activePrompts,
        activeWork,
        activeWorkReporting: gradeActiveWorkCoverage({
          total: sessions,
          covered: coveredSessions,
          onNegotiatedChannel: sessionsOnNegotiatedChannel,
        }),
        // 0 rather than null when nothing is covered: an idle daemon with no
        // sessions must not read as infinitely stale to a controller applying
        // its own freshness floor. `oldestReportAt` is the oldest *covered*
        // report, so this never disagrees with the grade above.
        // 何もカバーされていないときは null ではなく 0。セッションの無いアイドルなデーモンが、
        // 独自の鮮度しきい値を適用するコントローラーから無限に古いと読まれてはならない。
        // `oldestReportAt` は「カバーされている」報告のうち最も古いものなので、上の評価と矛盾しない。
        activeWorkStaleMs: oldestReportAt === null ? 0 : now - oldestReportAt,
        connectedClients: occupancy.total,
        // Effective SSE admission cap paired with the live occupancy above
        // so a probe can see saturation approaching (null = unlimited).
        // 実効的な SSE 受け入れ上限を上の現在の占有数と対にして返し、プローブが飽和に近づいていることを
        // 把握できるようにする（null は無制限）。
        connectedClientsMax: aggregateCap,
        // The arriving listener's governing pair (review R1-6): the
        // occupancy of the population its bound governs — the daemon
        // total when the aggregate cap binds (primary always; pairing
        // under a low explicit cap), the listener's own count when its
        // 51-stream clamp binds — and that bound (null = unlimited).
        // 到着したリスナーを支配する対（レビュー R1-6）: その上限が支配する母集団の占有数
        // ── 全体上限が効くならデーモン合計（プライマリは常に、ペアリングは明示的に低い上限のとき）、
        // 51 ストリームの clamp が効くならそのリスナー自身の数 ── と、その上限（null は無制限）。
        listenerConnectedClients: listenerOccupancy,
        listenerConnectedClientsMax: listenerMax,
        channelAlive,
        lastActivityAt:
          lastActivity !== null ? new Date(lastActivity).toISOString() : null,
        idleSinceMs: lastActivity !== null ? now - lastActivity : null,
        ...(rateLimiter ? { rateLimitHits: rateLimiter.getHitCounts() } : {}),
      });
    } catch (err) {
      const workspaceContext =
        failedWorkspaceId !== undefined
          ? ` for workspace ${JSON.stringify(failedWorkspaceId)}`
          : '';
      writeStderrLine(
        `qwen serve: /health deep probe failed${workspaceContext}: ${err instanceof Error ? err.message : String(err)}`,
      );
      res
        .status(503)
        .json({ status: 'degraded', reason: 'aggregation_failed' });
    }
  };

  const loopback = isLoopbackBind(opts.hostname);
  // `--require-auth` extends the non-loopback "gate /health behind
  // bearer too" rule to loopback.
  // `--require-auth` を指定すると、非ループバックの「/health も Bearer で保護する」規則をループバックにも適用する。
  const exposeHealthPreAuth = loopback && !opts.requireAuth;

  return {
    exposeHealthPreAuth,
    register(app: Application): void {
      app.get('/health', healthHandler);
    },
  };
}
