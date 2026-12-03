/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ManagedCsiMount } from './managed-csi-mount.js';
import type { ManagedCsiMountReceipt } from './managed-csi-envelope.js';
import {
  parseManagedCsiFileBoot,
  MANAGED_CSI_FILE_PREFIX,
} from './managed-csi-file-envelope.js';
import {
  readManagedRuntimeContainerBoot,
  readManagedRuntimeWorkerBoot,
  startManagedRuntimeAttestationWorker,
} from './managed-runtime-attestation-worker.js';
import * as contextWorker from './managed-context-worker.js';
import * as composer from './managed-csi-file-composer.js';
import * as nativeReadback from './managed-csi-native-readback.js';
import * as finalization from './managed-csi-file-finalize-protocol.js';
import {
  CSI_FILE_HISTORY_PATH,
  type CsiFileHistoryObservation,
} from './managed-csi-file-history-protocol.js';
import { ManagedToolExecutor } from './managed-runtime-tool-executor.js';
import { ManagedMonitorRegistry } from './managed-monitor-registry.js';
import * as historyProtocol from './managed-csi-file-history-protocol.js';
import type { ManagedCsiFileWorkerHandle } from './managed-csi-file-worker.js';
import {
  csiHistoryPreparationFixture,
  csiFileHistoryEnvelope,
} from './__tests__/csi-history-preparation-fixture.js';
import {
  computeManagedContextDigest,
  type ManagedContextBinding,
} from './managed-workspace-binding.js';

// 【補足】このファイルの役割: managed-csi-file-worker.ts（CSI ディスク上のファイルを扱う「CSI ファイルワーカー」の
// HTTP サーバー）の結合テスト。startManagedRuntimeAttestationWorker() で実際にワーカーを起動し、fetch で
// 各ルート（context / attest / history / execute / finalize / drain）に要求を送って振る舞いを確認する。
// 大きく 3 つの describe に分かれる:
// 1. boot6 finalization: ワーカー退役時の凍結観測（observe）→ 確定（finalize）の手順と失敗時の扱い。
// 2. CSI2 production construction: 起動・コンテキストのインストール・取り違え拒否・封鎖・close。
// 3. boot5 history: 編集履歴（bind / prepare / snapshot）と execute ルートの所有権・再試行・順序。
// 【補足】テスト名の「labelled ... seams」は、本物の Linux マウント（ManagedCsiMount）・ファイル合成器（composer）・
// ブローカーからの読み戻し（nativeReadback）・保存済み CUT の確認などを、明示的にモック（継ぎ目 = seam で差し替え）
// していることの断り書き。ここで検証しているのは HTTP 境界と状態遷移であり、本物の実環境での適格性ではない。
// boot の版（boot4 / boot5 / boot6）で有効なルートが異なる（例: finalize は boot6 だけ）。

// 【補足】ブローカー読み戻し（native readback）の共有フィクスチャ。インストール済みコンテキストや読み戻し応答に使う。
const nativeFixture = JSON.parse(
  readFileSync(
    new URL(
      './contracts/managed-csi-native-readback-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
);

// 【補足】CSI ファイルワーカー（プロトコル v2）の共有フィクスチャ。各版の boot 文書、Pod 情報、
// 各ルートの正しい要求と期待応答が入っている。`as {...}` で JSON に型を与えている（実行時の検証はしない）。
const fixture = JSON.parse(
  readFileSync(
    new URL('./contracts/managed-csi-files-v2.fixtures.json', import.meta.url),
    'utf8',
  ),
) as {
  boot: unknown;
  executionBoot5: unknown;
  finalizationBoot6: unknown;
  expectedPod: { uid: string; namespace: string; nodeName: string };
  attestationRequest: unknown;
  attestationResponse: { mount: ManagedCsiMountReceipt };
  contextAttestationRequest: unknown;
  contextAttestationResponse: unknown;
  installationRequest: {
    context: {
      binding: ManagedContextBinding;
      sessionId: string;
      contextDigest: string;
    };
  };
  installationResponse: unknown;
  drainRequest: { operation: string; retirementId: string };
  drainResponse: unknown;
};
// 【補足】nativeListen は本物の Server.prototype.listen を退避したもの（mockMountFixture で差し替えた後も
// 内部から呼べるようにする）。worker は各テストで起動したワーカーで、afterEach で必ず close する。
const boot = parseManagedCsiFileBoot(fixture.boot);
const nativeListen = Server.prototype.listen;
let worker: ManagedCsiFileWorkerHandle | undefined;
const headers = {
  authorization: `Bearer ${boot.context.token}`,
  'cache-control': 'no-store',
  'content-type': 'application/json',
  'x-qwen-managed-lease-id': boot.context.leaseId,
  'x-qwen-managed-lease-epoch': String(boot.context.epoch),
};

// 【補足】Kubernetes の Downward API で注入される Pod 情報を環境変数で模擬する（ワーカーの身元証明に使われる）。
beforeEach(() => {
  vi.stubEnv('QWEN_POD_UID', fixture.expectedPod.uid);
  vi.stubEnv('QWEN_POD_NAMESPACE', fixture.expectedPod.namespace);
  vi.stubEnv('QWEN_NODE_NAME', fixture.expectedPod.nodeName);
});
afterEach(async () => {
  await worker?.close();
  worker = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// 【補足】本物の Linux CSI マウントが無い環境でワーカーを起動するための共通モック:
// - ManagedCsiMount の isAvailable を常に true、observe はフィクスチャのマウント情報、close は即成功。
//   prototype を spyOn するので、ワーカー内部で new されたインスタンスにも効く。
// - Server.prototype.listen を差し替え、ワーカーが指定するポート/アドレスに関係なく 127.0.0.1 の空きポートで待ち受ける。
// 戻り値の observe / close で、呼び出し回数を各テストから確認できる。
function mockMountFixture() {
  vi.spyOn(ManagedCsiMount.prototype, 'isAvailable', 'get').mockReturnValue(
    true,
  );
  const observe = vi
    .spyOn(ManagedCsiMount.prototype, 'observe')
    .mockResolvedValue(fixture.attestationResponse.mount);
  const close = vi
    .spyOn(ManagedCsiMount.prototype, 'close')
    .mockResolvedValue();
  vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
    this: Server,
  ) {
    return Reflect.apply(nativeListen, this, [0, '127.0.0.1']) as Server;
  });
  return { observe, close };
}
// 【補足】起動中のワーカーに認証ヘッダー付きで POST するヘルパー。route が '/' で始まればそのまま、
// そうでなければ CSI ファイルワーカーのプレフィックス配下（例: 'context' → <prefix>/context）として扱う。
// override で一部のヘッダーだけ差し替えて異常系を作れる。
function send(
  route: string,
  body: unknown,
  override: Record<string, string> = {},
) {
  return fetch(
    `${worker!.ready.context.url}${route.startsWith('/') ? route : `${MANAGED_CSI_FILE_PREFIX}/${route}`}`,
    {
      method: 'POST',
      headers: { ...headers, ...override },
      body: JSON.stringify(body),
    },
  );
}

// 【補足】ワーカー退役の最終段階（finalize ルート、boot6 のみ）のテスト。流れは次のとおり:
// 1. observe: 新規受付を封鎖し、実行中の操作を待ってから、履歴・ストレージ・実行器の状態を「凍結候補
//    （FROZEN_CANDIDATE）」として観測し、その応答バイト列をキャッシュする（再送には同じバイト列を返す）。
// 2. finalize: コントロールプレーン側でアプリケーションの CUT（切り替え点）が保存済みであることを確認した後、
//    状態が凍結時から変わっていないことを再確認し、合成器を close して DRAINED（退役完了）の受領証を返す。
// 状態の変化や後片付けの失敗があれば 409 で拒否し、その失敗は記憶され再試行でも覆らない（フェイルクローズド）。
// candidate は boot6 の boot、installed はインストール済みコンテキスト、observation は合成器が返す観測結果のダミー。
describe('boot6 finalization HTTP with labelled Linux/composer and saved-cut seams', () => {
  const candidate = parseManagedCsiFileBoot(fixture.finalizationBoot6);
  const installed = nativeFixture.valid[0].request.installedContext;
  const observation = {
    history: {
      ownerSessionId: candidate.identity.sessionId,
      snapshots: [],
      files: {},
    },
    storage: {
      backupDirectory: {
        volumeDevice: '1',
        volumeInode: '2',
        directoryDevice: '1',
        directoryInode: '3',
      },
      retainedBackups: [],
    },
  };
  // 【補足】observe 要求（凍結観測）と finalize 要求（確定）を作るヘルパー。finalize は observe に
  // 凍結した要求のハッシュ（frozenRequestSha256）と CUT のハッシュ（cutSha256）を加えたもの。
  const observeRequest = () =>
    finalization.csiFileFinalizeRequest(
      candidate,
      installed,
      fixture.expectedPod,
      fixture.attestationResponse.mount,
      {
        operation: 'observe',
        retirementId: fixture.drainRequest.retirementId,
        preparedCommitSha256: 'a'.repeat(64),
        frozenRequestSha256: null,
        cutSha256: null,
      },
    );
  const finalizeRequest = () => ({
    ...observeRequest(),
    operation: 'finalize',
    frozenRequestSha256: 'b'.repeat(64),
    cutSha256: 'c'.repeat(64),
  });
  // 【補足】finalize テストの前提状態を作るヘルパー。手順:
  // 1. マウントをモックし、合成器（composeManagedCsiFiles）を、observe（履歴観測）・inventory（退役用の在庫確認）・
  //    close・inspection（close 後の点検: すべて閉じて保留操作 0 件）を持つダミーに差し替える。
  // 2. ブローカー読み戻し（readCurrentCsiNative）をフィクスチャの応答に固定する。
  // 3. boot6 でワーカーを起動し、コンテキストをインストールし、履歴を bind する（いずれも 200 を確認）。
  // 戻り値の各モックで、呼び出し回数や戻り値の差し替えを各テストが行う。
  async function startBound() {
    mockMountFixture();
    const observe = vi.fn().mockResolvedValue(observation);
    const inventory = vi.fn().mockResolvedValue({
      history: observation.history,
      backend: { retained: observation.storage },
      mount: { pendingOperations: 0 },
    });
    const close = vi.fn().mockResolvedValue(undefined);
    const inspection = vi.fn().mockResolvedValue({
      compositionClosed: true,
      backend: {
        closed: true,
        blocked: false,
        pendingOperations: 0,
        openDescriptors: [],
      },
      mount: {
        admissionClosed: true,
        pendingOperations: 0,
        closeFailed: false,
        root: {
          admissionClosed: true,
          pendingOperations: 0,
          fd: null,
          device: fixture.attestationResponse.mount.rootDevice,
          inode: fixture.attestationResponse.mount.rootInode,
        },
      },
    });
    vi.spyOn(composer, 'composeManagedCsiFiles').mockResolvedValue({
      observe,
      close,
      history: { prepare: vi.fn() },
      retirementInventory: inventory,
      retirementCloseInspection: inspection,
    } as unknown as Awaited<
      ReturnType<typeof composer.composeManagedCsiFiles>
    >);
    const native = vi
      .spyOn(nativeReadback, 'readCurrentCsiNative')
      .mockResolvedValue(nativeFixture.valid[0].response);
    worker = await startManagedRuntimeAttestationWorker(
      candidate,
      undefined,
      undefined,
      true,
    );
    expect(
      (
        await send('context', {
          ...fixture.installationRequest,
          context: installed,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await send(
          CSI_FILE_HISTORY_PATH,
          csiFileHistoryEnvelope(candidate, installed, {
            kind: 'csi-file-history',
            version: 1,
            action: 'bind',
          }),
        )
      ).status,
    ).toBe(200);
    return { observe, inventory, close, inspection, native };
  }

  // 【補足】boot6 より前の版（boot4 / boot5）で起動したワーカーには finalize ルートが存在しない（404）ことを検証。
  // 古い版のコントロールプレーンと組み合わさったときに、知らない退役手順が動かないようにするため。
  it.each([fixture.boot, fixture.executionBoot5])(
    'keeps the finalize route unavailable for original boot$version',
    async (oldBoot) => {
      mockMountFixture();
      worker = await startManagedRuntimeAttestationWorker(
        parseManagedCsiFileBoot(oldBoot),
        undefined,
        undefined,
        true,
      );
      expect((await send(finalization.CSI_FILE_FINALIZE_PATH, {})).status).toBe(
        404,
      );
    },
  );

  // 【補足】observe の順序と冪等性を検証する。手順:
  // 1. snapshot 要求を送り、合成器の observe を止めておく（受付済みで実行中の操作を作る）。
  // 2. finalize の observe を送ると、まず受付が封鎖（sealAdmission）される。実行中の snapshot が終わるまで
  //    在庫確認（inventory）は始まらない。封鎖後の context / attest / context-attest は 409。
  // 3. snapshot を再開すると snapshot は 200、observe は 200 で state が FROZEN_CANDIDATE。
  // 4. 同じ observe の再送は、キャッシュした「まったく同じバイト列」を返し、在庫確認は 1 回のまま。
  // 5. 別の preparedCommitSha256 での observe は 409（凍結内容の取り違え）。合成器は close されない。
  it('closes admission before joining an accepted snapshot and caches exact observation bytes', async () => {
    const retained = await startBound();
    let resume!: () => void;
    retained.observe.mockImplementationOnce(
      () => new Promise((resolve) => (resume = () => resolve(observation))),
    );
    const snapshot = send(
      CSI_FILE_HISTORY_PATH,
      csiFileHistoryEnvelope(candidate, installed, {
        kind: 'csi-file-history',
        version: 1,
        action: 'snapshot',
      }),
    );
    await vi.waitFor(() => expect(retained.observe).toHaveBeenCalledTimes(2));
    const seal = vi.spyOn(ManagedToolExecutor.prototype, 'sealAdmission');
    const observing = send(
      finalization.CSI_FILE_FINALIZE_PATH,
      observeRequest(),
    );
    await vi.waitFor(() => expect(seal).toHaveBeenCalled());
    expect(retained.inventory).not.toHaveBeenCalled();
    expect((await send('context', fixture.installationRequest)).status).toBe(
      409,
    );
    expect((await send('attest', fixture.attestationRequest)).status).toBe(409);
    expect(
      (await send('context-attest', fixture.contextAttestationRequest)).status,
    ).toBe(409);
    resume();
    expect((await snapshot).status).toBe(200);
    const response = await observing;
    expect(response.status).toBe(200);
    const bytes = await response.text();
    expect(JSON.parse(bytes).state).toBe('FROZEN_CANDIDATE');
    expect(
      await (
        await send(finalization.CSI_FILE_FINALIZE_PATH, observeRequest())
      ).text(),
    ).toBe(bytes);
    expect(retained.inventory).toHaveBeenCalledTimes(1);
    expect(retained.close).not.toHaveBeenCalled();
    expect(
      (
        await send(finalization.CSI_FILE_FINALIZE_PATH, {
          ...observeRequest(),
          preparedCommitSha256: 'e'.repeat(64),
        })
      ).status,
    ).toBe(409);
    expect(retained.native).toHaveBeenCalledTimes(1);
  });

  // 【補足】finalize の正常系を検証する:
  // - 保存済み CUT の確認（requireSavedCsiApplicationCut）は、合成器の close より「前」に、凍結観測のバイト列の
  //   SHA-256 を付けて 1 回だけ呼ばれる（モック内で close がまだ呼ばれていないことを確認している）。
  // - 応答は DRAINED で、preCutObservationSha256 に凍結観測のハッシュが入る。close と点検はそれぞれ 1 回。
  // - 同じ finalize の再送は最初の受領証と同じバイト列を返し、CUT 確認や close を繰り返さない。
  // - 別の cutSha256 での finalize は 409。
  it('requires saved CUT before cleanup and returns the first exact receipt on retry', async () => {
    const retained = await startBound();
    const pre = await send(
      finalization.CSI_FILE_FINALIZE_PATH,
      observeRequest(),
    );
    const preBytes = await pre.text();
    const saved = vi
      .spyOn(finalization, 'requireSavedCsiApplicationCut')
      .mockImplementation(async () => {
        expect(retained.close).not.toHaveBeenCalled();
      });
    const first = await send(
      finalization.CSI_FILE_FINALIZE_PATH,
      finalizeRequest(),
    );
    expect(first.status).toBe(200);
    const receipt = await first.text();
    expect(JSON.parse(receipt)).toMatchObject({
      state: 'DRAINED',
      preCutObservationSha256: createHash('sha256')
        .update(preBytes)
        .digest('hex'),
    });
    expect(saved).toHaveBeenCalledExactlyOnceWith(
      candidate,
      finalizeRequest(),
      createHash('sha256').update(preBytes).digest('hex'),
    );
    expect(retained.close).toHaveBeenCalledTimes(1);
    expect(retained.inspection).toHaveBeenCalledTimes(1);
    expect(
      await (
        await send(finalization.CSI_FILE_FINALIZE_PATH, finalizeRequest())
      ).text(),
    ).toBe(receipt);
    expect(saved).toHaveBeenCalledTimes(1);
    expect(retained.close).toHaveBeenCalledTimes(1);
    expect(
      (
        await send(finalization.CSI_FILE_FINALIZE_PATH, {
          ...finalizeRequest(),
          cutSha256: 'd'.repeat(64),
        })
      ).status,
    ).toBe(409);
    expect(retained.native).toHaveBeenCalledTimes(1);
  });

  // 【補足】凍結観測の後でストレージ状態が変わった場合（バックアップディレクトリの inode が変わった／
  // 保持バックアップが増えた）、finalize は 409 で拒否され、再試行しても 409 のまま（CUT 確認は 1 回だけ）。
  // close や点検は行われず、ワーカーの close も 'worker close failed' で失敗する（退役を完了扱いにしない）。
  it.each(['backup inode changed', 'backup membership grew'])(
    'refuses finalization when %s after the frozen observation',
    async (fault) => {
      const retained = await startBound();
      expect(
        (await send(finalization.CSI_FILE_FINALIZE_PATH, observeRequest()))
          .status,
      ).toBe(200);
      const saved = vi
        .spyOn(finalization, 'requireSavedCsiApplicationCut')
        .mockResolvedValue();
      retained.inventory.mockResolvedValue({
        history: observation.history,
        backend: {
          retained:
            fault === 'backup inode changed'
              ? {
                  ...observation.storage,
                  backupDirectory: {
                    ...observation.storage.backupDirectory,
                    directoryInode: '99',
                  },
                }
              : {
                  ...observation.storage,
                  retainedBackups: [{ unexpected: true }],
                },
        },
        mount: { pendingOperations: 0 },
      });
      for (let retry = 0; retry < 2; retry++)
        expect(
          (await send(finalization.CSI_FILE_FINALIZE_PATH, finalizeRequest()))
            .status,
        ).toBe(409);
      expect(saved).toHaveBeenCalledTimes(1);
      expect(retained.inventory).toHaveBeenCalledTimes(2);
      expect(retained.close).not.toHaveBeenCalled();
      expect(retained.inspection).not.toHaveBeenCalled();
      await expect(worker!.close()).rejects.toThrow('worker close failed');
      worker = undefined;
    },
  );

  // 【補足】ツール実行器の在庫（csiRetirementInventory）が凍結時と変わった場合（ここでは secondary.providerUsed が
  // true に変化）、実行中の作業が無く静止状態（quiescent）であっても finalize を拒否することを検証。
  // 「静かだから大丈夫」ではなく「凍結時と完全に同じか」で判定している。
  it('refuses changed executor state even when it remains quiescent', async () => {
    const retained = await startBound();
    const pre = await send(
      finalization.CSI_FILE_FINALIZE_PATH,
      observeRequest(),
    );
    expect(pre.status).toBe(200);
    const frozen = (await pre.json()) as {
      execution: Awaited<
        ReturnType<ManagedToolExecutor['csiRetirementInventory']>
      >;
    };
    vi.spyOn(finalization, 'requireSavedCsiApplicationCut').mockResolvedValue();
    const inventory = vi
      .spyOn(ManagedToolExecutor.prototype, 'csiRetirementInventory')
      .mockResolvedValue({
        ...frozen.execution,
        secondary: { ...frozen.execution.secondary, providerUsed: true },
      });
    for (let retry = 0; retry < 2; retry++)
      expect(
        (await send(finalization.CSI_FILE_FINALIZE_PATH, finalizeRequest()))
          .status,
      ).toBe(409);
    expect(inventory).toHaveBeenCalledTimes(1);
    expect(retained.close).not.toHaveBeenCalled();
    expect(retained.inspection).not.toHaveBeenCalled();
    await expect(worker!.close()).rejects.toThrow('worker close failed');
    worker = undefined;
  });

  // 【補足】保存済み CUT の確認が失敗した場合、finalize は 409 で、再試行しても CUT 確認をやり直さず 409 のまま
  // （最初の拒否を保持する）。後片付け（close）も行わないことを検証。
  it('retains a saved-cut refusal without cleanup or a replacement retry', async () => {
    const retained = await startBound();
    expect(
      (await send(finalization.CSI_FILE_FINALIZE_PATH, observeRequest()))
        .status,
    ).toBe(200);
    const saved = vi
      .spyOn(finalization, 'requireSavedCsiApplicationCut')
      .mockRejectedValue(new Error('No saved CUT'));
    for (let retry = 0; retry < 2; retry++)
      expect(
        (await send(finalization.CSI_FILE_FINALIZE_PATH, finalizeRequest()))
          .status,
      ).toBe(409);
    expect(saved).toHaveBeenCalledTimes(1);
    expect(retained.close).not.toHaveBeenCalled();
    await expect(worker!.close()).rejects.toThrow('worker close failed');
    worker = undefined;
  });

  // 【補足】実行器の close の一部（モニターレジストリの stopAll）が失敗した場合、管理中の活動が何も無くても
  // finalize を 409 で拒否し、合成器の close・点検に進まないことを検証。
  it('refuses a failed executor close even when its registry has no retained activity', async () => {
    const retained = await startBound();
    expect(
      (await send(finalization.CSI_FILE_FINALIZE_PATH, observeRequest()))
        .status,
    ).toBe(200);
    vi.spyOn(finalization, 'requireSavedCsiApplicationCut').mockResolvedValue();
    const stopped = vi
      .spyOn(ManagedMonitorRegistry.prototype, 'stopAll')
      .mockRejectedValue(new Error('Monitor close failed'));
    for (let retry = 0; retry < 2; retry++)
      expect(
        (await send(finalization.CSI_FILE_FINALIZE_PATH, finalizeRequest()))
          .status,
      ).toBe(409);
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(retained.close).not.toHaveBeenCalled();
    expect(retained.inspection).not.toHaveBeenCalled();
    await expect(worker!.close()).rejects.toThrow('worker close failed');
    worker = undefined;
  });

  // 【補足】以前に失敗した操作（snapshot の失敗）は、完了して保留中の集合から外れた後も記憶され、
  // その後の observe を 409 で拒否させることを検証。「今は何も実行中でない」だけでは退役を許さない。
  it('retains failures after completed operations leave the pending set', async () => {
    const retained = await startBound();
    retained.observe.mockRejectedValueOnce(new Error('Snapshot failed'));
    expect(
      (
        await send(
          CSI_FILE_HISTORY_PATH,
          csiFileHistoryEnvelope(candidate, installed, {
            kind: 'csi-file-history',
            version: 1,
            action: 'snapshot',
          }),
        )
      ).status,
    ).toBe(409);
    for (let retry = 0; retry < 2; retry++)
      expect(
        (await send(finalization.CSI_FILE_FINALIZE_PATH, observeRequest()))
          .status,
      ).toBe(409);
    expect(retained.inventory).not.toHaveBeenCalled();
    expect(retained.close).not.toHaveBeenCalled();
    await expect(worker!.close()).rejects.toThrow('worker close failed');
    worker = undefined;
  });
});

// 【補足】ワーカーの起動（本番と同じ組み立て経路）と、コンテキストのインストール・封鎖・close のテスト。
// マウントだけはモック（labelled mock Linux mount）で、それ以外はできるだけ本番どおりに組み立てる。
describe('CSI2 production construction with labelled mock Linux mount', () => {
  // 【補足】boot4 / boot5 / boot6 それぞれで起動し、以下を検証する:
  // - 汎用のコンテキストルート登録・ツール実行器・履歴合成器は、起動時やインストール時には組み立てない
  //   （呼ばれたら例外を投げるモックで確認）。必要になるまで作らない遅延構築。
  // - 本番と同じポート 43190・全アドレス 0.0.0.0 で listen しようとする（モックで 127.0.0.1 に読み替えている）。
  // - context-attest・attest がフィクスチャどおりの応答（ランタイム世代ヘッダー・no-store 付き）を返す。
  // - context のインストールは 2 回送っても同じ応答（冪等）。boot5/6 はブローカーの記録に合わせた operationId を使う。
  // - CSI ファイルワーカーが所有しない他系統のルート（v3 execute 等）や変種は 404。boot4 には history / execute が無い。
  // - GET は 404、トークン違い 401、エポック違い 409、Cache-Control 違い 400。
  it.each([
    boot,
    parseManagedCsiFileBoot(fixture.executionBoot5),
    parseManagedCsiFileBoot(fixture.finalizationBoot6),
  ])(
    'serves the boot$version construction routes and installs the fixed context without constructing tools',
    async (candidate) => {
      mockMountFixture();
      const generic = vi
        .spyOn(contextWorker, 'registerManagedContextRoutes')
        .mockImplementation(() => {
          throw new Error('Generic factory forbidden');
        });
      const tools = vi
        .spyOn(ManagedToolExecutor, 'forWorkspace')
        .mockImplementation(() => {
          throw new Error('Tool construction forbidden');
        });
      const compose = vi
        .spyOn(composer, 'composeManagedCsiFiles')
        .mockImplementation(() => {
          throw new Error('History construction forbidden');
        });
      worker = await startManagedRuntimeAttestationWorker(
        candidate,
        undefined,
        undefined,
        true,
      );
      expect(worker.ready.version).toBe(candidate.version);
      expect(Server.prototype.listen).toHaveBeenCalledWith(43190, '0.0.0.0');
      expect(worker.ready).not.toHaveProperty('authority');
      const attest = await send(
        'context-attest',
        fixture.contextAttestationRequest,
      );
      expect(attest.status).toBe(200);
      expect(attest.headers.get('x-qwen-managed-runtime-incarnation')).toBe(
        boot.context.runtimeIncarnation,
      );
      expect(attest.headers.get('cache-control')).toBe('no-store');
      expect(await attest.json()).toEqual(fixture.contextAttestationResponse);
      expect(
        await (await send('attest', fixture.attestationRequest)).json(),
      ).toEqual(fixture.attestationResponse);
      for (let index = 0; index < 2; index++)
        expect(
          await (
            await send(
              'context',
              candidate.version === 5 || candidate.version === 6
                ? {
                    ...fixture.installationRequest,
                    context: nativeFixture.valid[0].request.installedContext,
                  }
                : fixture.installationRequest,
            )
          ).json(),
        ).toEqual(
          candidate.version === 5 || candidate.version === 6
            ? {
                ...(fixture.installationResponse as Record<string, unknown>),
                context: {
                  ...(
                    fixture.installationResponse as {
                      context: Record<string, unknown>;
                    }
                  ).context,
                  operationId:
                    nativeFixture.valid[0].request.installedContext.operationId,
                },
              }
            : fixture.installationResponse,
        );
      for (const route of [
        '/internal/managed-runtime/v3/execute',
        '/internal/managed-runtime/v3/context',
        '/internal/managed-runtime/csi/v1/acknowledge',
        '/internal/managed-runtime/csi/v1/attest',
        '/internal/managed-runtime/v3/provider',
        `${MANAGED_CSI_FILE_PREFIX}/context?alias=1`,
        `${MANAGED_CSI_FILE_PREFIX}/acknowledge`,
        `${MANAGED_CSI_FILE_PREFIX}/history`,
        ...(candidate.version === 4
          ? [CSI_FILE_HISTORY_PATH, `${MANAGED_CSI_FILE_PREFIX}/execute`]
          : []),
      ])
        expect((await send(route, {})).status).toBe(404);
      expect(
        (
          await fetch(
            `${worker.ready.context.url}${MANAGED_CSI_FILE_PREFIX}/attest`,
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await send('attest', fixture.attestationRequest, {
            authorization: 'Bearer other',
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await send('attest', fixture.attestationRequest, {
            'x-qwen-managed-lease-epoch': '99',
          })
        ).status,
      ).toBe(409);
      expect(
        (
          await send('attest', fixture.attestationRequest, {
            'cache-control': 'max-age=1',
          })
        ).status,
      ).toBe(400);
      expect(generic).not.toHaveBeenCalled();
      expect(tools).not.toHaveBeenCalled();
      expect(compose).not.toHaveBeenCalled();
    },
  );

  // 【補足】コンテキストのインストールで、boot が固定しているセッション ID・作業ディレクトリ・設定参照と
  // 食い違う要求は 409。正しいインストール後に別リビジョン（contextRevision '2'）で上書きしようとしても 409。
  // さらに、重複キー・複数の JSON 値の連結・'2.0' のような非正規な数値は 400、20KB 超の本文は 413 になることを検証。
  it('rejects crossed owner, configuration, context revision and ambiguous JSON', async () => {
    mockMountFixture();
    worker = await startManagedRuntimeAttestationWorker(
      boot,
      undefined,
      undefined,
      true,
    );
    const original = fixture.installationRequest.context;
    for (const context of [
      { ...original, sessionId: 'd911c54f-ad76-420f-8c76-fb124c0ce623' },
      { ...original, binding: { ...original.binding, cwdRelative: 'child' } },
      {
        ...original,
        binding: { ...original.binding, contextConfigRef: 'foreign' },
      },
    ])
      expect(
        (await send('context', { ...fixture.installationRequest, context }))
          .status,
      ).toBe(409);
    expect((await send('context', fixture.installationRequest)).status).toBe(
      200,
    );
    const binding = { ...original.binding, contextRevision: '2' };
    expect(
      (
        await send('context', {
          ...fixture.installationRequest,
          context: {
            ...original,
            binding,
            contextDigest: computeManagedContextDigest(binding),
          },
        })
      ).status,
    ).toBe(409);
    for (const body of [
      '{"protocolVersion":2,"protocolVersion":2}',
      '{} {}',
      '{"protocolVersion":2.0}',
    ])
      expect(
        (
          await fetch(
            `${worker.ready.context.url}${MANAGED_CSI_FILE_PREFIX}/attest`,
            { method: 'POST', headers, body },
          )
        ).status,
      ).toBe(400);
    expect((await send('attest', { huge: 'x'.repeat(20000) })).status).toBe(
      413,
    );
  });

  // 【補足】コンテキストのインストールがマウント観測の途中で止まっている間に drain（封鎖）した場合を検証する:
  // 1. 封鎖前の drain status は 409。drain を送るとフィクスチャどおりの応答で封鎖される。
  // 2. 止めていたインストールを再開しても 409（封鎖後は完了させない）。再送も 409。
  // 3. 別の退役 ID での drain は 409、元の退役 ID での status は同じ応答を返す（最初の退役 ID を保持）。
  // 4. 封鎖後も attest は 200（身元証明は引き続き可能）。
  it('seals a pending installation and refuses retries while retaining the original retirement ID', async () => {
    const mount = mockMountFixture();
    worker = await startManagedRuntimeAttestationWorker(
      boot,
      undefined,
      undefined,
      true,
    );
    let release!: () => void;
    let started!: () => void;
    const observed = new Promise<void>((resolve) => {
      started = resolve;
    });
    mount.observe.mockImplementationOnce(async () => {
      started();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return fixture.attestationResponse.mount;
    });
    const installing = send('context', fixture.installationRequest);
    await observed;
    expect(
      (await send('drain', { ...fixture.drainRequest, operation: 'status' }))
        .status,
    ).toBe(409);
    expect(await (await send('drain', fixture.drainRequest)).json()).toEqual(
      fixture.drainResponse,
    );
    release();
    expect((await installing).status).toBe(409);
    expect((await send('context', fixture.installationRequest)).status).toBe(
      409,
    );
    expect(
      (
        await send('drain', {
          ...fixture.drainRequest,
          retirementId: 'e911c54f-ad76-420f-8c76-fb124c0ce623',
        })
      ).status,
    ).toBe(409);
    expect(
      await (
        await send('drain', { ...fixture.drainRequest, operation: 'status' })
      ).json(),
    ).toEqual(fixture.drainResponse);
    expect((await send('attest', fixture.attestationRequest)).status).toBe(200);
  });

  // 【補足】close と起動失敗時の後片付けを検証する:
  // 1. worker.close() を 2 回呼ぶと同じ Promise が返り、マウントの close は 1 回だけ。マウントの close が
  //    終わるまでワーカーの close も完了しない。
  // 2. 起動時のマウント観測が失敗すると起動は reject し、マウントは close される（リソースを残さない）。
  // 3. listen が 'error' イベントで失敗した場合も同様に reject し、マウントを close する。
  //    queueMicrotask で listen 呼び出しの直後に非同期でエラーを発生させ、本物の失敗に近いタイミングを再現している。
  it('joins one original close promise and cleans up on observation/listener failure', async () => {
    const mount = mockMountFixture();
    worker = await startManagedRuntimeAttestationWorker(
      boot,
      undefined,
      undefined,
      true,
    );
    let release!: () => void;
    mount.close.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const first = worker.close();
    const second = worker.close();
    expect(second).toBe(first);
    let closed = false;
    void first.then(() => {
      closed = true;
    });
    await vi.waitFor(() => expect(mount.close).toHaveBeenCalledTimes(1));
    expect(closed).toBe(false);
    release();
    await first;
    expect(mount.close).toHaveBeenCalledTimes(1);
    worker = undefined;
    mount.close.mockResolvedValue();
    mount.observe.mockRejectedValueOnce(
      new Error('Original mount unavailable'),
    );
    await expect(
      startManagedRuntimeAttestationWorker(boot, undefined, undefined, true),
    ).rejects.toThrow('Original mount unavailable');
    expect(mount.close).toHaveBeenCalledTimes(2);
    vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
      this: Server,
    ) {
      queueMicrotask(() =>
        this.emit('error', new Error('Listener unavailable')),
      );
      return this;
    });
    await expect(
      startManagedRuntimeAttestationWorker(boot, undefined, undefined, true),
    ).rejects.toThrow('Listener unavailable');
    expect(mount.close).toHaveBeenCalledTimes(3);
  });
});

// 【補足】boot5 で追加された履歴（history: bind / prepare / snapshot）と execute ルートのテスト。
// - bind: 履歴の所有者としてこのワーカーを結び付ける（ブローカーの記録を読み戻して確認）。
// - prepare: ツール実行前の準備。変更予定ファイルの事前状態（preimage）をバックアップする「効果（effect）」を伴う。
// - snapshot: 現在の履歴状態の観測。
// ブローカーからの読み戻し（readCurrentCsiNative）と合成器（composeManagedCsiFiles）はモック（seam）で差し替える。
describe('boot5 history HTTP ownership with labelled readback/composer seams', () => {
  const candidate = parseManagedCsiFileBoot(nativeFixture.boot);
  const installed = nativeFixture.valid[0].request.installedContext;
  const observation: CsiFileHistoryObservation = {
    state: {
      ownerSessionId: candidate.identity.sessionId,
      snapshots: [],
      files: {},
    },
    backupDirectory: {
      volumeDevice: '1',
      volumeInode: '2',
      directoryDevice: '1',
      directoryInode: '3',
    },
    retainedBackups: [],
  };
  // 【補足】以下はこの describe 内の共通ヘルパー:
  // - start(): boot5 でワーカーを起動し、コンテキストをインストールする。
  // - history(action): bind / snapshot の履歴要求を送る。
  // - prepare(ref): 準備参照（preparationRef）付きの prepare 要求を送る。
  // - retainedHistory(sample): 合成器を、observe・history.prepare・close を持つダミーに差し替える。
  async function start() {
    worker = await startManagedRuntimeAttestationWorker(
      candidate,
      undefined,
      undefined,
      true,
    );
    expect(
      (
        await send('context', {
          ...fixture.installationRequest,
          context: installed,
        })
      ).status,
    ).toBe(200);
  }
  function history(action: 'bind' | 'snapshot') {
    return send(
      CSI_FILE_HISTORY_PATH,
      csiFileHistoryEnvelope(candidate, installed, {
        kind: 'csi-file-history',
        version: 1,
        action,
      }),
    );
  }
  function prepare(
    ref: ReturnType<typeof csiHistoryPreparationFixture>['intentRef'],
  ) {
    return send(
      CSI_FILE_HISTORY_PATH,
      csiFileHistoryEnvelope(candidate, installed, {
        kind: 'csi-file-history',
        version: 1,
        action: 'prepare',
        preparationRef: ref,
      }),
    );
  }
  function retainedHistory(
    sample: ReturnType<typeof csiHistoryPreparationFixture>,
  ) {
    const observe = vi.fn().mockResolvedValue({
      history: sample.observation.state,
      storage: {
        backupDirectory: sample.observation.backupDirectory,
        retainedBackups: sample.observation.retainedBackups,
      },
    });
    const historyPrepare = vi.fn().mockResolvedValue(undefined);
    const close = vi.fn().mockResolvedValue(undefined);
    const compose = vi
      .spyOn(composer, 'composeManagedCsiFiles')
      .mockResolvedValue({
        observe,
        close,
        history: { prepare: historyPrepare },
      } as unknown as Awaited<
        ReturnType<typeof composer.composeManagedCsiFiles>
      >);
    return { observe, historyPrepare, close, compose };
  }

  // 【補足】コンテキストの（再）インストールの可否を検証する:
  // 1. 最初のインストールで contextRevision '2' は 409（初回はブローカーの記録どおりの版でなければならない）。
  // 2. 正しいインストール → bind は 200。
  // 3. 別の operationId（再インストールのキー違い）は 409。
  // 4. snapshot 後でも、同じ内容の再インストールは 200 で、その後の bind も 200（同一内容なら正本を壊さない）。
  it('refuses invalid first revisions and reinstall keys before replacing the canonical context', async () => {
    mockMountFixture();
    const sample = csiHistoryPreparationFixture();
    retainedHistory(sample);
    vi.spyOn(nativeReadback, 'readCurrentCsiNative').mockResolvedValue(
      nativeFixture.valid[0].response,
    );
    worker = await startManagedRuntimeAttestationWorker(
      candidate,
      undefined,
      undefined,
      true,
    );
    const revised = { ...installed.binding, contextRevision: '2' };
    expect(
      (
        await send('context', {
          ...fixture.installationRequest,
          context: {
            ...installed,
            binding: revised,
            contextDigest: computeManagedContextDigest(revised),
          },
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await send('context', {
          ...fixture.installationRequest,
          context: installed,
        })
      ).status,
    ).toBe(200);
    expect((await history('bind')).status).toBe(200);
    expect(
      (
        await send('context', {
          ...fixture.installationRequest,
          context: { ...installed, operationId: randomUUID() },
        })
      ).status,
    ).toBe(409);
    expect((await history('snapshot')).status).toBe(200);
    expect(
      (
        await send('context', {
          ...fixture.installationRequest,
          context: installed,
        })
      ).status,
    ).toBe(200);
    expect((await history('bind')).status).toBe(200);
  });

  // 【補足】bind 時のブローカー読み戻し（認可情報の取得）が 1 回目で失敗した場合、409 を返すが合成器は作らず、
  // 再試行すれば 200 になることを検証。何も作る前の失敗なので、恒久的な拒否にはせず再試行を許す。
  it('retries bind authority failure before composing any history', async () => {
    mockMountFixture();
    const retained = retainedHistory(csiHistoryPreparationFixture());
    const read = vi
      .spyOn(nativeReadback, 'readCurrentCsiNative')
      .mockRejectedValueOnce(new Error('Authority unavailable'))
      .mockResolvedValue(nativeFixture.valid[0].response);
    await start();
    expect((await history('bind')).status).toBe(409);
    expect(retained.compose).not.toHaveBeenCalled();
    expect((await history('bind')).status).toBe(200);
    expect(retained.compose).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(2);
  });

  // 【補足】prepare の読み戻しが失敗した場合、事前状態のバックアップ（history.prepare）をまだ始めていないので
  // 409 の後に同じ参照で再試行でき、200 になることを検証。さらにもう 1 回送っても 200 で、
  // バックアップ処理は 1 回しか行われない（完了済みの準備を再実行しない）。
  it('retries the same prepare reference only while no preimage effects have started', async () => {
    mockMountFixture();
    const sample = csiHistoryPreparationFixture();
    const retained = retainedHistory(sample);
    vi.spyOn(nativeReadback, 'readCurrentCsiNative')
      .mockResolvedValueOnce(nativeFixture.valid[0].response)
      .mockRejectedValueOnce(new Error('Authority unavailable'))
      .mockResolvedValue(sample.response);
    await start();
    expect((await history('bind')).status).toBe(200);
    expect((await prepare(sample.intentRef)).status).toBe(409);
    expect(retained.historyPrepare).not.toHaveBeenCalled();
    expect((await prepare(sample.intentRef)).status).toBe(200);
    expect((await prepare(sample.intentRef)).status).toBe(200);
    expect(retained.historyPrepare).toHaveBeenCalledTimes(1);
  });

  // 【補足】既に 200 ファイルを追跡している履歴に対して prepare すると、準備後の履歴が容量上限を超える見込みなので、
  // バックアップを始める前に 409 'managed_csi_history_capacity_exceeded' で拒否することを検証。
  // 拒否後も snapshot は 200 で、元の観測結果をそのまま返す（拒否によって履歴が壊れていない）。
  it('refuses projected history capacity before effects and still serves the original snapshot', async () => {
    mockMountFixture();
    const initial = structuredClone(observation);
    const timestamp = new Date().toISOString();
    const tracked = Object.fromEntries(
      Array.from({ length: 200 }, (_, i) => [
        `file-${i}.txt`,
        { backupFileName: null, version: 1, backupTime: timestamp },
      ]),
    );
    initial.state.snapshots = [
      { promptId: randomUUID(), timestamp, trackedFileBackups: tracked },
    ];
    initial.state.files = Object.fromEntries(
      Object.keys(tracked).map((file) => [file, null]),
    );
    const sample = csiHistoryPreparationFixture(initial);
    const retained = retainedHistory(csiHistoryPreparationFixture());
    vi.spyOn(nativeReadback, 'readCurrentCsiNative')
      .mockResolvedValueOnce(nativeFixture.valid[0].response)
      .mockResolvedValue(sample.response);
    await start();
    expect((await history('bind')).status).toBe(200);
    retained.observe.mockResolvedValue({
      history: initial.state,
      storage: {
        backupDirectory: initial.backupDirectory,
        retainedBackups: [],
      },
    });
    const response = await prepare(sample.intentRef);
    expect(response.status).toBe(409);
    expect(await response.json()).toHaveProperty(
      'code',
      'managed_csi_history_capacity_exceeded',
    );
    expect(retained.historyPrepare).not.toHaveBeenCalled();
    const snapshot = await history('snapshot');
    expect(snapshot.status).toBe(200);
    expect(await snapshot.json()).toHaveProperty('observation', initial);
  });

  // 【補足】準備中に入力起因のエラー（対象がディレクトリだった: EISDIR）が起きた場合、履歴とストレージが
  // 変化していなければ、409 の後も snapshot は使え、同じ prepare の再試行で 200 になる（恒久的な拒否にしない）ことを検証。
  it('keeps preparation input errors retryable when history and storage are unchanged', async () => {
    mockMountFixture();
    const sample = csiHistoryPreparationFixture();
    const retained = retainedHistory(sample);
    retained.historyPrepare.mockRejectedValueOnce(
      Object.assign(new Error('Directory target'), { code: 'EISDIR' }),
    );
    vi.spyOn(nativeReadback, 'readCurrentCsiNative')
      .mockResolvedValueOnce(nativeFixture.valid[0].response)
      .mockResolvedValue(sample.response);
    await start();
    expect((await history('bind')).status).toBe(200);
    expect((await prepare(sample.intentRef)).status).toBe(409);
    expect((await history('snapshot')).status).toBe(200);
    expect((await prepare(sample.intentRef)).status).toBe(200);
  });

  // 【補足】read_file（読み取り専用ツール）の execute 用フィクスチャを作る。共有フィクスチャ valid[3]
  // （execute-read-only）を複製し、入力リソース（ツール名と入力 JSON を包んだラッパー）を note.txt の読み取りに
  // 差し替える。それに合わせて argsDigest・byteLength・digest・grant 内の参照もすべて計算し直し、
  // ブローカーの記録として矛盾のない（coherent な）応答にしている。
  function readExecutionFixture() {
    const sample = structuredClone(nativeFixture.valid[3]);
    const payloadJson = JSON.stringify({
      toolName: 'read_file',
      input: { file_path: 'note.txt', offset: 0 },
    });
    const bytes = Buffer.from(
      JSON.stringify({
        harnessSessionId: candidate.identity.sessionId,
        runtimeSessionId: candidate.identity.sessionId,
        payloadJson,
      }),
    );
    const evidence = sample.response.evidence;
    evidence.executionReference.argsDigest = `sha256:${createHash('sha256').update(payloadJson).digest('hex')}`;
    evidence.executionReference.inputRef.byteLength = bytes.length;
    evidence.executionReference.inputRef.digest = createHash('sha256')
      .update(bytes)
      .digest('hex');
    evidence.grant.executionReference = structuredClone(
      evidence.executionReference,
    );
    evidence.resources[0] = {
      reference: evidence.executionReference.inputRef,
      bytesBase64: bytes.toString('base64'),
    };
    return sample;
  }

  // 【補足】prepare（事前状態のバックアップ）の実行中に execute が来た場合を、2 つのタイミングで検証する:
  // - 'new request': prepare が始まってから新しい execute 要求が届く。
  // - 'pending readback': execute の読み戻しが先に始まって止まっており、その間に prepare が始まる。
  // どちらでも、execute は 409 で拒否され、準備中にツールは 1 回も実行されない（ファイルが変わると
  // バックアップと食い違うため）。prepare は 200 で完了し、その後の execute の再試行は 200、snapshot も 200。
  // 履歴の所有者（retained owner）は退役させず、同じ prepare の再送でもバックアップは 1 回のまま。
  // `reading ??= ...` は「reading が null/undefined のときだけ代入する」演算子。
  it.each(['new request', 'pending readback'])(
    'refuses %s during preparation without retiring the retained owner',
    async (timing) => {
      mockMountFixture();
      const preparation = csiHistoryPreparationFixture();
      const retained = retainedHistory(preparation);
      const read = readExecutionFixture();
      let releasePreparation!: () => void;
      const preparing = new Promise<void>((resolve) => {
        releasePreparation = resolve;
      });
      retained.historyPrepare.mockImplementation(() => preparing);
      let releaseReadback!: () => void;
      const readback = new Promise<void>((resolve) => {
        releaseReadback = resolve;
      });
      const native = vi
        .spyOn(nativeReadback, 'readCurrentCsiNative')
        .mockImplementation(async (_boot, _installed, action) => {
          if (action === 'execute' && timing === 'pending readback')
            await readback;
          return (action === 'bind'
            ? nativeFixture.valid[0].response
            : action === 'prepare'
              ? preparation.response
              : read.response) as unknown as Awaited<
            ReturnType<typeof nativeReadback.readCurrentCsiNative>
          >;
        });
      const execute = vi
        .spyOn(ManagedToolExecutor.prototype, 'execute')
        .mockResolvedValue({
          executionStatus: 'success',
          responseParts: [{ text: 'owned Read result' }],
        });
      await start();
      expect((await history('bind')).status).toBe(200);
      let reading: Promise<Response> | undefined;
      let preparingRequest: Promise<Response> | undefined;
      let response: Response;
      let executionsDuringPreparation: number;
      try {
        if (timing === 'pending readback') {
          reading = send('execute', read.request);
          await vi.waitFor(() =>
            expect(native).toHaveBeenCalledWith(
              candidate,
              installed,
              'execute',
              read.request.subject,
            ),
          );
        }
        preparingRequest = prepare(preparation.intentRef);
        await vi.waitFor(() =>
          expect(retained.historyPrepare).toHaveBeenCalledTimes(1),
        );
        reading ??= send('execute', read.request);
        releaseReadback();
        response = await reading;
        executionsDuringPreparation = execute.mock.calls.length;
      } finally {
        releaseReadback();
        releasePreparation();
      }
      expect((await preparingRequest!).status).toBe(200);
      expect(response!.status).toBe(409);
      expect(executionsDuringPreparation!).toBe(0);
      expect((await send('execute', read.request)).status).toBe(200);
      expect(execute).toHaveBeenCalledTimes(1);
      expect((await history('snapshot')).status).toBe(200);
      expect((await prepare(preparation.intentRef)).status).toBe(200);
      expect(retained.historyPrepare).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】逆に、execute（read_file）が実行中のときに prepare が来た場合、バックアップを始める前に 409 で拒否し、
  // execute 完了後に同じ prepare を再試行すれば 200 になることを検証（バックアップは 1 回だけ）。
  it('refuses preparation before preimage effects while an execution is active and permits the same retry', async () => {
    mockMountFixture();
    const preparation = csiHistoryPreparationFixture();
    const retained = retainedHistory(preparation);
    const read = readExecutionFixture();
    vi.spyOn(nativeReadback, 'readCurrentCsiNative').mockImplementation(
      async (_boot, _installed, action) =>
        (action === 'bind'
          ? nativeFixture.valid[0].response
          : action === 'prepare'
            ? preparation.response
            : read.response) as unknown as Awaited<
          ReturnType<typeof nativeReadback.readCurrentCsiNative>
        >,
    );
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const execute = vi
      .spyOn(ManagedToolExecutor.prototype, 'execute')
      .mockImplementation(async () => {
        await pending;
        return {
          executionStatus: 'success',
          responseParts: [{ text: 'owned Read result' }],
        };
      });
    await start();
    expect((await history('bind')).status).toBe(200);
    const reading = send('execute', read.request);
    let response: Response;
    let preimagesBeforeRetry: number;
    try {
      await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
      response = await prepare(preparation.intentRef);
      preimagesBeforeRetry = retained.historyPrepare.mock.calls.length;
    } finally {
      release();
    }
    expect((await reading).status).toBe(200);
    expect(response!.status).toBe(409);
    expect(preimagesBeforeRetry!).toBe(0);
    expect((await prepare(preparation.intentRef)).status).toBe(200);
    expect(retained.historyPrepare).toHaveBeenCalledTimes(1);
    expect((await history('snapshot')).status).toBe(200);
  });

  // 【補足】execute ルートは、HTTP 要求本文ではなく、その都度ブローカーから読み戻した（fresh な）記録の入力を使って
  // ツールを実行することを検証する:
  // - 実行器には、読み戻した実行参照（sessionId / promptId / callId / argsDigest）と、入力リソースのラッパーから
  //   取り出した read_file の入力がそのまま渡される。応答は settled + 結果。
  // - 2 回目は読み戻しが失敗する（認可が変わった）ように設定しており、409 になってツールは再実行されない。
  it('uses fresh original Read input on the private execute route with labelled authority/executor seams', async () => {
    mockMountFixture();
    retainedHistory(csiHistoryPreparationFixture());
    const sample = readExecutionFixture();
    const native = vi
      .spyOn(nativeReadback, 'readCurrentCsiNative')
      .mockResolvedValueOnce(nativeFixture.valid[0].response)
      .mockResolvedValueOnce(sample.response)
      .mockRejectedValue(new Error('Original authorization changed'));
    const result = {
      executionStatus: 'success' as const,
      responseParts: [{ text: 'owned Read result' }],
    };
    const execute = vi
      .spyOn(ManagedToolExecutor.prototype, 'execute')
      .mockResolvedValue(result);
    await start();
    expect((await history('bind')).status).toBe(200);
    const response = await send('execute', sample.request);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ...sample.request,
      state: 'settled',
      result,
    });
    const reference = sample.response.evidence.executionReference;
    const wrapper = JSON.parse(
      Buffer.from(
        sample.response.evidence.resources[0].bytesBase64,
        'base64',
      ).toString(),
    );
    expect(execute).toHaveBeenCalledExactlyOnceWith(
      {
        sessionId: reference.sessionId,
        promptId: reference.promptId,
        callId: reference.callId,
        argsDigest: reference.argsDigest,
      },
      'read_file',
      JSON.parse(wrapper.payloadJson).input,
    );
    expect((await send('execute', sample.request)).status).toBe(409);
    expect(native).toHaveBeenLastCalledWith(
      candidate,
      installed,
      'execute',
      sample.request.subject,
    );
    expect(execute).toHaveBeenCalledTimes(1);
  });

  // 【補足】64KiB を超える結果（'中' は UTF-8 で 3 バイトなので 25000 文字で約 75KB）でも、実行器の結果予算内であれば
  // 切り詰めずに返し、再送でも同じ結果を返すことを検証（HTTP 本文の 64KiB 上限と混同しないため）。
  it('delivers settled results above 64 KiB within the executor result budget', async () => {
    mockMountFixture();
    retainedHistory(csiHistoryPreparationFixture());
    const sample = readExecutionFixture();
    vi.spyOn(nativeReadback, 'readCurrentCsiNative')
      .mockResolvedValueOnce(nativeFixture.valid[0].response)
      .mockResolvedValue(sample.response);
    const result = {
      executionStatus: 'success' as const,
      responseParts: [{ text: '中'.repeat(25000) }],
    };
    vi.spyOn(ManagedToolExecutor.prototype, 'execute').mockResolvedValue(
      result,
    );
    await start();
    expect((await history('bind')).status).toBe(200);
    for (let retry = 0; retry < 2; retry++) {
      const response = await send('execute', sample.request);
      expect(response.status).toBe(200);
      expect(await response.json()).toHaveProperty('result', result);
    }
  });

  // 【補足】ファイルを変更するツール（write_file / edit）は、同じワーカーでキャッシュされた元の準備（prepare）結果が
  // 無ければ実行できないことを検証する。手順:
  // 1. 準備済み（stage: 'prepared'）の履歴本文を作り、そのリソース参照（preparedRef）を含む execute の読み戻し応答を組み立てる。
  // 2. prepare 前の execute は 409 で、ツールは実行されない。
  // 3. prepare（200）後は、たとえ以後の履歴観測が失敗する（先行するファイル変更で作業ファイルが既に変わっている）
  //    状況でも、キャッシュした準備を根拠に execute は 200 になり、正しい参照と入力でツールが 1 回実行される。
  it.each(['write_file', 'edit'])(
    'requires the cached original preparation for %s and keeps it after earlier file changes with labelled seams',
    async (toolName) => {
      mockMountFixture();
      const preparation = csiHistoryPreparationFixture();
      const retained = retainedHistory(preparation);
      const index = toolName === 'write_file' ? 1 : 2;
      const references = preparation.response.evidence['members'] as Array<
        Record<string, unknown>
      >;
      const reference = references[index];
      const preparedBody = {
        schemaVersion: 2,
        profile: candidate.identity.profile,
        runtimeSessionId: candidate.identity.sessionId,
        ...preparation.observation,
        preparation: {
          ...preparation.preparation,
          stage: 'prepared',
          intentRef: preparation.intentRef,
        },
      };
      const bytes = Buffer.from(JSON.stringify(preparedBody));
      const preparedRef = {
        resourceId: randomUUID(),
        kind: 'managed-file_history',
        schemaVersion: 1,
        byteLength: bytes.length,
        digest: createHash('sha256').update(bytes).digest('hex'),
      };
      const request = {
        ...nativeFixture.valid[3].request,
        subject: preparation.preparation.invocations[index].executionCallId,
      };
      const response = {
        ...nativeFixture.valid[3].response,
        subject: request.subject,
        evidence: {
          ...nativeFixture.valid[3].response.evidence,
          executionReference: reference,
          preparedRef,
          resources: [
            ...(
              preparation.response.evidence['resources'] as Array<{
                reference: { resourceId: string };
                bytesBase64: string;
              }>
            ).filter((resource) =>
              [
                preparation.preparation.invocations[index].inputRef.resourceId,
                preparation.preparation.invocations[index].toolDefinitionRef
                  .resourceId,
              ].includes(resource.reference.resourceId),
            ),
            { reference: preparedRef, bytesBase64: bytes.toString('base64') },
          ],
        },
      };
      vi.spyOn(nativeReadback, 'readCurrentCsiNative').mockImplementation(
        async (_boot, _installed, action) =>
          (action === 'bind'
            ? nativeFixture.valid[0].response
            : action === 'prepare'
              ? preparation.response
              : response) as unknown as Awaited<
            ReturnType<typeof nativeReadback.readCurrentCsiNative>
          >,
      );
      const execute = vi
        .spyOn(ManagedToolExecutor.prototype, 'execute')
        .mockResolvedValue({
          executionStatus: 'success',
          responseParts: [{ text: 'owned result' }],
        });
      await start();
      expect((await history('bind')).status).toBe(200);
      expect((await send('execute', request)).status).toBe(409);
      expect(execute).not.toHaveBeenCalled();
      expect((await prepare(preparation.intentRef)).status).toBe(200);
      retained.observe.mockRejectedValue(
        new Error('Later working files already changed'),
      );
      expect((await send('execute', request)).status).toBe(200);
      expect(execute).toHaveBeenCalledExactlyOnceWith(
        {
          sessionId: reference['sessionId'],
          promptId: reference['promptId'],
          callId: reference['callId'],
          argsDigest: reference['argsDigest'],
        },
        toolName,
        toolName === 'write_file'
          ? { file_path: 'new.txt', content: 'new bytes' }
          : { file_path: 'existing.txt', old_string: 'a', new_string: 'b' },
      );
    },
  );

  // 【補足】execute の読み戻し中にワーカーを close した場合: close はまず受付を封鎖し、止まっている読み戻しの完了を
  // 待ってから合成器を close する（読み戻し再開前は合成器の close が呼ばれない）。読み戻しが終わっても封鎖済みなので
  // ツールは実行されない（ファイル I/O を始めない）。
  it('seals during fresh execution readback and joins it before closing without starting I/O', async () => {
    mockMountFixture();
    const retained = retainedHistory(csiHistoryPreparationFixture());
    const sample = nativeFixture.valid[3];
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const native = vi
      .spyOn(nativeReadback, 'readCurrentCsiNative')
      .mockResolvedValueOnce(nativeFixture.valid[0].response)
      .mockImplementation(async () => {
        await paused;
        return sample.response;
      });
    const execute = vi.spyOn(ManagedToolExecutor.prototype, 'execute');
    await start();
    expect((await history('bind')).status).toBe(200);
    const request = send('execute', sample.request).catch(() => undefined);
    await vi.waitFor(() => expect(native).toHaveBeenCalledTimes(2));
    const closing = worker!.close();
    expect(retained.close).not.toHaveBeenCalled();
    resume();
    await closing;
    await request;
    worker = undefined;
    expect(execute).not.toHaveBeenCalled();
    expect(retained.close).toHaveBeenCalledTimes(1);
  });

  // 【補足】prepare の同時実行と冪等性を検証する:
  // 1. 1 回目の prepare の読み戻しを止めている間に同じ prepare を再送すると、再送は 1 回目の Promise に合流し、
  //    両方 200 になる。バックアップ処理は 1 回だけで、対象パス（existing.txt, new.txt）はブローカーから読み戻した
  //    記録（fresh native evidence）から導出される（要求本文から取らない）。
  // 2. 完了後の同じ prepare は、読み戻しをやり直さずキャッシュで 200。
  // 3. ダイジェストの違う準備参照は 409（別の準備と取り違えない）。
  it('joins the original prepare promise and derives mutation paths from fresh native evidence', async () => {
    mockMountFixture();
    const sample = csiHistoryPreparationFixture();
    const retained = retainedHistory(sample);
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const native = vi
      .spyOn(nativeReadback, 'readCurrentCsiNative')
      .mockResolvedValueOnce(
        nativeFixture.valid[0].response as unknown as Awaited<
          ReturnType<typeof nativeReadback.readCurrentCsiNative>
        >,
      )
      .mockImplementation(async () => {
        await paused;
        return sample.response;
      });
    await start();
    expect((await history('bind')).status).toBe(200);
    const first = prepare(sample.intentRef);
    await vi.waitFor(() => expect(native).toHaveBeenCalledTimes(2));
    const retry = prepare(sample.intentRef);
    resume();
    expect((await first).status).toBe(200);
    expect((await retry).status).toBe(200);
    expect(retained.historyPrepare).toHaveBeenCalledExactlyOnceWith(
      sample.preparation.promptId,
      ['existing.txt', 'new.txt'],
    );
    expect(retained.compose).toHaveBeenCalledTimes(1);
    expect(native).toHaveBeenLastCalledWith(
      candidate,
      installed,
      'prepare',
      sample.intentRef,
    );
    expect((await prepare(sample.intentRef)).status).toBe(200);
    expect(native).toHaveBeenCalledTimes(2);
    expect(
      (await prepare({ ...sample.intentRef, digest: 'a'.repeat(64) })).status,
    ).toBe(409);
    expect(retained.historyPrepare).toHaveBeenCalledTimes(1);
  });

  // 【補足】バックアップ処理が途中で失敗し、その影響（作りかけのバックアップ等）を説明できない状態になった場合:
  // - prepare は 409 で、再試行しても 409 のまま、バックアップのコピーをやり直さない（1 回だけ）。
  // - snapshot も 409 'managed_csi_history_retirement_required'（このワーカーは退役が必要）になる。
  // - drain の観測は BLOCKED で、阻害要因に 'history-prepare-failed' が含まれる。
  // 副作用の結果が不明なまま処理を続けると、履歴とファイルの整合性が壊れるおそれがあるため。
  it('retains a failed prepare without recopying preimages on retries', async () => {
    mockMountFixture();
    const sample = csiHistoryPreparationFixture();
    const retained = retainedHistory(sample);
    retained.historyPrepare.mockImplementation(async () => {
      retained.observe.mockRejectedValueOnce(
        new Error('Retained effects cannot be accounted for'),
      );
      throw new Error('Owned backup failed');
    });
    const native = vi
      .spyOn(nativeReadback, 'readCurrentCsiNative')
      .mockResolvedValueOnce(
        nativeFixture.valid[0].response as unknown as Awaited<
          ReturnType<typeof nativeReadback.readCurrentCsiNative>
        >,
      )
      .mockResolvedValue(sample.response);
    await start();
    expect((await history('bind')).status).toBe(200);
    expect((await prepare(sample.intentRef)).status).toBe(409);
    expect((await prepare(sample.intentRef)).status).toBe(409);
    expect(retained.historyPrepare).toHaveBeenCalledTimes(1);
    expect(native).toHaveBeenCalledTimes(2);
    const snapshot = await history('snapshot');
    expect(snapshot.status).toBe(409);
    expect(await snapshot.json()).toHaveProperty(
      'code',
      'managed_csi_history_retirement_required',
    );
    const drained = await (await send('drain', fixture.drainRequest)).json();
    expect(drained.workState).toBe('BLOCKED');
    expect(drained.blockers).toContain('history-prepare-failed');
  });

  // 【補足】バックアップ処理中に snapshot 要求が届いて待ち行列に入った後、バックアップが（副作用を残して）失敗した場合、
  // 待っていた snapshot も 409 'managed_csi_history_retirement_required' になることを検証。
  // readCsiFileHistoryEnvelope の呼び出し回数（6 回）で、snapshot 要求が解析済み＝待ち行列に入ったことを確かめている。
  it('refuses an already queued snapshot after an effectful prepare fails', async () => {
    mockMountFixture();
    const sample = csiHistoryPreparationFixture();
    const retained = retainedHistory(sample);
    let release!: () => void;
    retained.historyPrepare.mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      retained.observe.mockRejectedValueOnce(
        new Error('Retained effects cannot be accounted for'),
      );
      throw new Error('Post-effect preparation failed');
    });
    vi.spyOn(nativeReadback, 'readCurrentCsiNative')
      .mockResolvedValueOnce(nativeFixture.valid[0].response)
      .mockResolvedValue(sample.response);
    const envelopes = vi.spyOn(historyProtocol, 'readCsiFileHistoryEnvelope');
    await start();
    expect((await history('bind')).status).toBe(200);
    const preparation = prepare(sample.intentRef);
    await vi.waitFor(() =>
      expect(retained.historyPrepare).toHaveBeenCalledTimes(1),
    );
    const snapshot = history('snapshot');
    await vi.waitFor(() => expect(envelopes).toHaveBeenCalledTimes(6));
    release();
    expect((await preparation).status).toBe(409);
    const response = await snapshot;
    expect(response.status).toBe(409);
    expect(await response.json()).toHaveProperty(
      'code',
      'managed_csi_history_retirement_required',
    );
  });

  // 【補足】bind 時から履歴観測が変わっている（バックアップディレクトリの inode が違う）場合、
  // prepare はバックアップの I/O を始める前に 409 で拒否することを検証。
  it('refuses changed original observation before preimage I/O', async () => {
    mockMountFixture();
    const sample = csiHistoryPreparationFixture();
    const retained = retainedHistory(sample);
    vi.spyOn(nativeReadback, 'readCurrentCsiNative')
      .mockResolvedValueOnce(
        nativeFixture.valid[0].response as unknown as Awaited<
          ReturnType<typeof nativeReadback.readCurrentCsiNative>
        >,
      )
      .mockResolvedValue(sample.response);
    await start();
    expect((await history('bind')).status).toBe(200);
    retained.observe.mockResolvedValue({
      history: sample.observation.state,
      storage: {
        backupDirectory: {
          ...sample.observation.backupDirectory,
          directoryInode: '99',
        },
        retainedBackups: [],
      },
    });
    expect((await prepare(sample.intentRef)).status).toBe(409);
    expect(retained.historyPrepare).not.toHaveBeenCalled();
  });

  // 【補足】prepare の読み戻し中にワーカーを close した場合も、封鎖 → 読み戻しの完了待ち → 合成器の close の順になり、
  // バックアップ処理は始まらないことを検証（execute 版の上のテストと同じ考え方）。
  it('seals and joins pending preparation readback before closing the original composition', async () => {
    mockMountFixture();
    const sample = csiHistoryPreparationFixture();
    const retained = retainedHistory(sample);
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const native = vi
      .spyOn(nativeReadback, 'readCurrentCsiNative')
      .mockResolvedValueOnce(
        nativeFixture.valid[0].response as unknown as Awaited<
          ReturnType<typeof nativeReadback.readCurrentCsiNative>
        >,
      )
      .mockImplementation(async () => {
        await paused;
        return sample.response;
      });
    await start();
    expect((await history('bind')).status).toBe(200);
    const request = prepare(sample.intentRef).catch(() => undefined);
    await vi.waitFor(() => expect(native).toHaveBeenCalledTimes(2));
    const closing = worker!.close();
    expect(retained.close).not.toHaveBeenCalled();
    resume();
    await closing;
    await request;
    worker = undefined;
    expect(retained.historyPrepare).not.toHaveBeenCalled();
    expect(retained.close).toHaveBeenCalledTimes(1);
  });

  // 【補足】bind の同時実行と封鎖後の振る舞いを検証する:
  // 1. bind の読み戻しを止めている間に、bind の再送と snapshot を送る。再開まで合成器は作られない。
  // 2. 再開すると 3 つとも 200 で同じ観測結果を返す。読み戻しと合成器の構築は 1 回だけ（合流している）。
  // 3. drain すると BLOCKED で、阻害要因に 'retained-history-bound'（履歴を保持したまま bind 済み）が含まれる。
  // 4. 封鎖後は bind / prepare / execute が 409（新しい読み戻しもしない）だが、snapshot（観測）は 200。
  // 5. ワーカーの close で合成器の close とマウントの close がそれぞれ 1 回呼ばれる。
  it('joins concurrent bind, waits before snapshot and observes the retained owner after seal', async () => {
    const mount = mockMountFixture();
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const native = vi
      .spyOn(nativeReadback, 'readCurrentCsiNative')
      .mockImplementation(async () => {
        await paused;
        return nativeFixture.valid[0].response as unknown as Awaited<
          ReturnType<typeof nativeReadback.readCurrentCsiNative>
        >;
      });
    const observe = vi.fn().mockResolvedValue({
      history: observation.state,
      storage: {
        backupDirectory: observation.backupDirectory,
        retainedBackups: [],
      },
    });
    let originalMount: ManagedCsiMount;
    const close = vi.fn(() => originalMount.close());
    const compose = vi
      .spyOn(composer, 'composeManagedCsiFiles')
      .mockImplementation(async (options) => {
        originalMount = options.mount;
        return { observe, close } as unknown as Awaited<
          ReturnType<typeof composer.composeManagedCsiFiles>
        >;
      });
    await start();
    const first = history('bind');
    await vi.waitFor(() => expect(native).toHaveBeenCalledTimes(1));
    const retry = history('bind');
    const snapshot = history('snapshot');
    expect(compose).not.toHaveBeenCalled();
    resume();
    for (const response of await Promise.all([first, retry, snapshot])) {
      expect(response.status).toBe(200);
      expect((await response.json()).observation).toEqual(observation);
    }
    expect(native).toHaveBeenCalledTimes(1);
    expect(compose).toHaveBeenCalledTimes(1);
    expect(observe).toHaveBeenCalledTimes(2);
    const drain = await (await send('drain', fixture.drainRequest)).json();
    expect(drain.workState).toBe('BLOCKED');
    expect(drain.blockers).toContain('retained-history-bound');
    expect((await history('bind')).status).toBe(409);
    expect(
      (await prepare(csiHistoryPreparationFixture().intentRef)).status,
    ).toBe(409);
    expect((await send('execute', readExecutionFixture().request)).status).toBe(
      409,
    );
    expect(native).toHaveBeenCalledTimes(1);
    expect((await history('snapshot')).status).toBe(200);
    await worker!.close();
    worker = undefined;
    expect(close).toHaveBeenCalledTimes(1);
    expect(mount.close).toHaveBeenCalledTimes(1);
  });
  // 【補足】ブローカーの読み戻しが常に失敗する場合、bind は毎回 409 で、合成器は作られず、
  // bind されていないので snapshot も 409 になることを検証（読み戻しは bind の 2 回分だけ）。
  it('refuses every unavailable bind attempt without constructing history', async () => {
    mockMountFixture();
    const native = vi
      .spyOn(nativeReadback, 'readCurrentCsiNative')
      .mockRejectedValue(new Error('Original native owner unavailable'));
    const compose = vi.spyOn(composer, 'composeManagedCsiFiles');
    await start();
    expect((await history('bind')).status).toBe(409);
    expect((await history('bind')).status).toBe(409);
    expect((await history('snapshot')).status).toBe(409);
    expect(native).toHaveBeenCalledTimes(2);
    expect(compose).not.toHaveBeenCalled();
  });
  // 【補足】bind の読み戻し中に close した場合、close はまず封鎖し、読み戻しの完了を待ってからマウントを close する
  // （await Promise.resolve() で 1 マイクロタスク進めても、まだマウントの close は呼ばれていない）。
  // 封鎖済みなので合成器は作られない。
  it('close seals first and joins a pending native read before closing the original mount', async () => {
    const mount = mockMountFixture();
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const native = vi
      .spyOn(nativeReadback, 'readCurrentCsiNative')
      .mockImplementation(async () => {
        await paused;
        return nativeFixture.valid[0].response as unknown as Awaited<
          ReturnType<typeof nativeReadback.readCurrentCsiNative>
        >;
      });
    const compose = vi.spyOn(composer, 'composeManagedCsiFiles');
    await start();
    const request = history('bind').catch(() => undefined);
    await vi.waitFor(() => expect(native).toHaveBeenCalledTimes(1));
    const closing = worker!.close();
    const result = closing.catch(() => undefined);
    await Promise.resolve();
    expect(mount.close).not.toHaveBeenCalled();
    resume();
    await result;
    await request;
    worker = undefined;
    expect(compose).not.toHaveBeenCalled();
    expect(mount.close).toHaveBeenCalledTimes(1);
  });
});

// 【補足】boot 文書の読み込み経路と起動前の身元確認を検証する（boot4 / boot5）:
// 1. コンテナ用の読み込み（ファイルから readManagedRuntimeContainerBoot）では受理される。
// 2. 標準入力などストリームからの読み込み（readManagedRuntimeWorkerBoot、ローカル用）では拒否される。
// 3. 第 4 引数 containerMode（コンテナ内で動いていることを示すフラグ）なしでの起動は拒否される。
// 4. Pod UID が boot と食い違う環境では起動を拒否し、マウントの観測すら行わない。
// 5. JSON 内に "version" が重複したファイルは拒否される（曖昧な JSON を受け付けない）。
it.each([boot, parseManagedCsiFileBoot(fixture.executionBoot5)])(
  'accepts exact boot$version only at container reader and refuses local/stale/incomplete identity before mount',
  async (candidate) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'csi-file-boot-'));
    try {
      const file = path.join(directory, 'boot.json');
      await writeFile(file, JSON.stringify(candidate));
      expect(await readManagedRuntimeContainerBoot(file)).toEqual(candidate);
      await expect(
        readManagedRuntimeWorkerBoot(
          Readable.from([JSON.stringify(candidate)]),
        ),
      ).rejects.toThrow();
      const observe = vi.spyOn(ManagedCsiMount.prototype, 'observe');
      await expect(
        startManagedRuntimeAttestationWorker(candidate),
      ).rejects.toThrow();
      vi.stubEnv('QWEN_POD_UID', 'foreign');
      await expect(
        startManagedRuntimeAttestationWorker(
          candidate,
          undefined,
          undefined,
          true,
        ),
      ).rejects.toThrow();
      expect(observe).not.toHaveBeenCalled();
      await writeFile(
        file,
        JSON.stringify(candidate).replace(
          `"version":${candidate.version}`,
          `"version":${candidate.version},"version":${candidate.version}`,
        ),
      );
      await expect(readManagedRuntimeContainerBoot(file)).rejects.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
