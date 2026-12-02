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
// - SOURCE_RESERVATIONS: 上限超過時の追い出し（eviction）で、作成元ごとに優先的に残す件数の目安
//   （selectEvictionCandidate() で、この件数を超えている作成元の成果物から先に追い出す）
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

  // 【補足】tombstone（削除済み記録）を解除する。同じ ID が再作成されたときに呼ばれる。
  private clearTombstone(id: string): void {
    this.tombstonedIds.delete(id);
    this.tombstonedClientIds.delete(id);
  }

  // 【補足】tombstone とマーカー成果物の両方を消し、「復活禁止」の目印を完全に外す。
  private clearResurrectionMarkers(id: string): void {
    this.clearTombstone(id);
    this.markerArtifacts.delete(id);
  }

  // 【補足】旧形式で記録された「期限切れが想定されるローカル公開物」なら true（復元対象から外す）。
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

  // 【補足】スナップショット内のマーカー成果物（tombstone / sticky の ID に対応する最後の状態）を
  // 正規化し直して返す。不正なものは警告に追加して undefined を返す。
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

  // 【補足】ストアの全状態のディープコピーを作る（成果物オブジェクトも複製）。
  // upsert/remove/restore の失敗時に restoreState() で巻き戻すためのスナップショット。
  // Java でいう Memento パターンに近い。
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

  // 【補足】cloneState() で保存した状態にストアを戻す。Map/Set は参照を差し替えず中身を入れ替える
  // （readonly フィールドなので再代入できないため）。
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

  // 【補足】変更のうち永続化が必要なもの（isDurablePersistenceChange）をイベントとして記録する。
  // 1. 永続化手段が無い: strict なら例外、そうでなければ ephemeral に降格して警告を返す。
  // 2. 通し番号を 1 進めたイベントを recordEvent() で送り、成功したら persistedAt を設定し、
  //    tombstone/sticky マーカーを反映し、必要ならスナップショットを取る。
  // 3. 失敗: strict なら例外、そうでなければログを出して降格（downgradeDurableChanges）し警告を返す。
  // 戻り値は警告文字列の配列（空なら成功）。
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

  // 【補足】永続イベントが一定数（50 件）たまったらスナップショットを記録する。
  // 失敗が続いた場合は 2^失敗回数 倍（最大 4 倍＝200 件）まで間隔を延ばす（指数バックオフ）。
  // スナップショットがあれば、復元時に全イベントを再生しなくて済む。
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

  // 【補足】スナップショットの記録内容を作る。restorable な成果物（挿入順）、tombstone ID、
  // ライブまたはマーカーが残っている sticky ID、それらのマーカー成果物を含める。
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

  // 【補足】tombstone / sticky の各 ID について、ライブの成果物があればその状態を、無ければ保持済みの
  // マーカー成果物を集める（スナップショットを持たない公開ファイル URL は除外）。重複 ID は 1 回だけ。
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

  // 【補足】永続化できなかった変更を「ライブのみ」に降格する。
  // - 削除: ライブでは削除を維持し、explicit なら tombstone を記憶、スナップショット実体の削除は保留
  // - 追加/更新: retention を ephemeral にし persistenceWarning を付ける
  // 戻り値はクライアントに返す警告文字列。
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

  // 【補足】永続化結果に応じて復活防止マーカーを更新する。
  // explicit 削除→tombstone を記憶、eviction→sticky/マーカーを忘れる、unpin_to_ephemeral→sticky を記憶、
  // 永続化された追加/更新→tombstone・sticky を解除。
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

  // 【補足】ID を sticky ephemeral として記憶する。Set は挿入順を保つので、delete→add で「最新」に移し、
  // 上限（500）を超えたら最も古いものから捨てる（簡易的な LRU）。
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

  // 【補足】ID を tombstone として記憶する（削除時の所有クライアント ID とマーカー成果物も保持）。
  // 上限（500）を超えたら最も古いものから復活防止を解除し、ログに出す。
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

  // 【補足】操作を直列化するための簡易キュー（ミューテックス相当）。
  // 前の操作の完了（成功・失敗どちらでも）を待ってから operation を実行する。
  // operationQueue には「結果を捨てて必ず成功する」Promise を入れておくので、
  // 1 つの操作が失敗しても後続の操作が止まらない。呼び出し元には元の結果（失敗含む）が返る。
  // Java の synchronized と違いスレッドはブロックせず、Promise チェーンで順序を保証する。
  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operationQueue.then(operation, operation);
    this.operationQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  // 【補足】クライアントが作成し所有者（clientId）が付いた成果物を、別のクライアントが変更しようと
  // したら SessionArtifactAuthorizationError を投げる。ツール/フック由来や所有者なしは誰でも変更可。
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

  // 【補足】workspacePath がディレクトリなら、記録可能なファイル群へ展開した入力配列を返す
  // （ファイルや存在しないパスはそのまま 1 件）。処理の流れ:
  // 1. lstat で種別を確認。シンボリックリンクなら実体を辿り、ディレクトリでなければそのまま返す。
  // 2. 実パスがワークスペース外、またはスキップ対象ディレクトリ（`.` で始まる隠しディレクトリ等。
  //    判定は core の utils/workspace-artifact-directory.ts の pathHasSkippedDirectoryComponent()）なら拒否。
  // 3. collectRecordableWorkspaceFiles()（core）で最大件数・深さ制限付きでファイルを集める。
  // 4. 各ファイルを、ファイル名をタイトル、親のタイトル/説明を説明文とし、
  //    metadata.expandedFromDirectory=true を付けた子入力に変換する。上限に達した等は警告にまとめる。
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
      // 日本語
      // 呼び出し側から見えるシンボリックリンクのパスを保持し、展開した場合と直接記録した場合で
      // 同じ識別子になるようにする。realPath はディレクトリの読み取りにだけ使う。
      walkRelative = normalizedPath;
    } else if (!stat.isDirectory()) {
      return { inputs: [input] };
    } else {
      // Intermediate symlink components are followed by path lookup, so the
      // final lstat may look like a plain directory while the real target
      // sits under a skipped tree. Canonicalize before the skip gate.
      // 日本語
      // 途中のパス要素にあるシンボリックリンクはパス解決で辿られるので、最後の lstat では普通の
      // ディレクトリに見えても、実体はスキップ対象のツリーの下にあることがある。
      // そのため、スキップ判定の前に正規化（realpath）しておく。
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

  // 【補足】入力 1 件を検証・正規化して NormalizedArtifact を作る。新規入力・復元・永続一覧読み出しの
  // すべてがここを通る。主な処理:
  // 1. title / description / source を検証。
  // 2. workspacePath をワークスペース相対パスへ正規化し、storage を推定、URL を検証（秘密情報を拒否）、
  //    ロケーターが storage と整合しているかを確認。
  // 3. ワークスペースファイルなら状態（available/missing/changed、サイズ、ハッシュ）を取得
  //    （metadata-only なら記録済みの状態を使いファイルに触れない）。ワークスペース外に出ていれば拒否。
  // 4. metadata を検証し、内容ハッシュ等を付加。kind を推定、識別キーから決定的な ID を生成。
  // 5. スナップショットを持たない公開ファイル URL は強制的に ephemeral にする。
  // options.metadataBudget: 'user'（入力時の厳しい予算）か 'persisted'（永続化済みデータ用）。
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

  // 【補足】削除済み（tombstone）の ID に対する upsert を無視すべきかを判定する。
  // クライアント由来の場合、削除したのと同じクライアントが retention を明示して作り直すときだけ許可する
  // （古いクライアントが削除前の一覧を再送して、削除済みの成果物を復活させるのを防ぐ）。
  private shouldSuppressTombstonedUpsert(
    artifact: NormalizedArtifact,
  ): boolean {
    if (!this.tombstonedIds.has(artifact.id)) {
      return false;
    }
    const tombstonedClientId = this.tombstonedClientIds.get(artifact.id);
    // Tool/hook outputs are session-scoped and may be recreated by a later run
    // with the same identity after an explicit deletion.
    // 日本語
    // ツール/フックの出力はセッション単位のものなので、明示的に削除された後でも、
    // 後の実行で同じ識別子のまま再作成されてよい。
    if (artifact.source !== 'client') {
      return false;
    }
    return !(
      artifact.retentionExplicit &&
      artifact.clientId !== undefined &&
      artifact.clientId === tombstonedClientId
    );
  }

  // 【補足】TTL 切れ等で再確認が必要なワークスペース成果物の状態を、20 件ずつ並列で更新する。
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

  // 【補足】ユーザーが ephemeral に降格した ID（sticky）に、retention を明示しない入力が来たら、
  // ephemeral を維持する（ツールの再記録で勝手に restorable に戻らないようにする）。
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

  // 【補足】新規入力時のファイル状態取得。失敗は検証エラー（SessionArtifactValidationError）に変換する。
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

  // 【補足】既存成果物のファイル状態を再確認し、その場で（ミュータブルに）更新する。
  // - 内容が記録時と違えば changed、消えていれば missing、ワークスペース外へのリンクなら missing＋パス非表示
  // - available ならハッシュ等のメタデータを更新、状態やサイズが変わったら updatedAt を進める
  // - 確認に失敗した場合、onError='missing' なら missing とし（missingFromStatError で区別）、
  //   'preserve' なら前の状態を保つ（追い出し候補選定中の一時的な失敗で状態を壊さないため）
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

  // 【補足】write_file 等で自動記録されたがファイルが消えた（エラーではなく本当に存在しない）成果物を
  // ストアから取り除く。永続化済みなら tombstone の永続化を必須とし、失敗したら取り除きを取り消す。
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

  // 【補足】ワークスペースの実パス（シンボリックリンク解決後）を Promise としてキャッシュする。
  // 失敗した Promise はキャッシュから外し（自分がまだキャッシュされている場合のみ）、次回再試行できるようにする。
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

  // 【補足】上と同じだが、失敗を検証エラーに変換する（入力処理の経路用）。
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

  // 【補足】不要になった成果物の HTML プレビュー等のスナップショット実体から、このセッションの参照を外す
  // （最後の参照なら core の deleteArtifactSnapshot が実体を削除する）。
  // 保留中の削除対象や、まだ他の成果物が同じスナップショットを使っている場合はスキップする。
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
        // 日本語
        // 回収処理の失敗が、ストアの削除処理を壊すことがあってはならない（だから例外を握りつぶす）。
      }
    }
  }

  // 【補足】成果物数が上限（maxArtifacts）を超えたら追い出す。処理の流れ:
  // 1. 今回作成したもの以外を候補とし、古い状態のワークスペース成果物を再確認する。
  // 2. selectEvictionCandidate() の優先順で、上限以下になるまで候補を削除（removed/eviction）。
  // 3. それでも溢れていれば、今回作成したものを新しい順に捨てる（strict なら例外）。
  // 戻り値: removed＝追い出した変更、droppedCreated＝捨てた新規件数、droppedArtifacts＝その成果物。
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

// 【補足】同じバッチ内で同一 ID の入力が複数あれば mergeBatchArtifact() で 1 つにまとめ、
// 受信順に並べて返す。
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

// 【補足】同一バッチ内の 2 つの入力を統合する。後の入力が信頼された published なら公開物へ昇格させ、
// そうでなければ表示項目（タイトル等）の更新可否を shouldRefreshWorkspaceDisplay() で決める。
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

// 【補足】既存の成果物に新しい入力を統合し、公開上の差分があれば changed=true と更新日時を返す。
// - publishedUpgrade: ワークスペース等の成果物が信頼された発行元により published へ昇格
// - publishedRefresh: 同じ managedId の published 成果物の再公開
// - それ以外のワークスペース再記録では、record_artifact や同じ作成元のときだけ表示項目を更新し、
//   write_file / フックの自動記録で利用者が付けた名前を上書きしない
// source / retentionSource / createdAt は既存のものを保つ。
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
    // 日本語
    // ワークスペースの再記録では、ロケーターの識別子は同じまま。明示的な record_artifact
    // （または同じ作成元）は表示名を更新してよいが、write_file やフックの自動記録はそれを上書きしてはならない。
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

// 【補足】入力が明示的に ephemeral を指定し、既存が永続化済み（または永続化対象）なら、
// 永続側から外す（unpin_to_ephemeral の削除を記録する）必要がある。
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

// 【補足】内部用マーカー metadata.expandedFromDirectory を取り除く。
// `const { a: _dropped, ...rest } = obj` は分割代入で特定キーを除いた残りを得るイディオム。
function stripExpandedFromDirectoryMarker(
  metadata: Record<string, string | number | boolean | null> | undefined,
): Record<string, string | number | boolean | null> | undefined {
  if (metadata?.['expandedFromDirectory'] !== true) {
    return metadata;
  }
  const { expandedFromDirectory: _dropped, ...rest } = metadata;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

// 【補足】表示更新時の説明文。入力の説明がタイトルから自動生成されたもの（derivedFromTitle）なら、
// 既存の説明を優先する。
function descriptionOnWorkspaceRefresh(
  existingDescription: string | undefined,
  incoming: Pick<NormalizedArtifact, 'description' | 'metadata'>,
): string | undefined {
  if (incoming.metadata?.['derivedFromTitle'] === true) {
    return existingDescription ?? incoming.description;
  }
  return incoming.description ?? existingDescription;
}

// 【補足】内部用マーカー metadata.derivedFromTitle を取り除く（保存前に必ず外す）。
function stripDerivedFromTitleMarker(
  metadata: Record<string, string | number | boolean | null> | undefined,
): Record<string, string | number | boolean | null> | undefined {
  if (metadata?.['derivedFromTitle'] !== true) {
    return metadata;
  }
  const { derivedFromTitle: _dropped, ...rest } = metadata;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

// 【補足】ワークスペース成果物の再記録で、タイトル等の表示項目を更新してよいか。
// ディレクトリ展開由来→不可、record_artifact（フック以外）→可、ツール名なし（クライアント等）→可、
// それ以外は既存と同じツール・作成元・フックイベントのときだけ可。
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

// 【補足】公開用表現の全フィールドを比較する（変更有無の判定用）。外部からも使われる。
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

// 【補足】metadata の浅い比較（キー数と各値が === で等しいか）。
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

// 【補足】サイズのマージ。新しい値があればそれ、ファイルが消えていれば undefined、それ以外は既存値。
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

// 【補足】2 つの保持方針のうち強い方（restorable > ephemeral）を返す。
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

// 【補足】保持方針のマージ。明示的な ephemeral 指定は常に優先、既存が明示的 ephemeral なら
// 明示指定のない入力では変えない。それ以外は強い方を採用する。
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
  // 日本語
  // 別の作成元によるファイル書き込みは、内容の基準値（ハッシュ等）を取り直すだけにとどめる。
  // 【補足】フック由来の metadata は取り込まない。同じ作成元なら既存に無いキーを追加し、
  // 内容指紋（fingerprint）キーは常に新しい値で上書きする。予算（4KiB）超過なら取り込みを諦める。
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

// 【補足】永続化用に計算した metadata のサイズが 4KiB 以内か。
function isMetadataWithinLimit(
  metadata: Record<string, string | number | boolean | null>,
): boolean {
  return metadataBudgetBytes(metadata, 'persisted') <= 4096;
}

// 【補足】作成元（tool/client/hook）ごとの成果物数を数える。追い出し候補の選定に使う。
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

// 【補足】ツール由来かつ write_file / edit / notebook_edit の結果（＝自動記録）かどうか。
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
 *
 * 日本語
 * 最新のファイル書き込みは、他の作成元が作った成果物の表示項目を更新できない場合でも、
 * ターン（どのツール呼び出しによるものか、toolCallId）の帰属は自分のものにする。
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

// 【補足】自動記録された成果物のファイルが本当に消えた（stat エラーでもワークスペース外でもない）か。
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

// 【補足】最後の確認から TTL（5 秒）以上経っていれば再確認する。
function shouldRefreshWorkspaceStatus(
  artifact: StoredArtifact,
  now: number,
): boolean {
  return (
    artifact.lastStatAt === undefined ||
    now - artifact.lastStatAt >= WORKSPACE_STATUS_REFRESH_TTL_MS
  );
}

// 【補足】TTL 切れ、または自動記録ファイルの存在再確認が必要なら true。
function needsWorkspaceStatusRefresh(
  artifact: StoredArtifact,
  now: number,
): boolean {
  return (
    shouldRefreshWorkspaceStatus(artifact, now) ||
    shouldRecheckWriteFilePresence(artifact)
  );
}

// 【補足】自動記録ファイルは TTL に関係なく毎回存在を確認する（削除されたら一覧からすぐ消すため）。
function shouldRecheckWriteFilePresence(artifact: StoredArtifact): boolean {
  return (
    isWorkspaceAutoRecordToolName(artifact.toolName) &&
    (artifact.status === 'available' ||
      (artifact.status === 'missing' &&
        artifact.missingFromStatError !== true &&
        artifact.hideWorkspacePath !== true))
  );
}

// 【補足】追い出し候補の優先順位（各段階で最も古いもの）:
// 1. ファイルが消えた（missing）かつクライアントが保持を求めていないもの
// 2. 作成元ごとの確保枠（SOURCE_RESERVATIONS）を超えている作成元の、保持要求なしのもの
// 3. 保持要求なしのもの
// 4. 何でも（最後の手段）
// `??` で「前の段階で見つからなければ次へ」を表現している。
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

// 【補足】条件を満たすもののうち最も古い成果物（作成日時→挿入順）を返す。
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

// 【補足】追い出し・破棄した成果物について、同じバッチで先に積んだ変更（created 等）を取り消す。
function removePriorChange(
  changes: SessionArtifactChange[],
  artifactId: string,
): void {
  const index = changes.findIndex((change) => change.artifactId === artifactId);
  if (index >= 0) {
    changes.splice(index, 1);
  }
}

// 【補足】内部表現（StoredArtifact）から公開用表現へ変換する。内部専用フィールド（identityKey、
// insertSeq、lastObserved* 等）を落とし、値の無い任意項目はキーごと省く。
// hideWorkspacePath（ワークスペース外へのリンクと判明したもの）はパスを公開しない。
// 【補足】clientId は分割代入で取り出しておらず、公開表現には含まれない（所有者 ID を外部に漏らさないため【推測】）。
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

// 【補足】削除変更に載せる公開表現。updatedAt を削除時刻にする。
function toRemovedPublicArtifact(
  artifact: StoredArtifact,
  removedAt: string = new Date().toISOString(),
): DaemonSessionArtifact {
  return { ...toPublicArtifact(artifact), updatedAt: removedAt };
}

// 【補足】永続化済み成果物を normalizeInput() に通せる入力形へ戻す（復元時に再検証するため）。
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

// 【補足】永続化済み metadata からファイルの期待状態（サイズ・mtime・ハッシュ）を取り出す。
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

// 【補足】変更を永続イベントの形式へ変換する。`Payload['changes'][number]` は
// 「changes 配列の要素型」を取り出すインデックスアクセス型。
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

// 【補足】公開用表現を永続化形式へ変換する。changed は available として保存する
// （changed は「記録時との差」を表す一時的な状態で、復元時に改めて判定するため）。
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

// 【補足】file: スキームの URL かどうか。
function isFileArtifactUrl(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  try {
    return new URL(raw).protocol === 'file:';
  } catch {
    return false;
  }
}

// 【補足】file: URL で、かつ Web プレビューのスナップショット ID を持たないもの（ローカルファイル直参照）。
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
//
// 日本語
// 復元対象（restorable）の集合: 正常系でコールドオープン（ライブ状態なしでの読み込み）時に
// ジャーナルから再構築されるもの。スナップショットのペイロードと、イベントペイロードの要約件数の
// 両方で共有される。除外判定そのものは、読み込み時にサイドカー（補助ファイル）を初期化する処理も
// 呼ぶ core の述語なので、2 つの件数がずれることはない。ただし設計上想定された永続化失敗の経路では、
// 件数がジャーナルより遅れることがある: ライブのみへの降格では、以前ジャーナルに記録された成果物は
// ジャーナル上では restorable のまま、ライブの Map では ephemeral になる。そのため後続のイベントは
// （その成果物を含まない）ライブの restorable 集合を記録し、次のスナップショットでジャーナルが収束するか、
// 読み込み時の初期化が再構築したスナップショットからサイドカーを修復するまでずれが残る。
// これはベストエフォートのメタデータであり、ずれの影響は一覧の件数だけで、正しさには影響しない。
function isRestorableArtifact(artifact: StoredArtifact): boolean {
  return (
    artifact.retention !== 'ephemeral' &&
    !isNonSnapshotPublishedFileUrl(artifact)
  );
}

// 【補足】成果物の ID が、セッション ID と識別キーから計算した決定的 ID と一致するか。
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

// 【補足】一度でも永続記録（ジャーナル）に書かれたことがあるか。
function wasDurablyJournaled(artifact: {
  durableTombstoneRequired?: boolean;
  persistedAt?: string;
}): boolean {
  return (
    artifact.durableTombstoneRequired === true ||
    artifact.persistedAt !== undefined
  );
}

// 【補足】スナップショットを持たない公開ファイル URL は永続化しない（ephemeral に強制）。
// ジェネリクス `<T extends {...}>` で、必要なフィールドを持つ任意の型を受け付ける（Java の境界付き型パラメータと同様）。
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

// 【補足】マージ結果に上の強制を適用し、以前に永続化されていたなら tombstone を要求する
// （永続側に残る旧記録が復元時に復活しないように）。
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

// 【補足】artifact ツール由来とみなしたときに Web プレビューのスナップショット ID が取れるか。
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

// 【補足】旧形式のローカル公開 HTML（スナップショットなしの file: URL）で、ID も整合しているもの。
// これらは参照先が既に消えている想定なので、復元時に静かに捨てる（restore の dropLegacyLocalPublished）。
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

// 【補足】スナップショットの再構築が不完全だったことを示す警告か（'skipped ...' や 'list truncated to'）。
// 古いイベント番号のスキップは正常な現象なので除外する。不完全なら restore() は既存状態を優先する。
function isArtifactSnapshotCompletenessWarning(warning: string): boolean {
  if (warning.startsWith('skipped stale event sequence ')) return false;
  return (
    warning.startsWith('skipped ') || warning.includes(' list truncated to ')
  );
}

// 【補足】tombstone の永続化が必須な削除変更か（失敗したらライブ変更も巻き戻す対象）。
function shouldCommitBeforeDurablePersistence(
  change: SessionArtifactChange,
): boolean {
  return (
    change.action === 'removed' && change.durableTombstoneRequired === true
  );
}

// 【補足】永続イベントとして記録すべき変更か。tombstone 必須の削除、または ephemeral 以外の追加/更新
// （persistence_unavailable で降格中のものも含む）が対象。スナップショットなしの公開ファイル URL は除外。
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

// 【補足】クライアントへ返す前に内部用フィールド（durableTombstoneRequired / removedClientId）を消す。
function stripDurableTombstoneMarkers(changes: SessionArtifactChange[]): void {
  for (const change of changes) {
    delete change.durableTombstoneRequired;
    delete (change as InternalSessionArtifactChange).removedClientId;
  }
}

// 【補足】復元警告の文字列から構造化された警告詳細（コード・永続性・再試行可否）を作る。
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

// 【補足】永続化警告の文字列から構造化された警告詳細を作る（対象成果物 ID 付き）。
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

// 【補足】永続化失敗で操作全体を取り消したときの警告詳細。永続化手段が無い場合は再試行不可。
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

// 【補足】成果物の複製。metadata オブジェクトだけは別インスタンスにする（それ以外の値はプリミティブ）。
function cloneStoredArtifact(artifact: StoredArtifact): StoredArtifact {
  return {
    ...artifact,
    ...(artifact.metadata ? { metadata: { ...artifact.metadata } } : {}),
  };
}

// 【補足】storage の決定。明示指定があれば検証してそのまま使い、無ければロケーターから推定する
// （workspacePath→workspace、managedId→managed、信頼された発行元の url→published、それ以外の url→external_url）。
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

// 【補足】kind が許可された値かを検証する（unknown から型を絞り込む）。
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

// 【補足】storage とロケーターの整合性検証。published は信頼された発行元のみ・url 必須・
// workspacePath 不可。それ以外は workspacePath / managedId / url のちょうど 1 つが必要で、storage と対応すること。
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

// 【補足】成果物の同一性キーを作る（優先順: workspacePath → managedId → url）。
// 同じキーなら同じ ID になり、再報告は新規作成ではなく更新として扱われる。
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

// 【補足】ワークスペースファイルの絶対パスから、公開時に使われる managedId を計算する
// （SHA-1 の先頭 16 桁）。公開物と元のワークスペース成果物を対応付けるのに使う。
function managedIdForWorkspacePath(
  workspaceCwd: string,
  workspacePath: string,
): string {
  return createHash('sha1')
    .update(path.resolve(workspaceCwd, workspacePath))
    .digest('hex')
    .slice(0, 16);
}

// 【補足】文字列フィールドの検証・trim。関数オーバーロード宣言により、required が true なら
// 戻り値は string、false なら string | undefined と型が変わる（Java のオーバーロードと違い、
// 実装本体は最後の 1 つだけで、上の 2 つはシグネチャ宣言のみ）。
// 長さ超過・制御文字・（表示用フィールドでは）HTML/スクリプトらしき文字列を拒否する。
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

// 【補足】managedId は不透明な ID でなければならない（パス区切り・..・絶対パスを拒否し、パス走査を防ぐ）。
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

// 【補足】UI に表示されるフィールド（XSS 対策の対象）か。
function isDisplayField(field: string): boolean {
  return (
    field === 'title' ||
    field === 'description' ||
    field === 'mimeType' ||
    field === 'workspacePath' ||
    field === 'managedId'
  );
}

// 【補足】制御文字や、表示を偽装できる不可視文字（ゼロ幅文字、行/段落区切り、双方向テキスト制御
// 文字 U+202A〜202E・U+2066〜2069、BOM）を含むか。allowLineWhitespace なら タブ・改行は許可（説明文用）。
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

// 【補足】HTML タグ、文字参照、javascript:/危険な data: スキーム、onXxx= 形式のイベントハンドラ属性を
// 含むかを検出する（UI 側での XSS を入口で防ぐ多層防御）。
function hasUnsafeDisplayPayload(value: string): boolean {
  return (
    /<\s*\/?[a-z!]|&(?:#[0-9]+|#x[0-9a-f]+|[a-z][a-z0-9]+);|javascript\s*:|data\s*:\s*(?:text\/(?:html|javascript)|application\/javascript|image\/svg\+xml)/i.test(
      value,
    ) || /(?:^|[\s"'`<])on[a-z][a-z0-9-]*\s*=/i.test(value)
  );
}

// 【補足】workspacePath を検証し、ワークスペース相対の POSIX 形式（/ 区切り）に正規化する。
// 絶対パス、ワークスペース自身、../ で外に出るパスは拒否する。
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

// 【補足】URL の検証。資格情報（user:pass@）や秘密情報らしき要素を含む URL を拒否し、
// スキームは http/https（信頼された発行元なら file: も）に限る。正規化した href を返す。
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

// 【補足】クエリ（キー名と値）、パスの各セグメント（デコード後）、フラグメントに
// 秘密情報らしきものが含まれるかを調べる。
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
      // URL の解析が不正なエスケープを受け入れていた場合は、デコード前のセグメントのまま検査を続ける。
    }
    if (isSecretLikeUrlValue(decodedSegment)) {
      return true;
    }
  }
  const fragment = parsed.hash.slice(1);
  return hasSecretLikeUrlFragment(fragment);
}

// 【補足】フラグメント（# 以降）を、そのまま／デコード後／クエリ文字列として解釈した各キー・値で検査する
// （OAuth の implicit flow などで #access_token=... の形でトークンが載ることがあるため）。
function hasSecretLikeUrlFragment(fragment: string): boolean {
  if (!fragment) return false;
  const candidates = new Set([fragment]);
  try {
    candidates.add(decodeURIComponent(fragment));
  } catch {
    // Keep scanning the raw fragment if URL parsing accepted malformed escape.
    // URL の解析が不正なエスケープを受け入れていた場合は、デコード前のフラグメントのまま検査を続ける。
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

// 【補足】キー名が token / secret / password / api_key などを含むか。camelCase は事前に
// ハイフン区切りへ変換（accessKey → access-Key）してから判定する。
function isSecretLikeUrlText(value: string): boolean {
  const normalized = value.replace(/([a-z])([A-Z])/g, '$1-$2');
  return /(?:^|[-_.])(token|secret|password|passwd|pwd|cookie|authorization|credential|signature|sig|api[-_]?key|access[-_]?key)(?:$|[-_.=&#])/i.test(
    normalized,
  );
}

// 【補足】値そのものがトークンらしい形か（SECRET_TOKEN_VALUE_PATTERN）。
function isSecretLikeUrlValue(value: string): boolean {
  return SECRET_TOKEN_VALUE_PATTERN.test(value.trim());
}

// 【補足】metadata の値がトークンらしいか。ハッシュ値などの誤検知を避けるため、URL 用より狭い
// （Bearer / sk- / GitHub トークンの形式のみ、値全体が一致する場合だけ）。
function isSecretLikeMetadataValue(value: string): boolean {
  return /^(?:bearer\s+\S{8,}|sk-[A-Za-z0-9_-]{12,}|(?:gh[pousr]|github_pat)_[A-Za-z0-9_/-]{12,})$/i.test(
    value.trim(),
  );
}

// 【補足】metadata の検証・正規化。
// - プロトタイプ汚染につながるキー（__proto__ 等）は黙って除外
// - 入力時（budget='user'）は、ストアやツールが付ける予約キー（内容ハッシュ等）を除外し、
//   公開内容ハッシュは信頼された発行元だけが付けられる
// - キーは 1〜120 文字で、安全な文字・秘密らしくない名前であること
// - 値はプリミティブ（有限の数値）で、安全な文字列・トークンらしくない値であること
// - 全体で 4KiB 以内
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
      // 日本語
      // 内容の指紋（ハッシュ等）はストアか artifact ツールが付けるもので、入力の提供者が付けることはない。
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

// 【補足】retention の検証。未指定なら永続化手段があれば restorable、無ければ ephemeral。
// pinned はこのランタイムでは非対応なのでエラー。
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

// 【補足】sizeBytes は 0 以上の安全な整数（2^53-1 以下）であること。
function normalizeSizeBytes(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new SessionArtifactValidationError(
      'sizeBytes must be a non-negative safe integer',
      'sizeBytes',
    );
  }
  return value;
}

// 【補足】kind 未指定時の推定。published→html、URL→link、それ以外はワークスペースファイルの拡張子から判定。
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

// 【補足】ワークスペースファイルの現在状態を調べる（セキュリティに配慮した手順）:
// 1. realpath で実体を解決し、ワークスペース外なら escaped（シンボリックリンクによる脱出）。
// 2. lstat → シンボリックリンクを辿らない open → fstat で、開いたファイルが確認したものと同一か
//    （dev/ino）を検証する。確認と使用の間に差し替えられる TOCTOU 攻撃への対策。
// 3. 期待値と比べ、サイズが違えば changed、サイズと mtime が同じなら available（ハッシュ省略）。
// 4. 100MiB 超またはハッシュ無効時は、期待ハッシュがあれば changed、無ければ available。
// 5. それ以外は SHA-256 を計算して期待ハッシュと比較する。
// 存在しなければ missing（壊れたリンクがワークスペース外を指していれば escaped も付ける）。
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
    // 日本語
    // 同一性は bigint の stat で比較する。NTFS のファイル ID は 64 ビットで、Number で表すと
    // 2^53 を超える部分の精度が失われる。そのため近い時刻に作られた 2 つのファイルが同じ ino 値に
    // 丸められ、差し替え検出をすり抜けてしまう可能性がある。
    const preOpenStat = await fs.lstat(realPath, { bigint: true });
    // Where O_NOFOLLOW does not exist (Windows) the helper compensates
    // with an lstat/open/fstat identity check instead of collapsing to a
    // plain open that follows symlinks (#8227).
    // 日本語
    // O_NOFOLLOW が存在しない環境（Windows）では、このヘルパーはシンボリックリンクを辿る素の open に
    // 退化する代わりに、lstat/open/fstat による同一性チェックで補う（#8227）。
    const handle = await openNoFollow(realPath);
    try {
      if (!isSameFile(preOpenStat, await handle.stat({ bigint: true }))) {
        return { status: 'missing', escaped: true };
      }
      // The identity fstat cannot be reused here: bigint stats return BigInt
      // fields and truncate mtimeMs, breaking the Number comparisons below.
      // 日本語
      // 同一性確認用の fstat の結果はここでは再利用できない。bigint の stat は BigInt 型のフィールドを
      // 返し mtimeMs も切り捨てるので、以下の Number での比較が壊れてしまう。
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
      // 日本語
      // inode が 0 になるボリューム: 事前チェックで見たファイルと同一であることを証明できなかった。
      // 存在しない成果物と同じく安全側（fail closed）に倒すが、観測していないシンボリックリンク脱出の
      // フラグは立てない。パスは上の内包チェックを通過しているため（#8227 の追加対応）。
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

// 【補足】デバイス番号と inode 番号が同じなら同一ファイルとみなす。
function isSameFile(before: BigIntStats, after: BigIntStats): boolean {
  return before.dev === after.dev && before.ino === after.ino;
}

// 【補足】開いたファイルハンドルから先頭（start: 0）からストリームで読み、SHA-256 を計算する。
// `for await ... of` は非同期イテレータを順に処理する構文で、大きなファイルでもメモリを圧迫しない。
async function hashFile(handle: FileHandle): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of handle.createReadStream({ start: 0 })) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

// 【補足】ファイルが available なら、内容ハッシュ・mtime・サイズを予約 metadata キーとして付与する。
// これが次回の changed 判定の基準値（ベースライン）になる。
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
  // 日本語
  // ファイルが大きすぎてハッシュを計算できなかった場合、残る基準値は記録したサイズだけなので、
  // sha256 が無くてもサイズは保存しなければならない。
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

// 【補足】記録時のサイズ。metadata の基準値を優先し、無ければ sizeBytes を使う。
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

// 【補足】今回の観測値（ハッシュ・サイズ・mtime）を保存し、前回の観測から変わったかを返す。
// ハッシュが両方あればハッシュで、無ければサイズと mtime で比較する。初回観測は「変化なし」。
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

// 【補足】記録時の基準値（サイズ・ハッシュ）と現在のファイルを比べて、内容が変わったかを判定する。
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

// 【補足】リンク先が存在しない（dangling）シンボリックリンクが、ワークスペース外を指しているかを調べる。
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

// 【補足】items を batchSize 件ずつ Promise.all で並列処理する（同時実行数の制限）。
// 一度に全件を並列にするとファイルディスクリプタ等を使い果たすおそれがあるため。
async function runInBatches<T>(
  items: T[],
  batchSize: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  for (let index = 0; index < items.length; index += batchSize) {
    await Promise.all(items.slice(index, index + batchSize).map(fn));
  }
}

// 【補足】ファイルが無い（ENOENT）、またはパスの途中がディレクトリでない（ENOTDIR）エラーか。
function isNotFoundError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

// 【補足】配列でも null でもない通常のオブジェクトか（型ガード）。
function isPlainMetadataObject(
  value: unknown,
): value is Record<string, string | number | boolean | null> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】O_NOFOLLOW でシンボリックリンクを開こうとしたときに返る ELOOP エラーか。
function isNoFollowSymlinkError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }
  return (error as { code?: unknown }).code === 'ELOOP';
}

// 【補足】path.relative の結果がワークスペース外（.. で始まる、または別ドライブ等で絶対パス）か。
function isOutsidePath(relative: string): boolean {
  return (
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  );
}
