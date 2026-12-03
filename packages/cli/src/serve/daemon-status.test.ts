/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { RequestHandler } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  AcpHttpConnectionDiagnostic,
  AcpHttpHandle,
  AcpHttpSnapshot,
} from './acp-http/index.js';
import type {
  AcpSessionBridge,
  BridgeDaemonStatusSnapshot,
} from './acp-session-bridge.js';
import { DeviceFlowRegistry } from './auth/device-flow.js';
import {
  buildDaemonStatusResponse,
  sseMaxConnections,
  type BuildDaemonStatusOptions,
  type DaemonMetricsBucket,
} from './daemon-status.js';
import type { ChannelWorkerSnapshot } from './channel-worker-supervisor.js';
import type { RateLimiterInstance, RateLimitTier } from './rate-limit.js';
import type { DaemonWorkspaceService } from './workspace-service/index.js';
import type { DaemonLogger } from './daemon-logger.js';
import {
  DISABLED_LOAD_ADMISSION_SNAPSHOT,
  type LoadAdmissionSnapshot,
} from './load-admission.js';
import { createChildHeapPolicy } from '@qwen-code/acp-bridge/childHeapPolicy';
import { resolveDaemonMemoryBudget } from '@qwen-code/acp-bridge/daemonMemoryBudget';

// 【補足】このファイルの役割: daemon-status.ts の buildDaemonStatusResponse（`GET /daemon/status`
// のレスポンスを組み立てる関数）と、SSE 接続数上限の算出 sseMaxConnections の単体テスト。
// 本番では routes/daemon-status.ts のハンドラーが、ブリッジ（acp-session-bridge.ts）・
// ワークスペースサービス・ACP HTTP ハンドル・レート制限・ログ・メモリ予算などから集めた
// スナップショットを渡して呼ぶ。ここではそれらを makeOptions()（ファイル末尾）で
// 最小限のスタブとして組み立て、入力を少しずつ変えて次の点を検証する:
// - ログの健全性、イベントリング、セッション上限などの limits 項目
// - メモリ予算（memory budget）と子プロセスのヒープ方針（child heap policy）、ACP 子プロセスの
//   メモリ集計（sampled / ageMs / heap の扱い）、メモリ逼迫（pressure）の issue 判定
// - 負荷による受付制御（load admission）、チャネルワーカー、MCP、プロンプトのキュー状況
// - 'summary'（概要）と 'full'（詳細）の 2 つの詳細レベルの違い
// 問題がある項目は issues 配列に warning/error として載り、全体の status に集約（rollup）される。
// 運用者がこのレスポンスを見て判断するため、「測っていない」と「0」を null で区別するなど、
// 数値の意味の正直さ（honesty）を検証するテストが多い。

// 【補足】テスト全体で使う、デーモンが束縛（bound）しているワークスペースのパス。
const BASE_WORKSPACE = '/work/status';

// 【補足】ブリッジ（ACP セッションを管理する層）のステータススナップショットの基本形。
// 各テストは `{ ...BASE_BRIDGE_SNAPSHOT, sessionCount: 3 }` のようにスプレッド構文で
// 必要な項目だけ上書きして使う。channelLive: true は ACP チャネル（エージェント子プロセス）が稼働中の意。
const BASE_BRIDGE_SNAPSHOT: BridgeDaemonStatusSnapshot = {
  limits: {
    maxSessions: 20,
    maxPendingPromptsPerSession: 5,
    eventRingSize: 8_000,
    eventRingMaxBytes: 8 * 1024 * 1024,
    compactedReplayMaxBytes: 4 * 1024 * 1024,
    maxJournalEvents: 10_000,
    maxJournalBytes: 8 * 1024 * 1024,
    journalGrowth: null,
    channelIdleTimeoutMs: 0,
    sessionIdleTimeoutMs: 1_800_000,
    sessionPromptSettledCloseGraceMs: 0,
  },
  sessionCount: 0,
  pendingPermissionCount: 0,
  channelLive: true,
  permissionPolicy: 'first-responder',
  sessions: [],
};

// 【補足】一部のテストは vi.useFakeTimers() で時計を固定するので、毎回本物のタイマーに戻す。
afterEach(() => {
  vi.useRealTimers();
});

describe('buildDaemonStatusResponse', () => {
  // 【補足】デーモンのファイルログ（daemon-logger.ts）の状態取得 getStatus() が 1 回の応答生成につき
  // 1 回だけ呼ばれること（同じスナップショットを使い回し、値の食い違いを防ぐ）と、
  // 'summary' ではログのパスや issue 一覧を出さず、'full' でだけ出すことを検証する。
  it('uses one logger snapshot and exposes summary/full log diagnostics', async () => {
    const getStatus = vi.fn(() => ({
      runId: '0123456789abcdef0123456789abcdef',
      mode: 'stable' as const,
      health: 'ok' as const,
      issues: [] as const,
      droppedRecords: 2,
      droppedBytes: 42,
    }));
    const daemonLog = {
      getStatus,
      getDaemonId: () => 'daemon:123',
      getLogPath: () => '/runtime/debug/daemon/daemon.log',
    } as unknown as DaemonLogger;

    const summary = await buildDaemonStatusResponse(
      'summary',
      makeOptions({ daemonLog }),
    );
    expect(getStatus).toHaveBeenCalledOnce();
    expect(summary.daemon).toMatchObject({
      runId: '0123456789abcdef0123456789abcdef',
      logMode: 'stable',
      logHealth: 'ok',
    });
    expect(summary.daemon).not.toHaveProperty('logPath');
    expect(summary.daemon).not.toHaveProperty('logIssues');

    getStatus.mockClear();
    const full = await buildDaemonStatusResponse(
      'full',
      makeOptions({ daemonLog }),
    );
    expect(getStatus).toHaveBeenCalledOnce();
    expect(full.daemon).toMatchObject({
      logPath: '/runtime/debug/daemon/daemon.log',
      logIssues: [],
      logDroppedRecords: 2,
      logDroppedBytes: 42,
    });
  });

  // 【補足】ログ出力が劣化（degraded: ファイルに書けず stderr のみ等）している場合、全体の status を
  // warning にし、issues に daemon_log_degraded を載せることを検証する。summary の issue には
  // ログファイルのパス（環境情報の漏洩になりうる）を含めないことも確認している。
  it('rolls degraded logger health into a path-free warning', async () => {
    const daemonLog = {
      getStatus: () => ({
        runId: '0123456789abcdef0123456789abcdef',
        mode: 'stderr-only' as const,
        health: 'degraded' as const,
        issues: ['init_failed'] as const,
        droppedRecords: 0,
        droppedBytes: 0,
      }),
      getDaemonId: () => 'daemon:123',
      getLogPath: () => '/secret/path',
    } as unknown as DaemonLogger;
    const response = await buildDaemonStatusResponse(
      'summary',
      makeOptions({ daemonLog }),
    );

    expect(response.status).toBe('warning');
    expect(response.issues).toContainEqual({
      code: 'daemon_log_degraded',
      severity: 'warning',
      message:
        'Daemon file logging is degraded; inspect full status for details.',
    });
    expect(JSON.stringify(response.issues)).not.toContain('/secret/path');
  });

  // 【補足】イベントリング（セッションの再接続時に再送するため直近イベントを貯める循環バッファ）の
  // バイト上限は、CLI オプション（opts.eventRingMaxBytes = 4096）ではなくブリッジが実際に使っている値
  // （2048）を報告することと、セッションごとの保持状況（evicted 数など）は 'full' でだけ出ることを検証する。
  it('exposes the bridge event ring byte cap and retention diagnostics', async () => {
    const session = {
      sessionId: 'retention-session',
      workspaceCwd: BASE_WORKSPACE,
      createdAt: '2026-07-01T00:00:00.000Z',
      clientCount: 1,
      subscriberCount: 0,
      attachCount: 1,
      pendingPromptCount: 0,
      pendingPermissionCount: 0,
      hasActivePrompt: false,
      lastEventId: 10,
      eventRingCount: 2,
      eventRingBytes: 1024,
      eventRingEarliestEventId: 9,
      eventRingEvictedEvents: 8,
      eventRingEvictedBytes: 4096,
      availableCommandsSnapshotBytes: 128,
      maxJournalEvents: 10_000,
      maxJournalBytes: 8 * 1024 * 1024,
    };
    const options = makeOptions({
      bridgeSnapshot: {
        ...BASE_BRIDGE_SNAPSHOT,
        limits: { ...BASE_BRIDGE_SNAPSHOT.limits, eventRingMaxBytes: 2048 },
        sessionCount: 1,
        sessions: [session],
      },
    });
    options.opts.eventRingMaxBytes = 4096;
    const summary = await buildDaemonStatusResponse('summary', options);
    expect(summary.limits.eventRingMaxBytes).toBe(2048);
    expect(summary.full).toBeUndefined();
    const full = await buildDaemonStatusResponse('full', options);
    expect(full.limits.eventRingMaxBytes).toBe(2048);
    expect(full.full?.sessions).toEqual([session]);
  });

  // 【補足】全ワークスペース合計のセッション数上限 maxTotalSessions が limits に載ることを検証する。
  it('includes maxTotalSessions in daemon status limits', async () => {
    const options = makeOptions();
    options.opts.maxTotalSessions = 50;
    const response = await buildDaemonStatusResponse('summary', options);

    expect(response.limits.maxTotalSessions).toBe(50);
  });

  // 【補足】子プロセスのヒープ方針（child heap policy）が 'admit'（起動数を制限）/'enforce'
  // （起動数制限に加えて子ごとのヒープ上限も適用）のとき、limits.memory に方針の内容が載り、
  // enforced が true になるのは 'enforce' かつ受付制御が実際に有効（childAdmissionEnforced）な
  // ときだけであることを検証する。committedAcpChildren（起動を確約済みの子の数）も runtime に出る。
  // 利用可能メモリ 7265MB という値は、子 6 個・子あたり 544MB という分割になるよう選ばれている。
  it.each(['admit', 'enforce'] as const)(
    'managed heap mode %s',
    async (mode) => {
      const options = makeOptions();
      const budget = resolveDaemonMemoryBudget({ availableMemoryMb: 7265 });
      const policy = createChildHeapPolicy({ budget, mode });
      options.opts.daemonMemoryBudget = budget;
      options.getChildHeapPolicySnapshot = () => policy.snapshot();
      options.childAdmissionEnforced = true;
      options.getCommittedAcpChildCount = () => 6;
      const response = await buildDaemonStatusResponse('summary', options);
      expect(response.limits.memory).toMatchObject({
        enforced: mode === 'enforce',
        childHeap: {
          mode,
          admissionEnforced: true,
          maxConcurrentChildren: 6,
          perChildCeilingMb: 544,
        },
      });
      expect(response.runtime.memory).toMatchObject({
        committedAcpChildren: 6,
      });
    },
  );

  // 【補足】方針のスナップショットが 'enforce' でも、受付制御が実際に配線されていない
  // （childAdmissionEnforced 未設定）なら enforced: false と報告することを検証する。
  // 設定だけ見て「強制中」と表示すると、運用者が守られていると誤解するため。
  it('does not claim heap enforcement from an injected policy snapshot alone', async () => {
    const options = makeOptions();
    const budget = resolveDaemonMemoryBudget({ availableMemoryMb: 8192 });
    const policy = createChildHeapPolicy({ budget, mode: 'enforce' });
    options.opts.daemonMemoryBudget = budget;
    options.opts.childHeapMode = 'enforce';
    options.getChildHeapPolicySnapshot = () => policy.snapshot();
    const response = await buildDaemonStatusResponse('summary', options);
    expect(response.limits.memory).toMatchObject({
      enforced: false,
      childHeap: { mode: 'enforce', admissionEnforced: false },
    });
  });

  // 【補足】起動途中（bootstrap）でまだ方針オブジェクトが無い間は、設定が 'enforce' でも
  // enforced: false、childHeap: null と報告することを検証する。
  it('does not claim heap enforcement during bootstrap without a policy', async () => {
    const options = makeOptions();
    options.opts.daemonMemoryBudget = resolveDaemonMemoryBudget({
      availableMemoryMb: 8192,
    });
    options.opts.childHeapMode = 'enforce';
    const response = await buildDaemonStatusResponse('summary', options);
    expect(response.limits.memory).toMatchObject({
      enforced: false,
      childHeap: null,
    });
  });

  // 【補足】'observe'（観測のみ）モードでは、モデル上の分割（子の最大数・子あたり上限）と
  // 「拒否していたはずの回数」refusals を報告するが、enforced は false であることを検証する。
  it('reports the modeled partition without claiming it is applied', async () => {
    const budget = resolveDaemonMemoryBudget({ availableMemoryMb: 8_192 });
    const options = makeOptions();
    options.opts.daemonMemoryBudget = budget;
    const policy = createChildHeapPolicy({ budget, mode: 'observe' });
    policy.decide(10_000); // one would-be refusal, so the counter is not trivially 0 （拒否相当を 1 回起こし、カウンタが自明な 0 にならないようにする）
    options.getChildHeapPolicySnapshot = () => policy.snapshot();

    const response = await buildDaemonStatusResponse('summary', options);

    // The figures an operator needs to judge the partition for themselves —
    // publishing them is the substitute for a refusal count that cannot say
    // whether the ceiling would fit their workload.
    // 運用者が分割の妥当性を自分で判断するのに必要な数値。拒否回数だけでは、その上限が
    // 自分のワークロードに合うかどうかは分からないので、代わりにこれらの数値を公開している。
    expect(response.limits.memory).toMatchObject({
      enforced: false,
      childHeap: {
        mode: 'observe',
        maxConcurrentChildren: 7,
        perChildCeilingMb: 526,
        refusals: 1,
      },
    });
  });

  // 【補足】方針が存在しない場合は childHeap: null と報告し、「無効化された方針」とは区別することを検証する。
  it('reports no child-heap policy as null rather than as a disabled one', async () => {
    // Direct-embed and the bootstrap window build no policy. `null` says
    // "there is no policy", which a client must not read as "mode off".
    // 直接埋め込み（direct-embed）構成や起動途中の期間には方針は作られない。`null` は
    // 「方針が存在しない」という意味で、クライアントはこれを「モード off」と読んではならない。
    const options = makeOptions();
    options.opts.daemonMemoryBudget = resolveDaemonMemoryBudget({
      availableMemoryMb: 8_192,
    });
    const response = await buildDaemonStatusResponse('summary', options);

    expect(response.limits.memory).toMatchObject({
      enforced: false,
      childHeap: null,
    });
  });

  // 【補足】ジャーナル（セッションのイベント記録）の適応的な拡張（journal growth）設定が
  // limits.memory.journalGrowth に、プールサイズ・ハード上限・拡張前の基準値付きで載ることを検証する。
  it('reports adaptive journal growth as the budget runtime effect', async () => {
    // Growth is the one figure under limits.memory with runtime effect;
    // the daemon status must expose it — pool ownership/size, hard cap,
    // and the baselines sessions grow from — alongside the modeled
    // partition that stays unapplied.
    //
    // 日本語
    // limits.memory の中で実行時に実際の効果を持つ数値はジャーナルの拡張だけである。
    // デーモンのステータスはこれ（プールの所有とサイズ、ハード上限、セッションが拡張を始める基準値）を、
    // 適用されないままのモデル上の分割と並べて公開しなければならない。
    const poolBytes = 204 * 1024 * 1024;
    const options = makeOptions({
      bridgeSnapshot: {
        ...BASE_BRIDGE_SNAPSHOT,
        limits: {
          ...BASE_BRIDGE_SNAPSHOT.limits,
          journalGrowth: {
            poolBytes,
            hardCapBytes: 256 * 1024 * 1024,
          },
        },
      },
    });
    options.opts.daemonMemoryBudget = resolveDaemonMemoryBudget({
      availableMemoryMb: 8_192,
    });

    const response = await buildDaemonStatusResponse('summary', options);

    expect(response.limits.memory).toMatchObject({
      enforced: false,
      journalGrowth: {
        poolBytes,
        hardCapBytes: 256 * 1024 * 1024,
        baselineMaxEvents: 10_000,
        baselineMaxBytes: 8 * 1024 * 1024,
      },
    });
  });

  // 【補足】ジャーナル拡張が無効なら、フィールドを省略せず null と明示することを検証する
  // （省略だと「古いデーモンで未対応」と区別できないため）。
  it('reports disabled journal growth as null rather than omitting it', async () => {
    const options = makeOptions();
    options.opts.daemonMemoryBudget = resolveDaemonMemoryBudget({
      availableMemoryMb: 8_192,
    });

    const response = await buildDaemonStatusResponse('summary', options);

    expect(response.limits.memory).toMatchObject({
      journalGrowth: null,
    });
  });

  // 【補足】'off' モードの方針は「存在するが何もモデル化しない」状態として、mode は見せつつ
  // 分割の数値を null にすることを検証する。
  it('reports an off policy as present but modeling nothing', async () => {
    // The third state, and the reason the two above are not enough: a policy
    // exists and its mode is visible, but it published no partition. On this
    // same budget `observe` reports 7 children at 526 MB, so carrying those
    // figures here would show an operator a partition they turned off.
    //
    // 日本語
    // 第 3 の状態であり、上の 2 つ（方針なし / observe）だけでは不十分な理由。方針は存在して
    // モードも見えるが、分割は公開していない。同じ予算で `observe` なら子 7 個・526MB と報告するので、
    // ここでその数値を載せると、運用者が自分で無効にした分割を見せてしまうことになる。
    const options = makeOptions();
    const budget = resolveDaemonMemoryBudget({ availableMemoryMb: 8_192 });
    options.opts.daemonMemoryBudget = budget;
    const policy = createChildHeapPolicy({ budget, mode: 'off' });
    options.getChildHeapPolicySnapshot = () => policy.snapshot();

    const response = await buildDaemonStatusResponse('summary', options);

    expect(response.limits.memory).toMatchObject({
      enforced: false,
      childHeap: {
        mode: 'off',
        maxConcurrentChildren: null,
        perChildCeilingMb: null,
        refusals: 0,
      },
    });
  });

  // 【補足】解決済みのメモリ予算（daemonMemoryBudget）が limits.memory に載ることを検証する。
  // 利用可能メモリ 32GB から、既定でその半分の 16GB を予算とし（budgetSource: 'derived' = 自動導出）、
  // そこからデーモン本体用の予約（rootReserveMb）を引いた残りを子プロセス用プール（childPoolMb）とする。
  it('reports the resolved memory budget in daemon status limits', () => {
    const options = makeOptions();
    options.opts.daemonMemoryBudget = resolveDaemonMemoryBudget({
      availableMemoryMb: 32_768,
    });
    return buildDaemonStatusResponse('summary', options).then((response) => {
      expect(response.limits.memory).toMatchObject({
        enforced: false,
        configuredBudgetMb: 16_384,
        effectiveBudgetMb: 16_384,
        budgetSource: 'derived',
        availableMemoryMb: 32_768,
        insufficientMemory: false,
        modeled: {
          rootReserveMb: 1_024,
          childPoolMb: 15_360,
          legacyChildCeilingMb: 16_384,
        },
      });
    });
  });

  // 【補足】設定された予算（configured: フラグで 64GB）と実効予算（effective: 実メモリ 32GB に制限）を
  // 区別して報告することを検証する。
  it('distinguishes the configured budget from the effective one', async () => {
    // Every other case injects a budget equal to half of available memory, so
    // configured === effective and transposing the two mapping lines would go
    // unnoticed. This one forces them apart.
    // 他のケースはどれも利用可能メモリの半分を予算として注入するので configured === effective となり、
    // 2 つの対応付けの行を取り違えても気付けない。このケースでは両者を意図的に異なる値にしている。
    const options = makeOptions();
    options.opts.daemonMemoryBudget = resolveDaemonMemoryBudget({
      budgetMb: 65_536,
      availableMemoryMb: 32_768,
    });
    const response = await buildDaemonStatusResponse('summary', options);

    expect(response.limits.memory).toMatchObject({
      configuredBudgetMb: 65_536,
      effectiveBudgetMb: 32_768,
      budgetSource: 'flag',
    });
  });

  // 【補足】runtime.memory に、登録済みワークスペース数・稼働中の ACP 子プロセス数・
  // 子の RSS 集計・「子 1 個あたりの推奨メモリ配分（advisory share）」・メモリ逼迫度が載ることを検証する。
  // toEqual は余分なキーがあっても失敗するので、フィールド構成そのものを固定する役割もある。
  it('reports live child counts and advisory shares under runtime', async () => {
    const options = makeOptions();
    options.opts.daemonMemoryBudget = resolveDaemonMemoryBudget({
      availableMemoryMb: 32_768,
    });
    const response = await buildDaemonStatusResponse('summary', options);

    // The single bound workspace has a live channel in BASE_BRIDGE_SNAPSHOT.
    // BASE_BRIDGE_SNAPSHOT では、唯一の束縛ワークスペースのチャネルが稼働中（channelLive: true）。
    expect(response.runtime.memory).toEqual({
      committedAcpChildren: null,
      registeredWorkspaces: 1,
      activeAcpChildren: 1,
      childRssCoverage: 'active_children',
      // No registry in this case, so there are no bridges to enumerate — the
      // honest reading is "nothing measured", not "no children".
      // このケースではレジストリが無いので列挙するブリッジも無い — 正直な読み方は
      // 「子がいない」ではなく「何も測っていない」（sampled: 0、heap: null）。
      children: {
        rssBytes: 0,
        sampled: 0,
        oldestReadingAgeMs: null,
        heap: null,
      },
      modeled: {
        recommendedShareAtRegisteredMb: 15_360,
        recommendedShareAtActiveMb: 15_360,
      },
      // Real process figures; asserted for shape here and for arithmetic in
      // the dedicated pressure tests. `toEqual` still fails on an extra key.
      // 実プロセスの数値なので、ここでは形だけを確認し、計算の正しさは専用の pressure テストで確認する。
      // それでも `toEqual` は余分なキーがあれば失敗する。
      pressure: expect.objectContaining({ mode: 'observe' }),
    });
  });

  // 【補足】稼働中の子が 0 なら、稼働中の子あたり配分は計算できない（0 除算）ので null にすることを検証する。
  it('models no per-child share when no ACP child is active', async () => {
    const options = makeOptions({
      bridgeSnapshot: { ...BASE_BRIDGE_SNAPSHOT, channelLive: false },
    });
    options.opts.daemonMemoryBudget = resolveDaemonMemoryBudget({
      availableMemoryMb: 32_768,
    });
    const response = await buildDaemonStatusResponse('summary', options);

    expect(response.runtime.memory).toMatchObject({
      activeAcpChildren: 0,
      modeled: { recommendedShareAtActiveMb: null },
    });
  });

  // 【補足】登録済みワークスペースが 0 件のときも、登録数あたりの配分を null にすることを検証する。
  it('models no registered share when no workspace is registered', async () => {
    // With no registered entries the registered share must be null — the same
    // guard the active share already has — not the undivided child pool.
    // 登録エントリが無い場合、登録数あたりの配分は null でなければならない（稼働中の配分に
    // 既にあるのと同じガード）。分割していない子プール全体の値を返してはならない。
    const options = makeOptions();
    options.workspaceRegistry = {
      list: () => [],
      listManaged: () => [],
      listEntries: () => [],
    } as unknown as BuildDaemonStatusOptions['workspaceRegistry'];
    options.opts.daemonMemoryBudget = resolveDaemonMemoryBudget({
      availableMemoryMb: 32_768,
    });
    const response = await buildDaemonStatusResponse('summary', options);

    expect(response.runtime.memory).toEqual({
      committedAcpChildren: null,
      registeredWorkspaces: 0,
      activeAcpChildren: 0,
      childRssCoverage: 'active_children',
      // No registry in this case, so there are no bridges to enumerate — the
      // honest reading is "nothing measured", not "no children".
      // このケースではレジストリが無いので列挙するブリッジも無い — 正直な読み方は
      // 「子がいない」ではなく「何も測っていない」（sampled: 0、heap: null）。
      children: {
        rssBytes: 0,
        sampled: 0,
        oldestReadingAgeMs: null,
        heap: null,
      },
      modeled: {
        recommendedShareAtRegisteredMb: null,
        recommendedShareAtActiveMb: null,
      },
      pressure: expect.objectContaining({ mode: 'observe' }),
    });
  });

  // 【補足】ワークスペースレジストリ（複数ワークスペースを動的に登録する仕組み）がある場合、
  // 登録数（2）と稼働中の子の数（1）を別々に数え、それぞれの配分を計算することを検証する。
  // 32GB 予算の子プール 15,360MB を、登録数 2 で割ると 7,680MB、稼働数 1 で割ると 15,360MB。
  it('counts dynamically registered workspaces and only their live children', async () => {
    // The registered-vs-active gap this section exists to expose: two
    // workspaces registered, one with a live ACP child.
    // このセクションが明らかにするための「登録数と稼働数のずれ」: 2 つのワークスペースが登録され、
    // そのうち 1 つだけが稼働中の ACP 子プロセスを持つ。
    const liveBridge = {
      getDaemonStatusSnapshot: () => BASE_BRIDGE_SNAPSHOT,
      isChannelLive: () => true,
      lastActivityAt: null,
    } as unknown as AcpSessionBridge;
    const dormantBridge = {
      getDaemonStatusSnapshot: () => ({
        ...BASE_BRIDGE_SNAPSHOT,
        channelLive: false,
      }),
      isChannelLive: () => false,
      lastActivityAt: null,
    } as unknown as AcpSessionBridge;
    const options = makeOptions();
    options.bridge = liveBridge;
    const runtimes = [
      {
        workspaceId: 'primary',
        workspaceCwd: BASE_WORKSPACE,
        bridge: liveBridge,
      },
      {
        workspaceId: 'dynamic',
        workspaceCwd: '/work/dynamic',
        bridge: dormantBridge,
      },
    ];
    options.workspaceRegistry = {
      primary: { workspaceCwd: BASE_WORKSPACE, bridge: liveBridge },
      list: () => runtimes,
      listManaged: () => runtimes,
      listEntries: () => [{}, {}],
    } as unknown as BuildDaemonStatusOptions['workspaceRegistry'];
    options.opts.daemonMemoryBudget = resolveDaemonMemoryBudget({
      availableMemoryMb: 32_768,
    });

    const response = await buildDaemonStatusResponse('summary', options);

    expect(response.runtime.memory).toMatchObject({
      registeredWorkspaces: 2,
      activeAcpChildren: 1,
    });
    // The whole point: the two shares differ, and the registered one is the
    // pessimistic figure a count-based policy would have applied.
    // 肝心な点: 2 つの配分は異なり、登録数あたりの方は、数ベースの方針なら適用していたであろう悲観的な値である。
    expect(response.runtime.memory?.modeled).toEqual({
      recommendedShareAtRegisteredMb: 7_680,
      recommendedShareAtActiveMb: 15_360,
    });
  });

  // 【補足】子プロセスのメモリ（RSS）集計 children は、実際に測定値を報告した子だけを合計し、
  // 何個が報告したか（sampled）を併記することを検証する。5 種類のブリッジを用意している:
  // - a, b: 稼働中で測定済み（RSS 100 / 200、測定からの経過 9 秒 / 1 秒）
  // - c: 稼働中だが未測定（getChildResourceSnapshot が undefined を返す）
  // - d: そもそも getChildResourceSnapshot を持たない古いブリッジ
  // - e: 停止中（dormant）なのに値を返す「わざと不誠実な」スタブ
  // 期待値: 稼働中 4、報告 2、RSS 合計 300、最も古い測定の経過時間 9,000ms。
  it('sums only the children that actually reported, and says how many did', async () => {
    // Every state a live child can be in, in one response. `sampled` is what
    // separates "measured and small" from "never measured": without it, the
    // three unreported children below are indistinguishable from children
    // using no memory.
    //
    // 日本語
    // 稼働中の子が取りうるすべての状態を 1 つのレスポンスで扱う。`sampled` が
    // 「測定済みで小さい」と「一度も測定していない」を区別する。これが無いと、下の 3 つの
    // 未報告の子はメモリを使っていない子と見分けがつかない。
    const liveWith = (rssBytes: number, ageMs: number) =>
      ({
        getDaemonStatusSnapshot: () => BASE_BRIDGE_SNAPSHOT,
        isChannelLive: () => true,
        getChildResourceSnapshot: () => ({ rssBytes, cpuPercent: 1, ageMs }),
        lastActivityAt: null,
      }) as unknown as AcpSessionBridge;
    const liveUnpolled = {
      getDaemonStatusSnapshot: () => BASE_BRIDGE_SNAPSHOT,
      isChannelLive: () => true,
      // Live, but stale or never polled — the hook exists and returns nothing.
      // 稼働中だが、測定値が古いか一度もポーリングされていない — フックはあるが何も返さない。
      getChildResourceSnapshot: () => undefined,
      lastActivityAt: null,
    } as unknown as AcpSessionBridge;
    const liveOlderContract = {
      getDaemonStatusSnapshot: () => BASE_BRIDGE_SNAPSHOT,
      isChannelLive: () => true,
      // An injected bridge predating the hook entirely.
      // フック自体が導入される前の（古い契約の）注入ブリッジ。
      lastActivityAt: null,
    } as unknown as AcpSessionBridge;
    const dormant = {
      getDaemonStatusSnapshot: () => ({
        ...BASE_BRIDGE_SNAPSHOT,
        channelLive: false,
      }),
      isChannelLive: () => false,
      // Deliberately unfaithful: the real hook self-gates on a live channel
      // and would return undefined here. This stub does not, so the test
      // fails unless the sum gates on `isChannelLive` itself.
      // わざと本物と違う動きにしている: 本物のフックはチャネル稼働中かどうかを自分で判定し、
      // ここでは undefined を返すはず。このスタブはそうしないので、集計側が自分で
      // `isChannelLive` を確認していなければテストが失敗する。
      getChildResourceSnapshot: () => ({
        rssBytes: 999,
        cpuPercent: 1,
        ageMs: 1,
      }),
      lastActivityAt: null,
    } as unknown as AcpSessionBridge;

    const runtimes = [
      // Descending age on purpose: with the oldest reading enumerated FIRST,
      // a plain-overwrite accumulator yields 1_000 and fails. Ascending order
      // would let "last contributor wins" pass with the same expectation.
      // わざと経過時間の降順に並べている: 最も古い測定値を「最初に」列挙すると、単純に上書きする
      // 集計実装では 1_000 になって失敗する。昇順だと「最後の値が勝つ」実装でも同じ期待値で通ってしまう。
      {
        workspaceId: 'a',
        workspaceCwd: BASE_WORKSPACE,
        bridge: liveWith(100, 9_000),
      },
      {
        workspaceId: 'b',
        workspaceCwd: '/work/b',
        bridge: liveWith(200, 1_000),
      },
      { workspaceId: 'c', workspaceCwd: '/work/c', bridge: liveUnpolled },
      { workspaceId: 'd', workspaceCwd: '/work/d', bridge: liveOlderContract },
      { workspaceId: 'e', workspaceCwd: '/work/e', bridge: dormant },
    ];
    const options = makeOptions();
    options.bridge = runtimes[0].bridge;
    options.workspaceRegistry = {
      primary: { workspaceCwd: BASE_WORKSPACE, bridge: runtimes[0].bridge },
      list: () => runtimes,
      listManaged: () => runtimes,
      listEntries: () => runtimes.map(() => ({})),
    } as unknown as BuildDaemonStatusOptions['workspaceRegistry'];
    options.opts.daemonMemoryBudget = resolveDaemonMemoryBudget({
      availableMemoryMb: 32_768,
    });

    const response = await buildDaemonStatusResponse('summary', options);

    expect(response.runtime.memory?.childRssCoverage).toBe('active_children');
    // Four children are live; only two reported. The dormant one is excluded
    // from both figures even though its stub would have returned a value.
    // 4 つの子が稼働中で、報告したのは 2 つだけ。停止中のものは、スタブが値を返すにもかかわらず
    // 両方の数値から除外される。
    expect(response.runtime.memory?.activeAcpChildren).toBe(4);
    expect(response.runtime.memory?.children).toEqual({
      rssBytes: 300,
      sampled: 2,
      // The oldest contributor, not the newest: the sum spans this much time.
      // 最新ではなく最も古い報告者の値: 合計値はこれだけの時間幅にまたがっている。
      oldestReadingAgeMs: 9_000,
      // Neither reporter carried a heap block, so there is nothing to
      // aggregate — and null rather than zeros, which would claim a
      // measurement.
      // どちらの報告者もヒープ情報（heap ブロック）を持っていないので集計するものが無い。
      // 0 ではなく null にする（0 だと測定したと主張することになる）。
      heap: null,
    });
    // The gap is visible without the client having to know it exists.
    // クライアントが事情を知らなくても、sampled < activeAcpChildren で「測れていない子がいる」と分かる。
    expect(response.runtime.memory!.children.sampled).toBeLessThan(
      response.runtime.memory!.activeAcpChildren,
    );
  });

  // 【補足】1 つのランタイムが複数のエンジン（子プロセス）を持つ「ペア構成」の場合、
  // ランタイム単位ではなくエンジン（子）単位で数えることを検証する。
  // ブリッジごとの liveChannelCount（稼働チャネル数）と、測定値の children（その測定がカバーする子の数）、
  // heapReported（ヒープ情報を報告した子の数）を組み合わせ、
  // 稼働中合計 2+2+1+1=6、sampled は各ブリッジの稼働数で頭打ちにして 2+1+1+1=5 になる。
  it('counts each live engine of a paired runtime as a child', async () => {
    // A paired runtime holds one child per engine. Counting runtimes would
    // under-report children to anything dividing a budget by them, and adding
    // a reading that covers two children as one sample would misstate
    // `sampled` in the other direction.
    //
    // 日本語
    // ペア構成のランタイムはエンジンごとに 1 つの子を持つ。ランタイム数で数えると、予算をその数で
    // 割る処理に対して子の数を過少報告してしまう。また 2 つの子をカバーする測定値を 1 サンプルとして
    // 加えると、逆方向に `sampled` を誤って報告することになる。
    const reading = (children: number, heapReported?: number) => ({
      rssBytes: 100 * children,
      cpuPercent: 1,
      ageMs: 10 * children,
      children,
      ...(heapReported !== undefined
        ? {
            heapReported,
            heap: {
              peakOldGenerationBytes: 900,
              peakLiveSetBytes: 300,
              peakTotalHeapBytes: 1_200,
              majorGcCount: 4,
              majorGcMs: 8,
              unclassifiedSpaceNames: [],
            },
          }
        : {}),
    });
    const bridge = (
      liveChannelCount: number | undefined,
      snapshot: ReturnType<typeof reading>,
    ) =>
      ({
        getDaemonStatusSnapshot: () => BASE_BRIDGE_SNAPSHOT,
        isChannelLive: () => (liveChannelCount ?? 1) > 0,
        ...(liveChannelCount !== undefined ? { liveChannelCount } : {}),
        getChildResourceSnapshot: () => snapshot,
        lastActivityAt: null,
      }) as unknown as AcpSessionBridge;
    const bridges = [
      // Both engines live and measured, both with heap marks.
      // 両エンジンとも稼働・測定済みで、両方ヒープ情報あり。
      bridge(2, reading(2, 2)),
      // Both engines live, one of them not measured yet.
      // 両エンジンとも稼働中だが、片方はまだ測定されていない。
      bridge(2, reading(1)),
      // Deliberately unfaithful: claims more children and heap reporters than
      // are live, which must not push `sampled` past `activeAcpChildren` or
      // `heap.reported` past `sampled`.
      // わざと本物と違う動きにしている: 稼働数より多い子とヒープ報告者を主張する。それでも
      // `sampled` が `activeAcpChildren` を、`heap.reported` が `sampled` を超えてはならない。
      bridge(1, reading(3, 3)),
      // A bridge predating the count covers exactly one child.
      // 稼働数の報告が導入される前のブリッジは、ちょうど 1 つの子をカバーするものとして扱う。
      bridge(undefined, reading(1)),
    ];
    const runtimes = bridges.map((b, i) => ({
      workspaceId: `w${i}`,
      workspaceCwd: i === 0 ? BASE_WORKSPACE : `/work/w${i}`,
      bridge: b,
    }));
    const options = makeOptions();
    options.bridge = bridges[0];
    options.workspaceRegistry = {
      primary: { workspaceCwd: BASE_WORKSPACE, bridge: bridges[0] },
      list: () => runtimes,
      listManaged: () => runtimes,
      listEntries: () => runtimes.map(() => ({})),
    } as unknown as BuildDaemonStatusOptions['workspaceRegistry'];
    options.opts.daemonMemoryBudget = resolveDaemonMemoryBudget({
      availableMemoryMb: 32_768,
    });

    const response = await buildDaemonStatusResponse('summary', options);

    expect(response.runtime.memory?.activeAcpChildren).toBe(6);
    expect(response.runtime.memory?.children).toMatchObject({
      rssBytes: 700,
      sampled: 5,
      oldestReadingAgeMs: 30,
      heap: expect.objectContaining({ reported: 3 }),
    });
  });

  // 【補足】測定からの経過時間 ageMs が 0 のときに null に化けないこと、そして ageMs を持つ子と
  // 持たない（古い契約の）子が混在しても、持つ子の値で経過時間を報告することを検証する。
  // withRegistry() は、渡されたブリッジ群をレジストリに登録したオプションを作るローカルヘルパー。
  it('reports a zero age as zero, and ages a mixed-contract sum by the ones that can', async () => {
    // `ageMs` is exactly 0 when a status read lands in the same millisecond as
    // the sampler's stamp. A truthiness guard, or a trailing `|| null`, turns
    // that measured-fresh reading into `null` — which the field's own docs say
    // never means fresh.
    //
    // 日本語
    // ステータスの読み取りがサンプラーの記録と同じミリ秒に起きると `ageMs` はちょうど 0 になる。
    // 真偽値によるガード（`if (ageMs)`）や末尾の `|| null` を使うと、この「測りたての」値が
    // `null` に変わってしまう。そしてこのフィールドのドキュメントでは null は決して「新しい」を意味しない。
    const freshBridge = {
      getDaemonStatusSnapshot: () => BASE_BRIDGE_SNAPSHOT,
      isChannelLive: () => true,
      getChildResourceSnapshot: () => ({
        rssBytes: 100,
        cpuPercent: 1,
        ageMs: 0,
      }),
      lastActivityAt: null,
    } as unknown as AcpSessionBridge;
    const withRegistry = (bridges: AcpSessionBridge[]) => {
      const runtimes = bridges.map((bridge, i) => ({
        workspaceId: `w${i}`,
        workspaceCwd: i === 0 ? BASE_WORKSPACE : `/work/w${i}`,
        bridge,
      }));
      const options = makeOptions();
      options.bridge = bridges[0];
      options.workspaceRegistry = {
        primary: { workspaceCwd: BASE_WORKSPACE, bridge: bridges[0] },
        list: () => runtimes,
        listManaged: () => runtimes,
        listEntries: () => runtimes.map(() => ({})),
      } as unknown as BuildDaemonStatusOptions['workspaceRegistry'];
      options.opts.daemonMemoryBudget = resolveDaemonMemoryBudget({
        availableMemoryMb: 32_768,
      });
      return options;
    };

    const fresh = await buildDaemonStatusResponse(
      'summary',
      withRegistry([freshBridge]),
    );
    expect(fresh.runtime.memory?.children.oldestReadingAgeMs).toBe(0);

    // Mixing an age-carrying contributor with a pre-`ageMs` one must age the
    // sum by the ones that can report, not reset the whole thing to null.
    // 経過時間を持つ報告者と `ageMs` 導入前の報告者が混在する場合は、報告できる方の値で合計の
    // 経過時間を示すべきで、全体を null にリセットしてはならない。
    const olderContract = {
      getDaemonStatusSnapshot: () => BASE_BRIDGE_SNAPSHOT,
      isChannelLive: () => true,
      getChildResourceSnapshot: () => ({ rssBytes: 50, cpuPercent: 1 }),
      lastActivityAt: null,
    } as unknown as AcpSessionBridge;
    const aged = {
      getDaemonStatusSnapshot: () => BASE_BRIDGE_SNAPSHOT,
      isChannelLive: () => true,
      getChildResourceSnapshot: () => ({
        rssBytes: 70,
        cpuPercent: 1,
        ageMs: 5_000,
      }),
      lastActivityAt: null,
    } as unknown as AcpSessionBridge;
    const mixed = await buildDaemonStatusResponse(
      'summary',
      withRegistry([olderContract, aged]),
    );
    expect(mixed.runtime.memory?.children).toMatchObject({
      rssBytes: 120,
      sampled: 2,
      oldestReadingAgeMs: 5_000,
    });
  });

  // 【補足】ageMs を持たない測定値だけの場合、RSS には加算して sampled: 1 と数えるが、
  // 経過時間は分からないので oldestReadingAgeMs は null になることを検証する。
  it('counts a child whose bridge predates ageMs, but cannot age the sum', async () => {
    // Distinct from a missing hook: the hook is present and returns a reading,
    // it just carries no age. That child must still contribute memory, and
    // `null` must not be mistaken for "sampled nothing".
    // フックが無い場合とは別: フックはあって測定値も返すが、経過時間を持っていないだけ。
    // その子もメモリには加算されなければならず、`null` を「何も測定していない」と取り違えてはならない。
    const preAgeMs = {
      getDaemonStatusSnapshot: () => BASE_BRIDGE_SNAPSHOT,
      isChannelLive: () => true,
      getChildResourceSnapshot: () => ({ rssBytes: 512, cpuPercent: 3 }),
      lastActivityAt: null,
    } as unknown as AcpSessionBridge;
    const runtimes = [
      { workspaceId: 'a', workspaceCwd: BASE_WORKSPACE, bridge: preAgeMs },
    ];
    const options = makeOptions();
    options.bridge = preAgeMs;
    options.workspaceRegistry = {
      primary: { workspaceCwd: BASE_WORKSPACE, bridge: preAgeMs },
      list: () => runtimes,
      listManaged: () => runtimes,
      listEntries: () => [{}],
    } as unknown as BuildDaemonStatusOptions['workspaceRegistry'];
    options.opts.daemonMemoryBudget = resolveDaemonMemoryBudget({
      availableMemoryMb: 32_768,
    });

    const response = await buildDaemonStatusResponse('summary', options);

    expect(response.runtime.memory?.children).toEqual({
      rssBytes: 512,
      sampled: 1,
      oldestReadingAgeMs: null,
      heap: null,
    });
  });

  // 【補足】子のヒープ情報（V8 の old generation のピーク、生存オブジェクト量、GC 回数など）は
  // 合計せず、項目ごとの最大値で集計することを検証する（RSS は合計のまま）。
  it('reports the worst child heap peak, not the sum of them', async () => {
    // A heap ceiling applies per child, and the peaks were reached at
    // different times, so summing them would answer no question anybody has.
    // The maximum names the single worst-off child, which is the figure a
    // per-child ceiling has to be judged against.
    //
    // 日本語
    // ヒープ上限は子ごとに適用され、各ピークは別々の時刻に到達したものなので、合計しても
    // 誰の疑問にも答えない。最大値は最も苦しい単一の子を示し、子ごとの上限と比べるべき数値はそれである。
    const withHeap = (rss: number, peak: number, live: number, gc: number) =>
      ({
        getDaemonStatusSnapshot: () => BASE_BRIDGE_SNAPSHOT,
        isChannelLive: () => true,
        getChildResourceSnapshot: () => ({
          rssBytes: rss,
          cpuPercent: 1,
          ageMs: 10,
          heap: {
            peakOldGenerationBytes: peak,
            peakLiveSetBytes: live,
            peakTotalHeapBytes: peak + 1_000,
            majorGcCount: gc,
            majorGcMs: gc * 2,
            unclassifiedSpaceNames: [],
          },
        }),
        lastActivityAt: null,
      }) as unknown as AcpSessionBridge;

    const bridges = [withHeap(100, 900, 300, 5), withHeap(200, 400, 700, 11)];
    const runtimes = bridges.map((bridge, i) => ({
      workspaceId: `w${i}`,
      workspaceCwd: i === 0 ? BASE_WORKSPACE : `/work/w${i}`,
      bridge,
    }));
    const options = makeOptions();
    options.bridge = bridges[0];
    options.workspaceRegistry = {
      primary: { workspaceCwd: BASE_WORKSPACE, bridge: bridges[0] },
      list: () => runtimes,
      listManaged: () => runtimes,
      listEntries: () => runtimes.map(() => ({})),
    } as unknown as BuildDaemonStatusOptions['workspaceRegistry'];
    options.opts.daemonMemoryBudget = resolveDaemonMemoryBudget({
      availableMemoryMb: 32_768,
    });

    const response = await buildDaemonStatusResponse('summary', options);

    // Each maximum is taken independently, so the reported figures need not
    // come from the same child: 900 and 700 are from different ones.
    // 最大値は項目ごとに独立に取るので、報告値が同じ子から来ているとは限らない: 900 と 700 は別の子の値。
    expect(response.runtime.memory?.children.heap).toEqual({
      peakOldGenerationBytes: 900,
      peakLiveSetBytes: 700,
      peakTotalHeapBytes: 1_900,
      majorGcCount: 11,
      majorGcMs: 22,
      unclassifiedSpaceNames: [],
      reported: 2,
    });
    // RSS stays a sum — the two fields answer different questions.
    // RSS は合計のまま — 2 つのフィールドは別々の問いに答えている。
    expect(response.runtime.memory?.children.rssBytes).toBe(300);
  });

  // 【補足】heap.reported はヒープ情報を実際に送ってきた子だけを数えること、そして未知の V8 ヒープ
  // 空間名（unclassifiedSpaceNames）が 1 つの子からでも報告されれば集計値に引き継ぐことを検証する。
  it('counts only the children that reported a heap block', async () => {
    // A child spawned outside the daemon, or one predating the fields, sends
    // no heap block. It must not be counted as a zero peak: that would drag
    // nothing down (max ignores it) but would inflate `reported` into a
    // dishonest denominator for the maxima beside it.
    //
    // 日本語
    // デーモン外で起動された子や、これらのフィールド導入前の子はヒープ情報を送らない。それを
    // ピーク 0 として数えてはならない。最大値は下がらない（max は無視する）が、`reported` が膨らみ、
    // 隣に並ぶ最大値の分母として不正確な値になってしまう。
    const withHeap = {
      getDaemonStatusSnapshot: () => BASE_BRIDGE_SNAPSHOT,
      isChannelLive: () => true,
      getChildResourceSnapshot: () => ({
        rssBytes: 10,
        cpuPercent: 1,
        ageMs: 1,
        heap: {
          peakOldGenerationBytes: 42,
          peakLiveSetBytes: 7,
          peakTotalHeapBytes: 99,
          majorGcCount: 1,
          majorGcMs: 3,
          unclassifiedSpaceNames: ['some_future_v8_space'],
        },
      }),
      lastActivityAt: null,
    } as unknown as AcpSessionBridge;
    const withoutHeap = {
      getDaemonStatusSnapshot: () => BASE_BRIDGE_SNAPSHOT,
      isChannelLive: () => true,
      getChildResourceSnapshot: () => ({
        rssBytes: 20,
        cpuPercent: 1,
        ageMs: 1,
      }),
      lastActivityAt: null,
    } as unknown as AcpSessionBridge;

    const bridges = [withHeap, withoutHeap];
    const runtimes = bridges.map((bridge, i) => ({
      workspaceId: `w${i}`,
      workspaceCwd: i === 0 ? BASE_WORKSPACE : `/work/w${i}`,
      bridge,
    }));
    const options = makeOptions();
    options.bridge = bridges[0];
    options.workspaceRegistry = {
      primary: { workspaceCwd: BASE_WORKSPACE, bridge: bridges[0] },
      list: () => runtimes,
      listManaged: () => runtimes,
      listEntries: () => runtimes.map(() => ({})),
    } as unknown as BuildDaemonStatusOptions['workspaceRegistry'];
    options.opts.daemonMemoryBudget = resolveDaemonMemoryBudget({
      availableMemoryMb: 32_768,
    });

    const response = await buildDaemonStatusResponse('summary', options);

    expect(response.runtime.memory?.children.sampled).toBe(2);
    expect(response.runtime.memory?.children.heap?.reported).toBe(1);
    // One child seeing an unknown space is enough to make the aggregate
    // incomplete, and naming which space is the point of carrying it up.
    // 1 つの子が未知の空間を見ただけで集計は不完全になる。どの空間かを名指しすることが、
    // これを上位に持ち上げる目的である。
    expect(
      response.runtime.memory?.children.heap?.unclassifiedSpaceNames,
    ).toEqual(['some_future_v8_space']);
  });

  // 【補足】ドレイン中（終了処理中）のワークスペースでも、子プロセスがまだ生きていれば
  // 稼働中の子として数え、RSS も集計することを検証する。レジストリの list() は「アクティブ状態」だけ、
  // listManaged() は「プロセスを保持している」全ワークスペースを返すので、後者を使う必要がある。
  it('counts a draining workspace that still holds a live child', async () => {
    // A workspace mid-drain (or mid-replacement, or blocked) is dropped by
    // list() — active-state only — yet its ACP child is still alive. The live
    // count must reflect the process actually held, not the narrower
    // active-state view, or an admission policy would see free capacity that
    // does not exist.
    //
    // 日本語
    // ドレイン中（あるいは置き換え中、ブロック中）のワークスペースは list()（アクティブ状態のみ）からは
    // 外されるが、その ACP 子プロセスはまだ生きている。稼働数は、狭いアクティブ状態の見え方ではなく、
    // 実際に保持しているプロセスを反映しなければならない。さもないと受付方針が、存在しない空き容量を見てしまう。
    const primaryBridge = {
      getDaemonStatusSnapshot: () => BASE_BRIDGE_SNAPSHOT,
      isChannelLive: () => true,
      lastActivityAt: null,
    } as unknown as AcpSessionBridge;
    const drainingBridge = {
      getDaemonStatusSnapshot: () => BASE_BRIDGE_SNAPSHOT, // channelLive: true （チャネルは稼働中）
      isChannelLive: () => true,
      // Reports RSS too: `list()` is active-state only and would drop this
      // draining-but-process-holding workspace, so summing over it instead of
      // `listManaged()` under-reports child RSS in exactly the drain window
      // while `activeAcpChildren` still counts the child.
      // RSS も報告する: `list()` はアクティブ状態のみで、このドレイン中だがプロセスを保持している
      // ワークスペースを落とす。そのため `listManaged()` の代わりに list() で合計すると、まさにドレイン期間中に
      // 子の RSS を過少報告し、一方で `activeAcpChildren` はその子を数え続けることになる。
      getChildResourceSnapshot: () => ({
        rssBytes: 4_096,
        cpuPercent: 1,
        ageMs: 10,
      }),
      lastActivityAt: null,
    } as unknown as AcpSessionBridge;
    const primaryRuntime = {
      workspaceId: 'primary',
      workspaceCwd: BASE_WORKSPACE,
      bridge: primaryBridge,
    };
    const drainingRuntime = {
      workspaceId: 'draining',
      workspaceCwd: '/work/draining',
      bridge: drainingBridge,
    };
    const options = makeOptions();
    options.bridge = primaryBridge;
    options.workspaceRegistry = {
      primary: primaryRuntime,
      // list() is active-state only: the draining workspace is absent.
      // list() はアクティブ状態のみ: ドレイン中のワークスペースは含まれない。
      list: () => [primaryRuntime],
      // listManaged() is the process-holding set: both children are alive.
      // listManaged() はプロセス保持中の集合: 両方の子が生きている。
      listManaged: () => [primaryRuntime, drainingRuntime],
      listEntries: () => [{}, {}],
    } as unknown as BuildDaemonStatusOptions['workspaceRegistry'];
    options.opts.daemonMemoryBudget = resolveDaemonMemoryBudget({
      availableMemoryMb: 32_768,
    });

    const response = await buildDaemonStatusResponse('summary', options);

    expect(response.runtime.memory).toMatchObject({
      registeredWorkspaces: 2,
      activeAcpChildren: 2,
    });
    // Only the draining bridge reports a reading, so this byte count can come
    // from nowhere else: it pins that the sum enumerates the process-holding
    // set (`listManaged()`), not the active-state set (`list()`), which would
    // drop this child and leave `sampled` at 0 — a silent under-report
    // confined to the drain window, while `activeAcpChildren` still counts it.
    //
    // 日本語
    // 測定値を報告するのはドレイン中のブリッジだけなので、このバイト数は他のどこからも来得ない。
    // これにより、合計がアクティブ状態の集合（`list()`）ではなくプロセス保持中の集合（`listManaged()`）を
    // 列挙していることを確定できる。list() を使うとこの子が落ちて `sampled` が 0 のままになり、
    // ドレイン期間中だけの気付かれない過少報告になる（その間も `activeAcpChildren` は数えている）。
    expect(response.runtime.memory?.children).toMatchObject({
      rssBytes: 4_096,
      sampled: 1,
    });
  });

  // 【補足】レジストリが無い構成（単一ワークスペースのブリッジを直接渡す経路）でも、
  // 登録ワークスペース 1・稼働中の子 1 と報告することを検証する。
  it('counts a single workspace on the external-bridge path', async () => {
    // No registry installed (direct-embed / injected bridge): the fallback
    // must still report exactly one registered workspace.
    // レジストリが組み込まれていない（直接埋め込み / 注入されたブリッジ）場合でも、
    // フォールバックは登録ワークスペースをちょうど 1 つと報告しなければならない。
    const options = makeOptions();
    options.opts.daemonMemoryBudget = resolveDaemonMemoryBudget({
      availableMemoryMb: 32_768,
    });
    const response = await buildDaemonStatusResponse('summary', options);

    expect(response.runtime.memory).toMatchObject({
      registeredWorkspaces: 1,
      activeAcpChildren: 1,
    });
  });

  // 【補足】メモリ逼迫（memory pressure）の判定を検証する。逼迫度は「現在のメモリ使用量 ÷ 予算」の比率から
  // normal / soft / critical などのレベルに分類される（daemon-memory-pressure.ts）。
  // モード 'off' でも数値は報告するが issue は出さず、'observe' のときだけ
  // daemon_memory_pressure の warning を issues に載せ、全体 status にも反映することを確認する。
  it('reports pressure figures in both modes, but only observe raises an issue', async () => {
    // A 1 MiB denominator puts this test process far past `critical`, which is
    // the only way to exercise the gate: at a realistic denominator the level
    // is `normal` and no issue is raised in either mode, so the assertion
    // below would hold even with the gate deleted.
    //
    // 日本語
    // 分母を 1MiB にすると、このテストプロセスは `critical` をはるかに超える。判定ゲートを動かす方法は
    // これしかない: 現実的な分母ではレベルは `normal` になり、どちらのモードでも issue が出ないので、
    // ゲートを削除しても下のアサーションが通ってしまう。
    const responses = await Promise.all(
      (['off', 'observe'] as const).map((mode) => {
        const options = makeOptions();
        options.opts.daemonMemoryBudget = resolveDaemonMemoryBudget({
          availableMemoryMb: 1,
        });
        options.opts.memoryPressureMode = mode;
        return buildDaemonStatusResponse('summary', options);
      }),
    );
    const [offResponse, observeResponse] = responses;

    // Both report the reading — that is the point of `off` still observing.
    // どちらも測定値は報告する — `off` でも観測は続ける、というのが要点。
    for (const response of responses) {
      expect(response.runtime.memory?.pressure.level).toBe('critical');
      expect(response.runtime.memory?.pressure.availableBytes).toBe(
        1024 * 1024,
      );
    }
    expect(offResponse.runtime.memory?.pressure.mode).toBe('off');
    expect(observeResponse.runtime.memory?.pressure.mode).toBe('observe');

    // Only `observe` turns it into a verdict.
    // それを判定（issue）に変えるのは `observe` だけ。
    const pressureIssues = (r: (typeof responses)[number]) =>
      r.issues.filter((issue) => issue.code === 'daemon_memory_pressure');
    expect(pressureIssues(offResponse)).toHaveLength(0);
    expect(pressureIssues(observeResponse)).toHaveLength(1);
    // Warning, not error, while the thresholds are uncalibrated.
    // 閾値がまだ調整（キャリブレーション）されていない間は、error ではなく warning にする。
    expect(pressureIssues(observeResponse)[0].severity).toBe('warning');
    // Pin the wire strings at runtime. Both the issue-code union member and
    // the `pressure` field declaration are otherwise guarded only by tsc,
    // which vitest does not run — a rename would ship green.
    // 通信路（wire）上の文字列を実行時に固定する。issue コードのユニオン型のメンバーも `pressure`
    // フィールドの宣言も、そうしなければ tsc（型検査）でしか守られず、vitest は tsc を実行しない —
    // 名前を変えてもテストが緑のまま出荷されてしまう。
    expect(pressureIssues(observeResponse)[0].code).toBe(
      'daemon_memory_pressure',
    );
    expect(
      Object.keys(observeResponse.runtime.memory!.pressure).sort(),
    ).toEqual([
      'availableBytes',
      'heapLimitBytes',
      'heapRatio',
      'heapUsedBytes',
      'level',
      'mode',
      'ratio',
      'rssBytes',
      'rssRatio',
      'source',
    ]);
    // The denominator named in the message follows `source`; inverting the
    // ternary is otherwise invisible, and would send an operator hunting RSS
    // growth during a heap-driven incident.
    // メッセージ中で名指しする分母は `source`（RSS 基準かヒープ基準か）に従う。三項演算子を逆にしても
    // 他では気付けず、ヒープが原因の障害中に運用者に RSS の増加を探させてしまうことになる。
    expect(pressureIssues(observeResponse)[0].message).toContain(
      'of available memory',
    );
    // Both halves of the documented contract: the issue reaches the rollup in
    // `observe` (a severity or list that bypassed it would leave this `ok`),
    // and `off` leaves the rollup exactly where it was. Same input, so the
    // only difference between these two is the mode.
    // ドキュメント化された約束の両面: `observe` では issue が全体の集約（rollup）に届く
    // （severity やリストが集約を迂回していたらここは `ok` のままになる）。`off` では集約は元のまま。
    // 入力は同じなので、両者の違いはモードだけである。
    expect(observeResponse.status).not.toBe('ok');
    expect(offResponse.status).toBe('ok');
  });

  // 【補足】健全なデーモン（レベル normal）では issue を出さず、soft 以上になったら warning を 1 つ出すことを
  // 検証する。soft 側は、実際の RSS からレベルが soft に入るよう分母（利用可能メモリ）を逆算している。
  it('raises nothing on a healthy daemon, and a warning once pressure leaves normal', async () => {
    // The `level !== 'normal'` half of the gate. Without this, deleting that
    // clause keeps the whole suite green while every /daemon/status response
    // on a healthy daemon carries a daemon_memory_pressure warning and a
    // top-level `warning` status — the exact false positive `off` exists for.
    //
    // 日本語
    // ゲートのうち `level !== 'normal'` の半分を検証する。これが無いと、その条件を削除しても
    // テストスイートは緑のままなのに、健全なデーモンのすべての /daemon/status 応答に
    // daemon_memory_pressure の warning とトップレベルの `warning` が付いてしまう —
    // まさに `off` モードが存在する理由となっている誤検知である。
    const healthy = makeOptions();
    healthy.opts.daemonMemoryBudget = resolveDaemonMemoryBudget({
      availableMemoryMb: 1_048_576,
    });
    const healthyResponse = await buildDaemonStatusResponse('summary', healthy);
    expect(healthyResponse.runtime.memory?.pressure.level).toBe('normal');
    expect(
      healthyResponse.issues.filter(
        (issue) => issue.code === 'daemon_memory_pressure',
      ),
    ).toHaveLength(0);
    expect(healthyResponse.status).toBe('ok');

    // And the other side of the same clause: a denominator sized so this
    // process lands between the soft and hard thresholds must raise exactly
    // one warning. Tightening the gate to `=== 'critical'` fails here.
    // そして同じ条件の反対側: このプロセスが soft と hard の閾値の間に入るよう分母を設定すると、
    // ちょうど 1 つの warning が出なければならない。ゲートを `=== 'critical'` に狭めるとここで失敗する。
    const rss = process.memoryUsage().rss;
    const softOptions = makeOptions();
    softOptions.opts.daemonMemoryBudget = resolveDaemonMemoryBudget({
      // Target ~57% — comfortably inside [0.5, 0.65) at either rounding edge.
      // 目標は約 57% — 切り上げ・切り捨てのどちらの端でも [0.5, 0.65) に余裕を持って収まる。
      availableMemoryMb: Math.ceil(rss / 0.57 / (1024 * 1024)),
    });
    const softResponse = await buildDaemonStatusResponse(
      'summary',
      softOptions,
    );
    expect(softResponse.runtime.memory?.pressure.level).toBe('soft');
    expect(
      softResponse.issues.filter(
        (issue) => issue.code === 'daemon_memory_pressure',
      ),
    ).toHaveLength(1);
  });

  // 【補足】逼迫モードを設定しなければ既定で 'observe' になることを検証する。
  it('defaults to observe when no mode was configured', async () => {
    const options = makeOptions();
    options.opts.daemonMemoryBudget = resolveDaemonMemoryBudget({
      availableMemoryMb: 32_768,
    });
    const response = await buildDaemonStatusResponse('summary', options);

    expect(response.runtime.memory?.pressure.mode).toBe('observe');
  });

  // 【補足】予算（MB 単位）を逼迫度計算（バイト単位）に渡す際の単位変換を検証する。
  it('converts the budget from megabytes when computing the ratio', async () => {
    // The budget module speaks MB and the pressure module speaks bytes. A
    // missing 1024x here still yields a plausible-looking ratio, so assert the
    // denominator directly rather than trusting the level.
    // 予算モジュールは MB、逼迫モジュールはバイトで扱う。ここで 1024 倍を 1 回忘れても
    // もっともらしい比率が出てしまうので、レベルを信用せず分母そのものを確認する。
    const options = makeOptions();
    options.opts.daemonMemoryBudget = resolveDaemonMemoryBudget({
      availableMemoryMb: 4_096,
    });
    const response = await buildDaemonStatusResponse('summary', options);

    const pressure = response.runtime.memory!.pressure;
    expect(pressure.availableBytes).toBe(4_096 * 1024 * 1024);
    expect(pressure.rssRatio).toBeCloseTo(
      pressure.rssBytes / (4_096 * 1024 * 1024),
      10,
    );
  });

  // 【補足】メモリ予算が解決されていない（未設定）場合は、limits.memory を null、runtime.memory を
  // 省略（undefined）にすることを検証する。
  it('omits memory reporting when no budget was resolved', async () => {
    const response = await buildDaemonStatusResponse('summary', makeOptions());

    expect(response.limits.memory).toBeNull();
    expect(response.runtime.memory).toBeUndefined();
  });

  // 【補足】全体のセッション数が上限に近い（7 + 受付処理中 1 = 8 / 10）とき、
  // total_session_capacity_high の warning を出し、受付処理中の件数 admissionInFlight を報告することを検証する。
  it('warns when total session capacity is high and reports in-flight admission', async () => {
    const options = makeOptions({
      totalAdmissionInFlight: 1,
      bridgeSnapshot: {
        ...BASE_BRIDGE_SNAPSHOT,
        sessionCount: 7,
      },
    });
    options.opts.maxTotalSessions = 10;

    const response = await buildDaemonStatusResponse('summary', options);

    expect(response.runtime.sessions).toMatchObject({
      active: 7,
      admissionInFlight: 1,
    });
    expect(response).toMatchObject({
      status: 'warning',
      issues: expect.arrayContaining([
        expect.objectContaining({ code: 'total_session_capacity_high' }),
      ]),
    });
  });

  // 【補足】負荷による受付制御（load admission: CPU 負荷やイベントループ遅延が高いとき新規受付を断る仕組み）の
  // スナップショットがそのまま runtime.loadAdmission に載り、過負荷中は system_overloaded の warning を出すことを検証する。
  it('reports the load admission snapshot and warns while overloaded', async () => {
    const snapshot: LoadAdmissionSnapshot = {
      enabled: true,
      overloaded: true,
      reason: 'cpu_load',
      loadRatio: 2.5,
      eventLoopLagP99Ms: 120,
      sampledAtMs: 1_000,
    };
    const response = await buildDaemonStatusResponse(
      'summary',
      makeOptions({ loadAdmissionSnapshot: snapshot }),
    );

    expect(response.runtime.loadAdmission).toEqual(snapshot);
    expect(response).toMatchObject({
      status: 'warning',
      issues: expect.arrayContaining([
        expect.objectContaining({
          code: 'system_overloaded',
          severity: 'warning',
        }),
      ]),
    });
  });

  // 【補足】過負荷でなければスナップショットは載せるが issue は出さないことを検証する。
  it('reports a normal load admission snapshot without an issue', async () => {
    const snapshot: LoadAdmissionSnapshot = {
      enabled: true,
      overloaded: false,
      reason: null,
      loadRatio: 0.3,
      eventLoopLagP99Ms: 12,
      sampledAtMs: 1_000,
    };
    const response = await buildDaemonStatusResponse(
      'summary',
      makeOptions({ loadAdmissionSnapshot: snapshot }),
    );

    expect(response.runtime.loadAdmission).toEqual(snapshot);
    expect(
      response.issues.filter((issue) => issue.code === 'system_overloaded'),
    ).toHaveLength(0);
  });

  // 【補足】受付制御が無効化されているときの定型スナップショットでも issue を出さないことを検証する。
  it('reports the disabled snapshot without an issue', async () => {
    const response = await buildDaemonStatusResponse(
      'summary',
      makeOptions({
        loadAdmissionSnapshot: DISABLED_LOAD_ADMISSION_SNAPSHOT,
      }),
    );

    expect(response.runtime.loadAdmission).toEqual(
      DISABLED_LOAD_ADMISSION_SNAPSHOT,
    );
    expect(
      response.issues.filter((issue) => issue.code === 'system_overloaded'),
    ).toHaveLength(0);
  });

  // 【補足】負荷モニターが配線されていなければ loadAdmission セクション自体を省略することを検証する。
  it('omits the load admission section when no monitor is wired', async () => {
    const response = await buildDaemonStatusResponse('summary', makeOptions());

    expect(response.runtime.loadAdmission).toBeUndefined();
  });

  // 【補足】全体容量の警告では、このブリッジのセッション数（1）ではなく、全ワークスペース合計の
  // 受付カウンタの稼働数（8）＋処理中（1）＝ 9/10 を使うことを検証する。
  it('uses total admission live count for total session capacity warnings', async () => {
    const options = makeOptions({
      totalAdmissionLiveCount: 8,
      totalAdmissionInFlight: 1,
      bridgeSnapshot: {
        ...BASE_BRIDGE_SNAPSHOT,
        sessionCount: 1,
      },
    });
    options.opts.maxTotalSessions = 10;

    const response = await buildDaemonStatusResponse('summary', options);

    expect(response.runtime.sessions).toMatchObject({
      active: 1,
      admissionInFlight: 1,
    });
    expect(response).toMatchObject({
      status: 'warning',
      issues: expect.arrayContaining([
        expect.objectContaining({
          code: 'total_session_capacity_high',
          message: 'Total active and in-flight sessions are at 9/10.',
        }),
      ]),
    });
  });

  // 【補足】メモリ予算が設定されていても、各ブリッジの getDaemonStatusSnapshot() は応答 1 回につき
  // 1 回だけ呼ばれる（スナップショットを使い回す）ことを検証する。スナップショット取得は
  // セッション一覧の走査などを伴うので、/daemon/status のたびに二重取得すると無駄なうえ、
  // 2 回の取得の間に値が変わって数字が食い違う恐れもある。
  it('still takes one snapshot per bridge when a memory budget is resolved', async () => {
    // The reuse above is guarded by a test that does not resolve a budget, so a
    // second snapshot pass taken only on the budget path would stay invisible
    // to it — while running on every production /daemon/status call.
    // 使い回しは別のテスト（下の「reuses the primary bridge snapshot ...」）でも守られているが、
    // そちらは予算を解決しない。そのため予算ありの経路でだけ行われる 2 回目のスナップショット取得は
    // そのテストでは見えない — しかも本番のすべての /daemon/status 呼び出しで実行されてしまう。
    const primarySnapshot = vi.fn(() => BASE_BRIDGE_SNAPSHOT);
    const secondarySnapshot = vi.fn(() => BASE_BRIDGE_SNAPSHOT);
    const primaryBridge = {
      getDaemonStatusSnapshot: primarySnapshot,
      isChannelLive: () => true,
      lastActivityAt: null,
    } as unknown as AcpSessionBridge;
    const secondaryBridge = {
      getDaemonStatusSnapshot: secondarySnapshot,
      isChannelLive: () => true,
      lastActivityAt: null,
    } as unknown as AcpSessionBridge;
    const runtimes = [
      {
        workspaceId: 'primary',
        workspaceCwd: BASE_WORKSPACE,
        bridge: primaryBridge,
      },
      {
        workspaceId: 'secondary',
        workspaceCwd: '/work/secondary',
        bridge: secondaryBridge,
      },
    ];
    const options = makeOptions();
    options.bridge = primaryBridge;
    options.opts.daemonMemoryBudget = resolveDaemonMemoryBudget({
      availableMemoryMb: 32_768,
    });
    options.workspaceRegistry = {
      primary: runtimes[0],
      list: () => runtimes,
      listManaged: () => runtimes,
      listEntries: () =>
        runtimes.map((r) => ({ workspaceCwd: r.workspaceCwd })),
    } as unknown as BuildDaemonStatusOptions['workspaceRegistry'];

    await buildDaemonStatusResponse('summary', options);

    expect(primarySnapshot).toHaveBeenCalledTimes(1);
    expect(secondarySnapshot).toHaveBeenCalledTimes(1);
  });

  // 【補足】ワークスペースレジストリがある場合、プライマリのブリッジのスナップショットも 1 回だけ取得し、
  // 全ワークスペースのセッション数を合計（1 + 2 = 3）すること、workspaces 一覧に各ワークスペースの
  // ID・パス・表示名・プライマリか・信頼済みか が載ることを検証する。
  it('reuses the primary bridge snapshot when a workspace registry is installed', async () => {
    const primarySnapshot = vi.fn(() => ({
      ...BASE_BRIDGE_SNAPSHOT,
      sessionCount: 1,
    }));
    const secondarySnapshot = vi.fn(() => ({
      ...BASE_BRIDGE_SNAPSHOT,
      sessionCount: 2,
    }));
    const primaryBridge = {
      getDaemonStatusSnapshot: primarySnapshot,
      lastActivityAt: null,
    } as unknown as AcpSessionBridge;
    const secondaryBridge = {
      getDaemonStatusSnapshot: secondarySnapshot,
      lastActivityAt: null,
    } as unknown as AcpSessionBridge;
    const options = makeOptions();
    options.bridge = primaryBridge;
    options.workspaceRegistry = {
      primary: {
        workspaceId: 'primary',
        workspaceCwd: BASE_WORKSPACE,
        primary: true,
        trusted: true,
        bridge: primaryBridge,
      },
      list: () => [
        {
          workspaceId: 'primary',
          workspaceCwd: BASE_WORKSPACE,
          primary: true,
          trusted: true,
          bridge: primaryBridge,
        },
        {
          workspaceId: 'secondary',
          workspaceCwd: '/work/secondary',
          displayName: 'Secondary workspace',
          primary: false,
          trusted: true,
          bridge: secondaryBridge,
        },
      ],
    } as unknown as BuildDaemonStatusOptions['workspaceRegistry'];

    const response = await buildDaemonStatusResponse('summary', options);

    expect(primarySnapshot).toHaveBeenCalledTimes(1);
    expect(secondarySnapshot).toHaveBeenCalledTimes(1);
    expect(response.runtime.sessions.active).toBe(3);
    expect(response.workspaces).toEqual([
      {
        id: 'primary',
        cwd: BASE_WORKSPACE,
        primary: true,
        trusted: true,
      },
      {
        id: 'secondary',
        cwd: '/work/secondary',
        displayName: 'Secondary workspace',
        primary: false,
        trusted: true,
      },
    ]);
  });

  // 【補足】内部用ランタイム（provenance: 'live-conversation' のように、ユーザーが登録したのではない
  // デーモン内部のワークスペース）について、次の 2 点を検証する:
  // - セッション数・実行中/待機中プロンプト数などの集計には含める。
  // - ただしそのパス（internalCwd）は workspaces 一覧にも issue メッセージにも 'full' のセッション一覧にも
  //   出さず、メッセージでは "internal runtime" と表現する（内部実装の詳細を外部に漏らさないため）。
  // list() には内部ランタイムが含まれず、listAll() にだけ含まれる点がポイント。
  it('aggregates an internal runtime without exposing its workspace path', async () => {
    const internalCwd = '/private/conversations-runtime';
    const primaryBridge = {
      getDaemonStatusSnapshot: () => BASE_BRIDGE_SNAPSHOT,
      lastActivityAt: null,
      pendingPromptTotal: 0,
      activePromptCount: 1,
    } as unknown as AcpSessionBridge;
    const internalBridge = {
      getDaemonStatusSnapshot: () => ({
        ...BASE_BRIDGE_SNAPSHOT,
        limits: { ...BASE_BRIDGE_SNAPSHOT.limits, maxSessions: 10 },
        sessionCount: 8,
        channelLive: false,
        sessions: [
          {
            sessionId: 'internal-session',
            workspaceCwd: internalCwd,
            createdAt: '2026-08-14T00:00:00.000Z',
            clientCount: 1,
            subscriberCount: 0,
            attachCount: 1,
            pendingPromptCount: 0,
            pendingPermissionCount: 0,
            hasActivePrompt: false,
            lastEventId: 0,
            eventRingCount: 0,
            eventRingBytes: 0,
            eventRingEvictedEvents: 0,
            eventRingEvictedBytes: 0,
            availableCommandsSnapshotBytes: 0,
            maxJournalEvents: 10_000,
            maxJournalBytes: 8 * 1024 * 1024,
          },
        ],
      }),
      lastActivityAt: null,
      pendingPromptTotal: 2,
      activePromptCount: 3,
    } as unknown as AcpSessionBridge;
    const primary = {
      workspaceId: 'primary',
      workspaceCwd: BASE_WORKSPACE,
      primary: true,
      trusted: true,
      bridge: primaryBridge,
    };
    const internal = {
      workspaceId: 'internal',
      workspaceCwd: internalCwd,
      primary: false,
      trusted: true,
      provenance: 'live-conversation' as const,
      bridge: internalBridge,
    };
    const options = makeOptions();
    options.bridge = primaryBridge;
    options.workspaceRegistry = {
      primary,
      list: () => [primary],
      listAll: () => [primary, internal],
    } as unknown as BuildDaemonStatusOptions['workspaceRegistry'];

    const response = await buildDaemonStatusResponse('summary', options);

    expect(response.runtime.sessions.active).toBe(8);
    expect(response.runtime.activity.activePrompts).toBe(4);
    expect(response.runtime.activity.queuedPrompts).toBe(2);
    expect(response.workspaces).toBeUndefined();
    expect(JSON.stringify(response.issues)).not.toContain(internalCwd);
    expect(response.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'session_capacity_high',
          message: expect.stringContaining('internal runtime'),
        }),
        expect.objectContaining({
          code: 'acp_channel_down',
          message: expect.stringContaining('internal runtime'),
        }),
      ]),
    );

    const full = await buildDaemonStatusResponse('full', options);
    expect(JSON.stringify(full.full?.sessions)).not.toContain(internalCwd);
  });

  // 【補足】デーモンの各種カウンタから導かれる issue コードが一通り出ることを検証する:
  // セッション数が上限の 8 割（session_capacity_high）、ACP 接続数が上限近く（connection_capacity_high）、
  // 権限確認待ち（pending_permissions）、ACP チャネル停止（acp_channel_down）、レート制限発動（rate_limit_hits）。
  // チャネル停止は error 扱いなので、全体の status は 'error' になる。
  it('reports every runtime issue code from daemon counters', async () => {
    const response = await buildDaemonStatusResponse(
      'summary',
      makeOptions({
        bridgeSnapshot: {
          ...BASE_BRIDGE_SNAPSHOT,
          limits: { ...BASE_BRIDGE_SNAPSHOT.limits, maxSessions: 10 },
          sessionCount: 8,
          pendingPermissionCount: 2,
          channelLive: false,
        },
        acpSnapshot: {
          connectionCount: 8,
          connectionCap: 10,
          connectionStreams: 1,
          sessionStreams: 1,
          sseStreams: 1,
          wsStreams: 0,
          pendingClientRequests: 0,
          bufferedConnectionFrames: 0,
          bufferedSessionFrames: 0,
          pendingDeliveryFrames: 0,
          preAttachOwnedFrames: 0,
          preAttachOwnedBytes: 0,
          preAttachGuardFailures: 0,
          connections: [],
        },
        rateLimitHits: { prompt: 1, mutation: 2, read: 3 },
        rateLimitEnabled: true,
      }),
    );

    expect(response).toMatchObject({
      status: 'error',
      issues: expect.arrayContaining([
        expect.objectContaining({ code: 'session_capacity_high' }),
        expect.objectContaining({ code: 'connection_capacity_high' }),
        expect.objectContaining({ code: 'pending_permissions' }),
        expect.objectContaining({ code: 'acp_channel_down' }),
        expect.objectContaining({ code: 'rate_limit_hits' }),
      ]),
    });
  });

  // 【補足】ACP HTTP 接続の診断情報について、プライマリのレジストリ単体（acpSnapshot: 接続 1）ではなく
  // 全ワークスペースの集計（acpAggregate: 接続 2）を報告することを検証する。
  // pre-attach（クライアントがセッションにアタッチする前に一時バッファしたフレーム）の使用量・最大到達値・
  // ガード失敗回数と、その上限値（limits.acpPreAttach*）、'full' での接続ごと・マウント（ワークスペース）ごとの
  // 内訳も確認している。
  it('reports aggregate workspace-attributed ACP diagnostics in full status', async () => {
    const primaryDiagnostic = makeAcpDiagnostic(null, BASE_WORKSPACE, true);
    const secondaryDiagnostic = makeAcpDiagnostic(
      'secondary-id',
      '/work/secondary',
      false,
    );
    const primaryRegistrySnapshot = {
      connectionCount: 1,
      connectionCap: 10,
      connectionStreams: 1,
      sessionStreams: 0,
      sseStreams: 0,
      wsStreams: 1,
      pendingClientRequests: 0,
      bufferedConnectionFrames: 0,
      bufferedSessionFrames: 0,
      pendingDeliveryFrames: 0,
      preAttachOwnedFrames: 0,
      preAttachOwnedBytes: 0,
      preAttachGuardFailures: 0,
      connections: [primaryDiagnostic],
    };

    const response = await buildDaemonStatusResponse(
      'full',
      makeOptions({
        acpSnapshot: primaryRegistrySnapshot,
        acpAggregate: {
          connectionCount: 2,
          connectionStreams: 2,
          sessionStreams: 0,
          sseStreams: 0,
          wsStreams: 2,
          pendingClientRequests: 0,
          bufferedConnectionFrames: 0,
          bufferedSessionFrames: 0,
          pendingDeliveryFrames: 1,
          preAttach: {
            usedFrames: 3,
            usedBytes: 4096,
            pendingDeliveryFrames: 1,
            highWaterFrames: 7,
            highWaterBytes: 8192,
            guardFailures: 4,
          },
          mounts: [
            {
              workspaceId: null,
              primary: true,
              connectionCount: 1,
              wsStreams: 1,
              preAttachGuardFailures: 1,
            },
            {
              workspaceId: 'secondary-id',
              primary: false,
              connectionCount: 1,
              wsStreams: 1,
              preAttachGuardFailures: 3,
            },
          ],
          connections: [primaryDiagnostic, secondaryDiagnostic],
        },
      }),
    );

    expect(response.runtime.transport.acp.connections).toBe(2);
    expect(response.runtime.transport.acp.preAttach).toEqual({
      bufferedConnectionFrames: 0,
      bufferedSessionFrames: 0,
      pendingDeliveryFrames: 1,
      usedFrames: 3,
      usedBytes: 4096,
      highWaterFrames: 7,
      highWaterBytes: 8192,
      guardFailures: 4,
    });
    expect(response.limits).toMatchObject({
      acpPreAttachMaxFramesPerStream: 256,
      acpPreAttachMaxFramesPerConnection: 1024,
      acpPreAttachMaxFramesGlobal: 4096,
      acpPreAttachMaxPayloadBytesPerConnection: 64 * 1024 * 1024,
      acpPreAttachMaxPayloadBytesGlobal: 256 * 1024 * 1024,
    });
    expect(response.full?.acpConnections).toEqual([
      primaryDiagnostic,
      secondaryDiagnostic,
    ]);
    expect(response.full?.acpMounts).toEqual([
      {
        workspaceId: null,
        primary: true,
        connectionCount: 1,
        wsStreams: 1,
        preAttachGuardFailures: 1,
      },
      {
        workspaceId: 'secondary-id',
        primary: false,
        connectionCount: 1,
        wsStreams: 1,
        preAttachGuardFailures: 3,
      },
    ]);
  });

  // 【補足】時系列メトリクスの取得関数 getMetricsSeries（daemon-metrics-ring.ts の snapshot()）が
  // 渡されていれば runtime.metrics.series に埋め込み、無ければ metrics キー自体を省略することを検証する。
  it('embeds runtime.metrics.series when getMetricsSeries is provided, and omits it otherwise', async () => {
    const base = makeOptions({});
    const withSeries = await buildDaemonStatusResponse('summary', {
      ...base,
      getMetricsSeries: () => [{ t: 1 } as DaemonMetricsBucket],
    });
    expect(withSeries.runtime.metrics?.series).toHaveLength(1);

    // Omitting the provider leaves no `metrics` key — backward compatible with
    // older clients that don't expect it.
    // 取得関数を省略すると `metrics` キーは存在しない — それを想定していない古いクライアントとの後方互換性のため。
    const without = await buildDaemonStatusResponse('summary', base);
    expect(without.runtime.metrics).toBeUndefined();
  });

  // 【補足】チャネルワーカー（Telegram などの外部メッセージングチャネルを担当する子プロセス）が
  // 恒久的に失敗した（state: 'failed'、再起動予定なし）場合、channel_worker_exited を error として報告し、
  // メッセージに PID・再起動回数・各時刻・エラー内容を含めることを検証する。
  it('reports permanently failed channel worker snapshots as errors', async () => {
    const response = await buildDaemonStatusResponse(
      'summary',
      makeOptions({
        channelWorkerSnapshot: {
          enabled: true,
          state: 'failed',
          channels: ['telegram'],
          pid: 1234,
          error: 'ipc failed',
          restartCount: 2,
          lastExitAt: '2026-07-01T01:00:00.000Z',
          lastRestartAt: '2026-07-01T01:00:05.000Z',
          lastHeartbeatAt: '2026-07-01T00:59:50.000Z',
        },
      }),
    );

    expect(response).toMatchObject({
      status: 'error',
      issues: expect.arrayContaining([
        expect.objectContaining({
          code: 'channel_worker_exited',
          severity: 'error',
          message:
            'Channel worker is failed (pid=1234, restarts=2, lastExitAt=2026-07-01T01:00:00.000Z, lastRestartAt=2026-07-01T01:00:05.000Z, lastHeartbeatAt=2026-07-01T00:59:50.000Z): ipc failed.',
          section: 'runtime.channelWorker',
        }),
      ]),
      runtime: {
        channelWorker: {
          enabled: true,
          state: 'failed',
          channels: ['telegram'],
          pid: 1234,
          error: 'ipc failed',
          restartCount: 2,
          lastExitAt: '2026-07-01T01:00:00.000Z',
          lastRestartAt: '2026-07-01T01:00:05.000Z',
          lastHeartbeatAt: '2026-07-01T00:59:50.000Z',
        },
      },
    });
  });

  // 【補足】複数ワークスペース構成で、プライマリ以外のワークスペースのチャネルワーカーの
  // スナップショット一覧を runtime.channelWorkers に載せ、失敗していればどのワークスペースか
  // （パス）を含む error の issue を出すことを検証する。
  it('reports and diagnoses non-primary channel workers', async () => {
    const options = makeOptions({
      channelWorkerSnapshot: {
        enabled: false,
        state: 'disabled',
        channels: [],
      },
    });
    options.workspaceRegistry = {
      list: () => [
        {
          workspaceId: 'primary',
          workspaceCwd: BASE_WORKSPACE,
          primary: true,
          trusted: true,
          bridge: options.bridge,
        },
        {
          workspaceId: 'secondary',
          workspaceCwd: '/work/secondary',
          primary: false,
          trusted: true,
          bridge: options.bridge,
        },
      ],
    } as unknown as BuildDaemonStatusOptions['workspaceRegistry'];
    options.getChannelWorkerSnapshots = () => [
      {
        enabled: true,
        state: 'failed',
        channels: ['telegram'],
        error: 'secondary failed',
        workspaceId: 'secondary',
        workspaceCwd: '/work/secondary',
        primary: false,
      },
    ];

    const response = await buildDaemonStatusResponse('summary', options);

    expect(response.runtime.channelWorkers).toEqual(
      options.getChannelWorkerSnapshots(),
    );
    expect(response).toMatchObject({
      status: 'error',
      issues: expect.arrayContaining([
        expect.objectContaining({
          code: 'channel_worker_exited',
          severity: 'error',
          section: 'runtime.channelWorkers',
          message: expect.stringContaining('/work/secondary'),
        }),
      ]),
    });
  });

  // 【補足】複数ワークスペースのワーカーで、要求したチャネルの一部（feishu）だけ接続に失敗した場合、
  // 起動失敗情報（startupFailures）をそのまま保持し、channel_worker_partial_connect の warning を出すことを検証する。
  it('preserves partial startup failures for multi-workspace workers', async () => {
    const options = makeOptions({
      channelWorkerSnapshot: {
        enabled: false,
        state: 'disabled',
        channels: [],
      },
    });
    options.workspaceRegistry = {
      list: () => [{ bridge: options.bridge }, { bridge: options.bridge }],
    } as unknown as BuildDaemonStatusOptions['workspaceRegistry'];
    const secondary = {
      enabled: true,
      state: 'running' as const,
      channels: ['telegram'],
      requestedChannels: ['telegram', 'feishu'],
      startupFailures: [
        {
          channel: 'feishu',
          phase: 'connect' as const,
          code: 'ECONNREFUSED',
          message: 'connection refused',
        },
      ],
      workspaceId: 'secondary',
      workspaceCwd: '/work/secondary',
      primary: false,
    };
    options.getChannelWorkerSnapshots = () => [secondary];

    const response = await buildDaemonStatusResponse('summary', options);

    expect(response.runtime.channelWorkers).toEqual([secondary]);
    expect(response).toMatchObject({
      status: 'warning',
      issues: expect.arrayContaining([
        expect.objectContaining({
          code: 'channel_worker_partial_connect',
          section: 'runtime.channelWorkers',
          message: expect.stringContaining('/work/secondary'),
        }),
      ]),
    });
  });

  // 【補足】単一ワークスペース構成（従来の runtime.channelWorker で十分）や、複数ワークスペースでも
  // スナップショットが空の場合は、channelWorkers フィールドを省略することを検証する。
  it('omits channelWorkers for single-workspace and empty multi-workspace snapshots', async () => {
    const single = makeOptions();
    single.getChannelWorkerSnapshots = () => [
      {
        enabled: true,
        state: 'running',
        channels: ['telegram'],
        workspaceId: 'primary',
        workspaceCwd: BASE_WORKSPACE,
        primary: true,
      },
    ];
    expect(
      (await buildDaemonStatusResponse('summary', single)).runtime
        .channelWorkers,
    ).toBeUndefined();

    const multi = makeOptions();
    multi.workspaceRegistry = {
      list: () => [{ bridge: multi.bridge }, { bridge: multi.bridge }],
    } as unknown as BuildDaemonStatusOptions['workspaceRegistry'];
    multi.getChannelWorkerSnapshots = () => [];
    expect(
      (await buildDaemonStatusResponse('summary', multi)).runtime
        .channelWorkers,
    ).toBeUndefined();
  });

  // 【補足】失敗中でも再起動が予定されている（nextRestartAt がある）なら、自動回復の見込みがあるので
  // error ではなく warning として報告することを検証する。
  it('warns for failed channel worker snapshots that still have a scheduled restart', async () => {
    const response = await buildDaemonStatusResponse(
      'summary',
      makeOptions({
        channelWorkerSnapshot: {
          enabled: true,
          state: 'failed',
          channels: ['telegram'],
          error: 'restart failed',
          restartCount: 1,
          nextRestartAt: '2026-07-01T01:01:00.000Z',
        },
      }),
    );

    expect(response).toMatchObject({
      status: 'warning',
      issues: expect.arrayContaining([
        expect.objectContaining({
          code: 'channel_worker_exited',
          severity: 'warning',
          message:
            'Channel worker is failed (restarts=1, nextRestartAt=2026-07-01T01:01:00.000Z): restart failed.',
          section: 'runtime.channelWorker',
        }),
      ]),
    });
  });

  // 【補足】過去に再起動していても、現在 running で要求チャネルがすべて接続済みなら issue を出さない
  // （status: 'ok'）ことを検証する。過去の再起動だけで警告し続けると誤検知になるため。
  it('does not warn for a running channel worker that restarted successfully', async () => {
    const response = await buildDaemonStatusResponse(
      'summary',
      makeOptions({
        channelWorkerSnapshot: {
          enabled: true,
          state: 'running',
          channels: ['telegram'],
          requestedChannels: ['telegram'],
          pid: 2345,
          restartCount: 1,
          lastRestartAt: '2026-07-01T01:00:00.000Z',
          lastHeartbeatAt: '2026-07-01T01:00:10.000Z',
        },
      }),
    );

    expect(response).toMatchObject({
      status: 'ok',
      issues: [],
      runtime: {
        channelWorker: {
          enabled: true,
          state: 'running',
          pid: 2345,
          restartCount: 1,
          lastRestartAt: '2026-07-01T01:00:00.000Z',
          lastHeartbeatAt: '2026-07-01T01:00:10.000Z',
        },
      },
    });
  });

  // 【補足】稼働中でも要求 3 チャネルのうち 1 つしか接続できていなければ、接続数と失敗したチャネル名
  // （startupFailures に記録が無い dingtalk も含め、未接続のものすべて）を warning で報告することを検証する。
  it('warns when a running channel worker only connected part of its requested channels', async () => {
    const response = await buildDaemonStatusResponse(
      'summary',
      makeOptions({
        channelWorkerSnapshot: {
          enabled: true,
          state: 'running',
          channels: ['telegram'],
          requestedChannels: ['telegram', 'feishu', 'dingtalk'],
          startupFailures: [
            {
              channel: 'feishu',
              phase: 'connect',
              code: 'ECONNREFUSED',
              message: 'connection refused',
            },
          ],
          pid: 1234,
          restartCount: 1,
          lastHeartbeatAt: '2026-07-01T01:00:10.000Z',
        },
      }),
    );

    expect(response).toMatchObject({
      status: 'warning',
      issues: expect.arrayContaining([
        expect.objectContaining({
          code: 'channel_worker_partial_connect',
          severity: 'warning',
          message:
            'Channel worker connected 1/3 channel(s). Failed: feishu, dingtalk.',
          section: 'runtime.channelWorker',
        }),
      ]),
      runtime: {
        channelWorker: {
          enabled: true,
          state: 'running',
          channels: ['telegram'],
          requestedChannels: ['telegram', 'feishu', 'dingtalk'],
          startupFailures: [
            {
              channel: 'feishu',
              phase: 'connect',
              code: 'ECONNREFUSED',
              message: 'connection refused',
            },
          ],
          pid: 1234,
        },
      },
    });
  });

  // 【補足】設定 serve.channels に書かれたチャネルをデーモン起動時に復元できなかった場合、
  // ワークスペースごとに 1 つの channel_restore_failed warning にまとめる（/ws/a の 2 件は 1 つのメッセージ）
  // ことを検証する。
  it('warns once per workspace about channels its serve.channels did not restore', async () => {
    const response = await buildDaemonStatusResponse('summary', {
      ...makeOptions(),
      getChannelRestoreFailures: () => [
        {
          workspaceCwd: '/ws/a',
          channel: 'feishu',
          message: 'gateway did not answer',
        },
        {
          workspaceCwd: '/ws/b',
          channel: 'ghost',
          message: 'not configured',
        },
        {
          workspaceCwd: '/ws/a',
          channel: 'dingtalk',
          message: 'rolled back',
        },
      ],
    });

    expect(
      response.issues.filter(
        (issue) => issue.code === 'channel_restore_failed',
      ),
    ).toEqual([
      {
        code: 'channel_restore_failed',
        severity: 'warning',
        message:
          'serve.channels for workspace /ws/a were not restored: ' +
          'feishu (gateway did not answer); dingtalk (rolled back).',
      },
      {
        code: 'channel_restore_failed',
        severity: 'warning',
        message:
          'serve.channels for workspace /ws/b were not restored: ghost (not configured).',
      },
    ]);
    expect(response.status).toBe('warning');
  });

  // 【補足】復元失敗が大量（70 件・長いチャネル名）でも、警告メッセージが際限なく長くならないよう
  // 件数（64 件）と名前の長さ（128 文字）で打ち切ることを検証する。
  it('bounds the restore warning by entry count and channel-name length', async () => {
    const response = await buildDaemonStatusResponse('summary', {
      ...makeOptions(),
      getChannelRestoreFailures: () =>
        Array.from({ length: 70 }, (_, index) => ({
          workspaceCwd: '/ws/a',
          channel: `${'c'.repeat(200)}-${index}`,
          message: 'down',
        })),
    });

    const [issue, ...rest] = response.issues.filter(
      (item) => item.code === 'channel_restore_failed',
    );
    expect(rest).toEqual([]);
    // 64 entries shown, each name capped at 128, and the remainder counted
    // rather than silently dropped.
    // 表示は 64 件で、各名前は 128 文字まで。残りは黙って捨てずに「and 6 more」と件数を示す。
    expect(issue!.message.split('; ')).toHaveLength(65);
    expect(issue!.message).toContain(`${'c'.repeat(128)} (down)`);
    expect(issue!.message).not.toContain('c'.repeat(129));
    expect(issue!.message).toMatch(/; and 6 more\.$/u);
  });

  // 【補足】'full' のワークスペース詳細で、ツール・フック・拡張機能の各セクションの status が、
  // 中の項目の最悪の状態に集約（rollup）されることを検証する（項目に error があればセクションも error）。
  it('rolls up statuses inside tools, hooks, and extensions', async () => {
    const response = await buildDaemonStatusResponse(
      'full',
      makeOptions({
        toolsStatus: {
          v: 1,
          workspaceCwd: BASE_WORKSPACE,
          initialized: true,
          acpChannelLive: true,
          tools: [{ name: 'broken-tool', enabled: true, status: 'error' }],
        },
        hooksStatus: {
          v: 1,
          workspaceCwd: BASE_WORKSPACE,
          initialized: true,
          disabled: false,
          hooks: [{ kind: 'hook', eventName: 'Stop', status: 'warning' }],
          events: {},
        },
        extensionsStatus: {
          v: 1,
          workspaceCwd: BASE_WORKSPACE,
          initialized: true,
          extensions: [{ kind: 'extension', id: 'broken', status: 'error' }],
        },
      }),
    );

    expect(response).toMatchObject({
      full: {
        workspace: {
          tools: { status: 'error' },
          hooks: { status: 'warning' },
          extensions: { status: 'error' },
        },
      },
    });
  });

  // 【補足】MCP（Model Context Protocol）クライアント数の予算について、上限に近い（3/4）と
  // mcp_budget_warning（warning）、上限に達した（4/4）と mcp_budget_exhausted（error）を出すことを検証する。
  it('reports MCP budget warning and exhausted issue codes', async () => {
    const warning = await buildDaemonStatusResponse(
      'full',
      makeOptions({
        mcpStatus: {
          v: 1,
          workspaceCwd: BASE_WORKSPACE,
          initialized: true,
          clientCount: 3,
          clientBudget: 4,
          servers: [],
        },
      }),
    );
    expect(warning).toMatchObject({
      status: 'warning',
      issues: expect.arrayContaining([
        expect.objectContaining({ code: 'mcp_budget_warning' }),
      ]),
    });

    const exhausted = await buildDaemonStatusResponse(
      'full',
      makeOptions({
        mcpStatus: {
          v: 1,
          workspaceCwd: BASE_WORKSPACE,
          initialized: true,
          clientCount: 4,
          clientBudget: 4,
          servers: [],
        },
      }),
    );
    expect(exhausted).toMatchObject({
      status: 'error',
      issues: expect.arrayContaining([
        expect.objectContaining({ code: 'mcp_budget_exhausted' }),
      ]),
    });
  });

  // 【補足】MCP サーバー一覧から、総数・接続済み・エラー・無効化の件数サマリーを作ることを検証する。
  it('summarizes MCP server health in workspace.mcp.summary', async () => {
    const response = await buildDaemonStatusResponse(
      'full',
      makeOptions({
        mcpStatus: {
          v: 1,
          workspaceCwd: BASE_WORKSPACE,
          initialized: true,
          servers: [
            { name: 'a', mcpStatus: 'connected', disabled: false },
            { name: 'b', mcpStatus: 'connected', disabled: false },
            {
              name: 'c',
              mcpStatus: 'disconnected',
              status: 'error',
              disabled: false,
            },
            { name: 'd', disabled: true },
          ],
        },
      }),
    );
    const mcpSummary = response.full?.workspace?.['mcp']?.summary;
    expect(mcpSummary).toMatchObject({
      serversCount: 4,
      serversConnected: 2,
      serversErrored: 1,
      serversDisabled: 1,
    });
  });

  // 【補足】ワークスペースの各セクションの取得には時間制限があり、応答しない（永遠に resolve しない
  // Promise を返す）セクションは、応答全体を待たせずに unavailable（error.kind: 'timeout'）として扱い、
  // workspace_status_unavailable の warning を出すことを検証する。
  // vi.useFakeTimers() で偽の時計に切り替え、advanceTimersByTimeAsync で 1 秒進めてタイムアウトを発生させる。
  it('marks a timed-out full workspace section unavailable', async () => {
    vi.useFakeTimers();

    const pending = buildDaemonStatusResponse(
      'full',
      makeOptions({
        mcpStatus: new Promise(() => {}),
      }),
    );
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(pending).resolves.toMatchObject({
      status: 'warning',
      issues: expect.arrayContaining([
        expect.objectContaining({
          code: 'workspace_status_unavailable',
          section: 'mcp',
        }),
      ]),
      full: {
        workspace: {
          mcp: {
            status: 'unavailable',
            error: { kind: 'timeout' },
          },
        },
      },
    });
  });

  // 【補足】起動時間の計測情報（プロセス開始〜listen 完了までの時間、事前ウォームアップ preheat の結果）が
  // 渡されれば daemon.startup にそのまま載ることを検証する。"additive" は既存フィールドを変えずに
  // 追加されたフィールドである（古いクライアントは無視できる）という意味。
  // `as BuildDaemonStatusOptions & { startup: ... }` は交差型（intersection type）で、
  // テスト側から startup プロパティを代入できるよう型を広げている。
  it('includes additive daemon startup timing when provided', async () => {
    const options = makeOptions() as BuildDaemonStatusOptions & {
      startup: {
        processStartedAt: string;
        listenerReadyAt?: string;
        processToListenMs?: number;
        runQwenServeToListenMs?: number;
        preheat: { status: string; durationMs?: number; error?: string };
      };
    };
    options.startup = {
      processStartedAt: '2026-06-23T08:00:00.000Z',
      listenerReadyAt: '2026-06-23T08:00:01.250Z',
      processToListenMs: 1250,
      runQwenServeToListenMs: 500,
      preheat: { status: 'succeeded', durationMs: 300 },
    };

    const response = await buildDaemonStatusResponse('summary', options);

    expect(response).toMatchObject({
      status: 'ok',
      daemon: {
        startup: {
          processStartedAt: '2026-06-23T08:00:00.000Z',
          listenerReadyAt: '2026-06-23T08:00:01.250Z',
          processToListenMs: 1250,
          runQwenServeToListenMs: 500,
          preheat: { status: 'succeeded', durationMs: 300 },
        },
      },
    });
  });

  // 【補足】性能スナップショット（イベントループ遅延、プロンプトのキュー待ち時間、パイプの送受信量）の
  // 取得関数が注入されていれば runtime.perf にそのまま載ることを検証する。
  it('includes additive daemon performance data when provided', async () => {
    const response = await buildDaemonStatusResponse(
      'summary',
      makeOptions({
        perfSnapshot: {
          eventLoop: { meanMs: 1, p50Ms: 2, p99Ms: 3, maxMs: 4 },
          promptQueueWait: { count: 2, meanMs: 15, maxMs: 25, lastMs: 5 },
          pipe: {
            inbound: { count: 5, totalBytes: 600, maxBytes: 300 },
            outbound: { count: 7, totalBytes: 800, maxBytes: 400 },
          },
        },
      }),
    );

    expect(response.runtime.perf).toEqual({
      eventLoop: { meanMs: 1, p50Ms: 2, p99Ms: 3, maxMs: 4 },
      promptQueueWait: { count: 2, meanMs: 15, maxMs: 25, lastMs: 5 },
      pipe: {
        inbound: { count: 5, totalBytes: 600, maxBytes: 300 },
        outbound: { count: 7, totalBytes: 800, maxBytes: 400 },
      },
    });
  });

  // 【補足】取得関数が無ければ perf プロパティ自体を出さないことを検証する。
  it('omits daemon performance data when no provider is injected', async () => {
    const response = await buildDaemonStatusResponse('summary', makeOptions());

    expect(response.runtime).not.toHaveProperty('perf');
  });

  // 【補足】runtime.activity に実行中プロンプト数・最終活動時刻（ISO 文字列）・アイドル経過時間が
  // 載ることを検証する。偽の時計で現在時刻を最終活動の 5 秒後に固定し、idleSinceMs が 5000 になることを確認する。
  it('includes activity fields in runtime', async () => {
    vi.useFakeTimers({ now: 1719990005000 });
    const response = await buildDaemonStatusResponse(
      'summary',
      makeOptions({
        activePromptCount: 3,
        lastActivityAt: 1719990000000,
      }),
    );
    expect(response.runtime.activity).toEqual({
      activePrompts: 3,
      pendingPrompts: 0,
      queuedPrompts: 0,
      lastActivityAt: '2024-07-03T07:00:00.000Z',
      idleSinceMs: 5000,
    });
  });

  // 【補足】セッション横断で、未処理プロンプト数（pendingPrompts: 実行中を含む）と、待ち行列にある数
  // （queuedPrompts: 実行中を除いた数）を集計することを検証する。s1 は 3 件中 1 件が実行中なので
  // 待ちは 2 件。プロンプトが溜まっているだけでは警告しない（status: 'ok'）。
  it('summarizes pending and queued prompts across sessions without warning', async () => {
    const response = await buildDaemonStatusResponse(
      'summary',
      makeOptions({
        activePromptCount: 1,
        bridgeSnapshot: {
          ...BASE_BRIDGE_SNAPSHOT,
          sessionCount: 2,
          sessions: [
            {
              sessionId: 's1',
              workspaceCwd: BASE_WORKSPACE,
              createdAt: '2026-07-01T00:00:00.000Z',
              clientCount: 2,
              subscriberCount: 2,
              attachCount: 2,
              pendingPromptCount: 3,
              pendingPermissionCount: 0,
              hasActivePrompt: true,
              lastEventId: 10,
              eventRingCount: 2,
              eventRingBytes: 1024,
              eventRingEarliestEventId: 9,
              eventRingEvictedEvents: 8,
              eventRingEvictedBytes: 4096,
              availableCommandsSnapshotBytes: 128,
              maxJournalEvents: 10_000,
              maxJournalBytes: 8 * 1024 * 1024,
            },
            {
              sessionId: 's2',
              workspaceCwd: BASE_WORKSPACE,
              createdAt: '2026-07-01T00:01:00.000Z',
              clientCount: 1,
              subscriberCount: 1,
              attachCount: 1,
              pendingPromptCount: 0,
              pendingPermissionCount: 0,
              hasActivePrompt: false,
              lastEventId: 0,
              eventRingCount: 0,
              eventRingBytes: 0,
              eventRingEvictedEvents: 0,
              eventRingEvictedBytes: 0,
              availableCommandsSnapshotBytes: 0,
              maxJournalEvents: 10_000,
              maxJournalBytes: 8 * 1024 * 1024,
            },
          ],
        },
      }),
    );

    expect(response.runtime.activity).toMatchObject({
      activePrompts: 1,
      pendingPrompts: 3,
      queuedPrompts: 2,
    });
    expect(response.status).toBe('ok');
  });

  // 【補足】ブリッジが待ち行列の総数 pendingPromptTotal を直接提供している場合は、セッション一覧から
  // 推定せずにその値（0）を queuedPrompts に使うことを検証する。
  it('uses bridge queued prompt total when available', async () => {
    const response = await buildDaemonStatusResponse(
      'summary',
      makeOptions({
        pendingPromptTotal: 0,
        bridgeSnapshot: {
          ...BASE_BRIDGE_SNAPSHOT,
          sessions: [
            {
              sessionId: 's1',
              workspaceCwd: BASE_WORKSPACE,
              createdAt: '2026-07-01T00:00:00.000Z',
              clientCount: 1,
              subscriberCount: 1,
              attachCount: 1,
              pendingPromptCount: 1,
              pendingPermissionCount: 0,
              hasActivePrompt: false,
              lastEventId: 1,
              eventRingCount: 1,
              eventRingBytes: 128,
              eventRingEarliestEventId: 1,
              eventRingEvictedEvents: 0,
              eventRingEvictedBytes: 0,
              availableCommandsSnapshotBytes: 0,
              maxJournalEvents: 10_000,
              maxJournalBytes: 8 * 1024 * 1024,
            },
          ],
        },
      }),
    );

    expect(response.runtime.activity).toMatchObject({
      pendingPrompts: 1,
      queuedPrompts: 0,
    });
  });

  // 【補足】pendingPromptTotal が無い場合は、ランタイム（ワークスペース）ごとに
  // 「未処理数 − 実行中の数」で待ち数を推定して合計することを検証する。
  // primary: 未処理 3・実行中あり → 待ち 2、secondary: 未処理 2・実行中なし → 待ち 2、合計 4。
  it('derives queued prompts per runtime when pendingPromptTotal is unavailable', async () => {
    const primarySnapshot = {
      ...BASE_BRIDGE_SNAPSHOT,
      sessionCount: 1,
      sessions: [
        {
          sessionId: 'primary',
          workspaceCwd: BASE_WORKSPACE,
          createdAt: '2026-07-01T00:00:00.000Z',
          clientCount: 1,
          subscriberCount: 1,
          attachCount: 1,
          pendingPromptCount: 3,
          pendingPermissionCount: 0,
          hasActivePrompt: true,
          lastEventId: 1,
          eventRingCount: 1,
          eventRingBytes: 128,
          eventRingEarliestEventId: 1,
          eventRingEvictedEvents: 0,
          eventRingEvictedBytes: 0,
          availableCommandsSnapshotBytes: 0,
          maxJournalEvents: 10_000,
          maxJournalBytes: 8 * 1024 * 1024,
        },
      ],
    };
    const secondarySnapshot = {
      ...BASE_BRIDGE_SNAPSHOT,
      sessionCount: 1,
      sessions: [
        {
          sessionId: 'secondary',
          workspaceCwd: '/work/secondary',
          createdAt: '2026-07-01T00:00:00.000Z',
          clientCount: 1,
          subscriberCount: 1,
          attachCount: 1,
          pendingPromptCount: 2,
          pendingPermissionCount: 0,
          hasActivePrompt: false,
          lastEventId: 1,
          eventRingCount: 1,
          eventRingBytes: 128,
          eventRingEarliestEventId: 1,
          eventRingEvictedEvents: 0,
          eventRingEvictedBytes: 0,
          availableCommandsSnapshotBytes: 0,
          maxJournalEvents: 10_000,
          maxJournalBytes: 8 * 1024 * 1024,
        },
      ],
    };
    const primaryBridge = {
      getDaemonStatusSnapshot: () => primarySnapshot,
      lastActivityAt: null,
    } as unknown as AcpSessionBridge;
    const secondaryBridge = {
      getDaemonStatusSnapshot: () => secondarySnapshot,
      lastActivityAt: null,
    } as unknown as AcpSessionBridge;
    const options = makeOptions();
    options.bridge = primaryBridge;
    options.workspaceRegistry = {
      primary: {
        workspaceId: 'primary',
        workspaceCwd: BASE_WORKSPACE,
        primary: true,
        trusted: true,
        bridge: primaryBridge,
      },
      list: () => [
        {
          workspaceId: 'primary',
          workspaceCwd: BASE_WORKSPACE,
          primary: true,
          trusted: true,
          bridge: primaryBridge,
        },
        {
          workspaceId: 'secondary',
          workspaceCwd: '/work/secondary',
          primary: false,
          trusted: true,
          bridge: secondaryBridge,
        },
      ],
    } as unknown as BuildDaemonStatusOptions['workspaceRegistry'];

    const response = await buildDaemonStatusResponse('summary', options);

    expect(response.runtime.activity).toMatchObject({
      pendingPrompts: 5,
      queuedPrompts: 4,
    });
  });

  // 【補足】スナップショット間の不整合（実行中ありなのに未処理数 0 など、取得タイミングのずれで起きうる）で
  // 計算上マイナスになっても、待ち数は 0 で下限を切ることを検証する。
  it('does not report negative queued prompts from inconsistent snapshots', async () => {
    const response = await buildDaemonStatusResponse(
      'summary',
      makeOptions({
        activePromptCount: 1,
        bridgeSnapshot: {
          ...BASE_BRIDGE_SNAPSHOT,
          sessions: [
            {
              sessionId: 's1',
              workspaceCwd: BASE_WORKSPACE,
              createdAt: '2026-07-01T00:00:00.000Z',
              clientCount: 1,
              subscriberCount: 1,
              attachCount: 1,
              pendingPromptCount: 0,
              pendingPermissionCount: 0,
              hasActivePrompt: true,
              lastEventId: 1,
              eventRingCount: 1,
              eventRingBytes: 128,
              eventRingEarliestEventId: 1,
              eventRingEvictedEvents: 0,
              eventRingEvictedBytes: 0,
              availableCommandsSnapshotBytes: 0,
              maxJournalEvents: 10_000,
              maxJournalBytes: 8 * 1024 * 1024,
            },
          ],
        },
      }),
    );

    expect(response.runtime.activity).toMatchObject({
      pendingPrompts: 0,
      queuedPrompts: 0,
    });
  });

  // 【補足】デーモンが一度も活動していなければ、最終活動時刻やアイドル時間を（0 などではなく）null と報告することを検証する。
  it('reports null activity when daemon has never been active', async () => {
    const response = await buildDaemonStatusResponse(
      'summary',
      makeOptions({ activePromptCount: 0, lastActivityAt: null }),
    );
    expect(response.runtime.activity).toEqual({
      activePrompts: 0,
      pendingPrompts: 0,
      queuedPrompts: 0,
      lastActivityAt: null,
      idleSinceMs: null,
    });
  });
});

// 【補足】ACP HTTP 接続 1 本分の診断情報（AcpHttpConnectionDiagnostic）を作るテスト用ファクトリ。
// どのワークスペースに属する接続か（workspaceId / workspaceCwd）と、プライマリ（デーモン起動時に
// 束縛されたワークスペース）かどうかだけを変え、他はすべて「何も溜まっていない」値にしている。
function makeAcpDiagnostic(
  workspaceId: string | null,
  workspaceCwd: string,
  primary: boolean,
): AcpHttpConnectionDiagnostic {
  return {
    connectionIdPrefix: primary ? 'primary' : 'secondary',
    fromLoopback: true,
    destroyed: false,
    lastActiveMs: 0,
    ownedSessionCount: 0,
    sessionBindingCount: 0,
    closingSessionCount: 0,
    pendingClientRequests: 0,
    connectionStreamOpen: true,
    sessionStreams: 0,
    sseStreams: 0,
    wsStreams: 1,
    bufferedConnectionFrames: 0,
    bufferedSessionFrames: 0,
    pendingDeliveryFrames: 0,
    preAttachOwnedFrames: 0,
    preAttachOwnedBytes: 0,
    workspaceId,
    workspaceCwd,
    primary,
  };
}

// 【補足】makeOptions() に渡せる上書き項目。すべて省略可能（`?`）で、指定したものだけが
// buildDaemonStatusResponse のオプションに反映される。
interface MakeOptionsInput {
  bridgeSnapshot?: BridgeDaemonStatusSnapshot;
  acpSnapshot?: ReturnType<AcpHttpHandle['registry']['getSnapshot']>;
  acpAggregate?: AcpHttpSnapshot;
  rateLimitHits?: Record<RateLimitTier, number>;
  rateLimitEnabled?: boolean;
  mcpStatus?: unknown;
  toolsStatus?: unknown;
  hooksStatus?: unknown;
  extensionsStatus?: unknown;
  channelWorkerSnapshot?: ChannelWorkerSnapshot;
  perfSnapshot?: {
    eventLoop: { meanMs: number; p50Ms: number; p99Ms: number; maxMs: number };
    promptQueueWait: {
      count: number;
      meanMs: number;
      maxMs: number;
      lastMs: number | null;
    };
    pipe: {
      inbound: { count: number; totalBytes: number; maxBytes: number };
      outbound: { count: number; totalBytes: number; maxBytes: number };
    };
  };
  activePromptCount?: number;
  pendingPromptTotal?: number;
  lastActivityAt?: number | null;
  totalAdmissionLiveCount?: number;
  totalAdmissionInFlight?: number;
  loadAdmissionSnapshot?: LoadAdmissionSnapshot;
  daemonLog?: DaemonLogger;
  writerIdleTimeoutMs?: number;
}

// 【補足】buildDaemonStatusResponse に渡すオプション一式を作るテスト用ファクトリ。
// 1. デバイスフロー（OAuth のデバイス認可）レジストリを、実タイマーを使わない形で生成する。
// 2. ブリッジとワークスペースサービスは、使われるメソッドだけを持つオブジェクトを作り
//    `as unknown as 型` で本来の型に見せかける（TypeScript の構造的型付けを回避するための
//    二段キャスト。実行時には何もチェックされない）。
// 3. acpSnapshot / rateLimitHits / channelWorkerSnapshot などは、指定されたときだけ
//    `...(条件 ? { key: 値 } : {})` の条件付きスプレッドでプロパティを追加する。
//    未指定時はプロパティ自体が存在しない＝「その機能が配線されていない」状態を再現できる。
function makeOptions(input: MakeOptionsInput = {}): BuildDaemonStatusOptions {
  const registry = new DeviceFlowRegistry({
    events: { publish: () => {} },
    resolveProvider: () => undefined,
    scheduleInterval: () => fakeInterval(),
    clearScheduledInterval: () => {},
  });
  const bridge = {
    getDaemonStatusSnapshot: () => input.bridgeSnapshot ?? BASE_BRIDGE_SNAPSHOT,
    getWorkspaceToolsStatus: async () =>
      input.toolsStatus ?? okStatus({ tools: [] }),
    activePromptCount: input.activePromptCount ?? 0,
    pendingPromptTotal: input.pendingPromptTotal,
    lastActivityAt: input.lastActivityAt ?? null,
  } as unknown as AcpSessionBridge;
  const workspace = {
    getWorkspaceMcpStatus: async () =>
      input.mcpStatus ?? okStatus({ servers: [] }),
    getWorkspaceSkillsStatus: async () => okStatus({ skills: [] }),
    getWorkspaceProvidersStatus: async () => okStatus({ providers: [] }),
    getWorkspaceEnvStatus: async () => okStatus({ cells: [] }),
    getWorkspacePreflightStatus: async () => okStatus({ cells: [] }),
    getWorkspaceHooksStatus: async () =>
      input.hooksStatus ?? okStatus({ hooks: [], events: {} }),
    getWorkspaceExtensionsStatus: async () =>
      input.extensionsStatus ?? okStatus({ extensions: [] }),
  } as unknown as DaemonWorkspaceService;

  return {
    opts: {
      hostname: '127.0.0.1',
      port: 4170,
      mode: 'http-bridge',
      rateLimit: input.rateLimitEnabled,
      writerIdleTimeoutMs: input.writerIdleTimeoutMs,
    },
    boundWorkspace: BASE_WORKSPACE,
    bridge,
    workspace,
    qwenCodeVersion: 'test',
    daemonLog: input.daemonLog,
    ...(input.acpSnapshot
      ? {
          acpHandle: {
            registry: { getSnapshot: () => input.acpSnapshot },
            getSnapshot: () =>
              input.acpAggregate ?? {
                connectionCount: input.acpSnapshot!.connectionCount,
                connectionStreams: input.acpSnapshot!.connectionStreams,
                sessionStreams: input.acpSnapshot!.sessionStreams,
                sseStreams: input.acpSnapshot!.sseStreams,
                wsStreams: input.acpSnapshot!.wsStreams,
                pendingClientRequests: input.acpSnapshot!.pendingClientRequests,
                bufferedConnectionFrames:
                  input.acpSnapshot!.bufferedConnectionFrames,
                bufferedSessionFrames: input.acpSnapshot!.bufferedSessionFrames,
                pendingDeliveryFrames: input.acpSnapshot!.pendingDeliveryFrames,
                preAttach: {
                  usedFrames: input.acpSnapshot!.preAttachOwnedFrames,
                  usedBytes: input.acpSnapshot!.preAttachOwnedBytes,
                  pendingDeliveryFrames:
                    input.acpSnapshot!.pendingDeliveryFrames,
                  highWaterFrames: input.acpSnapshot!.preAttachOwnedFrames,
                  highWaterBytes: input.acpSnapshot!.preAttachOwnedBytes,
                  guardFailures: input.acpSnapshot!.preAttachGuardFailures,
                },
                mounts: [
                  {
                    workspaceId: null,
                    primary: true,
                    connectionCount: input.acpSnapshot!.connectionCount,
                    wsStreams: input.acpSnapshot!.wsStreams,
                    preAttachGuardFailures:
                      input.acpSnapshot!.preAttachGuardFailures,
                  },
                ],
                connections: [],
              },
          } as unknown as AcpHttpHandle,
        }
      : {}),
    ...(input.rateLimitHits
      ? { rateLimiter: makeRateLimiter(input.rateLimitHits) }
      : {}),
    getRestSseActive: () => 0,
    getStreamOccupancy: () => ({
      total: 0,
      bySurface: {
        restEvents: 0,
        agentEvents: 0,
        generation: 0,
        artifactLibrary: 0,
        hostedEvents: 0,
        acpSse: 0,
        acpWs: 0,
      },
      byListener: { primary: 0, 'local-control': 0, 'remote-access': 0 },
    }),
    features: ['health', 'daemon_status'],
    protocolVersions: { current: 'v1', supported: ['v1'] },
    supportedDeviceFlowProviders: ['qwen-oauth'],
    deviceFlowRegistry: registry,
    sessionShellCommandEnabled: false,
    ...(input.channelWorkerSnapshot
      ? { getChannelWorkerSnapshot: () => input.channelWorkerSnapshot! }
      : {}),
    ...(input.perfSnapshot
      ? { getPerfSnapshot: () => input.perfSnapshot! }
      : {}),
    ...(input.totalAdmissionInFlight === undefined
      ? {}
      : {
          getTotalSessionAdmissionSnapshot: () => ({
            liveCount:
              input.totalAdmissionLiveCount ??
              (input.bridgeSnapshot ?? BASE_BRIDGE_SNAPSHOT).sessionCount,
            inFlight: input.totalAdmissionInFlight!,
          }),
        }),
    ...(input.loadAdmissionSnapshot
      ? { getLoadAdmissionSnapshot: () => input.loadAdmissionSnapshot! }
      : {}),
  };
}

// 【補足】ワークスペース系ステータス API の「正常」応答の共通部分（v / workspaceCwd / initialized）に
// テストごとの追加項目を合成して返すヘルパー。
function okStatus(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    v: 1,
    workspaceCwd: BASE_WORKSPACE,
    initialized: true,
    ...extra,
  };
}

// 【補足】レート制限器のスタブ。常に通過させ、tier（制限区分）ごとの拒否回数として
// 渡された hits をそのまま返す。
function makeRateLimiter(
  hits: Record<RateLimitTier, number>,
): RateLimiterInstance {
  const middleware: RequestHandler = (_req, _res, next) => next();
  return {
    middleware,
    checkRate: () => true,
    reset: () => {},
    setDraining: () => {},
    dispose: () => {},
    getHitCounts: () => hits,
  };
}

// 【補足】setInterval の戻り値（Timeout オブジェクト）に見せかけたダミー。
// DeviceFlowRegistry が実タイマーを登録しないようにするために使う。
function fakeInterval(): ReturnType<typeof setInterval> {
  return {
    ref: () => {},
    unref: () => {},
  } as unknown as ReturnType<typeof setInterval>;
}

// 【補足】SSE（Server-Sent Events: サーバーからの長時間ストリーム）同時接続数の上限計算と、
// 書き込み停滞（writer stall）時の切断猶予の報告値を検証する。
describe('SSE capacity normalization and effective writer-stall budget', () => {
  // 【補足】sseMaxConnections(リスナーの接続上限, 明示的な SSE 上限) の既定値の算出を検証する。
  // 明示指定がなければリスナー上限の約 8 割（256 → 204）を SSE に割り当て、残りを短いリクエスト用の
  // 余裕（headroom）として確保する。リスナー上限 0（無制限）なら null（＝上限なし）。
  it('derives the SSE cap from the listener headroom', () => {
    expect(sseMaxConnections(256, undefined)).toBe(204);
    expect(sseMaxConnections(10, undefined)).toBe(8);
    expect(sseMaxConnections(1, undefined)).toBe(1);
    expect(sseMaxConnections(0, undefined)).toBeNull();
    expect(sseMaxConnections(undefined, undefined)).toBe(204);
  });

  // 【補足】明示的な上限値の正規化を検証する: 1 未満の端数は 1 に切り上げ、リスナーの余裕を
  // 超える値は余裕の範囲に抑え、0・Infinity・負数・NaN は「無制限」（null）として扱う。
  it('normalizes explicit caps: floor at one stream, clamp to headroom', () => {
    // Fractional values must not collapse to 0 (the enforcement site
    // treats 0 as unlimited while status would publish a third state).
    // 端数が 0 に潰れてはならない（実際に制限をかける箇所は 0 を無制限と扱う一方、
    // ステータスは第 3 の状態を公開してしまい、両者が食い違うため）。
    expect(sseMaxConnections(256, 0.8)).toBe(1);
    expect(sseMaxConnections(10, 0.8)).toBe(1);
    // An explicit cap above the listener budget cannot erase the
    // reserved short-request headroom.
    // リスナーの予算を超える明示的な上限を指定しても、短いリクエスト用に確保した余裕は消せない。
    expect(sseMaxConnections(256, 500)).toBe(204);
    expect(sseMaxConnections(256, 5)).toBe(5);
    // 0 / Infinity keep meaning unlimited, even with the listener cap
    // disabled — an explicit cap still applies in that case.
    // 0 / Infinity は引き続き「無制限」を意味する。リスナー上限が無効（0）のときでも、
    // 明示的な上限はその場合にも適用される。
    expect(sseMaxConnections(256, 0)).toBeNull();
    expect(sseMaxConnections(256, Infinity)).toBeNull();
    expect(sseMaxConnections(0, 100)).toBe(100);
    expect(sseMaxConnections(256, -3)).toBeNull();
    expect(sseMaxConnections(256, Number.NaN)).toBeNull();
  });

  // 【補足】limits.writerIdleTimeoutMs に、設定フラグの生の値ではなく「実際に効いている値」を
  // 報告することを検証する（未設定 → 既定の 60 秒、30 秒指定 → 30 秒、0 → 無効なので null）。
  it('reports the effective writer-stall budget, not the raw flag', async () => {
    // The reaper is default-on: an unset flag must report the 60s
    // default, not null (which would read as "no writer eviction").
    // 停滞した書き込み先を刈り取る処理（reaper）は既定で有効。フラグ未設定なら既定の 60 秒を
    // 報告しなければならず、null（「書き込み先の追い出しなし」と読めてしまう）を返してはならない。
    const unset = await buildDaemonStatusResponse('summary', makeOptions({}));
    expect(unset.limits.writerIdleTimeoutMs).toBe(60_000);
    const explicit = await buildDaemonStatusResponse(
      'summary',
      makeOptions({ writerIdleTimeoutMs: 30_000 }),
    );
    expect(explicit.limits.writerIdleTimeoutMs).toBe(30_000);
    const disabled = await buildDaemonStatusResponse(
      'summary',
      makeOptions({ writerIdleTimeoutMs: 0 }),
    );
    expect(disabled.limits.writerIdleTimeoutMs).toBeNull();
  });
});
