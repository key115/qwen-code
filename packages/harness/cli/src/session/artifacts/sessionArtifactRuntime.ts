/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  SessionStateStore,
  getCommittedWorkspace,
  runLogger,
  type SDKArtifactInfo,
} from '@qwen-code/core';
import { cloneArtifactEntry } from './artifactProtocol.js';
import {
  ArtifactRegistry,
  type ArtifactPresentationOptions,
  type ArtifactRegistryOptions,
  type ArtifactRegistryObservation,
} from './artifactRegistry.js';
import { SessionStateArtifactRegistryPersistence } from './artifactRegistryStore.js';

// 【補足】このファイルの役割: セッション単位の成果物（artifact）管理の窓口となる
// SessionArtifactRuntime を提供する。ArtifactRegistry（CLI 自身が観測した成果物）を包み、
//   - 変化したスナップショットを購読者（subscriber）へ配信する（重複配信は抑止）
//   - ホスト（SDK 利用側アプリ）が成果物一覧を管理するモード（hostRefresh 設定時）では、
//     ホストから一覧を取り寄せて検証した「外部スナップショット」を優先して配信する
//   - ホスト取得に失敗した場合は、待ち時間を伸ばしながら復元（recovery）を再試行する
// 主な利用元:
//   - packages/harness/cli/src/thread-manager/thread-session/turn/sessionBroadcast.ts
//     （生成・購読して artifacts_update 通知を送る、ストリームのイベントを observeEvent() に流す）
//   - packages/harness/cli/src/thread-manager/thread-session/threadSession.ts
//     （present_files ツールの presenter、setHostRefresh()/recoverHostSnapshot() の呼び出し）
//   - packages/harness/cli/src/ui/session/localTuiSessionAdapter.ts（ローカル TUI セッション）

// 【補足】このランタイムが Config から必要とするメソッドだけを抜き出したインターフェース
// （Config 全体に依存しないことでテストしやすくしている）。
export interface SessionArtifactRuntimeConfig {
  getWorkingDir(): string;
  getSessionArtifactProjectRoot(): string;
  getSessionId(): string;
  getSessionPersistence(): boolean;
  getWorkspaceContext(): {
    getDirectories(): readonly string[];
  };
}

// 【補足】スナップショット配信を受け取るコールバックの型。observation は配信のきっかけになった
// 観測結果（提示・変更されたファイル）で、復元や再検証による配信では省略される。
export type ArtifactSnapshotSubscriber = (
  snapshot: readonly SDKArtifactInfo[],
  observation?: ArtifactRegistryObservation,
) => void;

// 【補足】artifactRegistry.ts の sameEntry() と同等の完全一致判定（こちらは kind の比較を
// sameMetadata の後でまとめて行っている）。
function sameArtifactInfo(
  left: SDKArtifactInfo,
  right: SDKArtifactInfo,
): boolean {
  const sameMetadata =
    left.path === right.path &&
    left.display_path === right.display_path &&
    left.name === right.name &&
    left.group?.key === right.group?.key &&
    left.group?.name === right.group?.name &&
    left.relative_path === right.relative_path &&
    left.size === right.size &&
    left.mime === right.mime &&
    left.mtime === right.mtime;
  if (!sameMetadata || left.kind !== right.kind) return false;
  if (left.kind === 'changed' && right.kind === 'changed') {
    return (
      left.additions === right.additions &&
      left.deletions === right.deletions &&
      left.is_new === right.is_new
    );
  }
  return true;
}

// 【補足】スナップショット同士を順序込みで比較する。publish() の重複配信抑止に使う。
function sameSnapshot(
  left: readonly SDKArtifactInfo[],
  right: readonly SDKArtifactInfo[],
): boolean {
  return (
    left.length === right.length &&
    left.every((entry, index) => {
      const other = right[index];
      return other !== undefined && sameArtifactInfo(entry, other);
    })
  );
}

// 【補足】ホストから最新の成果物一覧を取り寄せる関数の型。実体は
// thread-session/initialize/sessionArtifactResolver.ts の createHostArtifactRefresh() が作る。
export type HostArtifactRefresh = () => Promise<readonly SDKArtifactInfo[]>;

// 【補足】ホストスナップショット復元の再試行間隔（ミリ秒）。初回は即時、以後徐々に延ばす
// （合計 6 回・最大で約 15 秒）。
const HOST_RECOVERY_DELAYS_MS = [0, 250, 750, 2000, 4000, 8000];
type HostRefreshResult = {
  snapshot: SDKArtifactInfo[] | null;
  retryable: boolean;
};

// 【補足】ms ミリ秒待つ。ただし中断シグナルが来たら即座に解決する（reject はしない）。
// timer.unref() は「このタイマーだけが残っていてもプロセスを終了させてよい」と Node.js に伝える。
function waitForRecovery(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    timer.unref?.();
    signal.addEventListener('abort', finish, { once: true });
  });
}

export class SessionArtifactRuntime {
  // 【補足】主な状態:
  // - externalSnapshot: ホストから取得・検証済みの一覧。設定されていればこちらを優先して返す。
  // - refreshChain: ホスト取得を 1 件ずつ直列実行するための Promise チェーン。
  // - hostRefreshGeneration: setHostRefresh()/clearHostRefresh() のたびに増える世代番号。
  //   非同期処理の完了時に世代が変わっていたら、古い結果として捨てる。
  // - hostSnapshotAcquired: ホストから一度でも取得に成功したか（成功前は配信しない）。
  // - lastRefreshSucceeded: 直近の取得が成功したか（復元ループの早期終了に使う）。
  private readonly registry: ArtifactRegistry;
  private readonly subscribers = new Set<ArtifactSnapshotSubscriber>();
  private lastPublishedSnapshot: SDKArtifactInfo[] | undefined;
  private externalSnapshot: Map<string, SDKArtifactInfo> | undefined;
  private hostRefresh?: HostArtifactRefresh;
  private refreshChain: Promise<void> = Promise.resolve();
  private hostRefreshGeneration = 0;
  private hostSnapshotAcquired = false;
  private lastRefreshSucceeded = false;
  private hostRecovery?: {
    controller: AbortController;
    promise: Promise<void>;
  };

  constructor(options: ArtifactRegistryOptions) {
    this.registry = new ArtifactRegistry(options);
  }

  // 【補足】ホスト管理モードを有効にする。進行中の復元を止め、世代を進めて状態を初期化する。
  setHostRefresh(refresh: HostArtifactRefresh): void {
    this.cancelHostRecovery();
    this.hostRefreshGeneration++;
    this.hostRefresh = refresh;
    this.hostSnapshotAcquired = false;
    this.lastRefreshSucceeded = false;
    this.externalSnapshot = undefined;
  }

  clearHostRefresh(): void {
    this.cancelHostRecovery();
    this.hostRefreshGeneration++;
    this.hostRefresh = undefined;
    this.hostSnapshotAcquired = false;
    this.lastRefreshSucceeded = false;
    this.clearExternalSnapshot();
  }

  hasHostRefresh(): boolean {
    return this.hostRefresh !== undefined;
  }

  // 【補足】配信してよいスナップショット。ホスト管理モードでまだ取得できていない間は、
  // CLI 側の一覧を代わりに出すと誤った情報になるため null を返す。
  publishableSnapshot(): SDKArtifactInfo[] | null {
    if (this.hostRefresh && !this.hostSnapshotAcquired) {
      return null;
    }
    return this.snapshot();
  }

  refreshEffectiveSnapshot(): Promise<void> {
    return this.queueHostRefresh().then(() => undefined);
  }

  async refreshHostSnapshot(): Promise<SDKArtifactInfo[] | null> {
    return (await this.queueHostRefresh()).snapshot;
  }

  /** Recovery sleeps never occupy the refresh queue or block SDK/Bridge readiness. */
  // 復元の待ち時間中は更新キューを占有せず、SDK/Bridge が利用可能になるのを妨げない。
  // 【補足】ホストスナップショットの取得を、HOST_RECOVERY_DELAYS_MS の間隔で再試行する。
  // 既に復元中ならその Promise を返す（多重起動しない）。終了条件:
  //   取得成功 / 再試行不可能なエラー / 中断 / 世代変更 / 通常の更新で既に成功済み。
  // 呼び出し元: threadSession.ts（セッション初期化後）。
  recoverHostSnapshot(): Promise<void> {
    if (!this.hostRefresh) return Promise.resolve();
    if (this.hostRecovery) return this.hostRecovery.promise;
    const controller = new AbortController();
    const generation = this.hostRefreshGeneration;
    const recover = async () => {
      for (const [attempt, waitMs] of HOST_RECOVERY_DELAYS_MS.entries()) {
        if (waitMs) await waitForRecovery(waitMs, controller.signal);
        if (
          controller.signal.aborted ||
          generation !== this.hostRefreshGeneration
        )
          return;
        // A normal turn refresh can satisfy recovery while its timer is pending.
        // 復元タイマーが作動する前に、通常のターン更新で復元を完了できる。
        if (attempt > 0 && this.lastRefreshSucceeded) return;
        const result = await this.queueHostRefresh();
        if (
          controller.signal.aborted ||
          generation !== this.hostRefreshGeneration
        )
          return;
        if (result.snapshot !== null || !result.retryable) return;
        runLogger.debug(
          `[artifacts] Host recovery pending attempt=${attempt + 1}/${HOST_RECOVERY_DELAYS_MS.length}`,
        );
      }
    };
    const promise = recover()
      .catch((error) => {
        if (!controller.signal.aborted) {
          runLogger.debug('[artifacts] Host recovery stopped', error);
        }
      })
      .finally(() => {
        if (this.hostRecovery?.controller === controller)
          this.hostRecovery = undefined;
      });
    this.hostRecovery = { controller, promise };
    return promise;
  }

  cancelHostRecovery(): void {
    this.hostRecovery?.controller.abort();
    this.hostRecovery = undefined;
  }

  async waitForPendingRefresh(): Promise<void> {
    await this.refreshChain;
  }

  // 【補足】現在有効な一覧（外部スナップショット優先）。cliSnapshot() は常に CLI 側の一覧。
  snapshot(): SDKArtifactInfo[] {
    if (this.externalSnapshot) {
      return [...this.externalSnapshot.values()].map(cloneArtifactEntry);
    }
    return this.registry.snapshot();
  }

  cliSnapshot(): SDKArtifactInfo[] {
    return this.registry.snapshot();
  }

  async useExternalSnapshot(
    artifacts: readonly SDKArtifactInfo[],
  ): Promise<SDKArtifactInfo[]> {
    const resolved = await this.registry.validateExternalSnapshot(artifacts);
    this.externalSnapshot = new Map(
      resolved.map((entry) => [entry.path, cloneArtifactEntry(entry)]),
    );
    return this.snapshot();
  }

  clearExternalSnapshot(): void {
    this.externalSnapshot = undefined;
  }

  // 【補足】購読を登録し、解除用の関数を返す（呼ぶと購読解除）。
  subscribe(subscriber: ArtifactSnapshotSubscriber): () => void {
    this.subscribers.add(subscriber);
    return () => this.subscribers.delete(subscriber);
  }

  // 【補足】レジストリを復元し、ホスト管理モードでなければ結果を配信する（既定では強制配信）。
  async initialize(
    historicalEvents: readonly unknown[] = [],
    options: { readonly forcePublish?: boolean } = {},
  ): Promise<SDKArtifactInfo[] | null> {
    const snapshot = await this.registry.initialize(historicalEvents);
    if (snapshot === null) return null;
    if (!this.hostRefresh) {
      this.publish(snapshot, options.forcePublish ?? true);
    }
    return snapshot;
  }

  // 【補足】イベントを観測し、変化があれば配信する。ホスト管理モードではホストから一覧を
  // 取り直してから配信する（enqueueRefresh）。present() も同じ流れ。
  async observeEvent(
    event: unknown,
  ): Promise<ArtifactRegistryObservation | null> {
    const observation = await this.registry.observeEvent(event);
    if (observation?.snapshot) {
      if (this.hostRefresh) {
        this.enqueueRefresh(observation);
      } else {
        this.publish(observation.snapshot, false, observation);
      }
    }
    return observation;
  }

  async present(
    paths: readonly string[],
    options: ArtifactPresentationOptions = {},
  ): Promise<ArtifactRegistryObservation> {
    const observation = await this.registry.present(paths, options);
    if (observation.snapshot) {
      if (this.hostRefresh) {
        this.enqueueRefresh(observation);
      } else {
        this.publish(observation.snapshot, false, observation);
      }
    }
    return observation;
  }

  get(pathname: string): ReturnType<ArtifactRegistry['get']> {
    if (this.externalSnapshot) {
      const entry = this.externalSnapshot.get(pathname);
      return entry ? { entry: cloneArtifactEntry(entry) } : undefined;
    }
    return this.registry.get(pathname);
  }

  // 【補足】1 ファイルの再検証。外部スナップショット使用中はそちらを検証・更新し（配信はしない）、
  // そうでなければレジストリに委ね、スナップショットが返れば配信する。
  async revalidate(
    pathname: string,
  ): ReturnType<ArtifactRegistry['revalidate']> {
    if (this.externalSnapshot) {
      const existing = this.externalSnapshot.get(pathname);
      if (!existing) return { status: 'not_registered' };
      try {
        const [refreshed] = await this.registry.validateExternalSnapshot([
          existing,
        ]);
        if (!refreshed) {
          this.externalSnapshot.delete(pathname);
          return { status: 'unavailable', snapshot: this.snapshot() };
        }
        if (sameArtifactInfo(existing, refreshed)) {
          return { status: 'unchanged' };
        }
        this.externalSnapshot.delete(pathname);
        this.externalSnapshot.set(refreshed.path, refreshed);
        return { status: 'changed', snapshot: this.snapshot() };
      } catch {
        this.externalSnapshot.delete(pathname);
        return { status: 'unavailable', snapshot: this.snapshot() };
      }
    }
    const result = await this.registry.revalidate(pathname);
    if ('snapshot' in result) {
      this.publish(result.snapshot);
    }
    return result;
  }

  // 【補足】`void` 演算子で Promise を意図的に待たない（fire-and-forget）ことを明示している。
  private enqueueRefresh(observation: ArtifactRegistryObservation): void {
    void this.queueHostRefresh(observation);
  }

  // 【補足】ホスト取得を refreshChain の末尾につなぐ。前の取得が失敗してもチェーンが
  // 途切れないよう、refreshChain には成功・失敗とも undefined に変換した Promise を入れる。
  private queueHostRefresh(
    observation?: ArtifactRegistryObservation,
  ): Promise<HostRefreshResult> {
    const generation = this.hostRefreshGeneration;
    const p = this.refreshChain.then(() =>
      this.performRefresh(generation, observation),
    );
    this.refreshChain = p.then(
      () => undefined,
      () => undefined,
    );
    return p;
  }

  // 【補足】ホストから一覧を取得 → validateExternalSnapshot() で実ファイル検証 → 外部スナップショット
  // として採用 → 配信、を行う。各 await の後で世代を確認し、途中で設定が変わっていたら結果を捨てる。
  // 失敗時はエラーメッセージから再試行可能な理由（UNAVAILABLE/STALE/READ_FAILED/TIMEOUT や
  // タイムアウト）を判定して retryable を返す。
  private async performRefresh(
    generation: number,
    observation?: ArtifactRegistryObservation,
  ): Promise<HostRefreshResult> {
    const unavailable = { snapshot: null, retryable: false };
    if (!this.hostRefresh || generation !== this.hostRefreshGeneration)
      return unavailable;
    try {
      const artifacts = await this.hostRefresh();
      if (this.hostRefreshGeneration !== generation) return unavailable;
      const resolved = await this.registry.validateExternalSnapshot(artifacts);
      if (this.hostRefreshGeneration !== generation) return unavailable;
      this.externalSnapshot = new Map(
        resolved.map((entry) => [entry.path, cloneArtifactEntry(entry)]),
      );
      this.hostSnapshotAcquired = true;
      this.lastRefreshSucceeded = true;
    } catch (error) {
      if (this.hostRefreshGeneration !== generation) return unavailable;
      this.lastRefreshSucceeded = false;
      const message = error instanceof Error ? error.message : '';
      const reason = message.match(
        /REMOTE_CONTROL_ARTIFACT_(UNAVAILABLE|STALE|READ_FAILED|TIMEOUT)\b/,
      )?.[0];
      const retryable =
        reason !== undefined ||
        /resolve_session_artifacts timed out/.test(message);
      runLogger.debug(
        `[artifacts] Host refresh failed reason=${reason ?? (retryable ? 'timeout' : 'non_retryable')} retained=${this.hostSnapshotAcquired}`,
      );
      // Preserve existing observation delivery for current-turn candidates. This
      // is the last Host directory, never a CLI fallback or fresh authorization.
      // 現在のターンの候補については、従来どおり観測結果を届ける。ここで使うのは Host の
      // 最後のディレクトリであり、CLI の代替ディレクトリや新たに認可したものではない。
      const retained = this.publishableSnapshot();
      if (retained !== null) this.publish(retained, true, observation);
      return { snapshot: null, retryable };
    }
    const publishable = this.publishableSnapshot();
    if (publishable !== null) {
      this.publish(publishable, true, observation);
    }
    return { snapshot: publishable, retryable: false };
  }

  // 【補足】購読者へスナップショットを配信する。force でなければ前回と同じ内容は送らない。
  // 購読者ごとにコピーを渡し、1 つの購読者が例外を投げても他への配信は続ける。
  private publish(
    snapshot: readonly SDKArtifactInfo[],
    force = false,
    observation?: ArtifactRegistryObservation,
  ): void {
    if (
      !force &&
      this.lastPublishedSnapshot !== undefined &&
      sameSnapshot(this.lastPublishedSnapshot, snapshot)
    ) {
      return;
    }
    this.lastPublishedSnapshot = snapshot.map(cloneArtifactEntry);
    for (const subscriber of this.subscribers) {
      try {
        subscriber(snapshot.map(cloneArtifactEntry), observation);
      } catch {
        continue;
      }
    }
  }
}

// 【補足】Config から SessionArtifactRuntime を組み立てるファクトリ。getWorkspace では
// 確定済みワークスペース（getCommittedWorkspace）を毎回読み、作業ディレクトリの切替に追従する。
// 永続化先はセッション状態ストア（persist: false ならメモリのみ【推測】）。
export function createSessionArtifactRuntime(
  config: SessionArtifactRuntimeConfig,
): SessionArtifactRuntime {
  return new SessionArtifactRuntime({
    workingDirectory: config.getWorkingDir(),
    initialWorkspaceRoots: [
      ...config.getWorkspaceContext().getDirectories(),
    ],
    getWorkspace: () => {
      const workspace = getCommittedWorkspace(config);
      return {
        workingDirectory: workspace.cwd,
        initialWorkspaceRoots: workspace.directories,
      };
    },
    persistence: new SessionStateArtifactRegistryPersistence(
      new SessionStateStore({
        projectRoot: config.getSessionArtifactProjectRoot(),
        sessionId: config.getSessionId(),
        persist: config.getSessionPersistence(),
      }),
    ),
  });
}
