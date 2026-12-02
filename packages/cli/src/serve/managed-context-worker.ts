/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Runtime の「コンテキストワーカー」（boot v2 文書で起動される
// ワーカープロセス）の HTTP ルート一式を Express アプリに登録し、ツール実行器 ManagedToolExecutor を組み立てる。
// 主な内容:
//   - ManagedContextMount: ワークスペースのマウントルートを安全に解決するクラス（CSI 版は
//     managed-csi-mount.ts の ManagedCsiMount がこれを継承）。
//   - registerManagedContextRoutes(): attest（身元証明）/ context（セッションの作業ディレクトリ登録）/
//     ツール実行 / MCP / Hook / Shell / Monitor / Provider / 拡張機能（extension）などのルート登録。
//   - selectShellCapturePublisher(): シェル結果の公開先（publisher）をキャプチャごとに選ぶ合成オブジェクト。
// 呼び出し元: managed-runtime-attestation-worker.ts（boot 解析後に registerManagedContextRoutes を呼ぶ）。
// MANAGED_CONTEXT_WORKER_ROUTES は managed-runtime-worker-routes.ts のルート一覧にも使われる。
// 全体として「セッションごとに検証済みのディレクトリ内でのみツールを動かす」「少しでも不明なら拒否」
// という方針で書かれている。
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { preflightManagedExtensionPackage } from './managed-extension-preflight.js';
import { managedExtensionEnvironment } from './managed-extension-environment.js';
import { isCsiFilesCapability } from './managed-csi-file-profile.js';
import {
  compileManagedExtensionPackage,
  type ManagedPackageContributions,
} from '@qwen-code/qwen-code-core/extension/managed-package.js';
import {
  MANAGED_EXTENSION_RETIRE_ROUTE,
  ManagedExtensionRuntime,
  registerManagedExtensionRuntimeRoutes,
} from './managed-extension-runtime.js';
import { runManagedExtensionShell } from './managed-extension-shell.js';
import {
  ManagedExtensionCommandRuntime,
  registerManagedExtensionCommandRoute,
} from './managed-extension-command-runtime.js';
import { parseManagedExtensionPin } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-package.js';
import {
  type ManagedToolSet,
  type ManagedToolSetResolver,
  createManagedToolSet,
  ManagedToolExecutor,
  realpathDeepestExisting,
  type ManagedShellCapturePublisher,
} from './managed-runtime-tool-executor.js';
import { ManagedExtensionProcessOwners } from './managed-extension-process.js';
import { stageManagedExtensionManifests } from './managed-extension-manifests.js';

import {
  constants,
  promises as fs,
  mkdirSync,
  type BigIntStats,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { sessionIdContext } from '@qwen-code/qwen-code-core/utils/sessionIdContext.js';
import {
  computeManagedContextDigest,
  normalizeWorkspaceRelativePath,
  type ManagedContextBinding,
} from './managed-workspace-binding.js';
import type express from 'express';
import type { Application, Response } from 'express';
import {
  authorizeManagedRuntime,
  handleManagedRuntimeJsonError,
  managedRuntimeJsonBody,
  managedRuntimeNoStore,
  OWNED_MANAGED_RUNTIME_ROUTES,
} from './managed-runtime-attestation-contract.js';
import {
  checkManagedContextAttestation,
  MANAGED_CONTEXT_ROUTES,
  ManagedContextInstallations,
  parseManagedContextBoot,
  type ManagedContextBoot,
  type ManagedContextOutcome,
} from './managed-context-envelope.js';
import { ManagedChildRunSupervisor } from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-supervisor.js';
import { RemoteShellResultPublisher } from './remote-shell-result-publication.js';
import type { ManagedShellPublisherRegistry } from './managed-shell-publisher.js';
import { ManagedRuntimeLedger } from './managed-runtime-ledger.js';
import { registerManagedRuntimeToolRoutes } from './managed-runtime-tool-routes.js';
import { registerManagedRuntimeToolV3Routes } from './managed-runtime-tool-v3-routes.js';
import { registerManagedRuntimeToolV4Routes } from './managed-runtime-tool-v4-routes.js';
import {
  MANAGED_RUNTIME_PROVIDER_ROUTE,
  ManagedRuntimeProviderProtocolError,
} from './managed-runtime-provider-protocol.js';
import { registerManagedRuntimeProviderRoute } from './managed-runtime-provider-worker.js';
import {
  WorkspaceActivations,
  WORKSPACE_ACTIVATION_ROUTE,
  WORKSPACE_CONTEXT_CONFIG_REF,
  resolveManagedShellPublisherMode,
} from './managed-workspace-activation.js';
import {
  ManagedHookRuntime,
  loadManagedHookManifest,
} from './managed-hook-runtime.js';
import {
  MANAGED_HOOK_WORKER_ROUTE,
  registerManagedHookRoutes,
} from './managed-hook-routes.js';
import {
  ManagedMcpRuntime,
  loadManagedMcpManifest,
} from './managed-mcp-runtime.js';
import {
  MANAGED_MCP_WORKER_ROUTE,
  MANAGED_MCP_DEFINITIONS_WORKER_ROUTE,
  MANAGED_MCP_RECLAIM_WORKER_ROUTE,
  registerManagedMcpRoutes,
} from './managed-mcp-routes.js';
import { ManagedBackgroundShellRegistry } from './managed-background-shell-registry.js';
import { ManagedShellRuntime } from './managed-shell-runtime.js';
import {
  MANAGED_SHELL_WORKER_ROUTE,
  registerManagedShellRoutes,
} from './managed-shell-routes.js';
import { ManagedMonitorRegistry } from './managed-monitor-registry.js';
import { ManagedMonitorRuntime } from './managed-monitor-runtime.js';
import {
  MANAGED_MONITOR_WORKER_ROUTE,
  registerManagedMonitorRoutes,
} from './managed-monitor-routes.js';

/**
 * The routes of a worker booted with v2. Attestation v2 is not among them,
 * so it answers 404 and the Runtime never presents two identities.
 *
 * 日本語
 * boot v2 で起動したワーカーが持つルート一覧。attestation v2 はここに含まれないため 404 を返し、
 * Runtime が 2 つの身元（identity）を同時に提示することは決してない。
 * 【補足】OWNED_MANAGED_RUNTIME_ROUTES から key が 'attest' のものを除外しているのがその実装。
 */
export const MANAGED_CONTEXT_WORKER_ROUTES = Object.freeze([
  ...MANAGED_CONTEXT_ROUTES,
  WORKSPACE_ACTIVATION_ROUTE,
  MANAGED_MCP_WORKER_ROUTE,
  MANAGED_MCP_DEFINITIONS_WORKER_ROUTE,
  MANAGED_MCP_RECLAIM_WORKER_ROUTE,
  MANAGED_HOOK_WORKER_ROUTE,
  MANAGED_SHELL_WORKER_ROUTE,
  MANAGED_MONITOR_WORKER_ROUTE,
  MANAGED_RUNTIME_PROVIDER_ROUTE,
  ...OWNED_MANAGED_RUNTIME_ROUTES.filter((route) => route.key !== 'attest'),
]);

// 【補足】拒否コード → エラーメッセージの対応表。末尾の send() が非 200 の応答本文に使う。
const REFUSAL_MESSAGES = Object.freeze({
  managed_runtime_attestation_invalid:
    'Managed Runtime attestation request is invalid.',
  managed_runtime_identity_conflict:
    'Managed Runtime immutable identity conflicts.',
  managed_context_conflict:
    'Managed context conflicts with an earlier installation.',
  managed_context_unavailable: 'Managed context directory is unavailable.',
});

/**
 * The Workspace mount of a boot v2 Runtime. The mount root stays data until
 * a directory below it is verified; the root's device and inode are then
 * pinned for the Runtime's lifetime, so a replaced or remounted root is
 * refused rather than followed.
 *
 * 日本語
 * boot v2 Runtime のワークスペースのマウント。マウントルートは、その配下のディレクトリが検証されるまでは
 * 単なるデータ（文字列）として扱われる。検証後はルートのデバイス番号と inode が Runtime の生存期間中
 * 固定（pin）されるため、ルートが差し替えられたり再マウントされたりした場合は、追従せずに拒否する。
 * 【補足】verifyStorage は任意の追加検証フック（例: SSH ランタイムのストレージ検証。
 * managed-runtime-attestation-worker.ts で渡される）。isAvailable はこの基底クラスでは常に true で、
 * サブクラス（managed-csi-mount.ts の ManagedCsiMount）が get isAvailable をオーバーライドし、
 * マウントが使えなくなったら false を返す。
 */
export class ManagedContextMount {
  readonly #mountRoot: string;
  #root: { readonly dev: bigint; readonly ino: bigint } | undefined;

  constructor(
    mountRoot: string,
    private readonly verifyStorage?: () => Promise<void>,
  ) {
    this.#mountRoot = mountRoot;
  }

  get isAvailable(): boolean {
    return true;
  }

  /**
   * The effective directory of a Workspace-relative directory in W0a's
   * normal form, or undefined when it is not a readable directory at exactly
   * that path below the pinned root, with no symbolic link on the way.
   *
   * 日本語
   * W0a の正規形で表されたワークスペース相対ディレクトリの実効ディレクトリを返す。
   * 固定済みルートの配下のまさにそのパスに読み取り可能なディレクトリが無い場合、または途中に
   * シンボリックリンクがある場合は undefined を返す。
   * 【補足】判定手順: (1) realpath(ディレクトリ) が結合したパスと完全一致（= 途中にリンクなし）、
   * (2) ディレクトリである、(3) 読み取り＋実行（R_OK|X_OK）権限がある。初回成功時にルートの dev/ino を
   * 固定し、以後は一致しなければ undefined。W0a は設計文書上の段階名と思われる【推測】。
   */
  async resolve(cwdRelative: string): Promise<string | undefined> {
    if (!isHostAbsolute(this.#mountRoot)) {
      return undefined;
    }
    let rootStats: BigIntStats;
    let directory: string;
    try {
      await this.verifyStorage?.();
      const root = await fs.realpath(this.#mountRoot);
      rootStats = await fs.stat(root, { bigint: true });
      directory = path.join(root, ...cwdRelative.split('/'));
      if (
        (await fs.realpath(directory)) !== directory ||
        !(await fs.stat(directory)).isDirectory()
      ) {
        return undefined;
      }
      await fs.access(directory, constants.R_OK | constants.X_OK);
    } catch {
      return undefined;
    }
    const pinned = this.#root;
    if (pinned === undefined) {
      this.#root = { dev: rootStats.dev, ino: rootStats.ino };
    } else if (pinned.dev !== rootStats.dev || pinned.ino !== rootStats.ino) {
      return undefined;
    }
    return directory;
  }

  /**
   * The canonical mount root, or undefined when it is unreadable or its
   * device and inode no longer match the pinned ones. A binding whose own
   * directory stopped resolving is still judged against the location it
   * occupied, which needs the same root `resolve` would have joined onto.
   *
   * 日本語
   * 正規化されたマウントルートを返す。読めない場合や、デバイス番号と inode が固定値と一致しなくなった
   * 場合は undefined。自分のディレクトリが解決できなくなったバインディングでも、それが占めていた場所を
   * 基準に判定され続ける。そのためには resolve が結合に使ったのと同じルートが必要になる。
   * 【補足】resolve と違い、こちらはルートを新たに固定しない（固定済みなら照合のみ）。
   */
  async rootDirectory(): Promise<string | undefined> {
    if (!isHostAbsolute(this.#mountRoot)) {
      return undefined;
    }
    try {
      await this.verifyStorage?.();
      const root = await fs.realpath(this.#mountRoot);
      const stats = await fs.stat(root, { bigint: true });
      const pinned = this.#root;
      if (
        pinned !== undefined &&
        (pinned.dev !== stats.dev || pinned.ino !== stats.ino)
      ) {
        return undefined;
      }
      return root;
    } catch {
      return undefined;
    }
  }
}

/**
 * Where an installed sibling Session's directory is now. `mount.resolve`
 * answers only for a canonical, readable directory; a binding that was
 * removed, or replaced by a symlink, still has a knowable location. A
 * resolvable redirect retains ownership of its target; a resolution error
 * retains the occupied path without vetoing unrelated shared reads.
 *
 * 日本語
 * インストール済みの兄弟（sibling）セッションのディレクトリが現在どこにあるかを返す。
 * `mount.resolve` は正規の読み取り可能なディレクトリにしか答えないが、削除されたりシンボリックリンクに
 * 置き換えられたりしたバインディングにも、把握可能な場所は残っている。解決できるリダイレクト（リンク）は
 * その参照先の所有権を保持し、解決エラーの場合は占有していたパスの所有権を保持する
 * （ただし無関係な共有読み取りを拒否（veto）することはない）。
 * 【補足】下の所有権チェック（ManagedToolExecutor に渡すコールバック）から呼ばれる。
 */
async function siblingDirectory(
  mount: ManagedContextMount,
  cwdRelative: string,
): Promise<string | undefined> {
  const resolved = await mount.resolve(cwdRelative);
  if (resolved !== undefined) return resolved;
  const root = await mount.rootDirectory();
  if (root === undefined) return undefined;
  const occupied = path.join(root, ...cwdRelative.split('/'));
  try {
    return await realpathDeepestExisting(occupied);
  } catch {
    return occupied;
  }
}

/**
 * Whether a mount root is absolute on this host. The boot rule also admits
 * the other platform's forms, which would otherwise resolve against the
 * process's working directory or drive.
 *
 * 日本語
 * マウントルートがこのホスト上で絶対パスかどうか。boot の規則は他プラットフォームの形式も
 * 受け付けてしまうが、そのままだとプロセスの作業ディレクトリやドライブを基準に解決されてしまう。
 * 【補足】Windows では "C:\" / "C:/" / UNC（\\server）形式、それ以外では '/' 始まりを絶対とみなす。
 */
function isHostAbsolute(mountRoot: string): boolean {
  return process.platform === 'win32'
    ? /^(?:[A-Za-z]:[\\/]|\\\\)/.test(mountRoot)
    : mountRoot.startsWith('/');
}

/**
 * Picks the capture funnel of one prepare by the capture's own identity. A
 * background Shell or Monitor capture belongs to the record funnel of its
 * Session; a foreground result belongs to its own publication grant, and
 * the same Session owning both at once is a legal, ordinary topology — a
 * Session-level mixed-mode check can never tell the two apart.
 *
 * 日本語
 * prepare 1 回ごとに、キャプチャ自身の識別情報からキャプチャの経路（funnel）を選ぶ。
 * バックグラウンドの Shell / Monitor キャプチャはそのセッションのレコード経路に属し、フォアグラウンドの
 * 結果はそれ自身の公開許可（publication grant）に属する。同じセッションが両方を同時に持つのは
 * 正当でありふれた構成であり、セッション単位の混在モード判定では両者を区別できない。
 * 【補足】選択の優先順位:
 *   1. background === true → セッション単位のレジストリ（remotePublishers）。未登録なら拒否。
 *   2. 実行呼び出し ID が remotePublisher に登録済み → フォアグラウンド結果用の remotePublisher。
 *   3. それ以外 → セッションが登録済みなら remotePublishers、未登録なら remotePublisher。
 * 戻り値の publisher フィールドで、実際に使った側を呼び出し元（ManagedToolExecutor）に伝える。
 */
export function selectShellCapturePublisher(
  remotePublishers: ManagedShellPublisherRegistry,
  remotePublisher: RemoteShellResultPublisher,
): ManagedShellCapturePublisher {
  return {
    // The retirement gate reads this flag — the selector owns both funnels'
    // installed state, exactly like the inline composite it replaced.
    // 退役ゲート（retirement gate）がこのフラグを読む。セレクターは、置き換え前のインライン合成と
    // まったく同じように、両経路のインストール状態を持つ（どちらかがインストール済みなら true）。
    get hasInstalledPublication() {
      return (
        remotePublishers.hasInstalledPublication ||
        remotePublisher.hasInstalledPublication
      );
    },
    async prepare(request) {
      if (request.capture.background === true) {
        // The detached handle carries no result manifest, so an
        // unregistered Session funnel is the one place the record could
        // never settle — admission refuses it instead of silently parking
        // the capture on the publication.
        // 切り離された（detached）ハンドルは結果マニフェストを持たないため、未登録のセッション経路では
        // レコードが決して確定しない。そこで、キャプチャを黙って公開側に置いておくのではなく、
        // 受け付け段階で拒否する。
        if (!remotePublishers.hasSession(request.reference.sessionId))
          throw new Error(
            'Background captures require their Session publisher.',
          );
        return {
          ...(await remotePublishers.prepare(request)),
          publisher: remotePublishers,
        };
      }
      if (remotePublisher.hasExecution(request.capture.executionCallId)) {
        // The foreground result's own funnel; the Session's background
        // lane registered beside it is not a conflict.
        // フォアグラウンド結果自身の経路。同じセッションのバックグラウンド用レーンが並んで登録されていても
        // 競合ではない。
        return {
          ...(await remotePublisher.prepare(request)),
          publisher: remotePublisher,
        };
      }
      const selected = remotePublishers.hasSession(request.reference.sessionId)
        ? remotePublishers
        : remotePublisher;
      return {
        ...(await selected.prepare(request)),
        publisher: selected,
      };
    },
  };
}

/**
 * Mounts attestation v3, context installation and the Tool v2 routes for a
 * boot v2 document. A tool call runs only for a Session with an installed
 * context, in its effective directory, verified again for every call.
 *
 * 日本語
 * boot v2 文書に対して、attestation v3・コンテキストのインストール・Tool v2 のルートを登録する。
 * ツール呼び出しは、コンテキストがインストール済みのセッションに対してのみ、その実効ディレクトリ内で
 * 実行され、そのディレクトリは呼び出しのたびに再検証される。
 * 【補足】引数:
 *   capturePublisher / remotePublishers: シェル結果の公開先（どちらも未指定なら公開機能なし）
 *   mount: ワークスペースのマウント（CSI 版や SSH 版を外から差し込める。既定は ManagedContextMount）
 *   ledger: ワーカーが起動した子プロセスの台帳（未指定かつ拡張機能ありなら内部で作成）
 *   sshForegroundOnly: SSH/外部 boot 時に true。MCP・Hook・Shell・Monitor ルートを 501 にする
 * 戻り値の executor は呼び出し元（managed-runtime-attestation-worker.ts）が SSH ルート登録などに使う。
 * 処理の流れ: boot 検証 → 拡張機能用の台帳/プロセス管理 → publisher 選択 → attest/context ルート →
 * MCP/Hook ランタイム → ManagedToolExecutor 生成 → Shell/Monitor/Provider ルート →
 * 拡張機能ランタイム（構成時のみ）→ アクティベーション・ツールルート登録。
 */
export function registerManagedContextRoutes(
  app: Application,
  bootDocument: ManagedContextBoot,
  capturePublisher?: ManagedShellCapturePublisher,
  remotePublishers?: ManagedShellPublisherRegistry,
  mount = new ManagedContextMount(bootDocument.mountRoot),
  ledger?: ManagedRuntimeLedger,
  sshForegroundOnly = false,
): ManagedToolExecutor {
  const boot = parseManagedContextBoot(bootDocument);
  // 【補足】CSI ファイル専用プロファイルは専用ワーカー（managed-csi-file-worker.ts）でしか扱わない。
  if (isCsiFilesCapability(boot.capabilityDigest))
    throw new Error('Private CSI file profile requires its dedicated worker.');
  const installations = new ManagedContextInstallations(boot);
  let extensionRuntime: ManagedExtensionRuntime | undefined;
  let extensionToolSet:
    | ((
        reference: Parameters<ManagedToolSetResolver>[0],
        invocation: NonNullable<Parameters<ManagedToolSetResolver>[1]>,
        tools: ManagedToolSet,
      ) => Promise<ManagedToolSet>)
    | undefined;
  // 【補足】拡張機能（managed extensions）が構成されている場合、プロセス所有者情報を置くディレクトリを
  // テナント・ワークスペース・Runtime インスタンス・エポックの組から SHA-256 で一意に決める。
  // 台帳（ledger）が渡されていなければ、自プロセスのプロセスグループ ID（pgid）を ps で取得して作成する
  // （【推測】子プロセスをグループ単位で後片付けするため）。
  const extensionConfiguration = boot.managedExtensions;
  const processDirectory = extensionConfiguration
    ? path.join(
        extensionConfiguration.cacheDirectory,
        'owners',
        createHash('sha256')
          .update(
            `${boot.tenantId}\0${boot.workspaceId}\0${boot.runtimeInstanceId}\0${boot.epoch}`,
          )
          .digest('hex'),
      )
    : undefined;
  if (extensionConfiguration && !ledger && processDirectory) {
    mkdirSync(processDirectory, { recursive: true, mode: 0o700 });
    const pgid = Number(
      execFileSync('/bin/ps', ['-o', 'pgid=', '-p', String(process.pid)], {
        encoding: 'utf8',
      }).trim(),
    );
    if (!Number.isSafeInteger(pgid) || pgid < 2)
      throw new Error('Worker process group is unavailable.');
    ledger = ManagedRuntimeLedger.create({
      workFile: path.join(processDirectory, 'ledger.json'),
      worker: {
        pid: process.pid,
        pgid,
        groupOwned: false,
        incarnation: boot.runtimeIncarnation,
        startedAt: Date.now(),
      },
    });
  }

  const extensionProcesses = extensionConfiguration
    ? new ManagedExtensionProcessOwners(extensionConfiguration.mode, {
        ledger,
        cgroupRoot: extensionConfiguration.cgroupRoot,
        directory: processDirectory,
      })
    : undefined;
  // 【補足】publisherMode は managed-workspace-activation.ts の resolveManagedShellPublisherMode が
  // ケイパビリティや構成から決める動作モード:
  //   resident: 常駐ワークスペース（ファイル系ツールのみ許可、Workspace 分離が必須）
  //   requiresActivation: セッションごとのアクティベーションが必要か
  //   remotePublisher: フォアグラウンド結果用の RemoteShellResultPublisher を作るか
  // admissionOpen は executor の受付状態を参照する関数（executor は後で生成されるが、関数内で
  // 遅延参照するので問題ない）。
  const foregroundOnly = sshForegroundOnly && !extensionConfiguration;
  const activations = new WorkspaceActivations();
  const publisherMode = resolveManagedShellPublisherMode({
    capabilityDigest: boot.capabilityDigest,
    managedExtensions: extensionConfiguration !== undefined,
    capturePublisher: capturePublisher !== undefined,
    remotePublishers: remotePublishers !== undefined,
  });
  const resident = publisherMode.resident;
  if (resident && boot.isolationClass !== 'workspace')
    throw new Error('Resident Workspace requires Workspace isolation.');
  const requiresActivation = publisherMode.requiresActivation;
  const admissionOpen = (): boolean => executor.isAdmissionOpen;
  const remotePublisher = publisherMode.remotePublisher
    ? new RemoteShellResultPublisher()
    : undefined;
  const publisher: ManagedShellCapturePublisher | undefined =
    capturePublisher ??
    (remotePublishers && remotePublisher
      ? selectShellCapturePublisher(remotePublishers, remotePublisher)
      : (remotePublishers ?? remotePublisher));
  remotePublisher?.registerInstallRoute(app, boot, admissionOpen);
  // 【補足】attest ルート: 受信した証明リクエストを boot と照合して応答。
  // context ルート: セッションのバインディング（作業ディレクトリ等）をインストールする。
  // マウント配下で解決できるディレクトリでなければインストールを拒否する。
  const [attestRoute, contextRoute] = MANAGED_CONTEXT_ROUTES;

  app.post(
    attestRoute.path,
    managedRuntimeNoStore,
    authorizeManagedRuntime(boot),
    managedRuntimeJsonBody(attestRoute.requestBodyLimitBytes),
    (req: express.Request, res: express.Response) => {
      send(res, checkManagedContextAttestation(req.body, boot));
    },
    handleManagedRuntimeJsonError,
  );
  app.post(
    contextRoute.path,
    managedRuntimeNoStore,
    authorizeManagedRuntime(boot),
    managedRuntimeJsonBody(contextRoute.requestBodyLimitBytes),
    async (req: express.Request, res: express.Response) => {
      send(
        res,
        await installations.install(
          req.body,
          async (binding) =>
            (await mount.resolve(binding.cwdRelative)) !== undefined,
          admissionOpen,
        ),
      );
    },
    handleManagedRuntimeJsonError,
  );

  // 【補足】MCP / Hook ランタイムには「セッション ID → 実行してよい作業ディレクトリ」を返す関数を渡す。
  // 受付終了・マウント喪失・常駐モード・アクティベーション不要の構成（requiresActivation が false）・
  // 未アクティベーション・拡張機能の構成変更中のいずれかなら undefined
  // （＝実行不可）。ディレクトリ解決（await）の後にもう一度状態を確認しているのは、待機中に状態が
  // 変わる競合（TOCTOU）を防ぐため。設定ファイルのパスは環境変数 QWEN_MANAGED_MCP_CONFIG /
  // QWEN_MANAGED_HOOK_CONFIG から読む。
  const mcp = foregroundOnly
    ? undefined
    : new ManagedMcpRuntime(
        boot,
        async (runtimeSessionId) => {
          if (
            !admissionOpen() ||
            !mount.isAvailable ||
            resident ||
            !requiresActivation ||
            !activations.isActive(runtimeSessionId) ||
            extensionRuntime?.isChanging(runtimeSessionId) === true
          )
            return undefined;
          const binding = installations.installed(runtimeSessionId);
          const directory =
            binding && (await mount.resolve(binding.cwdRelative));
          return admissionOpen() &&
            mount.isAvailable &&
            activations.isActive(runtimeSessionId)
            ? directory
            : undefined;
        },
        loadManagedMcpManifest(
          resident ? undefined : process.env['QWEN_MANAGED_MCP_CONFIG'],
        ),
        extensionProcesses,
      );
  if (mcp) registerManagedMcpRoutes(app, boot, mcp);
  const hooks = foregroundOnly
    ? undefined
    : new ManagedHookRuntime(
        boot,
        async (runtimeSessionId) => {
          if (
            !admissionOpen() ||
            !mount.isAvailable ||
            resident ||
            !requiresActivation ||
            !activations.isActive(runtimeSessionId) ||
            extensionRuntime?.isChanging(runtimeSessionId) === true
          )
            return undefined;
          const binding = installations.installed(runtimeSessionId);
          const directory =
            binding && (await mount.resolve(binding.cwdRelative));
          return admissionOpen() &&
            mount.isAvailable &&
            activations.isActive(runtimeSessionId)
            ? directory
            : undefined;
        },
        loadManagedHookManifest(
          resident ? undefined : process.env['QWEN_MANAGED_HOOK_CONFIG'],
        ),
        extensionProcesses,
      );
  if (hooks) registerManagedHookRoutes(app, boot, hooks);
  // H3 background Shells share the delegation the Hook commands already use;
  // unset or empty both mean no delegation, and the executor keeps its
  // committed refusal then.
  // H3 のバックグラウンド Shell は、Hook コマンドが既に使っている委譲（cgroup の委譲）を共有する。
  // 未設定でも空文字でも「委譲なし」を意味し、その場合 executor は確定済みの拒否動作を維持する
  // （バックグラウンド Shell を実行しない）。
  const cgroupRoot = resident
    ? undefined
    : process.env['QWEN_MANAGED_HOOK_CGROUP_ROOT'];
  const backgroundSupervisor =
    !foregroundOnly && cgroupRoot
      ? ManagedChildRunSupervisor.create({ cgroupRoot })
      : undefined;
  const backgroundRegistry = new ManagedBackgroundShellRegistry();
  // One monitor registry shared by executor and maintenance routes: a
  // private second instance could only ever answer unknown.
  // executor と保守用ルートで 1 つの Monitor レジストリを共有する。別々の 2 つ目のインスタンスでは
  // 常に「不明（unknown）」としか答えられないため。
  const monitorRegistry = new ManagedMonitorRegistry();
  // 【補足】ManagedToolExecutor の第 1 引数は「呼び出しごとにツールセットを返すリゾルバー」。
  // 実行可否（isActive）を確認し、セッションのバインディングからディレクトリを再解決して、
  // その場でツールセットを組み立てる。invocation（拡張機能のツール文脈）があれば extensionToolSet で
  // 拡張機能用に差し替え、常駐モードなら read_file / write_file / edit だけに絞る。
  const executor: ManagedToolExecutor = new ManagedToolExecutor(
    async (reference, invocation) => {
      const isActive = () =>
        extensionRuntime?.isChanging(reference.sessionId) !== true &&
        admissionOpen() &&
        mount.isAvailable &&
        (!requiresActivation || activations.isActive(reference.sessionId));
      if (!isActive()) {
        return undefined;
      }
      const binding = installations.installed(reference.sessionId);
      const directory = binding && (await mount.resolve(binding.cwdRelative));
      if (directory === undefined) {
        return undefined;
      }
      // Built for each call, so the tools see the directory just verified. Built
      // in the Session's context, so core does not hold the configuration as
      // the process's debug log session.
      // 呼び出しごとに組み立てるので、ツールは直前に検証したディレクトリを参照する。また、セッションの
      // コンテキスト内で組み立てるので、core がその設定をプロセス全体のデバッグログ用セッションとして
      // 保持することはない。
      // 【補足】sessionIdContext は Node.js の AsyncLocalStorage で、run() のコールバック内で始まった処理に
      // セッション ID を暗黙に伝える仕組み（Java の ThreadLocal に近いが、非同期の継続にも引き継がれる）。
      const sessionId = runtimeSessionKey(
        boot.runtimeInstanceId,
        reference.sessionId,
      );
      let toolSet = sessionIdContext.run(sessionId, () =>
        createManagedToolSet(
          directory,
          sessionId,
          requiresActivation ? boot.mountRoot : directory,
        ),
      );
      if (invocation) {
        if (!extensionToolSet)
          throw new Error('Extension tool context is unavailable.');
        toolSet = await extensionToolSet(reference, invocation, {
          ...toolSet,
          isActive,
        });
      }
      return {
        ...toolSet,
        tools: resident
          ? new Map(
              [...toolSet.tools].filter(([name]) =>
                ['read_file', 'write_file', 'edit'].includes(name),
              ),
            )
          : toolSet.tools,
        isActive: toolSet.isActive ?? isActive,
      };
    },
    publisher,
    mcp,
    hooks,
    // 【補足】第 5 引数: 所有権チェック。realPath（ツールが触ろうとする実パス）が「他のセッション」の
    // ディレクトリ内にあれば true（＝拒否）を返す。兄弟セッションのファイルを読み書きさせないための境界。
    async (sessionId, realPath, ownDirectory) => {
      // A stale binding still owns its missing or symlinked location, but
      // must not veto targets in unrelated shared directories.
      // 古くなったバインディングも、消えた場所やシンボリックリンク化された場所の所有権は保持し続けるが、
      // 無関係な共有ディレクトリ内の対象を拒否してはならない。
      // 【補足】contains(dir, target): target が dir 自身またはその配下にあるか（path.relative で判定）。
      const contains = (directory: string, target: string): boolean => {
        const relative = path.relative(directory, target);
        return (
          relative !== '..' &&
          !relative.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(relative)
        );
      };
      const root = await mount.rootDirectory();
      // A target inside the caller's own directory is the caller's business
      // only when that directory is private: a Session bound at the mount
      // root (`'.'`, a Workspace selection without `cwd_relative`) delimits
      // no private area, so its targets stay subject to sibling ownership.
      // 呼び出し元自身のディレクトリ内の対象が呼び出し元だけの問題になるのは、そのディレクトリが
      // 私有領域である場合に限る。マウントルートにバインドされたセッション（`'.'`、つまり `cwd_relative`
      // なしのワークスペース選択）は私有領域を区切らないため、その対象は兄弟セッションの所有権判定の対象のまま。
      const ownEstate =
        contains(ownDirectory, realPath) &&
        root !== undefined &&
        ownDirectory !== root;
      for (const [otherId, binding] of installations.bindings()) {
        if (otherId === sessionId) continue;
        if (resident && !activations.isActive(otherId)) continue;
        const directory = await siblingDirectory(mount, binding.cwdRelative);
        // A binding that cannot be located at all cannot prove the outside
        // target is shared — and it cannot veto the caller's own estate
        // either, which is the caller's business by the test above. The
        // exemption holds only while the root that granted it is still the
        // live one: a mount that fenced between the read above and this
        // sibling's resolution made the sibling unlocatable, and excusing it
        // then would flip the veto from deny to allow.
        // まったく場所を特定できないバインディングは、外側の対象が共有であることを証明できない
        // （＝拒否する）。一方で、上の判定により呼び出し元の私有領域は呼び出し元の問題なので、それを
        // 拒否することもできない。ただしこの免除は、免除を与えたルートが今もまだ有効なルートである間だけ
        // 成り立つ。上のルート読み取りとこの兄弟の解決の間にマウントが遮断（fence）されると兄弟が特定不能に
        // なるが、そこで免除してしまうと判定が「拒否」から「許可」に反転してしまうため。
        if (directory === undefined) {
          if (ownEstate && (await mount.rootDirectory()) === root) continue;
          return true;
        }
        // Only a binding AT the mount root exempts: the shared Workspace
        // itself owns nothing. One bound at a non-root ancestor of the
        // caller still owns its whole subtree, including what spills past
        // the caller's directory.
        // 免除されるのはマウントルート「そのもの」にあるバインディングだけ。共有ワークスペース自体は
        // 何も所有しない。呼び出し元のルート以外の祖先にバインドされたセッションは、呼び出し元の
        // ディレクトリからはみ出す部分も含め、その部分木全体を所有し続ける。
        if (root !== undefined && directory === root) continue;
        if (!contains(directory, realPath)) continue;
        // Ownership runs in both directions. Inside the caller's own estate
        // only a Session installed strictly below it owns the target: one at
        // the same directory shares it, and one above it leaves it intact, or
        // the caller could not read its own files.
        // 所有権は双方向に働く。呼び出し元の私有領域内では、その「厳密に下」にインストールされた
        // セッションだけが対象を所有する。同じディレクトリのセッションは共有し、上位のセッションは
        // 手を出さない。そうしないと呼び出し元が自分のファイルを読めなくなってしまう。
        if (
          !ownEstate ||
          (directory !== ownDirectory && contains(ownDirectory, directory))
        ) {
          return true;
        }
      }
      return false;
    },
    backgroundSupervisor,
    backgroundRegistry,
    monitorRegistry,
    { ledger, sshForegroundOnly },
  );
  // 【補足】SSH フォアグラウンド専用モードでは、MCP / Hook / Shell / Monitor の保守ルートを
  // 「未対応（501）」として登録する（【推測】ルート自体が無い 404 と区別するため）。
  if (!sshForegroundOnly) {
    registerManagedShellRoutes(
      app,
      boot,
      new ManagedShellRuntime(backgroundRegistry),
    );
    registerManagedMonitorRoutes(
      app,
      boot,
      new ManagedMonitorRuntime(monitorRegistry),
    );
  } else {
    for (const route of [
      MANAGED_MCP_WORKER_ROUTE,
      MANAGED_MCP_DEFINITIONS_WORKER_ROUTE,
      MANAGED_MCP_RECLAIM_WORKER_ROUTE,
      MANAGED_HOOK_WORKER_ROUTE,
      MANAGED_SHELL_WORKER_ROUTE,
      MANAGED_MONITOR_WORKER_ROUTE,
    ]) {
      app.post(
        route.path,
        managedRuntimeNoStore,
        authorizeManagedRuntime(boot),
        (_req, res) => {
          res.status(501).json({ code: 'managed_runtime_profile_unsupported' });
        },
      );
    }
  }
  // 【補足】Provider ルート: ワーカー内で LLM プロバイダー経由のエージェント実行を行うためのルート
  // （managed-runtime-provider-worker.ts）。アクティベーション必須かつワークスペース既定のコンテキスト設定の
  // ときだけ対応し、それ以外は 501。実行可能ならディレクトリと実行条件（preapproved = 事前承認済み、
  // filesOnly = 常駐モードではファイル操作のみ）を返す。
  registerManagedRuntimeProviderRoute(
    app,
    boot,
    executor,
    async (sessionId) => {
      const binding = installations.installed(sessionId);
      if (
        !requiresActivation ||
        (binding !== undefined &&
          binding.contextConfigRef !== WORKSPACE_CONTEXT_CONFIG_REF)
      ) {
        throw new ManagedRuntimeProviderProtocolError(
          'Managed Runtime provider configuration is unsupported.',
          501,
          'managed_runtime_provider_unsupported',
        );
      }
      const isActive = () =>
        extensionRuntime?.isChanging(sessionId) !== true &&
        !executor.isAdmissionSealed &&
        mount.isAvailable &&
        activations.isActive(sessionId);
      if (!isActive()) return undefined;
      const directory = binding && (await mount.resolve(binding.cwdRelative));
      return directory === undefined
        ? undefined
        : {
            directory,
            workspaceRoot: boot.mountRoot,
            preapproved: true,
            filesOnly: resident,
            isActive,
          };
    },
    sshForegroundOnly,
  );

  // 【補足】拡張機能ランタイムの構成（拡張機能が有効で MCP・Hook・プロセス管理がそろっている場合のみ）。
  // 構成キャッシュはワークスペース外に置く必要がある（【推測】ワークスペース内だとツールから改ざんできるため）。
  // ManagedExtensionRuntime に渡すコールバックの役割:
  //   bindContext: 拡張機能用にセッションのコンテキストを記録（スコープ一致・変更なしを検証）
  //   admitted / idle: 受付可否と、MCP・Hook・ツール実行が落ち着いているか
  //   skillSource: プロジェクトのスキル読み込み元ディレクトリと、その読み取り許可判定
  //   compile: 拡張パッケージを 2 回コンパイル（レシピ未解決版で公開マニフェストと照合し、解決版で事前検査）
  //   stage / drain / reconcile / install: 構成変更の段階適用（準備 → 旧構成の停止 → 新構成の導入）
  if (extensionConfiguration && mcp && hooks && extensionProcesses) {
    const configurationDirectory = path.join(
      extensionConfiguration.cacheDirectory,
      createHash('sha256')
        .update(
          `${boot.tenantId}\0${boot.workspaceId}\0${boot.workspaceGeneration}`,
        )
        .digest('hex'),
    );
    const relativeCache = path.relative(
      path.resolve(boot.mountRoot),
      configurationDirectory,
    );
    if (!relativeCache.startsWith('..') && !path.isAbsolute(relativeCache))
      throw new Error('Extension cache must stay outside the Workspace.');
    const contexts = new Map<string, ManagedContextBinding>();
    const hydrated = new Map<
      string,
      {
        contributions: ManagedPackageContributions;
        environment: Readonly<Record<string, string>>;
      }
    >();
    const staged = new Map<
      string,
      ReturnType<typeof stageManagedExtensionManifests>
    >();
    extensionRuntime = new ManagedExtensionRuntime({
      directory: configurationDirectory,
      executionMode: extensionConfiguration.mode,
      ownerJournalId: extensionProcesses.journalId,
      bindContext: async (sessionId, value) => {
        const binding = value as ManagedContextBinding;
        computeManagedContextDigest(binding);
        if (
          binding.tenantId !== boot.tenantId ||
          binding.workspaceId !== boot.workspaceId ||
          binding.workspaceGeneration !== boot.workspaceGeneration ||
          binding.storageId !== boot.storageId ||
          !(await mount.resolve(binding.cwdRelative))
        )
          throw new Error('Extension context scope conflicts.');
        const existing = contexts.get(sessionId);
        if (
          existing &&
          computeManagedContextDigest(existing) !==
            computeManagedContextDigest(binding)
        )
          throw new Error('Extension context changed.');
        contexts.set(sessionId, { ...binding });
      },
      admitted: async (sessionId) => {
        const binding = contexts.get(sessionId);
        return (
          admissionOpen() &&
          binding !== undefined &&
          (await mount.resolve(binding.cwdRelative)) !== undefined
        );
      },
      idle: (sessionId) =>
        !mcp.hasExtensionPendingOperations(sessionId) &&
        !hooks.hasExtensionHolds(sessionId) &&
        executor.isSessionConfigurationIdle(
          extensionRuntime?.runtimeSessionId(sessionId) ?? sessionId,
        ),
      skillSource: async (sessionId) => {
        const binding = contexts.get(sessionId);
        const directory = binding && (await mount.resolve(binding.cwdRelative));
        if (!binding || !directory || !admissionOpen())
          throw new Error('skill_source_unavailable');
        const real = await fs.realpath(directory);
        return {
          directory: real,
          origin: {
            workspaceId: boot.workspaceId,
            workspaceGeneration: boot.workspaceGeneration,
            cwdRelative: binding.cwdRelative,
          },
          admits: async (file) =>
            admissionOpen() &&
            (await mount.resolve(binding.cwdRelative)) === directory &&
            executor.admitsProjectSkillPath(
              extensionRuntime?.runtimeSessionId(sessionId) ?? sessionId,
              file,
              real,
            ),
        };
      },
      compile: async (
        directory,
        _pin,
        environment,
        sessionId,
        publishedManifest,
      ) => {
        const binding = contexts.get(sessionId);
        const workspaceDirectory =
          binding && (await mount.resolve(binding.cwdRelative));
        if (
          !workspaceDirectory ||
          !['linux', 'darwin'].includes(process.platform) ||
          !['x64', 'arm64'].includes(process.arch)
        )
          throw new Error('Extension target is unavailable.');
        const target = {
          platform: process.platform as 'linux' | 'darwin',
          arch: process.arch as 'x64' | 'arm64',
        };
        const raw = await compileManagedExtensionPackage(directory, {
          target,
          workspaceDirectory,
          resolveRecipes: false,
        });
        if (
          Buffer.byteLength(JSON.stringify(raw.contributions)) >
          2 * 1024 * 1024
        )
          throw new Error('Extension contributions exceed their size limit.');
        if (
          publishedManifest === undefined ||
          !isDeepStrictEqual(raw.manifest, publishedManifest)
        )
          throw new Error('Extension published manifest conflicts.');
        const resolved = await compileManagedExtensionPackage(directory, {
          target,
          workspaceDirectory,
          environment,
        });
        await preflightManagedExtensionPackage(
          resolved.contributions,
          directory,
          workspaceDirectory,
          managedExtensionEnvironment(
            process.env,
            workspaceDirectory,
            environment,
          ),
        );
        hydrated.set(directory, {
          contributions: resolved.contributions,
          environment,
        });
        return raw.contributions;
      },
      stage: async (sessionId, command, packages, base) => {
        await extensionProcesses.coverSession(
          sessionId,
          command.expectedRevision + 1,
        );
        const manifests = stageManagedExtensionManifests({
          tenantId: boot.tenantId,
          workspaceId: boot.workspaceId,
          runtimeSessionId: sessionId,
          command,
          packages,
          ...base,
          mcp,
          hooks,
          hydrated: (directory) => {
            const value = hydrated.get(directory);
            if (!value) throw new Error('Extension recipes are unavailable.');
            return value;
          },
        });
        staged.set(`${sessionId}\0${command.operationId}`, manifests);
        return manifests;
      },
      drain: async (sessionId, command) => {
        const next = staged.get(`${sessionId}\0${command.operationId}`);
        if (!next) throw new Error('Extension configuration is not staged.');
        const retained = mcp.retainedExtensionOwnerIds(
          sessionId,
          next.mcpManifest,
        );
        await mcp.drainExtensionSession(sessionId, next.mcpManifest);
        if (hooks.hasExtensionHolds(sessionId))
          throw new Error('Original extension Hook outcome is unknown.');
        const receipts = await extensionProcesses.stopSession(
          sessionId,
          retained,
        );
        if (receipts.some((receipt) => receipt.state !== 'stopped'))
          throw new Error('Original extension process stop is unknown.');
      },
      reconcile: async (sessionId) => {
        await mcp.drainExtensionSession(sessionId);
        if (hooks.hasExtensionHolds(sessionId))
          throw new Error('Original Hook execution outcome is unknown.');
        return extensionProcesses.stopSession(sessionId);
      },
      install: async (sessionId, _packages, command) => {
        const manifests = staged.get(`${sessionId}\0${command.operationId}`);
        if (!manifests)
          throw new Error('Extension configuration is not prepared.');
        const retained = mcp.retainedExtensionOwnerIds(
          sessionId,
          manifests.mcpManifest,
        );
        if (await extensionProcesses.hasLiveSessionOwners(sessionId, retained))
          throw new Error('Original extension owners require reconciliation.');
        mcp.installSessionDefinitions(sessionId, manifests.mcpManifest);
        hooks.installSessionManifest(sessionId, manifests.hookManifest);
      },
    });
    executor.attachExtensionLifecycle({
      mode: extensionConfiguration.mode,
      drain: async () => {
        if (
          mcp.hasUnsettledExtensionOperations() ||
          hooks.hasUnsettledExtensionOperations()
        )
          throw new Error('Original extension operations are unsettled.');
        const receipts = await extensionProcesses.stopAll();
        if (receipts.some((entry) => entry.state !== 'stopped'))
          throw new Error('Original extension owners are not stopped.');
        await extensionRuntime?.closeSkillSnapshots();
      },
    });
    // 【補足】拡張機能の退役ルート。本文は { protocolVersion: 1, retirementId } のみ許可し、
    // executor.retireSsh() で拡張機能プロセスを停止したことを確認できたら停止済みの証明を返す。
    // 確認できなければ 409（managed_extension_stop_unverified）。
    app.post(
      MANAGED_EXTENSION_RETIRE_ROUTE.path,
      managedRuntimeNoStore,
      authorizeManagedRuntime(boot),
      managedRuntimeJsonBody(4096),
      async (req, res) => {
        try {
          const body = req.body as Record<string, unknown>;
          if (
            !body ||
            Object.keys(body).sort().join(',') !==
              'protocolVersion,retirementId' ||
            body['protocolVersion'] !== 1 ||
            typeof body['retirementId'] !== 'string'
          )
            throw new Error('Invalid extension retirement.');
          await executor.retireSsh(body['retirementId']);
          res.json({
            protocolVersion: 1,
            retirementId: body['retirementId'],
            executionMode: extensionConfiguration.mode,
            scope:
              extensionConfiguration.mode === 'linux-cgroup'
                ? 'process_tree'
                : 'process_group',
            state: 'stopped',
            runtimeInstanceId: boot.runtimeInstanceId,
            runtimeIncarnation: boot.runtimeIncarnation,
            leaseId: boot.leaseId,
            epoch: boot.epoch,
          });
        } catch {
          res.status(409).json({ code: 'managed_extension_stop_unverified' });
        }
      },
    );
    // 【補足】拡張機能のツール文脈（invocation.input.managedExtension）に応じてツールセットを差し替える。
    //   - read_file / glob: 拡張機能のアセットディレクトリ（読み取り専用）に対するツールだけを返す。
    //   - run_shell_command: 拡張機能の環境変数・プロセス管理下でシェルを実行する runShell を差し込む。
    //   - それ以外: 拒否（アセットは読み取り専用）。
    // 実行セッションのバインディングと拡張機能側に記録したコンテキストのダイジェストが一致することも確認する。
    extensionToolSet = async (reference, invocation, original) => {
      const value = invocation.input['managedExtension'];
      if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error('Invalid extension tool context.');
      const context = value as Record<string, unknown>;
      if (
        Object.keys(context).sort().join(',') !==
          'configRevision,harnessSessionId,pin' ||
        typeof context['harnessSessionId'] !== 'string' ||
        !Number.isSafeInteger(context['configRevision']) ||
        Number(context['configRevision']) < 1
      )
        throw new Error('Invalid extension tool context.');
      const logicalId = context['harnessSessionId'];
      const installed = installations.installed(reference.sessionId);
      const logical = contexts.get(logicalId);
      if (
        !installed ||
        !logical ||
        computeManagedContextDigest(installed) !==
          computeManagedContextDigest(logical)
      )
        throw new Error('Extension tool Session binding conflicts.');
      const runtime = extensionRuntime!;
      const selected = await runtime.getToolContext(
        logicalId,
        Number(context['configRevision']),
        parseManagedExtensionPin(context['pin']),
      );
      const active = () =>
        original.isActive?.() !== false && !runtime.isChanging(logicalId);
      if (
        invocation.toolName === 'read_file' ||
        invocation.toolName === 'glob'
      ) {
        const assetTools = createManagedToolSet(
          selected.assetRoot,
          runtimeSessionKey(
            boot.runtimeInstanceId,
            logicalId +
              '/' +
              parseManagedExtensionPin(context['pin']).extensionId,
          ),
          selected.assetRoot,
        );
        return {
          ...assetTools,
          extensionAssets: true,
          tools: new Map(
            [...assetTools.tools].filter(
              ([name]) => name === invocation.toolName,
            ),
          ),
          isActive: active,
        };
      }
      if (invocation.toolName !== 'run_shell_command')
        throw new Error('Extension assets are read-only.');
      return {
        ...original,
        isActive: active,
        runShell: (input, signal, capture) =>
          runManagedExtensionShell(extensionProcesses, {
            sessionId: logicalId,
            configRevision: Number(context['configRevision']),
            command: String(input['command']),
            cwd: original.directory!,
            environment: managedExtensionEnvironment(
              process.env,
              original.directory!,
              selected.environment,
            ),
            signal,
            capture,
            timeoutMs:
              typeof input['timeout'] === 'number'
                ? input['timeout']
                : undefined,
          }),
      };
    };
    registerManagedExtensionRuntimeRoutes(app, boot, extensionRuntime);
    registerManagedExtensionCommandRoute(
      app,
      boot,
      new ManagedExtensionCommandRuntime({
        directory: path.join(configurationDirectory, 'command-receipts'),
        tenantId: boot.tenantId,
        workspaceId: boot.workspaceId,
        workspaceGeneration: boot.workspaceGeneration,
        // 【補足】拡張機能のコマンド（【推測】slash command 相当）が呼ぶツール入力を準備する。
        // shell なら command / timeout のみ許可、ファイル系なら file_path / offset / limit / pages のみ許可。
        // file_path が "extension://<自分のID>/" で始まれば拡張機能アセットとして相対化し、
        // 他の拡張機能の extension:// は拒否、それ以外はワークスペース相対パスとして正規化する。
        prepareInput: async (runtimeSessionId, operation) => {
          const logicalId = operation.grant.sessionKey.sessionId;
          const installed = installations.installed(runtimeSessionId);
          const logical = contexts.get(logicalId);
          if (
            !admissionOpen() ||
            !installed ||
            !logical ||
            (requiresActivation && !activations.isActive(runtimeSessionId)) ||
            computeManagedContextDigest(installed) !==
              computeManagedContextDigest(logical)
          )
            throw new Error('Command Session context conflicts.');
          const runtime = extensionRuntime!;
          const active = await runtime.status(logicalId);
          const pin = active.extensions.find(
            (entry) => entry.extensionId === operation.extensionId,
          );
          if (
            active.state !== 'active' ||
            active.pendingOperationId ||
            active.revision !== operation.revision ||
            !pin
          )
            throw new Error('Command configuration is unavailable.');
          await runtime.getToolContext(logicalId, operation.revision, pin);
          const input = structuredClone(operation.input);
          const context = {
            harnessSessionId: logicalId,
            configRevision: operation.revision,
            pin,
          };
          if (operation.toolName === 'shell') {
            if (
              Object.keys(input).some(
                (key) => !['command', 'timeout'].includes(key),
              ) ||
              typeof input['command'] !== 'string'
            )
              throw new Error('Invalid command Shell input.');
            return { ...input, managedExtension: context };
          }
          if (
            Object.keys(input).some(
              (key) => !['file_path', 'offset', 'limit', 'pages'].includes(key),
            ) ||
            typeof input['file_path'] !== 'string'
          )
            throw new Error('Invalid command file input.');
          const prefix = `extension://${operation.extensionId}/`;
          if (input['file_path'].startsWith(prefix)) {
            input['file_path'] = normalizeWorkspaceRelativePath(
              input['file_path'].slice(prefix.length),
            );
            return { ...input, managedExtension: context };
          }
          if (input['file_path'].startsWith('extension://'))
            throw new Error('Command asset belongs to another extension.');
          input['file_path'] = normalizeWorkspaceRelativePath(
            input['file_path'],
          );
          return input;
        },
        execute: (reference, toolName, input) =>
          executor.execute(reference, toolName, input),
        acknowledge: (reference) => {
          executor.acknowledge(reference);
        },
        cancel: (reference) => executor.cancel(reference),
      }),
    );
  }

  // 【補足】最後にアクティベーション・ツール実行（v2 / v4、publisher があれば v3）・セッション単位の
  // 公開経路のルートを登録する。v3 はシェル結果のキャプチャ公開を伴うため publisher がある場合のみ。
  activations.register(app, boot, installations, executor);
  registerManagedRuntimeToolRoutes(app, boot, executor);
  registerManagedRuntimeToolV4Routes(app, boot, executor);
  if (publisher) {
    registerManagedRuntimeToolV3Routes(app, boot, executor);
  }
  remotePublishers?.register(
    app,
    boot,
    (sessionId) =>
      admissionOpen() &&
      mount.isAvailable &&
      requiresActivation &&
      activations.isActive(sessionId) &&
      installations.installed(sessionId) !== undefined,
  );
  return executor;
}

/**
 * The session that a Runtime Session's calls run as, so that each Session's
 * shells get its own project directory. Core uses a session id in file names,
 * so the Runtime Session ID, which may hold any character, is hashed.
 *
 * 日本語
 * Runtime セッションの呼び出しを実行する際のセッション ID。これにより各セッションのシェルが
 * それぞれ専用のプロジェクトディレクトリを持つ。core はセッション ID をファイル名に使うため、
 * 任意の文字を含みうる Runtime セッション ID はハッシュ化する。
 * 【補足】形式: "<runtimeInstanceId>.<SHA-256 の先頭 32 桁>"。
 */
function runtimeSessionKey(runtimeInstanceId: string, sessionId: string) {
  const digest = createHash('sha256').update(sessionId).digest('hex');
  return `${runtimeInstanceId}.${digest.slice(0, 32)}`;
}

// 【補足】ManagedContextOutcome を HTTP 応答に変換する。200 なら本文をそのまま、
// それ以外は { code, error } 形式（error は REFUSAL_MESSAGES の固定文言）で返す。
function send<Body>(res: Response, outcome: ManagedContextOutcome<Body>): void {
  if (outcome.status === 200) {
    res.status(200).json(outcome.body);
    return;
  }
  res.status(outcome.status).json({
    code: outcome.code,
    error: REFUSAL_MESSAGES[outcome.code],
  });
}
