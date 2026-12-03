/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted Harness のレイテンシ計測結果（ベースライン）を検証・比較するゲート関数
// （../helpers/hosted-latency-baseline.ts の validateHostedLatency() / compareHostedLatency()）の単体的な統合テスト。
// - リポジトリに保存済みの計測結果 ../baselines/hosted-latency.json が妥当な形式であることを確認する。
// - 絶対時間のしきい値では判定せず、ベースラインとの差分（delta）を返すだけであることを確認する。
// - 計測値の矛盾（シナリオ欠落、時刻の前後関係の破綻、NaN など）を含むレポートは例外で拒否されることを確認する。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  compareHostedLatency,
  validateHostedLatency,
  type HostedLatencyMeasurement,
} from '../helpers/hosted-latency-baseline.js';

// 【補足】妥当な計測レポートの雛形を毎回新しく作って返す（テストごとに書き換えても他へ影響しないよう関数にしている）。
// - no-tool シナリオ: ツール無し。ランタイム準備（約 15 秒の遅延）を待たずにテキストが出てターンが完了する。
// - tool シナリオ: ツールあり。1 回目のモデル応答後、ランタイム準備完了を待ってからツールを取得・実行し、
//   2 回目のモデル呼び出し（継続）を行う。toolWaitMs = runtimeReadyMs − 1 回目の finishedMs（15_200 − 250 = 14_950）。
// 時刻はいずれも基準時点からのミリ秒。null はそのシナリオでは該当しない項目。
function fixture(): HostedLatencyMeasurement {
  return {
    version: 1,
    provider: 'local-openai-fixture',
    runtimeProvisioningDelayMs: 15_000,
    samples: [
      {
        scenario: 'no-tool',
        warmRequestedMs: 10,
        runtimeReadyMs: 15_200,
        firstVisibleTextMs: 800,
        turnCompleteMs: 900,
        acquireMs: null,
        executionStartMs: null,
        toolWaitMs: null,
        sameContext: null,
        storeRequests: 12,
        modelRounds: [{ requestMs: 200, firstTextMs: 210, finishedMs: 250 }],
      },
      {
        scenario: 'tool',
        warmRequestedMs: 10,
        runtimeReadyMs: 15_200,
        firstVisibleTextMs: 16_000,
        turnCompleteMs: 16_010,
        acquireMs: 15_210,
        executionStartMs: 15_220,
        toolWaitMs: 14_950,
        sameContext: true,
        storeRequests: 40,
        modelRounds: [
          { requestMs: 200, firstTextMs: 210, finishedMs: 250 },
          { requestMs: 15_500, firstTextMs: 15_510, finishedMs: 15_600 },
        ],
      },
    ],
  };
}

describe('Hosted latency baseline gate', () => {
  // 【補足】保存済みベースラインが検証に通り、Git のコミット ID（40 桁の 16 進）と DB 環境情報を持つこと、
  // 比較結果がシナリオ数（2 件）分返ること、tool シナリオの完了時刻を 10 秒遅らせると差分が 10_000 になることを確認する。
  // `new URL(相対パス, import.meta.url)` は ESM でこのファイル基準の相対パスを解決する定番の書き方。
  it('reads the checked-in capture and compares measurements without absolute time gates', () => {
    const baseline = JSON.parse(
      readFileSync(
        new URL('../baselines/hosted-latency.json', import.meta.url),
        'utf8',
      ),
    );
    validateHostedLatency(baseline);
    expect(baseline.gitCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(baseline.environment.database).toBeTruthy();
    expect(compareHostedLatency(baseline, fixture())).toHaveLength(2);
    const slower = fixture();
    slower.samples[1].turnCompleteMs += 10_000;
    expect(compareHostedLatency(fixture(), slower)[1].turnCompleteDeltaMs).toBe(
      10_000,
    );
  });

  // 【補足】`it.each([[名前, 改変関数], ...])` で、雛形を 1 か所だけ壊したレポートがそれぞれ拒否されることを確認する。
  // 例: シナリオの欠落・重複、遅延設定の変更、遅延が反映されていない、可視テキストがモデル出力より前、
  // NaN / Infinity、no-tool がランタイム準備を待っている、ツール取得や継続呼び出しがランタイム準備より前、
  // コンテキスト喪失（sameContext=false）、継続呼び出しが無い、ストア（SQL）への通信が無い、待ち時間の計算が合わない、など。
  it.each([
    ['missing scenario', (r: HostedLatencyMeasurement) => r.samples.pop()],
    [
      'duplicate scenario',
      (r: HostedLatencyMeasurement) => r.samples.push(r.samples[0]),
    ],
    [
      'changed fixture delay',
      (r: HostedLatencyMeasurement) => {
        r.runtimeProvisioningDelayMs = 100;
      },
    ],
    [
      'delay not applied',
      (r: HostedLatencyMeasurement) => {
        r.samples[0].runtimeReadyMs = 1000;
      },
    ],
    [
      'missing text',
      (r: HostedLatencyMeasurement) => {
        r.samples[0].firstVisibleTextMs = -1;
      },
    ],
    [
      'text before model output',
      (r: HostedLatencyMeasurement) => {
        r.samples[0].firstVisibleTextMs = 100;
      },
    ],
    [
      'nonfinite time',
      (r: HostedLatencyMeasurement) => {
        r.samples[0].turnCompleteMs = NaN;
      },
    ],
    [
      'infinite time',
      (r: HostedLatencyMeasurement) => {
        r.samples[0].turnCompleteMs = Infinity;
      },
    ],
    [
      'no-tool waits',
      (r: HostedLatencyMeasurement) => {
        r.samples[0].turnCompleteMs = 16_000;
      },
    ],
    [
      'no-tool provisioning starts after completion',
      (r: HostedLatencyMeasurement) => {
        r.samples[0].warmRequestedMs = r.samples[0].turnCompleteMs + 1000;
        r.samples[0].runtimeReadyMs = r.samples[0].warmRequestedMs + 15_000;
      },
    ],
    [
      'model waits',
      (r: HostedLatencyMeasurement) => {
        r.samples[1].modelRounds[0] = {
          requestMs: 15_300,
          firstTextMs: 15_310,
          finishedMs: 15_320,
        };
      },
    ],
    [
      'early acquisition',
      (r: HostedLatencyMeasurement) => {
        r.samples[1].acquireMs = 500;
      },
    ],
    [
      'early continuation',
      (r: HostedLatencyMeasurement) => {
        r.samples[1].modelRounds[1] = {
          requestMs: 500,
          firstTextMs: 510,
          finishedMs: 520,
        };
      },
    ],
    [
      'lost context',
      (r: HostedLatencyMeasurement) => {
        r.samples[1].sameContext = false;
      },
    ],
    [
      'no continuation',
      (r: HostedLatencyMeasurement) => {
        r.samples[1].modelRounds.pop();
      },
    ],
    [
      'no SQL traffic',
      (r: HostedLatencyMeasurement) => {
        r.samples[1].storeRequests = 0;
      },
    ],
    [
      'wrong wait duration',
      (r: HostedLatencyMeasurement) => {
        r.samples[1].toolWaitMs = 0;
      },
    ],
  ] as const)('rejects %s', (_name, mutate) => {
    const report = fixture();
    mutate(report);
    expect(() => compareHostedLatency(fixture(), report)).toThrow();
  });
});
