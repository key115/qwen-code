/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import supertest from 'supertest';
import { describe, expect, it } from 'vitest';
import { createHostedHarnessContract } from './hosted-harness-contract.js';
import {
  HostedHarnessInstance,
  parseHostedHarnessPlacement,
} from './hosted-harness-instance.js';

// 【補足】このファイルの役割: hosted-harness-instance.ts の HostedHarnessInstance（ハーネスプール内の
// 1 プロセスの状態管理と内部 API）と parseHostedHarnessPlacement（セッション配置情報の検証）のテスト。
// Express アプリを実際に立て、supertest で HTTP リクエストを送って次を確認する:
//   - 契約ヘッダー（プロトコルバージョン / Boot-Id）が無いリクエストを拒否すること
//   - ドレイン（drain）指示で ACCEPTING → QUIESCING → DRAINED と状態が進むこと
//   - metrics ルートの内容（キャッシュ禁止・プロセス情報・テナント情報を漏らさない・suspension 情報）
// 制御プレーンはこの API を見てプロセスを安全に停止してよいか判断するので、状態判定の誤りは
// 処理中セッションの強制終了（データ損失）につながる。

const bootId = '11111111-1111-4111-8111-111111111111';
const operationId = '22222222-2222-4222-8222-222222222222';
const digest = `sha256:${'a'.repeat(64)}`;
// 【補足】bootId / operationId は UUID v4 形式（実装の UUID 正規表現を満たす固定値）、digest は
// capabilityDigest として使う sha256 形式のダミー値。

// 【補足】テスト用の Express アプリとインスタンスを組み立てるヘルパー。
// counters はミュータブルなオブジェクトで、インスタンスには「呼ぶたびにこのオブジェクトを返す関数」を渡す。
// そのためテスト中に counters.xxx を書き換えると、次の snapshot() に即座に反映される
// （実運用では各カウンターを実際のセッション管理から読む）。初期状態は接続中セッション 1 件。
// contract は createHostedHarnessContract の戻り値（凍結オブジェクト）をスプレッド構文 `...` で
// 新しいオブジェクトにコピーし、instanceId を必須プロパティとして付け足している。

function fixture() {
  const app = express();
  app.use(express.json());
  const counters = {
    attachedSessions: 1,
    activeTurns: 0,
    openingSessions: 0,
    pendingInputs: 0,
    heldResources: 0,
    pendingPublications: 0,
  };
  const contract = {
    ...createHostedHarnessContract(digest, bootId, [], 'pod-a'),
    instanceId: 'pod-a',
  };
  const instance = new HostedHarnessInstance(contract, () => counters);
  instance.register(app);
  return { app, counters, instance };
}

// 【補足】契約ミドルウェア（hostedHarnessContractMiddleware）が要求する 2 つのヘッダーを付ける。
// プロトコルバージョンが無ければ 426、Boot-Id が違えば 409 で拒否されるため、正規の呼び出しには必須。
function headers(request: supertest.Test) {
  return request
    .set('X-Qwen-Harness-Protocol-Version', '1')
    .set('X-Qwen-Harness-Boot-Id', bootId);
}

describe('Hosted Harness instance lifecycle', () => {
  // 【補足】プロセスの同一性を検査（fence）し、すべての「仕事の持ち主」が尽きるまで DRAINED を宣言しないことを検証する。
  // 手順:
  //   1. ヘッダー無しの GET /instance → 426（プロトコルバージョン不一致）で拒否
  //   2. 1 回目の drain → QUIESCING（接続中セッションが 1 件残っている）、accepting が false になる
  //   3. 同じ operationId での再送 → 202（冪等に受理）
  //   4. 別の operationId（ここでは bootId を流用した別 UUID）での drain → 409（ドレイン指示の競合）
  //   5. セッションを 0 にしても heldResources が 1 なら QUIESCING のまま → 0 にして初めて DRAINED
  //   6. metrics はキャッシュ禁止で、プロセスの RSS を含み、テナント ID を含まない
  it('fences process identity and drains every owner before declaring DRAINED', async () => {
    const { app, counters, instance } = fixture();
    const route = '/internal/hosted-harness/v1';
    expect((await supertest(app).get(`${route}/instance`)).status).toBe(426);
    const drain = () =>
      headers(supertest(app).post(`${route}/instance:drain`)).send({
        operationId,
        expectedBootId: bootId,
      });
    expect((await drain()).body.state).toBe('QUIESCING');
    expect(instance.accepting).toBe(false);
    expect((await drain()).status).toBe(202);
    expect(
      (
        await headers(supertest(app).post(`${route}/instance:drain`)).send({
          operationId: bootId,
          expectedBootId: bootId,
        })
      ).status,
    ).toBe(409);
    counters.attachedSessions = 0;
    counters.heldResources = 1;
    expect(instance.snapshot().state).toBe('QUIESCING');
    counters.heldResources = 0;
    expect(instance.snapshot().state).toBe('DRAINED');
    const metrics = await headers(supertest(app).get(`${route}/metrics`));
    expect(metrics.headers['cache-control']).toBe('no-store');
    expect(metrics.body.process.rssBytes).toBeGreaterThan(0);
    expect(JSON.stringify(metrics.body)).not.toContain('tenantId');
  });

  // 【補足】第 4 引数 suspension（一時停止関連の統計を返す関数）を渡したとき、その値は metrics ルートにだけ載り、
  // /instance のスナップショットには含まれないことを検証する（第 3 引数 onDrain は undefined で省略）。
  // スナップショットは状態判定用の最小限の形式（format: qwen-hosted-harness-instance/1）を保つため。
  it('reports suspension counts on the metrics route only', async () => {
    const app = express();
    const contract = {
      ...createHostedHarnessContract(digest, bootId, [], 'pod-a'),
      instanceId: 'pod-a',
    };
    const suspension = { cleanSuspensions: 2, coldOpens: 1 };
    new HostedHarnessInstance(
      contract,
      () => ({
        attachedSessions: 0,
        activeTurns: 0,
        openingSessions: 0,
        pendingInputs: 0,
        heldResources: 0,
        pendingPublications: 0,
      }),
      undefined,
      () => suspension,
    ).register(app);
    const route = '/internal/hosted-harness/v1';
    const metrics = await headers(supertest(app).get(`${route}/metrics`));
    expect(metrics.body.suspension).toEqual(suspension);
    const snapshot = await headers(supertest(app).get(`${route}/instance`));
    expect(snapshot.body).not.toHaveProperty('suspension');
  });

  // 【補足】2 点を検証する:
  //   - instanceId を渡さない（ローカル実行の）契約では、プール所属を示す features 'harness-pool-owner/1' を広告しない（オプトイン）
  //   - parseHostedHarnessPlacement は完全な placement だけを受け付ける。null、placementEpoch 欠落、
  //     不正な instanceId（'../pod' のようなパス風の値）、placementEpoch 0（1 以上が必要）、余分なキーはすべて例外
  it('requires a complete placement and leaves the local contract opt-in', () => {
    expect(
      createHostedHarnessContract(digest, bootId, [], undefined).features,
    ).not.toContain('harness-pool-owner/1');
    expect(
      parseHostedHarnessPlacement({
        instanceId: 'pod-a',
        bootId,
        placementEpoch: 2,
      }).placementEpoch,
    ).toBe(2);
    for (const value of [
      null,
      { instanceId: 'pod-a', bootId },
      { instanceId: '../pod', bootId, placementEpoch: 1 },
      { instanceId: 'pod-a', bootId, placementEpoch: 0 },
      { instanceId: 'pod-a', bootId, placementEpoch: 1, extra: true },
    ])
      expect(() => parseHostedHarnessPlacement(value)).toThrow();
  });
});
