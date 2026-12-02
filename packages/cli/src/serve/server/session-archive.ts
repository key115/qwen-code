/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（qwen serve）がセッションのアーカイブ（archive）・
// アーカイブ解除（unarchive）・削除（delete）といった「保守操作（maintenance）」を安全に行うための中核ロジック。
// - SessionArchiveCoordinator: デーモンのプロセス内で、セッション ID 単位の排他ロック/共有ロックを管理する。
//   packages/cli/src/serve/server.ts で 1 つ生成され、ルート（routes/session.ts）や
//   ACP HTTP（acp-http/dispatch.ts）、復元処理（server/session-restore.ts）などで共有される。
// - archiveDaemonSessions / unarchiveDaemonSessions / deleteDaemonSessions: 複数セッションを並列に処理する一括操作。
//   主な呼び出し元は routes/session.ts と acp-http/dispatch.ts。
// - runWithDaemonWriterLease: プロセス間の排他（ディスク上の書き込みリース lease）を取ってから
//   会話記録ファイルを移動・削除し、成功時にスケジュールタスク等の後続処理を行う共通ラッパー。
// - assertSessionLoadable などの assert* 関数は、セッションを読み込み/復元できる状態かを検証するガード。
// つまり「プロセス内の排他（コーディネーター）」と「プロセス間の排他（リース）」の二重ロックで整合性を守っている。
import {
  SessionIdCaseConflictError,
  SessionService,
  SessionTranscriptChangedError,
  SessionWriterUnavailableError,
  type SessionLocation,
} from '@qwen-code/qwen-code-core';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import {
  SessionArchivedError,
  SessionArchivingError,
  SessionConflictError,
  SessionNotArchivedError,
  SessionNotFoundError,
} from '../acp-session-bridge.js';
import {
  LOG_LINE_UNSAFE_RE,
  writeStderrLine,
} from '../../utils/stdioHelpers.js';
import { safeLogValue } from './request-helpers.js';
import { normalizeSessionIdForLookup } from '../../config/session-id.js';
import {
  disableTasksForSessions,
  enableTasksForSessions,
  removeTasksForSessions,
} from '../scheduled-task-session-lifecycle.js';
import {
  acquireWorktreeCleanupLock,
  areWorktreeSidecarsAbsent,
  executeWorktreeCleanup,
  logWorktreeCleanupPreserve,
  preclassifyWorktreeCleanup,
  verifyWorktreeCleanupOwnership,
  withWorktreeArchiveMove,
} from './worktree-orphan-cleanup.js';
import { moveWorktreeSnapshotsWithSession } from './worktree-snapshot-pairs.js';

// 【補足】一括アーカイブの結果。各セッション ID がどの分類になったかを配列で返す
// （archived: 今回アーカイブした / alreadyArchived: 既にアーカイブ済み / resolvedConflicts: active と archived の
// 両方に存在した重複を解消した / notFound: 見つからない / errors: 失敗）。
export interface DaemonArchiveSessionsResult {
  archived: string[];
  alreadyArchived: string[];
  resolvedConflicts: string[];
  notFound: string[];
  errors: Array<{ sessionId: string; error: unknown }>;
}

// 【補足】一括アーカイブ解除の結果。分類の意味は DaemonArchiveSessionsResult と対になっている。
export interface DaemonUnarchiveSessionsResult {
  unarchived: string[];
  alreadyActive: string[];
  resolvedConflicts: string[];
  notFound: string[];
  errors: Array<{ sessionId: string; error: unknown }>;
}

// 【補足】一括削除の結果。こちらの errors はエラーオブジェクトではなくメッセージ文字列を持つ。
export interface DaemonDeleteSessionsResult {
  removed: string[];
  notFound: string[];
  errors: Array<{ sessionId: string; error: string }>;
}

// 【補足】削除処理のどの段階で失敗したか（close: セッションを閉じる / remove: 永続記録の削除 /
// delete: 添付ファイルの削除、およびそれ以外の予期しない例外）。
export type DaemonDeleteErrorPhase = 'close' | 'remove' | 'delete';

// 【補足】デーモンが終了処理中（draining）で、新たな保守操作を受け付けないことを表す例外。
// `override readonly name` は親クラス Error の name プロパティを上書きする宣言（TS の override 修飾子は Java の @Override に相当）。
export class DaemonDrainingError extends Error {
  override readonly name = 'DaemonDrainingError';
  readonly code = 'daemon_draining';

  constructor() {
    super('The daemon is draining and no longer accepts session maintenance.');
  }
}

// 【補足】セッション ID 単位のロックを管理するクラス（プロセス内のみ。ディスク上のロックではない）。
// - exclusive: 排他ロック中の ID 集合。アーカイブ/解除/削除などの状態遷移中を表す。
// - shared: 共有ロックの参照カウント。エクスポートや読み取りなど、遷移と同時に走ってはいけない処理が保持する。
// - sharedDrains: 排他ロック待ちのとき、共有ロックがすべて外れるのを待つための Promise と resolve 関数。
// - maintenanceSealed / activeMaintenance / maintenanceDrain: デーモン停止時に新規受付を止め、
//   実行中の保守操作がすべて終わるのを待つための状態。
// JS はシングルスレッドのイベントループで動くため、await を挟まない同期区間ではこれらの Map/Set を
// 競合なく更新できる（Java のような synchronized は不要）。
export class SessionArchiveCoordinator {
  private readonly exclusive = new Set<string>();
  private readonly shared = new Map<string, number>();
  private readonly sharedDrains = new Map<
    string,
    { promise: Promise<void>; resolve: () => void }
  >();
  private maintenanceSealed = false;
  private activeMaintenance = 0;
  private maintenanceDrain:
    | { promise: Promise<void>; resolve: () => void }
    | undefined;

  // Lock keys are canonicalized like every other session-id lookup: batch
  // delete/archive/unarchive lock raw caller spellings while restore locks
  // the request spelling, and on a case-insensitive filesystem both reach
  // the same transcript file — uncanonicalized keys would let a differently
  // cased caller id slip past a held guard and unlink it mid-restore.
  //
  // 日本語
  // ロックのキーは他のセッション ID 検索と同じく正規化（canonicalize）する。一括の削除/アーカイブ/解除は
  // 呼び出し側が渡した綴りのままロックし、復元はリクエストの綴りでロックするが、大文字小文字を区別しない
  // ファイルシステムでは両者が同じ会話記録ファイルに到達する。正規化しないと、大文字小文字だけ違う ID の
  // 呼び出しが保持中のガードをすり抜け、復元の途中でファイルを削除（unlink）できてしまう。
  // 【補足】この ID が排他ロック中（状態遷移中）なら SessionArchivingError（HTTP では 409 相当）を投げる。
  assertNotTransitioning(sessionId: string): void {
    if (this.exclusive.has(normalizeSessionIdForLookup(sessionId))) {
      throw new SessionArchivingError(sessionId);
    }
  }

  // 【補足】複数 ID をまとめて排他ロックし、fn を実行する。
  // 1. 停止処理中なら DaemonDrainingError。
  // 2. ID を正規化して重複を除く（`[...new Set(...)]` は配列の重複排除の定番イディオム）。
  // 3. どれか 1 つでも遷移中または共有ロック中なら、待たずに即座に失敗させる（fail-fast）。
  //    全 ID の検査を終えてから一斉にロックを追加するので、途中失敗で一部だけロックが残ることはない。
  // 4. fn の完了後（成功・失敗どちらでも）finally でロックを外し、停止待ちがあれば通知する。
  async runExclusiveMany<T>(
    sessionIds: string[],
    fn: () => Promise<T>,
  ): Promise<T> {
    if (this.maintenanceSealed) {
      throw new DaemonDrainingError();
    }
    const uniqueSessionIds = [
      ...new Set(sessionIds.map(normalizeSessionIdForLookup)),
    ];
    for (const sessionId of uniqueSessionIds) {
      this.assertNotTransitioning(sessionId);
      if ((this.shared.get(sessionId) ?? 0) > 0) {
        throw new SessionArchivingError(sessionId, 'shared');
      }
    }
    for (const sessionId of uniqueSessionIds) {
      this.exclusive.add(sessionId);
    }
    this.activeMaintenance++;
    try {
      return await fn();
    } finally {
      for (const sessionId of uniqueSessionIds) {
        this.exclusive.delete(sessionId);
      }
      this.activeMaintenance--;
      if (this.activeMaintenance === 0) {
        this.maintenanceDrain?.resolve();
        this.maintenanceDrain = undefined;
      }
    }
  }

  // 【補足】runExclusiveMany と違い、共有ロックが残っていても失敗せず、すべて外れるまで待ってから fn を実行する。
  // 先に exclusive に追加するので、待っている間に新しい共有ロックは assertNotTransitioning で拒否され、
  // 待ちが無限に延びない。packages/cli/src/serve/conversations/standalone-session-service.ts から使われる。
  async runExclusiveAfterShared<T>(
    rawSessionId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (this.maintenanceSealed) {
      throw new DaemonDrainingError();
    }
    const sessionId = normalizeSessionIdForLookup(rawSessionId);
    this.assertNotTransitioning(sessionId);
    this.exclusive.add(sessionId);
    this.activeMaintenance++;
    try {
      const sharedCount = this.shared.get(sessionId) ?? 0;
      if (sharedCount > 0) {
        let drain = this.sharedDrains.get(sessionId);
        if (!drain) {
          // 【補足】`let resolve!: () => void;` の `!` は「確定代入アサーション」。Promise のコンストラクタ内で
          // 同期的に代入されることをコンパイラに伝える。外部から resolve を呼べる Promise（deferred）を作る定番パターン。
          let resolve!: () => void;
          const promise = new Promise<void>((done) => {
            resolve = done;
          });
          drain = { promise, resolve };
          this.sharedDrains.set(sessionId, drain);
        }
        await drain.promise;
      }
      return await fn();
    } finally {
      this.sharedDrains.delete(sessionId);
      this.exclusive.delete(sessionId);
      this.activeMaintenance--;
      if (this.activeMaintenance === 0) {
        this.maintenanceDrain?.resolve();
        this.maintenanceDrain = undefined;
      }
    }
  }

  // 【補足】デーモン停止時に呼ばれる（packages/cli/src/serve/server.ts の app drain 処理）。
  // 以後の保守操作の受付を封印（seal）し、実行中の保守操作がすべて終わったら解決する Promise を返す。
  sealMaintenanceAndWait(): Promise<void> {
    this.maintenanceSealed = true;
    if (this.activeMaintenance === 0) {
      return Promise.resolve();
    }
    if (!this.maintenanceDrain) {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      this.maintenanceDrain = { promise, resolve };
    }
    return this.maintenanceDrain.promise;
  }

  // 【補足】複数 ID の共有ロックを取って fn を実行する。状態遷移中（排他ロック中）の ID があれば失敗する。
  // 例: routes/session.ts のエクスポート処理が、エクスポート中にアーカイブされないようにこれで囲む。
  // 解放時に参照カウントが 0 になったら、待っている runExclusiveAfterShared を起こす。
  async runSharedMany<T>(
    sessionIds: string[],
    fn: () => Promise<T>,
  ): Promise<T> {
    if (this.maintenanceSealed) {
      throw new DaemonDrainingError();
    }
    const uniqueSessionIds = [
      ...new Set(sessionIds.map(normalizeSessionIdForLookup)),
    ];
    for (const sessionId of uniqueSessionIds) {
      this.assertNotTransitioning(sessionId);
    }
    for (const sessionId of uniqueSessionIds) {
      this.shared.set(sessionId, (this.shared.get(sessionId) ?? 0) + 1);
    }
    this.activeMaintenance++;
    try {
      return await fn();
    } finally {
      for (const sessionId of uniqueSessionIds) {
        const count = (this.shared.get(sessionId) ?? 1) - 1;
        if (count <= 0) {
          this.shared.delete(sessionId);
          this.sharedDrains.get(sessionId)?.resolve();
          this.sharedDrains.delete(sessionId);
        } else {
          this.shared.set(sessionId, count);
        }
      }
      this.activeMaintenance--;
      if (this.activeMaintenance === 0) {
        this.maintenanceDrain?.resolve();
        this.maintenanceDrain = undefined;
      }
    }
  }
}

// 【補足】リース付きで行う保守操作の種別。ログ出力やスケジュールタスク更新の分岐に使う。
type DaemonMaintenanceAction = 'delete' | 'archive' | 'unarchive';

// 【補足】runWithDaemonWriterLease の戻り値。
// - value: 変更処理が返した値（'archived' / 'notFound' など）
// - mutationApplied: ディスク上の変更が実際に適用されたか（例外が出ても適用済みの場合がある）
// - error: 処理全体の失敗理由 / maintenanceError: 変更後の後続処理（スケジュールタスク更新等）の失敗
interface LeaseMutationResult<T> {
  value?: T;
  mutationApplied: boolean;
  error?: unknown;
  maintenanceError?: unknown;
}

// 【補足】書き込みリースを取得して mutate（会話記録の移動・削除）を実行し、後続処理とリース解放まで面倒を見る共通関数。
// 処理の流れ:
// 1. まず通常の書き込みリース（acquireSessionWriterLease）を試す。他プロセスが書き込み中などで
//    取れない（SessionWriterUnavailableError / SessionTranscriptChangedError）場合は、
//    封印済み管理対象向けの保守リース、それも無ければ `.maintenance` 用の保守リースにフォールバックする。
//    それでも失敗したら変更を行わずにエラーを返す（例外は投げずに結果オブジェクトで返す）。
// 2. mutate を実行。リースの所有確認用コールバック 2 つを渡し、書き込み直前に検証させる。
//    mutate が例外を投げても、ファイルの状態を見直して実際には適用済みかどうか（mutationAppliedAfterError）を判定する。
// 3. 適用済み、または reconcileValues に含まれる値（例: 'alreadyArchived'）なら afterMutationApplied
//    （スケジュールタスクの有効/無効化など）を実行する。前回途中で失敗した後続処理をやり直すため。
// 4. 最後にリースを解放する。解放失敗は最優先のエラーとして返す。
// ジェネリクス `<T>` は Java と同様に、value の型を呼び出し側が決められるようにするためのもの。
async function runWithDaemonWriterLease<T>(params: {
  action: DaemonMaintenanceAction;
  sessionId: string;
  service: SessionService;
  mutate: (
    assertOwnedAndUnchanged: () => Promise<void>,
    assertCleanupOwned: () => void,
  ) => Promise<{ value: T; mutationApplied: boolean }>;
  mutationAppliedAfterError: () => Promise<boolean>;
  afterMutationApplied: () => Promise<void>;
  reconcileValues?: readonly T[];
}): Promise<LeaseMutationResult<T>> {
  const {
    action,
    sessionId,
    service,
    mutate,
    mutationAppliedAfterError,
    afterMutationApplied,
    reconcileValues = [],
  } = params;
  // 【補足】`let lease;` は型注釈なしの宣言。後続の代入から型が推論される（制御フロー解析）。
  let lease;
  try {
    const leaseOptions = {
      processKind: 'daemon' as const,
      reclaimPolicy: 'never' as const,
      takeoverPolicy: 'certified' as const,
    };
    try {
      lease = await service.acquireSessionWriterLease(sessionId, leaseOptions);
    } catch (error) {
      if (
        !(error instanceof SessionWriterUnavailableError) &&
        !(error instanceof SessionTranscriptChangedError)
      ) {
        throw error;
      }
      lease =
        (await service.acquireSealedManagedMaintenanceLease(sessionId)) ??
        (await service.acquireSessionMaintenanceLease(sessionId, leaseOptions));
    }
  } catch (error) {
    return { mutationApplied: false, error };
  }

  let value: T | undefined;
  let mutationApplied = false;
  let mutationError: unknown;
  try {
    const mutation = await mutate(
      () => lease.assertOwnedAndUnchanged(),
      () => lease.assertCleanupOwned(),
    );
    value = mutation.value;
    mutationApplied = mutation.mutationApplied;
  } catch (error) {
    mutationError = error;
    try {
      mutationApplied = await mutationAppliedAfterError();
    } catch {
      mutationApplied = false;
    }
  }

  // 【補足】後続処理の失敗はログに残すが、変更自体は成功しているので error ではなく maintenanceError として分けて返す。
  let maintenanceError: unknown;
  if (
    mutationApplied ||
    (value !== undefined && reconcileValues.includes(value))
  ) {
    try {
      await afterMutationApplied();
    } catch (error) {
      maintenanceError = error;
      logSessionArchiveWarning(
        `scheduled task lifecycle update failed action=${action} workspace=${safeLogValue(
          service.getProjectRoot(),
        )} session=${safeLogValue(sessionId)} error=${safeLogValue(
          errorMessage(error),
        )}`,
      );
    }
  }

  let releaseError: unknown;
  try {
    await lease.release();
  } catch (error) {
    releaseError = error;
  }

  // 【補足】リース解放に失敗した場合はロック状態が不明になるため、これを主エラーとして返す。
  // 変更処理のエラーも出ていた場合はログにだけ残す。
  if (releaseError !== undefined) {
    logMaintenanceLeaseReleaseFailure({
      action,
      workspace: service.getProjectRoot(),
      sessionId,
      error: releaseError,
      mutationApplied,
    });
    if (mutationError !== undefined) {
      logSessionArchiveWarning(
        `session maintenance mutation also failed action=${action} workspace=${safeLogValue(
          service.getProjectRoot(),
        )} session=${safeLogValue(sessionId)} error=${safeLogValue(
          errorMessage(mutationError),
        )}`,
      );
    }
    return { mutationApplied, error: releaseError, maintenanceError };
  }
  if (mutationError !== undefined) {
    return { mutationApplied, error: mutationError, maintenanceError };
  }
  return { value, mutationApplied, maintenanceError };
}

// 【補足】リース解放失敗をログ出力する。例外オブジェクトに errorKind（文字列）があればそれを使い、無ければ 'unknown'。
// `typeof ... === 'object' && ... !== null` は unknown 型を安全に絞り込む型ガードの書き方。
function logMaintenanceLeaseReleaseFailure(params: {
  action: DaemonMaintenanceAction;
  workspace: string;
  sessionId: string;
  error: unknown;
  mutationApplied: boolean;
}): void {
  const errorKind =
    typeof params.error === 'object' &&
    params.error !== null &&
    typeof (params.error as { errorKind?: unknown }).errorKind === 'string'
      ? (params.error as { errorKind: string }).errorKind
      : 'unknown';
  logSessionArchiveWarning(
    `session maintenance lease release failed action=${params.action} workspace=${safeLogValue(
      params.workspace,
    )} session=${safeLogValue(params.sessionId)} errorKind=${safeLogValue(
      errorKind,
    )} mutationApplied=${params.mutationApplied}`,
  );
}

// 【補足】セッションの所在を判定する: 'active' / 'archived' / 'conflict'（両方に存在）/ undefined（無し）。
// 保守用の判定（getMaintainableSessionLocation）を使うので、空や破損したファイルも「存在する」と数える。
async function classifySessionLocation(
  service: SessionService,
  sessionId: string,
): Promise<SessionLocation> {
  return service.getMaintainableSessionLocation(sessionId);
}

// 【補足】active と archived の両方に同じセッションがある場合のエラー。resolveConflicts: true で再試行すれば
// 片方に統一できる旨をメッセージで案内する。
function sessionLocationError(sessionId: string): SessionConflictError {
  const error = new SessionConflictError(sessionId);
  error.message = `Session "${sessionId}" exists in both active and archived directories. Retry with resolveConflicts: true to keep one copy.`;
  return error;
}

// 【補足】保守操作に連動してスケジュールタスク（定期実行タスク）を更新する。
// archive → そのセッションのタスクを無効化、unarchive → 再有効化（現在時刻を基準に次回実行を計算）、
// delete → タスクを削除。実体は packages/cli/src/serve/scheduled-task-session-lifecycle.ts。
function updateScheduledTaskForMaintenance(
  service: SessionService,
  sessionId: string,
  action: DaemonMaintenanceAction,
  assertCanMutate?: () => void,
): Promise<void> {
  if (action === 'archive') {
    return disableTasksForSessions(service.getProjectRoot(), [sessionId], {
      assertCanCommit: assertCanMutate,
    });
  }
  if (action === 'unarchive') {
    return enableTasksForSessions(
      service.getProjectRoot(),
      [sessionId],
      Date.now(),
      { assertCanCommit: assertCanMutate },
    );
  }
  return removeTasksForSessions(service.getProjectRoot(), [sessionId], {
    assertCanCommit: assertCanMutate,
  });
}

// 【補足】アーカイブ/解除の後続処理。worktree スナップショットの移動とスケジュールタスク更新の
// 2 つを、片方が失敗してももう片方を試すように独立して実行する。
// エラーが 1 件ならそのまま、複数なら AggregateError（複数エラーを束ねる標準の例外）にまとめて投げる。
async function reconcileSessionArchiveState(params: {
  service: SessionService;
  sessionId: string;
  action: 'archive' | 'unarchive';
  assertCanMutate?: () => void;
  isSessionLive?: (sessionId: string) => boolean;
}): Promise<void> {
  const { service, sessionId, action, assertCanMutate, isSessionLive } = params;
  const errors: unknown[] = [];
  try {
    assertCanMutate?.();
    await moveWorktreeSnapshotsWithSession(
      service,
      sessionId,
      action === 'archive' ? 'archived' : 'active',
      isSessionLive,
      service.getWorktreeRoot?.(),
    );
  } catch (error) {
    errors.push(error);
  }
  try {
    assertCanMutate?.();
    await updateScheduledTaskForMaintenance(
      service,
      sessionId,
      action,
      assertCanMutate,
    );
  } catch (error) {
    errors.push(error);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new AggregateError(
      errors,
      `Session ${action} follow-up maintenance failed: ${errors
        .map(errorMessage)
        .join('; ')}`,
    );
  }
}

// 【補足】1 セッション分の削除結果。kind で判別できるユニオン型（判別可能ユニオン discriminated union）。
// Java の sealed interface + record に近い。`& { maintenanceError?: unknown }` で全分岐に共通項目を足している。
type DeleteOneResult = (
  | {
      kind: 'removed';
      mutationApplied: boolean;
    }
  | {
      kind: 'notFound';
      mutationApplied: boolean;
    }
  | {
      kind: 'error';
      error: unknown;
      mutationApplied: boolean;
    }
) & { maintenanceError?: unknown };

// 【補足】書き込みリースを取ったうえでセッションの永続記録を削除する。
// - 最初の所在確認で見つからなければ、削除は不要だが残っているかもしれないスケジュールタスクだけ掃除して notFound を返す。
// - 見つかればリース内でもう一度所在を確認（ロック取得までの間に消えている可能性があるため）してから削除する。
// - 例外後に「ファイルがもう無い」なら削除は適用済みとみなす（mutationAppliedAfterError）。
async function deletePersistedSessionWithLease(
  service: SessionService,
  sessionId: string,
  assertCanMutate?: () => void,
): Promise<DeleteOneResult> {
  const initialLocation = await classifySessionLocation(service, sessionId);
  if (initialLocation === undefined) {
    let maintenanceError: unknown;
    try {
      assertCanMutate?.();
      await updateScheduledTaskForMaintenance(
        service,
        sessionId,
        'delete',
        assertCanMutate,
      );
    } catch (error) {
      maintenanceError = error;
      logSessionArchiveWarning(
        `scheduled task lifecycle update failed action=delete workspace=${safeLogValue(
          service.getProjectRoot(),
        )} session=${safeLogValue(sessionId)} error=${safeLogValue(
          errorMessage(error),
        )}`,
      );
    }
    return {
      kind: 'notFound',
      mutationApplied: false,
      maintenanceError,
    };
  }

  const mutation = await runWithDaemonWriterLease({
    action: 'delete',
    sessionId,
    service,
    mutate: async (assertOwnedAndUnchanged, assertCleanupOwned) => {
      const lockedLocation = await classifySessionLocation(service, sessionId);
      if (lockedLocation === undefined) {
        return {
          value: 'notFound' as const,
          mutationApplied: false,
        };
      }
      const removed = await service.removeSession(sessionId, {
        assertStorageUnchanged: assertOwnedAndUnchanged,
        assertCanMutate,
        assertCleanupOwned,
      });
      return {
        value: removed ? ('removed' as const) : ('notFound' as const),
        mutationApplied: removed,
      };
    },
    mutationAppliedAfterError: async () =>
      (await classifySessionLocation(service, sessionId)) === undefined,
    afterMutationApplied: async () => {
      assertCanMutate?.();
      await updateScheduledTaskForMaintenance(
        service,
        sessionId,
        'delete',
        assertCanMutate,
      );
    },
  });
  if (mutation.error !== undefined) {
    return {
      kind: 'error',
      error: mutation.error,
      mutationApplied: mutation.mutationApplied,
      maintenanceError: mutation.maintenanceError,
    };
  }
  return {
    kind: mutation.value ?? 'notFound',
    mutationApplied: mutation.mutationApplied,
    maintenanceError: mutation.maintenanceError,
  };
}

// 【補足】セッションがブリッジ上で「稼働中」と見なせるかを判定する。worktree の後始末で、
// まだ使われているチェックアウトを誤って消さないための保守的な判定。
// - 登録待ちを含めて存在すれば true。
// - getSessionSummary を持たないブリッジは判定できないので true（安全側）。
// - 正規化した ID と元の ID の両方で問い合わせ、純粋な not-found のときだけ false。
//   'session_closing'（閉じている途中）や他の例外は稼働中扱い。
// 引数型の Partial<Pick<...>> は「AcpSessionBridge から 2 メソッドだけを取り出し、さらに省略可能にした型」。
export function sessionLiveOnBridge(
  bridge: Partial<
    Pick<
      AcpSessionBridge,
      'getSessionSummary' | 'hasSessionOrPendingRegistration'
    >
  >,
  candidate: string,
): boolean {
  if (bridge.hasSessionOrPendingRegistration?.(candidate)) {
    return true;
  }
  if (!bridge.getSessionSummary) return true;
  const normalized = normalizeSessionIdForLookup(candidate);
  const ids = normalized === candidate ? [candidate] : [normalized, candidate];
  for (const id of ids) {
    try {
      bridge.getSessionSummary(id);
      return true;
    } catch (error) {
      if (
        !isSessionNotFoundError(error) ||
        (error as SessionNotFoundError).code === 'session_closing'
      ) {
        return true;
      }
    }
  }
  return false;
}

// 【補足】複数セッションを一括削除する（routes/session.ts の削除 API、acp-http/dispatch.ts から呼ばれる）。各セッションを Promise.all で並列に処理する。
// 1 セッションあたりの流れ:
// 1. ブリッジで稼働中のセッションを閉じる（forDeletion: true）。純粋な not-found なら既に閉じているので続行。
// 2. リース付きで永続記録を削除（deletePersistedSessionWithLease）。
// 3. 添付ファイル（attachments）を削除。
// 4. coordinatorLockHeld でなければ、コーディネーターの排他ロックと worktree の後始末で全体を包む。
// coordinatorLockHeld = true は、呼び出し元が既に外側でロックを保持していることを示す。
// DaemonDrainingError だけは個別結果にせず全体の失敗として投げ直す。
export async function deleteDaemonSessions(params: {
  sessionIds: string[];
  service: SessionService;
  bridge: Pick<AcpSessionBridge, 'closeSession' | 'deleteSessionAttachments'> &
    Partial<Pick<AcpSessionBridge, 'getSessionSummary'>>;
  coordinator: SessionArchiveCoordinator;
  coordinatorLockHeld?: boolean;
  assertCanMutate?: () => void;
  runtimeWorkspaceCwd?: string;
  onError?: (entry: {
    phase: DaemonDeleteErrorPhase;
    sessionId: string;
    error: string;
  }) => void;
}): Promise<DaemonDeleteSessionsResult> {
  const {
    sessionIds,
    service,
    bridge,
    coordinator,
    coordinatorLockHeld = false,
    assertCanMutate,
    runtimeWorkspaceCwd,
    onError,
  } = params;
  const uniqueSessionIds = [
    ...new Set(sessionIds.map(normalizeSessionIdForLookup)),
  ];
  if (!coordinatorLockHeld) {
    for (const sessionId of uniqueSessionIds) {
      coordinator.assertNotTransitioning(sessionId);
    }
  }
  // Whether a superseded session that still names a checkout is running
  // on this runtime's bridge. Only a genuine not-found counts as gone; any
  // other answer, a `session_closing` refusal included, or a bridge
  // without the query counts as live, so the checkout is kept.
  //
  // 日本語
  // 置き換えられた（superseded）セッションがまだチェックアウト（worktree）を指している場合に、
  // それがこのランタイムのブリッジ上で稼働中かどうかを判定する。純粋な not-found のみを「消えた」とみなし、
  // それ以外の応答（`session_closing` による拒否を含む）や、この問い合わせを持たないブリッジは稼働中として扱い、
  // チェックアウトを残す。
  const isSessionLive = (candidate: string): boolean =>
    sessionLiveOnBridge(bridge, candidate);
  // Ownership-verified worktree cleanup (#11024): classify before the
  // record deletion (the deletion destroys the sidecar), execute only
  // after a confirmed removal, all under the worktree ownership lock so
  // no restore or reset can interleave. Only the caller-locked path is
  // armed: with `coordinatorLockHeld` an outer batch lock is already
  // held, taking the worktree lock there would invert the
  // worktree→coordinator order restores and resets follow — and
  // internal-runtime sessions never own Part 4A worktrees.
  //
  // 日本語
  // 所有権を検証したうえでの worktree 後始末（#11024）: 記録の削除前に分類し（削除するとサイドカー
  // sidecar ファイルが消えるため）、削除が確認できた後にだけ実行する。すべて worktree 所有権ロックの下で行い、
  // 復元やリセットが割り込めないようにする。この処理が有効なのは呼び出し側がロックを取る経路だけである。
  // `coordinatorLockHeld` の場合は外側の一括ロックを既に保持しており、そこで worktree ロックを取ると、
  // 復元やリセットが守る「worktree → coordinator」の取得順序が逆転してしまう（デッドロックの原因）。
  // また内部ランタイムのセッションが Part 4A の worktree を所有することはない。
  const runWithWorktreeCleanup = async (
    sessionId: string,
    mutateSession: () => Promise<DeleteOneResult>,
  ): Promise<DeleteOneResult> => {
    // Fast path for sessions with no worktree sidecar at either
    // location: nothing to classify, so go straight to the coordinator
    // without awaiting. Keeping the coordinator call on the task's
    // synchronous prefix preserves the pre-cleanup batch scheduling —
    // an awaited pre-read here reshuffles which sibling reaches
    // `runExclusiveMany` first and made the gate-race test
    // non-deterministic (#11024).
    //
    // 日本語
    // どちらの場所にも worktree サイドカーが無いセッション向けの高速経路: 分類すべきものが無いので、
    // await せずにそのままコーディネーターへ進む。コーディネーター呼び出しをタスクの同期的な前半部分に
    // 置くことで、後始末導入前の一括処理のスケジューリング順序を保つ。ここで await する事前読み込みを入れると、
    // どの兄弟タスクが先に `runExclusiveMany` に到達するかが入れ替わり、ゲート競合のテストが非決定的になった（#11024）。
    // 【補足】Promise.all で並列実行される各タスクは、最初の await までは同期的に順番どおり実行される、という
    // JS のイベントループの性質を利用している。
    if (areWorktreeSidecarsAbsent(service, sessionId)) {
      return coordinator.runExclusiveMany([sessionId], mutateSession);
    }
    // 【補足】サイドカーがある場合: 削除前に後始末計画を作り、worktree ロックを取ってから所有権を確認する。
    // 所有権が確認できない場合も削除自体は行うが、worktree は残す（ログに理由を記録）。
    // 削除が 'removed' になった場合にだけ worktree を実際に削除し、その失敗はログのみで結果には影響させない。
    const cleanupPlan = await preclassifyWorktreeCleanup(
      service,
      sessionId,
      runtimeWorkspaceCwd,
      { worktreeRoot: service.getWorktreeRoot?.() },
    );
    if (!cleanupPlan) {
      return coordinator.runExclusiveMany([sessionId], mutateSession);
    }
    const releaseCleanupLock = await acquireWorktreeCleanupLock(cleanupPlan);
    try {
      const ownership = await verifyWorktreeCleanupOwnership(
        cleanupPlan,
        isSessionLive,
      );
      if (!ownership.ok) {
        logWorktreeCleanupPreserve(sessionId, ownership.reason);
      }
      const result = await coordinator.runExclusiveMany(
        [sessionId],
        mutateSession,
      );
      if (ownership.ok && result.kind === 'removed') {
        try {
          assertCanMutate?.();
          await executeWorktreeCleanup(cleanupPlan);
        } catch (error) {
          logWorktreeCleanupPreserve(
            sessionId,
            `cleanup execution failed: ${errorMessage(error)}`,
          );
        }
      }
      return result;
    } finally {
      releaseCleanupLock();
    }
  };
  const results = await Promise.all(
    uniqueSessionIds.map(async (sessionId) => {
      try {
        const mutateSession = async () => {
          assertCanMutate?.();
          const removePersistedSession = async () => {
            const result = await deletePersistedSessionWithLease(
              service,
              sessionId,
              assertCanMutate,
            );
            if (result.kind === 'error') {
              onError?.({
                phase: 'remove',
                sessionId,
                error: errorMessage(result.error),
              });
              return result;
            }
            try {
              if (assertCanMutate) {
                await bridge.deleteSessionAttachments(sessionId, {
                  assertCanCommit: assertCanMutate,
                });
              } else {
                await bridge.deleteSessionAttachments(sessionId);
              }
              return result;
            } catch (error) {
              onError?.({
                phase: 'delete',
                sessionId,
                error: errorMessage(error),
              });
              return {
                kind: 'error' as const,
                error,
                mutationApplied: result.mutationApplied,
                maintenanceError: result.maintenanceError,
              };
            }
          };
          try {
            await bridge.closeSession(sessionId, undefined, {
              forDeletion: true,
            });
          } catch (error) {
            // A 'session_closing' refusal means a bridge-internal
            // auto-close (last-detach, idle reaper) is in flight — the
            // child may still hold the checkout as its cwd, so the
            // record must NOT fold into a removal that would arm the
            // destructive cleanup. Only a genuine not-found folds.
            //
            // 日本語
            // 'session_closing' による拒否は、ブリッジ内部の自動クローズ（最後の接続が切れた / アイドル回収）が
            // 進行中であることを意味する。子プロセスがまだチェックアウトをカレントディレクトリ（cwd）として
            // 保持している可能性があるので、この記録を「削除」に含めて破壊的な後始末を起動してはならない。
            // 純粋な not-found の場合だけ削除扱いに含める。
            if (
              isSessionNotFoundError(error) &&
              (error as SessionNotFoundError).code !== 'session_closing'
            ) {
              return await removePersistedSession();
            }
            onError?.({
              phase: 'close',
              sessionId,
              error: errorMessage(error),
            });
            return {
              kind: 'error' as const,
              error,
              mutationApplied: false,
            };
          }

          return await removePersistedSession();
        };
        return await (coordinatorLockHeld
          ? mutateSession()
          : runWithWorktreeCleanup(sessionId, mutateSession));
      } catch (error) {
        if (error instanceof DaemonDrainingError) {
          throw error;
        }
        onError?.({
          phase: 'delete',
          sessionId,
          error: errorMessage(error),
        });
        return {
          kind: 'error' as const,
          error,
          mutationApplied: false,
        };
      }
    }),
  );

  // 【補足】並列処理の結果を、入力 ID の順序どおりに removed / notFound / errors へ振り分ける。
  // Promise.all は入力と同じ順で結果を返すので、インデックスで対応付けられる。
  // 後続処理の失敗（maintenanceError）は、削除自体が成功していても errors に追加で記録する。
  const removed: string[] = [];
  const notFound: string[] = [];
  const errors: Array<{ sessionId: string; error: string }> = [];
  for (let i = 0; i < results.length; i++) {
    const sessionId = uniqueSessionIds[i]!;
    const result = results[i]!;
    if (result.kind === 'removed') {
      removed.push(sessionId);
    } else if (result.kind === 'notFound') {
      notFound.push(sessionId);
    } else {
      errors.push({ sessionId, error: errorMessage(result.error) });
    }
    if (result.maintenanceError !== undefined) {
      errors.push({
        sessionId,
        error: 'Scheduled task lifecycle update failed.',
      });
    }
  }

  return { removed, notFound, errors };
}

// 【補足】孤児（orphan）セッションの後始末。どのクライアントも接続していない（アタッチ数 0）場合だけ
// セッションを強制終了（killSession）し、永続記録と添付ファイルも削除する。
// packages/cli/src/serve/server.ts の cleanupSession() などから呼ばれる。
// 戻り値: 削除した場合 true、まだ誰かが使っていて残した場合 false。
export async function deleteDaemonSessionIfOrphan(params: {
  sessionId: string;
  service: SessionService;
  bridge: Pick<
    AcpSessionBridge,
    | 'deleteSessionAttachments'
    | 'getSessionSummary'
    | 'killSession'
    | 'markSessionCatalogChanged'
  >;
  coordinator: SessionArchiveCoordinator;
}): Promise<boolean> {
  const { sessionId, service, bridge, coordinator } = params;
  coordinator.assertNotTransitioning(sessionId);
  const result = await coordinator.runExclusiveMany([sessionId], async () => {
    let killed = false;
    try {
      killed = await bridge.killSession(sessionId, {
        requireZeroAttaches: true,
      });
    } catch (error) {
      if (!isSessionNotFoundError(error)) throw error;
      killed = true;
    }
    // 【補足】kill できなかった（接続が残っている）場合、セッションがまだ存在すれば何もしない（undefined を返す）。
    if (!killed) {
      try {
        bridge.getSessionSummary(sessionId);
        return undefined;
      } catch (error) {
        if (!isSessionNotFoundError(error)) throw error;
      }
    }
    const removal = await deletePersistedSessionWithLease(service, sessionId);
    if (removal.kind !== 'error') {
      // Mirror deleteDaemonSessions: a reaped orphan is never looked up
      // again, and close() on a persistent store deletes nothing — without
      // this the attachment bytes leak from both storage roots.
      //
      // 日本語
      // deleteDaemonSessions と同じ扱いにする: 回収された孤児セッションは二度と検索されず、
      // 永続ストアに対する close() は何も削除しない。これが無いと、両方のストレージルートから添付ファイルのデータが漏れ残る。
      await bridge.deleteSessionAttachments(sessionId);
    }
    return removal;
  });
  if (result === undefined) {
    return false;
  }
  if (result.kind === 'error') {
    throw result.error;
  }
  // The persisted removal succeeded. A live removal already advanced the
  // catalog revision through the lifecycle choke point; this conservative
  // extra mark covers the never-live orphan case and is protocol-permitted.
  //
  // 日本語
  // 永続記録の削除は成功した。稼働中だったセッションの削除なら、ライフサイクルの共通処理（choke point）で
  // 既にカタログのリビジョンが進んでいる。この控えめな追加の変更通知は、一度も稼働しなかった孤児のケースを
  // カバーするためのもので、プロトコル上も許容されている。
  // 【補足】markSessionCatalogChanged() により、セッション一覧を購読しているクライアントへ変更が伝わる【推測】。
  bridge.markSessionCatalogChanged();
  return true;
}

// 【補足】セッションを「読み込み（ロード）」できる状態かを検証し、所在を返す（routes/session.ts から使用）。
// - アーカイブ済みなら SessionArchivedError（先に解除が必要）。
// - conflict の場合、allowActiveConflict が true で、かつそれが「大文字小文字だけ違う ID の衝突」で
//   要求した ID 自体が候補と一致するなら 'active' として許可する。それ以外は SessionConflictError。
// - 見つからない場合は undefined を返す（例外にはしない）。
export async function assertSessionLoadable(
  workspaceCwd: string,
  sessionId: string,
  runtimeBaseDir?: string,
  options: { allowActiveConflict?: boolean; worktreeRoot?: string } = {},
): Promise<SessionLocation> {
  const service = new SessionService(workspaceCwd, {
    runtimeBaseDir,
    ...(options.worktreeRoot !== undefined
      ? { worktreeRoot: options.worktreeRoot }
      : {}),
  });
  const location = await service.getSessionLocation(sessionId);
  if (location === 'archived') {
    throw new SessionArchivedError(sessionId);
  }
  if (location === 'conflict') {
    if (options.allowActiveConflict) {
      try {
        await service.findSessionIdIgnoringCase(sessionId);
      } catch (error) {
        if (
          error instanceof SessionIdCaseConflictError &&
          error.reason === 'case_conflict' &&
          error.candidateSessionId === sessionId
        ) {
          return 'active';
        }
        if (!(error instanceof SessionIdCaseConflictError)) throw error;
      }
    }
    throw new SessionConflictError(sessionId);
  }
  return location;
}

// 【補足】復元（restore）用に、大文字小文字を無視してセッション ID を実際のファイル名の綴りに解決する。
// 綴り違いで複数候補がある場合、要求 ID と完全一致する候補があればそれを使い、無ければ conflict 扱い。
export async function resolveSessionIdForRestore(
  service: SessionService,
  sessionId: string,
): Promise<string | undefined> {
  try {
    return await service.findSessionIdIgnoringCase(sessionId);
  } catch (error) {
    if (error instanceof SessionIdCaseConflictError) {
      if (error.candidateSessionId === sessionId) return sessionId;
      throw new SessionConflictError(sessionId);
    }
    throw error;
  }
}

// 【補足】復元できる状態かを検証する（session-restore.ts / acp-http/dispatch.ts から使用）。
// sessionId は解決済みの ID、requestedSessionId はリクエストに書かれていた ID。
// conflict でも両者が一致していれば（要求どおりの綴りが存在すれば）'active' として許可する。
export async function assertSessionRestorable(
  workspaceCwd: string,
  sessionId: string,
  requestedSessionId: string,
  runtimeBaseDir?: string,
  worktreeRoot?: string,
): Promise<SessionLocation> {
  const location = await new SessionService(workspaceCwd, {
    runtimeBaseDir,
    ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
  }).getSessionLocation(sessionId);
  if (location === 'archived') {
    throw new SessionArchivedError(sessionId);
  }
  if (location === 'conflict') {
    if (sessionId !== requestedSessionId) {
      throw new SessionConflictError(requestedSessionId);
    }
    return 'active';
  }
  return location;
}

// 【補足】アーカイブ済みであることを確認する（アーカイブ済みセッション向け API の前提チェック）。
// active なら SessionNotArchivedError、conflict なら SessionConflictError、無ければ SessionNotFoundError。
export async function assertSessionArchived(
  workspaceCwd: string,
  sessionId: string,
  runtimeBaseDir?: string,
  worktreeRoot?: string,
): Promise<void> {
  const location = await new SessionService(workspaceCwd, {
    runtimeBaseDir,
    ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
  }).getSessionLocation(sessionId);
  if (location === 'active') {
    throw new SessionNotArchivedError(sessionId);
  }
  if (location === 'conflict') {
    throw new SessionConflictError(sessionId);
  }
  if (location === undefined) {
    throw new SessionNotFoundError(sessionId);
  }
}

// 【補足】instanceof に加えて name でも判定するのは、別のモジュールインスタンス（バンドル重複など）から来た
// 同名クラスの例外も拾うため【推測】。
function isSessionNotFoundError(err: unknown): boolean {
  return (
    err instanceof SessionNotFoundError ||
    (err instanceof Error && err.name === 'SessionNotFoundError')
  );
}

// 【補足】一括アーカイブ/解除の結果を 1 行のログとして標準エラー出力へ書く（運用時の調査用）。
// ID はすべて safeLogValue で無害化してからログに載せる。
function logSessionArchiveResult(
  action: 'archive' | 'unarchive',
  result: {
    requested: string[];
    changed: string[];
    already: string[];
    notFound: string[];
    errors: Array<{ sessionId: string; error: unknown }>;
  },
): void {
  const changedLabel = action === 'archive' ? 'archived' : 'unarchived';
  const alreadyLabel =
    action === 'archive' ? 'alreadyArchived' : 'alreadyActive';
  const details = [
    `requested=${result.requested.length} requestedIds=${formatSessionIds(result.requested)}`,
    `${changedLabel}=${result.changed.length} ${changedLabel}Ids=${formatSessionIds(result.changed)}`,
    `${alreadyLabel}=${result.already.length} ${alreadyLabel}Ids=${formatSessionIds(result.already)}`,
    `notFound=${result.notFound.length} notFoundIds=${formatSessionIds(result.notFound)}`,
    `errors=${result.errors.length} errorIds=${formatSessionErrors(result.errors)}`,
  ].join(' ');
  writeStderrLine(`qwen serve: sessions ${action} result ${details}`);
}

function formatSessionIds(sessionIds: string[]): string {
  return `[${sessionIds.map((sessionId) => safeLogValue(sessionId)).join(',')}]`;
}

function formatSessionErrors(
  errors: Array<{ sessionId: string; error: unknown }>,
): string {
  return `[${errors
    .map(
      ({ sessionId, error }) =>
        `${safeLogValue(sessionId)}:${safeLogValue(errorMessage(error))}`,
    )
    .join(',')}]`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// 【補足】ログ出力の共通関数。改行や制御文字（LOG_LINE_UNSAFE_RE）を空白に置き換え、4096 文字で切り詰めることで、
// 外部由来の値によるログ偽装（ログインジェクション）や巨大ログを防ぐ。
export function logSessionArchiveWarning(message: string): void {
  writeStderrLine(`qwen serve: ${sanitizeLogLine(message)}`);
}

function sanitizeLogLine(message: string): string {
  return message.replace(LOG_LINE_UNSAFE_RE, ' ').slice(0, 4096);
}

// 【補足】複数セッションを一括アーカイブする（routes/session.ts、acp-http/dispatch.ts から呼ばれる）。
// 1 セッションあたりの流れ:
// 1. ブリッジで稼働中のセッションを閉じる（requireAgentClose: 保留中の記録書き込みのフラッシュ成功を要求する、
//    requireIdle: 所有ランタイムがアイドルを確認できなければクローズを拒否する）。純粋な not-found 以外の失敗はエラー結果にする。
// 2. 所在を確認（無ければ notFound、conflict かつ resolveConflicts でなければエラー）。
// 3. リース付きで service.archiveSessions() を呼び、会話記録をアーカイブ用ディレクトリへ移動する。
// 4. 成功時（または既にアーカイブ済み時）に worktree スナップショット移動とスケジュールタスク無効化を行う。
// 5. coordinatorLockHeld でなければ worktree のアーカイブ移動ロックとコーディネーターの排他ロックで包む。
export async function archiveDaemonSessions(params: {
  sessionIds: string[];
  service: SessionService;
  bridge: Pick<AcpSessionBridge, 'closeSession'> &
    Partial<Pick<AcpSessionBridge, 'getSessionSummary'>>;
  coordinator: SessionArchiveCoordinator;
  coordinatorLockHeld?: boolean;
  resolveConflicts?: boolean;
  requireIdle?: boolean;
  assertCanMutate?: () => void;
}): Promise<DaemonArchiveSessionsResult> {
  const {
    sessionIds,
    service,
    bridge,
    coordinator,
    coordinatorLockHeld = false,
    resolveConflicts = false,
    requireIdle = false,
    assertCanMutate,
  } = params;
  const uniqueSessionIds = [
    ...new Set(sessionIds.map(normalizeSessionIdForLookup)),
  ];
  if (!coordinatorLockHeld) {
    for (const sessionId of uniqueSessionIds) {
      coordinator.assertNotTransitioning(sessionId);
    }
  }
  const results = await Promise.all(
    uniqueSessionIds.map(async (sessionId) => {
      try {
        const mutateSession = async () => {
          assertCanMutate?.();
          try {
            await bridge.closeSession(sessionId, undefined, {
              requireAgentClose: true,
              requireIdle,
            });
          } catch (error) {
            if (
              !isSessionNotFoundError(error) ||
              (error as SessionNotFoundError).code === 'session_closing'
            ) {
              return {
                kind: 'error' as const,
                error,
                mutationApplied: false,
              };
            }
          }

          const initialLocation = await classifySessionLocation(
            service,
            sessionId,
          );
          if (initialLocation === undefined) {
            return { kind: 'notFound' as const, mutationApplied: false };
          }
          if (initialLocation === 'conflict' && !resolveConflicts) {
            return {
              kind: 'error' as const,
              error: sessionLocationError(sessionId),
              mutationApplied: false,
            };
          }

          // 【補足】ロック取得前の確認（initialLocation）とロック内の再確認（lockedLocation）の二段構え。
          // 前者は無駄なリース取得を避ける高速判定、後者は取得までの間に状態が変わっていないかの確定判定。
          const mutation = await runWithDaemonWriterLease({
            action: 'archive',
            sessionId,
            service,
            mutate: async (assertOwnedAndUnchanged, assertCleanupOwned) => {
              const lockedLocation = await classifySessionLocation(
                service,
                sessionId,
              );
              if (lockedLocation === undefined) {
                return {
                  value: 'notFound' as const,
                  mutationApplied: false,
                };
              }
              if (lockedLocation === 'conflict' && !resolveConflicts) {
                throw sessionLocationError(sessionId);
              }
              const result = await service.archiveSessions([sessionId], {
                resolveConflicts,
                assertStorageUnchanged: assertOwnedAndUnchanged,
                assertCanMutate,
                assertCleanupOwned,
              });
              if (result.errors[0]) throw result.errors[0].error;
              if (result.archived.length > 0) {
                return {
                  value: result.resolvedConflicts.length
                    ? ('resolvedConflict' as const)
                    : ('archived' as const),
                  mutationApplied: true,
                };
              }
              return {
                value:
                  result.alreadyArchived.length > 0
                    ? ('alreadyArchived' as const)
                    : ('notFound' as const),
                mutationApplied: false,
              };
            },
            // 【補足】例外後、ファイルが archived 側にあればアーカイブ自体は適用済みとみなす。
            mutationAppliedAfterError: async () =>
              (await classifySessionLocation(service, sessionId)) ===
              'archived',
            afterMutationApplied: () =>
              reconcileSessionArchiveState({
                service,
                sessionId,
                action: 'archive',
                assertCanMutate,
                isSessionLive:
                  bridge.getSessionSummary !== undefined
                    ? (id) => sessionLiveOnBridge(bridge, id)
                    : undefined,
              }),
            reconcileValues: ['alreadyArchived'],
          });
          if (mutation.error !== undefined) {
            return {
              kind: 'error' as const,
              error: mutation.error,
              mutationApplied: mutation.mutationApplied,
              maintenanceError: mutation.maintenanceError,
            };
          }
          return {
            kind: mutation.value ?? 'notFound',
            mutationApplied: mutation.mutationApplied,
            maintenanceError: mutation.maintenanceError,
          };
        };
        return await (coordinatorLockHeld
          ? mutateSession()
          : withWorktreeArchiveMove(service, sessionId, 'active', () =>
              coordinator.runExclusiveMany([sessionId], mutateSession),
            ));
      } catch (error) {
        if (error instanceof DaemonDrainingError) {
          throw error;
        }
        return {
          kind: 'error' as const,
          error,
          mutationApplied: false,
          maintenanceError: undefined,
        };
      }
    }),
  );

  // 【補足】結果の振り分け。resolvedConflict は「アーカイブした」かつ「重複を解消した」の両方に数える。
  const archived: string[] = [];
  const alreadyArchived: string[] = [];
  const resolvedConflicts: string[] = [];
  const notFound: string[] = [];
  const errors: Array<{ sessionId: string; error: unknown }> = [];
  for (let i = 0; i < results.length; i++) {
    const sessionId = uniqueSessionIds[i]!;
    const result = results[i]!;
    if (result.kind === 'archived') archived.push(sessionId);
    else if (result.kind === 'resolvedConflict') {
      archived.push(sessionId);
      resolvedConflicts.push(sessionId);
    } else if (result.kind === 'alreadyArchived') {
      alreadyArchived.push(sessionId);
    } else if (result.kind === 'notFound') notFound.push(sessionId);
    else errors.push({ sessionId, error: result.error });
    if ('maintenanceError' in result && result.maintenanceError !== undefined) {
      errors.push({ sessionId, error: result.maintenanceError });
    }
  }

  logSessionArchiveResult('archive', {
    requested: uniqueSessionIds,
    changed: archived,
    already: alreadyArchived,
    notFound,
    errors,
  });

  return {
    archived,
    alreadyArchived,
    resolvedConflicts,
    notFound,
    errors,
  };
}

// 【補足】複数セッションを一括でアーカイブ解除する。archiveDaemonSessions とほぼ対称だが、
// アーカイブ済みセッションは稼働していないためブリッジでのクローズ処理は無い。
// 成功時は worktree スナップショットを active 側へ戻し、スケジュールタスクを再有効化する。
export async function unarchiveDaemonSessions(params: {
  sessionIds: string[];
  service: SessionService;
  coordinator: SessionArchiveCoordinator;
  coordinatorLockHeld?: boolean;
  resolveConflicts?: boolean;
  assertCanMutate?: () => void;
}): Promise<DaemonUnarchiveSessionsResult> {
  const {
    sessionIds,
    service,
    coordinator,
    coordinatorLockHeld = false,
    resolveConflicts = false,
    assertCanMutate,
  } = params;
  const uniqueSessionIds = [
    ...new Set(sessionIds.map(normalizeSessionIdForLookup)),
  ];
  if (!coordinatorLockHeld) {
    for (const sessionId of uniqueSessionIds) {
      coordinator.assertNotTransitioning(sessionId);
    }
  }
  const results = await Promise.all(
    uniqueSessionIds.map(async (sessionId) => {
      try {
        const mutateSession = async () => {
          assertCanMutate?.();
          const initialLocation = await classifySessionLocation(
            service,
            sessionId,
          );
          if (initialLocation === undefined) {
            return { kind: 'notFound' as const, mutationApplied: false };
          }
          if (initialLocation === 'conflict' && !resolveConflicts) {
            return {
              kind: 'error' as const,
              error: sessionLocationError(sessionId),
              mutationApplied: false,
            };
          }

          const mutation = await runWithDaemonWriterLease({
            action: 'unarchive',
            sessionId,
            service,
            mutate: async (assertOwnedAndUnchanged, assertCleanupOwned) => {
              const lockedLocation = await classifySessionLocation(
                service,
                sessionId,
              );
              if (lockedLocation === undefined) {
                return {
                  value: 'notFound' as const,
                  mutationApplied: false,
                };
              }
              if (lockedLocation === 'conflict' && !resolveConflicts) {
                throw sessionLocationError(sessionId);
              }
              const result = await service.unarchiveSessions([sessionId], {
                resolveConflicts,
                assertStorageUnchanged: assertOwnedAndUnchanged,
                assertCanMutate,
                assertCleanupOwned,
              });
              if (result.errors[0]) throw result.errors[0].error;
              if (result.unarchived.length > 0) {
                return {
                  value: result.resolvedConflicts.length
                    ? ('resolvedConflict' as const)
                    : ('unarchived' as const),
                  mutationApplied: true,
                };
              }
              return {
                value:
                  result.alreadyActive.length > 0
                    ? ('alreadyActive' as const)
                    : ('notFound' as const),
                mutationApplied: false,
              };
            },
            mutationAppliedAfterError: async () =>
              (await classifySessionLocation(service, sessionId)) === 'active',
            afterMutationApplied: () =>
              reconcileSessionArchiveState({
                service,
                sessionId,
                action: 'unarchive',
                assertCanMutate,
              }),
            reconcileValues: ['alreadyActive'],
          });
          if (mutation.error !== undefined) {
            return {
              kind: 'error' as const,
              error: mutation.error,
              mutationApplied: mutation.mutationApplied,
              maintenanceError: mutation.maintenanceError,
            };
          }
          return {
            kind: mutation.value ?? 'notFound',
            mutationApplied: mutation.mutationApplied,
            maintenanceError: mutation.maintenanceError,
          };
        };
        return await (coordinatorLockHeld
          ? mutateSession()
          : withWorktreeArchiveMove(service, sessionId, 'archived', () =>
              coordinator.runExclusiveMany([sessionId], mutateSession),
            ));
      } catch (error) {
        if (error instanceof DaemonDrainingError) {
          throw error;
        }
        return {
          kind: 'error' as const,
          error,
          mutationApplied: false,
          maintenanceError: undefined,
        };
      }
    }),
  );

  const unarchived: string[] = [];
  const alreadyActive: string[] = [];
  const resolvedConflicts: string[] = [];
  const notFound: string[] = [];
  const errors: Array<{ sessionId: string; error: unknown }> = [];
  for (let i = 0; i < results.length; i++) {
    const sessionId = uniqueSessionIds[i]!;
    const result = results[i]!;
    if (result.kind === 'unarchived') unarchived.push(sessionId);
    else if (result.kind === 'resolvedConflict') {
      unarchived.push(sessionId);
      resolvedConflicts.push(sessionId);
    } else if (result.kind === 'alreadyActive') alreadyActive.push(sessionId);
    else if (result.kind === 'notFound') notFound.push(sessionId);
    else errors.push({ sessionId, error: result.error });
    if (result.maintenanceError !== undefined) {
      errors.push({ sessionId, error: result.maintenanceError });
    }
  }

  logSessionArchiveResult('unarchive', {
    requested: uniqueSessionIds,
    changed: unarchived,
    already: alreadyActive,
    notFound,
    errors,
  });

  return {
    unarchived,
    alreadyActive,
    resolvedConflicts,
    notFound,
    errors,
  };
}
