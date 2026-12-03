/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import supertest from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createHostedHarnessContract,
  HOSTED_HARNESS_BOOT_ID_HEADER,
  HOSTED_HARNESS_CAPABILITY_DIGEST_ENV,
  HOSTED_HARNESS_PROTOCOL_HEADER,
  HOSTED_HARNESS_UPGRADE,
  HOSTED_HARNESS_WORK_URL_ENV,
  HOSTED_LIFECYCLE_V2_PROFILES_ENV,
  installHostedHarnessContractMiddleware,
  isHostedHarnessCapabilityDigest,
} from './hosted-harness-contract.js';

// 【補足】このファイルの役割: hosted-harness-contract.ts のテスト。Hosted Harness（制御プレーンから管理される
// `qwen serve` プロセス）が制御プレーンに公開する「契約（contract）」の中身と、その契約に沿って
// /session 配下へのリクエストを検査するミドルウェアを検証する。
//   - createHostedHarnessContract: 広告する features・プロファイル・bootId・ダイジェストの形式と凍結（不変）性
//   - ミドルウェア: プロトコルバージョン（426）、Boot-Id の形式（400）・世代不一致（409）、正常時の素通し
// features の並びを丸ごと比較しているのは、制御プレーンがこのリストで機能の有無を判断するため、
// 意図しない追加・削除を必ずテストで気付けるようにする目的と考えられる（【推測】）。

const DIGEST = `sha256:${'a'.repeat(64)}`;
const BOOT_ID = '11111111-1111-4111-8111-111111111111';

// 【補足】vi.stubEnv で書き換えた環境変数（process.env）を各テスト後に元へ戻す。
// createHostedHarnessContract は省略された引数のデフォルト値を環境変数から読むので、テスト間で漏れると結果が変わる。
afterEach(() => vi.unstubAllEnvs());

// 【補足】契約ミドルウェアを装着した Express アプリを作る。ミドルウェアは /session と /side-queries にだけ掛かるので、
// /session/:id は検査対象、/health は検査対象外のルートとして用意している。
function createApp() {
  const app = express();
  installHostedHarnessContractMiddleware(
    app,
    createHostedHarnessContract(DIGEST, BOOT_ID),
  );
  app.get('/session/:id', (req, res) => {
    res.status(200).json({ sessionId: req.params['id'] });
  });
  app.get('/health', (_req, res) => {
    res.status(200).json({ ok: true });
  });
  return app;
}

describe('Hosted Harness private contract', () => {
  // 【補足】デフォルト設定で作った契約の全体像（能力の封筒＝capability envelope）が安定していることを検証する。
  // 環境変数を undefined にしてデフォルトのプロファイル（files/1, shell/1）を使わせ、大文字の bootId が小文字に
  // 正規化されることも確認する。instanceId 無しなのでプール関連の features は含まれない。
  // 最後に、オブジェクトと入れ子の配列まで Object.freeze で凍結されていること（呼び出し側が書き換えられないこと）を確認する。
  it('creates a stable capability envelope', () => {
    vi.stubEnv(HOSTED_LIFECYCLE_V2_PROFILES_ENV, undefined);
    const contract = createHostedHarnessContract(DIGEST, BOOT_ID.toUpperCase());

    expect(contract).toEqual({
      protocolVersions: { current: 1, supported: [1] },
      bootId: BOOT_ID,
      capabilityDigest: DIGEST,
      lifecycleProtocolVersion: 1,
      lifecycleV2Profiles: [
        'hosted-workspace-files/1',
        'hosted-workspace-shell/1',
      ],
      titleProtocolVersion: 1,
      features: [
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
        'event-keepalive/1',
        'event-ingest/1',
        'web-fetch/1',
        'hosted-workspace-external-files/1',
        'hosted-workspace-external-shell/1',
      ],
    });
    expect(Object.isFrozen(contract)).toBe(true);
    expect(Object.isFrozen(contract.protocolVersions)).toBe(true);
    expect(Object.isFrozen(contract.protocolVersions.supported)).toBe(true);
    expect(Object.isFrozen(contract.lifecycleV2Profiles)).toBe(true);
  });

  // 【補足】明示的に渡したライフサイクル v2 プロファイルだけがそのまま広告されること、
  // サポート外（廃止された shell/2）や重複指定は例外になることを検証する。
  it('advertises only enabled exact lifecycle profiles', () => {
    expect(
      createHostedHarnessContract(DIGEST, BOOT_ID, ['hosted-workspace-shell/1'])
        .lifecycleV2Profiles,
    ).toEqual(['hosted-workspace-shell/1']);
    // shell/3 (the self-paced loop revision) is a supported lifecycle-v2
    // profile; the retired shell/2 below must stay refused.
    // shell/3（自己ペースのループ版）はサポート対象の lifecycle-v2 プロファイル。一方、下の廃止済み shell/2 は拒否され続けなければならない。
    expect(
      createHostedHarnessContract(DIGEST, BOOT_ID, ['hosted-workspace-shell/3'])
        .lifecycleV2Profiles,
    ).toEqual(['hosted-workspace-shell/3']);
    // D3: ordinary files/1 joins the lifecycle-v2 profiles.
    // D3（【推測】設計上の段階・項目名）: 通常の files/1 も lifecycle-v2 プロファイルに加わる。
    expect(
      createHostedHarnessContract(DIGEST, BOOT_ID, ['hosted-workspace-files/1'])
        .lifecycleV2Profiles,
    ).toEqual(['hosted-workspace-files/1']);
    expect(() =>
      createHostedHarnessContract(DIGEST, BOOT_ID, [
        'hosted-workspace-shell/2',
      ]),
    ).toThrow('exact supported profiles');
    expect(() =>
      createHostedHarnessContract(DIGEST, BOOT_ID, [
        'hosted-workspace-mcp/1',
        'hosted-workspace-mcp/1',
      ]),
    ).toThrow('once');
  });

  // 【補足】work-pull/1・holder-channel/1・first-placement/1 は「プール所属（instanceId あり）」かつ
  // 「ワークポーリング有効（workPull=true）」の両方を満たすときだけ広告されることを検証する。
  // どちらかが欠けると広告しない。最後に workPull 引数を省略し、環境変数 QWEN_MANAGED_HARNESS_WORK_URL を
  // 設定するだけでデフォルト値が true になることも確認する。
  // 制御プレーンは work-pull を見て push 配置をやめるので、ポーリングしないプロセスが広告すると、そのセッションが放置される。
  it('advertises work pull and the holder channel only for a pool member with a work URL', () => {
    vi.stubEnv('QWEN_HOSTED_HARNESS_INSTANCE_ID', undefined);
    const features = (instanceId?: string, workPull?: boolean) =>
      createHostedHarnessContract(DIGEST, BOOT_ID, [], instanceId, workPull)
        .features;
    expect(features('pod-a', true)).toEqual(
      expect.arrayContaining([
        'harness-pool-owner/1',
        'harness-instance-lifecycle/1',
        'work-pull/1',
        'holder-channel/1',
        'first-placement/1',
      ]),
    );
    expect(features('pod-a', false)).not.toContain('work-pull/1');
    expect(features('pod-a', false)).not.toContain('holder-channel/1');
    expect(features('pod-a', false)).not.toContain('first-placement/1');
    expect(features(undefined, true)).not.toContain('work-pull/1');
    expect(features(undefined, true)).not.toContain('holder-channel/1');
    vi.stubEnv(HOSTED_HARNESS_WORK_URL_ENV, 'http://127.0.0.1:8081');
    expect(features('pod-a')).toContain('work-pull/1');
  });

  // 【補足】環境変数 QWEN_HOSTED_LIFECYCLE_V2_PROFILES はプロファイル一覧を丸ごと置き換えること、
  // 空文字なら「全プロファイル無効」と解釈されること（未設定＝デフォルトとは区別される）を検証する。
  it('honors complete environment overrides, including explicit disablement', () => {
    vi.stubEnv(HOSTED_LIFECYCLE_V2_PROFILES_ENV, '');
    expect(createHostedHarnessContract(DIGEST).lifecycleV2Profiles).toEqual([]);
    vi.stubEnv(HOSTED_LIFECYCLE_V2_PROFILES_ENV, 'hosted-workspace-mcp/1');
    expect(createHostedHarnessContract(DIGEST).lifecycleV2Profiles).toEqual([
      'hosted-workspace-mcp/1',
    ]);
  });

  // 【補足】bootId を省略すると、呼ぶたびに新しい UUID v4 が生成されることを検証する。
  // bootId はプロセスの世代を表し、再起動を制御プレーンが検出するのに使うので、毎回違う値でなければならない。
  it('generates a fresh RFC UUID boot id by default', () => {
    const first = createHostedHarnessContract(DIGEST);
    const second = createHostedHarnessContract(DIGEST);

    expect(first.bootId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
    );
    expect(second.bootId).not.toBe(first.bootId);
  });

  // 【補足】capabilityDigest は「sha256: + 小文字 16 進 64 文字」の正規形だけを受け付けることを検証する
  // （大文字や桁不足は不可、不正なら環境変数名入りのエラーメッセージで例外）。
  it('accepts only canonical lowercase SHA-256 capability digests', () => {
    expect(isHostedHarnessCapabilityDigest(DIGEST)).toBe(true);
    expect(isHostedHarnessCapabilityDigest(`sha256:${'A'.repeat(64)}`)).toBe(
      false,
    );
    expect(isHostedHarnessCapabilityDigest(`sha256:${'a'.repeat(63)}`)).toBe(
      false,
    );
    expect(() => createHostedHarnessContract('sha256:not-a-digest')).toThrow(
      `${HOSTED_HARNESS_CAPABILITY_DIGEST_ENV} must be sha256:<64 lowercase hex characters>.`,
    );
  });

  // 【補足】UUID 形式でない bootId を渡すと契約生成時点で例外になることを検証する。
  it('rejects invalid boot ids when creating a contract', () => {
    expect(() => createHostedHarnessContract(DIGEST, 'not-a-uuid')).toThrow(
      'Hosted Harness bootId must be an RFC UUID v1-v5.',
    );
  });

  // 【補足】プロトコルバージョンヘッダーが無いリクエストは 426 Upgrade Required で拒否され、
  // Upgrade ヘッダーで必要なプロトコル名を伝え、拒否時にも自分の bootId をヘッダーで返すことを検証する。
  it('requires the private protocol header', async () => {
    const response = await supertest(createApp()).get('/session/example');

    expect(response.status).toBe(426);
    expect(response.headers['upgrade']).toBe(HOSTED_HARNESS_UPGRADE);
    expect(response.headers['x-qwen-harness-boot-id']).toBe(BOOT_ID);
    expect(response.body).toEqual({
      error: 'Hosted Harness protocol version 1 is required.',
      code: 'hosted_harness_protocol_required',
    });
  });

  // 【補足】サポートしていないバージョン（2）を指定しても 426 になることを検証する（現在は 1 のみ対応）。
  it('rejects an unsupported private protocol version', async () => {
    const response = await supertest(createApp())
      .get('/session/example')
      .set(HOSTED_HARNESS_PROTOCOL_HEADER, '2')
      .set(HOSTED_HARNESS_BOOT_ID_HEADER, BOOT_ID);

    expect(response.status).toBe(426);
    expect(response.headers['upgrade']).toBe(HOSTED_HARNESS_UPGRADE);
    expect(response.body.code).toBe('hosted_harness_protocol_required');
  });

  // 【補足】Boot-Id ヘッダーの 3 パターンを検証する:
  //   - 無い / UUID でない → 400（invalid_hosted_harness_boot_id）
  //   - 形式は正しいが自プロセスの bootId と違う（古い世代） → 409（hosted_harness_generation_mismatch）。
  //     このとき現在の bootId をヘッダーで返すので、制御プレーンは再起動されたことを知り、状態を取り直せる。
  it('rejects malformed and stale boot ids', async () => {
    const missing = await supertest(createApp())
      .get('/session/example')
      .set(HOSTED_HARNESS_PROTOCOL_HEADER, '1');
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe('invalid_hosted_harness_boot_id');

    const malformed = await supertest(createApp())
      .get('/session/example')
      .set(HOSTED_HARNESS_PROTOCOL_HEADER, '1')
      .set(HOSTED_HARNESS_BOOT_ID_HEADER, 'not-a-uuid');
    expect(malformed.status).toBe(400);
    expect(malformed.body.code).toBe('invalid_hosted_harness_boot_id');

    const stale = await supertest(createApp())
      .get('/session/example')
      .set(HOSTED_HARNESS_PROTOCOL_HEADER, '1')
      .set(
        HOSTED_HARNESS_BOOT_ID_HEADER,
        '22222222-2222-4222-8222-222222222222',
      );
    expect(stale.status).toBe(409);
    expect(stale.headers['x-qwen-harness-boot-id']).toBe(BOOT_ID);
    expect(stale.body.code).toBe('hosted_harness_generation_mismatch');
  });

  // 【補足】正しいヘッダーなら後続のセッションルートへ通ることを検証する。Boot-Id は大文字で送っても
  // 小文字に揃えて比較される（大文字小文字を区別しない）。
  it('passes a matching generation to the session route', async () => {
    const response = await supertest(createApp())
      .get('/session/example')
      .set(HOSTED_HARNESS_PROTOCOL_HEADER, '1')
      .set(HOSTED_HARNESS_BOOT_ID_HEADER, BOOT_ID.toUpperCase());

    expect(response.status).toBe(200);
    expect(response.headers['x-qwen-harness-boot-id']).toBe(BOOT_ID);
    expect(response.body).toEqual({ sessionId: 'example' });
  });

  // 【補足】装着先（/session, /side-queries）以外のルート（/health）には検査も bootId ヘッダー付与も行わないことを検証する。
  // ヘルスチェックなどはヘッダー無しで呼べる必要があるため。
  it('does not affect routes outside its mount point', async () => {
    const response = await supertest(createApp()).get('/health');

    expect(response.status).toBe(200);
    expect(response.headers['x-qwen-harness-boot-id']).toBeUndefined();
  });

  // 【補足】契約が undefined（Hosted Harness ではない通常の `qwen serve`）のときは何も装着されず、
  // /session ルートが従来どおりヘッダー無しで動くことを検証する（通常利用への影響が無いことの回帰テスト）。
  it('leaves ordinary session routes unchanged when no contract is installed', async () => {
    const app = express();
    installHostedHarnessContractMiddleware(app, undefined);
    app.get('/session/:id', (req, res) => {
      res.status(200).json({ sessionId: req.params['id'] });
    });

    const response = await supertest(app).get('/session/example');

    expect(response.status).toBe(200);
    expect(response.headers['x-qwen-harness-boot-id']).toBeUndefined();
  });
});
