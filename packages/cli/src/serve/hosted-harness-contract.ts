/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type { Application, RequestHandler } from 'express';
import { markAccessLogError } from './server/access-log.js';
import type { HostedHarnessCapabilities } from './types.js';
import {
  HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE,
  HOSTED_WORKSPACE_EXTERNAL_SHELL_PROFILE,
} from './hosted-workspace-profiles.js';

// 【補足】このファイルの役割: `qwen serve --profile hosted-harness` で動く Hosted Harness（制御プレーンから
// 管理されるエージェント実行プロセス）が、制御プレーンに対して公開する「契約（contract）」を組み立て、
// HTTP リクエストがその契約（プロトコルバージョン・プロセス世代 bootId）に合っているかを検査する
// Express ミドルウェアを提供する。
//   - createHostedHarnessContract: capabilityDigest・bootId・対応プロファイル・機能フラグ（features）を凍結オブジェクトで返す
//   - hostedHarnessContractMiddleware: ヘッダー X-Qwen-Harness-Protocol-Version / X-Qwen-Harness-Boot-Id を検証
//   - installHostedHarnessContractMiddleware: /session と /side-queries 配下にミドルウェアを装着
// 主な呼び出し元: packages/cli/src/serve/server.ts、hosted-harness-instance.ts、テスト用の hosted-harness-session.test-helper.ts。

// 【補足】以下は契約に関わる環境変数名・ヘッダー名・定数。
//   - QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST: このハーネスの能力（capability）集合を表すダイジェスト
//   - QWEN_HOSTED_LIFECYCLE_V2_PROFILES: 有効にするライフサイクル v2 プロファイル（カンマ区切り）
//   - QWEN_MANAGED_HARNESS_WORK_URL: 設定時はワークポーリング（pull 型の作業取得）を行う
// `as const` は配列・値をリテラル型かつ readonly として固定する指定（Java の final より強く、型レベルで値が固定される）。
export const HOSTED_HARNESS_CAPABILITY_DIGEST_ENV =
  'QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST';
export const HOSTED_LIFECYCLE_V2_PROFILES_ENV =
  'QWEN_HOSTED_LIFECYCLE_V2_PROFILES';
export const HOSTED_HARNESS_WORK_URL_ENV = 'QWEN_MANAGED_HARNESS_WORK_URL';
const LIFECYCLE_V2_PROFILES = [
  'hosted-workspace-files/1',
  'hosted-workspace-shell/1',
  'hosted-workspace-shell/3',
  'hosted-workspace-shell/4',
  'hosted-workspace-mcp/1',
] as const;
export const HOSTED_HARNESS_PROTOCOL_VERSION = 1 as const;
export const HOSTED_HARNESS_PROTOCOL_HEADER = 'X-Qwen-Harness-Protocol-Version';
export const HOSTED_HARNESS_BOOT_ID_HEADER = 'X-Qwen-Harness-Boot-Id';
export const HOSTED_HARNESS_UPGRADE = 'qwen-hosted-harness/1';

const CAPABILITY_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/u;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export type HostedHarnessContract = HostedHarnessCapabilities;

export function isHostedHarnessCapabilityDigest(value: string): boolean {
  return CAPABILITY_DIGEST_PATTERN.test(value);
}

// 【補足】ハーネスの契約オブジェクトを生成する。lifecycleV2Profiles / instanceId / workPull のデフォルト値は
// 環境変数から読む（テストでは明示的に渡す）。capabilityDigest・bootId・instanceId の形式も検証し、不正なら例外。
//   - bootId: プロセス起動ごとに変わる世代 ID（デフォルトはランダム UUID）。再起動を制御プレーンが検出するのに使う
//   - lifecycleV2Profiles: 対応するワークスペースプロファイル。既知の値のみ・重複なしでなければ例外
//   - instanceId: プール所属時のインスタンス識別子。ある場合のみプール関連の features を広告する
//   - workPull: ワーク URL 環境変数があれば true。instanceId もある場合に限り work-pull 系の features を広告する
// 戻り値は Object.freeze で凍結（不変）にされ、後から features 等を書き換えられない。
// features は制御プレーンが「このハーネスがどの機能をサポートするか」を判断するための広告リスト。
export function createHostedHarnessContract(
  capabilityDigest: string,
  bootId: string = randomUUID(),
  lifecycleV2Profiles: readonly string[] = (
    process.env[HOSTED_LIFECYCLE_V2_PROFILES_ENV] ??
    'hosted-workspace-files/1,hosted-workspace-shell/1'
  )
    .split(',')
    .filter(Boolean),
  instanceId: string | undefined = process.env[
    'QWEN_HOSTED_HARNESS_INSTANCE_ID'
  ],
  workPull: boolean = process.env[HOSTED_HARNESS_WORK_URL_ENV] !== undefined,
): HostedHarnessContract {
  if (
    lifecycleV2Profiles.some(
      (profile) =>
        !(LIFECYCLE_V2_PROFILES as readonly string[]).includes(profile),
    ) ||
    new Set(lifecycleV2Profiles).size !== lifecycleV2Profiles.length
  ) {
    throw new Error(
      `${HOSTED_LIFECYCLE_V2_PROFILES_ENV} must list exact supported profiles once.`,
    );
  }
  if (!isHostedHarnessCapabilityDigest(capabilityDigest)) {
    throw new Error(
      `${HOSTED_HARNESS_CAPABILITY_DIGEST_ENV} must be sha256:<64 lowercase hex characters>.`,
    );
  }
  if (!UUID_PATTERN.test(bootId)) {
    throw new Error('Hosted Harness bootId must be an RFC UUID v1-v5.');
  }
  if (instanceId !== undefined && !/^[A-Za-z0-9._:-]{1,128}$/u.test(instanceId))
    throw new Error('Invalid Hosted Harness instance identity.');
  return Object.freeze({
    ...(instanceId === undefined ? {} : { instanceId }),
    protocolVersions: Object.freeze({
      current: HOSTED_HARNESS_PROTOCOL_VERSION,
      supported: Object.freeze([HOSTED_HARNESS_PROTOCOL_VERSION] as const),
    }),
    bootId: bootId.toLowerCase(),
    capabilityDigest,
    lifecycleProtocolVersion: 1,
    lifecycleV2Profiles: Object.freeze([...lifecycleV2Profiles]),
    titleProtocolVersion: 1,
    features: Object.freeze([
      ...(instanceId === undefined
        ? []
        : [
            'harness-pool-owner/1',
            'harness-instance-lifecycle/1',
            // Advertised only where the work poll runs: the control plane
            // stops placing released Sessions by push once a pool has it,
            // and reaches the Sessions a poller claimed through its poll,
            // asking it to push their Turns' events (events/push). With
            // first placement it also takes claims of Sessions never created,
            // whose create then arrives through its poll.
            // ワークポーリングが動く場合にのみ広告する。プールがこれを持つと、制御プレーンは解放済みセッションを
            // push で配置するのをやめ、ポーラーがポーリングで取得（claim）したセッションにはそのポーリング経由で
            // 到達し、各ターンのイベントを push するよう依頼する（events/push）。first-placement があれば、
            // まだ作成されていないセッションの取得も引き受け、その作成要求はポーリング経由で届く。
            ...(workPull
              ? ['work-pull/1', 'holder-channel/1', 'first-placement/1']
              : []),
          ]),
      'hosted_approval_resume_v1',
      'hosted_model_round_recovery_v1',
      'model-selection/1',
      'session-model-config/1',
      'side-query/1',
      'session-memory/1',
      'context-compression/1',
      'user-message-queue/1',
      'public-child-agents/1',
      'approval-selection/1',
      'auto-approval/1',
      'permission-rules/1',
      'live-approval-selection/1',
      'agent-definition-approval-selection/1',
      'plan-mode/1',
      'input-attachments/1',
      'session-skills/1',
      'session-skills/2',
      'workspace-shell-mcp/1',
      'session-mcp-management/1',
      'client-files/1',
      'session-extension-packages/1',
      'managed-package-preparation/1',
      'managed-runtime-skill-import/1',
      'recovery-cleanup/1',
      'targeted-cancel/1',
      // GET /session/:id/events writes keepalive comments while no event
      // is committed, so a client may bound a stream by its silence.
      // GET /session/:id/events は、イベントがコミットされない間キープアライブのコメントを書き込むので、
      // クライアントは無通信時間でストリームの打ち切りを判断できる。
      'event-keepalive/1',
      // POST /events:ingest on the Session Store delivers an admitted
      // Turn's events when its submission asks for it.
      // Session Store への POST /events:ingest が、受理されたターンのイベントを（投入時に要求された場合に）配送する。
      'event-ingest/1',
      'web-fetch/1',
      HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE,
      HOSTED_WORKSPACE_EXTERNAL_SHELL_PROFILE,
    ]),
  });
}

// 【補足】契約検査ミドルウェア。全レスポンスに自分の bootId ヘッダーを付け、リクエストを次の順で検査する:
//   1. プロトコルバージョンヘッダーが "1" でなければ 426 Upgrade Required（Upgrade ヘッダー付き）
//   2. Boot-Id ヘッダーが無い・UUID でなければ 400
//   3. Boot-Id が自プロセスの bootId と違えば 409（クライアントが古い世代のプロセスを相手にしている＝再起動された）
// すべて通れば next() で後続のハンドラーへ渡す。markAccessLogError でアクセスログにエラーコードを記録する。
export function hostedHarnessContractMiddleware(
  contract: HostedHarnessContract,
): RequestHandler {
  return (req, res, next): void => {
    res.setHeader(HOSTED_HARNESS_BOOT_ID_HEADER, contract.bootId);

    if (
      req.get(HOSTED_HARNESS_PROTOCOL_HEADER) !==
      String(HOSTED_HARNESS_PROTOCOL_VERSION)
    ) {
      res.setHeader('Upgrade', HOSTED_HARNESS_UPGRADE);
      markAccessLogError(res, 'hosted_harness_protocol_required');
      res.status(426).json({
        error: 'Hosted Harness protocol version 1 is required.',
        code: 'hosted_harness_protocol_required',
      });
      return;
    }

    const requestedBootId = req.get(HOSTED_HARNESS_BOOT_ID_HEADER);
    if (!requestedBootId || !UUID_PATTERN.test(requestedBootId)) {
      markAccessLogError(res, 'invalid_hosted_harness_boot_id');
      res.status(400).json({
        error: 'X-Qwen-Harness-Boot-Id must be an RFC UUID v1-v5.',
        code: 'invalid_hosted_harness_boot_id',
      });
      return;
    }
    if (requestedBootId.toLowerCase() !== contract.bootId) {
      markAccessLogError(res, 'hosted_harness_generation_mismatch');
      res.status(409).json({
        error: 'Hosted Harness process generation changed.',
        code: 'hosted_harness_generation_mismatch',
      });
      return;
    }
    next();
  };
}

// 【補足】contract が undefined（Hosted Harness プロファイルでない通常の serve）なら何もしない。
export function installHostedHarnessContractMiddleware(
  app: Application,
  contract: HostedHarnessContract | undefined,
): void {
  if (!contract) return;
  app.use(
    ['/session', '/side-queries'],
    hostedHarnessContractMiddleware(contract),
  );
}
