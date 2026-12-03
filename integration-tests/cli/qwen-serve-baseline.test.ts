/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `qwen serve` daemon — performance baseline harness.
 *
 * First implementation PR of the Mode B v0.16 rollout (issue #4175 Wave 1
 * PR 1). Captures reference metrics for: RSS curve across session counts,
 * same-workspace attach latency, prompt p50/p99 (when a real model key is
 * available), MCP child amplification (P1 baseline before M2 shared pool),
 * and SSE replay/backpressure basics.
 *
 * Why this PR is first: every subsequent Mode B PR (M2 MCP shared pool /
 * M3 architecture refactor / M4 multi-client safety) changes memory or
 * latency or child-process characteristics. Without baseline numbers
 * captured BEFORE those land, we cannot tell whether a refactor regressed
 * or improved performance. This file owns the reference-snapshot output
 * (`.integration-tests/<timestamp>/perf-baseline.json` + `.md`).
 *
 * No optimization in this PR — measurement only. Assertions are
 * catastrophic-regression upper bounds (e.g. RSS at 1 session < 500 MB);
 * everything else is reported into the snapshot.
 *
 * POSIX only. The harness uses `ps` + `pgrep` against the host process
 * table. Windows is skipped (no `ps`/`pgrep`); Docker/Podman sandbox is
 * also skipped because the daemon's `qwen --acp` child and its MCP
 * grandchildren run inside the sandbox container's PID namespace, which
 * host-side `pgrep -P` cannot observe — the descendant walk would always
 * see zero MCP grandchildren and time out. Same rationale and skip shape
 * as `acp-integration.test.ts` / `cron-tools.test.ts`.
 *
 * 日本語
 * `qwen serve` daemon（常駐サーバー）の性能ベースライン計測ハーネス。
 *
 * Mode B v0.16 展開の最初の実装 PR（issue #4175 Wave 1 PR 1）。次の参照指標を記録する:
 * セッション数ごとの RSS（常駐メモリ）推移、同一ワークスペースへのアタッチ遅延、
 * プロンプトの p50/p99 遅延（実モデルの API キーがある場合のみ）、MCP 子プロセスの増幅
 * （M2 共有プール導入前の P1 ベースライン）、SSE のリプレイ/背圧（backpressure）の基本動作。
 *
 * これを最初の PR にした理由: 後続の Mode B の PR（M2 MCP 共有プール / M3 アーキテクチャ
 * リファクタ / M4 マルチクライアント安全性）はいずれもメモリ・遅延・子プロセスの特性を変える。
 * それらが入る「前」のベースライン値がなければ、リファクタで性能が悪化したのか改善したのか
 * 判断できない。このファイルは参照スナップショットの出力
 * （`.integration-tests/<timestamp>/perf-baseline.json` と `.md`）を担当する。
 *
 * この PR では最適化はせず計測のみ。アサーションは「壊滅的な性能劣化」を検出する上限値だけ
 * （例: 1 セッション時の RSS < 500 MB）で、それ以外はスナップショットに記録するだけ。
 *
 * POSIX 専用。ハーネスはホストのプロセステーブルに対して `ps` と `pgrep` を使う。Windows は
 * スキップ（`ps`/`pgrep` が無い）。Docker/Podman サンドボックスもスキップする。daemon の
 * `qwen --acp` 子プロセスとその MCP 孫プロセスはサンドボックスコンテナの PID 名前空間内で動く
 * ため、ホスト側の `pgrep -P` からは見えず、子孫プロセスの探索が常に MCP 孫 0 件となって
 * タイムアウトしてしまうからである。スキップの理由と形は
 * `acp-integration.test.ts` / `cron-tools.test.ts` と同じ。
 */

// 【補足】このファイルの役割: `qwen serve` daemon を実プロセスとして起動し、メモリ・遅延・
// MCP 子プロセス数・SSE 背圧の「基準値」を計測して `.integration-tests/<timestamp>/` に
// JSON/Markdown で書き出す性能ベースライン用の結合テスト。
// - daemon の起動/計測ユーティリティは ./_daemon-harness.ts（spawnDaemon, startRssPolling,
//   countDescendants など）、レポート出力は ./_daemon-perf-report.ts に依存する。
// - プロンプト遅延計測を実行するかどうかの判断は ./_prompt-latency-policy.ts が環境変数から行う。
// - EventBus（packages/acp-bridge/src/eventBus.ts）は daemon がセッションごとに SSE を
//   配信（fan-out）するための部品で、背圧テストではこれを直接インスタンス化して使う。
// - アサーションは緩い上限値のみ。主目的は数値をスナップショットとして残し、後続 PR と比較すること。

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
import { EventBus } from '@qwen-code/acp-bridge/eventBus';
import {
  spawnDaemon,
  startRssPolling,
  countDescendants,
  percentiles,
  writeWorkspaceSettings,
  approveWorkspaceMcpServers,
  gitHead,
  makeTempWorkspace,
  sleep,
  type SpawnedDaemon,
  type DescendantCount,
  type Percentiles,
} from './_daemon-harness.js';
import {
  resolveOutputDir,
  formatPercentiles,
  writeSnapshotArtifacts,
  collectPlatformInfo,
} from './_daemon-perf-report.js';
import {
  promptLatencySkipReason,
  shouldSkipPromptLatency,
} from './_prompt-latency-policy.js';

// Minimal type-shape for the SSE backpressure unit suite — we only assert
// `.type`, so we avoid coupling tests to the full BridgeEvent surface.
//
// 日本語
// SSE 背圧ユニットテスト用の最小限の型。検証するのは `.type` だけなので、
// BridgeEvent 全体の型にテストを結び付けないようにしている。
interface BridgeEventLike {
  type: string;
}

// Skip on Windows (helpers shell out to `ps` / `pgrep`) and under
// Docker/Podman sandbox (the daemon subtree runs in a separate PID
// namespace the host `pgrep` can't observe — matches the existing
// `acp-integration.test.ts` / `cron-tools.test.ts` skip precedent).
//
// 日本語
// Windows（ヘルパーが `ps` / `pgrep` を外部コマンドとして呼ぶ）と Docker/Podman サンドボックス
// （daemon 配下のプロセスがホストの `pgrep` から見えない別の PID 名前空間で動く）ではスキップする。
// 既存の `acp-integration.test.ts` / `cron-tools.test.ts` のスキップ方針に合わせている。
// 【補足】QWEN_SANDBOX が設定されていて "false" 以外ならサンドボックス実行とみなす。
const SKIP =
  process.platform === 'win32' ||
  Boolean(
    process.env['QWEN_SANDBOX'] &&
      process.env['QWEN_SANDBOX']!.toLowerCase() !== 'false',
  );

// Read iteration tunings from env (documented in #4175 PR 1 plan).
// 反復回数などの調整値を環境変数から読む（#4175 PR 1 の計画書に記載）。
// 【補足】QWEN_BASELINE_HEAVY=1 で反復回数とサンプリング時間を増やす「重い」計測モードになる。
// `??` は左辺が null/undefined のときだけ右辺を使う演算子（Java の Optional.orElse に近い）。
const HEAVY = process.env['QWEN_BASELINE_HEAVY'] === '1';
const PROMPT_ITERATIONS = Number(
  process.env['QWEN_BASELINE_PROMPT_ITERATIONS'] ?? (HEAVY ? 100 : 20),
);
const RSS_SAMPLE_INTERVAL_MS = Number(
  process.env['QWEN_BASELINE_RSS_SAMPLE_INTERVAL_MS'] ?? 100,
);
const RSS_SAMPLE_DURATION_MS = Number(
  process.env['QWEN_BASELINE_RSS_SAMPLE_DURATION_MS'] ??
    (HEAVY ? 15_000 : 5_000),
);
const SKIP_PROMPT_LATENCY = shouldSkipPromptLatency(process.env);

// 【補足】idle-mcp/server.mjs は何もしない MCP サーバーのフィクスチャ。MCP 子プロセスの
// 数を数えるためだけに使う。PGREP_FILTER は `pgrep -f` に渡す正規表現で、孫プロセスのうち
// このフィクスチャのものだけを数えるための絞り込み条件。
const FIXTURES_DIR = path.resolve(__dirname, '../fixtures');
const IDLE_MCP_PATH = path.join(FIXTURES_DIR, 'idle-mcp/server.mjs');
const MCP_SERVERS_CONFIGURED = 2;
const MCP_FIXTURE_PGREP_FILTER = 'idle-mcp/server\\.mjs';
const MCP_DESCENDANT_WAIT_TIMEOUT_MS = 10_000;
const MCP_DESCENDANT_POLL_MS = 250;
const RSS_DROPPED_SAMPLE_RATIO_MAX = 0.2;
const OUTPUT_DIR = resolveOutputDir('baseline');

// Catastrophic-regression upper bounds. These are intentionally loose —
// tightening them is a deliberate one-line PR after a regression is
// observed. Numbers chosen per #4175 PR 1 plan.
//
// 日本語
// 壊滅的な性能劣化を検出するための上限値。意図的に緩くしてある。劣化が実際に観測された
// あとで、1 行の PR として意図的に厳しくする運用。値は #4175 PR 1 の計画書に従う。
const THRESH = {
  rss1SessionMaxMB: 500,
  rss10SessionsMaxMB: 5_000,
  promptP99MaxMs: 60_000,
  attachLatencyMaxMs: 1_000,
  // P1 baseline: pre-M2, MCP children grow ~linearly with session count.
  // We assert "not worse than 2× linear" so a regression that doubles
  // the per-session spawn count gets caught even before M2 lands.
  //
  // 日本語
  // P1 ベースライン: M2 以前は MCP 子プロセスがセッション数にほぼ比例して増える。
  // 「線形の 2 倍より悪くない」ことを検証するので、セッションごとの起動数が倍になるような
  // 劣化は M2 が入る前でも検出できる。
  mcpAmplificationFactor: 2,
};

// Snapshot accumulator — populated as each describe block runs, written
// in afterAll.
//
// 日本語
// スナップショットの蓄積先。各 describe ブロックの実行時に値が埋められ、afterAll で書き出される。
// 【補足】`rssScaling?:` のような `?` 付きプロパティは省略可能（undefined になり得る）。
// 該当テストがスキップ/未実行なら未設定のままで、Markdown 出力では 'not run' と表示される。
interface SnapshotShape {
  version: 1;
  capturedAt: string;
  gitCommit: string | null;
  platform: { os: string; arch: string; nodeVersion: string };
  /**
   * Notes about how to read this snapshot. Critical for cross-commit
   * comparison since some metrics' meaning changes as Wave 2/5 lands.
   *
   * 日本語
   * このスナップショットの読み方に関する注記。Wave 2/5 が入ると一部の指標の意味が
   * 変わるため、コミット間で比較する際に重要となる。
   */
  notes: string[];
  config: {
    promptIterations: number;
    rssSampleIntervalMs: number;
    rssSampleDurationMs: number;
    heavy: boolean;
  };
  rssScaling?: {
    session1MB: number;
    session5MB: number;
    session10MB: number;
    sampleCount: number;
    droppedSampleCount: number;
    growthPerSessionMB: number;
  };
  promptLatency?: {
    iterations: number;
    firstByteMs: Percentiles | null;
    totalMs: Percentiles | null;
    skipped: boolean;
    skipReason?: string;
  };
  attachLatency?: {
    session2Ms: number;
    session5Ms: number;
    thresholdMs: number;
  };
  mcpAmplification?: {
    mcpServersConfigured: number;
    childrenAt1Session: number;
    childrenAt3Sessions: number;
    childrenAt5Sessions: number;
    linearAmplification: boolean;
  };
  sseBackpressure?: {
    ringSize: number;
    maxQueuedDefault: number;
    evictionAtOverflow: boolean;
    replayUpToRing: boolean;
    heartbeatIntervalMs: number;
  };
}

const snapshot: SnapshotShape = {
  version: 1,
  capturedAt: new Date().toISOString(),
  gitCommit: gitHead(),
  platform: collectPlatformInfo(),
  notes: [
    'Daemon defaults to sessionScope: "single", so N successive ' +
      'createOrAttachSession calls against the same workspace return the ' +
      'same sessionId. RSS scaling and MCP amplification metrics here ' +
      'reflect "N attaches to one shared session", not "N distinct sessions".',
    'After Wave 2 PR 5 (per-request sessionScope override) lands, this ' +
      'harness will be updated to optionally pass sessionScope: "thread" ' +
      'so the same metrics expose per-session cost and surface the P1 ' +
      'MCP N×M amplification before M2 fixes it.',
  ],
  config: {
    promptIterations: PROMPT_ITERATIONS,
    rssSampleIntervalMs: RSS_SAMPLE_INTERVAL_MS,
    rssSampleDurationMs: RSS_SAMPLE_DURATION_MS,
    heavy: HEAVY,
  },
};

// 【補足】`value is Record<string, unknown>` は TypeScript の型ガード（type guard）。
// true を返した分岐では呼び出し側で value がその型として扱われる（Java の instanceof 後の
// キャストを関数に切り出したようなもの）。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

// 【補足】SSE イベントが「モデル応答テキストの断片（agent_message_chunk）」かどうかを判定する。
// プロンプト遅延計測で「最初のバイトが届いた時刻（first byte）」を取るために使う。
function isAgentMessageChunkEvent(ev: {
  type: string;
  data: unknown;
}): boolean {
  if (ev.type !== 'session_update' || !isRecord(ev.data)) return false;
  const update = ev.data['update'];
  return isRecord(update) && update['sessionUpdate'] === 'agent_message_chunk';
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

// 【補足】daemon の子孫プロセスを一定間隔でポーリングし、ACP 子プロセス（`qwen --acp`）が
// 1 つ以上かつ MCP 孫プロセスが指定数以上そろうまで待つ。MCP サーバーの起動は非同期なので、
// セッション作成直後に数えると取りこぼす。期限（10 秒）を過ぎたら最後の観測値を含めて例外を投げる。
async function waitForMcpGrandchildren(
  daemonPid: number,
  minMcpGrandchildren: number,
): Promise<DescendantCount> {
  const deadline = Date.now() + MCP_DESCENDANT_WAIT_TIMEOUT_MS;
  let last = countDescendants(daemonPid, {
    mcpFilter: MCP_FIXTURE_PGREP_FILTER,
  });

  while (Date.now() < deadline) {
    last = countDescendants(daemonPid, {
      mcpFilter: MCP_FIXTURE_PGREP_FILTER,
    });
    if (
      last.acpChildren.length >= 1 &&
      last.mcpGrandchildren.length >= minMcpGrandchildren
    ) {
      return last;
    }
    await sleep(MCP_DESCENDANT_POLL_MS);
  }

  throw new Error(
    `Timed out waiting for ${minMcpGrandchildren} MCP grandchildren ` +
      `under daemon ${daemonPid}; last acpChildren=` +
      `[${last.acpChildren.join(', ')}], mcpGrandchildren=` +
      `[${last.mcpGrandchildren.join(', ')}]`,
  );
}

// 【補足】同じワークスペースに対して createOrAttachSession を n 回順番に呼ぶ。
// daemon の既定 sessionScope は "single" なので、実際には同じ sessionId が返る
// （snapshot.notes の注記を参照）。
async function createNSessions(
  daemon: SpawnedDaemon,
  n: number,
): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const sess = await daemon.client.createOrAttachSession({
      workspaceCwd: daemon.workspaceCwd,
    });
    ids.push(sess.sessionId);
  }
  return ids;
}

// 【補足】指定セッション数での daemon のピーク RSS を計測する。手順:
// 1. 一時ワークスペースを作り daemon を起動
// 2. sessionCount 回セッションを作成/アタッチ
// 3. RSS_SAMPLE_DURATION_MS の間 `ps` で RSS を定期採取
// 4. 有効サンプルが 0 件、または取りこぼし率が 20% を超えたら計測失敗として例外
// 5. 最大値をピーク RSS として返す
// finally で daemon 停止と一時ディレクトリ削除を必ず行う（Java の try-finally と同じ）。
async function measureRssAtSessionCount(sessionCount: number): Promise<{
  peakRssMB: number;
  sampleCount: number;
  droppedSampleCount: number;
}> {
  const ws = makeTempWorkspace(`rss-${sessionCount}`);
  let daemon: SpawnedDaemon | undefined;
  try {
    daemon = await spawnDaemon({ workspaceCwd: ws });
    await createNSessions(daemon, sessionCount);
    const poller = startRssPolling(daemon.daemon.pid!, RSS_SAMPLE_INTERVAL_MS);
    await new Promise((r) => setTimeout(r, RSS_SAMPLE_DURATION_MS));
    poller.stop();
    if (poller.samples.length === 0) {
      throw new Error(
        `RSS polling produced no usable samples for ${sessionCount} sessions`,
      );
    }
    const sampleTotal = poller.samples.length + poller.droppedSamples;
    if (
      sampleTotal > 0 &&
      poller.droppedSamples / sampleTotal > RSS_DROPPED_SAMPLE_RATIO_MAX
    ) {
      throw new Error(
        `RSS polling dropped ${poller.droppedSamples}/${sampleTotal} ` +
          `samples for ${sessionCount} sessions`,
      );
    }
    const peakRssMB = poller.samples.reduce(
      (max, s) => Math.max(max, s.rssMB),
      0,
    );
    return {
      peakRssMB,
      sampleCount: poller.samples.length,
      droppedSampleCount: poller.droppedSamples,
    };
  } finally {
    if (daemon) await daemon.dispose();
    fs.rmSync(ws, { recursive: true, force: true });
  }
}

// 【補足】`(SKIP ? describe.skip : describe)(...)` は条件に応じてスイート全体をスキップする書き方。
// 関数を値として選んでから呼び出している。
(SKIP ? describe.skip : describe)(
  'daemon baseline harness (POSIX-only)',
  () => {
    // 【補足】1 / 5 / 10 セッションそれぞれで daemon を新規起動しピーク RSS を測る。
    // growthPerSessionMB は (10 セッション時 − 1 セッション時) / 9 を小数 1 桁に丸めた値。
    describe('RSS scaling', () => {
      it(
        'captures peak RSS at 1 / 5 / 10 sessions',
        async () => {
          const r1 = await measureRssAtSessionCount(1);
          const r5 = await measureRssAtSessionCount(5);
          const r10 = await measureRssAtSessionCount(10);

          snapshot.rssScaling = {
            session1MB: r1.peakRssMB,
            session5MB: r5.peakRssMB,
            session10MB: r10.peakRssMB,
            sampleCount: r1.sampleCount + r5.sampleCount + r10.sampleCount,
            droppedSampleCount:
              r1.droppedSampleCount +
              r5.droppedSampleCount +
              r10.droppedSampleCount,
            growthPerSessionMB:
              Math.round(((r10.peakRssMB - r1.peakRssMB) / 9) * 10) / 10,
          };

          // Catastrophic upper bounds only.
          // 壊滅的劣化の上限値のみを検証する。
          expect(r1.peakRssMB).toBeLessThan(THRESH.rss1SessionMaxMB);
          expect(r10.peakRssMB).toBeLessThan(THRESH.rss10SessionsMaxMB);
        },
        // Each session-count needs daemon spawn + N session creates +
        // RSS_SAMPLE_DURATION_MS sampling + dispose. ~3 × 15s budget per
        // count in heavy mode → 90s base; pad for slow CI.
        //
        // 日本語
        // 各セッション数ごとに daemon 起動 + N 回のセッション作成 + RSS_SAMPLE_DURATION_MS の採取
        // + 停止が必要。heavy モードでは 1 件あたり約 3 × 15 秒 → 基本 90 秒。遅い CI 向けに余裕を持たせる。
        // 【補足】vitest の it() の第 3 引数はテストのタイムアウト（ミリ秒）。
        HEAVY ? 600_000 : 180_000,
      );
    });

    // 【補足】同一ワークスペースへの 2 回目・5 回目のアタッチにかかる時間を測る。
    // 1 回目は ACP 子プロセス起動を含むため除外し、既存セッションへの再アタッチの速さが
    // 1 秒未満であることを検証する。
    describe('attach latency', () => {
      it('measures Nth same-workspace session attach time', async () => {
        const ws = makeTempWorkspace('attach');
        let daemon: SpawnedDaemon | undefined;
        try {
          daemon = await spawnDaemon({ workspaceCwd: ws });
          // Create session 1 to warm the channel.
          // 1 つ目のセッションを作ってチャネルを温めておく（初回起動コストを計測から外す）。
          await daemon.client.createOrAttachSession({ workspaceCwd: ws });

          const t2 = Date.now();
          await daemon.client.createOrAttachSession({ workspaceCwd: ws });
          const session2Ms = Date.now() - t2;

          // Skip ahead to session 5 attach to capture a "later" sample.
          // 5 回目のアタッチまで進め、「後のほう」のサンプルも取る。
          await daemon.client.createOrAttachSession({ workspaceCwd: ws });
          await daemon.client.createOrAttachSession({ workspaceCwd: ws });
          const t5 = Date.now();
          await daemon.client.createOrAttachSession({ workspaceCwd: ws });
          const session5Ms = Date.now() - t5;

          snapshot.attachLatency = {
            session2Ms,
            session5Ms,
            thresholdMs: THRESH.attachLatencyMaxMs,
          };

          expect(session2Ms).toBeLessThan(THRESH.attachLatencyMaxMs);
          expect(session5Ms).toBeLessThan(THRESH.attachLatencyMaxMs);
        } finally {
          if (daemon) await daemon.dispose();
          fs.rmSync(ws, { recursive: true, force: true });
        }
      }, 60_000);
    });

    // 【補足】MCP サーバーを 2 つ設定したワークスペースで、セッション数 1 → 3 → 5 と増やした
    // ときの MCP 孫プロセス数を数える。共有プール導入後は増えないはずだが、ここでは
    // 「線形の 2 倍を超えない」という緩い上限だけを検証し、実測値はスナップショットに残す。
    describe('MCP child amplification (P1 baseline)', () => {
      it('counts MCP grandchildren as session count grows', async () => {
        const ws = makeTempWorkspace('mcp');
        let daemon: SpawnedDaemon | undefined;
        try {
          const mcpServers = {
            idle1: { command: 'node', args: [IDLE_MCP_PATH] },
            idle2: { command: 'node', args: [IDLE_MCP_PATH] },
          };
          writeWorkspaceSettings(ws, { mcpServers });
          // Workspace-scoped servers are gated (#4615); pre-approve so the
          // daemon's acp child connects them instead of skipping as pending.
          // ワークスペース設定に書かれた MCP サーバーは承認ゲートがある（#4615）。事前承認して
          // おかないと daemon の acp 子プロセスは「保留中」として接続をスキップしてしまう。
          // 【補足】approveWorkspaceMcpServers は承認済み状態を作るための環境変数を返し、
          // それを spawnDaemon の env に渡している（_daemon-harness.ts 参照）。
          const env = approveWorkspaceMcpServers(ws, mcpServers);
          daemon = await spawnDaemon({ workspaceCwd: ws, env });

          await daemon.client.createOrAttachSession({ workspaceCwd: ws });
          const at1 = await waitForMcpGrandchildren(
            daemon.daemon.pid!,
            MCP_SERVERS_CONFIGURED,
          );

          await daemon.client.createOrAttachSession({ workspaceCwd: ws });
          await daemon.client.createOrAttachSession({ workspaceCwd: ws });
          const at3 = await waitForMcpGrandchildren(
            daemon.daemon.pid!,
            MCP_SERVERS_CONFIGURED,
          );

          await daemon.client.createOrAttachSession({ workspaceCwd: ws });
          await daemon.client.createOrAttachSession({ workspaceCwd: ws });
          const at5 = await waitForMcpGrandchildren(
            daemon.daemon.pid!,
            MCP_SERVERS_CONFIGURED,
          );

          const expectedMaxAt5 =
            MCP_SERVERS_CONFIGURED * 5 * THRESH.mcpAmplificationFactor;
          const linear =
            at5.mcpGrandchildren.length >= MCP_SERVERS_CONFIGURED * 5 * 0.5; // ≥50% of linear → confirmed amplification （線形の 50% 以上なら増幅ありと判定）

          snapshot.mcpAmplification = {
            mcpServersConfigured: MCP_SERVERS_CONFIGURED,
            childrenAt1Session: at1.mcpGrandchildren.length,
            childrenAt3Sessions: at3.mcpGrandchildren.length,
            childrenAt5Sessions: at5.mcpGrandchildren.length,
            linearAmplification: linear,
          };

          // Sanity: at least 1 ACP child should exist throughout.
          // 健全性チェック: ACP 子プロセスが常に 1 つ以上存在すること。
          expect(at1.acpChildren.length).toBeGreaterThanOrEqual(1);
          expect(at1.mcpGrandchildren.length).toBeGreaterThanOrEqual(
            MCP_SERVERS_CONFIGURED,
          );
          // Catastrophic bound: not worse than 2× linear.
          // 壊滅的劣化の上限: 線形の 2 倍より悪くないこと。
          expect(at5.mcpGrandchildren.length).toBeLessThanOrEqual(
            expectedMaxAt5,
          );
        } finally {
          if (daemon) await daemon.dispose();
          fs.rmSync(ws, { recursive: true, force: true });
        }
      }, 120_000);

      // PR 14b cross-check: validate the daemon's in-process MCP
      // accounting on `GET /workspace/mcp` against external `pgrep -P`
      // measurement.
      //
      // Architectural note (F2 workspace pool): the daemon hosts a
      // workspace-shared MCP transport pool (`QwenAgent.mcpPool`).
      // All sessions of a workspace share ONE transport per configured
      // server, so pgrep observes exactly `MCP_SERVERS_CONFIGURED`
      // grandchildren regardless of session count. (Pre-F2, bootstrap
      // + per-session Configs each ran their own `McpClientManager`,
      // and this test asserted the historical 2×N duplication.)
      // Pool accounting surfaces per server cell as `entryCount` /
      // `entrySummary`; the top-level `clientCount` field reflects the
      // workspace budget controller's reserved count — 0 when budgets
      // are off (this suite), NOT the live transport count.
      //
      // What this test validates:
      // 1. pgrep observes exactly N grandchildren after a session is
      //    created — encoded literally so a refactor that reintroduces
      //    per-session MCP children fails this assertion and forces a
      //    deliberate test update (same tripwire spirit as the pre-F2
      //    2×N assertion this replaces).
      // 2. Pool accounting is honest: per-server `entryCount` sums to
      //    the observed pgrep count (no amplification slack at idle —
      //    the fixtures are stdio-only).
      // 3. `clientCount` NEVER exceeds the observed pgrep count —
      //    the original "snapshot must never over-report" guard.
      //
      // Skip-gated like the parent describe (POSIX, non-sandbox).
      //
      // 日本語
      // PR 14b のクロスチェック: daemon 内部の MCP 集計（`GET /workspace/mcp`）を、外部からの
      // `pgrep -P` による実測と突き合わせて検証する。
      //
      // アーキテクチャ上の注記（F2 ワークスペースプール）: daemon はワークスペース共有の MCP
      // トランスポートプール（`QwenAgent.mcpPool`）を持つ。同じワークスペースの全セッションが
      // 設定済みサーバーごとに 1 本のトランスポートを共有するため、セッション数にかかわらず
      // pgrep で観測される孫プロセスはちょうど `MCP_SERVERS_CONFIGURED` 個になる。（F2 以前は
      // ブートストラップ用とセッションごとの Config がそれぞれ独自の `McpClientManager` を
      // 動かしており、このテストは過去の 2×N 重複を検証していた。）
      // プールの集計はサーバーごとのセルに `entryCount` / `entrySummary` として現れる。
      // トップレベルの `clientCount` はワークスペース予算コントローラーが予約した数を表し、
      // 予算機能が無効（このスイート）の場合は 0 になる。稼働中のトランスポート数ではない。
      //
      // このテストが検証すること:
      // 1. セッション作成後、pgrep がちょうど N 個の孫プロセスを観測すること。値を直接書いて
      //    あるので、セッションごとの MCP 子プロセスを復活させるリファクタはこのアサーションで
      //    失敗し、意図的なテスト更新を強制される（置き換え前の 2×N アサーションと同じ「仕掛け線」）。
      // 2. プールの集計が正直であること: サーバーごとの `entryCount` の合計が pgrep の観測数と
      //    一致する（アイドル時は増幅の余地はない。フィクスチャは stdio のみ）。
      // 3. `clientCount` が pgrep の観測数を決して超えないこと — 元々の「スナップショットは
      //    決して過大報告しない」ガード。
      //
      // 親の describe と同じスキップ条件（POSIX、非サンドボックス）。
      it('pool accounting matches external pgrep observation', async () => {
        const ws = makeTempWorkspace('mcp-counter');
        let daemon: SpawnedDaemon | undefined;
        try {
          const mcpServers = {
            idle1: { command: 'node', args: [IDLE_MCP_PATH] },
            idle2: { command: 'node', args: [IDLE_MCP_PATH] },
          };
          writeWorkspaceSettings(ws, { mcpServers });
          // Workspace-scoped servers are gated (#4615); pre-approve so the
          // daemon's acp child connects them instead of skipping as pending.
          // ワークスペース設定に書かれた MCP サーバーは承認ゲートがある（#4615）。事前承認して
          // おかないと daemon の acp 子プロセスは「保留中」として接続をスキップしてしまう。
          // 【補足】approveWorkspaceMcpServers は承認済み状態を作るための環境変数を返し、
          // それを spawnDaemon の env に渡している（_daemon-harness.ts 参照）。
          const env = approveWorkspaceMcpServers(ws, mcpServers);
          daemon = await spawnDaemon({ workspaceCwd: ws, env });
          await daemon.client.createOrAttachSession({ workspaceCwd: ws });

          // Wait until the OS sees the full pooled set
          // (`MCP_SERVERS_CONFIGURED` grandchildren — see the
          // architectural note above), then read the snapshot.
          // pgrep first to lock the comparison floor; snapshot
          // second so the daemon can't sneak in a new connect
          // between the two reads.
          //
          // 日本語
          // OS から見てプールの全プロセス（`MCP_SERVERS_CONFIGURED` 個の孫。上のアーキテクチャ
          // 注記参照）がそろうのを待ってからスナップショットを読む。先に pgrep で比較の下限を
          // 確定させ、次にスナップショットを読むことで、2 回の読み取りの間に daemon が新しい
          // 接続を紛れ込ませられないようにしている。
          const observed = await waitForMcpGrandchildren(
            daemon.daemon.pid!,
            MCP_SERVERS_CONFIGURED,
          );
          const snapshot = await daemon.client.workspaceMcp();

          // (1) One pooled transport per configured server — no
          // per-session amplification. If this fails with MORE
          // children, per-session MCP spawning has been reintroduced;
          // update the architectural note above deliberately.
          // (1) 設定済みサーバーごとにプールされたトランスポートが 1 本ずつで、セッションごとの
          // 増幅が無いこと。子プロセスが「多すぎて」失敗した場合はセッションごとの MCP 起動が
          // 復活しているので、上のアーキテクチャ注記を意図的に更新すること。
          expect(observed.mcpGrandchildren.length).toBe(MCP_SERVERS_CONFIGURED);
          // (2) Pool accounting is honest: entryCount sums to the
          // observed process count. Structural narrowing: the daemon
          // emits `entryCount` on pool-backed cells but the SDK's
          // `DaemonWorkspaceMcpServerStatus` doesn't carry the F2
          // pool fields yet.
          // (2) プール集計が正直であること: entryCount の合計が観測されたプロセス数と一致する。
          // 構造的な型の絞り込み（narrowing）を使っている: daemon はプール由来のセルに
          // `entryCount` を出力するが、SDK の `DaemonWorkspaceMcpServerStatus` 型にはまだ
          // F2 のプール用フィールドが無いため。
          // 【補足】`server as { entryCount?: number }` は型アサーション（Java のキャストに近いが
          // 実行時チェックは無い）。フィールドが無ければ `?? 0` で 0 として合計する。
          const pooledEntries = snapshot.servers.reduce(
            (sum, server) =>
              sum + ((server as { entryCount?: number }).entryCount ?? 0),
            0,
          );
          expect(pooledEntries).toBe(observed.mcpGrandchildren.length);
          // (3) Snapshot never over-reports OS reality.
          // (3) スナップショットが OS の実態を過大報告しないこと。
          expect(snapshot.clientCount).toBeLessThanOrEqual(
            observed.mcpGrandchildren.length,
          );
        } finally {
          if (daemon) await daemon.dispose();
          fs.rmSync(ws, { recursive: true, force: true });
        }
      }, 120_000);
    });

    describe('SSE backpressure (unit)', () => {
      // Note: EventBus is the daemon's per-session fan-out primitive. It
      // doesn't take a sessionId in publish/subscribe — the bus instance
      // itself is per-session, owned upstream. We use it directly here for
      // deterministic backpressure invariants without needing a live HTTP
      // round-trip; pattern matches `packages/acp-bridge/src/eventBus.test.ts`.
      //
      // 日本語
      // 注: EventBus は daemon のセッション単位のイベント配信（fan-out）部品。publish/subscribe に
      // sessionId は渡さない — バスのインスタンス自体がセッションごとで、上位で所有されている。
      // ここでは HTTP の往復を伴わずに背圧の不変条件を決定的に検証するため、直接使っている。
      // 書き方は `packages/acp-bridge/src/eventBus.test.ts` に合わせている。
      // 【補足】このブロックは daemon を起動しないユニットレベルの検証。
      it('overflow at maxQueued boundary fires client_evicted', async () => {
        const bus = new EventBus();
        const ac = new AbortController();
        // Per-subscriber queue cap is set on subscribe(), not on bus
        // construction (matches the existing eventBus.test.ts:103 pattern).
        // 購読者ごとのキュー上限はバス生成時ではなく subscribe() で指定する
        // （既存の eventBus.test.ts:103 のパターンと同じ）。
        // 【補足】subscribe() は非同期イテレーター（AsyncIterable）を返し、`for await` で
        // イベントを順に取り出せる。AbortController の signal を abort すると購読が終わる。
        const iter = bus.subscribe({ maxQueued: 2, signal: ac.signal });

        // Publish 3 events into a 2-deep queue:
        //   - event 2 fills the queue to 100% (above the 75% warn threshold),
        //     so the bus force-pushes a `slow_client_warning` synthetic frame.
        //   - event 3 trips the eviction path → terminal `client_evicted` frame.
        // Resulting order: tick(1), tick(2), slow_client_warning, client_evicted.
        //
        // 日本語
        // 深さ 2 のキューに 3 件のイベントを publish する:
        //   - 2 件目でキューが 100% 埋まる（警告しきい値 75% を超える）ので、バスは合成フレーム
        //     `slow_client_warning` を強制的に積む。
        //   - 3 件目で追い出し（eviction）処理が走り、終端フレーム `client_evicted` が積まれる。
        // 結果の順序: tick(1), tick(2), slow_client_warning, client_evicted。
        // 【補足】client_evicted で購読は終了するため、下の for await ループは 4 件で抜ける。
        bus.publish({ type: 'tick', data: { i: 1 } });
        bus.publish({ type: 'tick', data: { i: 2 } });
        bus.publish({ type: 'tick', data: { i: 3 } });

        const collected: BridgeEventLike[] = [];
        for await (const ev of iter) {
          collected.push({ type: ev.type });
        }
        ac.abort();

        expect(collected).toHaveLength(4);
        expect(collected[2]!.type).toBe('slow_client_warning');
        expect(collected[3]!.type).toBe('client_evicted');
        // 【補足】以下の値は計測値ではなく、daemon の既定設定（リングバッファ 4000 件、
        // 購読者キュー上限 256、ハートビート 15 秒）を参考値としてスナップショットに記録している。
        snapshot.sseBackpressure = {
          ringSize: 4_000,
          maxQueuedDefault: 256,
          evictionAtOverflow: true,
          replayUpToRing: true,
          heartbeatIntervalMs: 15_000,
        };
      });

      it('replay across reconnect honors lastEventId up to ring size', async () => {
        // 【補足】SSE 再接続時に `Last-Event-ID` 相当の値を渡すと、それより後のイベントが
        // リングバッファから再送（replay）されることを検証する。
        const bus = new EventBus();
        // Publish 5 events.
        // イベントを 5 件 publish する。
        for (let i = 1; i <= 5; i++) {
          bus.publish({ type: 'tick', data: { i } });
        }
        // Subscribe with lastEventId=2 → should replay events 3..5.
        // lastEventId=2 で購読 → イベント 3〜5 が再送されるはず。
        const ac = new AbortController();
        const iter = bus.subscribe({ lastEventId: 2, signal: ac.signal });
        const replayed: number[] = [];
        for await (const ev of iter) {
          const data = ev.data as { i: number };
          replayed.push(data.i);
          if (replayed.length >= 3) break;
        }
        ac.abort();
        expect(replayed).toEqual([3, 4, 5]);
      });
    });

    // 【補足】実モデルに短いプロンプトを PROMPT_ITERATIONS 回送り、最初の応答断片が届くまでの
    // 時間（first byte）と prompt() 完了までの時間（total）の p50/p99 を測る。
    // 実 API キーが無い等で SKIP_PROMPT_LATENCY が true の場合は、代わりに下の
    // 'prompt latency skipped' テストがスキップ理由をスナップショットに記録する。
    describe('prompt latency', () => {
      it.skipIf(SKIP_PROMPT_LATENCY)(
        `p50 / p99 over ${PROMPT_ITERATIONS} prompts`,
        async () => {
          const ws = makeTempWorkspace('prompt');
          let daemon: SpawnedDaemon | undefined;
          try {
            daemon = await spawnDaemon({ workspaceCwd: ws });
            const sess = await daemon.client.createOrAttachSession({
              workspaceCwd: ws,
            });
            const firstByteMs: number[] = [];
            const totalMs: number[] = [];

            for (let i = 0; i < PROMPT_ITERATIONS; i++) {
              const t0 = Date.now();
              // Subscribe to events for first-byte timing; promptly cancel
              // when we see the first model response chunk.
              // 最初のバイトの時刻を取るためにイベントを購読し、モデル応答の最初の断片を
              // 受け取ったらすぐに購読をやめる。
              // 【補足】firstByteP は即時実行の async 関数で作った Promise。購読ループを
              // prompt() の送信と「並行して」走らせるため、await せずに保持しておく。
              // prompt() 完了後に ac.abort() で購読を止め、AbortError は正常終了として握りつぶす。
              const ac = new AbortController();
              const iter = daemon.client.subscribeEvents(sess.sessionId, {
                signal: ac.signal,
              });
              const firstByteP = (async (): Promise<number | null> => {
                try {
                  for await (const ev of iter) {
                    if (isAgentMessageChunkEvent(ev)) {
                      return Date.now();
                    }
                  }
                } catch (err) {
                  if (!isAbortError(err)) {
                    throw err;
                  }
                }
                return null;
              })();

              let promptError: unknown;
              let tEnd = Date.now();
              try {
                await daemon.client.prompt(sess.sessionId, {
                  prompt: [
                    { type: 'text', text: 'reply with the single word ok' },
                  ],
                });
                tEnd = Date.now();
              } catch (err) {
                promptError = err;
                tEnd = Date.now();
              } finally {
                ac.abort();
              }
              const tFirstByte = await firstByteP;
              if (promptError) throw promptError;
              if (tFirstByte === null) {
                throw new Error(
                  'Prompt latency probe completed without an ' +
                    'agent_message_chunk session_update event',
                );
              }

              firstByteMs.push(tFirstByte - t0);
              totalMs.push(tEnd - t0);
            }

            snapshot.promptLatency = {
              iterations: PROMPT_ITERATIONS,
              firstByteMs: percentiles(firstByteMs),
              totalMs: percentiles(totalMs),
              skipped: false,
            };

            expect(snapshot.promptLatency.totalMs!.p99).toBeLessThan(
              THRESH.promptP99MaxMs,
            );
          } finally {
            if (daemon) await daemon.dispose();
            fs.rmSync(ws, { recursive: true, force: true });
          }
        },
        HEAVY ? 30 * 60_000 : 10 * 60_000,
      );

      if (SKIP_PROMPT_LATENCY) {
        it('prompt latency skipped', () => {
          snapshot.promptLatency = {
            iterations: 0,
            firstByteMs: null,
            totalMs: null,
            skipped: true,
            skipReason: promptLatencySkipReason(process.env, PROMPT_ITERATIONS),
          };
          // Mark via a no-op assertion so the suite still appears in output.
          // 何もしないアサーションで印を付け、スイートが出力に表示されるようにする。
          expect(true).toBe(true);
        });
      }
    });

    // 【補足】全テスト終了後に、蓄積したスナップショットを JSON と Markdown で
    // OUTPUT_DIR に書き出す（_daemon-perf-report.ts の writeSnapshotArtifacts）。
    afterAll(() => {
      if (SKIP) return;
      writeSnapshotArtifacts(
        OUTPUT_DIR,
        'perf-baseline',
        snapshot,
        renderMarkdown(snapshot),
        'baseline',
      );
    });
  },
);

// 【補足】スナップショットを人が読める Markdown レポートに整形する。未実行の項目は 'not run'。
function renderMarkdown(s: SnapshotShape): string {
  const fmt = formatPercentiles;
  return [
    `# qwen serve daemon — perf baseline`,
    ``,
    `Captured: ${s.capturedAt}`,
    `Git: ${s.gitCommit ?? 'unknown'}`,
    `Platform: ${s.platform.os}/${s.platform.arch} node=${s.platform.nodeVersion}`,
    `Heavy mode: ${s.config.heavy}`,
    ``,
    `## RSS scaling`,
    s.rssScaling
      ? `- 1 session: ${s.rssScaling.session1MB} MB\n- 5 sessions: ${s.rssScaling.session5MB} MB\n- 10 sessions: ${s.rssScaling.session10MB} MB\n- RSS samples: ${s.rssScaling.sampleCount} (${s.rssScaling.droppedSampleCount} dropped)\n- growth/session: ${s.rssScaling.growthPerSessionMB} MB`
      : 'not run',
    ``,
    `## Attach latency`,
    s.attachLatency
      ? `- session 2 attach: ${s.attachLatency.session2Ms} ms\n- session 5 attach: ${s.attachLatency.session5Ms} ms`
      : 'not run',
    ``,
    `## MCP amplification (P1 baseline)`,
    s.mcpAmplification
      ? `- MCP servers configured: ${s.mcpAmplification.mcpServersConfigured}\n- children at 1 session: ${s.mcpAmplification.childrenAt1Session}\n- children at 3 sessions: ${s.mcpAmplification.childrenAt3Sessions}\n- children at 5 sessions: ${s.mcpAmplification.childrenAt5Sessions}\n- linear amplification observed: ${s.mcpAmplification.linearAmplification}`
      : 'not run',
    ``,
    `## Prompt latency`,
    s.promptLatency
      ? s.promptLatency.skipped
        ? `skipped (${s.promptLatency.skipReason})`
        : `- iterations: ${s.promptLatency.iterations}\n- first-byte (ms): ${fmt(s.promptLatency.firstByteMs)}\n- total (ms): ${fmt(s.promptLatency.totalMs)}`
      : 'not run',
    ``,
    `## SSE backpressure (unit-level invariants)`,
    s.sseBackpressure
      ? `- ring size: ${s.sseBackpressure.ringSize}\n- max queued (default): ${s.sseBackpressure.maxQueuedDefault}\n- eviction at overflow: ${s.sseBackpressure.evictionAtOverflow}\n- replay up to ring: ${s.sseBackpressure.replayUpToRing}\n- heartbeat interval (ms): ${s.sseBackpressure.heartbeatIntervalMs}`
      : 'not run',
    ``,
  ].join('\n');
}
