/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { performance } from 'node:perf_hooks';
import type { Application, RequestHandler } from 'express';
import type { HostedHarnessPlacement } from '@qwen-code/qwen-code-core/managed-runtime/hosted-harness-release.js';
import {
  hostedHarnessContractMiddleware,
  type HostedHarnessContract,
} from './hosted-harness-contract.js';

// 【補足】このファイルの役割: ハーネスプールに所属する Hosted Harness プロセス 1 台（インスタンス）の状態管理と、
// 制御プレーン向け内部 API（/internal/hosted-harness/v1/instance, instance:drain, metrics）を提供する。
// 制御プレーンはこの API でインスタンスの稼働状態を観測し、ドレイン（新規受付停止 → 処理中の仕事が尽きるのを待つ）を指示する。
// 状態遷移: ACCEPTING（受付中）→ drain 指示 → QUIESCING（処理中の仕事が残っている）→ DRAINED（pendingInputs 以外のカウンターがすべて 0）。
// また、セッション配置情報（placement）の検証関数 parseHostedHarnessPlacement を提供し、
// packages/cli/src/serve/hosted-harness-session/session-open.ts から使われる。

const INSTANCE_ID = /^[A-Za-z0-9._:-]{1,128}$/u;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export function parseHostedHarnessInstanceId(value: string): string {
  if (!INSTANCE_ID.test(value))
    throw new Error('Invalid Hosted Harness instance identity.');
  return value;
}

// 【補足】セッションをどのハーネスインスタンスに配置したかを表す placement を検証する。
// キーはちょうど bootId / instanceId / placementEpoch で、placementEpoch は 1 以上の安全な整数（配置の世代番号）。
export function parseHostedHarnessPlacement(
  value: unknown,
): HostedHarnessPlacement {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Harness placement is required.');
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).sort().join(',') !==
      'bootId,instanceId,placementEpoch' ||
    typeof record['instanceId'] !== 'string' ||
    typeof record['bootId'] !== 'string' ||
    !UUID.test(record['bootId']) ||
    !Number.isSafeInteger(record['placementEpoch']) ||
    (record['placementEpoch'] as number) < 1
  )
    throw new Error('Invalid Harness placement.');
  return {
    instanceId: parseHostedHarnessInstanceId(record['instanceId']),
    bootId: record['bootId'],
    placementEpoch: record['placementEpoch'] as number,
  };
}

// 【補足】インスタンスの「処理中の仕事」の各カウンター（接続中セッション数・実行中ターン数・
// オープン処理中のセッション数・保留入力数・保持中リソース数・未完了の公開（publication）数）。
// 【補足】snapshot() の DRAINED 判定には pendingInputs は含まれない（報告用の値としてのみ返される）。
export interface HostedHarnessCounters {
  attachedSessions: number;
  activeTurns: number;
  openingSessions: number;
  pendingInputs: number;
  heldResources: number;
  pendingPublications: number;
}

// 【補足】インスタンス状態を保持するクラス。コンストラクタ引数:
//   - contract: instanceId 必須の契約（`A & {instanceId: string}` は交差型で、両方の型を満たすことを要求する）
//   - counters: 現在のカウンター値を返す関数（呼ぶたびに最新値を取る）
//   - onDrain: ドレイン開始時のコールバック（任意）
//   - suspension: metrics に添える一時停止（suspension）関連の情報を返す関数（任意）
// コンストラクタ引数に `private readonly` を付けると、それがそのままフィールドになる（TypeScript のパラメータプロパティ）。
// drainOperation はドレインを指示した操作 ID（undefined なら受付中）、operations は track ミドルウェア
// （hosted-harness-session.ts で /session に装着）が数える実行中リクエスト数（GET も含む。inFlightMutations として公開）。
export class HostedHarnessInstance {
  private drainOperation?: string;
  private operations = 0;

  constructor(
    readonly contract: HostedHarnessContract & { instanceId: string },
    private readonly counters: () => HostedHarnessCounters,
    private readonly onDrain?: () => void,
    private readonly suspension?: () => object,
  ) {}

  get accepting(): boolean {
    return this.drainOperation === undefined;
  }

  get inFlightMutations(): number {
    return this.operations;
  }

  // 【補足】実行中操作数を 1 増やし、終了時に呼ぶ関数を返す。返された関数は何度呼ばれても 1 回だけ減算する（冪等）。
  // アロー関数のプロパティとして定義しているので、`this` が束縛され、コールバックとして渡しても安全。
  beginOperation = (): (() => void) => {
    this.operations += 1;
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      this.operations -= 1;
    };
  };

  // 【補足】Express ミドルウェア。リクエストごとに操作数を数え、レスポンス送信完了（'finish'）で減らす。
  // 長時間続くイベントストリーム（/events）と所有権解放（/ownership:release）は数えない（【推測】長時間接続や解放処理自体がドレイン完了を妨げないようにするため）。
  track: RequestHandler = (req, res, next) => {
    if (req.path.endsWith('/events') || req.path.endsWith('/ownership:release'))
      return next();
    const finish = this.beginOperation();
    // A disconnected response cannot prove its asynchronous operation ended.
    // Keep the owner non-releasable; the bounded shutdown takes the crash path.
    // 切断されたレスポンスでは、その非同期処理が終わったことを証明できない。
    // そのため所有者は解放不能のままにしておき、時間制限付きのシャットダウンがクラッシュ経路を取る。
    // 【補足】'close'（切断）ではなく 'finish'（正常送信完了）だけで減算するので、切断時はカウントが残り DRAINED にならない。
    res.once('finish', finish);
    next();
  };

  // 【補足】現在の状態のスナップショット。受付中なら ACCEPTING、ドレイン中で pendingInputs 以外の全カウンター
  // （inFlightMutations を含む）が 0 なら DRAINED、
  // それ以外は QUIESCING。`as const` で format をリテラル型に固定している。
  snapshot() {
    const counters = { ...this.counters(), inFlightMutations: this.operations };
    const state = this.accepting
      ? 'ACCEPTING'
      : counters.attachedSessions === 0 &&
          counters.openingSessions === 0 &&
          counters.activeTurns === 0 &&
          counters.inFlightMutations === 0 &&
          counters.heldResources === 0 &&
          counters.pendingPublications === 0
        ? 'DRAINED'
        : 'QUIESCING';
    return {
      format: 'qwen-hosted-harness-instance/1' as const,
      instanceId: this.contract.instanceId,
      bootId: this.contract.bootId,
      capabilityDigest: this.contract.capabilityDigest,
      state,
      counters,
    };
  }

  // 【補足】内部 API を Express アプリに登録する。全ルートでキャッシュ禁止＋契約検査ミドルウェアを通す。
  //   - GET  /instance: 状態スナップショット
  //   - POST /instance:drain: {expectedBootId, operationId} を受けてドレイン開始（202）。別の operationId での
  //     二重指示は 409、同じ operationId の再送は冪等に受理。expectedBootId で別世代プロセスへの誤指示を防ぐ
  //   - GET  /metrics: スナップショット＋プロセスのメモリ使用量・イベントループ使用率（＋suspension 情報）
  register(app: Application): void {
    const prefix = '/internal/hosted-harness/v1';
    app.use(prefix, (req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      hostedHarnessContractMiddleware(this.contract)(req, res, next);
    });
    app.get(`${prefix}/instance`, (_req, res) => res.json(this.snapshot()));
    app.post(`${prefix}/instance:drain`, (req, res) => {
      const body = req.body as Record<string, unknown> | undefined;
      if (
        !body ||
        Object.keys(body).sort().join(',') !== 'expectedBootId,operationId' ||
        typeof body['operationId'] !== 'string' ||
        !UUID.test(body['operationId']) ||
        body['expectedBootId'] !== this.contract.bootId
      ) {
        res.status(400).json({ code: 'invalid_hosted_harness_drain' });
        return;
      }
      if (this.drainOperation && this.drainOperation !== body['operationId']) {
        res.status(409).json({ code: 'hosted_harness_drain_conflict' });
        return;
      }
      this.drainOperation = body['operationId'];
      this.onDrain?.();
      res
        .status(202)
        .json({ ...this.snapshot(), operationId: this.drainOperation });
    });
    app.get(`${prefix}/metrics`, (_req, res) => {
      const memory = process.memoryUsage();
      res.json({
        ...this.snapshot(),
        process: {
          rssBytes: memory.rss,
          heapUsedBytes: memory.heapUsed,
          eventLoopUtilization: performance.eventLoopUtilization().utilization,
        },
        ...(this.suspension ? { suspension: this.suspension() } : {}),
      });
    });
  }
}
