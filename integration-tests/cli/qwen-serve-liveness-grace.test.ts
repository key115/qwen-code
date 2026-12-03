/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Real-process, real-timer coverage of the channel liveness busy grace and
// failure evidence: a real CPU-burning child and a real SIGSTOPped child are
// sampled through the production /proc sampler and the production startup
// wiring (makeBridge), with no mocked sampler and no fake timers. Linux only
// because the sampler reads /proc; other platforms keep the pre-grace
// accounting by construction and are covered by the unit platform gate.
//
// 日本語
// チャネル生存監視（liveness）の「忙しい場合の猶予（busy grace）」と失敗時の証拠記録を、
// 本物のプロセスと本物のタイマーで検証する: CPU を消費し続ける本物の子プロセスと、SIGSTOP で
// 停止させた本物の子プロセスを、本番の /proc サンプラーと本番の起動配線（makeBridge）を通して
// 観測する。サンプラーのモックもフェイクタイマーも使わない。サンプラーが /proc を読むため
// Linux 専用。他のプラットフォームは構造上、猶予導入前の計数方式のままで、それはユニットテストの
// プラットフォーム分岐でカバーされている。
//
// 【補足】このファイルの役割: packages/acp-bridge/src/channel-liveness.ts の生存監視を、
// 実際の子プロセスを ACP チャネルの PID として差し替えて動かす結合テスト。
// - チャネル自体は acp-bridge のテスト用ユーティリティ makeChannel で作る偽物で、ping（channelPing
//   拡張メソッド）に応答するかどうかを answerPing で切り替える。
// - 応答しないチャネルの PID に「CPU を使い続けるプロセス」を割り当てると猶予延長→最終的に kill、
//   「停止中（CPU 0）のプロセス」なら 2 回連続タイムアウトで即 kill、応答するなら kill されない、
//   という 3 パターンを確かめる。
// - 監視間隔（15 秒）・タイムアウト（10 秒）が本番値のままなので、各テストは数十秒〜数分かかる。

import { spawn, type ChildProcess } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import {
  makeBridge,
  makeChannel,
} from '@qwen-code/acp-bridge/internal/testUtils';
import {
  CHANNEL_LIVENESS_META_KEY,
  CHANNEL_LIVENESS_VERSION,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { SERVE_STATUS_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import type {
  BridgeTelemetry,
  BridgeTelemetryAttributes,
} from '@qwen-code/acp-bridge/bridgeOptions';
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk';

// Mirrors the busy-extension limit in packages/acp-bridge/src/channel-liveness.ts.
// packages/acp-bridge/src/channel-liveness.ts の猶予延長上限（CHANNEL_LIVENESS_BUSY_EXTENSION_LIMIT）と同じ値。
const BUSY_LIMIT = 6;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface LivenessCapture {
  events: Array<[string, Record<string, unknown>]>;
  lines: string[];
  restore: () => void;
}

// 【補足】生存監視の出力を捕捉する。process.stderr.write を vi.spyOn で差し替え、
// 'qwen serve: channel liveness' で始まるログ行だけを lines に貯める（端末には出さない）。
// events にはテレメトリのイベント（telemetryFor 経由）が入る。restore() で元に戻す。
function capture(): LivenessCapture {
  const events: Array<[string, Record<string, unknown>]> = [];
  const lines: string[] = [];
  const spy = vi.spyOn(process.stderr, 'write');
  spy.mockImplementation((chunk: unknown) => {
    const s = String(chunk);
    if (s.startsWith('qwen serve: channel liveness')) lines.push(s);
    return true;
  });
  return {
    events,
    lines,
    restore: () => spy.mockRestore(),
  };
}

// 【補足】BridgeTelemetry インターフェースの最小実装。スパンやメトリクスは何もせず、
// event() だけを cap.events に記録する（'channel.liveness_failed' イベントの属性を検証するため）。
// `<T>(...)` はジェネリック関数で、渡された関数 fn の戻り値型をそのまま返す。
function telemetryFor(cap: LivenessCapture): BridgeTelemetry {
  return {
    captureContext: () => undefined,
    runWithContext: async <T>(_captured: unknown, fn: () => Promise<T>) =>
      await fn(),
    withSpan: async <T>(
      _operation: string,
      _attributes: BridgeTelemetryAttributes,
      fn: () => Promise<T>,
    ) => await fn(),
    event: (name: string, attrs: BridgeTelemetryAttributes) => {
      cap.events.push([name, attrs]);
    },
    injectPromptContext: <T extends object>(request: T) => request,
    metrics: {
      sessionLifecycle: () => {},
      channelLifecycle: () => {},
      promptQueueWait: () => {},
      promptDuration: () => {},
      cancelled: () => {},
    },
  };
}

// 【補足】1 つのシナリオを実行する共通処理。手順:
// 1. `node -e <cmd>` で子プロセスを起動（例: 'for(;;){}' は CPU を使い続ける無限ループ）
// 2. 400ms 待ってから、stopAfterSpawn なら SIGSTOP で停止させる（状態 T、CPU 0）
// 3. 生存監視に対応した偽チャネルを作る（initialize の _meta で liveness 対応を宣言）。
//    ping への応答は answerPing なら正しい { v, nonce }、そうでなければ永遠に解決しない Promise
// 4. チャネルの pid を子プロセスに差し替え、makeBridge でブリッジを作って spawnOrAttach
// 5. pollBudgetMs まで 250ms ごとに 'channel.liveness_failed' イベントを待つ
// 6. 結果（経過時間、失敗イベントの属性、猶予/kill のログ行、shutdown 前に kill 済みか）を返す
// 例外時は子プロセスを SIGKILL し stderr のスパイを戻してから再送出する。
async function runCase(
  cmd: string,
  stopAfterSpawn: boolean,
  opts: { pollBudgetMs: number; answerPing?: boolean },
): Promise<{
  child: ChildProcess;
  elapsed: number;
  attrs: Record<string, unknown>;
  grace: string[];
  kill: string[];
  cap: LivenessCapture;
  killedBeforeShutdown: boolean;
}> {
  const child = spawn(process.execPath, ['-e', cmd], { stdio: 'ignore' });
  const cap = capture();
  try {
    await sleep(400);
    if (stopAfterSpawn) process.kill(child.pid!, 'SIGSTOP');
    const handle = makeChannel({
      initializeImpl: () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: 'liveness-grace-it', version: '0' },
        authMethods: [],
        agentCapabilities: {},
        _meta: { [CHANNEL_LIVENESS_META_KEY]: { v: CHANNEL_LIVENESS_VERSION } },
      }),
      extMethodImpl: (method: string, params: Record<string, unknown>) =>
        method === SERVE_STATUS_EXT_METHODS.channelPing
          ? opts.answerPing
            ? { v: CHANNEL_LIVENESS_VERSION, nonce: params['nonce'] }
            : new Promise(() => {})
          : {},
    });
    handle.channel = { ...handle.channel, pid: child.pid };
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      telemetry: telemetryFor(cap),
    });
    const t0 = Date.now();
    await bridge.spawnOrAttach({ workspaceCwd: '/work/a' });
    let failure: [string, Record<string, unknown>] | undefined;
    // Poll budget stays strictly below the enclosing it() timeout so a slow
    // run fails on an assertion instead of stranding the child on timeout.
    // ポーリング予算は外側の it() のタイムアウトより必ず短くしておく。そうすれば遅い実行は
    // タイムアウトで子プロセスを置き去りにするのではなく、アサーションで失敗する。
    while (!failure && Date.now() - t0 < opts.pollBudgetMs) {
      await sleep(250);
      failure = cap.events.find(([n]) => n === 'channel.liveness_failed');
    }
    const elapsed = Date.now() - t0;
    // Sample before shutdown: shutdown kills every alive channel anyway, so
    // a later read would be true even if the liveness teardown never ran.
    // shutdown の前に値を読む: shutdown は生きているチャネルをすべて kill するので、後で読むと
    // 生存監視による破棄が一度も実行されていなくても true になってしまう。
    const killedBeforeShutdown = handle.killed;
    await bridge.shutdown();
    cap.restore();
    return {
      child,
      elapsed,
      attrs: failure?.[1] ?? {},
      grace: cap.lines.filter((l) => l.includes('extending grace')),
      kill: cap.lines.filter((l) => l.includes('killing channel')),
      cap,
      killedBeforeShutdown,
    };
  } catch (error) {
    // Anything throwing between spawn and return must not orphan a core
    // burner or leave the stderr spy mocked for the sibling case.
    // spawn から return までの間で例外が出ても、CPU を焼き続けるプロセスを孤児として残したり、
    // 次のケースのために stderr のスパイをモックのまま残したりしてはならない。
    try {
      process.kill(child.pid!, 'SIGKILL');
    } catch {
      // already reaped
      // 既に回収（reap）済み。
    }
    cap.restore();
    throw error;
  }
}

describe.runIf(process.platform === 'linux')(
  'channel liveness busy grace — real processes',
  () => {
    // 【補足】ping に応答しないが CPU は使い続けるエージェント: 「忙しいだけ」とみなされて
    // 猶予が最大 6 回延長され（ログに 'extending grace n/6'・state=R）、上限到達で kill される。
    // kill のログ行とテレメトリ属性（pid、busy_extensions=6、consecutive_timeouts=0、
    // cpu_delta_ticks > 0）に証拠が残り、猶予分だけ 60 秒以上かかることを検証する。
    it('grants bounded busy extensions to a CPU-burning unresponsive agent, then kills with evidence', async () => {
      const r = await runCase('for(;;){}', false, { pollBudgetMs: 150_000 });
      try {
        // Cardinality is load-fragile: a >1 s late callback is local_delay,
        // which resets busyExtensions and restarts the sequence at 1/6. Pin
        // the reset-surviving shape; the kill line and busy_extensions
        // telemetry below are the load-independent bounded-grace proof.
        // 猶予ログの件数は負荷に左右されやすい: コールバックが 1 秒以上遅れると local_delay
        // （daemon 側の遅延）とみなされ、busyExtensions がリセットされて 1/6 からやり直しになる。
        // そこでリセットがあっても成り立つ形だけを固定する。下の kill 行と busy_extensions の
        // テレメトリが、負荷に依存しない「有限の猶予」の証明になる。
        expect(r.grace.length).toBeGreaterThanOrEqual(BUSY_LIMIT - 1);
        expect(r.grace[0]).toContain(`agent pid=${r.child.pid} consumed CPU (`);
        expect(r.grace[0]).toContain('state=R');
        expect(r.grace[0]).toContain(`extending grace 1/${BUSY_LIMIT}`);
        expect(r.grace.at(-1)).toContain(
          `extending grace ${BUSY_LIMIT - 1}/${BUSY_LIMIT}`,
        );
        expect(
          r.kill,
          'liveness kill line must appear within the poll budget',
        ).toHaveLength(1);
        expect(r.kill[0]).toContain(`pid=${r.child.pid}`);
        expect(r.kill[0]).toContain('busy=6 timeouts=0');
        expect(r.killedBeforeShutdown).toBe(true);
        expect(r.attrs['qwen-code.daemon.channel.liveness.pid']).toBe(
          r.child.pid,
        );
        expect(
          r.attrs['qwen-code.daemon.channel.liveness.busy_extensions'],
        ).toBe(BUSY_LIMIT);
        expect(
          r.attrs['qwen-code.daemon.channel.liveness.consecutive_timeouts'],
        ).toBe(0);
        expect(
          Number(r.attrs['qwen-code.daemon.channel.liveness.cpu_delta_ticks']),
        ).toBeGreaterThan(0);
        expect(r.elapsed).toBeGreaterThan(60_000);
      } finally {
        try {
          process.kill(r.child.pid!, 'SIGKILL');
        } catch {
          // already reaped
          // 既に回収（reap）済み。
        }
      }
    }, 180_000);

    // 【補足】SIGSTOP で停止中（state=T、CPU 増加 0）のエージェントは猶予を受けず、
    // 2 回連続のタイムアウト（two-strike）で即座に kill され、その証拠
    // （cpuDelta=0 busy=0 timeouts=2、state=T）がログとテレメトリに残ることを検証する。
    it('still kills a zero-CPU stopped agent on the two-strike fast path with evidence', async () => {
      const r = await runCase('setInterval(()=>{},1000)', true, {
        pollBudgetMs: 80_000,
      });
      try {
        expect(r.grace).toHaveLength(0);
        expect(
          r.kill,
          'liveness kill line must appear within the poll budget',
        ).toHaveLength(1);
        expect(r.kill[0]).toContain(`pid=${r.child.pid}`);
        expect(r.kill[0]).toContain('state=T');
        expect(r.kill[0]).toContain('cpuDelta=0 busy=0 timeouts=2');
        expect(r.killedBeforeShutdown).toBe(true);
        expect(
          r.attrs['qwen-code.daemon.channel.liveness.consecutive_timeouts'],
        ).toBe(2);
        expect(
          r.attrs['qwen-code.daemon.channel.liveness.cpu_delta_ticks'],
        ).toBe(0);
        expect(r.attrs['qwen-code.daemon.channel.liveness.state']).toBe('T');
      } finally {
        try {
          process.kill(r.child.pid!, 'SIGKILL');
        } catch {
          // already reaped
          // 既に回収（reap）済み。
        }
      }
    }, 90_000);

    // 【補足】ping に正しく応答する健全なチャネルは、複数回のプローブ周期を経ても猶予ログも
    // kill も失敗イベントも発生せず、子プロセスが生きたまま（kill(pid, 0) が成功）であることを検証する。
    it('leaves a healthy answering channel alive across probe cycles', async () => {
      const r = await runCase('setInterval(()=>{},1000)', false, {
        pollBudgetMs: 50_000,
        answerPing: true,
      });
      try {
        // The false-kill class this PR exists to prevent: a wiring bug that
        // condemns a healthy channel (counter never reset, grace path failing
        // instead of returning) must turn this case red.
        // この PR が防ぐための「誤 kill」の類: 健全なチャネルを死んだと判定してしまう配線のバグ
        // （カウンターがリセットされない、猶予の経路が return せずに失敗する等）があれば、
        // このケースが赤く（失敗）ならなければならない。
        expect(r.grace).toHaveLength(0);
        expect(r.kill).toHaveLength(0);
        expect(r.attrs).toEqual({});
        expect(r.killedBeforeShutdown).toBe(false);
        expect(() => process.kill(r.child.pid!, 0)).not.toThrow();
      } finally {
        try {
          process.kill(r.child.pid!, 'SIGKILL');
        } catch {
          // already reaped
          // 既に回収（reap）済み。
        }
      }
    }, 90_000);
  },
);
