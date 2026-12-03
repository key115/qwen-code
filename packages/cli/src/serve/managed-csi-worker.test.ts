/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ManagedCsiMount } from './managed-csi-mount.js';
import {
  MANAGED_CSI_ATTEST_PATH,
  MANAGED_CSI_DRAIN_PATH,
  MANAGED_CSI_ACK_PATH,
  type ManagedCsiAckRequest,
  type ManagedCsiAckResponse,
  createManagedCsiDrainRequest,
  parseManagedCsiBoot,
  type ManagedCsiMountReceipt,
  type ManagedCsiPodIdentity,
} from './managed-csi-envelope.js';
import {
  MANAGED_CSI_ATTEST_ROUTE,
  MANAGED_CSI_DRAIN_ROUTE,
  MANAGED_CSI_ACK_ROUTE,
  registerManagedCsiAttestationRoute,
  registerManagedCsiDrainRoute,
  registerManagedCsiAckRoute,
} from './managed-csi-worker.js';
import { ownedManagedRuntimeRouteGate } from './managed-runtime-attestation-contract.js';
import {
  ManagedToolExecutor,
  type ManagedShellCaptureSink,
} from './managed-runtime-tool-executor.js';
import type { AnyDeclarativeTool } from '@qwen-code/qwen-code-core/tools/tools.js';
import type { LocalShellCaptureRequest } from '@qwen-code/qwen-code-core/managed-runtime/managed-shell-result-session.js';

// 【補足】このファイルの役割: managed-csi-worker.ts が登録する CSI 専用の内部 HTTP ルート
// （attest = マウント証明、drain = 受付封鎖、ack = 実行結果の受領確認）の結合テスト。
// 実際に express アプリを 127.0.0.1 の空きポートで起動し、fetch で HTTP 要求を送って
// ステータスコード・応答本文・副作用（マウント観測やツール実行器の状態）を確認する。
// 共通する観点:
// - 認証（Bearer トークン）・リース ID/エポック・Cache-Control: no-store の確認は、処理本体より「前」に行う。
// - 本文はキー集合が厳密に決まっており、余分なキーや別の予約・別 Pod 等の「取り違え」は拒否する。
// - エラー応答にトークンや内部パスなどの秘密を含めない。
// - 所有していないパス・メソッドの変種は 404。
// テストデータは contracts/ 配下の共有フィクスチャ JSON（【推測】コントロールプレーン側と共有する契約）。
const fixtures = JSON.parse(
  readFileSync(
    new URL('./contracts/managed-csi-v1.fixtures.json', import.meta.url),
    'utf8',
  ),
) as {
  boot: unknown;
  attestationRequest: Record<string, unknown>;
  expectedPod: ManagedCsiPodIdentity;
  attestationResponse: { mount: ManagedCsiMountReceipt };
};
const boot = parseManagedCsiBoot(fixtures.boot);
const servers: Server[] = [];

// 【補足】Kubernetes の Downward API で注入される Pod 情報（UID・名前空間・ノード名）を環境変数で模擬する。
// attest ルートの登録時にこれらが読まれ、証明に含める Pod の身元として使われる。
beforeEach(() => {
  vi.stubEnv('QWEN_POD_UID', fixtures.expectedPod.uid);
  vi.stubEnv('QWEN_POD_NAMESPACE', fixtures.expectedPod.namespace);
  vi.stubEnv('QWEN_NODE_NAME', fixtures.expectedPod.nodeName);
});

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
          server.closeAllConnections();
        }),
    ),
  );
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// 【補足】テスト用 HTTP サーバーを起動するヘルパー。
// - ManagedCsiMount の observe（実マウントの観測）はモックし、常にフィクスチャの証明を返す。
//   isAvailable getter も true に固定する（vi.spyOn の第 3 引数 'get' で getter を差し替えられる）。
// - 3 つのルートを登録し、ownedManagedRuntimeRouteGate で「所有するルート以外は 404」にする。
// - 戻り値の observer / availability / executor で、各テストが呼び出し回数や状態を確認・変更できる。
async function endpoint(
  executor = new ManagedToolExecutor(async () => undefined),
) {
  const app = express();
  const mount = new ManagedCsiMount(
    boot.context.mountRoot,
    boot.storage.diskSerial,
  );
  const observer = vi
    .spyOn(mount, 'observe')
    .mockResolvedValue(fixtures.attestationResponse.mount);
  const availability = vi
    .spyOn(mount, 'isAvailable', 'get')
    .mockReturnValue(true);
  registerManagedCsiAttestationRoute(app, boot, mount);
  registerManagedCsiDrainRoute(app, boot, executor);
  registerManagedCsiAckRoute(app, boot, executor);
  const server = createServer(
    ownedManagedRuntimeRouteGate(app, [
      MANAGED_CSI_ATTEST_ROUTE,
      MANAGED_CSI_DRAIN_ROUTE,
      MANAGED_CSI_ACK_ROUTE,
    ]),
  );
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Missing server address.');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    observer,
    availability,
    executor,
  };
}

// 【補足】正しい認証ヘッダー一式。各テストはこれを基準に一部だけ上書きして異常系を作る。
const headers = {
  Authorization: `Bearer ${boot.context.token}`,
  'Cache-Control': 'no-store',
  'Content-Type': 'application/json',
  'X-Qwen-Managed-Lease-Id': boot.context.leaseId,
  'X-Qwen-Managed-Lease-Epoch': String(boot.context.epoch),
};

describe('private CSI attestation HTTP boundary', () => {
  // 【補足】正常系: 正しいヘッダーと予約情報で POST すると 200・no-store で、フィクスチャどおりの証明を返し、
  // マウント観測（observer）がちょうど 1 回行われることを検証。
  it('returns the closed receipt only after an authenticated original reservation observation', async () => {
    const { origin, observer } = await endpoint();
    const response = await fetch(origin + MANAGED_CSI_ATTEST_PATH, {
      method: 'POST',
      headers,
      body: JSON.stringify(fixtures.attestationRequest),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual(fixtures.attestationResponse);
    expect(observer).toHaveBeenCalledTimes(1);
  });

  // 【補足】ヘッダー異常ごとのステータス: トークン違い 401、リース ID/エポック違い 409
  // （'01' は数値としては 1 だが先頭ゼロの非正規表記なので不一致扱い）、Cache-Control 違い 400。
  // どの場合もマウント観測の前に拒否されることを確認する。
  it.each([
    { Authorization: 'Bearer other', status: 401 },
    { 'X-Qwen-Managed-Lease-Id': 'other', status: 409 },
    { 'X-Qwen-Managed-Lease-Epoch': '01', status: 409 },
    { 'Cache-Control': 'max-age=1', status: 400 },
  ])(
    'refuses incorrect credentials or headers before observing the mount',
    async ({ status, ...override }) => {
      const { origin, observer } = await endpoint();
      const response = await fetch(origin + MANAGED_CSI_ATTEST_PATH, {
        method: 'POST',
        headers: { ...headers, ...override },
        body: JSON.stringify(fixtures.attestationRequest),
      });
      expect(response.status).toBe(status);
      expect(observer).not.toHaveBeenCalled();
    },
  );

  // 【補足】本文異常ごとのステータス: 別の予約 ID や余分なキーは 409、壊れた JSON は 400、
  // 17KiB の本文はサイズ上限超過で 413。いずれも観測前に拒否し、応答にトークンを含めない。
  it.each([
    {
      body: JSON.stringify({
        ...fixtures.attestationRequest,
        reservationId: 'other',
      }),
      status: 409,
    },
    {
      body: JSON.stringify({ ...fixtures.attestationRequest, extra: true }),
      status: 409,
    },
    { body: '{invalid', status: 400 },
    { body: ' '.repeat(17 * 1024), status: 413 },
  ])(
    'refuses malformed or crossed reservations before observing',
    async ({ body, status }) => {
      const { origin, observer } = await endpoint();
      const response = await fetch(origin + MANAGED_CSI_ATTEST_PATH, {
        method: 'POST',
        headers,
        body,
      });
      expect(response.status).toBe(status);
      expect(observer).not.toHaveBeenCalled();
      expect(await response.text()).not.toContain(boot.context.token);
    },
  );

  // 【補足】観測の失敗（内部の詳細を含む例外）と、観測結果のデバイス番号が期待と食い違う場合の両方で、
  // 中身を伏せた（redact した）同じ定型エラー 409 'managed_csi_mount_unavailable' を返すことを検証。
  it('redacts observer failures and rejects inconsistent device receipts', async () => {
    const { origin, observer } = await endpoint();
    observer
      .mockRejectedValueOnce(new Error('private volume and path detail'))
      .mockResolvedValueOnce({
        ...fixtures.attestationResponse.mount,
        rootDevice: '1',
      });
    for (let index = 0; index < 2; index++) {
      const response = await fetch(origin + MANAGED_CSI_ATTEST_PATH, {
        method: 'POST',
        headers,
        body: JSON.stringify(fixtures.attestationRequest),
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        code: 'managed_csi_mount_unavailable',
        error: 'Managed CSI mount is unavailable.',
      });
    }
  });

  // 【補足】観測の途中で（別の観測によって）マウントがフェンス＝使用不可になった場合、観測結果自体は
  // 正常でも証明を返さず 409 にすることを検証。観測後に isAvailable を再確認していることを示す。
  it('refuses a receipt after another observation permanently fenced the mount', async () => {
    const { origin, observer, availability } = await endpoint();
    observer.mockImplementationOnce(async () => {
      availability.mockReturnValue(false);
      return fixtures.attestationResponse.mount;
    });
    const response = await fetch(origin + MANAGED_CSI_ATTEST_PATH, {
      method: 'POST',
      headers,
      body: JSON.stringify(fixtures.attestationRequest),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      code: 'managed_csi_mount_unavailable',
      error: 'Managed CSI mount is unavailable.',
    });
  });

  // 【補足】GET や末尾スラッシュ付きのパスなど、登録していない変種は 404 になり観測もされないことを検証。
  it('keeps unowned paths and methods closed', async () => {
    const { origin, observer } = await endpoint();
    for (const [method, path] of [
      ['GET', MANAGED_CSI_ATTEST_PATH],
      ['POST', `${MANAGED_CSI_ATTEST_PATH}/`],
    ]) {
      const response = await fetch(origin + path, { method, headers });
      expect(response.status).toBe(404);
    }
    expect(observer).not.toHaveBeenCalled();
  });

  // 【補足】Pod 情報の環境変数が空だと、ルート登録（＝待ち受け開始前）の時点で例外になることを検証。
  // 身元の分からないまま証明を出すワーカーが起動しないようにするため。
  it.each(['QWEN_POD_UID', 'QWEN_POD_NAMESPACE', 'QWEN_NODE_NAME'])(
    'refuses absent or invalid downward identity %s before listening',
    (name) => {
      vi.stubEnv(name, '');
      expect(() =>
        registerManagedCsiAttestationRoute(
          express(),
          boot,
          new ManagedCsiMount('/workspace', boot.storage.diskSerial),
        ),
      ).toThrow();
    },
  );
});

// 【補足】drain ルート（ワーカー退役のための新規受付の封鎖 = seal）のテスト。
// body() は退役 ID 付きの正しい drain 要求（operation: 'seal' または 'status'）を作り、post() はそれを送るヘルパー。
describe('private CSI admission seal HTTP boundary', () => {
  const retirementId = '12345678-1234-5678-9abc-000000000001';
  const body = (operation: 'seal' | 'status' = 'seal') =>
    createManagedCsiDrainRequest(
      boot,
      fixtures.expectedPod,
      retirementId,
      operation,
    );
  const post = (origin: string, value: unknown, override = {}) =>
    fetch(origin + MANAGED_CSI_DRAIN_PATH, {
      method: 'POST',
      headers: { ...headers, ...override },
      body: JSON.stringify(value),
    });

  // 【補足】封鎖のライフサイクルを検証する:
  // 1. 封鎖前の status 照会は 409（まだ退役が始まっていない）で、受付は開いたまま。
  // 2. seal すると 200 で DRAINING / QUIESCENT（実行中の作業なし）の観測結果を返し、受付が閉じる。
  //    DRAINED（完了）とはまだ言わない。トークンも含めない。
  // 3. 同じ退役 ID での seal / status の再送は同じ結果を返す（冪等）。別の退役 ID は 409。
  // 4. 封鎖後も attest ルートは使える（ワーカーの身元と待ち受けは維持される）。
  it('seals exactly one operation while keeping the original identity and listener available', async () => {
    const { origin, executor, observer } = await endpoint();
    expect((await post(origin, body('status'))).status).toBe(409);
    expect(executor.isAdmissionOpen).toBe(true);
    const first = await post(origin, body());
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('no-store');
    const observation = await first.json();
    expect(observation).toMatchObject({
      retirementId,
      state: 'DRAINING',
      workState: 'QUIESCENT',
      pendingStarts: 0,
      pendingInvocations: 0,
      blockers: [],
      storage: boot.storage,
      pod: fixtures.expectedPod,
    });
    expect(JSON.stringify(observation)).not.toContain(boot.context.token);
    expect(JSON.stringify(observation)).not.toContain('DRAINED');
    expect(executor.isAdmissionOpen).toBe(false);
    expect(await (await post(origin, body())).json()).toEqual(observation);
    expect(await (await post(origin, body('status'))).json()).toEqual(
      observation,
    );
    expect(
      (
        await post(origin, {
          ...body(),
          retirementId: '12345678-1234-5678-9abc-000000000002',
        })
      ).status,
    ).toBe(409);
    expect(executor.isAdmissionOpen).toBe(false);
    expect(observer).not.toHaveBeenCalled();
    const attest = await fetch(origin + MANAGED_CSI_ATTEST_PATH, {
      method: 'POST',
      headers,
      body: JSON.stringify(fixtures.attestationRequest),
    });
    expect(attest.status).toBe(200);
  });

  it.each([
    { override: { Authorization: 'Bearer other' }, status: 401 },
    { override: { 'X-Qwen-Managed-Lease-Id': 'other' }, status: 409 },
    { override: { 'X-Qwen-Managed-Lease-Epoch': '04' }, status: 409 },
    { override: { 'Cache-Control': 'max-age=1' }, status: 400 },
    // 【補足】認証ヘッダーが不正なら、封鎖せず（受付は開いたまま）拒否されることを検証。
  ])('authenticates before sealing', async ({ override, status }) => {
    const { origin, executor } = await endpoint();
    expect((await post(origin, body(), override)).status).toBe(status);
    expect(executor.isAdmissionOpen).toBe(true);
  });

  it.each([
    { change: { extra: true }, status: 400 },
    { change: { retirementId: 'not-a-uuid' }, status: 400 },
    { change: { operation: 'close' }, status: 400 },
    { change: { protocolVersion: 2 }, status: 409 },
    {
      change: {
        context: { ...body().context, runtimeIncarnation: 'replacement' },
      },
      status: 409,
    },
    { change: { context: { ...body().context, epoch: 5 } }, status: 409 },
    {
      change: { storage: { ...boot.storage, reservationRevision: '2' } },
      status: 409,
    },
    {
      change: {
        pod: {
          ...fixtures.expectedPod,
          uid: '12345678-1234-5678-9abc-000000000003',
        },
      },
      status: 409,
    },
  ])(
    // 【補足】形式の誤り（余分なキー・UUID でない退役 ID・未知の operation）は 400、
    // 値の取り違え（プロトコル版・ランタイムの世代・エポック・予約リビジョン・Pod UID の不一致）は 409。
    // いずれも封鎖せず、応答にトークンを含めないことを確認する。
    'refuses crossed or malformed original pins before sealing',
    async ({ change, status }) => {
      const { origin, executor } = await endpoint();
      const response = await post(origin, { ...body(), ...change });
      expect(response.status).toBe(status);
      expect(await response.text()).not.toContain(boot.context.token);
      expect(executor.isAdmissionOpen).toBe(true);
    },
  );

  it.each([
    { raw: '{invalid', status: 400 },
    { raw: JSON.stringify(body()) + '{}', status: 400 },
    { raw: ' '.repeat(17 * 1024), status: 413 },
    // 【補足】壊れた JSON、JSON の後ろに余計な文字列が続くもの、サイズ超過の本文を、封鎖せず拒否することを検証。
  ])('rejects invalid wire bodies without sealing', async ({ raw, status }) => {
    const { origin, executor } = await endpoint();
    const response = await fetch(origin + MANAGED_CSI_DRAIN_PATH, {
      method: 'POST',
      headers,
      body: raw,
    });
    expect(response.status).toBe(status);
    expect(await response.text()).not.toContain(boot.context.token);
    expect(executor.isAdmissionOpen).toBe(true);
  });

  // 【補足】drain ルートでも、GET や末尾スラッシュ付きのパスは 404 で、封鎖されないことを検証。
  it('keeps unowned drain methods and path variants closed', async () => {
    const { origin, executor } = await endpoint();
    for (const [method, path] of [
      ['GET', MANAGED_CSI_DRAIN_PATH],
      ['POST', `${MANAGED_CSI_DRAIN_PATH}/`],
    ]) {
      const response = await fetch(origin + path, { method, headers });
      expect(response.status).toBe(404);
    }
    expect(executor.isAdmissionOpen).toBe(true);
  });
});

// 【補足】ACK ルート用の共有フィクスチャ。request は ACK 要求、response は期待される応答、
// input / capture は事前に実行しておくシェルツールの入力と出力捕捉設定。
const ackFixture = JSON.parse(
  readFileSync(
    new URL(
      './contracts/managed-csi-worker-ack-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as {
  request: ManagedCsiAckRequest;
  response: ManagedCsiAckResponse;
  input: Record<string, unknown>;
  capture: LocalShellCaptureRequest['capture'];
};

// 【補足】ACK テストの前提状態を作るヘルパー。手順:
// 1. 出力捕捉（prepare）とシェルツール（execute）をダミーにした ManagedToolExecutor を作る。
//    捕捉の finalize は deliveryStatus: 'pending'（コントロールプレーンへの引き渡し待ち）の結果を返す。
// 2. executeV3 で run_shell_command を 1 回実行し、ACK 待ちの実行結果を作る。
// 3. sealAdmission で受付を封鎖する（退役中のワーカーに ACK が届く状況を再現）。
// 4. その executor で HTTP サーバーを起動して返す。
async function ackEndpoint() {
  const identity = { ...ackFixture.response.captureIdentity };
  const prepare = vi.fn(async () => ({
    identity,
    sink: {
      identity,
      finalize: async () => ({
        executionStatus: 'success',
        responseParts: [],
        capture: {
          captureStatus: 'complete',
          captureReason: null,
          deliveryStatus: 'pending',
          previewTruncated: false,
          manifest: ackFixture.request.acknowledgement.manifest,
        },
      }),
    } as unknown as ManagedShellCaptureSink,
  }));
  const execute = vi.fn(async () => ({
    llmContent: 'original result',
    returnDisplay: 'original result',
  }));
  const executor = new ManagedToolExecutor(
    async () => ({
      sessionId: ackFixture.request.reference.sessionId,
      admitsDirectory: () => true,
      tools: new Map([
        [
          'run_shell_command',
          {
            validateToolParams: () => null,
            build: () => ({ execute }),
          } as unknown as AnyDeclarativeTool,
        ],
      ]),
    }),
    { prepare },
  );
  await executor.executeV3({
    reference: ackFixture.request.reference,
    capture: ackFixture.capture,
    toolName: 'run_shell_command',
    input: ackFixture.input,
  });
  executor.sealAdmission(ackFixture.request.retirementId);
  return { ...(await endpoint(executor)), prepare, execute };
}

describe('owned original CSI worker ACK HTTP boundary', () => {
  const post = (
    origin: string,
    body: unknown = ackFixture.request,
    override = {},
  ) =>
    fetch(origin + MANAGED_CSI_ACK_PATH, {
      method: 'POST',
      headers: { ...headers, ...override },
      body: JSON.stringify(body),
    });
  // 【補足】正常系: ACK を送ると 200・no-store・JSON で、実行器の acknowledgeOriginalCsi が作った JSON 文字列が
  // そのまま（バイト単位で同じに）返ることを検証。再送しても同じ応答（冪等）。
  // ACK 後は配信状態が 'committed' になり、drain 観測は BLOCKED（未完了の作業ありとして退役を止める）になる。
  // ツールの準備・実行は最初の 1 回だけで、ACK によって再実行されないことも確認する。
  it('sends the exact synchronously checked original tuple and preserves generic status/ACK replay', async () => {
    const { origin, executor, prepare, execute, observer } =
      await ackEndpoint();
    const confirmer = vi.spyOn(executor, 'acknowledgeOriginalCsi');
    const response = await post(origin);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('content-type')).toContain('application/json');
    const raw = await response.text();
    expect(raw).toBe(confirmer.mock.results[0].value.json);
    expect(JSON.parse(raw)).toEqual(ackFixture.response);
    expect(raw).not.toContain(boot.context.token);
    expect(await (await post(origin)).json()).toEqual(ackFixture.response);
    expect(
      executor.statusV3(ackFixture.request.reference).result?.capture
        ?.deliveryStatus,
    ).toBe('committed');
    expect(
      executor.getDrainObservation(ackFixture.request.retirementId).workState,
    ).toBe('BLOCKED');
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(observer).not.toHaveBeenCalled();
  });
  it.each([
    [{ Authorization: 'Bearer wrong' }, 401],
    [{ 'X-Qwen-Managed-Lease-Id': 'wrong' }, 409],
    [{ 'X-Qwen-Managed-Lease-Epoch': '04' }, 409],
    [{ 'Cache-Control': 'max-age=1' }, 400],
  ])(
    // 【補足】認証・リースのヘッダーが不正なら、acknowledgeV3（状態を変更するセッター）を呼ばず、
    // 配信状態は 'pending' のまま残ることを検証。
    'authenticates the original lease before confirming',
    async (override, status) => {
      const { origin, executor } = await ackEndpoint();
      const setter = vi.spyOn(executor, 'acknowledgeV3');
      expect((await post(origin, ackFixture.request, override)).status).toBe(
        status,
      );
      expect(setter).not.toHaveBeenCalled();
      expect(
        executor.statusV3(ackFixture.request.reference).result?.capture
          ?.deliveryStatus,
      ).toBe('pending');
    },
  );
  it.each([
    [{ extra: true }, 400],
    [{ retirementId: 'bad' }, 400],
    [{ retirementId: '550e8400-e29b-41d4-a716-446655440001' }, 409],
    [
      {
        context: {
          ...ackFixture.request.context,
          runtimeIncarnation: 'replacement',
        },
      },
      409,
    ],
    [
      { storage: { ...ackFixture.request.storage, reservationRevision: '2' } },
      409,
    ],
    [
      { reference: { ...ackFixture.request.reference, callId: 'missing' } },
      409,
    ],
    [
      {
        acknowledgement: {
          ...ackFixture.request.acknowledgement,
          deliveryStatus: 'blocked',
        },
      },
      400,
    ],
  ])(
    // 【補足】形式の誤り（余分なキー・不正な退役 ID・不正な deliveryStatus）は 400、
    // 取り違え（別の退役 ID・ランタイム世代・予約リビジョン・存在しない callId）は 409 で、セッターを呼ばないことを検証。
    'refuses malformed and crossed original tuples before setter',
    async (change, status) => {
      const { origin, executor } = await ackEndpoint();
      const setter = vi.spyOn(executor, 'acknowledgeV3');
      const response = await post(origin, { ...ackFixture.request, ...change });
      expect(response.status).toBe(status);
      expect(await response.text()).not.toContain(boot.context.token);
      expect(setter).not.toHaveBeenCalled();
    },
  );
  it.each([
    ['{bad', 400],
    [JSON.stringify(ackFixture.request) + '{}', 400],
    [' '.repeat(17 * 1024), 413],
  ])(
    // 【補足】壊れた JSON・後続ゴミ付き JSON・サイズ超過の本文は、確認処理の前に拒否されることを検証。
    'rejects bounded malformed JSON before confirmation',
    async (raw, status) => {
      const { origin, executor } = await ackEndpoint();
      const setter = vi.spyOn(executor, 'acknowledgeV3');
      const response = await fetch(origin + MANAGED_CSI_ACK_PATH, {
        method: 'POST',
        headers,
        body: raw,
      });
      expect(response.status).toBe(status);
      expect(setter).not.toHaveBeenCalled();
    },
  );
  // 【補足】実行記録を持たない新しい実行器（再起動後のワーカー相当）では ACK を確認できず 409 になることと、
  // GET・末尾スラッシュ・クエリ文字列付きの変種が 404 になることを検証。
  it('does not confirm a restarted missing entry and keeps method/path variants unowned', async () => {
    const { origin, executor } = await endpoint();
    executor.sealAdmission(ackFixture.request.retirementId);
    expect((await post(origin)).status).toBe(409);
    for (const [method, path] of [
      ['GET', MANAGED_CSI_ACK_PATH],
      ['POST', MANAGED_CSI_ACK_PATH + '/'],
      ['POST', MANAGED_CSI_ACK_PATH + '?extra=1'],
    ]) {
      expect((await fetch(origin + path, { method, headers })).status).toBe(
        404,
      );
    }
  });
});

// 【補足】ACK 本文の数値表現の厳格さを検証する。'7.0' や '7e0'、'7.0000000000000001'（JS の数値では 7 に丸まる）
// のような非正規な表記は、JSON.parse 後には同じ値に見えてしまうため、生の文字列の段階で 400 として拒否する。
// 重複キー（JSON.parse では後勝ちで 1 つにまとめられてしまう）も同様に拒否する。
// 【補足】別実装（コントロールプレーン側）と数値の解釈がずれると、同じ ACK が別の意味に取られる恐れがあるため。
describe('CSI-only exact original ACK wire numbers', () => {
  it.each([
    ['historyRevision', '7.0000000000000001'],
    ['epoch', '4.0000000000000001'],
    ['schemaVersion', '1.0000000000000001'],
    ['byteLength', '1024.0000000000000001'],
    ['protocolVersion', '1.0000000000000001'],
    ['historyRevision', '7.0'],
    ['historyRevision', '7e0'],
  ])(
    'rejects the raw noncanonical number %s=%s before mutation',
    async (field, literal) => {
      const { origin, executor } = await ackEndpoint();
      const setter = vi.spyOn(executor, 'acknowledgeV3');
      const raw = JSON.stringify(ackFixture.request).replace(
        new RegExp('"' + field + '":[0-9]+'),
        '"' + field + '":' + literal,
      );
      const response = await fetch(origin + MANAGED_CSI_ACK_PATH, {
        method: 'POST',
        headers,
        body: raw,
      });
      expect(response.status).toBe(400);
      expect(setter).not.toHaveBeenCalled();
      expect(
        executor.statusV3(ackFixture.request.reference).result?.capture
          ?.deliveryStatus,
      ).toBe('pending');
    },
  );
  it('rejects duplicate JSON fields rather than collapsing them into one ACK', async () => {
    const { origin, executor } = await ackEndpoint();
    const setter = vi.spyOn(executor, 'acknowledgeV3');
    const raw = JSON.stringify(ackFixture.request).replace(
      '"historyRevision":7',
      '"historyRevision":7,"historyRevision":7',
    );
    const response = await fetch(origin + MANAGED_CSI_ACK_PATH, {
      method: 'POST',
      headers,
      body: raw,
    });
    expect(response.status).toBe(400);
    expect(setter).not.toHaveBeenCalled();
  });
});
