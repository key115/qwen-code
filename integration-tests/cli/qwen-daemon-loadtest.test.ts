/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Daemon connection stress test — mock ACP, POSIX-only.
 *
 * Exercises the daemon's HTTP/SSE surface under concurrent session load
 * using a mock ACP child (fixtures/mock-acp-child/agent.mjs) that
 * responds in ~100ms without hitting a real model. This validates
 * daemon/bridge overhead, session lifecycle, SSE eviction, and crash
 * recovery — NOT real model latency or tool execution.
 *
 * Gated by QWEN_LOADTEST_ENABLED=1. Run via:
 *   QWEN_LOADTEST_ENABLED=1 npx vitest run \
 *     --config integration-tests/vitest.loadtest.config.ts \
 *     -- qwen-daemon-loadtest
 *
 * 日本語
 * daemon 接続のストレステスト — モック ACP 使用、POSIX 専用。
 *
 * 実モデルを呼ばず約 100ms で応答するモック ACP 子プロセス
 * （fixtures/mock-acp-child/agent.mjs）を使い、同時セッション負荷の下で daemon の
 * HTTP/SSE インターフェースを動かす。検証対象は daemon/ブリッジのオーバーヘッド、
 * セッションのライフサイクル、SSE の追い出し（eviction）、クラッシュからの復旧であり、
 * 実モデルの遅延やツール実行ではない。
 *
 * QWEN_LOADTEST_ENABLED=1 のときだけ実行される。実行方法は上記コマンドのとおり。
 *
 * 【補足】このファイルの役割: `qwen serve`（daemon）を _daemon-harness.ts の spawnDaemon() で
 * 起動し、環境変数 QWEN_CLI_ENTRY でセッションごとの ACP 子プロセスを本物の CLI から
 * モックエージェントへ差し替える（daemon 側は packages/acp-bridge/src/spawnChannel.ts で
 * QWEN_CLI_ENTRY を参照して子プロセスを起動する）。
 * 5 つのシナリオ（高速ライフサイクル、SSE 低速消費者の追い出し、Last-Event-ID 再接続、
 * ACP 子プロセスのクラッシュ復旧、同時バースト）を順に実行し、各結果を snapshot に集めて、
 * 最後に _daemon-perf-report.ts の writeSnapshotArtifacts() で JSON と Markdown のレポートを出力する。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { afterAll, afterEach, describe, expect, it } from 'vitest';

import {
  spawnDaemon,
  percentiles,
  consumeSseEvents,
  gitHead,
  makeTempWorkspace,
  sleep,
  type SpawnedDaemon,
  type ScenarioResult,
} from './_daemon-harness.js';
import {
  resolveOutputDir,
  formatPercentiles,
  writeSnapshotArtifacts,
  collectPlatformInfo,
} from './_daemon-perf-report.js';

// 【補足】ESM には CommonJS の __dirname が無いため、import.meta.url から自前で求める。
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Skip logic
// ---------------------------------------------------------------------------
// スキップ判定
// 【補足】明示的に有効化されていない、Windows（ps/pgrep が無い）、
// またはサンドボックス（docker/podman 等）内で実行中の場合はスイート全体をスキップする。

const SKIP =
  process.env['QWEN_LOADTEST_ENABLED'] !== '1' ||
  process.platform === 'win32' ||
  Boolean(
    process.env['QWEN_SANDBOX'] &&
      process.env['QWEN_SANDBOX']!.toLowerCase() !== 'false',
  );

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
// 設定
// 【補足】OUTPUT_DIR は INTEGRATION_TEST_FILE_DIR があればそれ、無ければ
// .integration-tests/loadtest-<時刻> になる。LIFECYCLE_CYCLES はシナリオ 1 の繰り返し回数、
// BURST_SESSIONS はシナリオ 5 の同時セッション数、MAX_SESSIONS は daemon の --max-sessions 上限。

const MOCK_AGENT_PATH = path.resolve(
  __dirname,
  '../fixtures/mock-acp-child/agent.mjs',
);
const OUTPUT_DIR = resolveOutputDir('loadtest');

const LIFECYCLE_CYCLES = 20;
const BURST_SESSIONS = 10;
const MAX_SESSIONS = 50;

// ---------------------------------------------------------------------------
// Snapshot
// ---------------------------------------------------------------------------
// スナップショット
// 【補足】実行環境（git コミット、OS/アーキテクチャ、Node バージョン）と各シナリオの結果を
// 1 つのオブジェクトに集め、afterAll でレポートとして書き出す。
// `ReturnType<typeof collectPlatformInfo>` は関数の戻り値型を型レベルで取り出す TypeScript の
// ユーティリティ型（Java には無い仕組み。型定義を重複させずに済む）。

interface LoadtestSnapshot {
  version: 1;
  capturedAt: string;
  gitCommit: string | null;
  platform: ReturnType<typeof collectPlatformInfo>;
  scenarios: ScenarioResult[];
}

const snapshot: LoadtestSnapshot = {
  version: 1,
  capturedAt: new Date().toISOString(),
  gitCommit: gitHead(),
  platform: collectPlatformInfo(),
  scenarios: [],
};

// ---------------------------------------------------------------------------
// Process leak safety net
// ---------------------------------------------------------------------------
// プロセスリーク防止の安全網
// 【補足】テストランナーのプロセスが（タイムアウトや異常終了などで）終了する際に、
// まだ動いている daemon が残っていれば SIGKILL で強制終了する。daemon が孤児プロセスとして
// 残り続けるのを防ぐための最後の保険。exitCode === null は「まだ終了していない」を意味する。
// 'exit' イベントのハンドラ内では同期処理しかできないため、kill だけを行う。

let activeDaemon: SpawnedDaemon | null = null;

process.on('exit', () => {
  if (activeDaemon?.daemon.exitCode === null) {
    try {
      activeDaemon.daemon.kill('SIGKILL');
    } catch {
      /* already gone */
      /* すでに終了している */
    }
  }
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
// ヘルパー

// 【補足】daemon に渡す環境変数を組み立てる。QWEN_CLI_ENTRY で ACP 子プロセスを
// モックエージェントに差し替え、MOCK_ACP_* でその振る舞いを指定する
// （mode: echo / reject / crash-on-prompt / hang、プロンプトごとの遅延 100ms、
// プロンプトごとに 3 個のテキストチャンクを送出）。
function mockDaemonEnv(mode = 'echo'): Record<string, string> {
  return {
    QWEN_CLI_ENTRY: MOCK_AGENT_PATH,
    MOCK_ACP_MODE: mode,
    MOCK_ACP_PROMPT_DELAY_MS: '100',
    MOCK_ACP_EMIT_CHUNKS: '3',
  };
}

// 【補足】一時ワークスペースを作って daemon を起動し、コールバック fn を実行した後、
// 成功・失敗にかかわらず daemon の停止とワークスペースの削除を行う（try/finally による後始末）。
// 処理の流れ:
// 1. makeTempWorkspace() で一時ディレクトリを作り、spawnDaemon() で daemon を起動する
// 2. skipWarmup でなければ、ウォームアップ用セッションを作り 1 回プロンプトを送る
//    （初回の ACP 子プロセス起動コストを計測から除外するため）
// 3. fn を実行。例外時は daemon の stdout/stderr を出力して原因調査を助け、例外を再送出する
// 4. finally で dispose() → 100ms 待機 → ワークスペース削除
//    （待機は子プロセスがファイルを握ったまま削除しようとする競合を避けるため【推測】）
async function withDaemon(
  opts: {
    mode?: string;
    label: string;
    extraArgs?: string[];
    skipWarmup?: boolean;
  },
  fn: (d: SpawnedDaemon, ws: string) => Promise<void>,
): Promise<void> {
  const ws = makeTempWorkspace(opts.label);
  let d: SpawnedDaemon | undefined;
  try {
    d = await spawnDaemon({
      workspaceCwd: ws,
      extraArgs: [
        '--max-sessions',
        String(MAX_SESSIONS),
        ...(opts.extraArgs ?? []),
      ],
      env: mockDaemonEnv(opts.mode ?? 'echo'),
    });
    activeDaemon = d;

    if (!opts.skipWarmup) {
      const anchor = await d.client.createOrAttachSession({
        sessionScope: 'thread',
      });
      await d.client.prompt(anchor.sessionId, {
        prompt: [{ type: 'text', text: 'warmup' }],
      });
    }

    await fn(d, ws);
  } catch (err) {
    if (d) {
      console.error(
        `[loadtest:${opts.label}] stdout:\n${d.stdoutBuf.value}\nstderr:\n${d.stderrBuf.value}`,
      );
    }
    throw err;
  } finally {
    if (d) {
      await d.dispose();
      activeDaemon = null;
    }
    await sleep(100);
    fs.rmSync(ws, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
// テスト本体
// 【補足】`(SKIP ? describe.skip : describe).sequential(...)` は、スキップ条件に応じて
// describe 関数自体を切り替え、さらに `.sequential` で各テストを直列実行させる書き方。
// 負荷計測が互いに干渉しないよう並列実行を避け、`retry: 0` で失敗時の自動再試行も無効にしている
// （再試行で偶然通ると性能劣化を見逃すため）。

(SKIP ? describe.skip : describe).sequential(
  'daemon connection stress test (mock ACP, POSIX-only)',
  { retry: 0 },
  () => {
    // 【補足】各テスト後、withDaemon の後始末が何らかの理由で走らず daemon が残っていた
    // 場合に SIGTERM を送る保険。
    afterEach(() => {
      if (activeDaemon?.daemon.exitCode === null) {
        try {
          activeDaemon.daemon.kill('SIGTERM');
        } catch {
          /* already gone */
          /* すでに終了している */
        }
        activeDaemon = null;
      }
    });

    // Scenario 1: rapid lifecycle
    // シナリオ 1: 高速なライフサイクル
    // 【補足】「セッション作成 → プロンプト → クローズ」を LIFECYCLE_CYCLES 回直列に繰り返し、
    // 1 サイクルの所要時間の p99 が 30 秒未満であることを検証する。セッションの生成・破棄を
    // 繰り返しても遅延が悪化しない（リソースリークや後始末の詰まりが無い）ことを確認する目的。
    // 結果は合否にかかわらず finally で snapshot に記録する（失敗時もレポートに残すため）。
    it('rapid lifecycle: create-prompt-close cycles', async () => {
      const t0 = performance.now();
      const latencies: number[] = [];

      await withDaemon({ label: 'lifecycle' }, async (d) => {
        for (let i = 0; i < LIFECYCLE_CYCLES; i++) {
          const t = performance.now();
          const session = await d.client.createOrAttachSession({
            sessionScope: 'thread',
          });
          await d.client.prompt(session.sessionId, {
            prompt: [{ type: 'text', text: `cycle-${i}` }],
          });
          await d.client.closeSession(session.sessionId);
          latencies.push(performance.now() - t);
        }
      });

      const stats = percentiles(latencies);
      let status: 'passed' | 'failed' = 'passed';
      try {
        expect(stats.p99).toBeLessThan(30_000);
      } catch (err) {
        status = 'failed';
        throw err;
      } finally {
        snapshot.scenarios.push({
          name: 'rapid-lifecycle',
          status,
          durationMs: performance.now() - t0,
          metrics: { cycles: LIFECYCLE_CYCLES, ...stats },
        });
      }
    }, 120_000);

    // Scenario 2: SSE slow consumer triggers eviction
    // シナリオ 2: SSE の低速消費者が追い出し（eviction）を引き起こすこと
    // 【補足】イベントを 200ms ごとにしか処理しない遅い SSE 購読者を作り、その間に大量の
    // プロンプトを送ってキューを溢れさせる。daemon が遅い購読者を切断（client_evicted）し、
    // 他のクライアントやメモリを守るバックプレッシャー制御が HTTP 経由でも働くことを検証する。
    // --event-ring-size 32 はセッションのイベントリングバッファを小さくする daemon 起動オプション。
    it('SSE slow consumer triggers eviction through HTTP', async () => {
      const t0 = performance.now();
      let evicted = false;
      let received = 0;

      await withDaemon(
        { label: 'sse-eviction', extraArgs: ['--event-ring-size', '32'] },
        async (d) => {
          const session = await d.client.createOrAttachSession({
            sessionScope: 'thread',
          });

          // Start a slow SSE consumer with a small queue (16 = daemon
          // minimum) so eviction triggers before the 60s timeout.
          //
          // 日本語
          // 60 秒のタイムアウトより前に追い出しが起きるよう、小さなキュー（16 は daemon の
          // 最小値）を持つ低速な SSE 消費者を開始する。
          // 【補足】ここでは await せず Promise を保持しておき、下でプロンプトを送り続けながら
          // 並行して消費させる（非同期処理を並走させる典型的な書き方）。
          const consumePromise = consumeSseEvents(d.client, session.sessionId, {
            consumerDelayMs: 200,
            timeoutMs: 60_000,
            subscribe: { maxQueued: 16 },
          });

          // Fire rapid prompts to overwhelm the slow consumer's queue
          // 低速消費者のキューを溢れさせるため、プロンプトを立て続けに送る。
          // 【補足】途中でプロンプトが失敗したら（セッション側の異常など）送信を打ち切る。
          const promptCount = 20;
          for (let i = 0; i < promptCount; i++) {
            try {
              await d.client.prompt(session.sessionId, {
                prompt: [{ type: 'text', text: `flood-${i}` }],
              });
            } catch {
              break;
            }
          }

          const result = await consumePromise;
          evicted = result.evictionReason !== undefined;
          received = result.received;

          await d.client.closeSession(session.sessionId);
        },
      );

      let status: 'passed' | 'failed' = 'passed';
      try {
        expect(received).toBeGreaterThan(0);
        expect(evicted).toBe(true);
      } catch (err) {
        status = 'failed';
        throw err;
      } finally {
        snapshot.scenarios.push({
          name: 'sse-slow-consumer-eviction',
          status,
          durationMs: performance.now() - t0,
          metrics: { evicted, received },
        });
      }
    }, 120_000);

    // Scenario 3: Last-Event-ID reconnect under concurrent load
    // シナリオ 3: 負荷下での Last-Event-ID による再接続
    // 【補足】SSE の Last-Event-ID は「最後に受け取ったイベント ID」をサーバーに伝え、
    // それ以降のイベントだけを再送してもらう仕組み。接続が切れたクライアントが取りこぼし無く
    // 再開できることを検証する。
    // 【注意: 実装との差異】テスト名は "under concurrent load" だが、実装は単一セッションで
    // プロンプトを直列に送っているだけで、並行負荷はかけていない。
    it('Last-Event-ID reconnect under concurrent load', async () => {
      const t0 = performance.now();
      let reconnectReceived = 0;

      await withDaemon({ label: 'reconnect' }, async (d) => {
        const session = await d.client.createOrAttachSession({
          sessionScope: 'thread',
        });

        // Fire a prompt so the session has events in its ring buffer.
        // セッションのリングバッファにイベントが溜まるよう、プロンプトを 1 回送る。
        await d.client.prompt(session.sessionId, {
          prompt: [{ type: 'text', text: 'seed-events' }],
        });

        // Replay from the beginning to collect seeded events.
        // 先頭から再生（lastEventId: 0）して、溜めたイベントを収集する。
        const initial = await consumeSseEvents(d.client, session.sessionId, {
          maxEvents: 3,
          timeoutMs: 10_000,
          subscribe: { lastEventId: 0 },
        });

        // Fire another prompt to push more events into the ring.
        // もう 1 回プロンプトを送り、リングにさらにイベントを積む。
        await d.client.prompt(session.sessionId, {
          prompt: [{ type: 'text', text: 'generate-more' }],
        });

        // Reconnect with the actual last event id from the initial batch.
        // 最初のバッチで実際に受け取った最後のイベント ID を指定して再接続する。
        // 【補足】再接続で 1 件以上受け取れれば、その ID 以降のイベントが再送されたことになる。
        if (initial.lastSeenId !== undefined) {
          const reconnect = await consumeSseEvents(
            d.client,
            session.sessionId,
            {
              maxEvents: 5,
              timeoutMs: 10_000,
              subscribe: { lastEventId: initial.lastSeenId },
            },
          );
          reconnectReceived = reconnect.received;
        }

        await d.client.closeSession(session.sessionId);
      });

      let status: 'passed' | 'failed' = 'passed';
      try {
        expect(reconnectReceived).toBeGreaterThan(0);
      } catch (err) {
        status = 'failed';
        throw err;
      } finally {
        snapshot.scenarios.push({
          name: 'last-event-id-reconnect',
          status,
          durationMs: performance.now() - t0,
          metrics: { reconnectReceived },
        });
      }
    }, 120_000);

    // Scenario 4: ACP child crash → session error recovery
    // シナリオ 4: ACP 子プロセスのクラッシュ → セッションエラーからの復旧
    // 【補足】モックを crash-on-prompt モードで起動し、プロンプト送信時に ACP 子プロセスを
    // 異常終了させる。(1) プロンプトがエラーとして呼び出し側に返ること、(2) その後 daemon 自体は
    // 生き残り、health チェックと新規セッション作成に応答できることを検証する。
    // 子プロセス 1 つの障害で daemon 全体が落ちないことの確認。ウォームアップのプロンプトでも
    // クラッシュしてしまうため skipWarmup: true にしている。
    it('ACP child crash → session error recovery', async () => {
      const t0 = performance.now();
      let crashDetected = false;
      let recoverySucceeded = false;

      await withDaemon(
        { label: 'crash-recovery', mode: 'crash-on-prompt', skipWarmup: true },
        async (d) => {
          const session = await d.client.createOrAttachSession({
            sessionScope: 'thread',
          });

          try {
            await d.client.prompt(session.sessionId, {
              prompt: [{ type: 'text', text: 'trigger-crash' }],
            });
          } catch {
            crashDetected = true;
          }

          // Poll for daemon recovery, then verify it can serve new work.
          // daemon の復旧を（最大 5 秒間、200ms 間隔で）ポーリングし、その後新しい処理を
          // 受け付けられることを確認する。
          const deadline = Date.now() + 5_000;
          while (Date.now() < deadline) {
            try {
              await d.client.health();
              const recoverySession = await d.client.createOrAttachSession({
                sessionScope: 'thread',
              });
              recoverySucceeded = recoverySession.sessionId !== undefined;
              break;
            } catch {
              await sleep(200);
            }
          }
        },
      );

      let status: 'passed' | 'failed' = 'passed';
      try {
        expect(crashDetected).toBe(true);
        expect(recoverySucceeded).toBe(true);
      } catch (err) {
        status = 'failed';
        throw err;
      } finally {
        snapshot.scenarios.push({
          name: 'acp-crash-recovery',
          status,
          durationMs: performance.now() - t0,
          metrics: { crashDetected, recoverySucceeded },
        });
      }
    }, 90_000);

    // Scenario 5: burst concurrent sessions
    // シナリオ 5: セッションの同時バースト
    // 【補足】BURST_SESSIONS 個の「作成 → プロンプト → クローズ」を同時に開始する。
    // Promise.allSettled は（Promise.all と違い）1 つが失敗しても全件の完了を待ち、
    // 各結果を fulfilled / rejected として返すので、成功数・失敗数を数えられる。
    // 失敗 0 件かつ p99 が 60 秒未満であることを検証する。
    it('burst: concurrent sessions with mock prompts', async () => {
      const t0 = performance.now();
      const latencies: number[] = [];
      let successCount = 0;
      let failureCount = 0;

      await withDaemon({ label: 'burst' }, async (d) => {
        const results = await Promise.allSettled(
          Array.from({ length: BURST_SESSIONS }, async (_, i) => {
            const t = performance.now();
            const session = await d.client.createOrAttachSession({
              sessionScope: 'thread',
            });
            await d.client.prompt(session.sessionId, {
              prompt: [{ type: 'text', text: `burst-${i}` }],
            });
            await d.client.closeSession(session.sessionId);
            return performance.now() - t;
          }),
        );

        for (const r of results) {
          if (r.status === 'fulfilled') {
            successCount++;
            latencies.push(r.value);
          } else {
            failureCount++;
          }
        }
      });

      const stats = percentiles(latencies);
      let status: 'passed' | 'failed' = 'passed';
      try {
        expect(failureCount).toBe(0);
        expect(stats.p99).toBeLessThan(60_000);
      } catch (err) {
        status = 'failed';
        throw err;
      } finally {
        snapshot.scenarios.push({
          name: 'burst-concurrent',
          status,
          durationMs: performance.now() - t0,
          metrics: {
            burstSize: BURST_SESSIONS,
            successCount,
            failureCount,
            ...stats,
          },
        });
      }
    }, 120_000);

    // Report
    // レポート出力
    // 【補足】全シナリオ終了後、snapshot を JSON と Markdown（renderMarkdown）で OUTPUT_DIR に書き出す。
    afterAll(() => {
      if (SKIP) return;
      writeSnapshotArtifacts(
        OUTPUT_DIR,
        'loadtest-report',
        snapshot,
        renderMarkdown(snapshot),
        'loadtest',
      );
    });
  },
);

// ---------------------------------------------------------------------------
// Markdown renderer
// ---------------------------------------------------------------------------
// Markdown レンダラー
// 【補足】snapshot を人が読む Markdown レポートに変換する。各シナリオについて状態・所要時間・
// エラーを出し、metrics にパーセンタイル（p50 等）が含まれていれば 1 行の Latency にまとめ、
// それ以外のメトリクスは `- キー: 値` で列挙する。
// 関数宣言は巻き上げ（hoisting）されるので、定義より前の afterAll から呼んでも問題ない。

function renderMarkdown(s: LoadtestSnapshot): string {
  const lines = [
    `# qwen serve daemon — connection stress test report`,
    ``,
    `Captured: ${s.capturedAt}`,
    `Git: ${s.gitCommit ?? 'unknown'}`,
    `Platform: ${s.platform.os}/${s.platform.arch} node=${s.platform.nodeVersion}`,
    ``,
    `## Scenarios`,
    ``,
  ];

  for (const sc of s.scenarios) {
    lines.push(
      `### ${sc.name}`,
      `- Status: ${sc.status}`,
      `- Duration: ${sc.durationMs.toFixed(0)}ms`,
    );
    if (sc.error) {
      lines.push(`- Error: ${sc.error}`);
    }
    if (sc.metrics) {
      const m = sc.metrics;
      const pctlKeys = ['count', 'p50', 'p90', 'p99', 'mean', 'min', 'max'];
      if (
        'p50' in m &&
        typeof m['p50'] === 'number' &&
        typeof m['count'] === 'number'
      ) {
        lines.push(
          `- Latency: ${formatPercentiles({
            count: m['count'],
            p50: m['p50'],
            p90: m['p90'] as number,
            p99: m['p99'] as number,
            mean: m['mean'] as number,
            min: m['min'] as number,
            max: m['max'] as number,
          })}`,
        );
      }
      for (const [k, v] of Object.entries(m)) {
        if (pctlKeys.includes(k)) continue;
        lines.push(`- ${k}: ${JSON.stringify(v)}`);
      }
    }
    lines.push(``);
  }

  return lines.join('\n');
}
