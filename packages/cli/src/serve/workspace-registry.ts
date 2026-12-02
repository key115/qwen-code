/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { getMemoryBaseDir } from '@qwen-code/qwen-code-core/memory/paths.js';
import {
  realpathNearestExisting,
  sanitizeCwd,
} from '@qwen-code/qwen-code-core/utils/paths.js';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
} from './acp-session-bridge.js';
import type { ClientMcpSenderRegistry } from './acp-http/client-mcp-sender-registry.js';
import type { WorkspaceFileSystemFactory } from './fs/index.js';
import type { WorkspaceRuntimeProvenance } from './managed-scratch-workspace.js';
import type { DaemonWorkspaceService } from './workspace-service/types.js';
import type { WorkspaceRuntimeCoordinator } from './workspace-runtime-coordinator.js';
import { isInternalWorkspaceRuntime } from './workspace-runtime-visibility.js';

// 【補足】このファイルの役割: serve デーモンが同時に扱う複数ワークスペースの「ランタイム」を管理する
// インメモリのレジストリ（WorkspaceRegistry）と、その周辺の型を定義する。
// - WorkspaceRuntime: 1 ワークスペース分の実行環境（cwd、ACP ブリッジ、ファイルシステム、サービス等の束）。
// - WorkspaceEntry: レジストリ内の管理単位。ランタイムの「世代（generation）」と状態遷移
//   （active → draining → removed、active → transitioning → active / blocked）を保持する。
// - WorkspaceSessionOwnerIndex: セッション ID → それを持つワークスペース cwd の索引。
// 主な利用箇所: serve/run-qwen-serve.ts（createWorkspaceRegistry で生成）、serve/server.ts
// （単一ワークスペース時は createSingleWorkspaceRegistry）、serve/workspace-trust-reconciler.ts
// （信頼設定変更時のランタイム差し替え）、serve/routes/session.ts（resolveLiveSessionOwner でセッションの所属を解決）。

// 【補足】ランタイムの環境変数に関するメタデータ。
// - mode: 'parent-process' はデーモンの process.env をそのまま使う、'runtime-overlay' はワークスペース固有の
//   .env 等を重ねた独自の環境変数を使う。
// - overlayKeys: 上書きされたキー一覧 / effectiveEnv: 実際に使う環境変数のスナップショット。
// - envFile*: .env ファイルの読み込み元と失敗情報（診断表示用）/ fallbackReason: overlay できず親環境に戻った理由。
export interface WorkspaceRuntimeEnvMetadata {
  readonly mode: 'parent-process' | 'runtime-overlay';
  readonly overlayKeys: readonly string[];
  readonly effectiveEnv?: Readonly<NodeJS.ProcessEnv>;
  readonly workflowsEnabledBySettings?: boolean;
  readonly envFilePaths?: readonly string[];
  readonly envFileReadFailed?: boolean;
  readonly envFileReadFailures?: ReadonlyArray<{
    readonly path: string;
    readonly error: string;
  }>;
  readonly fallbackReason?: string;
}

// 【補足】1 ワークスペース分のランタイム（実行環境）。workspaceId/workspaceCwd が同一性を表し、
// bridge（ACP セッションブリッジ。エージェント子プロセスとの通信）、workspaceService、
// routeFileSystemFactory（HTTP ルート用ファイルアクセス）、clientMcpSenderRegistry などを束ねる。
// - sessionRuntimeBaseDir: セッションファイル等の保存先（workspace-runtime-storage.ts で使用）。
// - primary: デーモン起動時のワークスペースか / trusted: 信頼済み（フォルダ信頼）か。
// - generationGuard: この世代が閉じられた（差し替え・削除された）かを判定するガード。
// - runtimeCoordinator: ランタイムの起動確認（ensure）や Skills/MCP の準備状態を管理する調整役
//   （workspace-runtime-coordinator.ts で遅延生成される）。
// readonly でないフィールド（displayName, registrationIds, runtimeCoordinator）は実行中に更新される。
export interface WorkspaceRuntime {
  readonly workspaceId: string;
  readonly workspaceCwd: string;
  readonly sessionRuntimeBaseDir: string;
  /** Optional presentation-only name. Workspace identity remains id/cwd. （表示専用の任意の名前。ワークスペースの同一性は引き続き id/cwd で判断する） */
  displayName?: string;
  readonly primary: boolean;
  readonly trusted: boolean;
  /** Managed scratch trust is granted by daemon-owned path provenance. （管理スクラッチの信頼は、デーモンが所有するパスであるという由来によって付与される） */
  readonly provenance?: WorkspaceRuntimeProvenance;
  /** Whether this runtime may be removed without restarting the daemon. （デーモンを再起動せずにこのランタイムを削除できるか） */
  readonly removable?: boolean;
  /** Persistent registration ids that restore this runtime on daemon startup. （デーモン起動時にこのランタイムを復元するための永続登録 ID。workspace-registration-store.ts の ID） */
  registrationIds?: string[];
  readonly env: WorkspaceRuntimeEnvMetadata;
  readonly bridge: AcpSessionBridge;
  readonly workspaceService: DaemonWorkspaceService;
  readonly routeFileSystemFactory: WorkspaceFileSystemFactory;
  readonly clientMcpSenderRegistry: ClientMcpSenderRegistry;
  readonly generationGuard?: WorkspaceGenerationGuard;
  readonly trustMaterialization?: string;
  runtimeCoordinator?: WorkspaceRuntimeCoordinator;
}

// 【補足】エントリの状態（文字列リテラルのユニオン型。Java の enum に相当）。
// - active: 通常稼働中 / draining: 削除のため新規リクエストを止めて既存処理の完了待ち /
// - transitioning: 信頼設定変更などでランタイムを差し替え中 / blocked: 差し替えに失敗して利用不可 /
// - removed: 削除済み（レジストリから外された）。
export type WorkspaceEntryState =
  | 'active'
  | 'draining'
  | 'transitioning'
  | 'blocked'
  | 'removed';

// 【補足】既に閉じられた世代のランタイムを使おうとしたときの例外。code プロパティで HTTP 応答等に識別子を返せる。
export class WorkspaceGenerationClosedError extends Error {
  readonly code = 'workspace_generation_closed';

  constructor(message = 'Workspace runtime generation is no longer active.') {
    super(message);
    this.name = 'WorkspaceGenerationClosedError';
  }
}

// 【補足】2 つのワークスペースのパスが同じプロジェクトメモリディレクトリ（sanitizeCwd でエンコードした名前）に
// 衝突する場合の例外。メモリ（記憶ファイル）が混ざるのを防ぐため登録を拒否する。
export class WorkspaceMemoryPathCollisionError extends Error {
  constructor() {
    super(
      'Workspace path encodes to the same project memory directory as another registered workspace. Configure a separate runtimeOutputDir or use a different workspace path.',
    );
    this.name = 'WorkspaceMemoryPathCollisionError';
  }
}

// 【補足】ランタイムのプロジェクトメモリ基底ディレクトリを求める。effectiveEnv が無い場合、
// parent-process モードなら undefined（＝process.env を使う）、overlay モードなら空の環境を渡す。
function workspaceMemoryBase(runtime: WorkspaceRuntime): string {
  return getMemoryBaseDir(
    runtime.sessionRuntimeBaseDir,
    runtime.env.effectiveEnv ??
      (runtime.env.mode === 'parent-process' ? undefined : {}),
    runtime.workspaceCwd,
  );
}

// 【補足】2 つのパスが実体として同じディレクトリかを判定する。シンボリックリンクを解決（存在する最も近い祖先まで）
// したうえで比較し、macOS（既定で大文字小文字を区別しない）では小文字化して比較もする。
function sameRuntimeDirectory(left: string, right: string): boolean {
  const leftPath = realpathNearestExisting(left);
  const rightPath = realpathNearestExisting(right);
  return (
    path.relative(leftPath, rightPath) === '' ||
    (process.platform === 'darwin' &&
      leftPath.toLowerCase() === rightPath.toLowerCase())
  );
}

function workspaceMemoryKey(workspaceCwd: string): string {
  const encoded = sanitizeCwd(workspaceCwd);
  // A case-insensitive macOS volume can alias keys before either exists.
  // 大文字小文字を区別しない macOS ボリュームでは、どちらも存在しない段階でもキーが同一視され得る。
  return process.platform === 'darwin' ? encoded.toLowerCase() : encoded;
}

// 【補足】ランタイム世代の「生存フラグ」。差し替え・削除時に close() され、以後 assertOpen() が例外を投げる。
// 非同期処理の途中で世代が入れ替わった場合に、古いランタイムへ書き込まないための防御として使われる。
export interface WorkspaceGenerationGuard {
  readonly closed: boolean;
  assertOpen(): void;
  close(): void;
}

// 【補足】クロージャ変数 closed を持つガードを生成する。`get closed()` はゲッター（読み取り専用プロパティ）。
export function createWorkspaceGenerationGuard(): WorkspaceGenerationGuard {
  let closed = false;
  return {
    get closed() {
      return closed;
    },
    assertOpen() {
      if (closed) throw new WorkspaceGenerationClosedError();
    },
    close() {
      closed = true;
    },
  };
}

// 【補足】ある時点で有効なランタイムの世代。generationId は差し替えごとに 1 ずつ増える。
// policyRevision はこの世代に適用された信頼ポリシーのリビジョン（初期値 'boot'）。
export interface WorkspaceRuntimeGeneration {
  readonly generationId: number;
  readonly policyRevision: string;
  readonly runtime: WorkspaceRuntime;
  readonly guard: WorkspaceGenerationGuard;
}

// 【補足】レジストリの管理単位。ランタイムが差し替わってもエントリ自体（id/cwd）は同じものが残る。
// - internal: 内部用ランタイム（live-conversation）で、公開一覧・公開検索から除外される。
// - configuredRevision / appliedRevision: 設定されたポリシーと実際に適用済みのポリシーのリビジョン
//   （差し替え失敗時は appliedRevision=null、applyError に理由）。
export interface WorkspaceEntry {
  readonly workspaceId: string;
  readonly workspaceCwd: string;
  displayName?: string;
  readonly primary: boolean;
  readonly removable: boolean;
  readonly internal: boolean;
  registrationIds: readonly string[];
  lastGenerationId: number;
  state: WorkspaceEntryState;
  current?: WorkspaceRuntimeGeneration;
  configuredRevision: string;
  appliedRevision: string | null;
  applyError?: string;
}

// 【補足】セッション ID からどのワークスペースが所有しているかの解決結果（判別可能なユニオン型。kind で分岐する）。
// - found: 1 つに特定 / not_found: どこにもない / unavailable: 内部ランタイムが利用不可の状態で判断できない /
// - ambiguous: 複数のワークスペースが同じセッション ID を持っている。
export type WorkspaceSessionOwnerResolution =
  | { readonly kind: 'found'; readonly runtime: WorkspaceRuntime }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'unavailable' }
  | {
      readonly kind: 'ambiguous';
      readonly runtimes: readonly WorkspaceRuntime[];
    };

// 【補足】ACP ブリッジから通知されるセッションの登録・削除イベント。handleBridgeSessionLifecycle で索引に反映する。
export type WorkspaceSessionLifecycleEvent =
  | {
      readonly type: 'registered';
      readonly sessionId: string;
      readonly workspaceCwd: string;
    }
  | {
      readonly type: 'removed';
      readonly sessionId: string;
      readonly workspaceCwd: string;
    };

// 【補足】セッション ID → 所有ワークスペース cwd 群の索引。全ランタイムを毎回走査せずに所有者を引くためのキャッシュ。
// 「利用不可（unavailable）」とマークされたワークスペースのエントリは削除せず保持し、内部ランタイムの
// ドレイン中に誤って not_found と判断しないようにする。
export interface WorkspaceSessionOwnerIndex {
  register(sessionId: string, workspaceCwd: string): void;
  remove(sessionId: string, workspaceCwd?: string): void;
  getWorkspaceCwds(sessionId: string): readonly string[];
  markWorkspaceUnavailable(workspaceCwd: string): void;
  isWorkspaceUnavailable(workspaceCwd: string): boolean;
  removeWorkspace(workspaceCwd: string): void;
  handleBridgeSessionLifecycle(event: WorkspaceSessionLifecycleEvent): void;
}

// 【補足】ワークスペースレジストリの公開インターフェース。メソッドは大きく 4 系統:
// 1. 公開向け参照（list / listEntries / getBy* / getEntryBy* / resolveWorkspaceCwd）: 内部ランタイムを除外し、
//    getBy* / list は active 状態のランタイムのみ返す。
// 2. 管理向け参照（listAll* / listManaged / getManaged*）: 内部ランタイムも含めて返す
//    （listManaged / getManaged* は非 active も含む。listAll は active のみ、listAllEntries は removed 以外）。
// 3. 差し替え（beginReplacement → activateReplacement / blockReplacement、advancePolicyRevision）:
//    workspace-trust-reconciler.ts が信頼ポリシー変更時に使う。
// 4. 削除（beginDrain → commitDrain → completeDrain、cancelDrain）: ワークスペース削除時の段階的停止。
export interface WorkspaceRegistry {
  readonly primary: WorkspaceRuntime;
  readonly primaryEntry: WorkspaceEntry;
  list(): readonly WorkspaceRuntime[];
  listEntries(): readonly WorkspaceEntry[];
  listAll(): readonly WorkspaceRuntime[];
  listAllEntries(): readonly WorkspaceEntry[];
  getEntryByWorkspaceCwd(workspaceCwd: string): WorkspaceEntry | undefined;
  getEntryByWorkspaceId(workspaceId: string): WorkspaceEntry | undefined;
  getManagedEntryByWorkspaceCwd(
    workspaceCwd: string,
  ): WorkspaceEntry | undefined;
  getManagedEntryByWorkspaceId(workspaceId: string): WorkspaceEntry | undefined;
  beginReplacement(entry: WorkspaceEntry, configuredRevision: string): boolean;
  activateReplacement(
    entry: WorkspaceEntry,
    runtime: WorkspaceRuntime,
    policyRevision: string,
  ): WorkspaceRuntimeGeneration;
  advancePolicyRevision(entry: WorkspaceEntry, policyRevision: string): void;
  blockReplacement(entry: WorkspaceEntry, error: string): void;
  getByWorkspaceCwd(workspaceCwd: string): WorkspaceRuntime | undefined;
  getByWorkspaceId(workspaceId: string): WorkspaceRuntime | undefined;
  resolveWorkspaceCwd(
    workspaceCwd: string | undefined,
  ): WorkspaceRuntime | undefined;
  resolveLiveSessionOwner(sessionId: string): WorkspaceSessionOwnerResolution;
  add(runtime: WorkspaceRuntime): void;
  listManaged(): readonly WorkspaceRuntime[];
  getManagedByWorkspaceCwd(workspaceCwd: string): WorkspaceRuntime | undefined;
  getManagedByWorkspaceId(workspaceId: string): WorkspaceRuntime | undefined;
  syncRuntimeMetadata(runtime: WorkspaceRuntime): void;
  beginDrain(runtime: WorkspaceRuntime): boolean;
  cancelDrain(runtime: WorkspaceRuntime): void;
  commitDrain(runtime: WorkspaceRuntime): void;
  completeDrain(runtime: WorkspaceRuntime): void;
}

// 【補足】sessionOwnerIndex: 共有のセッション所有者索引（省略時は索引なし＝毎回走査）。
// scanUnindexedOwners: 索引で見つからないときに全ランタイムを走査するか（既定 true。false なら not_found を返す）。
export interface WorkspaceRegistryOptions {
  readonly sessionOwnerIndex?: WorkspaceSessionOwnerIndex;
  readonly scanUnindexedOwners?: boolean;
}

// 【補足】WorkspaceSessionOwnerIndex の標準実装（Map と Set によるインメモリ索引）。
// server.ts / run-qwen-serve.ts で生成され、ブリッジのライフサイクルイベントで更新される。
export function createWorkspaceSessionOwnerIndex(): WorkspaceSessionOwnerIndex {
  const bySessionId = new Map<string, Set<string>>();
  const unavailableWorkspaces = new Set<string>();

  const register = (sessionId: string, workspaceCwd: string): void => {
    let owners = bySessionId.get(sessionId);
    if (!owners) {
      owners = new Set<string>();
      bySessionId.set(sessionId, owners);
    }
    owners.add(workspaceCwd);
  };

  // 【補足】workspaceCwd 省略時はそのセッションの全所有者を消す。ただし利用不可マーク済みのワークスペースは残す。
  const remove = (sessionId: string, workspaceCwd?: string): void => {
    if (workspaceCwd === undefined) {
      const owners = bySessionId.get(sessionId);
      if (!owners) return;
      for (const owner of owners) {
        if (!unavailableWorkspaces.has(owner)) owners.delete(owner);
      }
      if (owners.size === 0) bySessionId.delete(sessionId);
      return;
    }
    if (unavailableWorkspaces.has(workspaceCwd)) return;
    const owners = bySessionId.get(sessionId);
    if (!owners) return;
    owners.delete(workspaceCwd);
    if (owners.size === 0) {
      bySessionId.delete(sessionId);
    }
  };

  return {
    register,
    remove,
    getWorkspaceCwds: (sessionId) => [...(bySessionId.get(sessionId) ?? [])],
    markWorkspaceUnavailable: (workspaceCwd) => {
      unavailableWorkspaces.add(workspaceCwd);
    },
    isWorkspaceUnavailable: (workspaceCwd) =>
      unavailableWorkspaces.has(workspaceCwd),
    // 【補足】ワークスペース削除時に全セッションからその cwd を取り除く（利用不可マーク済みなら何もしない）。
    removeWorkspace: (workspaceCwd) => {
      if (unavailableWorkspaces.has(workspaceCwd)) return;
      for (const [sessionId, owners] of bySessionId) {
        owners.delete(workspaceCwd);
        if (owners.size === 0) bySessionId.delete(sessionId);
      }
    },
    handleBridgeSessionLifecycle: (event) => {
      if (event.type === 'registered') {
        register(event.sessionId, event.workspaceCwd);
      } else {
        remove(event.sessionId, event.workspaceCwd);
      }
    },
  };
}

// 【補足】WorkspaceRegistry の実装を生成する（クラスではなくクロージャでプライベート状態を隠す、JS でよくある書き方）。
// 前提: ランタイムが 1 件以上あり、primary はちょうど 1 件。cwd・id の重複やメモリパス衝突は例外。
// 内部状態: byCwd / byId（検索用 Map）と entries（登録順の配列）。初期エントリは世代 1・リビジョン 'boot'。
export function createWorkspaceRegistry(
  inputRuntimes: readonly WorkspaceRuntime[],
  options: WorkspaceRegistryOptions = {},
): WorkspaceRegistry {
  if (inputRuntimes.length === 0) {
    throw new Error(
      'WorkspaceRegistry requires at least one workspace runtime.',
    );
  }

  const primaryRuntimes = inputRuntimes.filter((runtime) => runtime.primary);
  if (primaryRuntimes.length !== 1) {
    throw new Error(
      'WorkspaceRegistry requires exactly one primary workspace runtime.',
    );
  }

  const byCwd = new Map<string, WorkspaceEntry>();
  const byId = new Map<string, WorkspaceEntry>();
  const createEntry = (
    runtime: WorkspaceRuntime,
    generationId: number,
  ): WorkspaceEntry => ({
    workspaceId: runtime.workspaceId,
    workspaceCwd: runtime.workspaceCwd,
    ...(runtime.displayName !== undefined
      ? { displayName: runtime.displayName }
      : {}),
    primary: runtime.primary,
    removable: runtime.removable === true,
    internal: isInternalWorkspaceRuntime(runtime),
    registrationIds: Object.freeze([...(runtime.registrationIds ?? [])]),
    lastGenerationId: generationId,
    state: 'active',
    current: {
      generationId,
      policyRevision: 'boot',
      runtime,
      guard: runtime.generationGuard ?? createWorkspaceGenerationGuard(),
    },
    configuredRevision: 'boot',
    appliedRevision: 'boot',
  });
  const entries: WorkspaceEntry[] = [];
  // 【補足】新しいランタイムが既存エントリとプロジェクトメモリのキーで衝突しないか確認する。
  // キーが同じでも、保存先ディレクトリもメモリ基底ディレクトリも異なれば実害が無いので許可する。
  const assertMemoryPathAvailable = (runtime: WorkspaceRuntime): void => {
    const encoded = workspaceMemoryKey(runtime.workspaceCwd);
    for (const entry of entries) {
      const existing = entry.current?.runtime;
      if (
        existing &&
        existing.workspaceCwd !== runtime.workspaceCwd &&
        workspaceMemoryKey(existing.workspaceCwd) === encoded &&
        (sameRuntimeDirectory(
          existing.sessionRuntimeBaseDir,
          runtime.sessionRuntimeBaseDir,
        ) ||
          sameRuntimeDirectory(
            workspaceMemoryBase(existing),
            workspaceMemoryBase(runtime),
          ))
      ) {
        throw new WorkspaceMemoryPathCollisionError();
      }
    }
  };
  for (const runtime of inputRuntimes) {
    if (byCwd.has(runtime.workspaceCwd)) {
      throw new Error(
        `Duplicate workspace runtime cwd ${JSON.stringify(
          runtime.workspaceCwd,
        )}.`,
      );
    }
    assertMemoryPathAvailable(runtime);
    const entry = createEntry(runtime, 1);
    byCwd.set(runtime.workspaceCwd, entry);

    if (byId.has(runtime.workspaceId)) {
      throw new Error(
        `Duplicate workspace runtime id ${JSON.stringify(
          runtime.workspaceId,
        )}.`,
      );
    }
    byId.set(runtime.workspaceId, entry);
    entries.push(entry);
  }

  const primaryEntry = entries.find((entry) => entry.primary)!;
  // 【補足】ランタイムが「そのエントリの現行世代」である場合のみエントリを返す（古い世代のランタイムで
  // ドレイン操作をしても無視されるようにするため）。
  const entryForRuntime = (
    runtime: WorkspaceRuntime,
  ): WorkspaceEntry | undefined => {
    const entry = byId.get(runtime.workspaceId);
    return entry?.current?.runtime === runtime ? entry : undefined;
  };
  const activeRuntime = (entry: WorkspaceEntry | undefined) =>
    entry?.state === 'active' ? entry.current?.runtime : undefined;
  const requirePrimaryRuntime = (): WorkspaceRuntime => {
    const runtime =
      primaryEntry.state === 'active'
        ? primaryEntry.current?.runtime
        : undefined;
    if (!runtime) {
      throw new WorkspaceGenerationClosedError(
        'Primary workspace runtime is unavailable.',
      );
    }
    return runtime;
  };
  const sessionOwnerIndex = options.sessionOwnerIndex;
  // 【補足】全 active ランタイムのブリッジに getSessionSummary を問い合わせ、セッションを持つものを集める。
  // SessionNotFoundError は「このランタイムには無い」として無視し、それ以外の例外は投げ直す。
  // 見つかった所有者は索引に登録して次回以降の高速化に使う。
  const scanLiveOwners = (
    sessionId: string,
  ): WorkspaceSessionOwnerResolution => {
    const matches: WorkspaceRuntime[] = [];
    for (const entry of entries) {
      const runtime = activeRuntime(entry);
      if (!runtime) continue;
      try {
        runtime.bridge.getSessionSummary(sessionId);
        matches.push(runtime);
      } catch (err) {
        if (err instanceof SessionNotFoundError) continue;
        throw err;
      }
    }
    for (const match of matches) {
      sessionOwnerIndex?.register(sessionId, match.workspaceCwd);
    }
    if (matches.length === 0) return { kind: 'not_found' };
    if (matches.length === 1) {
      return { kind: 'found', runtime: matches[0]! };
    }
    return { kind: 'ambiguous', runtimes: matches };
  };
  return {
    get primary() {
      return requirePrimaryRuntime();
    },
    primaryEntry,
    // Return a frozen snapshot: `runtimes` is mutable internally (see `add`),
    // but callers must not be able to push/splice into the registry's state.
    //
    // 日本語
    // 凍結したスナップショットを返す: 内部の `runtimes` は変更可能（`add` 参照）だが、
    // 呼び出し側がレジストリの状態に push/splice できてはならない。
    // 【注意: 実装との差異】コメントの `runtimes` は現在の実装には存在せず、内部配列は `entries` である。
    list: () =>
      Object.freeze(
        entries.flatMap((entry) => {
          const runtime = activeRuntime(entry);
          return runtime && !entry.internal ? [runtime] : [];
        }),
      ) as readonly WorkspaceRuntime[],
    listEntries: () =>
      Object.freeze(
        entries.filter((entry) => entry.state !== 'removed' && !entry.internal),
      ) as readonly WorkspaceEntry[],
    listAll: () =>
      Object.freeze(
        entries.flatMap((entry) => {
          const runtime = activeRuntime(entry);
          return runtime ? [runtime] : [];
        }),
      ) as readonly WorkspaceRuntime[],
    listAllEntries: () =>
      Object.freeze(
        entries.filter((entry) => entry.state !== 'removed'),
      ) as readonly WorkspaceEntry[],
    listManaged: () =>
      Object.freeze(
        entries.flatMap((entry) =>
          entry.current?.runtime ? [entry.current.runtime] : [],
        ),
      ) as readonly WorkspaceRuntime[],
    getEntryByWorkspaceCwd: (workspaceCwd) => {
      const entry = byCwd.get(workspaceCwd);
      return entry?.internal ? undefined : entry;
    },
    getEntryByWorkspaceId: (workspaceId) => {
      const entry = byId.get(workspaceId);
      return entry?.internal ? undefined : entry;
    },
    getManagedEntryByWorkspaceCwd: (workspaceCwd) => byCwd.get(workspaceCwd),
    getManagedEntryByWorkspaceId: (workspaceId) => byId.get(workspaceId),
    // 【補足】ランタイム差し替えの開始。active（または blocked からの再試行）のエントリを transitioning にし、
    // 現行世代のガードを閉じて、（内部ランタイム以外は）索引からこのワークスペースのセッションを外す。開始できなければ false。
    beginReplacement: (entry, configuredRevision) => {
      if (entry.state === 'blocked') {
        entry.configuredRevision = configuredRevision;
        entry.state = 'transitioning';
        entry.current?.guard.close();
        if (!entry.internal) {
          sessionOwnerIndex?.removeWorkspace(entry.workspaceCwd);
        }
        delete entry.applyError;
        return true;
      }
      if (entry.state !== 'active' || !entry.current) return false;
      entry.configuredRevision = configuredRevision;
      entry.state = 'transitioning';
      entry.current.guard.close();
      if (!entry.internal) {
        sessionOwnerIndex?.removeWorkspace(entry.workspaceCwd);
      }
      delete entry.applyError;
      return true;
    },
    // 【補足】差し替え先の新ランタイムを有効化する。id/cwd/primary/internal が一致することを確認し、
    // 表示名・登録 ID をエントリから引き継いで、世代番号を +1 した新しい世代として active にする。
    activateReplacement: (entry, runtime, policyRevision) => {
      if (entry.state !== 'transitioning') {
        throw new Error(
          'Replacement runtime can only activate a transitioning entry.',
        );
      }
      if (
        runtime.workspaceId !== entry.workspaceId ||
        runtime.workspaceCwd !== entry.workspaceCwd ||
        runtime.primary !== entry.primary ||
        isInternalWorkspaceRuntime(runtime) !== entry.internal
      ) {
        throw new Error('Replacement runtime identity does not match entry.');
      }
      assertMemoryPathAvailable(runtime);
      if (entry.displayName === undefined) {
        delete runtime.displayName;
      } else {
        runtime.displayName = entry.displayName;
      }
      runtime.registrationIds = [...entry.registrationIds];
      const generationId = entry.lastGenerationId + 1;
      const generation: WorkspaceRuntimeGeneration = {
        generationId,
        policyRevision,
        runtime,
        guard: runtime.generationGuard ?? createWorkspaceGenerationGuard(),
      };
      entry.lastGenerationId = generationId;
      entry.current = generation;
      entry.configuredRevision = policyRevision;
      entry.appliedRevision = policyRevision;
      entry.state = 'active';
      delete entry.applyError;
      return generation;
    },
    // 【補足】ランタイムを作り直す必要がないポリシー更新のとき、リビジョンだけ進める。workspace-trust-reconciler.ts が
    // 信頼状態・具体化キーが変わらない場合や、managed-scratch / live-conversation 由来のランタイムに対して呼ぶ。
    advancePolicyRevision: (entry, policyRevision) => {
      entry.configuredRevision = policyRevision;
      entry.appliedRevision = policyRevision;
      if (entry.current) {
        entry.current = { ...entry.current, policyRevision };
      }
      delete entry.applyError;
    },
    // 【補足】差し替え失敗。ガードを閉じて blocked にし、エラー内容を記録する（次の beginReplacement で再試行可能）。
    blockReplacement: (entry, error) => {
      entry.current?.guard.close();
      entry.state = 'blocked';
      entry.appliedRevision = null;
      entry.applyError = error;
    },
    getByWorkspaceCwd: (workspaceCwd) => {
      const entry = byCwd.get(workspaceCwd);
      return entry?.internal ? undefined : activeRuntime(entry);
    },
    getByWorkspaceId: (workspaceId) => {
      const entry = byId.get(workspaceId);
      return entry?.internal ? undefined : activeRuntime(entry);
    },
    getManagedByWorkspaceCwd: (workspaceCwd) =>
      byCwd.get(workspaceCwd)?.current?.runtime,
    getManagedByWorkspaceId: (workspaceId) =>
      byId.get(workspaceId)?.current?.runtime,
    // 【補足】ランタイム側で更新された表示名・登録 ID をエントリへ反映し、さらに現行世代のランタイムが
    // 別オブジェクトであればそちらにも反映する（古い世代の参照から更新が来た場合の整合用）。
    syncRuntimeMetadata: (runtime) => {
      const entry = byCwd.get(runtime.workspaceCwd);
      if (!entry || entry.workspaceId !== runtime.workspaceId) return;
      if (runtime.displayName === undefined) {
        delete entry.displayName;
      } else {
        entry.displayName = runtime.displayName;
      }
      entry.registrationIds = Object.freeze([
        ...(runtime.registrationIds ?? []),
      ]);
      const current = entry.current?.runtime;
      if (!current || current === runtime) return;
      if (entry.displayName === undefined) {
        delete current.displayName;
      } else {
        current.displayName = entry.displayName;
      }
      current.registrationIds = [...entry.registrationIds];
    },
    // 【補足】cwd 未指定ならプライマリ、指定ありなら公開エントリの active ランタイムを返す。
    // `(() => { ... })()` は即時実行関数（IIFE）で、式の中で複数文を書くために使っている。
    resolveWorkspaceCwd: (workspaceCwd) =>
      workspaceCwd === undefined
        ? activeRuntime(primaryEntry)
        : (() => {
            const entry = byCwd.get(workspaceCwd);
            return entry?.internal ? undefined : activeRuntime(entry);
          })(),
    // 【補足】実行中にワークスペースを追加する（routes/workspace-management.ts から呼ばれる）。重複・メモリパス衝突は例外。
    add: (runtime) => {
      if (byCwd.has(runtime.workspaceCwd)) {
        throw new Error(
          `Duplicate workspace runtime cwd ${JSON.stringify(runtime.workspaceCwd)}.`,
        );
      }
      if (byId.has(runtime.workspaceId)) {
        throw new Error(
          `Duplicate workspace runtime id ${JSON.stringify(runtime.workspaceId)}.`,
        );
      }
      assertMemoryPathAvailable(runtime);
      const entry = createEntry(runtime, 1);
      byCwd.set(runtime.workspaceCwd, entry);
      byId.set(runtime.workspaceId, entry);
      entries.push(entry);
    },
    // 【補足】削除の段階 1: active → draining。プライマリは削除できない。新規利用を止める目的。
    beginDrain: (runtime) => {
      const entry = entryForRuntime(runtime);
      if (!entry || runtime.primary || entry.state !== 'active') return false;
      entry.state = 'draining';
      return true;
    },
    // 【補足】削除の取り消し: ガードがまだ閉じられていなければ active に戻す。
    cancelDrain: (runtime) => {
      const entry = entryForRuntime(runtime);
      if (entry?.state === 'draining' && entry.current?.guard.closed !== true) {
        entry.state = 'active';
      }
    },
    // 【補足】削除の段階 2: 削除を確定し、ガードを閉じる。内部ランタイムは索引上「利用不可」とし、
    // 公開ランタイムは索引からセッションを外す（エントリ自体はまだ残す）。
    commitDrain: (runtime) => {
      const entry = entryForRuntime(runtime);
      if (!entry || runtime.primary || entry.state !== 'draining') return;
      entry.current?.guard.close();
      if (entry.internal) {
        sessionOwnerIndex?.markWorkspaceUnavailable(runtime.workspaceCwd);
      } else {
        sessionOwnerIndex?.removeWorkspace(runtime.workspaceCwd);
      }
    },
    // 【補足】削除の段階 3: removed にして Map と配列からエントリを取り除く。
    completeDrain: (runtime) => {
      const entry = entryForRuntime(runtime);
      if (!entry || runtime.primary || entry.state !== 'draining') return;
      entry.current?.guard.close();
      entry.state = 'removed';
      byCwd.delete(runtime.workspaceCwd);
      byId.delete(runtime.workspaceId);
      const index = entries.indexOf(entry);
      if (index >= 0) entries.splice(index, 1);
      if (!entry.internal) {
        sessionOwnerIndex?.removeWorkspace(runtime.workspaceCwd);
      }
    },
    // 【補足】セッション ID の所有ワークスペースを解決する（routes/session.ts などから呼ばれる）。
    // 1. 索引に候補があれば、その cwd のランタイムだけを確認する。消えたエントリや見つからないセッションは索引から掃除する。
    //    内部ランタイムが利用不可・非 active なら unavailable を返す（誤って別の所有者に回さないため）。
    // 2. 索引で決まらなければ、scanUnindexedOwners が false でない限り全ランタイムを走査する。
    resolveLiveSessionOwner: (sessionId) => {
      const indexedCwds = sessionOwnerIndex?.getWorkspaceCwds(sessionId) ?? [];
      if (indexedCwds.length > 0) {
        const matches: WorkspaceRuntime[] = [];
        let internalUnavailable = false;
        for (const workspaceCwd of indexedCwds) {
          const entry = byCwd.get(workspaceCwd);
          const runtime = entry?.current?.runtime;
          if (!entry || !runtime || entry.state === 'removed') {
            if (sessionOwnerIndex?.isWorkspaceUnavailable(workspaceCwd)) {
              internalUnavailable = true;
              continue;
            }
            sessionOwnerIndex?.remove(sessionId, workspaceCwd);
            continue;
          }
          if (entry.state !== 'active') {
            internalUnavailable ||= entry.internal;
            continue;
          }
          try {
            runtime.bridge.getSessionSummary(sessionId);
            matches.push(runtime);
          } catch (err) {
            if (err instanceof SessionNotFoundError) {
              sessionOwnerIndex?.remove(sessionId, workspaceCwd);
              continue;
            }
            throw err;
          }
        }
        if (internalUnavailable) return { kind: 'unavailable' };
        if (matches.length === 1) {
          return { kind: 'found', runtime: matches[0]! };
        }
        if (matches.length > 1) {
          return { kind: 'ambiguous', runtimes: matches };
        }
      }
      return options.scanUnindexedOwners !== false
        ? scanLiveOwners(sessionId)
        : { kind: 'not_found' };
    },
  };
}

// 【補足】ランタイム 1 つだけのレジストリを作るショートカット（server.ts の単一ワークスペース構成で使用）。
export function createSingleWorkspaceRegistry(
  runtime: WorkspaceRuntime,
  options: WorkspaceRegistryOptions = {},
): WorkspaceRegistry {
  return createWorkspaceRegistry([runtime], options);
}
