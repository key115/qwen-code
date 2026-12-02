/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Runtime ワーカーを「コンテナ起動モード」
// （cli.ts が `--container-boot <path>` 付きで runManagedRuntimeAttestationWorker() を呼ぶ経路）で
// 動かしたときの振る舞いを検証するテスト。対象は managed-runtime-attestation-worker.ts の
// readManagedRuntimeContainerBoot() / startManagedRuntimeAttestationWorker() /
// runManagedRuntimeAttestationWorker()。
// 主な検証観点:
//   1. boot ファイル（v1 / v3=CSI）の読み取りと厳格な検証（不正・過大・相対パスはすべて同じ秘匿エラー）
//   2. コンテナモードでは固定ポート 43190・0.0.0.0 で待ち受け、Bearer トークン認証付きで attestation を返す
//   3. CSI の drain（seal）後に、context 再インストール・publisher 登録・activation が 409 で拒否される
//   4. エラー時に boot トークンなどの秘密値がメッセージや stderr に漏れない
// 関連ファイル: managed-csi-envelope.ts（CSI boot / drain リクエスト）、managed-workspace-activation.ts、
// managed-shell-publisher.ts、remote-shell-result-publication.ts。
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  readManagedRuntimeContainerBoot,
  readManagedRuntimeWorkerBoot,
  runManagedRuntimeAttestationWorker,
  startManagedRuntimeAttestationWorker,
  type ManagedRuntimeWorkerBoot,
} from './managed-runtime-attestation-worker.js';
import {
  parseManagedCsiBoot,
  createManagedCsiDrainRequest,
  MANAGED_CSI_DRAIN_PATH,
  type ManagedCsiPodIdentity,
  type ManagedCsiMountReceipt,
} from './managed-csi-envelope.js';
import { ManagedCsiMount } from './managed-csi-mount.js';
import { computeManagedContextDigest } from './managed-workspace-binding.js';
import {
  WORKSPACE_CAPABILITY_DIGEST,
  WORKSPACE_CONTEXT_CONFIG_REF,
  WORKSPACE_EXECUTION_PROFILE,
  WORKSPACE_ACTIVATION_ROUTE,
} from './managed-workspace-activation.js';
import {
  RemoteShellResultPublisher,
  PUBLICATION_INSTALL_ROUTE,
} from './remote-shell-result-publication.js';
import {
  ManagedShellPublisherRegistry,
  MANAGED_SHELL_PUBLISHER_ROUTE,
} from './managed-shell-publisher.js';

// 【補足】directories: 各テストで作った一時ディレクトリ。afterEach でまとめて削除する。
// boot: v1 形式（セッション分離 isolationClass='session'）の正常な boot ペイロード。
// `satisfies ManagedRuntimeWorkerBoot` は「型に適合するかだけ検査し、推論されたリテラル型は保つ」
// TypeScript の構文（Java のキャストと違い、値の型を広げない）。
const directories: string[] = [];
const boot = {
  type: 'boot',
  version: 1,
  token: 'container-private-token',
  runtimeInstanceId: 'runtime',
  runtimeIncarnation: 'incarnation',
  leaseId: 'lease',
  epoch: 1,
  provisionRequestId: 'request',
  tenantId: 'tenant',
  workspaceId: 'workspace',
  workspaceGeneration: '1',
  workspaceCwd: '/workspace',
  capabilityDigest: `sha256:${'a'.repeat(64)}`,
  isolationClass: 'session',
} satisfies ManagedRuntimeWorkerBoot;

// 【補足】各テスト後に spy/mock と vi.stubEnv で差し替えた環境変数を元に戻し、
// 一時ディレクトリを削除する（splice(0) で配列を空にしつつ中身を取り出す）。
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true })),
  );
});

// 【補足】指定内容の boot.json を一時ディレクトリに書き、その絶対パスを返すヘルパー。
// readManagedRuntimeContainerBoot() は絶対パスのみ受け付けるため、ここで絶対パスを作る。
async function bootFile(contents: string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), 'qwen-container-boot-'));
  directories.push(directory);
  const filename = path.join(directory, 'boot.json');
  await writeFile(filename, contents);
  return filename;
}

// The fixed container port 43190 collides with whatever else holds it on a
// shared CI host (EADDRINUSE, #13775): keep asserting the requested
// (43190, '0.0.0.0') bind while the real socket binds an ephemeral port on
// the requested host, the pattern managed-runtime-attestation-worker.test.ts
// established. Only the port is overridden — forcing loopback here would
// make the ready.url host assertion below self-referential.
//
// 日本語
// 固定のコンテナポート 43190 は、共有 CI ホスト上でそのポートを掴んでいる他プロセスと衝突する
// （EADDRINUSE, #13775）。そこで「(43190, '0.0.0.0') で bind を要求したこと」はアサートし続けつつ、
// 実際のソケットは要求されたホスト上のエフェメラル（一時）ポートに bind させる。これは
// managed-runtime-attestation-worker.test.ts で確立したパターン。上書きするのはポートだけ —
// ここでループバックを強制すると、下の ready.url のホストに関するアサーションが自己言及的
// （自分で決めた値を自分で確認するだけ）になってしまう。
// 【補足】Server.prototype.listen を spy し、第 1 引数（ポート）だけ 0（OS に空きポートを選ばせる）
// に差し替えて本物の listen を Reflect.apply で呼ぶ。spy の呼び出し記録には元の引数が残るので、
// toHaveBeenCalledWith(43190, '0.0.0.0') で「本来要求したポート」を検証できる。
function mockEphemeralListen() {
  const nativeListen = Server.prototype.listen;
  return vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
    this: Server,
    ...args: unknown[]
  ) {
    return Reflect.apply(nativeListen, this, [0, ...args.slice(1)]);
  });
}

describe('Managed Runtime container entry', () => {
  // 【補足】boot v3（CSI マウント付き boot。中に v2 の context を内包）で実際に起動したワーカーで、
  // drain（seal）ゲートが配線されていること、かつ v2 由来のルート（context install /
  // activation / publisher）の所有関係が保たれていることを検証する統合寄りのテスト。
  // 流れ:
  //   1. 共有フィクスチャ（contracts/managed-csi-v1.fixtures.json）から CSI boot を作り、
  //      capabilityDigest をワークスペース実行用のものに差し替える
  //   2. Pod の身元（UID / namespace / node 名）を環境変数で与え、ManagedCsiMount の
  //      observe / isAvailable / resolve をモックして Linux の実マウント無しで起動できるようにする
  //   3. context install → activate → shell publisher 登録 をそれぞれ 200 で成功させる
  //   4. drain(seal) を送り、publisher 登録済みのため BLOCKED（publication_lifecycle_unqualified）になることを確認
  //   5. seal 後は publisher 再登録・新しい context install・activate が 409、同一 install の再送（replay）は
  //      同じ receipt を返す冪等動作、release は 200 で許可されることを確認
  //   6. CSI でない（v2 context のみ）ワーカーには drain ルート自体が無く 404 になることを確認
  it('wires the gate in the actual boot3 startup while preserving boot2 route ownership', async () => {
    const fixtures = JSON.parse(
      await readFile(
        new URL('./contracts/managed-csi-v1.fixtures.json', import.meta.url),
        'utf8',
      ),
    ) as {
      boot: unknown;
      expectedPod: ManagedCsiPodIdentity;
      attestationResponse: { mount: ManagedCsiMountReceipt };
    };
    const fixture = parseManagedCsiBoot(fixtures.boot);
    const boot = parseManagedCsiBoot({
      ...fixture,
      context: {
        ...fixture.context,
        capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
      },
    });
    vi.stubEnv('QWEN_POD_UID', fixtures.expectedPod.uid);
    vi.stubEnv('QWEN_POD_NAMESPACE', fixtures.expectedPod.namespace);
    vi.stubEnv('QWEN_NODE_NAME', fixtures.expectedPod.nodeName);
    // 【補足】body(): drain（seal）リクエストの本文を作る関数。retirementId は退役操作の識別子。
    // headers: Bearer トークンとリース ID / エポックを持つ認証ヘッダー（ワーカーはこれを照合する）。
    // post(): 指定 origin の drain パスへ POST するヘルパー。
    const retirementId = '12345678-1234-5678-9abc-000000000001';
    const body = () =>
      createManagedCsiDrainRequest(
        boot,
        fixtures.expectedPod,
        retirementId,
        'seal',
      );
    const headers = {
      Authorization: `Bearer ${boot.context.token}`,
      'Cache-Control': 'no-store',
      'Content-Type': 'application/json',
      'X-Qwen-Managed-Lease-Id': boot.context.leaseId,
      'X-Qwen-Managed-Lease-Epoch': String(boot.context.epoch),
    };
    const post = (origin: string, value: unknown) =>
      fetch(origin + MANAGED_CSI_DRAIN_PATH, {
        method: 'POST',
        headers,
        body: JSON.stringify(value),
      });
    // 【補足】CSI マウントの観測・可用性・ルート解決をモックし、テスト環境（非 Linux や
    // 実ボリューム無し）でもマウント済みとして起動させる。'get' 指定は getter プロパティの spy。
    vi.spyOn(ManagedCsiMount.prototype, 'observe').mockResolvedValue(
      fixtures.attestationResponse.mount,
    );
    vi.spyOn(ManagedCsiMount.prototype, 'isAvailable', 'get').mockReturnValue(
      true,
    );
    vi.spyOn(ManagedCsiMount.prototype, 'resolve').mockResolvedValue(
      boot.context.mountRoot,
    );
    // 【補足】publicationInstall: 旧来の結果公開（RemoteShellResultPublisher）のインストールが
    // 呼ばれないことを最後に確認するための spy。localPublications はワーカー所有の
    // publisher レジストリで、登録状態（hasInstalledPublication）を外から観測できる。
    // 第 4 引数 true は containerMode（固定ポート 43190 / 0.0.0.0 で待ち受け）。
    const listen = mockEphemeralListen();
    const publicationInstall = vi.spyOn(
      RemoteShellResultPublisher.prototype,
      'install',
    );
    const localPublications = new ManagedShellPublisherRegistry();
    const worker = await startManagedRuntimeAttestationWorker(
      boot,
      undefined,
      localPublications,
      true,
    );
    try {
      expect(listen).toHaveBeenCalledWith(43190, '0.0.0.0');
      const binding = {
        tenantId: boot.context.tenantId,
        workspaceId: boot.context.workspaceId,
        workspaceGeneration: boot.context.workspaceGeneration,
        storageId: boot.context.storageId,
        cwdRelative: '.',
        contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
        contextRevision: '1',
      };
      // 【補足】binding（テナント・ワークスペース・ストレージ等の束縛情報）からダイジェストを計算し、
      // v3 context install の本文 installation を組み立てる。ワーカー側も同じ計算で照合する。
      const contextDigest = computeManagedContextDigest(binding);
      const installation = {
        protocolVersion: 3,
        managedContext: 'managed-context/1',
        operationId: 'install-original',
        sessionId: 'session-original',
        binding,
        contextDigest,
      };
      const send = (route: string, value: unknown) =>
        fetch(worker.ready.url + route, {
          method: 'POST',
          headers,
          body: JSON.stringify(value),
        });
      // 【補足】手順 3: context をインストールし、返ってきた receipt を後の replay 比較用に保存する。
      const installPath = '/internal/managed-runtime/v3/context';
      const original = await send(installPath, installation);
      expect(original.status).toBe(200);
      const receipt: unknown = await original.json();
      const activation = {
        protocolVersion: 1,
        profile: WORKSPACE_EXECUTION_PROFILE,
        sessionId: installation.sessionId,
        contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
        contextDigest,
        operation: 'activate',
      };
      expect(
        (await send(WORKSPACE_ACTIVATION_ROUTE.path, activation)).status,
      ).toBe(200);
      const publisherInstallation = {
        protocolVersion: 3,
        toolResult: 'managed-tool-result/1',
        sessionId: installation.sessionId,
        publisher: {
          url: 'http://127.0.0.1:4567/internal/hosted-shell-publisher/v1',
          token: 'A'.repeat(43),
        },
      };
      expect(localPublications.hasInstalledPublication).toBe(false);
      expect(
        (await send(MANAGED_SHELL_PUBLISHER_ROUTE.path, publisherInstallation))
          .status,
      ).toBe(200);
      expect(localPublications.hasInstalledPublication).toBe(true);
      // 【補足】手順 4: seal を要求。実行中の開始/呼び出しは 0 件だが、publisher が登録済みで
      // そのライフサイクルが drain に対して保証されていないため BLOCKED で返る。
      const sealed = await post(worker.ready.url, body());
      expect(sealed.status).toBe(200);
      expect(await sealed.json()).toMatchObject({
        workState: 'BLOCKED',
        pendingStarts: 0,
        pendingInvocations: 0,
        blockers: ['publication_lifecycle_unqualified'],
      });
      // 【補足】手順 5: seal 後は新規の状態変更を拒否する（publisher 再登録 409）。
      // 一方で同一 install の再送は冪等に同じ receipt を返し、release（解放）は許可される。
      // 旧来の結果公開ルートも 409 で、RemoteShellResultPublisher.install は一度も呼ばれない。
      expect(
        (await send(MANAGED_SHELL_PUBLISHER_ROUTE.path, publisherInstallation))
          .status,
      ).toBe(409);
      const replay = await send(installPath, installation);
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual(receipt);
      const install = await send(installPath, {
        ...installation,
        operationId: 'install-new',
        sessionId: 'session-new',
      });
      expect(
        (await send(WORKSPACE_ACTIVATION_ROUTE.path, activation)).status,
      ).toBe(409);
      expect(
        (
          await send(WORKSPACE_ACTIVATION_ROUTE.path, {
            ...activation,
            operation: 'release',
          })
        ).status,
      ).toBe(200);
      expect((await send(PUBLICATION_INSTALL_ROUTE.path, {})).status).toBe(409);
      expect(publicationInstall).not.toHaveBeenCalled();
      expect(install.status).toBe(409);
      expect(await install.json()).toMatchObject({
        code: 'managed_context_unavailable',
      });
    } finally {
      await worker.close();
    }
    // 【補足】手順 6: CSI ではない内側の v2 context だけで起動したワーカーには drain ルートが無い（404）。
    // drain ゲートが boot v3 起動時にだけ配線されることの確認。
    const local = await startManagedRuntimeAttestationWorker(boot.context);
    try {
      expect((await post(local.ready.url, body())).status).toBe(404);
    } finally {
      await local.close();
    }
  });

  // 【補足】boot v3（CSI）はコンテナ boot ファイル経由でのみ受理されることを検証する。
  // stdin 経由（readManagedRuntimeWorkerBoot）や containerMode=false での起動は拒否され、
  // 非 Linux 環境では CSI マウントが使えないため「Managed CSI mount is unavailable.」で失敗する。
  it('decodes boot v3 only through the container file, and keeps its Linux mount gate', async () => {
    const fixtures = JSON.parse(
      await readFile(
        new URL('./contracts/managed-csi-v1.fixtures.json', import.meta.url),
        'utf8',
      ),
    ) as { boot: unknown };
    const csi = parseManagedCsiBoot(fixtures.boot);
    const filename = await bootFile(JSON.stringify(csi));
    expect(await readManagedRuntimeContainerBoot(filename)).toEqual(csi);
    await expect(
      readManagedRuntimeWorkerBoot(Readable.from([JSON.stringify(csi)])),
    ).rejects.toThrow();
    await expect(startManagedRuntimeAttestationWorker(csi)).rejects.toThrow(
      'Managed Runtime worker boot payload is invalid.',
    );
    if (process.platform !== 'linux') {
      await expect(
        startManagedRuntimeAttestationWorker(csi, undefined, undefined, true),
      ).rejects.toThrow('Managed CSI mount is unavailable.');
    }
  });
  // 【補足】v1 boot ファイルを正しく読み取り、読んだ後もファイル内容が変更・削除されていないことを検証する
  // （コンテナ再起動などで再読込される可能性があるため、読み取り専用であることが重要）。
  it('reads the closed v1 boot file without changing or removing it', async () => {
    const contents = JSON.stringify(boot);
    const filename = await bootFile(contents);
    expect(await readManagedRuntimeContainerBoot(filename)).toEqual(boot);
    expect(await readFile(filename, 'utf8')).toBe(contents);
  });

  // 【補足】it.each で次の不正入力をパラメータ化テストする（Java の @ParameterizedTest に相当）:
  // ワークスペース分離・未対応バージョン・未知のフィールド・サイズ上限（32KiB 超）超過・壊れた JSON。
  // どれも同一の固定メッセージで失敗し、トークン等のファイル内容がエラーに含まれないことを確認する。
  it.each([
    JSON.stringify({ ...boot, isolationClass: 'workspace' }),
    JSON.stringify({ ...boot, version: 2 }),
    JSON.stringify({ ...boot, extra: true }),
    `${JSON.stringify(boot)}${' '.repeat(32 * 1024)}`,
    '{"token":"container-private-token",',
  ])(
    'rejects unsupported or oversized boot without exposing bytes',
    async (contents) => {
      const filename = await bootFile(contents);
      await expect(readManagedRuntimeContainerBoot(filename)).rejects.toThrow(
        /^Managed Runtime worker boot payload is invalid\.$/u,
      );
    },
  );

  // 【補足】存在しないパス（パス名に秘密っぽい文字列を含む）と相対パスの両方が、パスを露出しない
  // 固定メッセージで拒否されることを検証する。
  it('redacts missing paths and refuses relative boot filenames', async () => {
    for (const filename of [
      '/missing/container-private-token.json',
      'boot.json',
    ]) {
      await expect(readManagedRuntimeContainerBoot(filename)).rejects.toThrow(
        /^Managed Runtime worker boot payload is invalid\.$/u,
      );
    }
  });

  // 【補足】コンテナモードで 43190/0.0.0.0 に bind 要求し、ready.url は 127.0.0.1 + 実ポートで
  // 公開されること、v2 attest ルートが Bearer トークン無しでは 401、有りでは 200 + no-store で
  // 証明（proof）を返し、その中に boot トークンが含まれないことを検証する。
  it('opens the explicit container port with authenticated attestation', async () => {
    const listen = mockEphemeralListen();
    const worker = await startManagedRuntimeAttestationWorker(
      boot,
      undefined,
      undefined,
      true,
    );
    try {
      expect(listen).toHaveBeenCalledWith(43190, '0.0.0.0');
      const address = listen.mock.results[0]?.value?.address() as AddressInfo;
      expect(worker.ready.url).toBe(`http://127.0.0.1:${address.port}`);
      const url = `${worker.ready.url}/internal/managed-runtime/v2/attest`;
      const body = {
        protocolVersion: 2,
        provisionRequestId: boot.provisionRequestId,
        tenantId: boot.tenantId,
        workspaceId: boot.workspaceId,
        workspaceGeneration: boot.workspaceGeneration,
        workspaceCwd: boot.workspaceCwd,
        capabilityDigest: boot.capabilityDigest,
        isolationClass: boot.isolationClass,
      };
      const headers = {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'x-qwen-managed-lease-id': boot.leaseId,
        'x-qwen-managed-lease-epoch': String(boot.epoch),
      };
      const denied = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
      expect(denied.status).toBe(401);
      const response = await fetch(url, {
        method: 'POST',
        headers: { ...headers, authorization: `Bearer ${boot.token}` },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const proof: unknown = await response.json();
      expect(proof).toMatchObject({
        runtimeInstanceId: boot.runtimeInstanceId,
      });
      expect(JSON.stringify(proof)).not.toContain(boot.token);
    } finally {
      await worker.close();
    }
  });

  // 【補足】コンテナ boot ファイルが読めない場合、runManagedRuntimeAttestationWorker() は例外を投げず、
  // stderr に固定メッセージを書いて process.exitCode=1 にして戻ることを検証する。
  // process.exitCode はグローバル状態なので finally で元の値に戻す。
  it('reports invalid container boot with a redacted error and failing exit code', async () => {
    const savedExitCode = process.exitCode;
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      process.exitCode = undefined;
      await runManagedRuntimeAttestationWorker(
        '/missing/container-private-token.json',
      );
      expect(process.exitCode).toBe(1);
      expect(stderr).toHaveBeenCalledWith(
        'Managed Runtime worker boot payload is invalid.\n',
      );
    } finally {
      process.exitCode = savedExitCode;
    }
  });

  // 【補足】stdin 経由（containerBootPath 未指定）の boot 読み取りで起きたエラーは、そのまま
  // 再 throw されて CLI 側のエラーハンドラーに渡ることを検証する（stderr 出力・exitCode 変更はしない）。
  // process.stdin の非同期イテレーターを、最初の要素で reject するジェネレーターに差し替えている。
  it('preserves the original stdin failure for the CLI error handler', async () => {
    const originalError = new Error('original stdin failure');
    const savedExitCode = process.exitCode;
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    vi.spyOn(process.stdin, Symbol.asyncIterator).mockImplementation(
      async function* () {
        yield await Promise.reject(originalError);
      },
    );

    await expect(runManagedRuntimeAttestationWorker(undefined)).rejects.toBe(
      originalError,
    );
    expect(stderr).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(savedExitCode);
  });

  // 【補足】v1 boot で isolationClass='workspace' はコンテナモードでは非対応のため、
  // リスナーを開く前に拒否されることを検証する。
  it('refuses workspace isolation before opening the container listener', async () => {
    await expect(
      startManagedRuntimeAttestationWorker(
        { ...boot, isolationClass: 'workspace' },
        undefined,
        undefined,
        true,
      ),
    ).rejects.toThrow('Managed Runtime worker boot payload is invalid.');
  });
});
