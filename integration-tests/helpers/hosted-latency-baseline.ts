/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted Harness（managed-agent-server 上でエージェントを動かす構成）の
// レイテンシ計測レポートの型定義と、その妥当性検証・ベースライン比較を行う純粋関数を提供する。
// - 計測レポートは hosted-latency-driver.ts が生成し、integration-tests/baselines/hosted-latency.json に保存される。
// - validateHostedLatency(): 計測値の前後関係（タイムライン）が設計どおりかを assert で検証する。
// - compareHostedLatency(): ベースラインと今回値の差分（delta）だけを返す。絶対値のしきい値判定はしない。
// - 呼び出し元: integration-tests/cli/hosted-latency-baseline.test.ts、hosted-latency-driver.ts。
//   CI では .github/workflows/sdk-java.yml の計測ジョブから使われる。
import assert from 'node:assert/strict';

// 【補足】ランタイム（サンドボックス）準備に人為的に入れる遅延（15 秒）。モデル応答とランタイム起動が
// 並行して進むこと（テキストがランタイム準備完了より先に見える）を検証するための前提値。
export const HOSTED_PROVISIONING_DELAY_MS = 15_000;

// 【補足】1 シナリオ分の計測結果。時刻（*Ms）はすべて同じ基準時点からの経過ミリ秒。
// - scenario: 'no-tool'（ツール呼び出し無し）か 'tool'（ツール呼び出しあり）。TypeScript の文字列リテラル
//   ユニオン型で、Java の enum に近いが実体はただの文字列。
// - warmRequestedMs: ランタイムのウォームアップ（事前起動）を要求した時刻。
// - runtimeReadyMs: ランタイムが使用可能になった時刻。
// - firstVisibleTextMs: クライアントから最初のテキストが見えた時刻。turnCompleteMs: ターン完了時刻。
// - acquireMs / executionStartMs / toolWaitMs / sameContext: tool シナリオでのみ値を持ち、no-tool では null。
//   （ランタイム取得時刻・ツール実行開始時刻・ツールがランタイムを待った時間・同一コンテキストで継続したか）
// - storeRequests: 永続ストアへのリクエスト回数。modelRounds: モデル呼び出し 1 回ごとのタイミング。
export interface HostedLatencySample {
  scenario: 'no-tool' | 'tool';
  warmRequestedMs: number;
  runtimeReadyMs: number;
  firstVisibleTextMs: number;
  turnCompleteMs: number;
  acquireMs: number | null;
  executionStartMs: number | null;
  toolWaitMs: number | null;
  sameContext: boolean | null;
  storeRequests: number;
  modelRounds: Array<{
    requestMs: number;
    firstTextMs: number;
    finishedMs: number;
  }>;
}

// 【補足】計測レポート全体。version / provider は形式とプロバイダー（ローカルの OpenAI 互換フィクスチャ）を固定する
// リテラル型で、異なる形式のレポートを型レベルでも検証時にも弾く。
export interface HostedLatencyMeasurement {
  version: 1;
  provider: 'local-openai-fixture';
  runtimeProvisioningDelayMs: number;
  samples: HostedLatencySample[];
}

// 【補足】値が有限かつ 0 以上の数値であることを検証する。戻り値型 `asserts value is number` は
// TypeScript のアサーション関数で、呼び出し後のコードでは value が number 型に絞り込まれる（Java には無い仕組み）。
function time(value: number | null, name: string): asserts value is number {
  assert(
    typeof value === 'number' && Number.isFinite(value) && value >= 0,
    name,
  );
}

// 【補足】計測レポートが設計どおりのタイムラインになっているかを検証する。違反時は AssertionError を投げる。
// 主な検証内容:
// 1. 形式（version・provider・遅延値）と、no-tool / tool の 2 シナリオが揃っていること。
// 2. ランタイム準備に少なくとも HOSTED_PROVISIONING_DELAY_MS かかっていること（遅延が実際に入ったこと）。
// 3. モデルの最初のテキストがランタイム準備完了より前に出ること（モデル応答とランタイム起動の並行化）。
// 4. no-tool はランタイム準備前にターン完了し、tool 関連値は null であること。
// 5. tool は 1 回目のモデル応答後にランタイムを待ち、準備完了→取得→実行→2 回目のモデル呼び出しの順に進むこと。
export function validateHostedLatency(report: HostedLatencyMeasurement) {
  assert.equal(report.version, 1);
  assert.equal(report.provider, 'local-openai-fixture');
  assert.equal(report.runtimeProvisioningDelayMs, HOSTED_PROVISIONING_DELAY_MS);
  assert.deepEqual(report.samples.map((sample) => sample.scenario).sort(), [
    'no-tool',
    'tool',
  ]);
  for (const sample of report.samples) {
    for (const name of [
      'warmRequestedMs',
      'runtimeReadyMs',
      'firstVisibleTextMs',
      'turnCompleteMs',
    ] as const)
      time(sample[name], name);
    assert(
      Number.isSafeInteger(sample.storeRequests) && sample.storeRequests > 0,
    );
    assert(
      sample.runtimeReadyMs - sample.warmRequestedMs >=
        HOSTED_PROVISIONING_DELAY_MS,
    );
    assert(sample.firstVisibleTextMs <= sample.turnCompleteMs);
    assert.equal(sample.modelRounds.length, sample.scenario === 'tool' ? 2 : 1);
    for (const round of sample.modelRounds) {
      for (const name of ['requestMs', 'firstTextMs', 'finishedMs'] as const)
        time(round[name], name);
      assert(
        round.requestMs <= round.firstTextMs &&
          round.firstTextMs <= round.finishedMs,
      );
    }
    const first = sample.modelRounds[0];
    assert(
      first.firstTextMs < sample.runtimeReadyMs,
      'model text precedes readiness',
    );
    // Text streams as durable message.delta events, so it becomes visible
    // while the model round is still running, not only after it finishes.
    //
    // 日本語
    // テキストは永続化される message.delta イベントとしてストリーミングされるため、
    // モデル呼び出しが完了した後ではなく、実行中のうちにクライアントから見えるようになる。
    assert(
      first.firstTextMs <= sample.firstVisibleTextMs,
      'visible text follows the first provider delta',
    );
    if (sample.scenario === 'no-tool') {
      assert(
        sample.warmRequestedMs <= sample.turnCompleteMs,
        'provisioning starts before no-tool completion',
      );
      assert(
        sample.turnCompleteMs < sample.runtimeReadyMs,
        'no-tool completion precedes readiness',
      );
      assert.equal(sample.acquireMs, null);
      assert.equal(sample.executionStartMs, null);
      assert.equal(sample.toolWaitMs, null);
      assert.equal(sample.sameContext, null);
    } else {
      time(sample.acquireMs, 'acquireMs');
      time(sample.executionStartMs, 'executionStartMs');
      time(sample.toolWaitMs, 'toolWaitMs');
      assert(
        first.finishedMs < sample.runtimeReadyMs,
        'tool request precedes readiness',
      );
      assert.equal(sample.toolWaitMs, sample.runtimeReadyMs - first.finishedMs);
      assert(sample.runtimeReadyMs <= sample.acquireMs);
      assert(sample.acquireMs <= sample.executionStartMs);
      assert(sample.executionStartMs < sample.modelRounds[1].requestMs);
      assert.equal(sample.sameContext, true);
    }
  }
}

// 【補足】ベースラインと今回の計測を両方検証したうえで、シナリオごとの差分（今回 − ベースライン）を返す。
// 正の値は遅くなった（またはリクエストが増えた）ことを意味する。合否判定はせず、値の報告のみを行う。
// `!`（非 null アサーション）は validateHostedLatency で両シナリオの存在を確認済みのため使っている。
export function compareHostedLatency(
  baseline: HostedLatencyMeasurement,
  current: HostedLatencyMeasurement,
) {
  validateHostedLatency(baseline);
  validateHostedLatency(current);
  return current.samples.map((sample) => {
    const previous = baseline.samples.find(
      (item) => item.scenario === sample.scenario,
    )!;
    return {
      scenario: sample.scenario,
      firstModelTextDeltaMs:
        sample.modelRounds[0].firstTextMs - previous.modelRounds[0].firstTextMs,
      firstVisibleTextDeltaMs:
        sample.firstVisibleTextMs - previous.firstVisibleTextMs,
      turnCompleteDeltaMs: sample.turnCompleteMs - previous.turnCompleteMs,
      toolWaitDeltaMs:
        sample.toolWaitMs === null
          ? null
          : sample.toolWaitMs - previous.toolWaitMs!,
      storeRequestsDelta: sample.storeRequests - previous.storeRequests,
    };
  });
}
