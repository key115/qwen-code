/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッションごとの「成果物（artifact）」一覧を管理するストア
// SessionArtifactStore と、その入力検証・正規化・マージ・永続化の補助関数群。
// 成果物とは、ツール（write_file / edit / record_artifact 等）・フック・クライアントが報告した
// ワークスペース内ファイル、外部 URL、管理領域のファイル、公開済み HTML プレビュー等のこと。
// - 1 セッションにつき 1 つのストアが session-control-plane.ts でセッション作成時に生成され
//   （entry.artifacts）、bridgeClient.ts（ツール結果からの自動記録）や
//   session-control-plane.ts の list/upsert/remove 系メソッドから使われる。
// - 永続化は SessionArtifactPersistence 経由で ACP の拡張メソッド（sessionArtifactsPersist）として
//   子プロセスへ送られ、セッション記録に「イベント（差分）」と「スナップショット（全体）」として残る。
//   セッションの load/resume 時には restore() でスナップショットから復元される。
// - packages/cli/src/serve/server/session-artifact-library.ts はライブセッションが無い状態で
//   readPersistedLibrary() を使い、永続化済みの一覧を読み出す。
// 全ての公開操作は enqueue() で直列化され、同時に呼ばれても状態が競合しないようになっている。
import { createHash } from 'node:crypto';
import { promises as fs, type BigIntStats, type Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import {
  collectRecordableWorkspaceFiles,
  deleteArtifactSnapshot,
  retainArtifactSnapshot,
  Storage,
  isOfficeDocumentExtension,
  isPrototypeMetadataKey,
  isRecordableDerivedChild,
  isAdoptableContentFingerprintKey,
  isReservedWorkspaceMetadataKey,
  getWebPreviewSnapshotId,
  isNonSnapshotPublishedFileUrl,
  MAX_DIRECTORY_ARTIFACT_DEPTH,
  MAX_DIRECTORY_ARTIFACT_FILES,
  PUBLISHED_CONTENT_SHA256_METADATA_KEY,
  metadataBudgetBytes,
  SESSION_ARTIFACT_PERSISTENCE_VERSION,
  pathHasSkippedDirectoryComponent,
  sessionArtifactIdentityKey,
  stableSessionArtifactId,
  WORKSPACE_CONTENT_MTIME_MS_METADATA_KEY,
  WORKSPACE_CONTENT_SHA256_METADATA_KEY,
  WORKSPACE_CONTENT_SIZE_BYTES_METADATA_KEY,
} from '@qwen-code/qwen-code-core';
import type {
  PersistedSessionArtifact,
  RebuiltSessionArtifactSnapshot,
  SessionArtifactEventRecordPayload,
  SessionArtifactPersistenceWarning,
  SessionArtifactRestoreState,
  SessionArtifactRetention,
  SessionArtifactSnapshotRecordPayload,
} from '@qwen-code/qwen-code-core';
import {
  isUnverifiableIdentityError,
  openNoFollow,
} from '@qwen-code/qwen-code-core/noFollowOpen';
import { writeStderrLine } from './internal/stderrLine.js';

// 【補足】以下は文字列リテラルのユニオン型（Java の enum に相当）。
// - Kind: 成果物の種類（UI での表示・プレビュー方法を決める）
// - Storage: 実体の置き場所。workspace＝ワークスペース内ファイル、external_url＝外部 URL、
//   managed＝デーモン管理領域、published＝信頼された発行元が公開した HTML 等
// - Source: 誰が報告したか（tool / hook / client）
// - Status: ワークスペースファイルの現在状態（available＝存在、missing＝消えた、changed＝内容が変わった）
// - Retention: 保持方針。core の SessionArtifactRetention から 'pinned' を除いたもの
//   （`Exclude<T, U>` は T から U を取り除く型演算。このランタイムは pinned をサポートしない）。
//   ephemeral＝ライブのみ（永続化しない）、restorable＝永続化して復元対象にする
export type DaemonSessionArtifactKind =
  | 'file'
  | 'link'
  | 'html'
  | 'image'
  | 'video'
  | 'audio'
  | 'pdf'
  | 'notebook'
  | 'document'
  | 'other';

export type DaemonSessionArtifactStorage =
  | 'workspace'
  | 'external_url'
  | 'managed'
  | 'published';

export type DaemonSessionArtifactSource = 'tool' | 'hook' | 'client';

export type DaemonSessionArtifactStatus = 'available' | 'missing' | 'changed';
export type DaemonSessionArtifactRetention = Exclude<
  SessionArtifactRetention,
  'pinned'
>;

// 【補足】定数群の意味:
// - SOURCE_RESERVATIONS: 上限超過時の追い出し（eviction）で、作成元ごとに最低限確保する件数【推測】
// - WORKSPACE_STATUS_REFRESH_TTL_MS / BATCH_SIZE: ワークスペースファイルの状態確認（stat/hash）を
//   5 秒以内なら再実行しない／20 件ずつ並列で行う
// - SNAPSHOT_AFTER_DURABLE_EVENTS: 永続イベントが 50 件たまったらスナップショットを取る
//   （失敗が続くと MAX_SNAPSHOT_BACKOFF_MULTIPLIER 倍まで間隔を延ばす）
// - MAX_TOMBSTONED_IDS / MAX_STICKY_EPHEMERAL_IDS: 削除済み（tombstone）・ephemeral 固定 ID の記憶上限
// - MAX_WORKSPACE_HASH_BYTES: 内容ハッシュを計算するファイルの最大サイズ（100MiB）
const SOURCE_RESERVATIONS: Record<DaemonSessionArtifactSource, number> = {
  tool: 100,
  client: 50,
  hook: 50,
};
const WORKSPACE_STATUS_REFRESH_TTL_MS = 5_000;
const WORKSPACE_STATUS_REFRESH_BATCH_SIZE = 20;
const SNAPSHOT_AFTER_DURABLE_EVENTS = 50;
const MAX_SNAPSHOT_BACKOFF_MULTIPLIER = 4;
const MAX_TOMBSTONED_IDS = 500;
const MAX_STICKY_EPHEMERAL_IDS = 500;
const MAX_WORKSPACE_HASH_BYTES = 100 * 1024 * 1024;
// Built-in file-write tools whose results auto-record workspace artifacts.
// 組み込みのファイル書き込みツールのうち、その結果からワークスペース成果物を自動記録するもの。
const WORKSPACE_AUTO_RECORD_TOOL_NAMES: ReadonlySet<string> = new Set([
  'write_file',
  'edit',
  'notebook_edit',
]);
// 【補足】URL などに含まれる秘密情報らしき値（Bearer トークン、sk- で始まる API キー、
// GitHub トークン、40 桁以上の 16 進、48 文字以上の Base64 風文字列）を検出する正規表現。
// 秘密を含む URL を成果物として記録・永続化しないために使う（isSecretLikeUrlValue）。
const SECRET_TOKEN_VALUE_PATTERN =
  /(?:^|\s)(?:bearer\s+\S{8,}|sk-[A-Za-z0-9_-]{12,}|(?:gh[pousr]|github_pat)_[A-Za-z0-9_/-]{12,}|[a-f0-9]{40,}|[A-Za-z0-9+/]{48,}={0,2})(?:$|\s)/i;
const RESTORE_FAILED_WARNING_PREFIX = 'artifact snapshot restore failed';
const RESTORE_PARTIAL_FAILED_WARNING_PREFIX =
  'artifact snapshot restore partially failed';

// 【補足】restore() が返す警告のうち「復元失敗／部分失敗」を表すものかを判定する。
// 呼び出し側（session-control-plane.ts 等）が、復元失敗を通常の警告と区別するために使う【推測】。
export function isArtifactRestoreFailureWarning(warning: string): boolean {
  return (
    warning.startsWith(RESTORE_FAILED_WARNING_PREFIX) ||
    warning.startsWith(RESTORE_PARTIAL_FAILED_WARNING_PREFIX)
  );
}

// 【補足】ツール結果などが報告する成果物の最小形。workspacePath / managedId / url のいずれか 1 つが
// 実体の場所（ロケーター）になる（validateLocator で検証）。metadata は任意のキー/値で、
// 値はスカラー（文字列・数値・真偽値・null）のみ。
export interface ToolArtifactLike {
  kind?: DaemonSessionArtifactKind;
  storage?: DaemonSessionArtifactStorage;
  title: string;
  description?: string;
  workspacePath?: string;
  managedId?: string;
  url?: string;
  mimeType?: string;
  sizeBytes?: number;
  metadata?: Record<string, string | number | boolean | null>;
}

// 【補足】ストアへの入力（upsertMany の引数）。ToolArtifactLike に作成元・保持方針・
// 所有クライアント・元になったツール呼び出し等の付帯情報を加えたもの。
export interface SessionArtifactInput extends ToolArtifactLike {
  source?: DaemonSessionArtifactSource;
  retention?: DaemonSessionArtifactRetention;
  clientRetained?: boolean;
  toolCallId?: string;
  toolName?: string;
  hookEventName?: string;
  clientId?: string;
  /**
   * Refresh an existing workspace artifact at `workspacePath`; never create
   * one. Dropped when `workspacePath` is absent.
   *
   * 日本語
   * `workspacePath` にある既存のワークスペース成果物を更新するだけで、新規作成は決してしない。
   * `workspacePath` が無い場合はこの入力自体が捨てられる。
   */
  updateOnly?: boolean;
}

// 【補足】復元時の入力型。永続化済みデータには 'pinned' が残っている可能性があるので、
// retention を core 側の広い型に差し替えている（`Omit<T, K>` は T から K を除いた型、`&` は交差型）。
type RestoreSessionArtifactInput = Omit<SessionArtifactInput, 'retention'> & {
  retention?: SessionArtifactRetention;
};

// 【補足】クライアント（HTTP API / Web UI）に返す公開用の成果物表現。
// id は sessionId と識別キー（workspace:/managed:/url:）から決定的に作られる（stableSessionArtifactId）。
// restoreState / persistenceWarning / persistedAt は永続化・復元の状態を UI に伝えるための情報。
export interface DaemonSessionArtifact {
  id: string;
  kind: DaemonSessionArtifactKind;
  storage: DaemonSessionArtifactStorage;
  source: DaemonSessionArtifactSource;
  status: DaemonSessionArtifactStatus;
  title: string;
  description?: string;
  workspacePath?: string;
  managedId?: string;
  url?: string;
  mimeType?: string;
  sizeBytes?: number;
  metadata?: Record<string, string | number | boolean | null>;
  retention: DaemonSessionArtifactRetention;
  restoreState?: SessionArtifactRestoreState;
  persistenceWarning?: SessionArtifactPersistenceWarning;
  persistedAt?: string;
  clientRetained: boolean;
  createdAt: string;
  updatedAt: string;
  toolCallId?: string;
  toolName?: string;
  hookEventName?: string;
  clientId?: string;
}

// 【補足】削除理由: eviction＝上限超過による追い出し、explicit＝明示的な削除や置き換え、
// unpin_to_ephemeral＝永続（restorable）から ephemeral へ降格したため永続側から取り除く。
export type SessionArtifactRemovalReason =
  | 'eviction'
  | 'explicit'
  | 'unpin_to_ephemeral';

// 【補足】1 件の変更。durableTombstoneRequired が true の削除は、永続記録にも
// 「削除済み（tombstone）」を書かないと、次回復元時に復活してしまうことを表す。
export interface SessionArtifactChange {
  action: 'created' | 'updated' | 'removed';
  artifactId: string;
  artifact?: DaemonSessionArtifact;
  reason?: SessionArtifactRemovalReason;
  durableTombstoneRequired?: boolean;
}

// 【補足】内部専用の変更型。削除された成果物の所有クライアント ID を tombstone 記録用に保持する。
type InternalSessionArtifactChange = SessionArtifactChange & {
  removedClientId?: string;
};

// 【補足】list() / readPersistedLibrary() の戻り値（API 応答のエンベロープ）。v はスキーマ版数。
export interface SessionArtifactsEnvelope {
  v: 1;
  sessionId: string;
  artifacts: DaemonSessionArtifact[];
  generatedAt: string;
  limits: {
    maxArtifacts: number;
  };
  warnings?: string[];
  warningDetails?: SessionArtifactWarningDetail[];
}

export interface SessionArtifactMutationResult {
  v: 1;
  sessionId: string;
  changes: SessionArtifactChange[];
  warnings?: string[];
  warningDetails?: SessionArtifactWarningDetail[];
}

// 【補足】警告の構造化版。durability は変更が永続化されたか（durable）、ライブのみ（live_only）、
// 利用不可（unavailable）かを示し、retryable はクライアントが再試行してよいかを示す。
export interface SessionArtifactWarningDetail {
  code: string;
  operation: 'upsert' | 'remove' | 'restore';
  artifactIds?: string[];
  durability?: 'durable' | 'live_only' | 'unavailable';
  retryable?: boolean;
  message: string;
}

// 【補足】restore() のオプション。
// - preserveLiveEphemeral: 復元時に、現在ライブにある ephemeral 成果物を残す（rewind 等で使用【推測】）
// - workspaceAccess 'metadata-only': ワークスペースのファイルに触れず、記録済みの状態だけで復元する
export interface SessionArtifactRestoreOptions {
  preserveLiveEphemeral?: boolean;
  workspaceAccess?: 'metadata-only';
}

// 【補足】永続化の抽象。実装は session-control-plane.ts の createSessionArtifactPersistence() で、
// ACP 拡張メソッドを通じて子プロセスにイベント／スナップショットの記録を依頼する。
export interface SessionArtifactPersistence {
  recordEvent(payload: SessionArtifactEventRecordPayload): Promise<void>;
  recordSnapshot(payload: SessionArtifactSnapshotRecordPayload): Promise<void>;
}

// 【補足】入力検証エラー（HTTP 400 相当）。field は問題のあった入力フィールド名。
export class SessionArtifactValidationError extends Error {
  readonly code = 'VALIDATION_FAILED';

  constructor(
    message: string,
    readonly field?: string,
  ) {
    super(message);
    this.name = 'SessionArtifactValidationError';
  }
}

// 【補足】別クライアントが所有する成果物を変更・削除しようとしたときのエラー（HTTP 403 相当）。
export class SessionArtifactAuthorizationError extends Error {
  readonly code = 'SESSION_ARTIFACT_FORBIDDEN';

  constructor(
    readonly sessionId: string,
    readonly artifactId: string,
    readonly ownerClientId: string,
    readonly requesterClientId?: string,
  ) {
    super(`artifact ${artifactId} is owned by a different client`);
    this.name = 'SessionArtifactAuthorizationError';
  }
}

// 【補足】ストアのコンストラクタ引数。runtimeBaseDir は HTML プレビュー等のスナップショット実体の
// 保存先ルート、maxArtifacts は 1 セッションあたりの成果物上限（既定 200）。
interface SessionArtifactStoreOptions {
  sessionId: string;
  workspaceCwd: string;
  runtimeBaseDir?: string;
  maxArtifacts?: number;
  persistence?: SessionArtifactPersistence;
  /**
   * Configured `worktree.root` (or lazy resolver) for the owning workspace so
   * dot-prefixed custom roots (such as `.worktrees/<slug>/...`) do not trip
   * the skipped-directory gate during directory artifact expansion.
   *
   * 日本語
   * 所有ワークスペースで設定された `worktree.root`（または遅延評価の解決関数）。これにより、
   * ドットで始まるカスタムルート（`.worktrees/<slug>/...` など）が、ディレクトリ成果物の展開時に
   * 「スキップ対象ディレクトリ」の判定に引っかからないようにする。
   */
  worktreeRoot?:
    | string
    | (() => string | undefined | Promise<string | undefined>);
}

// 【補足】normalizeInput() で検証・正規化済みの成果物。
// - identityKey: 同一性判定キー（workspace:<path> / managed:<id> / url:<url>）
// - receivedSeq: 受信順序（同一バッチ内での後勝ち判定に使う）
// - retentionExplicit / retentionSource: 保持方針が明示指定されたか、誰が指定したか
// - trustedPublisher: 信頼された発行元からの入力か（published ストレージを許可するか）
// - lastStatAt: 最後にワークスペース状態を確認した時刻（TTL 判定用）
interface NormalizedArtifact extends DaemonSessionArtifact {
  identityKey: string;
  receivedSeq: number;
  retentionExplicit: boolean;
  retentionSource: DaemonSessionArtifactSource;
  trustedPublisher: boolean;
  lastStatAt?: number;
}

// 【補足】ストア内部に保持する形。insertSeq は一覧表示順、lastObserved* は前回観測した
// ファイルの内容ハッシュ・サイズ・更新時刻（変更検知 changed の判定に使う）。
interface StoredArtifact extends NormalizedArtifact {
  insertSeq: number;
  durableTombstoneRequired?: boolean;
  hideWorkspacePath?: boolean;
  missingFromStatError?: boolean;
  lastObservedSha256?: string;
  lastObservedSizeBytes?: number;
  lastObservedMtimeMs?: number;
}

// 【補足】復元時に「記録時点のファイル状態」として渡す期待値。現在のファイルと比較して changed を判定する。
interface WorkspaceStatusExpected {
  sizeBytes?: number;
  mtimeMs?: string | number | boolean | null;
  sha256?: string | number | boolean | null;
}

// 【補足】セッション単位の成果物ストア本体。主な状態:
// - artifacts: ID → 成果物（ライブの一覧）
// - tombstonedIds / tombstonedClientIds: 削除済み ID（ツール結果の再送などで復活させないため）
// - stickyEphemeralIds: ユーザーが ephemeral に降格した ID（以後の入力で restorable に戻さない）
// - markerArtifacts: tombstone / sticky の ID に対応する最後の成果物情報（スナップショットに含める）
// - persistenceSeq: 永続イベント・スナップショットの通し番号
// - operationQueue: 操作を直列化する Promise チェーン（enqueue() 参照）
export class SessionArtifactStore {
  private readonly sessionId: string;
  private readonly workspaceCwd: string;
  private readonly runtimeBaseDir: string;
  private readonly maxArtifacts: number;
  private readonly persistence?: SessionArtifactPersistence;
  private readonly worktreeRootOption?:
    | string
    | (() => string | undefined | Promise<string | undefined>);
  private readonly artifacts = new Map<string, StoredArtifact>();
  private receivedSeq = 0;
  private insertSeq = 0;
  private persistenceSeq = 0;
  private durableEventsSinceSnapshot = 0;
  private consecutiveSnapshotFailures = 0;
  private realWorkspaceCwdPromise?: Promise<string>;
  private operationQueue: Promise<void> = Promise.resolve();
  private readonly tombstonedIds = new Set<string>();
  private readonly tombstonedClientIds = new Map<string, string | undefined>();
  private readonly stickyEphemeralIds = new Set<string>();
  private readonly markerArtifacts = new Map<
    string,
    PersistedSessionArtifact
  >();
  // Failed removals or partial restores can leave ownership without a live record.
  // 削除の失敗や部分的な復元により、ライブの記録が無いのにスナップショットの所有権だけが残ることがある。
  // 【補足】そうしたスナップショット ID を覚えておき、次のスナップショット記録成功時に整理する。
  private readonly pendingSnapshotRemovals = new Set<string>();
  private lastRestoreWarnings: string[] = [];
  private legacyOnlyRestore = false;
  private lastRestoreWarningDetails: SessionArtifactWarningDetail[] = [];

  constructor(options: SessionArtifactStoreOptions) {
    this.sessionId = options.sessionId;
    this.workspaceCwd = options.workspaceCwd;
    this.runtimeBaseDir = options.runtimeBaseDir ?? Storage.getRuntimeBaseDir();
    this.maxArtifacts = options.maxArtifacts ?? 200;
    this.persistence = options.persistence;
    this.worktreeRootOption = options.worktreeRoot;
  }

  // 【補足】worktreeRoot オプションを解決する。文字列ならそのまま、関数なら呼び出す（同期/非同期どちらも可）。
  // 解決に失敗しても例外は投げず undefined（＝カスタムルートなし）として扱う。
  private async resolveConfiguredWorktreeRoot(): Promise<string | undefined> {
    if (this.worktreeRootOption === undefined) return undefined;
    try {
      const value =
        typeof this.worktreeRootOption === 'function'
          ? await this.worktreeRootOption()
          : this.worktreeRootOption;
      return typeof value === 'string' && value.length > 0 ? value : undefined;
    } catch {
      return undefined;
    }
  }

  // 【補足】1 回の upsert で受け付ける入力件数の上限（成果物上限の 2 倍）。呼び出し側が事前チェックに使う。
  inputBatchLimit(): number {
    return this.maxArtifacts * 2;
  }

  // 【補足】ワークスペースの実パス（realpath）のキャッシュを捨てる。cwd が変わったとき等に呼ばれる【推測】。
  resetWorkspaceResolutionCache(): void {
    this.realWorkspaceCwdPromise = undefined;
  }

  // Synchronous public projection shared by list() and listRestored(). It must
  // stay plain (no enqueue): listRestored() calls it from inside its own
  // enqueue, and a nested enqueue would queue behind the outer one and never
  // resolve.
  // 日本語
  // list() と listRestored() が共有する、同期的な公開用射影。単純なままにしておく（enqueue しない）
  // 必要がある。listRestored() は自身の enqueue の内側からこれを呼ぶので、入れ子で enqueue すると
  // 外側の操作の後ろに並んでしまい、永遠に解決しない（デッドロック）。
  private snapshotPublicArtifacts(): DaemonSessionArtifact[] {
    return Array.from(this.artifacts.values())
      .sort((a, b) => a.insertSeq - b.insertSeq)
      .map(toPublicArtifact);
  }

  // 【補足】成果物一覧を返す。返す前にワークスペースファイルの状態を更新し、
  // 自動記録されたがファイルが消えた成果物を忘れる。最後の復元時の警告も合わせて返す。
  // `...(条件 ? { warnings } : {})` は、条件を満たすときだけプロパティを追加するイディオム。
  async list(): Promise<SessionArtifactsEnvelope> {
    return this.enqueue(async () => {
      await this.refreshWorkspaceStatuses();
      await this.forgetVanishedAutoRecordedArtifacts();
      return {
        v: 1,
        sessionId: this.sessionId,
        artifacts: this.snapshotPublicArtifacts(),
        generatedAt: new Date().toISOString(),
        limits: { maxArtifacts: this.maxArtifacts },
        ...(this.lastRestoreWarnings.length > 0
          ? { warnings: [...this.lastRestoreWarnings] }
          : {}),
        ...(this.lastRestoreWarningDetails.length > 0
          ? { warningDetails: [...this.lastRestoreWarningDetails] }
          : {}),
      };
    });
  }

  // Restored-snapshot read for the load/resume response. Skips the workspace
  // status refresh so it adds no stat/hash latency to session restore; the
  // client's normal gated list() refreshes status shortly after.
  // 日本語
  // load/resume 応答用に、復元済みスナップショットを読み出す。ワークスペース状態の更新を省くので、
  // セッション復元に stat / ハッシュ計算の遅延を加えない。状態はクライアントが直後に行う
  // 通常の list() で更新される。
  async listRestored(): Promise<DaemonSessionArtifact[]> {
    return this.enqueue(async () => this.snapshotPublicArtifacts());
  }

  // Synchronous live public artifact count for session summaries. Reads the
  // committed map size without enqueueing or refreshing workspace status, so
  // the synchronous summary projection can call it on the list path.
  // 日本語
  // セッション概要向けの、同期的なライブ公開成果物数。enqueue もワークスペース状態の更新もせず、
  // コミット済みの Map のサイズを読むだけなので、同期的な概要射影から一覧取得経路で呼べる。
  count(): number {
    return this.artifacts.size;
  }

  // 【補足】1 件取得。必要なら（TTL 切れなら）その成果物のファイル状態だけ更新し、
  // 自動記録でファイルが消えていればストアから忘れたうえで結果を返す。
  async get(artifactId: string): Promise<DaemonSessionArtifact | undefined> {
    return this.enqueue(async () => {
      const artifact = this.artifacts.get(artifactId);
      if (!artifact) return undefined;
      if (
        artifact.workspacePath &&
        needsWorkspaceStatusRefresh(artifact, Date.now())
      ) {
        await this.refreshWorkspaceStatus(artifact, { onError: 'missing' });
      }
      if (isVanishedAutoRecordedWorkspaceArtifact(artifact)) {
        await this.forgetVanishedAutoRecordedArtifacts([artifact]);
        const kept = this.artifacts.get(artifactId);
        return kept ? toPublicArtifact(kept) : undefined;
      }
      return toPublicArtifact(artifact);
    });
  }

  // 【補足】成果物の追加・更新（upsert）を一括で行う中心メソッド。処理の流れ:
  // 1. 各入力について、updateOnly 等で対象が無いものを捨て、ディレクトリなら中のファイルへ展開し、
  //    normalizeInput() で検証・正規化する（strict でなければ不正な入力はログに出して捨てる）。
  // 2. coalesceByIdentity() で同一 ID の入力を後勝ちでまとめる。
  // 3. 既存が無ければ created、あれば所有者チェック後に mergeArtifact() で統合して updated。
  //    ID が変わる置き換えや ephemeral への降格では、旧 ID の removed 変更も追加する。
  // 4. HTML スナップショット等の実体に参照を付け（retainArtifactSnapshot）、上限超過分を追い出す。
  // 5. persistChanges() で永続化。永続削除（tombstone）を伴う変更が永続化できなければ全体を巻き戻す。
  // オプション: validationStrict＝検証失敗で例外、persistenceStrict＝永続化失敗で例外（どちらも
  // 未指定なら strict の値）、trustedPublisher＝published ストレージを許可。
  // 呼び出し元: bridgeClient.ts（ツール結果の自動記録）、session-control-plane.ts（HTTP からの登録）
  async upsertMany(
    inputs: SessionArtifactInput[],
    options: {
      strict?: boolean;
      validationStrict?: boolean;
      persistenceStrict?: boolean;
      trustedPublisher?: boolean;
    } = {},
  ): Promise<SessionArtifactMutationResult> {
    return this.enqueue(async () => {
      const validationStrict = options.validationStrict ?? options.strict;
      const persistenceStrict = options.persistenceStrict ?? options.strict;
      const before = this.cloneState();
      const normalizedResults: NormalizedArtifact[] = [];
      const warnings: string[] = [];
      const warningDetails: SessionArtifactWarningDetail[] = [];
      for (const input of inputs) {
        try {
          if (await this.isUnmatchedWorkspaceUpdate(input)) {
            writeStderrLine(
              `[artifacts] session=${this.sessionId} action=dropped reason="unmatched workspace update" workspacePath=${JSON.stringify(input.workspacePath ?? '')}`,
            );
            continue;
          }
          const expanded = await this.expandWorkspaceDirectoryInput(input);
          for (const item of expanded.inputs) {
            try {
              normalizedResults.push(
                await this.normalizeInput(
                  item,
                  ++this.receivedSeq,
                  options.trustedPublisher === true,
                ),
              );
            } catch (error) {
              if (validationStrict) {
                throw error;
              }
              const message =
                error instanceof Error ? error.message : String(error);
              writeStderrLine(
                `[artifacts] session=${this.sessionId} action=dropped reason=${JSON.stringify(
                  message,
                )}`,
              );
            }
          }
          if (expanded.warning) {
            warnings.push(expanded.warning);
          }
        } catch (error) {
          if (validationStrict) {
            throw error;
          }
          const message =
            error instanceof Error ? error.message : String(error);
          writeStderrLine(
            `[artifacts] session=${this.sessionId} action=dropped reason=${JSON.stringify(
              message,
            )}`,
          );
        }
      }
      const changes: SessionArtifactChange[] = [];
      let rollbackArtifacts: DaemonSessionArtifact[] = [];
      // 【補足】失敗時に操作前の状態（before）へ戻し、今回参照を付けたスナップショット実体を回収する。
      const rollback = async () => {
        this.restoreState(before);
        await this.reclaimSnapshotFiles(rollbackArtifacts);
      };
      try {
        for (const normalized of coalesceByIdentity(normalizedResults)) {
          const artifact = this.applyStickyEphemeralOverride(normalized);
          if (this.shouldSuppressTombstonedUpsert(artifact)) {
            writeStderrLine(
              `[artifacts] session=${this.sessionId} action=tombstone_replay_suppressed artifactId=${artifact.id}`,
            );
            continue;
          }
          const existing =
            this.artifacts.get(artifact.id) ??
            this.findPublishedUpgradeTarget(artifact) ??
            this.findPublishedWorkspaceTarget(artifact);
          if (!existing) {
            const stored: StoredArtifact = {
              ...artifact,
              metadata: stripDerivedFromTitleMarker(artifact.metadata),
              insertSeq: ++this.insertSeq,
            };
            this.artifacts.set(stored.id, stored);
            this.clearTombstone(stored.id);
            changes.push({
              action: 'created',
              artifactId: stored.id,
              artifact: toPublicArtifact(stored),
            });
            continue;
          }

          try {
            // Agent file writes keep a client-owned artifact's content in
            // sync; the merge never takes over its title, source, or owner.
            // 日本語
            // エージェントのファイル書き込みは、クライアント所有の成果物の内容を同期させるだけで、
            // マージによってタイトル・作成元・所有者を奪うことはない（だから所有者チェックを省く）。
            if (!isWorkspaceAutoRecordInput(artifact)) {
              this.denyCrossClientMutation('upsert', existing.id, existing, {
                clientId: artifact.clientId,
              });
            }
          } catch (error) {
            if (validationStrict) {
              throw error;
            }
            if (error instanceof SessionArtifactAuthorizationError) {
              warnings.push(error.message);
              continue;
            }
            throw error;
          }
          const updated = mergeArtifact(existing, artifact);
          if (updated.changed) {
            // 【補足】既に永続化された成果物が「スナップショットを持たない公開ファイル URL」に
            // 置き換わった場合は、永続側に tombstone を残す（旧記録の復活を防ぐ）。
            const supersededHosted =
              updated.artifact.id === existing.id &&
              wasDurablyJournaled(existing) &&
              isNonSnapshotPublishedFileUrl(updated.artifact) &&
              !shouldRecordEphemeralUnpin(existing, artifact);
            if (supersededHosted) {
              const removeChange: InternalSessionArtifactChange = {
                action: 'removed',
                artifactId: existing.id,
                artifact: toRemovedPublicArtifact(existing),
                reason: 'explicit',
                durableTombstoneRequired: true,
                removedClientId: existing.clientId,
              };
              changes.push(removeChange);
            } else if (updated.artifact.id !== existing.id) {
              const removeChange: InternalSessionArtifactChange = {
                action: 'removed',
                artifactId: existing.id,
                artifact: toRemovedPublicArtifact(existing),
                reason: 'explicit',
                durableTombstoneRequired:
                  existing.durableTombstoneRequired ||
                  existing.persistedAt !== undefined,
                removedClientId: existing.clientId,
              };
              changes.push(removeChange);
              this.artifacts.delete(existing.id);
            } else if (shouldRecordEphemeralUnpin(existing, artifact)) {
              changes.push({
                action: 'removed',
                artifactId: existing.id,
                artifact: toRemovedPublicArtifact(existing),
                reason: 'unpin_to_ephemeral',
                durableTombstoneRequired: true,
              });
            }
            this.artifacts.set(updated.artifact.id, updated.artifact);
            this.clearTombstone(updated.artifact.id);
            changes.push({
              action: 'updated',
              artifactId: updated.artifact.id,
              artifact: toPublicArtifact(updated.artifact),
            });
          }
        }

        const createdIds = new Set(
          changes
            .filter((change) => change.action === 'created')
            .map((change) => change.artifactId),
        );
        rollbackArtifacts = changes.flatMap((change) =>
          change.action !== 'removed' && change.artifact
            ? [change.artifact]
            : [],
        );
        for (const artifact of rollbackArtifacts) {
          try {
            await retainArtifactSnapshot(
              artifact,
              this.runtimeBaseDir,
              this.sessionId,
            );
          } catch (error) {
            if (validationStrict || persistenceStrict) throw error;
            warnings.push(
              `artifact ${artifact.id} kept without retaining its snapshot: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }
        const overflowRemoved = await this.evictOverflow(
          createdIds,
          changes,
          persistenceStrict,
        );
        changes.push(...overflowRemoved.removed);
        if (overflowRemoved.droppedCreated > 0) {
          warnings.push(
            `dropped ${overflowRemoved.droppedCreated} newly created artifacts because the store is full`,
          );
        }

        // 【補足】永続削除（tombstone）を伴う変更があれば、persistenceStrict でなくても永続化を必須とし、
        // 失敗したらライブの変更を巻き戻して警告だけを返す（ライブと永続記録の食い違いを避けるため）。
        const hasStrictDurableTransition = changes.some(
          shouldCommitBeforeDurablePersistence,
        );
        let persistenceWarnings: string[];
        if (hasStrictDurableTransition && !persistenceStrict) {
          try {
            persistenceWarnings = await this.persistChanges(changes, true);
          } catch (error) {
            await rollback();
            const artifactIds = changes
              .filter(shouldCommitBeforeDurablePersistence)
              .map((change) => change.artifactId);
            const warning =
              'artifact durable removal not persisted; live changes rolled back';
            writeStderrLine(
              `[artifacts] session=${this.sessionId} action=upsert_rollback warning=${JSON.stringify(
                warning,
              )} artifactIds=${JSON.stringify(artifactIds)} error=${JSON.stringify(
                error instanceof Error ? error.message : String(error),
              )}`,
            );
            return {
              v: 1,
              sessionId: this.sessionId,
              changes: [],
              warnings: [warning],
              warningDetails: [
                persistenceFailureDetail({
                  message: warning,
                  operation: 'upsert',
                  artifactIds,
                  error,
                }),
              ],
            };
          }
        } else {
          persistenceWarnings = await this.persistChanges(
            changes,
            persistenceStrict,
          );
        }
        warnings.push(...persistenceWarnings);
        warningDetails.push(
          ...detailsForPersistenceWarnings(
            persistenceWarnings,
            changes,
            'upsert',
          ),
        );
        stripDurableTombstoneMarkers(changes);
        await this.reclaimSnapshotFiles([
          ...changes
            .filter(
              (change) =>
                change.action === 'removed' && change.reason === 'eviction',
            )
            .map((change) => change.artifact),
          ...overflowRemoved.droppedArtifacts,
        ]);
      } catch (error) {
        if (
          validationStrict ||
          persistenceStrict ||
          error instanceof SessionArtifactAuthorizationError
        ) {
          await rollback();
        }
        throw error;
      }

      return {
        v: 1,
        sessionId: this.sessionId,
        changes,
        ...(warnings.length > 0 ? { warnings } : {}),
        ...(warningDetails.length > 0 ? { warningDetails } : {}),
      };
    });
  }

  // 【補足】信頼された発行元が published 成果物を報告したとき、置き換え（昇格）対象の既存成果物を探す。
  // 同じ URL の成果物、または managedId が一致するワークスペース成果物／published 成果物が対象。
  // 例: ワークスペースの HTML ファイルを公開すると、そのワークスペース成果物が published に置き換わる。
  private findPublishedUpgradeTarget(
    artifact: NormalizedArtifact,
  ): StoredArtifact | undefined {
    if (
      artifact.storage !== 'published' ||
      !artifact.trustedPublisher ||
      !artifact.managedId ||
      !artifact.url
    ) {
      return undefined;
    }
    const byUrl = this.artifacts.get(
      stableSessionArtifactId(this.sessionId, `url:${artifact.url}`),
    );
    if (
      byUrl &&
      (byUrl.storage !== 'published' || byUrl.managedId === artifact.managedId)
    ) {
      return byUrl;
    }

    for (const existing of this.artifacts.values()) {
      if (
        (existing.storage === 'workspace' &&
          existing.workspacePath &&
          artifact.managedId ===
            managedIdForWorkspacePath(
              this.workspaceCwd,
              existing.workspacePath,
            )) ||
        (existing.storage === 'published' &&
          existing.managedId === artifact.managedId)
      ) {
        return existing;
      }
    }

    return undefined;
  }

  /**
   * An `updateOnly` input, or an auto-recorded file write whose artifact the
   * user deleted, may only refresh an artifact that already exists. Resolved
   * before the input is stat'd or hashed so unknown files cost nothing.
   *
   * 日本語
   * `updateOnly` の入力、またはユーザーが成果物を削除済みのファイルへの自動記録の書き込みは、
   * 既存の成果物を更新することしかできない。入力を stat したりハッシュ計算したりする前に判定するので、
   * 未知のファイルには一切コストがかからない。
   */
  private async isUnmatchedWorkspaceUpdate(
    input: SessionArtifactInput,
  ): Promise<boolean> {
    const updateOnly = input.updateOnly === true;
    if (!updateOnly && !isWorkspaceAutoRecordInput(input)) {
      return false;
    }
    if (!input.workspacePath) {
      return updateOnly;
    }
    const workspacePath = normalizeWorkspacePath(
      input.workspacePath,
      await this.getRealWorkspaceCwdForValidation(),
    );
    const id = stableSessionArtifactId(
      this.sessionId,
      buildIdentityKey({ workspacePath }),
    );
    if (!updateOnly && !this.tombstonedIds.has(id)) {
      return false;
    }
    return (
      !this.artifacts.has(id) &&
      !this.findPublishedWorkspaceTarget({
        storage: 'workspace',
        workspacePath,
      })
    );
  }

  // 【補足】ワークスペースパスに対応する published 成果物（managedId が一致するもの）を探す。
  // 公開済みのファイルを再度書き込んだとき、新規作成ではなく公開済み成果物の更新として扱うため。
  private findPublishedWorkspaceTarget(
    artifact: Pick<NormalizedArtifact, 'storage' | 'workspacePath'>,
  ): StoredArtifact | undefined {
    if (artifact.storage !== 'workspace' || !artifact.workspacePath) {
      return undefined;
    }
    const managedId = managedIdForWorkspacePath(
      this.workspaceCwd,
      artifact.workspacePath,
    );
    for (const existing of this.artifacts.values()) {
      if (
        existing.storage === 'published' &&
        existing.managedId === managedId
      ) {
        return existing;
      }
    }
    return undefined;
  }

  // 【補足】永続化済みスナップショットから、ストアの状態を変えずに公開用一覧を組み立てる。
  // ワークスペースには触れず（metadata-only）、ハッシュ計算もしない。正規化できないものは警告にする。
  // 呼び出し元: packages/cli/src/serve/server/session-artifact-library.ts（ライブでないセッションの一覧表示）
  async readPersistedLibrary(
    snapshot: RebuiltSessionArtifactSnapshot,
  ): Promise<SessionArtifactsEnvelope> {
    const artifacts: DaemonSessionArtifact[] = [];
    const warnings = [...snapshot.warnings];
    for (const artifact of snapshot.artifacts) {
      if (this.dropLegacyLocalPublished(artifact)) continue;
      if (artifact.retention === 'pinned') {
        warnings.push(
          `pinned artifact ${artifact.id} downgraded to restorable; runtime does not support pinned retention`,
        );
      }
      try {
        const normalized = await this.normalizeInput(
          {
            ...persistedArtifactToInput(artifact),
            retention:
              artifact.retention === 'pinned'
                ? 'restorable'
                : artifact.retention,
          },
          0,
          artifact.storage === 'published' &&
            !isNonSnapshotFileLocator(artifact),
          {
            metadataBudget: 'persisted',
            workspaceAccess: 'metadata-only',
            workspaceStatus: artifact.status,
            hashWorkspaceContent: false,
          },
        );
        if (normalized.id !== artifact.id)
          throw new Error('Artifact identity mismatch');
        artifacts.push(
          toPublicArtifact({
            ...normalized,
            createdAt: artifact.createdAt,
            updatedAt: artifact.updatedAt,
            persistedAt: artifact.persistedAt,
            restoreState: 'restored',
            persistenceWarning:
              normalized.status !== 'available'
                ? 'metadata_only_restore'
                : undefined,
          }),
        );
      } catch {
        warnings.push(`artifact ${artifact.id} is unavailable`);
      }
    }
    return {
      v: 1,
      sessionId: this.sessionId,
      artifacts,
      generatedAt: new Date().toISOString(),
      limits: { maxArtifacts: this.maxArtifacts },
      ...(warnings.length ? { warnings } : {}),
    };
  }

  // 【補足】成果物を 1 件削除する。workspaceOwner（ワークスペース所有者として認証済みの管理ルート）
  // でなければ所有クライアントの一致を確認する。永続化済み（ephemeral 以外）なら tombstone の
  // 永続化を先に行い、失敗したら削除を取り消して警告を返す。
  async remove(
    artifactId: string,
    options?: { clientId?: string; workspaceOwner?: boolean },
  ): Promise<SessionArtifactMutationResult> {
    return this.enqueue(async () => {
      const existing = this.artifacts.get(artifactId);
      if (!existing) {
        return { v: 1, sessionId: this.sessionId, changes: [] };
      }
      // Client-created artifacts with an owner require the same client id.
      // Tool/hook artifacts are session-scoped outputs and may be removed by
      // any caller that already passed session mutation auth.
      // Management routes act for the authenticated workspace owner; legacy
      // client routes cannot grant this authority.
      // 日本語
      // 所有者付きのクライアント作成成果物は、同じクライアント ID を要求する。
      // ツール/フックの成果物はセッション単位の出力なので、セッション変更の認証を通過した
      // 呼び出し元なら誰でも削除できる。
      // 管理ルートは認証済みのワークスペース所有者として動作する。旧来のクライアントルートは
      // この権限を与えられない。
      if (!options?.workspaceOwner)
        this.denyCrossClientMutation('remove', artifactId, existing, options);
      const removedAt = new Date().toISOString();
      const removedArtifact = isNonSnapshotPublishedFileUrl(existing)
        ? undefined
        : toRemovedPublicArtifact(existing, removedAt);
      const removeChange: InternalSessionArtifactChange = {
        action: 'removed',
        artifactId,
        ...(removedArtifact ? { artifact: removedArtifact } : {}),
        reason: 'explicit',
        durableTombstoneRequired:
          existing.durableTombstoneRequired ||
          existing.retention !== 'ephemeral'
            ? true
            : undefined,
        removedClientId: existing.clientId,
      };
      const changes: SessionArtifactChange[] = [removeChange];
      const needsDurableTombstone =
        removeChange.durableTombstoneRequired === true;
      if (needsDurableTombstone) {
        const before = this.cloneState();
        this.artifacts.delete(artifactId);
        try {
          await this.persistChanges(changes, true);
        } catch (error) {
          this.restoreState(before);
          const warning = 'artifact removal not persisted; live artifact kept';
          return {
            v: 1,
            sessionId: this.sessionId,
            changes: [],
            warnings: [warning],
            warningDetails: [
              persistenceFailureDetail({
                message: warning,
                operation: 'remove',
                artifactIds: [artifactId],
                error,
              }),
            ],
          };
        }
      }
      if (!needsDurableTombstone) {
        this.artifacts.delete(artifactId);
      }
      const warnings = needsDurableTombstone
        ? []
        : await this.persistChanges(changes, false);
      stripDurableTombstoneMarkers(changes);
      await this.reclaimSnapshotFiles([removeChange.artifact]);
      const warningDetails = detailsForPersistenceWarnings(
        warnings,
        changes,
        'remove',
      );
      return {
        v: 1,
        sessionId: this.sessionId,
        changes,
        ...(warnings.length > 0 ? { warnings } : {}),
        ...(warningDetails.length > 0 ? { warningDetails } : {}),
      };
    });
  }

  // 【補足】永続化済みスナップショット（セッション記録から再構築したもの）でストアを置き換える。
  // セッションの load/resume/rewind 時に session-control-plane.ts から呼ばれる。処理の流れ:
  // 1. 現在の状態を退避し、ストアを空にして tombstone / sticky / marker をスナップショットから読み込む。
  // 2. 各成果物を正規化して格納（旧形式のローカル公開物は捨て、pinned は restorable に降格）。
  // 3. 1 件も復元できなかった、またはスナップショットが不完全で既存のライブ成果物がある場合は、
  //    退避した状態に戻して「復元失敗」警告を返す（ライブの成果物を失わないため）。
  // 4. preserveLiveEphemeral なら ephemeral 成果物を戻し、上限超過分を追い出し、
  //    復元されなかった旧成果物のスナップショット実体を回収する。
  // 戻り値は警告文字列の配列（空なら完全成功）。
  async restore(
    snapshot: RebuiltSessionArtifactSnapshot | undefined,
    options: SessionArtifactRestoreOptions = {},
  ): Promise<string[]> {
    if (!snapshot) {
      this.legacyOnlyRestore = false;
      return [];
    }
    return this.enqueue(async () => {
      this.legacyOnlyRestore = false;
      const warnings = [...(snapshot?.warnings ?? [])];
      const baselineWarnings = [...warnings];
      const previousState = this.cloneState();
      const preservedLiveEphemeralArtifacts = options.preserveLiveEphemeral
        ? Array.from(this.artifacts.values())
            .filter((artifact) => artifact.retention === 'ephemeral')
            .map(cloneStoredArtifact)
        : [];
      let restoredCount = 0;
      let expectedExpiredDrops = 0;
      const droppedLegacyIds: string[] = [];
      this.artifacts.clear();
      this.tombstonedIds.clear();
      this.tombstonedClientIds.clear();
      this.stickyEphemeralIds.clear();
      this.markerArtifacts.clear();
      if (snapshot) {
        this.insertSeq = 0;
        this.persistenceSeq = snapshot.sequence;
        this.durableEventsSinceSnapshot = 0;
        this.consecutiveSnapshotFailures = 0;
        for (const id of snapshot.tombstonedIds) {
          this.tombstonedIds.add(id);
        }
        for (const id of snapshot.stickyEphemeralIds.slice(
          -MAX_STICKY_EPHEMERAL_IDS,
        )) {
          this.stickyEphemeralIds.add(id);
        }
        const markerIds = new Set([
          ...this.tombstonedIds,
          ...this.stickyEphemeralIds,
        ]);
        for (const artifact of snapshot.markerArtifacts ?? []) {
          if (!markerIds.has(artifact.id)) continue;
          const markerArtifact = await this.normalizeRestoredMarkerArtifact(
            artifact,
            warnings,
            options.workspaceAccess === 'metadata-only',
            droppedLegacyIds,
          );
          if (markerArtifact)
            this.markerArtifacts.set(artifact.id, markerArtifact);
        }
      }
      for (const artifact of snapshot?.artifacts ?? []) {
        if (this.dropLegacyLocalPublished(artifact)) {
          expectedExpiredDrops++;
          droppedLegacyIds.push(artifact.id);
          continue;
        }
        try {
          const input = persistedArtifactToInput(artifact);
          if (input.retention === 'pinned') {
            input.retention = 'restorable';
            warnings.push(
              `pinned artifact ${artifact.id} downgraded to restorable; runtime does not support pinned retention`,
            );
          }
          let normalized = await this.normalizeInput(
            input,
            ++this.receivedSeq,
            artifact.storage === 'published' &&
              !isNonSnapshotFileLocator(artifact),
            {
              metadataBudget: 'persisted',
              workspaceExpected: workspaceExpectedFromArtifact(artifact),
              hashWorkspaceContent: false,
              ...(options.workspaceAccess === 'metadata-only'
                ? {
                    workspaceAccess: 'metadata-only' as const,
                    workspaceStatus: artifact.status,
                  }
                : {}),
            },
          );
          if (
            this.stickyEphemeralIds.has(normalized.id) &&
            normalized.retention !== 'ephemeral'
          ) {
            normalized = {
              ...normalized,
              retention: 'ephemeral',
              persistenceWarning: 'sticky_override_active',
            };
          }
          const stickyApplied =
            normalized.persistenceWarning === 'sticky_override_active';
          if (normalized.id !== artifact.id) {
            warnings.push(`skipped artifact with mismatched id ${artifact.id}`);
            continue;
          }
          const retention = normalized.retention;
          let persistenceWarning: SessionArtifactPersistenceWarning | undefined;
          if (stickyApplied) {
            persistenceWarning = 'sticky_override_active';
          } else if (normalized.status !== 'available') {
            persistenceWarning = 'metadata_only_restore';
          }
          const stored: StoredArtifact = {
            ...normalized,
            retention,
            clientRetained: artifact.clientRetained,
            createdAt: artifact.createdAt,
            updatedAt: artifact.updatedAt,
            persistedAt: artifact.persistedAt,
            status: normalized.status,
            restoreState: 'restored',
            persistenceWarning,
            durableTombstoneRequired:
              retention !== 'ephemeral' ? true : undefined,
            insertSeq: ++this.insertSeq,
          };
          // retainArtifactSnapshot already tolerates missing bytes (ENOENT)
          // and existing references (EEXIST); anything it still throws is a
          // bookkeeping failure, so keep the restored record and let the read
          // path report the snapshot as unavailable instead of dropping it.
          // 日本語
          // retainArtifactSnapshot は実体の欠落（ENOENT）と既存の参照（EEXIST）を既に許容している。
          // それでも投げる例外は管理情報の失敗なので、復元した記録は残し、読み出し側で
          // スナップショットを「利用不可」と報告させる（記録ごと捨てはしない）。
          try {
            await retainArtifactSnapshot(
              stored,
              this.runtimeBaseDir,
              this.sessionId,
            );
          } catch (error) {
            warnings.push(
              `restored artifact ${stored.id} without retaining its snapshot: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
          this.artifacts.set(stored.id, stored);
          restoredCount++;
        } catch (error) {
          warnings.push(
            `skipped artifact restore: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
      if (
        snapshot.artifacts.length - expectedExpiredDrops > 0 &&
        restoredCount === 0
      ) {
        this.restoreState(previousState);
        const rollbackWarnings = [
          ...baselineWarnings,
          `${RESTORE_FAILED_WARNING_PREFIX}; kept existing live artifacts`,
        ];
        this.logLegacyLocalPublishedDrops(droppedLegacyIds, true);
        this.setLastRestoreWarnings(rollbackWarnings);
        return rollbackWarnings;
      }
      if (
        previousState.artifacts.size > 0 &&
        baselineWarnings.some(isArtifactSnapshotCompletenessWarning)
      ) {
        this.restoreState(previousState);
        const rollbackWarnings = [
          ...baselineWarnings,
          restoredCount === 0
            ? `${RESTORE_FAILED_WARNING_PREFIX}; kept existing live artifacts`
            : `${RESTORE_PARTIAL_FAILED_WARNING_PREFIX}; kept existing live artifacts`,
        ];
        this.logLegacyLocalPublishedDrops(droppedLegacyIds, true);
        this.setLastRestoreWarnings(rollbackWarnings);
        return rollbackWarnings;
      }
      for (const artifact of preservedLiveEphemeralArtifacts) {
        if (this.artifacts.has(artifact.id)) continue;
        if (this.tombstonedIds.has(artifact.id)) {
          const markerUrl = this.markerArtifacts.get(artifact.id)?.url;
          if (markerUrl === undefined || markerUrl === artifact.url) continue;
        }
        this.artifacts.set(artifact.id, {
          ...artifact,
          insertSeq: ++this.insertSeq,
        });
      }
      this.legacyOnlyRestore = restoredCount === 0 && expectedExpiredDrops > 0;
      this.logLegacyLocalPublishedDrops(
        droppedLegacyIds.filter((id) => !this.artifacts.has(id)),
        false,
      );
      if (!warnings.some(isArtifactSnapshotCompletenessWarning)) {
        this.pendingSnapshotRemovals.clear();
      }
      const evicted = await this.evictOverflow(new Set(), []);
      if (evicted.removed.length > 0) {
        warnings.push('restored artifact list pruned to live limit');
        const persistenceWarnings = await this.persistChanges(
          evicted.removed,
          false,
        );
        warnings.push(...persistenceWarnings);
        if (persistenceWarnings.length === 0) {
          await this.reclaimSnapshotFiles(
            evicted.removed.map((change) => change.artifact),
          );
        }
      }
      const restoredIds = new Set([
        ...snapshot.artifacts.map((artifact) => artifact.id),
        ...preservedLiveEphemeralArtifacts.map((artifact) => artifact.id),
      ]);
      const discarded = [...previousState.artifacts.values()].filter(
        (artifact) => !restoredIds.has(artifact.id),
      );
      if (warnings.some(isArtifactSnapshotCompletenessWarning)) {
        for (const artifact of previousState.artifacts.values()) {
          const id = getWebPreviewSnapshotId(artifact);
          if (id) this.pendingSnapshotRemovals.add(id);
        }
      } else {
        await this.reclaimSnapshotFiles(discarded);
      }
      this.setLastRestoreWarnings(warnings);
      return warnings;
    });
  }

  // 【補足】現在の状態の完全なスナップショットを永続化する。成功すれば通し番号を進め、
  // イベント数・失敗カウンタをリセットする。失敗してもライブ状態は変えず、警告だけを返す。
  async recordSnapshot(): Promise<string[]> {
    const persistence = this.persistence;
    if (!persistence) {
      return [
        'artifact persistence unavailable; restored artifacts not snapshotted',
      ];
    }
    return this.enqueue(async () => {
      const recordedAt = new Date().toISOString();
      const sequence = this.persistenceSeq + 1;
      try {
        await persistence.recordSnapshot(
          this.buildSnapshotPayload(recordedAt, sequence),
        );
        this.persistenceSeq = sequence;
        this.durableEventsSinceSnapshot = 0;
        this.consecutiveSnapshotFailures = 0;
        this.pendingSnapshotRemovals.clear();
        return [];
      } catch (error) {
        writeStderrLine(
          `[artifacts] session=${this.sessionId} action=snapshot_failed reason=${JSON.stringify(
            error instanceof Error ? error.message : String(error),
          )}`,
        );
        return ['artifact snapshot not persisted'];
      }
    });
  }

  // 【補足】直近の restore() が「旧形式の公開物しか無く全て捨てた」かどうかを一度だけ読み出してリセットする
  // （読み取りと同時にフラグを下ろす consume パターン）。
  consumeLegacyOnlyRestore(): boolean {
    const value = this.legacyOnlyRestore;
    this.legacyOnlyRestore = false;
    return value;
  }

  private clearTombstone(id: string): void {
    this.tombstonedIds.delete(id);
    this.tombstonedClientIds.delete(id);
  }

  private clearResurrectionMarkers(id: string): void {
    this.clearTombstone(id);
    this.markerArtifacts.delete(id);
  }

  private dropLegacyLocalPublished(
    artifact: PersistedSessionArtifact,
  ): boolean {
    return isExpectedExpiredLocalPublishedArtifact(this.sessionId, artifact);
  }

  private logLegacyLocalPublishedDrops(
    artifactIds: readonly string[],
    rolledBack: boolean,
  ): void {
    const action = rolledBack
      ? 'legacy_local_published_drop_rolled_back'
      : 'legacy_local_published_dropped';
    for (const artifactId of artifactIds) {
      writeStderrLine(
        `[artifacts] session=${this.sessionId} ` +
          `action=${action} ` +
          `artifactId=${artifactId}`,
      );
    }
  }

  private async normalizeRestoredMarkerArtifact(
    artifact: PersistedSessionArtifact,
    warnings: string[],
    metadataOnly = false,
    droppedLegacyIds?: string[],
  ): Promise<PersistedSessionArtifact | undefined> {
    if (this.dropLegacyLocalPublished(artifact)) {
      droppedLegacyIds?.push(artifact.id);
      return undefined;
    }
    try {
      const input = persistedArtifactToInput(artifact);
      if (input.retention === 'pinned') {
        input.retention = 'restorable';
        warnings.push(
          `pinned marker artifact ${artifact.id} downgraded to restorable; runtime does not support pinned retention`,
        );
      }
      const normalized = await this.normalizeInput(
        input,
        ++this.receivedSeq,
        artifact.storage === 'published' && !isNonSnapshotFileLocator(artifact),
        {
          metadataBudget: 'persisted',
          workspaceExpected: workspaceExpectedFromArtifact(artifact),
          hashWorkspaceContent: false,
          ...(metadataOnly
            ? {
                workspaceAccess: 'metadata-only' as const,
                workspaceStatus: artifact.status,
              }
            : {}),
        },
      );
      if (normalized.id !== artifact.id) {
        warnings.push(
          `skipped marker artifact with mismatched id ${artifact.id}`,
        );
        return undefined;
      }
      return toPersistedArtifact(
        {
          ...normalized,
          clientRetained: artifact.clientRetained,
          createdAt: artifact.createdAt,
          updatedAt: artifact.updatedAt,
          persistedAt: artifact.persistedAt,
        },
        artifact.persistedAt ?? artifact.updatedAt,
      );
    } catch (error) {
      warnings.push(
        `skipped marker artifact ${artifact.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return undefined;
    }
  }

  private cloneState(): {
    artifacts: Map<string, StoredArtifact>;
    receivedSeq: number;
    insertSeq: number;
    persistenceSeq: number;
    durableEventsSinceSnapshot: number;
    consecutiveSnapshotFailures: number;
    tombstonedIds: Set<string>;
    tombstonedClientIds: Map<string, string | undefined>;
    stickyEphemeralIds: Set<string>;
    markerArtifacts: Map<string, PersistedSessionArtifact>;
    pendingSnapshotRemovals: Set<string>;
    lastRestoreWarnings: string[];
    lastRestoreWarningDetails: SessionArtifactWarningDetail[];
  } {
    return {
      artifacts: new Map(
        Array.from(this.artifacts.entries()).map(([id, artifact]) => [
          id,
          cloneStoredArtifact(artifact),
        ]),
      ),
      receivedSeq: this.receivedSeq,
      insertSeq: this.insertSeq,
      persistenceSeq: this.persistenceSeq,
      durableEventsSinceSnapshot: this.durableEventsSinceSnapshot,
      consecutiveSnapshotFailures: this.consecutiveSnapshotFailures,
      tombstonedIds: new Set(this.tombstonedIds),
      tombstonedClientIds: new Map(this.tombstonedClientIds),
      stickyEphemeralIds: new Set(this.stickyEphemeralIds),
      markerArtifacts: new Map(this.markerArtifacts),
      pendingSnapshotRemovals: new Set(this.pendingSnapshotRemovals),
      lastRestoreWarnings: [...this.lastRestoreWarnings],
      lastRestoreWarningDetails: [...this.lastRestoreWarningDetails],
    };
  }

  private restoreState(state: {
    artifacts: Map<string, StoredArtifact>;
    receivedSeq: number;
    insertSeq: number;
    persistenceSeq: number;
    durableEventsSinceSnapshot: number;
    consecutiveSnapshotFailures: number;
    tombstonedIds: Set<string>;
    tombstonedClientIds: Map<string, string | undefined>;
    stickyEphemeralIds: Set<string>;
    markerArtifacts: Map<string, PersistedSessionArtifact>;
    pendingSnapshotRemovals: Set<string>;
    lastRestoreWarnings: string[];
    lastRestoreWarningDetails: SessionArtifactWarningDetail[];
  }): void {
    this.artifacts.clear();
    for (const [id, artifact] of state.artifacts) {
      this.artifacts.set(id, cloneStoredArtifact(artifact));
    }
    this.receivedSeq = state.receivedSeq;
    this.insertSeq = state.insertSeq;
    this.persistenceSeq = state.persistenceSeq;
    this.durableEventsSinceSnapshot = state.durableEventsSinceSnapshot;
    this.consecutiveSnapshotFailures = state.consecutiveSnapshotFailures;
    this.tombstonedIds.clear();
    for (const id of state.tombstonedIds) {
      this.tombstonedIds.add(id);
    }
    this.tombstonedClientIds.clear();
    for (const [id, clientId] of state.tombstonedClientIds) {
      this.tombstonedClientIds.set(id, clientId);
    }
    this.stickyEphemeralIds.clear();
    for (const id of state.stickyEphemeralIds) {
      this.stickyEphemeralIds.add(id);
    }
    this.markerArtifacts.clear();
    for (const [id, artifact] of state.markerArtifacts) {
      this.markerArtifacts.set(id, artifact);
    }
    this.pendingSnapshotRemovals.clear();
    for (const id of state.pendingSnapshotRemovals) {
      this.pendingSnapshotRemovals.add(id);
    }
    this.setLastRestoreWarnings(state.lastRestoreWarnings);
    this.lastRestoreWarningDetails = [...state.lastRestoreWarningDetails];
  }

  private async persistChanges(
    changes: SessionArtifactChange[],
    strict = false,
  ): Promise<string[]> {
    const durableChanges = changes.filter(isDurablePersistenceChange);
    if (durableChanges.length === 0) {
      return [];
    }
    if (!this.persistence) {
      if (strict) {
        throw new SessionArtifactValidationError(
          'artifact persistence is unavailable',
          'retention',
        );
      }
      const warnings = this.downgradeDurableChanges(durableChanges);
      this.applyDurableMarkers(durableChanges);
      return warnings;
    }

    const recordedAt = new Date().toISOString();
    for (const change of durableChanges) {
      if (change.action === 'removed') continue;
      const stored = this.artifacts.get(change.artifactId);
      if (!stored) continue;
      const artifact = {
        ...toPublicArtifact(stored),
        persistedAt: recordedAt,
      };
      change.artifact = artifact;
    }

    const sequence = this.persistenceSeq + 1;
    let restorableCount = 0;
    for (const artifact of this.artifacts.values()) {
      if (isRestorableArtifact(artifact)) restorableCount++;
    }
    const payload: SessionArtifactEventRecordPayload = {
      v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
      sessionId: this.sessionId,
      sequence,
      recordedAt,
      changes: durableChanges.map((change) =>
        toPersistedChange(change, recordedAt),
      ),
      artifactCount: restorableCount,
    };

    try {
      await this.persistence.recordEvent(payload);
      this.persistenceSeq = sequence;
      for (const change of durableChanges) {
        const snapshotId =
          change.artifact && getWebPreviewSnapshotId(change.artifact);
        if (snapshotId) this.pendingSnapshotRemovals.delete(snapshotId);
        if (change.action === 'removed') continue;
        const stored = this.artifacts.get(change.artifactId);
        if (!stored) continue;
        stored.persistedAt = recordedAt;
        stored.durableTombstoneRequired = true;
        change.artifact = toPublicArtifact(stored);
      }
      this.applyDurableMarkers(durableChanges);
      await this.maybeRecordSnapshot(recordedAt);
      return [];
    } catch (error) {
      if (strict) {
        throw error;
      }
      const reason = error instanceof Error ? error.message : String(error);
      const artifactIds = durableChanges.map((change) => change.artifactId);
      writeStderrLine(
        `[artifacts] session=${this.sessionId} action=persist_failed sequence=${payload.sequence} artifactIds=${JSON.stringify(
          artifactIds,
        )} reason=${JSON.stringify(reason)}`,
      );
      const warnings = this.downgradeDurableChanges(durableChanges);
      this.applyDurableMarkers(durableChanges);
      return warnings;
    }
  }

  private async maybeRecordSnapshot(recordedAt: string): Promise<void> {
    if (!this.persistence) return;
    this.durableEventsSinceSnapshot++;
    const snapshotThreshold =
      SNAPSHOT_AFTER_DURABLE_EVENTS *
      Math.min(
        MAX_SNAPSHOT_BACKOFF_MULTIPLIER,
        2 ** this.consecutiveSnapshotFailures,
      );
    if (this.durableEventsSinceSnapshot < snapshotThreshold) {
      return;
    }
    const sequence = this.persistenceSeq + 1;
    try {
      await this.persistence.recordSnapshot(
        this.buildSnapshotPayload(recordedAt, sequence),
      );
      this.persistenceSeq = sequence;
      this.durableEventsSinceSnapshot = 0;
      this.consecutiveSnapshotFailures = 0;
      this.pendingSnapshotRemovals.clear();
    } catch (error) {
      this.consecutiveSnapshotFailures = Math.min(
        this.consecutiveSnapshotFailures + 1,
        Math.log2(MAX_SNAPSHOT_BACKOFF_MULTIPLIER),
      );
      writeStderrLine(
        `[artifacts] session=${this.sessionId} action=snapshot_failed reason=${JSON.stringify(
          error instanceof Error ? error.message : String(error),
        )}`,
      );
    }
  }

  private buildSnapshotPayload(
    recordedAt: string,
    sequence: number,
  ): SessionArtifactSnapshotRecordPayload {
    const artifacts = Array.from(this.artifacts.values())
      .filter(isRestorableArtifact)
      .sort((a, b) => a.insertSeq - b.insertSeq)
      .map((artifact) => toPersistedArtifact(artifact, recordedAt));
    const stickyEphemeralIds = Array.from(this.stickyEphemeralIds).filter(
      (id) => this.artifacts.has(id) || this.markerArtifacts.has(id),
    );
    const markerArtifacts = this.buildMarkerArtifacts(
      recordedAt,
      stickyEphemeralIds,
    );
    return {
      v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
      sessionId: this.sessionId,
      sequence,
      recordedAt,
      artifacts,
      tombstonedIds: Array.from(this.tombstonedIds),
      stickyEphemeralIds,
      ...(markerArtifacts.length > 0 ? { markerArtifacts } : {}),
    };
  }

  private buildMarkerArtifacts(
    recordedAt: string,
    stickyEphemeralIds: string[],
  ): PersistedSessionArtifact[] {
    const markerIds = [...this.tombstonedIds, ...stickyEphemeralIds];
    const artifacts: PersistedSessionArtifact[] = [];
    const seen = new Set<string>();
    for (const id of markerIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      const live = this.artifacts.get(id);
      if (live && !isNonSnapshotPublishedFileUrl(live)) {
        artifacts.push(toPersistedArtifact(toPublicArtifact(live), recordedAt));
        continue;
      }
      const markerArtifact = this.markerArtifacts.get(id);
      if (markerArtifact && !isNonSnapshotPublishedFileUrl(markerArtifact)) {
        artifacts.push(markerArtifact);
      }
    }
    return artifacts;
  }

  private downgradeDurableChanges(changes: SessionArtifactChange[]): string[] {
    let downgraded = false;
    let removalNotPersisted = false;
    for (const change of changes) {
      if (change.action === 'removed') {
        removalNotPersisted = true;
        const snapshotId =
          change.artifact && getWebPreviewSnapshotId(change.artifact);
        if (snapshotId) this.pendingSnapshotRemovals.add(snapshotId);
        if (change.reason === 'explicit') {
          this.rememberTombstone(change);
          this.stickyEphemeralIds.delete(change.artifactId);
        }
        continue;
      }
      const stored = this.artifacts.get(change.artifactId);
      if (!stored) continue;
      stored.retention = 'ephemeral';
      stored.persistenceWarning = 'persistence_unavailable';
      stored.durableTombstoneRequired =
        stored.durableTombstoneRequired || stored.persistedAt !== undefined;
      delete stored.persistedAt;
      change.artifact = toPublicArtifact(stored);
      downgraded = true;
    }
    const warnings: string[] = [];
    if (downgraded) {
      warnings.push(
        'artifact persistence unavailable; durable artifacts kept ephemeral',
      );
    }
    if (removalNotPersisted) {
      warnings.push('artifact removal not persisted; live removal kept');
    }
    return warnings;
  }

  private applyDurableMarkers(changes: readonly SessionArtifactChange[]): void {
    for (const change of changes) {
      if (change.action === 'removed') {
        if (change.reason === 'explicit') {
          this.rememberTombstone(change);
          this.stickyEphemeralIds.delete(change.artifactId);
        } else if (change.reason === 'eviction') {
          this.stickyEphemeralIds.delete(change.artifactId);
          this.markerArtifacts.delete(change.artifactId);
        } else if (change.reason === 'unpin_to_ephemeral') {
          this.rememberStickyEphemeral(change);
        }
        continue;
      }
      if (change.artifact && change.artifact.retention !== 'ephemeral') {
        this.clearResurrectionMarkers(change.artifactId);
        this.stickyEphemeralIds.delete(change.artifactId);
      }
    }
  }

  private rememberStickyEphemeral(change: SessionArtifactChange): void {
    const artifactId = change.artifactId;
    this.stickyEphemeralIds.delete(artifactId);
    this.stickyEphemeralIds.add(artifactId);
    if (change.artifact) {
      this.markerArtifacts.set(
        artifactId,
        toPersistedArtifact(change.artifact, change.artifact.updatedAt),
      );
    }
    while (this.stickyEphemeralIds.size > MAX_STICKY_EPHEMERAL_IDS) {
      const oldest = this.stickyEphemeralIds.values().next().value;
      if (oldest === undefined) break;
      this.stickyEphemeralIds.delete(oldest);
      this.markerArtifacts.delete(oldest);
    }
  }

  private rememberTombstone(change: SessionArtifactChange): void {
    this.tombstonedIds.delete(change.artifactId);
    this.tombstonedIds.add(change.artifactId);
    this.tombstonedClientIds.set(
      change.artifactId,
      (change as InternalSessionArtifactChange).removedClientId ??
        this.artifacts.get(change.artifactId)?.clientId,
    );
    if (change.artifact) {
      this.markerArtifacts.set(
        change.artifactId,
        toPersistedArtifact(change.artifact, change.artifact.updatedAt),
      );
    }
    while (this.tombstonedIds.size > MAX_TOMBSTONED_IDS) {
      const oldest = this.tombstonedIds.values().next().value;
      if (oldest === undefined) break;
      writeStderrLine(
        `[artifacts] session=${this.sessionId} action=tombstone_evicted artifactId=${JSON.stringify(
          oldest,
        )} limit=${MAX_TOMBSTONED_IDS}`,
      );
      this.clearResurrectionMarkers(oldest);
    }
  }

  private setLastRestoreWarnings(warnings: readonly string[]): void {
    this.lastRestoreWarnings = [...warnings];
    this.lastRestoreWarningDetails = detailsForRestoreWarnings(warnings);
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operationQueue.then(operation, operation);
    this.operationQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private denyCrossClientMutation(
    action: 'remove' | 'pin' | 'unpin' | 'upsert',
    artifactId: string,
    existing: StoredArtifact,
    options?: { clientId?: string },
  ): void {
    if (
      existing.source !== 'client' ||
      existing.clientId === undefined ||
      existing.clientId === options?.clientId
    ) {
      return;
    }
    writeStderrLine(
      `[artifacts] session=${this.sessionId} action=${action}_denied artifactId=${artifactId} owner=${existing.clientId} requester=${options?.clientId ?? '<anonymous>'}`,
    );
    throw new SessionArtifactAuthorizationError(
      this.sessionId,
      artifactId,
      existing.clientId,
      options?.clientId,
    );
  }

  private async expandWorkspaceDirectoryInput(
    input: SessionArtifactInput,
  ): Promise<{ inputs: SessionArtifactInput[]; warning?: string }> {
    const workspacePath =
      typeof input.workspacePath === 'string'
        ? input.workspacePath.trim()
        : undefined;
    if (!workspacePath) {
      return { inputs: [input] };
    }
    const realWorkspace = await this.getRealWorkspaceCwdForValidation();
    const normalizedPath = normalizeWorkspacePath(workspacePath, realWorkspace);
    const absolutePath = path.resolve(realWorkspace, normalizedPath);
    let stat: Stats;
    try {
      stat = await fs.lstat(absolutePath);
    } catch (error) {
      if (isNotFoundError(error)) {
        return { inputs: [input] };
      }
      const reason = error instanceof Error ? error.message : String(error);
      throw new SessionArtifactValidationError(
        `workspacePath could not be inspected: ${reason}`,
        'workspacePath',
      );
    }
    let walkDir = absolutePath;
    let walkRelative = normalizedPath;
    if (stat.isSymbolicLink()) {
      let realPath: string;
      try {
        realPath = await fs.realpath(absolutePath);
      } catch {
        return { inputs: [input] };
      }
      let realStat: Stats;
      try {
        realStat = await fs.lstat(realPath);
      } catch (error) {
        if (isNotFoundError(error)) {
          return { inputs: [input] };
        }
        const reason = error instanceof Error ? error.message : String(error);
        throw new SessionArtifactValidationError(
          `workspacePath could not be inspected: ${reason}`,
          'workspacePath',
        );
      }
      if (!realStat.isDirectory()) {
        return { inputs: [input] };
      }
      walkDir = realPath;
      // Keep the caller-facing symlink path so expansion and direct records
      // share one identity; realPath is only used to read the directory.
      walkRelative = normalizedPath;
    } else if (!stat.isDirectory()) {
      return { inputs: [input] };
    } else {
      // Intermediate symlink components are followed by path lookup, so the
      // final lstat may look like a plain directory while the real target
      // sits under a skipped tree. Canonicalize before the skip gate.
      try {
        walkDir = await fs.realpath(absolutePath);
      } catch (error) {
        if (isNotFoundError(error)) {
          return { inputs: [input] };
        }
        const reason = error instanceof Error ? error.message : String(error);
        throw new SessionArtifactValidationError(
          `workspacePath could not be inspected: ${reason}`,
          'workspacePath',
        );
      }
    }

    const resolvedRelative = path.relative(realWorkspace, walkDir);
    if (!resolvedRelative || isOutsidePath(resolvedRelative)) {
      throw new SessionArtifactValidationError(
        'workspacePath must stay inside the workspace',
        'workspacePath',
      );
    }
    const configuredWorktreeRoot = await this.resolveConfiguredWorktreeRoot();
    if (
      pathHasSkippedDirectoryComponent(
        resolvedRelative.split(path.sep).join('/'),
        configuredWorktreeRoot,
      ) ||
      (walkRelative &&
        pathHasSkippedDirectoryComponent(walkRelative, configuredWorktreeRoot))
    ) {
      throw new SessionArtifactValidationError(
        'workspacePath is a skipped directory and cannot be recorded',
        'workspacePath',
      );
    }

    if (
      input.metadata !== undefined &&
      !isPlainMetadataObject(input.metadata)
    ) {
      throw new SessionArtifactValidationError(
        'metadata must be an object',
        'metadata',
      );
    }
    const childMetadata = {
      ...(isPlainMetadataObject(input.metadata) ? input.metadata : {}),
      expandedFromDirectory: true as const,
    };
    if (Buffer.byteLength(JSON.stringify(childMetadata), 'utf8') > 4096) {
      throw new SessionArtifactValidationError(
        'metadata is too large to expand a directory',
        'metadata',
      );
    }
    const parentTitle = normalizeString(input.title, 'title', 200, true);
    const parentDescription = normalizeString(
      input.description,
      'description',
      1000,
      false,
    );

    let collected: Awaited<ReturnType<typeof collectRecordableWorkspaceFiles>>;
    try {
      collected = await collectRecordableWorkspaceFiles(
        walkDir,
        walkRelative,
        realWorkspace,
        (filePath) =>
          isRecordableDerivedChild(path.posix.basename(filePath), filePath),
      );
    } catch (error) {
      if (isNotFoundError(error)) {
        return { inputs: [input] };
      }
      const reason = error instanceof Error ? error.message : String(error);
      throw new SessionArtifactValidationError(
        `workspacePath could not be inspected: ${reason}`,
        'workspacePath',
      );
    }
    if (collected.files.length === 0) {
      throw new SessionArtifactValidationError(
        collected.depthLimited
          ? `workspacePath is a directory whose recordable files are deeper than ${MAX_DIRECTORY_ARTIFACT_DEPTH} levels`
          : 'workspacePath is a directory with no recordable files',
        'workspacePath',
      );
    }

    const warnings: string[] = [];
    if (collected.truncated) {
      warnings.push(
        `workspacePath "${normalizedPath}" contained more than ${MAX_DIRECTORY_ARTIFACT_FILES} files; recorded the first ${collected.files.length}`,
      );
    }
    if (collected.depthLimited) {
      warnings.push(
        `workspacePath "${normalizedPath}" exceeded ${MAX_DIRECTORY_ARTIFACT_DEPTH} directory levels; some files were not recorded`,
      );
    }
    if (collected.unreadable) {
      warnings.push(
        `workspacePath "${normalizedPath}" contained subdirectories that could not be read`,
      );
    }
    if (collected.skippedUnrecordable > 0) {
      warnings.push(
        `workspacePath "${normalizedPath}" skipped ${collected.skippedUnrecordable} files whose names cannot be recorded as artifact titles`,
      );
    }
    return {
      inputs: collected.files.map((filePath) => {
        const title = path.posix.basename(filePath).trim();
        const description =
          parentDescription ||
          (parentTitle && parentTitle !== title ? parentTitle : undefined);
        return {
          ...input,
          title,
          workspacePath: filePath,
          kind: undefined,
          mimeType: undefined,
          sizeBytes: undefined,
          metadata: childMetadata,
          ...(description ? { description } : { description: undefined }),
        };
      }),
      ...(warnings.length > 0 ? { warning: warnings.join('; ') } : {}),
    };
  }

  private async normalizeInput(
    input: RestoreSessionArtifactInput,
    receivedSeq: number,
    trustedPublisherFromCaller: boolean,
    options: {
      metadataBudget?: 'user' | 'persisted';
      workspaceExpected?: WorkspaceStatusExpected;
      hashWorkspaceContent?: boolean;
      workspaceAccess?: 'metadata-only';
      workspaceStatus?: DaemonSessionArtifactStatus;
    } = {},
  ): Promise<NormalizedArtifact> {
    if (!input || typeof input !== 'object') {
      throw new SessionArtifactValidationError('Artifact must be an object');
    }
    const title = normalizeString(input.title, 'title', 200, true);
    const description = normalizeString(
      input.description,
      'description',
      1000,
      false,
    );
    const source = input.source ?? 'tool';
    if (source !== 'tool' && source !== 'hook' && source !== 'client') {
      throw new SessionArtifactValidationError(
        'source must be tool, hook, or client',
        'source',
      );
    }

    const trustedPublisher = trustedPublisherFromCaller;
    const workspacePath = input.workspacePath
      ? normalizeWorkspacePath(
          input.workspacePath,
          options.workspaceAccess === 'metadata-only'
            ? this.workspaceCwd
            : await this.getRealWorkspaceCwdForValidation(),
        )
      : undefined;
    const managedId = normalizeManagedId(input.managedId);
    const rawStorage = input.storage;
    const storage = inferStorage(rawStorage, {
      workspacePath,
      managedId,
      url: input.url,
      trustedPublisher,
    });
    const url = input.url
      ? normalizeArtifactUrl(input.url, trustedPublisher)
      : undefined;

    validateLocator(storage, {
      workspacePath,
      managedId,
      url,
      trustedPublisher,
    });

    let retention = normalizeRetention(input.retention, {
      persistenceAvailable: this.persistence !== undefined,
    });
    let retentionExplicit = input.retention !== undefined;
    const workspaceStatus = workspacePath
      ? options.workspaceAccess === 'metadata-only'
        ? {
            status: options.workspaceStatus ?? 'missing',
            ...(options.workspaceExpected?.sizeBytes !== undefined
              ? { sizeBytes: options.workspaceExpected.sizeBytes }
              : {}),
          }
        : await this.getInitialWorkspaceStatus(
            workspacePath,
            options.workspaceExpected,
            { hashContent: options.hashWorkspaceContent !== false },
          )
      : undefined;
    if (workspaceStatus?.escaped) {
      throw new SessionArtifactValidationError(
        'workspacePath must stay inside the workspace',
        'workspacePath',
      );
    }
    const metadata = withWorkspaceContentHashMetadata(
      normalizeMetadata(input.metadata, {
        budget: options.metadataBudget ?? 'user',
        trustedPublisher,
      }),
      workspaceStatus,
    );
    const kind = normalizeKind(
      input.kind ?? inferKind({ storage, workspacePath, url }),
    );
    const now = new Date().toISOString();
    const identityKey = buildIdentityKey({
      workspacePath,
      managedId,
      url,
    });
    const id = stableSessionArtifactId(this.sessionId, identityKey);
    const toolName = normalizeString(input.toolName, 'toolName', 200, false);
    if (
      isNonSnapshotPublishedFileUrl({
        kind,
        storage,
        url,
        managedId,
        metadata,
        source,
        toolName,
      })
    ) {
      const requestedRetention = retention;
      retention = 'ephemeral';
      retentionExplicit = false;
      writeStderrLine(
        `[artifacts] session=${this.sessionId} ` +
          'action=local_published_coerced_ephemeral ' +
          `artifactId=${id} requestedRetention=${requestedRetention}`,
      );
    }

    return {
      id,
      identityKey,
      receivedSeq,
      retentionExplicit,
      retentionSource: source,
      trustedPublisher,
      kind,
      storage,
      source,
      status: workspaceStatus?.status ?? 'available',
      ...(workspacePath && options.workspaceAccess !== 'metadata-only'
        ? { lastStatAt: Date.now() }
        : {}),
      title,
      description,
      workspacePath,
      managedId,
      url,
      mimeType: normalizeString(input.mimeType, 'mimeType', 120, false),
      sizeBytes:
        workspaceStatus?.sizeBytes !== undefined
          ? workspaceStatus.sizeBytes
          : input.sizeBytes !== undefined
            ? normalizeSizeBytes(input.sizeBytes)
            : undefined,
      metadata,
      retention,
      restoreState: 'live',
      ...(this.persistence === undefined && retention !== 'ephemeral'
        ? { persistenceWarning: 'persistence_unavailable' as const }
        : {}),
      clientRetained:
        source === 'client' &&
        (input.clientRetained !== undefined
          ? input.clientRetained === true
          : true),
      createdAt: now,
      updatedAt: now,
      toolCallId: normalizeString(input.toolCallId, 'toolCallId', 200, false),
      toolName,
      hookEventName: normalizeString(
        input.hookEventName,
        'hookEventName',
        200,
        false,
      ),
      clientId: normalizeString(input.clientId, 'clientId', 200, false),
    };
  }

  private shouldSuppressTombstonedUpsert(
    artifact: NormalizedArtifact,
  ): boolean {
    if (!this.tombstonedIds.has(artifact.id)) {
      return false;
    }
    const tombstonedClientId = this.tombstonedClientIds.get(artifact.id);
    // Tool/hook outputs are session-scoped and may be recreated by a later run
    // with the same identity after an explicit deletion.
    if (artifact.source !== 'client') {
      return false;
    }
    return !(
      artifact.retentionExplicit &&
      artifact.clientId !== undefined &&
      artifact.clientId === tombstonedClientId
    );
  }

  private async refreshWorkspaceStatuses(): Promise<void> {
    const now = Date.now();
    const staleWorkspaceArtifacts = Array.from(this.artifacts.values())
      .filter((artifact) => artifact.workspacePath)
      .filter((artifact) => needsWorkspaceStatusRefresh(artifact, now));

    await runInBatches(
      staleWorkspaceArtifacts,
      WORKSPACE_STATUS_REFRESH_BATCH_SIZE,
      (artifact) =>
        this.refreshWorkspaceStatus(artifact, {
          onError: 'missing',
          now,
        }),
    );
  }

  private applyStickyEphemeralOverride(
    artifact: NormalizedArtifact,
  ): NormalizedArtifact {
    if (
      !this.stickyEphemeralIds.has(artifact.id) ||
      artifact.retentionExplicit ||
      artifact.retention === 'ephemeral'
    ) {
      return artifact;
    }
    return {
      ...artifact,
      retention: 'ephemeral',
      retentionExplicit: true,
      persistenceWarning: 'sticky_override_active',
    };
  }

  private async getInitialWorkspaceStatus(
    workspacePath: string,
    expected?: WorkspaceStatusExpected,
    options: { hashContent: boolean } = { hashContent: true },
  ): Promise<{
    status: DaemonSessionArtifactStatus;
    sizeBytes?: number;
    sha256?: string;
    mtimeMs?: number;
    escaped?: boolean;
  }> {
    try {
      return await getWorkspaceStatus(
        workspacePath,
        this.getRealWorkspaceCwd(),
        expected,
        options,
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new SessionArtifactValidationError(
        `workspacePath could not be inspected: ${reason}`,
        'workspacePath',
      );
    }
  }

  private async refreshWorkspaceStatus(
    artifact: StoredArtifact,
    options: { onError: 'missing' | 'preserve'; now?: number },
  ): Promise<void> {
    if (!artifact.workspacePath) {
      return;
    }
    const previousStatus = artifact.status;
    const previousSizeBytes = artifact.sizeBytes;
    try {
      const status = await getWorkspaceStatus(
        artifact.workspacePath,
        this.getRealWorkspaceCwd(),
        {
          sizeBytes: recordedWorkspaceSizeBytes(artifact),
          mtimeMs: artifact.metadata?.[WORKSPACE_CONTENT_MTIME_MS_METADATA_KEY],
          sha256: artifact.metadata?.[WORKSPACE_CONTENT_SHA256_METADATA_KEY],
        },
      );
      const contentChanged = isWorkspaceContentChanged(artifact, status);
      artifact.status = contentChanged ? 'changed' : status.status;
      artifact.missingFromStatError = undefined;
      if (status.escaped) {
        artifact.status = 'missing';
        artifact.sizeBytes = undefined;
        artifact.hideWorkspacePath = true;
      } else if (status.status === 'missing') {
        artifact.sizeBytes = undefined;
      } else if (status.sizeBytes !== undefined) {
        if (
          artifact.status === 'changed' &&
          artifact.metadata?.[WORKSPACE_CONTENT_SIZE_BYTES_METADATA_KEY] ===
            undefined
        ) {
          const baseline = recordedWorkspaceSizeBytes(artifact);
          if (baseline !== undefined) {
            artifact.metadata = {
              ...artifact.metadata,
              [WORKSPACE_CONTENT_SIZE_BYTES_METADATA_KEY]: baseline,
            };
          }
        }
        artifact.sizeBytes = status.sizeBytes;
      }
      if (artifact.status === 'available' && !status.escaped) {
        artifact.metadata = withWorkspaceContentHashMetadata(
          artifact.metadata,
          {
            status: 'available',
            sha256: status.sha256,
            mtimeMs: status.mtimeMs,
            sizeBytes: status.sizeBytes,
          },
        );
      }
      artifact.lastStatAt = options.now ?? Date.now();
      const observationChanged =
        !status.escaped &&
        status.status !== 'missing' &&
        recordWorkspaceObservation(artifact, status);
      if (
        artifact.status !== previousStatus ||
        artifact.sizeBytes !== previousSizeBytes ||
        observationChanged
      ) {
        artifact.updatedAt = new Date(artifact.lastStatAt).toISOString();
      }
    } catch (error) {
      writeStderrLine(
        `[artifacts] session=${this.sessionId} action=status_refresh_failed artifactId=${artifact.id} reason=${JSON.stringify(
          error instanceof Error ? error.message : String(error),
        )}`,
      );
      if (options.onError === 'missing') {
        artifact.status = 'missing';
        artifact.sizeBytes = undefined;
        artifact.missingFromStatError = true;
        artifact.lastStatAt = options.now ?? Date.now();
        if (previousStatus !== 'missing' || previousSizeBytes !== undefined) {
          artifact.updatedAt = new Date(artifact.lastStatAt).toISOString();
        }
      }
      return;
    }
  }

  private async forgetVanishedAutoRecordedArtifacts(
    candidates?: readonly StoredArtifact[],
  ): Promise<void> {
    const vanished = (candidates ?? Array.from(this.artifacts.values())).filter(
      isVanishedAutoRecordedWorkspaceArtifact,
    );
    if (vanished.length === 0) {
      return;
    }
    const removedAt = new Date().toISOString();
    const changes: InternalSessionArtifactChange[] = vanished.map(
      (existing) => ({
        action: 'removed',
        artifactId: existing.id,
        artifact: toRemovedPublicArtifact(existing, removedAt),
        reason: 'eviction',
        durableTombstoneRequired:
          existing.durableTombstoneRequired ||
          existing.retention !== 'ephemeral'
            ? true
            : undefined,
        removedClientId: existing.clientId,
      }),
    );
    const needsDurableTombstone = changes.some(
      (change) => change.durableTombstoneRequired === true,
    );
    const before = this.cloneState();
    for (const artifact of vanished) {
      this.artifacts.delete(artifact.id);
    }
    try {
      await this.persistChanges(changes, needsDurableTombstone);
    } catch (error) {
      writeStderrLine(
        `[artifacts] session=${this.sessionId} action=vanish_forget_failed artifactIds=${JSON.stringify(
          vanished.map((artifact) => artifact.id),
        )} reason=${JSON.stringify(
          error instanceof Error ? error.message : String(error),
        )}`,
      );
      this.restoreState(before);
    }
  }

  private getRealWorkspaceCwd(): Promise<string> {
    if (!this.realWorkspaceCwdPromise) {
      const promise = fs.realpath(this.workspaceCwd).catch((error: unknown) => {
        if (this.realWorkspaceCwdPromise === promise) {
          this.realWorkspaceCwdPromise = undefined;
        }
        throw error;
      });
      this.realWorkspaceCwdPromise = promise;
    }
    return this.realWorkspaceCwdPromise;
  }

  private async getRealWorkspaceCwdForValidation(): Promise<string> {
    try {
      return await this.getRealWorkspaceCwd();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new SessionArtifactValidationError(
        `workspacePath could not be inspected: ${reason}`,
        'workspacePath',
      );
    }
  }

  private async reclaimSnapshotFiles(
    artifacts: ReadonlyArray<DaemonSessionArtifact | undefined>,
  ): Promise<void> {
    for (const artifact of artifacts) {
      if (!artifact) continue;
      const id = getWebPreviewSnapshotId(artifact);
      if (
        !id ||
        this.pendingSnapshotRemovals.has(id) ||
        [...this.artifacts.values()].some(
          (kept) => getWebPreviewSnapshotId(kept) === id,
        )
      )
        continue;
      try {
        await deleteArtifactSnapshot(
          artifact,
          this.runtimeBaseDir,
          this.sessionId,
        );
      } catch {
        // Reclamation must never break the store's removal paths.
      }
    }
  }

  private async evictOverflow(
    createdIds: Set<string>,
    changes: SessionArtifactChange[],
    strict = false,
  ): Promise<{
    removed: SessionArtifactChange[];
    droppedCreated: number;
    droppedArtifacts: DaemonSessionArtifact[];
  }> {
    const removed: SessionArtifactChange[] = [];
    const droppedArtifacts: DaemonSessionArtifact[] = [];
    if (this.artifacts.size <= this.maxArtifacts) {
      return { removed, droppedCreated: 0, droppedArtifacts };
    }

    const createdInThisBatch = new Set(createdIds);
    const candidates = Array.from(this.artifacts.values()).filter(
      (artifact) => !createdInThisBatch.has(artifact.id),
    );
    const now = Date.now();
    const staleWorkspaceCandidates = candidates
      .filter((artifact) => artifact.workspacePath)
      .filter((artifact) => needsWorkspaceStatusRefresh(artifact, now));
    await runInBatches(
      staleWorkspaceCandidates,
      WORKSPACE_STATUS_REFRESH_BATCH_SIZE,
      (artifact) =>
        this.refreshWorkspaceStatus(artifact, { onError: 'preserve', now }),
    );
    const sourceCounts = countByRetentionSource(this.artifacts.values());

    while (this.artifacts.size > this.maxArtifacts) {
      const artifact = selectEvictionCandidate(candidates, sourceCounts);
      if (!artifact) break;
      this.artifacts.delete(artifact.id);
      candidates.splice(candidates.indexOf(artifact), 1);
      sourceCounts[artifact.retentionSource]--;
      removePriorChange(changes, artifact.id);
      removed.push({
        action: 'removed',
        artifactId: artifact.id,
        artifact: toRemovedPublicArtifact(artifact),
        durableTombstoneRequired: artifact.durableTombstoneRequired,
        reason: 'eviction',
      });
    }

    const overflowCreated = Array.from(this.artifacts.values())
      .filter((artifact) => createdInThisBatch.has(artifact.id))
      .sort((a, b) => b.receivedSeq - a.receivedSeq);
    if (
      strict &&
      overflowCreated.length > 0 &&
      this.artifacts.size > this.maxArtifacts
    ) {
      throw new SessionArtifactValidationError(
        'artifact store is full; no eviction candidate is available',
        'artifactId',
      );
    }
    let droppedCreated = 0;
    for (const artifact of overflowCreated) {
      if (this.artifacts.size <= this.maxArtifacts) {
        break;
      }
      this.artifacts.delete(artifact.id);
      droppedCreated++;
      droppedArtifacts.push(toPublicArtifact(artifact));
      writeStderrLine(
        `[artifacts] session=${this.sessionId} action=dropped reason="max artifacts exceeded" artifactId=${artifact.id}`,
      );
      removePriorChange(changes, artifact.id);
    }

    return { removed, droppedCreated, droppedArtifacts };
  }
}

function coalesceByIdentity(
  artifacts: NormalizedArtifact[],
): NormalizedArtifact[] {
  const byId = new Map<string, NormalizedArtifact>();
  for (const artifact of artifacts) {
    const existing = byId.get(artifact.id);
    if (!existing) {
      byId.set(artifact.id, artifact);
      continue;
    }
    byId.set(artifact.id, mergeBatchArtifact(existing, artifact));
  }
  return Array.from(byId.values()).sort(
    (a, b) => a.receivedSeq - b.receivedSeq,
  );
}

function mergeBatchArtifact(
  existing: NormalizedArtifact,
  next: NormalizedArtifact,
): NormalizedArtifact {
  const publishedUpgrade =
    existing.storage !== 'published' &&
    next.storage === 'published' &&
    next.trustedPublisher;
  if (publishedUpgrade) {
    const merged: NormalizedArtifact = {
      ...existing,
      id: next.id,
      identityKey: next.identityKey,
      kind: next.kind,
      storage: 'published',
      status: next.status,
      title: next.title,
      description: next.description,
      managedId: next.managedId ?? existing.managedId,
      url: next.url ?? existing.url,
      mimeType: next.mimeType ?? existing.mimeType,
      sizeBytes: next.sizeBytes ?? existing.sizeBytes,
      metadata: mergeMetadata(existing, next),
      trustedPublisher: true,
      createdAt: existing.createdAt,
      receivedSeq: existing.receivedSeq,
      retentionExplicit: existing.retentionExplicit || next.retentionExplicit,
      retentionSource: existing.retentionSource,
      retention: mergeRetention(existing, next),
      restoreState: 'live',
      persistenceWarning:
        existing.persistenceWarning ?? next.persistenceWarning,
      persistedAt: existing.persistedAt ?? next.persistedAt,
      clientRetained: existing.clientRetained || next.clientRetained,
      lastStatAt: undefined,
    };
    delete merged.workspacePath;
    coerceNonSnapshotPublishedFile(merged);
    return merged;
  }
  const refreshDisplay =
    existing.storage === 'workspace' &&
    next.storage === 'workspace' &&
    shouldRefreshWorkspaceDisplay(next, existing);
  const metadata = mergeMetadata(existing, next);
  const merged: NormalizedArtifact = {
    ...existing,
    title: refreshDisplay ? next.title : existing.title,
    description: refreshDisplay
      ? descriptionOnWorkspaceRefresh(existing.description, next)
      : existing.description,
    toolName: refreshDisplay ? next.toolName : existing.toolName,
    source: refreshDisplay ? next.source : existing.source,
    hookEventName: refreshDisplay ? next.hookEventName : existing.hookEventName,
    toolCallId:
      refreshDisplay || isLatestWorkspaceWrite(existing, next)
        ? next.toolCallId
        : existing.toolCallId,
    status: next.status,
    sizeBytes: mergeSizeBytes(existing, next),
    metadata: stripDerivedFromTitleMarker(
      refreshDisplay ? stripExpandedFromDirectoryMarker(metadata) : metadata,
    ),
    clientRetained: existing.clientRetained || next.clientRetained,
    trustedPublisher: existing.trustedPublisher || next.trustedPublisher,
    retentionExplicit: existing.retentionExplicit || next.retentionExplicit,
    retention: mergeRetention(existing, next),
    lastStatAt: next.lastStatAt ?? existing.lastStatAt,
  };
  coerceNonSnapshotPublishedFile(merged);
  return merged;
}

function mergeArtifact(
  existing: StoredArtifact,
  incoming: NormalizedArtifact,
): { artifact: StoredArtifact; changed: boolean } {
  const now = new Date().toISOString();
  const publishedUpgrade =
    existing.storage !== 'published' &&
    incoming.storage === 'published' &&
    incoming.trustedPublisher;
  const publishedRefresh =
    existing.storage === 'published' &&
    incoming.storage === 'published' &&
    incoming.trustedPublisher &&
    incoming.managedId !== undefined &&
    incoming.managedId === existing.managedId;
  const publishedUpdate = publishedUpgrade || publishedRefresh;
  const next: StoredArtifact = {
    ...existing,
    id: publishedUpdate ? incoming.id : existing.id,
    identityKey: publishedUpdate ? incoming.identityKey : existing.identityKey,
    kind: publishedUpdate ? incoming.kind : existing.kind,
    storage: publishedUpgrade ? 'published' : existing.storage,
    status:
      existing.storage === 'published' && !publishedUpdate
        ? existing.status
        : incoming.status,
    managedId: publishedUpdate
      ? (incoming.managedId ?? existing.managedId)
      : existing.managedId,
    url: publishedUpdate ? (incoming.url ?? existing.url) : existing.url,
    workspacePath:
      publishedUpdate || existing.storage === 'published'
        ? undefined
        : (existing.workspacePath ?? incoming.workspacePath),
    hideWorkspacePath:
      publishedUpdate ||
      existing.storage === 'published' ||
      incoming.workspacePath
        ? undefined
        : existing.hideWorkspacePath,
    mimeType: publishedUpdate
      ? (incoming.mimeType ?? existing.mimeType)
      : existing.mimeType,
    sizeBytes:
      existing.storage === 'published' && !publishedUpdate
        ? existing.sizeBytes
        : mergeSizeBytes(existing, incoming),
    metadata:
      existing.storage === 'published' && !publishedUpdate
        ? existing.metadata
        : stripDerivedFromTitleMarker(mergeMetadata(existing, incoming)),
    retention: mergeRetention(existing, incoming),
    restoreState: 'live',
    persistenceWarning:
      incoming.retentionExplicit && incoming.retention !== 'ephemeral'
        ? incoming.persistenceWarning
        : (existing.persistenceWarning ?? incoming.persistenceWarning),
    persistedAt:
      incoming.retentionExplicit && incoming.retention === 'ephemeral'
        ? undefined
        : (existing.persistedAt ?? incoming.persistedAt),
    source: existing.source,
    retentionSource: existing.retentionSource,
    trustedPublisher: existing.trustedPublisher || incoming.trustedPublisher,
    clientRetained: existing.clientRetained || incoming.clientRetained,
    lastStatAt:
      publishedUpdate || existing.storage === 'published'
        ? undefined
        : (incoming.lastStatAt ?? existing.lastStatAt),
    updatedAt: existing.updatedAt,
    lastObservedSha256: undefined,
    lastObservedSizeBytes: undefined,
    lastObservedMtimeMs: undefined,
  };

  if (publishedUpdate) {
    next.title = incoming.title;
    next.description = incoming.description;
    delete next.workspacePath;
    delete next.hideWorkspacePath;
  } else if (
    existing.storage === 'workspace' &&
    incoming.storage === 'workspace' &&
    shouldRefreshWorkspaceDisplay(incoming, existing)
  ) {
    // Workspace re-records keep the same locator identity. Explicit
    // record_artifact (or the same producer) may refresh the display
    // name; write_file/hook auto-records must not clobber it.
    next.title = incoming.title;
    next.description = descriptionOnWorkspaceRefresh(
      existing.description,
      incoming,
    );
    next.toolCallId = incoming.toolCallId;
    next.toolName = incoming.toolName;
    next.source = incoming.source;
    next.hookEventName = incoming.hookEventName;
    next.metadata = stripDerivedFromTitleMarker(
      stripExpandedFromDirectoryMarker(next.metadata),
    );
  }
  if (isLatestWorkspaceWrite(existing, incoming)) {
    next.toolCallId = incoming.toolCallId;
  }

  coerceMergedPublishedFile(next, wasDurablyJournaled(existing));

  const changed = !publicArtifactsEqual(
    toPublicArtifact(existing),
    toPublicArtifact(next),
  );
  if (changed) {
    next.updatedAt = now;
  }
  return { artifact: changed ? next : existing, changed };
}

function shouldRecordEphemeralUnpin(
  existing: StoredArtifact,
  incoming: NormalizedArtifact,
): boolean {
  return (
    incoming.retentionExplicit &&
    incoming.retention === 'ephemeral' &&
    (existing.retention !== 'ephemeral' ||
      existing.persistedAt !== undefined ||
      existing.durableTombstoneRequired === true)
  );
}

function stripExpandedFromDirectoryMarker(
  metadata: Record<string, string | number | boolean | null> | undefined,
): Record<string, string | number | boolean | null> | undefined {
  if (metadata?.['expandedFromDirectory'] !== true) {
    return metadata;
  }
  const { expandedFromDirectory: _dropped, ...rest } = metadata;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

function descriptionOnWorkspaceRefresh(
  existingDescription: string | undefined,
  incoming: Pick<NormalizedArtifact, 'description' | 'metadata'>,
): string | undefined {
  if (incoming.metadata?.['derivedFromTitle'] === true) {
    return existingDescription ?? incoming.description;
  }
  return incoming.description ?? existingDescription;
}

function stripDerivedFromTitleMarker(
  metadata: Record<string, string | number | boolean | null> | undefined,
): Record<string, string | number | boolean | null> | undefined {
  if (metadata?.['derivedFromTitle'] !== true) {
    return metadata;
  }
  const { derivedFromTitle: _dropped, ...rest } = metadata;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

function shouldRefreshWorkspaceDisplay(
  incoming: Pick<
    NormalizedArtifact,
    'toolName' | 'source' | 'hookEventName' | 'metadata'
  >,
  existing: Pick<NormalizedArtifact, 'toolName' | 'source' | 'hookEventName'>,
): boolean {
  if (incoming.metadata?.['expandedFromDirectory'] === true) {
    return false;
  }
  if (incoming.toolName === 'record_artifact' && incoming.source !== 'hook') {
    return true;
  }
  if (!incoming.toolName) {
    return true;
  }
  return (
    incoming.toolName === existing.toolName &&
    incoming.source === existing.source &&
    incoming.hookEventName === existing.hookEventName
  );
}

export function publicArtifactsEqual(
  a: DaemonSessionArtifact,
  b: DaemonSessionArtifact,
): boolean {
  return (
    a.id === b.id &&
    a.kind === b.kind &&
    a.storage === b.storage &&
    a.source === b.source &&
    a.status === b.status &&
    a.title === b.title &&
    a.description === b.description &&
    a.workspacePath === b.workspacePath &&
    a.managedId === b.managedId &&
    a.url === b.url &&
    a.mimeType === b.mimeType &&
    a.sizeBytes === b.sizeBytes &&
    metadataEqual(a.metadata, b.metadata) &&
    a.retention === b.retention &&
    a.restoreState === b.restoreState &&
    a.persistenceWarning === b.persistenceWarning &&
    a.persistedAt === b.persistedAt &&
    a.clientRetained === b.clientRetained &&
    a.createdAt === b.createdAt &&
    a.updatedAt === b.updatedAt &&
    a.toolCallId === b.toolCallId &&
    a.toolName === b.toolName &&
    a.hookEventName === b.hookEventName &&
    a.clientId === b.clientId
  );
}

function metadataEqual(
  a: Record<string, string | number | boolean | null> | undefined,
  b: Record<string, string | number | boolean | null> | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((key) => Object.hasOwn(b, key) && a[key] === b[key]);
}

function mergeSizeBytes(
  existing: DaemonSessionArtifact,
  incoming: DaemonSessionArtifact,
): number | undefined {
  if (incoming.sizeBytes !== undefined) {
    return incoming.sizeBytes;
  }
  if (incoming.workspacePath && incoming.status === 'missing') {
    return undefined;
  }
  return existing.sizeBytes;
}

function strongestRetention(
  a: DaemonSessionArtifactRetention,
  b: DaemonSessionArtifactRetention,
): DaemonSessionArtifactRetention {
  const rank: Record<DaemonSessionArtifactRetention, number> = {
    ephemeral: 0,
    restorable: 1,
  };
  return rank[b] > rank[a] ? b : a;
}

function mergeRetention(
  existing: Pick<StoredArtifact, 'retention' | 'retentionExplicit'>,
  incoming: Pick<NormalizedArtifact, 'retention' | 'retentionExplicit'>,
): DaemonSessionArtifactRetention {
  if (incoming.retentionExplicit && incoming.retention === 'ephemeral') {
    return 'ephemeral';
  }
  if (
    existing.retentionExplicit &&
    existing.retention === 'ephemeral' &&
    !incoming.retentionExplicit
  ) {
    return 'ephemeral';
  }
  return strongestRetention(existing.retention, incoming.retention);
}

function mergeMetadata(
  existing: DaemonSessionArtifact,
  incoming: NormalizedArtifact,
): Record<string, string | number | boolean | null> | undefined {
  // A file write from another producer only re-baselines the content.
  const fingerprintsOnly = incoming.source !== existing.source;
  if (
    !incoming.metadata ||
    incoming.source === 'hook' ||
    (fingerprintsOnly && !isWorkspaceAutoRecordInput(incoming))
  ) {
    return existing.metadata;
  }
  const merged = { ...(existing.metadata ?? {}) };
  let changed = false;
  for (const [key, value] of Object.entries(incoming.metadata)) {
    if (isAdoptableContentFingerprintKey(key) && merged[key] !== value) {
      merged[key] = value;
      changed = true;
    } else if (!fingerprintsOnly && !Object.hasOwn(merged, key)) {
      merged[key] = value;
      changed = true;
    }
  }
  if (!changed) {
    return existing.metadata;
  }
  if (!isMetadataWithinLimit(merged)) {
    writeStderrLine(
      `[artifacts] action=metadata_merge_dropped artifactId=${incoming.id} reason="metadata limit exceeded"`,
    );
    return existing.metadata;
  }
  return merged;
}

function isMetadataWithinLimit(
  metadata: Record<string, string | number | boolean | null>,
): boolean {
  return metadataBudgetBytes(metadata, 'persisted') <= 4096;
}

function countByRetentionSource(
  artifacts: Iterable<StoredArtifact>,
): Record<DaemonSessionArtifactSource, number> {
  const counts: Record<DaemonSessionArtifactSource, number> = {
    tool: 0,
    client: 0,
    hook: 0,
  };
  for (const artifact of artifacts) {
    counts[artifact.retentionSource]++;
  }
  return counts;
}

function isWorkspaceAutoRecordInput(
  artifact: Pick<SessionArtifactInput, 'source' | 'toolName'>,
): boolean {
  return (
    (artifact.source ?? 'tool') === 'tool' &&
    isWorkspaceAutoRecordToolName(artifact.toolName)
  );
}

/**
 * The latest file write owns the turn attribution even when it may not
 * refresh the display fields of an artifact another producer created.
 */
function isLatestWorkspaceWrite(
  existing: Pick<NormalizedArtifact, 'storage'>,
  incoming: NormalizedArtifact,
): boolean {
  return (
    existing.storage === 'workspace' &&
    isWorkspaceAutoRecordInput(incoming) &&
    Boolean(incoming.toolCallId)
  );
}

function isWorkspaceAutoRecordToolName(toolName: string | undefined): boolean {
  return (
    toolName !== undefined && WORKSPACE_AUTO_RECORD_TOOL_NAMES.has(toolName)
  );
}

function isVanishedAutoRecordedWorkspaceArtifact(
  artifact: StoredArtifact,
): boolean {
  return (
    isWorkspaceAutoRecordToolName(artifact.toolName) &&
    artifact.workspacePath !== undefined &&
    artifact.status === 'missing' &&
    artifact.missingFromStatError !== true &&
    artifact.hideWorkspacePath !== true
  );
}

function shouldRefreshWorkspaceStatus(
  artifact: StoredArtifact,
  now: number,
): boolean {
  return (
    artifact.lastStatAt === undefined ||
    now - artifact.lastStatAt >= WORKSPACE_STATUS_REFRESH_TTL_MS
  );
}

function needsWorkspaceStatusRefresh(
  artifact: StoredArtifact,
  now: number,
): boolean {
  return (
    shouldRefreshWorkspaceStatus(artifact, now) ||
    shouldRecheckWriteFilePresence(artifact)
  );
}

function shouldRecheckWriteFilePresence(artifact: StoredArtifact): boolean {
  return (
    isWorkspaceAutoRecordToolName(artifact.toolName) &&
    (artifact.status === 'available' ||
      (artifact.status === 'missing' &&
        artifact.missingFromStatError !== true &&
        artifact.hideWorkspacePath !== true))
  );
}

function selectEvictionCandidate(
  candidates: StoredArtifact[],
  sourceCounts: Record<DaemonSessionArtifactSource, number>,
): StoredArtifact | undefined {
  return (
    oldest(
      candidates,
      (artifact) =>
        artifact.status === 'missing' &&
        artifact.missingFromStatError !== true &&
        !artifact.clientRetained,
    ) ??
    oldest(
      candidates,
      (artifact) =>
        !artifact.clientRetained &&
        sourceCounts[artifact.retentionSource] >
          SOURCE_RESERVATIONS[artifact.retentionSource],
    ) ??
    oldest(candidates, (artifact) => !artifact.clientRetained) ??
    oldest(candidates)
  );
}

function oldest(
  artifacts: StoredArtifact[],
  predicate: (artifact: StoredArtifact) => boolean = () => true,
): StoredArtifact | undefined {
  let selected: StoredArtifact | undefined;
  for (const artifact of artifacts) {
    if (!predicate(artifact)) {
      continue;
    }
    if (!selected || compareOldest(artifact, selected) < 0) {
      selected = artifact;
    }
  }
  return selected;
}

function compareOldest(a: StoredArtifact, b: StoredArtifact): number {
  const created = a.createdAt.localeCompare(b.createdAt);
  if (created !== 0) return created;
  return a.insertSeq - b.insertSeq;
}

function removePriorChange(
  changes: SessionArtifactChange[],
  artifactId: string,
): void {
  const index = changes.findIndex((change) => change.artifactId === artifactId);
  if (index >= 0) {
    changes.splice(index, 1);
  }
}

function toPublicArtifact(
  artifact: StoredArtifact | DaemonSessionArtifact,
): DaemonSessionArtifact {
  const hideWorkspacePath =
    'hideWorkspacePath' in artifact && artifact.hideWorkspacePath === true;
  const {
    id,
    kind,
    storage,
    source,
    status,
    title,
    description,
    workspacePath,
    managedId,
    url,
    mimeType,
    sizeBytes,
    metadata,
    retention,
    restoreState,
    persistenceWarning,
    persistedAt,
    clientRetained,
    createdAt,
    updatedAt,
    toolCallId,
    toolName,
    hookEventName,
  } = artifact;
  return {
    id,
    kind,
    storage,
    source,
    status,
    title,
    ...(description ? { description } : {}),
    ...(workspacePath && !hideWorkspacePath ? { workspacePath } : {}),
    ...(managedId ? { managedId } : {}),
    ...(url ? { url } : {}),
    ...(mimeType ? { mimeType } : {}),
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    ...(metadata ? { metadata } : {}),
    retention,
    ...(restoreState ? { restoreState } : {}),
    ...(persistenceWarning ? { persistenceWarning } : {}),
    ...(persistedAt ? { persistedAt } : {}),
    clientRetained,
    createdAt,
    updatedAt,
    ...(toolCallId ? { toolCallId } : {}),
    ...(toolName ? { toolName } : {}),
    ...(hookEventName ? { hookEventName } : {}),
  };
}

function toRemovedPublicArtifact(
  artifact: StoredArtifact,
  removedAt: string = new Date().toISOString(),
): DaemonSessionArtifact {
  return { ...toPublicArtifact(artifact), updatedAt: removedAt };
}

function persistedArtifactToInput(
  artifact: PersistedSessionArtifact,
): RestoreSessionArtifactInput {
  return {
    title: artifact.title,
    kind: artifact.kind,
    storage: artifact.storage,
    description: artifact.description,
    workspacePath: artifact.workspacePath,
    managedId: artifact.managedId,
    url: artifact.url,
    mimeType: artifact.mimeType,
    sizeBytes: artifact.sizeBytes,
    metadata: artifact.metadata,
    source: artifact.source,
    retention: artifact.retention,
    clientRetained: artifact.clientRetained,
    toolCallId: artifact.toolCallId,
    toolName: artifact.toolName,
    hookEventName: artifact.hookEventName,
  };
}

function workspaceExpectedFromArtifact(
  artifact: PersistedSessionArtifact,
): WorkspaceStatusExpected | undefined {
  if (!artifact.workspacePath) {
    return undefined;
  }
  return {
    sizeBytes: recordedWorkspaceSizeBytes(artifact),
    mtimeMs: artifact.metadata?.[WORKSPACE_CONTENT_MTIME_MS_METADATA_KEY],
    sha256: artifact.metadata?.[WORKSPACE_CONTENT_SHA256_METADATA_KEY],
  };
}

function toPersistedChange(
  change: SessionArtifactChange,
  recordedAt: string,
): SessionArtifactEventRecordPayload['changes'][number] {
  return {
    action: change.action,
    artifactId: change.artifactId,
    ...(change.artifact
      ? { artifact: toPersistedArtifact(change.artifact, recordedAt) }
      : {}),
    ...(change.reason ? { reason: change.reason } : {}),
  };
}

function toPersistedArtifact(
  artifact: DaemonSessionArtifact,
  recordedAt: string,
): PersistedSessionArtifact {
  return {
    id: artifact.id,
    kind: artifact.kind,
    storage: artifact.storage,
    source: artifact.source,
    status: artifact.status === 'changed' ? 'available' : artifact.status,
    title: artifact.title,
    ...(artifact.description ? { description: artifact.description } : {}),
    ...(artifact.workspacePath
      ? { workspacePath: artifact.workspacePath }
      : {}),
    ...(artifact.managedId ? { managedId: artifact.managedId } : {}),
    ...(artifact.url ? { url: artifact.url } : {}),
    ...(artifact.mimeType ? { mimeType: artifact.mimeType } : {}),
    ...(artifact.sizeBytes !== undefined
      ? { sizeBytes: artifact.sizeBytes }
      : {}),
    ...(artifact.metadata ? { metadata: artifact.metadata } : {}),
    retention: artifact.retention,
    clientRetained: artifact.clientRetained,
    createdAt: artifact.createdAt,
    updatedAt: artifact.updatedAt,
    persistedAt: artifact.persistedAt ?? recordedAt,
    ...(artifact.toolCallId ? { toolCallId: artifact.toolCallId } : {}),
    ...(artifact.toolName ? { toolName: artifact.toolName } : {}),
    ...(artifact.hookEventName
      ? { hookEventName: artifact.hookEventName }
      : {}),
  };
}

function isFileArtifactUrl(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  try {
    return new URL(raw).protocol === 'file:';
  } catch {
    return false;
  }
}

function isNonSnapshotFileLocator(
  artifact: Partial<PersistedSessionArtifact>,
): boolean {
  return isFileArtifactUrl(artifact.url) && !getWebPreviewSnapshotId(artifact);
}

// The restorable set: what a cold open rebuilds from the journal on the
// happy path. Shared by the snapshot payload and the event payload's
// summary count; the exclusion itself is the core predicate the load-time
// sidecar seed also calls, so the two counts cannot drift. The count can
// lag the journal on the designed persistence-failure path: a live-only
// downgrade keeps a previously journaled artifact restorable in the
// journal while the live map holds it ephemeral, so a later event stamps
// the live restorable set (without it) until the next snapshot converges
// the journal or the load-time seed heals the sidecar from the rebuilt
// snapshot. Best-effort metadata: the lag costs a list count, never
// correctness.
function isRestorableArtifact(artifact: StoredArtifact): boolean {
  return (
    artifact.retention !== 'ephemeral' &&
    !isNonSnapshotPublishedFileUrl(artifact)
  );
}

function artifactIdMatchesIdentity(
  sessionId: string,
  artifact: Partial<PersistedSessionArtifact>,
): boolean {
  const identityKey = sessionArtifactIdentityKey(artifact);
  return (
    identityKey !== undefined &&
    artifact.id === stableSessionArtifactId(sessionId, identityKey)
  );
}

function wasDurablyJournaled(artifact: {
  durableTombstoneRequired?: boolean;
  persistedAt?: string;
}): boolean {
  return (
    artifact.durableTombstoneRequired === true ||
    artifact.persistedAt !== undefined
  );
}

function coerceNonSnapshotPublishedFile<
  T extends {
    retention: DaemonSessionArtifactRetention;
    retentionExplicit?: boolean;
    durableTombstoneRequired?: boolean;
    persistedAt?: string;
  },
>(artifact: T): void {
  if (!isNonSnapshotPublishedFileUrl(artifact)) return;
  artifact.retention = 'ephemeral';
  artifact.retentionExplicit = false;
  artifact.durableTombstoneRequired = undefined;
  artifact.persistedAt = undefined;
}

function coerceMergedPublishedFile<
  T extends {
    retention: DaemonSessionArtifactRetention;
    retentionExplicit?: boolean;
    durableTombstoneRequired?: boolean;
    persistedAt?: string;
  },
>(artifact: T, wasDurable: boolean): void {
  coerceNonSnapshotPublishedFile(artifact);
  if (wasDurable && isNonSnapshotPublishedFileUrl(artifact)) {
    artifact.durableTombstoneRequired = true;
  }
}

function isWebPreviewSnapshotLocator(
  artifact: Partial<PersistedSessionArtifact>,
): boolean {
  return (
    getWebPreviewSnapshotId({
      ...artifact,
      source: 'tool',
      toolName: 'artifact',
    }) !== undefined
  );
}

function isExpectedExpiredLocalPublishedArtifact(
  sessionId: string,
  artifact: Partial<PersistedSessionArtifact>,
): boolean {
  return (
    isNonSnapshotPublishedFileUrl(artifact) &&
    !isWebPreviewSnapshotLocator(artifact) &&
    artifact.kind === 'html' &&
    artifactIdMatchesIdentity(sessionId, artifact)
  );
}

function isArtifactSnapshotCompletenessWarning(warning: string): boolean {
  if (warning.startsWith('skipped stale event sequence ')) return false;
  return (
    warning.startsWith('skipped ') || warning.includes(' list truncated to ')
  );
}

function shouldCommitBeforeDurablePersistence(
  change: SessionArtifactChange,
): boolean {
  return (
    change.action === 'removed' && change.durableTombstoneRequired === true
  );
}

function isDurablePersistenceChange(change: SessionArtifactChange): boolean {
  if (change.action === 'removed' && change.durableTombstoneRequired === true) {
    return true;
  }
  if (!change.artifact) return false;
  if (isNonSnapshotPublishedFileUrl(change.artifact)) return false;
  return (
    change.artifact.retention !== 'ephemeral' ||
    change.artifact.persistenceWarning === 'persistence_unavailable'
  );
}

function stripDurableTombstoneMarkers(changes: SessionArtifactChange[]): void {
  for (const change of changes) {
    delete change.durableTombstoneRequired;
    delete (change as InternalSessionArtifactChange).removedClientId;
  }
}

function detailsForRestoreWarnings(
  warnings: readonly string[],
): SessionArtifactWarningDetail[] {
  return warnings.map((warning) => {
    if (warning.startsWith(RESTORE_FAILED_WARNING_PREFIX)) {
      return {
        code: 'ARTIFACT_RESTORE_FAILED',
        operation: 'restore',
        durability: 'unavailable',
        retryable: true,
        message: warning,
      };
    }
    if (warning.startsWith(RESTORE_PARTIAL_FAILED_WARNING_PREFIX)) {
      return {
        code: 'ARTIFACT_RESTORE_PARTIAL_FAILED',
        operation: 'restore',
        durability: 'live_only',
        retryable: true,
        message: warning,
      };
    }
    return {
      code: 'ARTIFACT_WARNING',
      operation: 'restore',
      message: warning,
    };
  });
}

function detailsForPersistenceWarnings(
  warnings: readonly string[],
  changes: readonly SessionArtifactChange[],
  operation: SessionArtifactWarningDetail['operation'],
): SessionArtifactWarningDetail[] {
  if (warnings.length === 0) return [];
  const artifactIds = changes
    .filter(isDurablePersistenceChange)
    .map((change) => change.artifactId);
  return warnings.map((warning) => {
    if (
      warning ===
      'artifact persistence unavailable; durable artifacts kept ephemeral'
    ) {
      return {
        code: 'ARTIFACT_PERSISTENCE_UNAVAILABLE',
        operation,
        artifactIds,
        durability: 'live_only',
        retryable: false,
        message: warning,
      };
    }
    if (warning === 'artifact removal not persisted; live removal kept') {
      return {
        code: 'ARTIFACT_REMOVAL_NOT_PERSISTED',
        operation,
        artifactIds,
        durability: 'live_only',
        retryable: true,
        message: warning,
      };
    }
    return {
      code: 'ARTIFACT_WARNING',
      operation,
      artifactIds,
      message: warning,
    };
  });
}

function persistenceFailureDetail(options: {
  message: string;
  operation: SessionArtifactWarningDetail['operation'];
  artifactIds: string[];
  error: unknown;
}): SessionArtifactWarningDetail {
  const unavailable =
    options.error instanceof SessionArtifactValidationError &&
    options.error.message === 'artifact persistence is unavailable';
  return {
    code: unavailable
      ? 'ARTIFACT_PERSISTENCE_UNAVAILABLE'
      : 'ARTIFACT_PERSISTENCE_WRITE_FAILED',
    operation: options.operation,
    artifactIds: options.artifactIds,
    durability: 'unavailable',
    retryable: !unavailable,
    message: options.message,
  };
}

function cloneStoredArtifact(artifact: StoredArtifact): StoredArtifact {
  return {
    ...artifact,
    ...(artifact.metadata ? { metadata: { ...artifact.metadata } } : {}),
  };
}

function inferStorage(
  requested: unknown,
  locators: {
    workspacePath?: string;
    managedId?: string;
    url?: string;
    trustedPublisher: boolean;
  },
): DaemonSessionArtifactStorage {
  if (requested !== undefined && typeof requested !== 'string') {
    throw new SessionArtifactValidationError(
      'storage must be a string',
      'storage',
    );
  }
  if (requested) {
    if (
      requested !== 'workspace' &&
      requested !== 'external_url' &&
      requested !== 'managed' &&
      requested !== 'published'
    ) {
      throw new SessionArtifactValidationError(
        'storage must be workspace, external_url, managed, or published',
        'storage',
      );
    }
    return requested as DaemonSessionArtifactStorage;
  }
  if (locators.workspacePath) return 'workspace';
  if (locators.managedId) return 'managed';
  if (locators.url && locators.trustedPublisher) return 'published';
  return 'external_url';
}

function normalizeKind(kind: unknown): DaemonSessionArtifactKind {
  if (
    kind === 'file' ||
    kind === 'link' ||
    kind === 'html' ||
    kind === 'image' ||
    kind === 'video' ||
    kind === 'audio' ||
    kind === 'pdf' ||
    kind === 'notebook' ||
    kind === 'document' ||
    kind === 'other'
  ) {
    return kind;
  }
  throw new SessionArtifactValidationError(
    'kind must be a supported artifact kind',
    'kind',
  );
}

function validateLocator(
  storage: DaemonSessionArtifactStorage,
  locators: {
    workspacePath?: string;
    managedId?: string;
    url?: string;
    trustedPublisher: boolean;
  },
): void {
  if (storage === 'published') {
    if (!locators.trustedPublisher) {
      throw new SessionArtifactValidationError(
        'published artifacts are reserved for trusted publishers',
        'storage',
      );
    }
    if (!locators.url) {
      throw new SessionArtifactValidationError(
        'published artifacts require url',
        'url',
      );
    }
    if (locators.workspacePath) {
      throw new SessionArtifactValidationError(
        'published artifacts cannot include workspacePath',
        'workspacePath',
      );
    }
    return;
  }

  const locatorCount = [
    locators.workspacePath,
    locators.managedId,
    locators.url,
  ].filter(Boolean).length;
  if (locatorCount !== 1) {
    throw new SessionArtifactValidationError(
      'provide exactly one of workspacePath, managedId, or url',
    );
  }
  if (storage === 'workspace' && !locators.workspacePath) {
    throw new SessionArtifactValidationError(
      'workspace storage requires workspacePath',
      'workspacePath',
    );
  }
  if (storage === 'managed' && !locators.managedId) {
    throw new SessionArtifactValidationError(
      'managed storage requires managedId',
      'managedId',
    );
  }
  if (storage === 'external_url' && !locators.url) {
    throw new SessionArtifactValidationError(
      'external_url storage requires url',
      'url',
    );
  }
}

function buildIdentityKey(input: {
  workspacePath?: string;
  managedId?: string;
  url?: string;
}): string {
  if (input.workspacePath) return `workspace:${input.workspacePath}`;
  if (input.managedId) return `managed:${input.managedId}`;
  if (input.url) return `url:${input.url}`;
  throw new SessionArtifactValidationError(
    'artifact identity requires workspacePath, managedId, or url',
  );
}

function managedIdForWorkspacePath(
  workspaceCwd: string,
  workspacePath: string,
): string {
  return createHash('sha1')
    .update(path.resolve(workspaceCwd, workspacePath))
    .digest('hex')
    .slice(0, 16);
}

function normalizeString(
  value: unknown,
  field: string,
  maxLength: number,
  required: true,
): string;
function normalizeString(
  value: unknown,
  field: string,
  maxLength: number,
  required: false,
): string | undefined;
function normalizeString(
  value: unknown,
  field: string,
  maxLength: number,
  required: boolean,
): string | undefined {
  if (value === undefined || value === null) {
    if (required) {
      throw new SessionArtifactValidationError(`${field} is required`, field);
    }
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new SessionArtifactValidationError(
      `${field} must be a string`,
      field,
    );
  }
  const trimmed = value.trim();
  if (!trimmed) {
    if (required) {
      throw new SessionArtifactValidationError(`${field} is required`, field);
    }
    return undefined;
  }
  if (trimmed.length > maxLength) {
    throw new SessionArtifactValidationError(
      `${field} exceeds ${maxLength} characters`,
      field,
    );
  }
  if (hasControlCharacter(trimmed, field === 'description')) {
    throw new SessionArtifactValidationError(
      `${field} contains control characters`,
      field,
    );
  }
  if (isDisplayField(field) && hasUnsafeDisplayPayload(trimmed)) {
    throw new SessionArtifactValidationError(
      `${field} contains unsafe markup`,
      field,
    );
  }
  return trimmed;
}

function normalizeManagedId(value: unknown): string | undefined {
  const managedId = normalizeString(value, 'managedId', 200, false);
  if (!managedId) return undefined;
  if (
    managedId.includes('/') ||
    managedId.includes('\\') ||
    managedId.includes('..') ||
    path.isAbsolute(managedId) ||
    path.win32.isAbsolute(managedId)
  ) {
    throw new SessionArtifactValidationError(
      'managedId must be an opaque managed resource id',
      'managedId',
    );
  }
  return managedId;
}

function isDisplayField(field: string): boolean {
  return (
    field === 'title' ||
    field === 'description' ||
    field === 'mimeType' ||
    field === 'workspacePath' ||
    field === 'managedId'
  );
}

function hasControlCharacter(
  value: string,
  allowLineWhitespace = false,
): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (
      allowLineWhitespace &&
      (code === 0x09 || code === 0x0a || code === 0x0d)
    ) {
      continue;
    }
    if (
      code <= 0x1f ||
      code === 0x7f ||
      (code >= 0x200b && code <= 0x200f) ||
      code === 0x2028 ||
      code === 0x2029 ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069) ||
      code === 0xfeff
    ) {
      return true;
    }
  }
  return false;
}

function hasUnsafeDisplayPayload(value: string): boolean {
  return (
    /<\s*\/?[a-z!]|&(?:#[0-9]+|#x[0-9a-f]+|[a-z][a-z0-9]+);|javascript\s*:|data\s*:\s*(?:text\/(?:html|javascript)|application\/javascript|image\/svg\+xml)/i.test(
      value,
    ) || /(?:^|[\s"'`<])on[a-z][a-z0-9-]*\s*=/i.test(value)
  );
}

function normalizeWorkspacePath(raw: unknown, workspaceCwd: string): string {
  const trimmed = normalizeString(raw, 'workspacePath', 500, true);
  if (path.isAbsolute(trimmed)) {
    throw new SessionArtifactValidationError(
      'workspacePath must be relative to the workspace',
      'workspacePath',
    );
  }
  const absolute = path.resolve(workspaceCwd, trimmed);
  const relative = path.relative(workspaceCwd, absolute);
  if (!relative || isOutsidePath(relative)) {
    throw new SessionArtifactValidationError(
      'workspacePath must stay inside the workspace',
      'workspacePath',
    );
  }
  return relative.split(path.sep).join('/');
}

function normalizeArtifactUrl(raw: unknown, allowFile: boolean): string {
  const trimmed = normalizeString(raw, 'url', 2048, true);
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SessionArtifactValidationError('url must be valid', 'url');
  }
  if (parsed.username || parsed.password) {
    throw new SessionArtifactValidationError(
      'url must not include credentials',
      'url',
    );
  }
  if (hasSecretLikeUrlComponent(parsed)) {
    throw new SessionArtifactValidationError(
      'url must not include secret-like components',
      'url',
    );
  }
  if (
    parsed.protocol !== 'http:' &&
    parsed.protocol !== 'https:' &&
    !(allowFile && parsed.protocol === 'file:')
  ) {
    throw new SessionArtifactValidationError(
      allowFile
        ? 'url must use http, https, or file'
        : 'url must use http or https',
      'url',
    );
  }
  return parsed.href;
}

function hasSecretLikeUrlComponent(parsed: URL): boolean {
  for (const [key, value] of parsed.searchParams) {
    if (isSecretLikeUrlText(key) || isSecretLikeUrlValue(value)) {
      return true;
    }
  }
  for (const segment of parsed.pathname.split('/').filter(Boolean)) {
    let decodedSegment = segment;
    try {
      decodedSegment = decodeURIComponent(segment);
    } catch {
      // Keep scanning the raw segment if URL parsing accepted malformed escape.
    }
    if (isSecretLikeUrlValue(decodedSegment)) {
      return true;
    }
  }
  const fragment = parsed.hash.slice(1);
  return hasSecretLikeUrlFragment(fragment);
}

function hasSecretLikeUrlFragment(fragment: string): boolean {
  if (!fragment) return false;
  const candidates = new Set([fragment]);
  try {
    candidates.add(decodeURIComponent(fragment));
  } catch {
    // Keep scanning the raw fragment if URL parsing accepted malformed escape.
  }
  for (const candidate of candidates) {
    if (isSecretLikeUrlText(candidate) || isSecretLikeUrlValue(candidate)) {
      return true;
    }
    for (const [key, value] of new URLSearchParams(candidate)) {
      if (isSecretLikeUrlText(key) || isSecretLikeUrlValue(value)) {
        return true;
      }
    }
  }
  return false;
}

function isSecretLikeUrlText(value: string): boolean {
  const normalized = value.replace(/([a-z])([A-Z])/g, '$1-$2');
  return /(?:^|[-_.])(token|secret|password|passwd|pwd|cookie|authorization|credential|signature|sig|api[-_]?key|access[-_]?key)(?:$|[-_.=&#])/i.test(
    normalized,
  );
}

function isSecretLikeUrlValue(value: string): boolean {
  return SECRET_TOKEN_VALUE_PATTERN.test(value.trim());
}

function isSecretLikeMetadataValue(value: string): boolean {
  return /^(?:bearer\s+\S{8,}|sk-[A-Za-z0-9_-]{12,}|(?:gh[pousr]|github_pat)_[A-Za-z0-9_/-]{12,})$/i.test(
    value.trim(),
  );
}

function normalizeMetadata(
  metadata: unknown,
  options: { budget?: 'user' | 'persisted'; trustedPublisher?: boolean } = {},
): Record<string, string | number | boolean | null> | undefined {
  if (metadata === undefined) {
    return undefined;
  }
  if (
    typeof metadata !== 'object' ||
    metadata === null ||
    Array.isArray(metadata)
  ) {
    throw new SessionArtifactValidationError(
      'metadata must be an object',
      'metadata',
    );
  }
  const normalized: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (isPrototypeMetadataKey(key)) {
      continue;
    }
    if (options.budget !== 'persisted') {
      // Content fingerprints are stamped by the store or by the artifact tool,
      // never by whoever supplied the input.
      if (isReservedWorkspaceMetadataKey(key)) {
        continue;
      }
      if (
        key === PUBLISHED_CONTENT_SHA256_METADATA_KEY &&
        options.trustedPublisher !== true
      ) {
        continue;
      }
    }
    if (!key) {
      throw new SessionArtifactValidationError(
        'metadata keys must not be empty',
        'metadata',
      );
    }
    if (key.length > 120) {
      throw new SessionArtifactValidationError(
        'metadata keys must be 120 characters or fewer',
        'metadata',
      );
    }
    if (hasControlCharacter(key) || hasUnsafeDisplayPayload(key)) {
      throw new SessionArtifactValidationError(
        'metadata keys contain unsafe content',
        'metadata',
      );
    }
    if (isSecretLikeUrlText(key)) {
      throw new SessionArtifactValidationError(
        'metadata keys must not contain secret-like names',
        'metadata',
      );
    }
    if (
      value !== null &&
      typeof value !== 'string' &&
      typeof value !== 'number' &&
      typeof value !== 'boolean'
    ) {
      throw new SessionArtifactValidationError(
        'metadata values must be primitive',
        'metadata',
      );
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new SessionArtifactValidationError(
        'metadata numbers must be finite',
        'metadata',
      );
    }
    if (
      typeof value === 'string' &&
      (hasControlCharacter(value) || hasUnsafeDisplayPayload(value))
    ) {
      throw new SessionArtifactValidationError(
        'metadata string values contain unsafe content',
        'metadata',
      );
    }
    if (
      typeof value === 'string' &&
      !isReservedWorkspaceMetadataKey(key) &&
      isSecretLikeMetadataValue(value)
    ) {
      throw new SessionArtifactValidationError(
        'metadata string values must not contain secret-like tokens',
        'metadata',
      );
    }
    normalized[key] = value;
  }
  if (Object.keys(normalized).length === 0) {
    return undefined;
  }
  if (metadataBudgetBytes(normalized, options.budget ?? 'user') > 4096) {
    throw new SessionArtifactValidationError(
      'metadata must be 4096 bytes or fewer',
      'metadata',
    );
  }
  return normalized;
}

function normalizeRetention(
  value: unknown,
  options: { persistenceAvailable: boolean },
): DaemonSessionArtifactRetention {
  if (value === undefined) {
    return options.persistenceAvailable ? 'restorable' : 'ephemeral';
  }
  if (value === 'ephemeral' || value === 'restorable') {
    return value;
  }
  if (value === 'pinned') {
    throw new SessionArtifactValidationError(
      'pinned retention is not supported by session_artifacts_persistence',
      'retention',
    );
  }
  throw new SessionArtifactValidationError(
    'retention must be ephemeral or restorable',
    'retention',
  );
}

function normalizeSizeBytes(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new SessionArtifactValidationError(
      'sizeBytes must be a non-negative safe integer',
      'sizeBytes',
    );
  }
  return value;
}

function inferKind(input: {
  storage: DaemonSessionArtifactStorage;
  workspacePath?: string;
  url?: string;
}): DaemonSessionArtifactKind {
  if (input.storage === 'published') return 'html';
  if (input.url) return 'link';
  const ext = input.workspacePath
    ? path.extname(input.workspacePath).toLowerCase()
    : '';
  if (ext === '.html' || ext === '.htm') return 'html';
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'].includes(ext)) {
    return 'image';
  }
  if (['.mp4', '.mov', '.webm'].includes(ext)) return 'video';
  if (['.mp3', '.wav', '.m4a', '.ogg'].includes(ext)) return 'audio';
  if (ext === '.pdf') return 'pdf';
  if (ext === '.ipynb') return 'notebook';
  if (isOfficeDocumentExtension(ext)) return 'document';
  return input.workspacePath ? 'file' : 'other';
}

async function getWorkspaceStatus(
  workspacePath: string,
  realWorkspaceCwd: Promise<string>,
  expected?: WorkspaceStatusExpected,
  options: { hashContent: boolean } = { hashContent: true },
): Promise<{
  status: DaemonSessionArtifactStatus;
  sizeBytes?: number;
  sha256?: string;
  mtimeMs?: number;
  escaped?: boolean;
}> {
  const realWorkspace = await realWorkspaceCwd;
  const absolutePath = path.resolve(realWorkspace, workspacePath);
  try {
    const realPath = await fs.realpath(absolutePath);
    const relative = path.relative(realWorkspace, realPath);
    if (!relative || isOutsidePath(relative)) {
      return { status: 'missing', escaped: true };
    }
    // Identity is compared on bigint stats: NTFS file ids are 64-bit and the
    // Number spelling loses precision above 2^53, so two files created close
    // together can round to the SAME numeric ino and defeat the swap check.
    const preOpenStat = await fs.lstat(realPath, { bigint: true });
    // Where O_NOFOLLOW does not exist (Windows) the helper compensates
    // with an lstat/open/fstat identity check instead of collapsing to a
    // plain open that follows symlinks (#8227).
    const handle = await openNoFollow(realPath);
    try {
      if (!isSameFile(preOpenStat, await handle.stat({ bigint: true }))) {
        return { status: 'missing', escaped: true };
      }
      // The identity fstat cannot be reused here: bigint stats return BigInt
      // fields and truncate mtimeMs, breaking the Number comparisons below.
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw new Error('path is not a regular file');
      }
      const expectedMtimeMs =
        typeof expected?.mtimeMs === 'number' ? expected.mtimeMs : undefined;
      const expectedSha256 =
        typeof expected?.sha256 === 'string' ? expected.sha256 : undefined;
      const unchanged =
        expected?.sizeBytes === stat.size && expectedMtimeMs === stat.mtimeMs;
      const sizeChanged =
        expected?.sizeBytes !== undefined && expected.sizeBytes !== stat.size;
      if (sizeChanged) {
        return {
          status: 'changed',
          sizeBytes: stat.size,
          mtimeMs: stat.mtimeMs,
        };
      }
      if (unchanged) {
        return {
          status: 'available',
          sizeBytes: stat.size,
          mtimeMs: stat.mtimeMs,
        };
      }
      if (stat.size > MAX_WORKSPACE_HASH_BYTES) {
        return {
          status: expectedSha256 ? 'changed' : 'available',
          sizeBytes: stat.size,
          mtimeMs: stat.mtimeMs,
        };
      }
      if (!options.hashContent) {
        return {
          status: expectedSha256 ? 'changed' : 'available',
          sizeBytes: stat.size,
          mtimeMs: stat.mtimeMs,
        };
      }
      const sha256 = await hashFile(handle);
      if (expectedSha256 && sha256 !== expectedSha256) {
        return {
          status: 'changed',
          sizeBytes: stat.size,
          mtimeMs: stat.mtimeMs,
          sha256,
        };
      }
      return {
        status: 'available',
        sizeBytes: stat.size,
        mtimeMs: stat.mtimeMs,
        sha256,
      };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (isNoFollowSymlinkError(error)) {
      return { status: 'missing', escaped: true };
    }
    if (isUnverifiableIdentityError(error)) {
      // inode-0 volume: the file could not be proven identical to the one
      // the pre-open check saw. Fail closed like a missing artifact, but
      // do NOT flag a symlink escape we did not observe — the path passed
      // the containment check above (#8227 follow-up).
      return { status: 'missing' };
    }
    if (!isNotFoundError(error)) {
      throw error;
    }
    if (await danglingSymlinkEscapesWorkspace(absolutePath, realWorkspace)) {
      return { status: 'missing', escaped: true };
    }
    return { status: 'missing' };
  }
}

function isSameFile(before: BigIntStats, after: BigIntStats): boolean {
  return before.dev === after.dev && before.ino === after.ino;
}

async function hashFile(handle: FileHandle): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of handle.createReadStream({ start: 0 })) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

function withWorkspaceContentHashMetadata(
  metadata: Record<string, string | number | boolean | null> | undefined,
  workspaceStatus:
    | {
        status: DaemonSessionArtifactStatus;
        sha256?: string;
        mtimeMs?: number;
        sizeBytes?: number;
      }
    | undefined,
): Record<string, string | number | boolean | null> | undefined {
  if (
    workspaceStatus?.status !== 'available' ||
    (workspaceStatus.sha256 === undefined &&
      workspaceStatus.sizeBytes === undefined)
  ) {
    return metadata;
  }
  // The recorded size is the only baseline left when the file was too large to
  // hash, so it must be stored even without a sha256.
  const next = {
    ...(metadata ?? {}),
    ...(workspaceStatus.sha256
      ? { [WORKSPACE_CONTENT_SHA256_METADATA_KEY]: workspaceStatus.sha256 }
      : {}),
    ...(workspaceStatus.mtimeMs !== undefined
      ? { [WORKSPACE_CONTENT_MTIME_MS_METADATA_KEY]: workspaceStatus.mtimeMs }
      : {}),
    ...(workspaceStatus.sizeBytes !== undefined
      ? {
          [WORKSPACE_CONTENT_SIZE_BYTES_METADATA_KEY]:
            workspaceStatus.sizeBytes,
        }
      : {}),
  };
  return next;
}

function recordedWorkspaceSizeBytes(
  artifact: Pick<DaemonSessionArtifact, 'sizeBytes' | 'metadata'>,
): number | undefined {
  const recorded =
    artifact.metadata?.[WORKSPACE_CONTENT_SIZE_BYTES_METADATA_KEY];
  if (typeof recorded === 'number' && Number.isFinite(recorded)) {
    return recorded;
  }
  return artifact.sizeBytes;
}

function recordWorkspaceObservation(
  artifact: StoredArtifact,
  status: {
    sha256?: string;
    sizeBytes?: number;
    mtimeMs?: number;
  },
): boolean {
  const hadObservation =
    artifact.lastObservedSha256 !== undefined ||
    artifact.lastObservedSizeBytes !== undefined ||
    artifact.lastObservedMtimeMs !== undefined;
  let changed = false;
  if (hadObservation) {
    if (
      status.sha256 !== undefined &&
      artifact.lastObservedSha256 !== undefined
    ) {
      changed = status.sha256 !== artifact.lastObservedSha256;
    } else {
      changed =
        status.sizeBytes !== artifact.lastObservedSizeBytes ||
        status.mtimeMs !== artifact.lastObservedMtimeMs;
    }
  }
  artifact.lastObservedSha256 = status.sha256;
  artifact.lastObservedSizeBytes = status.sizeBytes;
  artifact.lastObservedMtimeMs = status.mtimeMs;
  return changed;
}

function isWorkspaceContentChanged(
  artifact: StoredArtifact,
  status: {
    status: DaemonSessionArtifactStatus;
    sizeBytes?: number;
    sha256?: string;
  },
): boolean {
  if (status.status !== 'available') {
    return false;
  }
  const expectedSha256 =
    artifact.metadata?.[WORKSPACE_CONTENT_SHA256_METADATA_KEY];
  const expectedSize = recordedWorkspaceSizeBytes(artifact);
  if (
    expectedSize !== undefined &&
    status.sizeBytes !== undefined &&
    status.sizeBytes !== expectedSize
  ) {
    return true;
  }
  return (
    typeof expectedSha256 === 'string' &&
    status.sha256 !== undefined &&
    status.sha256 !== expectedSha256
  );
}

async function danglingSymlinkEscapesWorkspace(
  absolutePath: string,
  realWorkspace: string,
): Promise<boolean> {
  try {
    const stat = await fs.lstat(absolutePath);
    if (!stat.isSymbolicLink()) {
      return false;
    }
    const target = await fs.readlink(absolutePath);
    const parent = await fs.realpath(path.dirname(absolutePath));
    const targetPath = path.resolve(parent, target);
    return isOutsidePath(path.relative(realWorkspace, targetPath));
  } catch (error) {
    if (isNotFoundError(error)) {
      return false;
    }
    throw error;
  }
}

async function runInBatches<T>(
  items: T[],
  batchSize: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  for (let index = 0; index < items.length; index += batchSize) {
    await Promise.all(items.slice(index, index + batchSize).map(fn));
  }
}

function isNotFoundError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function isPlainMetadataObject(
  value: unknown,
): value is Record<string, string | number | boolean | null> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNoFollowSymlinkError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }
  return (error as { code?: unknown }).code === 'ELOOP';
}

function isOutsidePath(relative: string): boolean {
  return (
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  );
}
