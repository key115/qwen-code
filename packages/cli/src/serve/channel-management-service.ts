/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` デーモンの管理 API（Web UI のチャネル設定画面）から使われる、
// ワークスペース単位の「チャネル管理サービス」。チャネル（Slack/GitHub/QQ ボット等の外部連携）の
// 設定の一覧・追加更新・削除・起動対象（serve.channels）の切替・起動/停止/再起動・ペアリング
// （pairing。未知の送信者を承認する仕組み）・QR ログインを、1 つのインターフェースにまとめる。
// - 生成: ./run-qwen-serve.ts の channelManagementService()（WorkspaceRuntime ごとに 1 つ、WeakMap でキャッシュ）。
// - 利用: ./routes/workspace-channel-management.ts（HTTP ルート）。
// - 依存: 設定ファイルの読み書きは ./channel-settings-store.ts、ワーカープロセスの起動停止は
//   ./channel-worker-manager.ts、QR ログインは ./channel-qr-login.ts、ペアリングは @qwen-code/channel-base の PairingStore。
// 設計の要点:
//  - 変更系の操作は「ミューテーションレーン（mutation lane）」で直列化し、同時実行による競合を防ぐ。
//  - 楽観的排他制御: 設定のリビジョン（revision）が一致しなければ channel_settings_conflict。
//  - ワークスペース分離: チャネルの cwd がこのワークスペースでなければ操作を拒否する。
//  - 秘密情報（secret）は一覧に値を出さず、存在有無と出所（リテラル／環境変数）だけを返す。

import { redactLogCredentials } from '@qwen-code/acp-bridge/logRedaction';
import { canonicalizeWorkspace } from '@qwen-code/acp-bridge/workspacePaths';
import {
  PairingStore,
  resolvePrivatePolicy,
  sanitizeLogText,
  type PairingRequest,
} from '@qwen-code/channel-base';
import { resolveChannelCwd } from '../commands/channel/channel-cwd.js';
import { getPlugin } from '../commands/channel/channel-registry.js';
import type {
  ChannelSecretUpdate,
  ChannelSettingsMutationOptions,
  ChannelSettingsSnapshot,
  ChannelSettingsUpsertOptions,
  WorkspaceChannelSettingsStore,
} from './channel-settings-store.js';
import {
  ChannelQrLoginRegistry,
  type ChannelQrLoginView,
} from './channel-qr-login.js';
import { isAllChannelSelectionName } from './channel-selection.js';
import type { ChannelRestoreFailures } from './channel-restore-failures.js';
import { normalizeWorkerDiagnostic } from './channel-worker-diagnostics.js';
import type {
  ChannelWorkerControlState,
  ChannelWorkerManager,
  ChannelWorkerRequiredOwner,
} from './channel-worker-manager.js';
import type { ChannelWorkerSnapshot } from './channel-worker-supervisor.js';

// 【補足】以下は HTTP 応答・要求の形（DTO）。
// ChannelRuntimeState: 実行状態。'partial' はワーカーは動いているがアダプターが接続済みでない状態。
export interface ChannelRuntimeState {
  state: 'stopped' | 'starting' | 'connected' | 'partial' | 'error';
  lastError?: string;
}

// 【補足】秘密情報の状態。値は返さず、存在するか（present）と、リテラル値か `$ENV_NAME` 形式の環境変数参照か（source）だけ。
export interface ChannelSecretState {
  present: boolean;
  source?: 'literal' | 'environment';
}

// 【補足】チャネル 1 件分のスナップショット。startsWithServe は serve.channels（起動対象）に含まれるか。
export interface ChannelInstanceSnapshot {
  name: string;
  config: Record<string, unknown>;
  secrets: Record<string, ChannelSecretState>;
  startsWithServe: boolean;
  runtime: ChannelRuntimeState;
}

export interface DaemonChannelsSnapshot {
  revision: string;
  instances: Record<string, ChannelInstanceSnapshot>;
}

// 【補足】追加・更新要求。expectedRevision は楽観的排他制御用（読み込んだ時点のリビジョン）。
export interface ChannelUpsertRequest {
  expectedRevision: string;
  config: Record<string, unknown> & { type: string };
  secrets?: Record<string, ChannelSecretUpdate>;
}

export type RevisionRequest = ChannelSettingsMutationOptions;

export interface ChannelStartupRequest extends RevisionRequest {
  enabled: boolean;
}

export interface ChannelMutationResult {
  snapshot: DaemonChannelsSnapshot;
  instance: ChannelInstanceSnapshot;
}

export interface ChannelPairingRequestsSnapshot {
  requests: PairingRequest[];
}

export interface ChannelPairingApprovalResult
  extends ChannelPairingRequestsSnapshot {
  approved: PairingRequest;
}

export interface ChannelPairingApprovalsSnapshot {
  senderIds: string[];
  groupIds: string[];
}

export interface ChannelPairingApprovalSubject {
  type: 'user' | 'group';
  id: string;
}

export interface ChannelPairingRevocationResult
  extends ChannelPairingApprovalsSnapshot {
  revoked: string;
}

// 【補足】サービスの公開インターフェース。各メソッドは routes/workspace-channel-management.ts の
// 対応する HTTP ルートから呼ばれる。変更系は Promise<ChannelMutationResult>（変更後の全体と対象 1 件）を返す。
export interface ChannelManagementService {
  list(): Promise<DaemonChannelsSnapshot>;
  upsert(
    name: string,
    request: ChannelUpsertRequest,
  ): Promise<ChannelMutationResult>;
  remove(
    name: string,
    request: RevisionRequest,
  ): Promise<ChannelMutationResult>;
  setStartup(
    name: string,
    request: ChannelStartupRequest,
  ): Promise<ChannelMutationResult>;
  start(name: string): Promise<ChannelMutationResult>;
  stop(name: string): Promise<ChannelMutationResult>;
  restart(name: string): Promise<ChannelMutationResult>;
  pairingRequests(name: string): Promise<ChannelPairingRequestsSnapshot>;
  approvePairing(
    name: string,
    code: string,
  ): Promise<ChannelPairingApprovalResult>;
  pairingApprovals(name: string): Promise<ChannelPairingApprovalsSnapshot>;
  revokePairingApproval(
    name: string,
    subject: ChannelPairingApprovalSubject,
  ): Promise<ChannelPairingRevocationResult>;
  startQrLogin(
    name: string,
    initiatorClientId?: string,
  ): Promise<{ view: ChannelQrLoginView; attached: boolean }>;
  qrLoginState(
    loginId: string,
    callerClientId?: string,
  ): ChannelQrLoginView | undefined;
  cancelQrLogin(loginId: string, callerClientId?: string): boolean;
}

// 【補足】このサービスが必要とする設定ストアの最小限の形。実体は WorkspaceChannelSettingsStore だが、
// テストで差し替えやすいよう必要なメソッドだけを型にしている（ChannelManagementWorkerManager も同様）。
interface ChannelManagementSettingsStore {
  snapshot(): ChannelSettingsSnapshot;
  upsert(
    name: string,
    options: ChannelSettingsUpsertOptions,
  ): Promise<ChannelSettingsSnapshot>;
  remove(
    name: string,
    options: ChannelSettingsMutationOptions,
  ): Promise<ChannelSettingsSnapshot>;
  setStartupNames(
    names: readonly string[],
    options: ChannelSettingsMutationOptions,
  ): Promise<ChannelSettingsSnapshot>;
}

export interface ChannelManagementWorkerManager {
  committedChannelNames(): string[];
  state(): ChannelWorkerControlState;
  setChannelEnabled(
    owner: ChannelWorkerRequiredOwner,
    enabled: boolean,
  ): Promise<unknown>;
  reloadWorkspace(
    workspaceCwd: string,
    name: string,
  ): Promise<ChannelWorkerSnapshot>;
}

export interface CreateChannelManagementServiceOptions {
  workspaceCwd: string;
  store: ChannelManagementSettingsStore | WorkspaceChannelSettingsStore;
  manager: ChannelManagementWorkerManager | ChannelWorkerManager;
  /**
   * A workspace's merged channel config map (system + user + workspace
   * scopes) — the same view the worker resolves. `remove` consults it to
   * distinguish a configuration that is lost from one this scope never held.
   * It must read settings from disk at call time with environment loading
   * skipped, the way the `resolveChannelWorkspaceGroups` injections receive
   * it: the default `loadSettings(cwd)` would write the target workspace's
   * `.env` into the daemon's process-global environment.
   *
   * 日本語
   * ワークスペースのマージ済みチャネル設定マップ（system + user + workspace の各スコープ）— ワーカーが
   * 解決するのと同じビュー。`remove` は、設定が失われたのか、このスコープが元々持っていなかったのかを
   * 区別するためにこれを参照する。呼び出し時点でディスクから、環境変数の読み込みをスキップして設定を
   * 読まなければならない（`resolveChannelWorkspaceGroups` への注入と同じ方法）: 既定の `loadSettings(cwd)` は
   * 対象ワークスペースの `.env` をデーモンのプロセス全体の環境変数に書き込んでしまう。
   */
  loadChannelsConfig: (workspaceCwd: string) => Record<string, unknown>;
  /**
   * The daemon's record of `serve.channels` names that were not restored. A
   * failed restore never reaches the committed selection, so without it such
   * a channel would list as `stopped`.
   *
   * 日本語
   * 復元されなかった `serve.channels` の名前についてのデーモンの記録。復元に失敗したものは
   * コミット済みの選択に届かないので、これが無いとそのチャネルは `stopped` と表示されてしまう。
   */
  restoreFailures?: Pick<ChannelRestoreFailures, 'get' | 'clear'>;
}

// 【補足】管理操作のエラー。code（例: 'channel_settings_conflict'）は HTTP ルート側でステータスコードに対応付けられる。
// コンストラクタ引数の `readonly code` はパラメータプロパティ（フィールド宣言と代入を兼ねる TypeScript 構文）。
export class ChannelManagementError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ChannelManagementError';
  }
}

// 【補足】エラーを、HTTP で返しても安全な診断文字列に変換する（資格情報のマスク + 512 文字制限）。
function diagnostic(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return sanitizeLogText(
    redactLogCredentials(normalizeWorkerDiagnostic(message)),
    512,
  );
}

// 【補足】値が `$VAR_NAME` 形式（環境変数参照）かどうか。
function usesEnvironment(value: unknown): boolean {
  return typeof value === 'string' && /^\$[A-Za-z_][A-Za-z0-9_]*$/.test(value);
}

// 【補足】サービスを生成するファクトリ関数。内部状態（diagnostics、mutationTail など）はクロージャに閉じ込める。
// 構成: 下の `service`（QR ログイン以外の実装）を作り、最後に返すオブジェクトで変更系をミューテーションレーンに
// 包み、QR ログイン系のメソッドを追加する。
export function createChannelManagementService(
  opts: CreateChannelManagementServiceOptions,
): ChannelManagementService {
  // 【補足】チャネル名 → 直近の操作（reload 失敗など）で残ったエラー診断。runtimeFor() で 'error' 表示に使う。
  const diagnostics = new Map<string, string>();
  // An operator acting on a channel supersedes both what a previous action
  // left behind and a restore failure: the outcome that matters is now theirs.
  // 運用者がチャネルを操作したら、以前の操作が残したものも復元失敗も上書きされる: 重要なのは今の操作の結果。
  const forgetDiagnostics = (name: string): void => {
    diagnostics.delete(name);
    opts.restoreFailures?.clear(opts.workspaceCwd, name);
  };
  // 【補足】ミューテーションレーン: 変更系の処理を Promise チェーンで 1 本に繋ぎ、前の処理が終わってから
  // 次を実行する（Java の単一スレッド Executor に近い直列化）。前の処理が失敗しても次は実行される
  // （then の第 2 引数にも mutation を渡している）。mutationTail は結果を捨てた Promise で、失敗が
  // 後続に伝播しない（未処理拒否にもならない）ようにしている。
  let mutationTail = Promise.resolve();

  const inMutationLane = <T>(mutation: () => Promise<T>): Promise<T> => {
    const result = mutationTail.then(mutation, mutation);
    mutationTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  // 【補足】楽観的排他制御: クライアントが読んだリビジョンと現在のリビジョンが違えば競合エラー。
  const assertExpectedRevision = (
    snapshot: ChannelSettingsSnapshot,
    expectedRevision: string,
  ): void => {
    if (snapshot.revision !== expectedRevision) {
      throw new ChannelManagementError(
        'channel_settings_conflict',
        'Channel settings changed; reload before trying again.',
      );
    }
  };

  // 【補足】そのチャネルを担当している（と主張する）ワーカーを、全ワークスペースから探す。
  // ownedWorkers はそのうちこのワークスペースのもの、workspaceCommittedNames はこのワークスペースの
  // ワーカーが動かしているコミット済みチャネル名。
  const workerFor = (name: string) => {
    const matches = opts.manager
      .state()
      .workers.filter(
        (worker) =>
          worker.adapters?.some((adapter) => adapter.name === name) ||
          worker.requestedChannels?.includes(name) ||
          worker.channels.includes(name),
      );
    return matches;
  };

  const ownedWorkers = (name: string) =>
    workerFor(name).filter(
      (worker) => worker.workspaceCwd === opts.workspaceCwd,
    );

  const workspaceCommittedNames = (): string[] =>
    opts.manager
      .committedChannelNames()
      .filter((name) => ownedWorkers(name).length > 0);

  const runtimeOwnerMismatch = (name: string, reason?: string) =>
    new ChannelManagementError(
      'channel_runtime_owner_mismatch',
      `Channel "${name}" does not have one confirmed runtime owner in this workspace.${reason ? ` ${reason}` : ''}`,
    );

  // 【補足】稼働中のチャネルなら、このワークスペースの担当ワーカーがちょうど 1 つであることを確認する
  // （0 や複数だと、どれを操作すべきか確定できないので拒否する）。
  const assertOwnedRuntime = (name: string): void => {
    if (!workspaceCommittedNames().includes(name)) return;
    if (ownedWorkers(name).length !== 1) {
      throw runtimeOwnerMismatch(name);
    }
  };

  // Returns whether exactly one committed worker owned by this workspace was
  // confirmed, so `remove` can stop it without re-deriving ownership.
  // このワークスペースが所有するコミット済みワーカーがちょうど 1 つ確認できたかを返す。これにより
  // `remove` は所有関係を再計算せずにそれを停止できる。
  // 【補足】未コミットかつワーカー無し → false（止めるもの無し）。整合しない状態は理由付きで例外。
  const assertConvergeableRuntimeOwner = (name: string): boolean => {
    const workers = workerFor(name);
    const committed = opts.manager.committedChannelNames().includes(name);
    if (!committed && workers.length === 0) return false;
    if (committed && workers.length === 1 && ownedWorkers(name).length === 1) {
      return true;
    }
    const reason = !committed
      ? 'A worker exists but the channel is not committed.'
      : workers.length === 0
        ? 'Committed selection has no observed worker.'
        : workers.length !== 1
          ? `${workers.length} workers claim this channel.`
          : 'The only worker belongs to another workspace.';
    throw runtimeOwnerMismatch(name, reason);
  };

  // Whether a mid-transition manager may be bringing this channel up. It
  // publishes neither a committed name nor a worker for a channel it is still
  // starting, so any name in its candidate selection that this workspace does
  // not already run is unknown until it settles. A channel this workspace
  // runs is safe to act on — its stop queues behind the transition and
  // rechecks the owner inside the manager's lane — and so is one the
  // candidate selection leaves out.
  //
  // 日本語
  // 遷移中のマネージャーがこのチャネルを起動しようとしている可能性があるか。起動途中のチャネルについては
  // コミット済みの名前もワーカーも公開しないので、候補の選択に含まれ、かつこのワークスペースがまだ
  // 動かしていない名前は、落ち着くまで状態不明である。このワークスペースが動かしているチャネルは操作して
  // 安全（停止は遷移の後ろに並び、マネージャーのレーン内で所有者を再確認する）であり、候補の選択に
  // 含まれないチャネルも同様に安全。
  const mayBeStarting = (name: string): boolean => {
    const { transition, pendingSelection } = opts.manager.state();
    if (transition === 'idle' || !pendingSelection) return false;
    if (workspaceCommittedNames().includes(name)) return false;
    return (
      pendingSelection.mode === 'all' || pendingSelection.names.includes(name)
    );
  };

  // 【補足】一覧に表示する実行状態を決める。優先順位:
  //  1. 直近の操作で残った診断があれば 'error'
  //  2. 稼働していない: 復元失敗の記録があれば 'error'、無ければ 'stopped'
  //  3. 担当ワーカーが 1 つでなければ 'error'（所有者不明）
  //  4. アダプターの状態（connected / error / starting）、マネージャーの遷移中なら 'starting'
  //  5. ワーカーは動いているがアダプターが未接続なら 'partial'、それ以外は 'error'
  const runtimeFor = (name: string): ChannelRuntimeState => {
    const retainedError = diagnostics.get(name);
    if (retainedError) return { state: 'error', lastError: retainedError };
    if (!workspaceCommittedNames().includes(name)) {
      const restoreFailure = opts.restoreFailures?.get(opts.workspaceCwd, name);
      if (restoreFailure) {
        return { state: 'error', lastError: restoreFailure.message };
      }
      return { state: 'stopped' };
    }
    const state = opts.manager.state();
    const workers = ownedWorkers(name);
    if (workers.length !== 1) {
      return {
        state: 'error',
        lastError: 'Channel runtime owner is unknown or ambiguous.',
      };
    }
    const worker = workers[0]!;
    const adapter = worker.adapters?.find((item) => item.name === name);
    if (adapter?.state === 'connected') return { state: 'connected' };
    if (adapter?.state === 'error') {
      return {
        state: 'error',
        ...(adapter.error ? { lastError: diagnostic(adapter.error) } : {}),
      };
    }
    if (
      adapter?.state === 'starting' ||
      state.transition === 'starting' ||
      state.transition === 'reconciling'
    ) {
      return { state: 'starting' };
    }
    if (worker.state === 'running') return { state: 'partial' };
    return {
      state: 'error',
      ...(worker.error ? { lastError: diagnostic(worker.error) } : {}),
    };
  };

  // 【補足】設定 1 件をスナップショットに変換する。チャネル種別のプラグイン（../commands/channel/channel-registry.ts の
  // getPlugin）が管理用フィールド定義（management.fields）を持つ場合、kind が 'secret' のフィールドは
  // config から除き、secrets に「存在するか・出所」だけを入れる。管理定義が無いプラグインでは type 以外を返さない
  // （どれが秘密情報か分からないので、安全側に倒している）。
  const instanceFrom = async (
    name: string,
    rawConfig: Record<string, unknown>,
    startupNames: readonly string[],
  ): Promise<ChannelInstanceSnapshot> => {
    const type = typeof rawConfig['type'] === 'string' ? rawConfig['type'] : '';
    const plugin = type ? await getPlugin(type) : undefined;
    if (!plugin?.management) {
      return {
        name,
        config: type ? { type } : {},
        secrets: {},
        startsWithServe:
          startupNames.some(isAllChannelSelectionName) ||
          startupNames.includes(name),
        runtime: runtimeFor(name),
      };
    }
    const secretKeys = new Set(
      plugin.management.fields
        .filter((field) => field.kind === 'secret')
        .map((field) => field.key),
    );
    const config: Record<string, unknown> = {};
    const secrets: Record<string, ChannelSecretState> = {};
    for (const [key, value] of Object.entries(rawConfig)) {
      if (!secretKeys.has(key)) {
        config[key] = value;
        continue;
      }
      secrets[key] = {
        present: value !== undefined,
        ...(value !== undefined
          ? { source: usesEnvironment(value) ? 'environment' : 'literal' }
          : {}),
      };
    }
    for (const key of secretKeys) {
      secrets[key] ??= { present: false };
    }
    return {
      name,
      config,
      secrets,
      startsWithServe:
        startupNames.some(isAllChannelSelectionName) ||
        startupNames.includes(name),
      runtime: runtimeFor(name),
    };
  };

  // 【補足】設定スナップショット全体を DaemonChannelsSnapshot に変換する（各チャネルを並列に Promise.all で処理）。
  // `as const` によりタプル型 [string, ChannelInstanceSnapshot] として推論させ、Object.fromEntries に渡せるようにしている。
  const listFrom = async (
    persisted: ChannelSettingsSnapshot,
  ): Promise<DaemonChannelsSnapshot> => {
    const entries = await Promise.all(
      Object.entries(persisted.channels).map(
        async ([name, config]) =>
          [
            name,
            await instanceFrom(name, config, persisted.startupNames),
          ] as const,
      ),
    );
    return {
      revision: persisted.revision,
      instances: Object.fromEntries(entries),
    };
  };

  // 【補足】変更系操作の戻り値を作る。対象が既に設定に無い（削除後など）場合は空の instance を合成する。
  const resultFor = async (
    name: string,
    persisted = opts.store.snapshot(),
  ): Promise<ChannelMutationResult> => {
    const snapshot = await listFrom(persisted);
    const instance = Object.hasOwn(snapshot.instances, name)
      ? snapshot.instances[name]!
      : ({
          name,
          config: {},
          secrets: {},
          startsWithServe: false,
          runtime: runtimeFor(name),
        } satisfies ChannelInstanceSnapshot);
    return { snapshot, instance };
  };

  const stopChannel = (name: string): Promise<unknown> =>
    opts.manager.setChannelEnabled(
      { name, workspaceCwd: opts.workspaceCwd },
      false,
    );

  // 【補足】'all' は起動対象選択の予約語なので、チャネル名としては使えない。
  const assertManageableInstanceName = (name: string): void => {
    if (isAllChannelSelectionName(name)) {
      throw new ChannelManagementError(
        'invalid_channel_instance_name',
        'Channel instance name "all" is reserved for startup selection.',
      );
    }
  };

  // 【補足】設定の cwd がこのワークスペースを指しているか確認する（正規化して比較）。cwd 未指定なら
  // このワークスペースの設定として扱い OK。別プロジェクトを指すチャネルを、このワークスペースの画面から
  // 操作できないようにするためのワークスペース分離のガード。
  const assertWorkspaceConfig = (config: Record<string, unknown>): void => {
    const rawCwd = config['cwd'];
    if (typeof rawCwd !== 'string') return;
    const workspaceCwd = canonicalizeWorkspace(opts.workspaceCwd);
    const channelCwd = canonicalizeWorkspace(
      resolveChannelCwd(rawCwd, workspaceCwd),
    );
    if (channelCwd !== workspaceCwd) {
      throw new ChannelManagementError(
        'channel_workspace_mismatch',
        'Channel workspace must match the selected workspace.',
      );
    }
  };

  // 【補足】ペアリング操作用の PairingStore を返す。設定が存在し、このワークスペースのもので、
  // 個別チャット（privatePolicy）またはグループ（groupPolicy）が 'pairing' モードであることが前提。
  const pairingStoreFor = (name: string): PairingStore => {
    assertManageableInstanceName(name);
    const channels = opts.store.snapshot().channels;
    if (!Object.hasOwn(channels, name)) {
      throw new ChannelManagementError(
        'channel_instance_not_found',
        `Channel "${name}" is not configured in this workspace.`,
      );
    }
    const config = channels[name]!;
    assertWorkspaceConfig(config);
    if (
      resolvePrivatePolicy(config) !== 'pairing' &&
      config['groupPolicy'] !== 'pairing'
    ) {
      throw new ChannelManagementError(
        'channel_pairing_not_enabled',
        `Channel "${name}" does not use pairing mode.`,
      );
    }
    return new PairingStore(name, opts.workspaceCwd);
  };

  // The QR-login members are added by the wrapper below, which owns the
  // session registry; this inner object implements the rest of the contract.
  // QR ログイン系のメンバーは、セッションレジストリを所有する下のラッパーが追加する。この内側のオブジェクトは
  // それ以外の契約を実装する。
  // 【補足】`Omit<ChannelManagementService, ...>` で、インターフェースから QR ログイン系 3 メソッドを除いた型にしている。
  const service: Omit<
    ChannelManagementService,
    'startQrLogin' | 'qrLoginState' | 'cancelQrLogin'
  > = {
    async list() {
      return listFrom(opts.store.snapshot());
    },
    // 【補足】追加・更新。稼働中なら保存後にワーカーをリロードして新しい設定を反映し、リロードに失敗したら
    // 診断を残してチャネルを停止する（古い設定のまま動き続けるのを防ぐ）。
    async upsert(name, request) {
      assertManageableInstanceName(name);
      assertWorkspaceConfig(request.config);
      // The submitted config is asserted above; the stored entry is a separate
      // input. `upsert` replaces the stored config wholesale, so a caller who
      // omits `cwd` would otherwise adopt (and drop the `cwd` of) an entry this
      // workspace does not own — e.g. a user-scope channel pointing at another
      // project, now reachable because a home-directory workspace resolves its
      // channel scope to the shared user file. Mirror `remove`, which asserts
      // the stored entry rather than the submitted one.
      //
      // 日本語
      // 送られてきた設定は上で検証済みだが、保存済みのエントリは別の入力である。`upsert` は保存済み設定を
      // 丸ごと置き換えるので、`cwd` を省略した呼び出しは、このワークスペースが所有しないエントリを
      // 乗っ取ってしまう（しかもその `cwd` を捨てる）— 例えば別プロジェクトを指す user スコープのチャネルが、
      // ホームディレクトリのワークスペースではチャネルスコープが共有の user ファイルに解決されるため
      // 到達可能になってしまう。送られた設定ではなく保存済みエントリを検証する `remove` と同じようにする。
      const current = opts.store.snapshot();
      if (Object.hasOwn(current.channels, name)) {
        assertWorkspaceConfig(current.channels[name]!);
      }
      const active = workspaceCommittedNames().includes(name);
      if (active) assertOwnedRuntime(name);
      const persisted = await opts.store.upsert(name, request);
      forgetDiagnostics(name);
      if (active) {
        try {
          await opts.manager.reloadWorkspace(opts.workspaceCwd, name);
        } catch (error) {
          diagnostics.set(name, diagnostic(error));
          try {
            await stopChannel(name);
          } catch {
            // Keep the reload diagnostic when best-effort cleanup also fails.
            // ベストエフォートの後始末も失敗した場合は、リロードの診断の方を残す。
          }
        }
      }
      return resultFor(name, persisted);
    },
    // 【補足】削除。このスコープの設定に無いチャネルの場合でも、残っている起動対象やワーカーを片付けて
    // 収束（converge）させるが、他スコープ（user/system）由来で動いているチャネルは削除できない旨を返す。
    async remove(name, request) {
      assertManageableInstanceName(name);
      const current = opts.store.snapshot();
      const configured = Object.hasOwn(current.channels, name);
      if (configured) assertWorkspaceConfig(current.channels[name]!);
      assertExpectedRevision(current, request.expectedRevision);
      // A mid-transition manager reports the candidate selection as no
      // workers and nothing committed, which reads as silent without being
      // it; the caller retries once the manager settles. Guarded above the
      // branch split because the configured branch reads the same
      // mid-transition committed set, but only for a channel the transition
      // may be starting: `transition` is one value for the whole daemon.
      //
      // 日本語
      // 遷移中のマネージャーは候補の選択を「ワーカー無し・コミット無し」と報告するので、実際には違うのに
      // 静止しているように見える。呼び出し側はマネージャーが落ち着いてから再試行する。分岐の前でガードして
      // いるのは、設定あり側の分岐も同じ遷移中のコミット集合を読むためだが、その場合は遷移が起動中かも
      // しれないチャネルに限る: `transition` はデーモン全体で 1 つの値だからである。
      if (
        configured
          ? mayBeStarting(name)
          : opts.manager.state().transition !== 'idle'
      ) {
        throw new ChannelManagementError(
          'channel_service_conflict',
          'The channel runtime is mid-transition; retry shortly.',
        );
      }
      if (!configured) {
        // Only a record-valued merged entry proves the channel lives in
        // another scope: every other reader of the merged map filters
        // non-record values, so a legacy scalar entry runs nothing and its
        // stale startup selection is exactly what this branch converges.
        // マージ済みエントリがレコード（オブジェクト）値である場合だけが、チャネルが別スコープに存在する
        // 証拠になる: マージ済みマップの他の読み手はすべて非レコード値を除外するので、古いスカラー値の
        // エントリは何も動かさず、その古い起動対象選択こそがこの分岐で収束させる対象である。
        const mergedHoldsConfig = (): boolean => {
          const merged = opts.loadChannelsConfig(opts.workspaceCwd);
          if (!Object.hasOwn(merged, name)) return false;
          const entry = merged[name];
          return (
            typeof entry === 'object' && entry !== null && !Array.isArray(entry)
          );
        };
        if (mergedHoldsConfig()) {
          // The worker resolves the merged system + user + workspace view, so
          // a channel configured outside this scope still runs here. Its
          // configuration is not lost — this scope never held it — and
          // stopping the worker would tear down a channel this route never
          // listed and cannot delete, so report the scope-local truth
          // instead.
          // ワーカーはマージ済みの system + user + workspace ビューを解決するので、このスコープ外で設定された
          // チャネルもここで動く。その設定は失われていない — このスコープが元々持っていなかっただけ — ので、
          // ワーカーを止めると、このルートが一覧に出しておらず削除もできないチャネルを壊してしまう。
          // 代わりにこのスコープでの事実を報告する。
          throw new ChannelManagementError(
            'channel_instance_not_found',
            `Channel "${name}" is not configured in this workspace's settings scope, but its runtime is resolved from another scope (user or system settings); it cannot be deleted from here.`,
          );
        }
        if (assertConvergeableRuntimeOwner(name)) {
          await stopChannel(name);
        }
        // The revision token covers only this scope's files, so the merged
        // view is re-read after the stop window: a configuration that
        // reappeared at another scope mid-delete must fail closed rather
        // than converge.
        // リビジョンのトークンはこのスコープのファイルしか対象にしないので、停止処理の後にマージ済みビューを
        // 読み直す: 削除の途中で別スコープに設定が再出現した場合は、収束させずに安全側（fail closed）で失敗させる。
        if (mergedHoldsConfig()) {
          throw new ChannelManagementError(
            'channel_settings_conflict',
            'Channel settings changed; reload before trying again.',
          );
        }
      } else if (workspaceCommittedNames().includes(name)) {
        assertOwnedRuntime(name);
        await stopChannel(name);
      }
      const persisted = await opts.store.remove(name, request);
      forgetDiagnostics(name);
      return resultFor(name, persisted);
    },
    // 【補足】serve.channels（デーモン起動時に自動起動するチャネル）への追加・除外。'all' 指定中に有効化する場合は
    // 何もしない。'all' 指定中に除外する場合は、'all' を具体的な名前の列挙（対象を除く）に展開して保存する。
    // 実行中のワーカーには影響しない（次回起動時の対象を変えるだけ）。
    async setStartup(name, request) {
      assertManageableInstanceName(name);
      const current = opts.store.snapshot();
      if (!Object.hasOwn(current.channels, name)) {
        throw new ChannelManagementError(
          'channel_instance_not_found',
          `Channel "${name}" is not configured in this workspace.`,
        );
      }
      assertWorkspaceConfig(current.channels[name]!);
      const startsAll = current.startupNames.some(isAllChannelSelectionName);
      if (startsAll && request.enabled) {
        assertExpectedRevision(current, request.expectedRevision);
        return resultFor(name, current);
      }
      const startupNames = startsAll
        ? Object.keys(current.channels).filter(
            (item) => !isAllChannelSelectionName(item) && item !== name,
          )
        : request.enabled
          ? current.startupNames.includes(name)
            ? current.startupNames
            : [...current.startupNames, name]
          : current.startupNames.filter((item) => item !== name);
      const persisted = await opts.store.setStartupNames(startupNames, {
        expectedRevision: request.expectedRevision,
      });
      return resultFor(name, persisted);
    },
    async start(name) {
      assertManageableInstanceName(name);
      const persisted = opts.store.snapshot();
      if (!Object.hasOwn(persisted.channels, name)) {
        throw new ChannelManagementError(
          'channel_instance_not_found',
          `Channel "${name}" is not configured in this workspace.`,
        );
      }
      assertWorkspaceConfig(persisted.channels[name]!);
      await opts.manager.setChannelEnabled(
        { name, workspaceCwd: opts.workspaceCwd },
        true,
      );
      forgetDiagnostics(name);
      return resultFor(name, persisted);
    },
    async stop(name) {
      assertManageableInstanceName(name);
      const persisted = opts.store.snapshot();
      if (!Object.hasOwn(persisted.channels, name)) {
        throw new ChannelManagementError(
          'channel_instance_not_found',
          `Channel "${name}" is not configured in this workspace.`,
        );
      }
      assertWorkspaceConfig(persisted.channels[name]!);
      await opts.manager.setChannelEnabled(
        { name, workspaceCwd: opts.workspaceCwd },
        false,
      );
      forgetDiagnostics(name);
      return resultFor(name, persisted);
    },
    async restart(name) {
      assertManageableInstanceName(name);
      const persisted = opts.store.snapshot();
      if (!Object.hasOwn(persisted.channels, name)) {
        throw new ChannelManagementError(
          'channel_instance_not_found',
          `Channel "${name}" is not configured in this workspace.`,
        );
      }
      assertWorkspaceConfig(persisted.channels[name]!);
      if (!workspaceCommittedNames().includes(name)) {
        // A channel listed as `error` with nothing running — a restore that
        // failed, or a replacement rolled back after its reload failed — has
        // no worker to restart. Clients offer "retry" for that state, and
        // retrying it means starting it.
        // 何も動いていないのに `error` と表示されるチャネル — 失敗した復元や、リロード失敗でロールバック
        // された置き換え — には、再起動すべきワーカーが無い。クライアントはその状態に「再試行」を提示し、
        // その再試行とは起動することを意味する。
        if (
          diagnostics.has(name) ||
          opts.restoreFailures?.get(opts.workspaceCwd, name)
        ) {
          await opts.manager.setChannelEnabled(
            { name, workspaceCwd: opts.workspaceCwd },
            true,
          );
          forgetDiagnostics(name);
          return resultFor(name, persisted);
        }
        throw new ChannelManagementError(
          'channel_worker_not_enabled',
          `Channel "${name}" is not running.`,
        );
      }
      assertOwnedRuntime(name);
      try {
        await opts.manager.reloadWorkspace(opts.workspaceCwd, name);
        forgetDiagnostics(name);
      } catch (error) {
        diagnostics.set(name, diagnostic(error));
        throw error;
      }
      return resultFor(name, persisted);
    },
    async pairingRequests(name) {
      return { requests: pairingStoreFor(name).listPending() };
    },
    async approvePairing(name, code) {
      const store = pairingStoreFor(name);
      const approved = store.approve(code);
      if (!approved) {
        throw new ChannelManagementError(
          'channel_pairing_request_not_found',
          'Pairing request was not found or has expired.',
        );
      }
      return { approved, requests: store.listPending() };
    },
    async pairingApprovals(name) {
      const store = pairingStoreFor(name);
      return {
        senderIds: store.getAllowlist(),
        groupIds: store.getGroupAllowlist(),
      };
    },
    async revokePairingApproval(name, subject) {
      const store = pairingStoreFor(name);
      const revoked =
        subject.type === 'group'
          ? store.revokeGroup(subject.id)
          : store.revoke(subject.id);
      if (!revoked) {
        throw new ChannelManagementError(
          'channel_pairing_approval_not_found',
          'Pairing approval was not found.',
        );
      }
      return {
        revoked: subject.id,
        senderIds: store.getAllowlist(),
        groupIds: store.getGroupAllowlist(),
      };
    },
  };
  // 【補足】QR ログインのレジストリ。renderQrCode は qrcode パッケージを動的 import（必要時だけ読み込む）して
  // data URL 画像を生成する。persist はスキャン成功時にアダプターが渡した値を設定に書き込む。
  // 【補足】レジストリの dispose() は（テスト以外の）どこからも呼ばれていない。サービスは WorkspaceRuntime を
  // キーとする WeakMap でキャッシュされるだけで明示的な破棄処理は無く、スイーパーのタイマーは unref 済み。
  const qrLogins = new ChannelQrLoginRegistry({
    renderQrCode: async (url) => {
      const { default: QRCode } = await import('qrcode');
      return QRCode.toDataURL(url, { margin: 1, width: 320 });
    },
    persist: async (channelName, values) => {
      const missing = () =>
        Object.assign(
          new Error(
            `Channel ${JSON.stringify(channelName)} must be saved before it can be bound.`,
          ),
          { code: 'channel_qr_login_channel_missing' },
        );
      await inMutationLane(async () => {
        // Read, resolve and write in one lane turn: a concurrent save must not
        // be able to change the entry's type or ownership between the read that
        // picks the secret keys and the write that uses them.
        // 読み取り・解決・書き込みを 1 回のレーン処理で行う: 秘密情報のキーを選ぶ読み取りと、それを使う書き込みの
        // 間に、同時実行の保存がエントリの種別や所有を変えられないようにする。
        const current = opts.store.snapshot();
        if (!Object.hasOwn(current.channels, channelName)) throw missing();
        const existing = current.channels[channelName]!;
        assertWorkspaceConfig(existing);
        const active = workspaceCommittedNames().includes(channelName);
        if (active) assertOwnedRuntime(channelName);

        const type = String(existing['type']);
        const fields = (await getPlugin(type))?.management?.fields ?? [];
        const secretKeys = new Set(
          fields
            .filter((field) => field.kind === 'secret')
            .map((field) => field.key),
        );
        // The descriptor import above is an await point. Re-read and re-assert
        // immediately before writing so a save that repointed the entry during
        // that import cannot slip the write into another workspace.
        // 上のディスクリプター（プラグイン）の import は await 地点である。書き込み直前に読み直して再検証し、
        // その import 中に保存によってエントリの向き先が変わっても、別のワークスペースへ書き込まれないようにする。
        // 【補足】レーンで直列化していても、外部（CLI など別経路）による設定ファイル変更はあり得るため。【推測】
        const latest = opts.store.snapshot();
        if (!Object.hasOwn(latest.channels, channelName)) throw missing();
        const target = latest.channels[channelName]!;
        assertWorkspaceConfig(target);
        const targetType = String(target['type']);
        // A save during the import may also have changed the type. Re-derive
        // the secret keys from the type actually being written, or a secret
        // would be persisted as a plain config value under the new descriptor.
        // import 中の保存で種別も変わっているかもしれない。実際に書き込む種別から秘密情報のキーを導き直す。
        // そうしないと、新しいディスクリプターの下で秘密情報が平文の設定値として保存されてしまう。
        const writeKeys =
          targetType === type
            ? secretKeys
            : new Set(
                ((await getPlugin(targetType))?.management?.fields ?? [])
                  .filter((field) => field.kind === 'secret')
                  .map((field) => field.key),
              );
        const config: Record<string, unknown> & { type: string } = {
          ...target,
          type: targetType,
        };
        // The stored snapshot resolves secret references to literals. Leaving
        // them in config would submit the same secret twice and the store
        // rejects any secret-kind config key, so a channel that already holds a
        // credential could never be re-bound.
        // 保存済みスナップショットは秘密情報の参照をリテラルに解決している。それを config に残すと同じ秘密情報を
        // 二重に送ることになり、ストアは秘密情報種別の config キーをすべて拒否するので、既に資格情報を持つ
        // チャネルを再び紐付けることができなくなる。
        for (const key of writeKeys) delete config[key];
        const secrets: Record<string, ChannelSecretUpdate> = {};
        for (const [key, value] of Object.entries(values)) {
          if (writeKeys.has(key)) {
            secrets[key] = { operation: 'replace', value };
          } else {
            config[key] = value;
          }
        }
        await opts.store.upsert(channelName, {
          expectedRevision: latest.revision,
          config,
          secrets,
        });
        // Mirror the sibling upsert tail: a worker loads its config at fork
        // time, so without this a bind reports success while the running
        // channel keeps the old credential.
        // 兄弟の upsert の末尾処理と同じにする: ワーカーは fork 時に設定を読むので、これが無いと紐付けは
        // 成功と報告されるのに、稼働中のチャネルは古い資格情報のまま動き続ける。
        forgetDiagnostics(channelName);
        if (active) {
          try {
            await opts.manager.reloadWorkspace(opts.workspaceCwd, channelName);
          } catch (error) {
            diagnostics.set(channelName, diagnostic(error));
            try {
              await stopChannel(channelName);
            } catch {
              // Keep the reload diagnostic when best-effort cleanup also fails.
              // ベストエフォートの後始末も失敗した場合は、リロードの診断の方を残す。
            }
          }
        }
      });
    },
  });

  // 【補足】公開オブジェクト。読み取り系（list / pairingRequests / pairingApprovals / qrLoginState）は直接、
  // 変更系はミューテーションレーン経由で呼ぶ。startQrLogin は種別が QR ログインに対応しているかを確認してから開始する。
  return {
    list: () => service.list(),
    upsert: (name, request) =>
      inMutationLane(() => service.upsert(name, request)),
    remove: (name, request) =>
      inMutationLane(() => service.remove(name, request)),
    setStartup: (name, request) =>
      inMutationLane(() => service.setStartup(name, request)),
    start: (name) => inMutationLane(() => service.start(name)),
    stop: (name) => inMutationLane(() => service.stop(name)),
    restart: (name) => inMutationLane(() => service.restart(name)),
    pairingRequests: (name) => service.pairingRequests(name),
    approvePairing: (name, code) =>
      inMutationLane(() => service.approvePairing(name, code)),
    pairingApprovals: (name) => service.pairingApprovals(name),
    revokePairingApproval: (name, subject) =>
      inMutationLane(() => service.revokePairingApproval(name, subject)),
    startQrLogin: async (name, initiatorClientId) => {
      assertManageableInstanceName(name);
      const channels = opts.store.snapshot().channels;
      // Own-property, not truthiness: 'constructor' and 'toString' resolve to
      // prototype members and would otherwise reach the capability check.
      // 真偽値判定ではなく自身のプロパティかで判定する: 'constructor' や 'toString' はプロトタイプのメンバーに
      // 解決されてしまい、そのまま能力チェックまで到達してしまうため。
      if (!Object.hasOwn(channels, name)) {
        throw Object.assign(
          new Error(
            `Channel ${JSON.stringify(name)} must be saved before it can be bound.`,
          ),
          { code: 'channel_qr_login_channel_missing' },
        );
      }
      const existing = channels[name]!;
      assertWorkspaceConfig(existing);
      const channelType = String(existing['type']);
      const qrLogin = (await getPlugin(channelType))?.management?.qrLogin;
      if (!qrLogin) {
        throw Object.assign(
          new Error(
            `Channel type ${JSON.stringify(channelType)} does not support QR login.`,
          ),
          { code: 'channel_qr_login_unsupported' },
        );
      }
      return qrLogins.start({
        channelType,
        channelName: name,
        qrLogin,
        ...(initiatorClientId !== undefined ? { initiatorClientId } : {}),
      });
    },
    qrLoginState: (loginId, callerClientId) =>
      qrLogins.get(loginId, callerClientId),
    cancelQrLogin: (loginId, callerClientId) =>
      qrLogins.cancel(loginId, callerClientId),
  };
}
