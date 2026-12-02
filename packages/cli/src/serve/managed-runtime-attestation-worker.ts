/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Runtime ワーカープロセスのエントリーポイント。
// `qwen` CLI のルート 'managed-runtime-worker'（packages/cli/src/cli.ts）から
// runManagedRuntimeAttestationWorker() が呼ばれ、次を行う:
//   1. boot ペイロード（身元・トークン・ワークスペース情報）を stdin またはコンテナ用 boot ファイルから読む
//   2. boot のバージョン（v1〜v6）に応じて、アテステーション/ツール実行/コンテキスト/CSI ストレージ/
//      外部ストレージ公開などのルートを Express アプリに登録する
//   3. 宣言済みルートだけを通すゲート付き HTTP サーバーを起動（通常は 127.0.0.1 の空きポート、
//      コンテナモードでは 0.0.0.0:43190）
//   4. 起動完了を表す ready JSON を stdout に 1 行書き、ホストに URL 等を知らせる
//   5. SIGINT/SIGTERM や親プロセスとの IPC チャネル切断で安全に終了する
// boot バージョンの概略: v1=単純なワークスペースワーカー、v2=managed-context/1（コンテキストワーカー）、
// v3=CSI ディスク付きコンテキスト、v4〜v6=CSI ファイルワーカー（managed-csi-file-worker.ts へ委譲）。
// managed-runtime-ssh-worker.ts も startManagedRuntimeAttestationWorker() を動的 import して使う。

import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Readable } from 'node:stream';
import express from 'express';
import {
  ownedManagedRuntimeRouteGate,
  registerManagedRuntimeAttestationRoute,
  type ManagedRuntimeAttestationIdentity,
} from './managed-runtime-attestation-contract.js';
import {
  createManagedContextReady,
  parseManagedContextBoot,
  type ManagedContextBoot,
  type ManagedContextReady,
} from './managed-context-envelope.js';
import {
  ManagedContextMount,
  registerManagedContextRoutes,
} from './managed-context-worker.js';
import {
  ManagedToolExecutor,
  type ManagedShellCapturePublisher,
} from './managed-runtime-tool-executor.js';
import {
  ManagedRuntimeLedger,
  managedRuntimeLedgerFromEnvironment,
} from './managed-runtime-ledger.js';
import type { ManagedSshRuntime } from './managed-runtime-ssh-worker.js';
import {
  isWorkspaceToolCapability,
  MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST,
} from './managed-workspace-activation.js';
import { ManagedRuntimeTerminals } from './managed-runtime-terminal.js';
import { registerManagedTerminalRoutes } from './managed-terminal-routes.js';
import { ManagedShellPublisherRegistry } from './managed-shell-publisher.js';
import { registerManagedRuntimeToolRoutes } from './managed-runtime-tool-routes.js';
import { resolveManagedRuntimeWorkerRoutePlan } from './managed-runtime-worker-routes.js';
import { scrubAndReportInheritedLoaderEnv } from '../config/shared-env-keys.js';
import { registerManagedRuntimeProviderRoute } from './managed-runtime-provider-worker.js';
import {
  parseManagedCsiBoot,
  type ManagedCsiBoot,
} from './managed-csi-envelope.js';
import { ManagedCsiMount } from './managed-csi-mount.js';
import { isCsiFilesCapability } from './managed-csi-file-profile.js';
import {
  parseManagedCsiFileBoot,
  parseManagedCsiFileJson,
  type ManagedCsiFileBoot,
} from './managed-csi-file-envelope.js';
import {
  startManagedCsiFileWorker,
  type ManagedCsiFileWorkerHandle,
} from './managed-csi-file-worker.js';
import {
  registerManagedCsiAttestationRoute,
  registerManagedCsiDrainRoute,
  registerManagedCsiAckRoute,
} from './managed-csi-worker.js';

import {
  readManagedExternalBoot,
  activateManagedExternalStorage,
  type ManagedExternalContextBoot,
} from './managed-external-storage.js';
import {
  ManagedExternalPublication,
  EXTERNAL_PUBLICATION_ROUTES,
} from './managed-external-publication.js';

// 【補足】boot ペイロードの上限（32 KiB）と読み取りタイムアウト（30 秒）。不正時のメッセージは
// 詳細を漏らさないよう常に同じ文言にしている。BOOT_KEYS は boot v1 が「ちょうど」持つべきキー一覧。
const MANAGED_RUNTIME_WORKER_BOOT_LIMIT_BYTES = 32 * 1024;
const MANAGED_RUNTIME_WORKER_BOOT_TIMEOUT_MS = 30_000;
const INVALID_BOOT_MESSAGE = 'Managed Runtime worker boot payload is invalid.';
const BOOT_KEYS = Object.freeze([
  'capabilityDigest',
  'epoch',
  'isolationClass',
  'leaseId',
  'provisionRequestId',
  'runtimeIncarnation',
  'runtimeInstanceId',
  'tenantId',
  'token',
  'type',
  'version',
  'workspaceCwd',
  'workspaceGeneration',
  'workspaceId',
] as const);

// 【補足】boot v1 の形。アテステーション用の身元情報に type/version を足したもの。
export interface ManagedRuntimeWorkerBoot
  extends ManagedRuntimeAttestationIdentity {
  readonly type: 'boot';
  readonly version: 1;
}

// 【補足】boot v1 ワーカーが起動完了時に stdout へ出す ready メッセージ。url がホストからの接続先。
export interface ManagedRuntimeWorkerReady {
  readonly type: 'ready';
  readonly version: 1;
  readonly runtimeInstanceId: string;
  readonly runtimeIncarnation: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly url: string;
}

// 【補足】起動したワーカーのハンドル。ready は stdout に出す内容、publication は外部ストレージ公開用の
// 専用リスナー（あれば）の URL とパス、close() はワーカー全体の終了処理。
export interface ManagedRuntimeAttestationWorkerHandle {
  readonly ready: (ManagedRuntimeWorkerReady | ManagedContextReady) & {
    readonly publication?: {
      readonly url: string;
      readonly paths: readonly string[];
    };
  };
  close(): Promise<void>;
}

// 【補足】boot v1 判定の型ガード。キー集合が BOOT_KEYS と完全一致し、type='boot'・version=1 であること。
// 各値の妥当性は後で registerManagedRuntimeAttestationRoute() 内のスナップショット検証が見る。
function isExactBoot(value: unknown): value is ManagedRuntimeWorkerBoot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value).sort();
  if (
    keys.length !== BOOT_KEYS.length ||
    !keys.every((key, index) => key === BOOT_KEYS[index])
  ) {
    return false;
  }
  const boot = value as Record<string, unknown>;
  return boot['type'] === 'boot' && boot['version'] === 1;
}

// 【補足】入力ストリームを上限付きで最後まで読み、1 つの Buffer にまとめる。
// `for await (const chunk of input)` は Readable を非同期イテレーターとして読む構文。
async function collectManagedRuntimeWorkerBoot(
  input: Readable,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of input) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.byteLength;
    if (size > MANAGED_RUNTIME_WORKER_BOOT_LIMIT_BYTES) {
      throw new Error(INVALID_BOOT_MESSAGE);
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

// 【補足】boot 文書を解析する。v1 形式に完全一致すればそれを、そうでなければ v2
// （managed-context/1）として parseManagedContextBoot() で検証する。CSI ファイル用の
// ケイパビリティを持つ boot はこの経路では受け付けない（コンテナ boot 経由のみ）。
function parseWorkerBoot(
  document: Buffer,
): ManagedRuntimeWorkerBoot | ManagedContextBoot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(document.toString('utf8'));
  } catch {
    throw new Error(INVALID_BOOT_MESSAGE);
  }
  if (isExactBoot(parsed)) {
    if (isCsiFilesCapability(parsed.capabilityDigest))
      throw new Error(INVALID_BOOT_MESSAGE);
    return parsed;
  }
  try {
    // Boot v2 is UTF-8: bytes that are not are refused, never replaced.
    // boot v2 は UTF-8: UTF-8 として不正なバイトは置換せず拒否する（fatal: true）。
    new TextDecoder('utf-8', { fatal: true }).decode(document);
    const boot = parseManagedContextBoot(parsed);
    if (isCsiFilesCapability(boot.capabilityDigest))
      throw new Error(INVALID_BOOT_MESSAGE);
    return boot;
  } catch {
    throw new Error(INVALID_BOOT_MESSAGE);
  }
}

/** Reads boot v1, or boot v2 of `managed-context/1`, from standard input. （標準入力から boot v1、または `managed-context/1` の boot v2 を読み取る） */
export async function readManagedRuntimeWorkerBoot(
  input: Readable,
): Promise<ManagedRuntimeWorkerBoot | ManagedContextBoot> {
  return parseWorkerBoot(await readBootDocument(input));
}

// 【補足】タイムアウト付きの読み取り。Promise.race で「読み取り完了」と「30 秒タイマー」を競わせ、
// タイマーが先なら入力を破棄して失敗させる。timeout.unref() でタイマーがプロセス終了を妨げないようにし、
// finally で必ずタイマーを解除する。
async function readBootDocument(input: Readable): Promise<Buffer> {
  let timeout: NodeJS.Timeout | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      input.destroy();
      reject(new Error(INVALID_BOOT_MESSAGE));
    }, MANAGED_RUNTIME_WORKER_BOOT_TIMEOUT_MS);
    timeout.unref();
  });
  try {
    return await Promise.race([
      collectManagedRuntimeWorkerBoot(input),
      timedOut,
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

// 【補足】以下の 3 つはオーバーロード宣言（Java のメソッドオーバーロードに似るが、TS では
// 実装は 1 つだけで、宣言は呼び出し側の型推論用）。CSI ファイル boot を渡すと
// ManagedCsiFileWorkerHandle が返る、と型で区別できる。
export function startManagedRuntimeAttestationWorker(
  bootDocument: ManagedCsiFileBoot,
  capturePublisher?: ManagedShellCapturePublisher,
  remotePublishers?: ManagedShellPublisherRegistry,
  containerMode?: boolean,
  sshRuntime?: ManagedSshRuntime,
): Promise<ManagedCsiFileWorkerHandle>;
export function startManagedRuntimeAttestationWorker(
  bootDocument: ManagedRuntimeWorkerBoot | ManagedContextBoot | ManagedCsiBoot,
  capturePublisher?: ManagedShellCapturePublisher,
  remotePublishers?: ManagedShellPublisherRegistry,
  containerMode?: boolean,
  sshRuntime?: ManagedSshRuntime,
): Promise<ManagedRuntimeAttestationWorkerHandle>;
export function startManagedRuntimeAttestationWorker(
  bootDocument:
    | ManagedRuntimeWorkerBoot
    | ManagedContextBoot
    | ManagedCsiBoot
    | ManagedCsiFileBoot,
  capturePublisher?: ManagedShellCapturePublisher,
  remotePublishers?: ManagedShellPublisherRegistry,
  containerMode?: boolean,
  sshRuntime?: ManagedSshRuntime,
): Promise<ManagedRuntimeAttestationWorkerHandle | ManagedCsiFileWorkerHandle>;
export async function startManagedRuntimeAttestationWorker(
  bootDocument:
    | ManagedRuntimeWorkerBoot
    | ManagedContextBoot
    | ManagedCsiBoot
    | ManagedCsiFileBoot,
  capturePublisher?: ManagedShellCapturePublisher,
  remotePublishers?: ManagedShellPublisherRegistry,
  containerMode = false,
  sshRuntime?: ManagedSshRuntime,
): Promise<ManagedRuntimeAttestationWorkerHandle | ManagedCsiFileWorkerHandle> {
  // 【補足】実装本体。引数:
  // - capturePublisher: Shell 出力キャプチャの公開先（任意）
  // - remotePublishers: ワーカー所有のバックグラウンドキャプチャ（任意）
  // - containerMode: コンテナ boot ファイルから起動したか（固定ポート・0.0.0.0 で待ち受け）
  // - sshRuntime: SSH ワーカー経由で起動する場合のランタイム（managed-runtime-ssh-worker.ts）
  // v4〜v6（CSI ファイル）はコンテナモード専用で、他の任意引数があれば拒否して専用ワーカーへ委譲。
  if (
    bootDocument.version === 4 ||
    bootDocument.version === 5 ||
    bootDocument.version === 6
  ) {
    if (!containerMode || capturePublisher || remotePublishers || sshRuntime)
      throw new Error(INVALID_BOOT_MESSAGE);
    return startManagedCsiFileWorker(bootDocument);
  }
  // 【補足】boot の正規化:
  // - v3（CSI）は再検証し、その中の context（v2 boot）を実際の boot とする
  // - v2 で storage を持つものは外部ストレージ boot。storage を除いた部分を v2 として再検証
  const resolved =
    bootDocument.version === 3
      ? parseManagedCsiBoot(bootDocument)
      : bootDocument;
  const csiBoot = resolved.version === 3 ? resolved : undefined;
  const externalBoot =
    resolved.version === 2 && 'storage' in resolved
      ? (resolved as ManagedExternalContextBoot)
      : undefined;
  const boot = externalBoot
    ? parseManagedContextBoot(
        Object.fromEntries(
          Object.entries(externalBoot).filter(([key]) => key !== 'storage'),
        ),
      )
    : resolved.version === 3
      ? resolved.context
      : resolved;
  if (
    externalBoot &&
    (!containerMode || capturePublisher || remotePublishers || sshRuntime)
  )
    throw new Error(INVALID_BOOT_MESSAGE);
  // 【補足】組み合わせの妥当性チェック: CSI ファイル用ケイパビリティは不可、CSI はコンテナモード必須、
  // コンテナモードで CSI 以外なら v1（または外部ストレージ boot）であることと分離単位の制約を満たすこと。
  if (
    isCsiFilesCapability(boot.capabilityDigest) ||
    (csiBoot !== undefined && !containerMode) ||
    (containerMode &&
      csiBoot === undefined &&
      ((boot.version !== 1 && !externalBoot) ||
        // A shared resident external Workspace boots workspace-isolated; admit
        // that on the external boot path only. Plain v1 boots keep the session
        // requirement.
        // 共有の常駐型外部ワークスペースはワークスペース単位の分離で起動する。それを認めるのは
        // 外部 boot の経路だけ。通常の v1 boot はセッション単位の要件を保つ。
        (externalBoot
          ? boot.isolationClass !== 'session' &&
            boot.isolationClass !== 'workspace'
          : boot.isolationClass !== 'session')))
  ) {
    throw new Error(INVALID_BOOT_MESSAGE);
  }
  // 【補足】外部ストレージ boot の場合: ストレージを有効化し、公開用の一時ディレクトリと
  // マウント（検証関数付き）を用意する。マウントのルートが解決できなければ起動失敗。
  const externalStorage = externalBoot
    ? await activateManagedExternalStorage(externalBoot)
    : undefined;
  const publication =
    externalStorage && externalBoot
      ? new ManagedExternalPublication(
          await mkdtemp(path.join(externalStorage.directory, 'publication-')),
          externalBoot,
        )
      : undefined;
  const externalMount = externalStorage
    ? new ManagedContextMount(externalBoot!.mountRoot, externalStorage.verify)
    : undefined;
  if (externalMount && (await externalMount.resolve('')) === undefined)
    throw new Error(INVALID_BOOT_MESSAGE);
  const app = express();
  app.disable('x-powered-by');
  const csiMount = csiBoot
    ? new ManagedCsiMount(csiBoot.context.mountRoot, csiBoot.storage.diskSerial)
    : undefined;
  // 【補足】ツール実行器（ManagedToolExecutor）を作り、boot に応じたルートを登録する。
  // 途中で失敗したら CSI マウントを閉じてから例外を投げ直す（closeCsiMountAfterError）。
  let executor: ManagedToolExecutor;
  try {
    if (csiBoot && csiMount) {
      await csiMount.observe();
      registerManagedCsiAttestationRoute(app, csiBoot, csiMount);
    }
    if (boot.version === 2) {
      // 【補足】v2: 台帳（ledger。ワーカーが起動した子プロセス等の記録）を用意する。
      // 外部公開ありなら公開ディレクトリ内に作成、なければ SSH ランタイムの台帳か環境変数で指定された台帳。
      // その後コンテキストルート群を登録し、SSH ランタイムや外部公開のルートも追加する。
      const ledger = publication
        ? ManagedRuntimeLedger.create({
            workFile: path.join(publication.directory, 'worker-ledger.json'),
            worker: {
              pid: process.pid,
              pgid: process.pid,
              hostPid: process.ppid,
              incarnation: boot.runtimeIncarnation,
              startedAt: Date.now(),
            },
          })
        : (sshRuntime?.ledger ??
          managedRuntimeLedgerFromEnvironment(boot.runtimeIncarnation));
      ledger?.watch();
      executor = registerManagedContextRoutes(
        app,
        boot,
        publication ?? capturePublisher,
        remotePublishers,
        sshRuntime
          ? new ManagedContextMount(boot.mountRoot, () =>
              sshRuntime.verifyStorage(),
            )
          : (externalMount ?? csiMount),
        ledger,
        sshRuntime !== undefined || externalBoot !== undefined,
      );
      sshRuntime?.register(app, boot, executor);
      // The main listener mounts the same publication channels as the
      // dedicated listener; the route plan gates them from the same
      // `publication` flag (#15685's shared-channel contract).
      // メインのリスナーにも専用リスナーと同じ公開チャネルを載せる。ルート計画は両者を同じ
      // `publication` フラグで制御する（#15685 の共有チャネル契約）。
      publication?.register(app, executor);
    } else {
      registerManagedRuntimeAttestationRoute(app, boot);
      // A Managed session's host names one ledger per worker incarnation and
      // sweeps it if the worker dies; a worker that cannot keep it must not
      // answer a Shell, so a failure here fails the boot.
      // Managed セッションのホストはワーカーのインカーネーションごとに 1 つの台帳を指定し、
      // ワーカーが死んだらそれを掃除する。台帳を維持できないワーカーが Shell に応答しては
      // ならないので、ここでの失敗は起動の失敗とする。
      // 【補足】v1: アテステーション、ツール実行、プロバイダールートを登録する。
      const ledger = managedRuntimeLedgerFromEnvironment(
        boot.runtimeIncarnation,
      );
      ledger?.watch();
      executor = ManagedToolExecutor.forWorkspace(
        boot.workspaceCwd,
        boot.runtimeInstanceId,
        { ledger },
      );
      registerManagedRuntimeToolRoutes(app, boot, executor);
      const mount = new ManagedContextMount(boot.workspaceCwd);
      registerManagedRuntimeProviderRoute(app, boot, executor, async () => {
        const directory = await mount.resolve('');
        return directory === undefined
          ? undefined
          : { directory, workspaceRoot: directory, preapproved: false };
      });
    }
    if (csiBoot) {
      registerManagedCsiDrainRoute(app, csiBoot, executor);
      registerManagedCsiAckRoute(app, csiBoot, executor);
    }
  } catch (error) {
    return closeCsiMountAfterError(csiMount, error);
  }
  // 【補足】ルート計画: boot の種類や有効な機能から「このワーカーが公開してよいルート一覧」を決め、
  // ownedManagedRuntimeRouteGate() で HTTP サーバーの最外層に適用する（未宣言ルートは 404）。
  // ヘッダー数・タイムアウトを小さく絞り、遅いクライアントによる資源占有を防ぐ。
  const routePlan = resolveManagedRuntimeWorkerRoutePlan({
    bootVersion: boot.version === 2 ? 2 : 1,
    capabilityDigest: boot.capabilityDigest,
    managedExtensions:
      boot.version === 2 && boot.managedExtensions !== undefined,
    csi: csiBoot !== undefined,
    sshRoute: sshRuntime?.route,
    capturePublisher: capturePublisher !== undefined,
    remotePublishers: remotePublishers !== undefined,
    publication: publication !== undefined,
  });
  const server = createServer(
    ownedManagedRuntimeRouteGate(app, routePlan.routes),
  );
  server.maxHeadersCount = 32;
  server.headersTimeout = 5_000;
  server.requestTimeout = 5_000;
  server.keepAliveTimeout = 1_000;
  // 【補足】端末（ターミナル）ケイパビリティを持つワーカーだけ、端末機能（WebSocket 等のアップグレード
  // を扱うためサーバー自体にも登録）とその HTTP ルートを有効にする。
  const terminals =
    boot.capabilityDigest === MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST
      ? new ManagedRuntimeTerminals(
          boot,
          boot.version === 2 ? boot.mountRoot : boot.workspaceCwd,
          process.env,
        )
      : undefined;
  if (terminals) {
    terminals.register(server);
    registerManagedTerminalRoutes(app, boot, terminals);
  }

  // 【補足】listen() の成功（'listening'）か失敗（'error'）のどちらか一方を待ち、もう一方の
  // リスナーは外す。コンテナでは固定ポート 43190 を全インターフェースで、それ以外はループバックの空きポートで待ち受ける。
  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(
        containerMode ? 43190 : 0,
        containerMode ? '0.0.0.0' : '127.0.0.1',
      );
    });
  } catch (error) {
    if (publication) {
      await executor.close();
      await publication.close();
      throw new Error(INVALID_BOOT_MESSAGE);
    }
    return closeCsiMountAfterError(csiMount, error);
  }

  const address = server.address() as AddressInfo | null;
  if (!address) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return closeCsiMountAfterError(
      csiMount,
      new Error('Managed Runtime worker listener is unavailable.'),
    );
  }
  // 【補足】外部公開ありの場合、公開ルートだけを持つ専用 HTTP サーバーを 43191 番で起動する。
  // 失敗したらメインサーバー・実行器・公開を片付けて起動失敗にする。
  const publicationServer = publication
    ? createServer(
        ownedManagedRuntimeRouteGate(
          (() => {
            const publicationApp = express();
            publicationApp.disable('x-powered-by');
            publication.register(publicationApp, executor);
            return publicationApp;
          })(),
          EXTERNAL_PUBLICATION_ROUTES,
        ),
      )
    : undefined;
  if (publicationServer) {
    publicationServer.maxHeadersCount = 32;
    publicationServer.headersTimeout = 5_000;
    publicationServer.requestTimeout = 5_000;
    publicationServer.keepAliveTimeout = 1_000;
    try {
      await new Promise<void>((resolve, reject) => {
        publicationServer.once('error', reject);
        publicationServer.listen(43191, '0.0.0.0', resolve);
      });
    } catch {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await executor.close();
      await publication?.close();
      throw new Error(INVALID_BOOT_MESSAGE);
    }
  }
  // 【補足】ready メッセージ: v2 は createManagedContextReady()、v1 はここで組み立てる。
  const ready =
    boot.version === 2
      ? createManagedContextReady(boot, address.port)
      : Object.freeze({
          type: 'ready',
          version: 1,
          runtimeInstanceId: boot.runtimeInstanceId,
          runtimeIncarnation: boot.runtimeIncarnation,
          leaseId: boot.leaseId,
          epoch: boot.epoch,
          url: `http://127.0.0.1:${address.port}`,
        } satisfies ManagedRuntimeWorkerReady);
  let closing: Promise<void> | undefined;

  return {
    ready: publicationServer
      ? {
          ...ready,
          publication: {
            url: `http://127.0.0.1:${(publicationServer.address() as AddressInfo).port}`,
            paths: EXTERNAL_PUBLICATION_ROUTES.map((route) => route.path),
          },
        }
      : ready,
    // 【補足】close() は何度呼ばれても同じ Promise を返す（`??=` で初回だけ作成）。
    // 端末破棄 → 実行器クローズ → サーバー/マウント/公開の並行クローズ（allSettled で全部待つ）。
    // 失敗が 1 つならそのまま、複数なら AggregateError にまとめて投げる。
    close: () => {
      closing ??= (async () => {
        const errors: unknown[] = [];
        terminals?.dispose();
        try {
          await executor.close();
        } catch (error) {
          errors.push(error);
        }
        const cleanup = await Promise.allSettled([
          new Promise<void>((resolve, reject) => {
            server.close((error) => (error ? reject(error) : resolve()));
            server.closeAllConnections();
          }),
          csiMount?.close(),
          publication?.close(),
          publicationServer &&
            new Promise<void>((resolve, reject) => {
              publicationServer.close((error) =>
                error ? reject(error) : resolve(),
              );
              publicationServer.closeAllConnections();
            }),
        ]);
        errors.push(
          ...cleanup.flatMap((result) =>
            result.status === 'rejected' ? [result.reason] : [],
          ),
        );
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1)
          throw new AggregateError(
            errors,
            errors[0] instanceof Error
              ? errors[0].message
              : 'Managed Runtime worker shutdown failed.',
            { cause: errors[0] },
          );
      })();
      return closing;
    },
  };
}

// 【補足】起動失敗時の後始末。CSI マウントを閉じてから元のエラーを投げる。閉じるのにも
// 失敗した場合は両方を AggregateError にまとめる。戻り値型 Promise<never> は「必ず例外で終わる」ことを表す。
async function closeCsiMountAfterError(
  mount: ManagedCsiMount | undefined,
  error: unknown,
): Promise<never> {
  try {
    await mount?.close();
  } catch (cleanupError) {
    throw new AggregateError(
      [error, cleanupError],
      error instanceof Error
        ? error.message
        : 'Managed Runtime worker startup failed.',
      { cause: error },
    );
  }
  throw error;
}

// 【補足】コンテナモード用: 絶対パスの boot ファイルを読み、バージョンで振り分けて検証する。
// v4〜v6 → CSI ファイル boot、v3 → CSI boot、v2 → 外部ストレージ boot、それ以外 → v1（セッション分離のみ）。
// どの失敗も同じ INVALID_BOOT_MESSAGE に丸め、finally でストリームを必ず破棄する。
export async function readManagedRuntimeContainerBoot(
  bootPath: string,
): Promise<
  | ManagedRuntimeWorkerBoot
  | ManagedExternalContextBoot
  | ManagedCsiBoot
  | ManagedCsiFileBoot
> {
  if (!path.isAbsolute(bootPath)) throw new Error(INVALID_BOOT_MESSAGE);
  const input = createReadStream(bootPath);
  try {
    const document = await readBootDocument(input);
    const parsed: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(document),
    );
    if (
      parsed &&
      typeof parsed === 'object' &&
      'version' in parsed &&
      (parsed.version === 4 || parsed.version === 5 || parsed.version === 6)
    ) {
      return parseManagedCsiFileBoot(
        parseManagedCsiFileJson(
          document,
          MANAGED_RUNTIME_WORKER_BOOT_LIMIT_BYTES,
        ),
      );
    }
    if (
      parsed &&
      typeof parsed === 'object' &&
      'version' in parsed &&
      parsed.version === 3
    ) {
      const boot = parseManagedCsiBoot(parsed);
      if (isCsiFilesCapability(boot.context.capabilityDigest))
        throw new Error(INVALID_BOOT_MESSAGE);
      return boot;
    }
    if (
      parsed &&
      typeof parsed === 'object' &&
      'version' in parsed &&
      parsed.version === 2
    ) {
      return await readManagedExternalBoot(parsed, bootPath);
    }
    const boot = parseWorkerBoot(document);
    if (boot.version !== 1 || boot.isolationClass !== 'session') {
      throw new Error(INVALID_BOOT_MESSAGE);
    }
    return boot;
  } catch {
    throw new Error(INVALID_BOOT_MESSAGE);
  } finally {
    input.destroy();
  }
}

// 【補足】ワーカープロセスのメイン関数。cli.ts から `--container-boot <path>` 付き（コンテナ）
// または引数なし（stdin から boot）で呼ばれ、終了シグナルを受けるまで Promise を解決しない。
export async function runManagedRuntimeAttestationWorker(
  containerBootPath?: string,
): Promise<void> {
  // A Managed session's host starts its worker over an IPC channel, with the
  // loader vars that only boot this process; the commands it runs must not
  // inherit them. Other launchers choose the worker's environment themselves.
  // Managed セッションのホストは、このプロセスの起動にだけ必要なローダー変数を付けて
  // IPC チャネル経由でワーカーを起動する。ワーカーが実行するコマンドにそれらを継承させてはならない。
  // それ以外の起動元は、ワーカーの環境変数を自分で選ぶ。
  // 【補足】process.send が関数として存在する ＝ IPC チャネル付きで fork された子プロセス。
  if (typeof process.send === 'function') {
    scrubAndReportInheritedLoaderEnv(
      process.env,
      'qwen',
      'Managed Runtime worker',
    );
  }
  let boot:
    | ManagedRuntimeWorkerBoot
    | ManagedContextBoot
    | ManagedCsiBoot
    | ManagedCsiFileBoot;
  try {
    boot =
      containerBootPath !== undefined
        ? await readManagedRuntimeContainerBoot(containerBootPath)
        : await readManagedRuntimeWorkerBoot(process.stdin);
  } catch (error) {
    if (containerBootPath === undefined) throw error;
    process.stderr.write(`${INVALID_BOOT_MESSAGE}\n`);
    process.exitCode = 1;
    return;
  }
  const contextBoot =
    boot.version === 3 ||
    boot.version === 4 ||
    boot.version === 5 ||
    boot.version === 6
      ? boot.context
      : boot;
  const worker = await startManagedRuntimeAttestationWorker(
    boot,
    undefined,
    contextBoot.version === 2 &&
      !('storage' in contextBoot) &&
      (isWorkspaceToolCapability(contextBoot.capabilityDigest) ||
        contextBoot.managedExtensions !== undefined)
      ? new ManagedShellPublisherRegistry({
          // Phase 3b: the worker-owned background capture is gated by the
          // worker capability, off by default until the registration chain
          // and characterization prove resident equivalence.
          // フェーズ 3b: ワーカー所有のバックグラウンドキャプチャはワーカーのケイパビリティで制御する。
          // 登録の連鎖と特性評価で常駐型と同等であることが証明されるまで、既定では無効。
          // 【補足】環境変数 QWEN_MANAGED_RUNTIME_OBSERVATION=1 のときだけ有効になる。
          enabled: process.env['QWEN_MANAGED_RUNTIME_OBSERVATION'] === '1',
          workspaceId: (contextBoot as { workspaceId?: string }).workspaceId,
        })
      : undefined,
    containerBootPath !== undefined,
  ).catch((error: unknown) => {
    if ('storage' in contextBoot) throw new Error(INVALID_BOOT_MESSAGE);
    throw error;
  });

  // 【補足】終了待ち: SIGINT/SIGTERM、IPC 切断、stdout 書き込み失敗のいずれかで close() し、
  // ワーカーの終了処理が完了したら Promise を解決してプロセスを自然終了させる。
  // ready JSON を stdout に 1 行で書くのは、ホストがそれを読んで接続先を知るため。
  await new Promise<void>((resolve, reject) => {
    let closing = false;
    const close = () => {
      if (closing) return;
      closing = true;
      void worker.close().then(() => {
        // The parent's channel would otherwise keep this process alive.
        // こうしないと、親との IPC チャネルがこのプロセスを生かし続けてしまう。
        if (process.connected) process.disconnect();
        resolve();
      }, reject);
    };
    const closeAfterOutputFailure = () => {
      process.exitCode = 1;
      close();
    };
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
    // A parent that starts the worker with an IPC channel, such as a Managed
    // session's host, owns its lifetime: however the parent ends, the channel
    // closes and the worker stops its calls and exits.
    // Managed セッションのホストのように IPC チャネル付きでワーカーを起動した親は、ワーカーの
    // 生存期間を所有する: 親がどのように終わってもチャネルは閉じ、ワーカーは処理を止めて終了する。
    // 【補足】channel.unref() でチャネル自体はイベントループを保持しないようにし、
    // 'disconnect' イベントで終了する。起動時点で既に切断済みなら即座に close()。
    if (typeof process.send === 'function') {
      process.channel?.unref();
      process.once('disconnect', close);
      if (!process.connected) close();
    }
    process.stdout.once('error', closeAfterOutputFailure);
    process.stdout.write(`${JSON.stringify(worker.ready)}\n`, (error) => {
      if (error) closeAfterOutputFailure();
    });
  });
}
