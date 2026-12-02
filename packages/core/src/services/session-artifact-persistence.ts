/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { isTranscriptArtifactRecord } from '../utils/transcript-records.js';

export { selectActiveSideArtifactRecordUuids } from '../utils/transcript-records.js';

// 【補足】このファイルの役割: セッションの「アーティファクト（artifact）」— ツール/フック/
// クライアントが生成したファイル、リンク、HTML プレビュー、画像などの成果物 — を、トランスクリプト
// （JSONL）内のシステムレコードとして永続化するためのデータ型・検証・再構築ロジック。
// 永続化はイベントソーシング（event sourcing）方式:
// - `session_artifact_event` レコード: 作成/更新/削除の差分（changes）を連番（sequence）付きで記録
// - `session_artifact_snapshot` レコード: ある時点の全状態のスナップショット
// SessionArtifactSnapshotAccumulator がこれらを先頭から順に適用して現在の状態を再構築する。
// 主な利用箇所:
// - packages/acp-bridge/src/sessionArtifacts.ts: 実行時のアーティファクトストア（ID 生成やメタデータ予算）
// - packages/core/src/services/sessionService.ts: 復元時の再構築、フォーク時の ID 付け替え、件数サイドカー
// - packages/core/src/services/session-transcript-reader.ts: トランスクリプト読み込み時の集計
// 秘密情報（トークンや API キー）を含みそうな URL/メタデータを持つアーティファクトを、フォーク時に
// 引き継がないセキュリティ上のフィルタ（isForkSafeArtifact）も持つ（関数名は hasRestoreUnsafe* だが、
// このファイル内ではフォーク判定でのみ使われる）。

// 【補足】永続化フォーマットのバージョン。`as const` で型を number ではなくリテラル型 2 にしている。
export const SESSION_ARTIFACT_PERSISTENCE_VERSION = 2 as const;
// 【補足】管理コピー（managed copy）のコンテンツ ID 形式: SHA-256（64 桁 16 進）+ '-' + 16 桁 16 進。
const CONTENT_ID_PATTERN = /^[0-9a-f]{64}-[0-9a-f]{16}$/;
// 【補足】予約メタデータキー。ワークスペース上のファイル内容の指紋（SHA-256・更新時刻・サイズ）や
// 公開（published）コンテンツの SHA-256 を記録し、復元時にファイルが変わっていないか検証するのに使う。
export const WORKSPACE_CONTENT_SHA256_METADATA_KEY = 'qwen.workspace.sha256';
export const WORKSPACE_CONTENT_MTIME_MS_METADATA_KEY = 'qwen.workspace.mtimeMs';
export const WORKSPACE_CONTENT_SIZE_BYTES_METADATA_KEY =
  'qwen.workspace.sizeBytes';
export const PUBLISHED_CONTENT_SHA256_METADATA_KEY = 'qwen.published.sha256';
// 【補足】以下は永続化データの各種上限（件数・文字数）。悪意ある/壊れたトランスクリプトで
// メモリや表示が膨れ上がるのを防ぐ。上限を超えた分は切り捨てられる。
export const MAX_PERSISTED_ARTIFACTS = 500;
const MAX_PERSISTED_EVENT_CHANGES = 800;
const MAX_PERSISTED_IDS = 500;
const MAX_PERSISTED_MARKER_ARTIFACTS = MAX_PERSISTED_IDS * 2;
const MAX_PERSISTED_ID_CHARS = 200;
const MAX_PERSISTED_TITLE_CHARS = 200;
const MAX_PERSISTED_DESCRIPTION_CHARS = 1000;
const MAX_PERSISTED_PATH_CHARS = 500;
const MAX_PERSISTED_URL_CHARS = 2048;
const MAX_PERSISTED_MIME_CHARS = 120;
const MAX_PERSISTED_FIELD_CHARS = 200;
const MAX_PERSISTED_TIMESTAMP_CHARS = 64;
// 【補足】秘密のトークンらしき値を検出する正規表現。Bearer トークン、`sk-` で始まる API キー、
// GitHub トークン（ghp_/gho_/ghu_/ghs_/ghr_/github_pat_）、40 桁以上の 16 進、48 文字以上の base64 風文字列。
const SECRET_TOKEN_VALUE_PATTERN =
  /(?:^|\s)(?:bearer\s+\S{8,}|sk-[A-Za-z0-9_-]{12,}|(?:gh[pousr]|github_pat)_[A-Za-z0-9_/-]{12,}|[a-f0-9]{40,}|[A-Za-z0-9+/]{48,}={0,2})(?:$|\s)/i;

// 【補足】保持方針: 'ephemeral'＝一時的（永続化・復元しない）、'restorable'＝セッション再開時に復元、
// 'pinned'＝ユーザーがピン留めした（より強く保持する）もの。
export type SessionArtifactRetention = 'ephemeral' | 'restorable' | 'pinned';

// 【補足】以下は復元状態・警告・種類・保存先・生成元・ファイル状態を表す文字列リテラルのユニオン型群。
// storage: 'workspace'＝作業ディレクトリ内のファイル、'external_url'＝外部 URL、
// 'managed'＝管理領域にコピーしたもの、'published'＝公開済み（Web プレビューのスナップショット等）。
export type SessionArtifactRestoreState =
  | 'live'
  | 'restored'
  | 'unverified'
  | 'blocked';

export type SessionArtifactPersistenceWarning =
  | 'persistence_unavailable'
  | 'metadata_only_restore'
  | 'restore_validation_failed'
  | 'sticky_override_active';

export type PersistedSessionArtifactKind =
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

export type PersistedSessionArtifactStorage =
  | 'workspace'
  | 'external_url'
  | 'managed'
  | 'published';

export type PersistedSessionArtifactSource = 'tool' | 'hook' | 'client';

export type PersistedSessionArtifactStatus =
  | 'available'
  | 'missing'
  | 'changed';

// 【補足】管理領域に保存されたコンテンツのコピーへの参照（内容のハッシュとサイズ付き）。
export interface SessionArtifactContentRef {
  kind: 'managed_copy';
  contentId: string;
  sha256: string;
  sizeBytes: number;
  createdAt: string;
}

// 【補足】永続化されるアーティファクト 1 件。workspacePath / managedId / url のいずれかで
// 実体を指す。clientRetained はクライアントが保持を要求したか、toolCallId/toolName/hookEventName/
// clientId は生成元の追跡情報。
export interface PersistedSessionArtifact {
  id: string;
  kind: PersistedSessionArtifactKind;
  storage: PersistedSessionArtifactStorage;
  source: PersistedSessionArtifactSource;
  status: PersistedSessionArtifactStatus;
  title: string;
  description?: string;
  workspacePath?: string;
  managedId?: string;
  url?: string;
  mimeType?: string;
  sizeBytes?: number;
  metadata?: Record<string, string | number | boolean | null>;
  retention: SessionArtifactRetention;
  clientRetained: boolean;
  createdAt: string;
  updatedAt: string;
  persistedAt?: string;
  expiresAt?: string;
  contentRef?: SessionArtifactContentRef;
  toolCallId?: string;
  toolName?: string;
  hookEventName?: string;
  clientId?: string;
}

// 【補足】アーティファクトが「Web プレビューのスナップショット」（artifact ツールが公開した HTML）で
// あれば、そのスナップショット ID（UUID v4）を返す。条件をすべて満たさなければ undefined:
// 1. managedId が `preview-<UUIDv4>` 形式
// 2. kind='html'、storage='published'、metadata.artifactType='web_preview_snapshot'
// 3. 公開コンテンツの SHA-256 メタデータが 64 桁 16 進
// 4. 生成元が（指定されていれば）'artifact' ツール
// 5. url が `file:` スキームで、ホスト・クエリ・フラグメント無し、パスが
//    `/artifacts/snapshots/<id>/index.html` で終わる
// 偽装されたレコードを復元時に信用しないための厳密な判定【推測】。
// 呼び出し元: packages/acp-bridge/src/sessionArtifacts.ts、packages/core/src/tools/artifact/artifact-snapshots.ts など。
export function getWebPreviewSnapshotId(
  artifact: Partial<PersistedSessionArtifact>,
): string | undefined {
  const id =
    /^preview-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/.exec(
      artifact.managedId ?? '',
    )?.[1];
  const sha256 = artifact.metadata?.[PUBLISHED_CONTENT_SHA256_METADATA_KEY];
  if (
    !id ||
    artifact.kind !== 'html' ||
    artifact.storage !== 'published' ||
    artifact.metadata?.['artifactType'] !== 'web_preview_snapshot' ||
    typeof sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(sha256) ||
    (artifact.source !== undefined &&
      (artifact.source !== 'tool' ||
        artifact.toolName?.toLowerCase() !== 'artifact')) ||
    (artifact.toolName !== undefined &&
      artifact.toolName.toLowerCase() !== 'artifact')
  )
    return undefined;
  try {
    const url = new URL(artifact.url ?? '');
    if (
      url.protocol === 'file:' &&
      !url.host &&
      !url.search &&
      !url.hash &&
      url.pathname.endsWith(`/artifacts/snapshots/${id}/index.html`)
    )
      return id;
  } catch {
    return undefined;
  }
  return undefined;
}

export type SessionArtifactPersistedChangeAction =
  | 'created'
  | 'updated'
  | 'removed';

// 【補足】削除理由: 'explicit'＝ユーザー等による明示的削除（墓標 tombstone を残し再出現を防ぐ）、
// 'eviction'＝上限超過による追い出し、'unpin_to_ephemeral'＝ピン解除で一時扱いに戻した
// （sticky な一時扱いとして記録する）。
export type SessionArtifactPersistedRemovalReason =
  | 'explicit'
  | 'eviction'
  | 'unpin_to_ephemeral';

// 【補足】イベントレコード内の変更 1 件。
export interface SessionArtifactPersistedChange {
  action: SessionArtifactPersistedChangeAction;
  artifactId: string;
  artifact?: PersistedSessionArtifact;
  reason?: SessionArtifactPersistedRemovalReason;
}

// 【補足】`session_artifact_event` レコードの systemPayload。`typeof SESSION_ARTIFACT_PERSISTENCE_VERSION`
// は「その定数の型」＝ リテラル型 2 を指す（値ではなく型の位置で使う typeof）。
export interface SessionArtifactEventRecordPayload {
  v: typeof SESSION_ARTIFACT_PERSISTENCE_VERSION;
  sessionId: string;
  sequence: number;
  recordedAt: string;
  changes: SessionArtifactPersistedChange[];
  /** Authoritative restorable artifact count after this event, stamped by
   * the store so the summary sidecar can be refreshed without rebuilding the
   * journal. Derived and optional: older records omit it, and a fork remap
   * drops it because the forked session's count is unknown until its own
   * store writes one.
   * （このイベント後の、確定的な復元可能アーティファクト数。ストアが付与し、ジャーナルを
   * 再構築せずに件数サイドカーを更新できるようにする。派生値でありオプショナル: 古いレコードには
   * 無く、フォーク時の付け替えでは削除される。フォーク先セッションの件数は、そのセッション自身の
   * ストアが書くまで不明だから。） */
  artifactCount?: number;
}

// 【補足】`session_artifact_snapshot` レコードの systemPayload。ある時点の全状態:
// artifacts（有効なアーティファクト）、tombstonedIds（明示削除済み ID）、
// stickyEphemeralIds（ピン解除で一時扱いに固定された ID）、markerArtifacts（それら印付き ID の
// アーティファクト本体）。
export interface SessionArtifactSnapshotRecordPayload {
  v: typeof SESSION_ARTIFACT_PERSISTENCE_VERSION;
  sessionId: string;
  sequence: number;
  recordedAt: string;
  artifacts: PersistedSessionArtifact[];
  tombstonedIds?: string[];
  stickyEphemeralIds?: string[];
  markerArtifacts?: PersistedSessionArtifact[];
}

// 【補足】ジャーナルを再構築した結果。warnings に破損・切り捨て等の警告文が入る。
export interface RebuiltSessionArtifactSnapshot {
  v: typeof SESSION_ARTIFACT_PERSISTENCE_VERSION;
  sessionId: string;
  sequence: number;
  artifacts: PersistedSessionArtifact[];
  tombstonedIds: string[];
  stickyEphemeralIds: string[];
  markerArtifacts?: PersistedSessionArtifact[];
  warnings: string[];
}

// 【補足】ChatRecord に「似た」最小限の形（全プロパティ unknown）。どんなオブジェクトでも
// 受け取れるようにし、中身は検証関数で確認する（構造的型付け structural typing の活用）。
export interface SessionArtifactChatRecordLike {
  type?: unknown;
  subtype?: unknown;
  sessionId?: unknown;
  systemPayload?: unknown;
}

export function isSessionArtifactRecord(
  record: SessionArtifactChatRecordLike,
): boolean {
  return isTranscriptArtifactRecord(record);
}

// 【補足】セッション ID と識別キーから決定的（同じ入力なら常に同じ）なアーティファクト ID を作る。
// SHA-256 の先頭 16 桁（64 ビット）。同じファイル/URL を再登録しても ID が変わらないようにするため。
export function stableSessionArtifactId(
  sessionId: string,
  identityKey: string,
): string {
  return createHash('sha256')
    .update(`${sessionId}:${identityKey}`)
    .digest('hex')
    .slice(0, 16);
}

// 【補足】アーティファクトの実体を表す識別キー。優先順: ワークスペースパス > 管理 ID > URL。
export function sessionArtifactIdentityKey(
  artifact: Pick<
    PersistedSessionArtifact,
    'workspacePath' | 'managedId' | 'url'
  >,
): string | undefined {
  if (artifact.workspacePath) return `workspace:${artifact.workspacePath}`;
  if (artifact.managedId) return `managed:${artifact.managedId}`;
  if (artifact.url) return `url:${artifact.url}`;
  return undefined;
}

// 【補足】アーティファクトのレコードを順に適用して現在状態を再構築する集計器。
// session-transcript-reader.ts がトランスクリプトを 1 行ずつ読みながら add() を呼ぶ。
// 状態:
// - artifacts: 現在有効な（ephemeral 以外の）アーティファクト
// - tombstonedIds: 明示的に削除された ID（墓標）
// - stickyEphemeralIds: ピン解除で一時扱いに固定された ID
// - markerArtifacts: 上記 2 種の印が付いた ID のアーティファクト本体（墓標/一時扱いになった後も本体情報を保持するため【推測】）
// - sequence / lastSnapshotSequence: 最大の連番と、最後に適用したスナップショットの連番
export class SessionArtifactSnapshotAccumulator {
  private readonly artifacts = new Map<string, PersistedSessionArtifact>();
  private readonly tombstonedIds = new Set<string>();
  private readonly stickyEphemeralIds = new Set<string>();
  private readonly markerArtifacts = new Map<
    string,
    PersistedSessionArtifact
  >();
  private readonly warnings: string[] = [];
  private sequence = 0;
  private lastSnapshotSequence = 0;
  private sessionId: string | undefined;
  private sawRecord = false;

  constructor(fallbackSessionId?: string) {
    this.sessionId = fallbackSessionId;
  }

  // 【補足】レコード 1 件を適用する。
  // - スナップショット: 状態を全クリアしてスナップショットの内容で置き換える（ephemeral は除外）。
  // - イベント: スナップショットの連番以下なら古いイベントとして警告して無視。それ以外は各変更を適用:
  //   removed → 有効一覧から削除し、理由に応じて墓標/sticky 印/印付き本体を更新。
  //   created/updated → 有効一覧に登録し、墓標・sticky 印・印付き本体を解除（再作成で復活）。
  add(record: SessionArtifactChatRecordLike): void {
    if (!isSessionArtifactRecord(record)) return;
    if (record.subtype === 'session_artifact_snapshot') {
      const payload = normalizeSnapshotPayload(
        record.systemPayload,
        this.warnings,
      );
      if (!payload) return;
      this.sawRecord = true;
      this.sessionId = payload.sessionId;
      this.sequence = Math.max(this.sequence, payload.sequence);
      this.lastSnapshotSequence = payload.sequence;
      this.artifacts.clear();
      this.tombstonedIds.clear();
      this.stickyEphemeralIds.clear();
      this.markerArtifacts.clear();
      for (const id of payload.tombstonedIds ?? []) this.tombstonedIds.add(id);
      for (const id of payload.stickyEphemeralIds ?? []) {
        this.stickyEphemeralIds.add(id);
      }
      const markerIds = new Set([
        ...this.tombstonedIds,
        ...this.stickyEphemeralIds,
      ]);
      for (const artifact of payload.markerArtifacts ?? []) {
        if (markerIds.has(artifact.id)) {
          this.markerArtifacts.set(artifact.id, artifact);
        }
      }
      for (const artifact of payload.artifacts) {
        if (artifact.retention === 'ephemeral') continue;
        this.artifacts.set(artifact.id, artifact);
        this.markerArtifacts.delete(artifact.id);
      }
      return;
    }

    const payload = normalizeEventPayload(record.systemPayload, this.warnings);
    if (!payload) return;
    this.sawRecord = true;
    this.sessionId = payload.sessionId;
    if (payload.sequence <= this.lastSnapshotSequence) {
      this.warnings.push(
        `skipped stale event sequence ${payload.sequence} at or before snapshot sequence ${this.lastSnapshotSequence}`,
      );
      return;
    }
    this.sequence = Math.max(this.sequence, payload.sequence);
    for (const change of payload.changes) {
      if (change.action === 'removed') {
        this.artifacts.delete(change.artifactId);
        if (change.reason === 'explicit') {
          this.tombstonedIds.add(change.artifactId);
          this.stickyEphemeralIds.delete(change.artifactId);
          if (change.artifact) {
            this.markerArtifacts.set(change.artifactId, change.artifact);
          }
        }
        if (change.reason === 'eviction') {
          this.stickyEphemeralIds.delete(change.artifactId);
          this.markerArtifacts.delete(change.artifactId);
        }
        if (change.reason === 'unpin_to_ephemeral') {
          this.stickyEphemeralIds.add(change.artifactId);
          if (change.artifact) {
            this.markerArtifacts.set(change.artifactId, change.artifact);
          }
        }
        continue;
      }
      if (!change.artifact || change.artifact.retention === 'ephemeral') {
        continue;
      }
      this.artifacts.set(change.artifact.id, change.artifact);
      this.tombstonedIds.delete(change.artifact.id);
      this.stickyEphemeralIds.delete(change.artifact.id);
      this.markerArtifacts.delete(change.artifact.id);
    }
  }

  // 【補足】再構築結果を返す。有効なアーティファクトレコードを 1 件も見ていなければ undefined。
  finish(): RebuiltSessionArtifactSnapshot | undefined {
    if (!this.sawRecord || !this.sessionId) return undefined;

    return {
      v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
      sessionId: this.sessionId,
      sequence: this.sequence,
      artifacts: Array.from(this.artifacts.values()),
      tombstonedIds: Array.from(this.tombstonedIds),
      stickyEphemeralIds: Array.from(this.stickyEphemeralIds),
      ...(this.markerArtifacts.size > 0
        ? { markerArtifacts: Array.from(this.markerArtifacts.values()) }
        : {}),
      warnings: this.warnings,
    };
  }

  /**
   * Warnings collected even when no readable record produced a snapshot —
   * an all-refused journal still carries its damage warnings here.
   *
   * 日本語
   * 読めるレコードが無くスナップショットが作られなかった場合でも集めた警告 —
   * すべて拒否されたジャーナルも、その損傷の警告はここに残る。
   */
  warningList(): readonly string[] {
    return this.warnings;
  }
}

// 【補足】レコード配列から一括で再構築するヘルパー（sessionService.ts から利用）。
// outWarnings を渡すと、スナップショットが作れなかった場合も含めて警告が追記される。
export function rebuildSessionArtifactSnapshot(
  records: readonly SessionArtifactChatRecordLike[],
  fallbackSessionId?: string,
  outWarnings?: string[],
): RebuiltSessionArtifactSnapshot | undefined {
  const accumulator = new SessionArtifactSnapshotAccumulator(fallbackSessionId);
  for (const record of records) accumulator.add(record);
  const snapshot = accumulator.finish();
  if (outWarnings) outWarnings.push(...accumulator.warningList());
  return snapshot;
}

/**
 * Published `file:` locators without a web-preview snapshot. The bridge
 * refuses every one of them on restore — whatever its kind or id — via
 * the URL validation (allowFile is false for them), and excludes them
 * from the payload's restorable count. Shared by the bridge's count and
 * the derived sidecar seed so the two definitions cannot drift: a
 * narrower seed rule would flip the row's count between the seed and the
 * next durable event stamp for the session's life.
 *
 * 日本語
 * Web プレビューのスナップショットではない、公開（published）された `file:` ロケータ。ブリッジは
 * 復元時に、種類や ID に関係なくそれらをすべて URL 検証で拒否し（それらに対しては allowFile が
 * false）、ペイロードの復元可能件数からも除外する。ブリッジの件数計算と派生サイドカーの初期値
 * （seed）とで共有することで、2 つの定義がずれないようにしている: seed 側のルールが狭いと、
 * そのセッションが続く限り、行の件数が seed の値と次の永続イベントで付与される値との間で
 * 行ったり来たりしてしまう。
 */
export function isNonSnapshotPublishedFileUrl(
  artifact: Partial<PersistedSessionArtifact>,
): boolean {
  if (artifact.storage !== 'published') return false;
  if (getWebPreviewSnapshotId(artifact) !== undefined) return false;
  try {
    return new URL(artifact.url ?? '').protocol === 'file:';
  } catch {
    return false;
  }
}

/**
 * The set a cold open actually restores: non-ephemeral artifacts minus
 * the non-snapshot published file locators the bridge drops on restore.
 * The derived sidecar count must describe this set, not the raw rebuild —
 * otherwise a legacy journal over-counts the row for the session's life.
 * A real published web-preview snapshot stays counted.
 *
 * 日本語
 * コールドオープン（セッションを新たに開く）時に実際に復元される集合: ephemeral でない
 * アーティファクトから、ブリッジが復元時に捨てる「スナップショットでない公開 file ロケータ」を
 * 除いたもの。派生サイドカーの件数は生の再構築結果ではなくこの集合を表さなければならない —
 * さもないと、古い形式のジャーナルではそのセッションが続く限り行の件数が過大になる。
 * 本物の公開済み Web プレビュースナップショットは件数に含めたまま。
 */
export function isRestorablePersistedArtifact(
  artifact: PersistedSessionArtifact,
): boolean {
  return (
    artifact.retention !== 'ephemeral' &&
    !isNonSnapshotPublishedFileUrl(artifact)
  );
}

/**
 * Whether a rebuilt snapshot's warnings disqualify the journal as an
 * authority for derived writes. Per-artifact skips (malformed, oversized
 * metadata, missing id/title) leave the surviving sequence trustworthy;
 * record-level damage (stale sequences, malformed or truncated events,
 * discarded change entries) does not. Shared by the library mutation
 * guard and the load-time sidecar seed so both refuse the same journals.
 *
 * 日本語
 * 再構築したスナップショットの警告が、そのジャーナルを派生書き込みの根拠として不適格にするか
 * どうか。アーティファクト単位のスキップ（不正な形、大きすぎるメタデータ、id/title の欠落）は
 * 残った連番の信頼性を損なわない。レコード単位の損傷（古い連番、不正または途中で切れたイベント、
 * 捨てられた変更エントリ）は損なう。ライブラリの変更ガードとロード時のサイドカー初期化の両方で
 * 共有し、同じジャーナルを拒否するようにしている。
 */
export function hasDisqualifyingArtifactJournalWarning(
  warnings: readonly string[],
): boolean {
  return warnings.some(
    (warning) =>
      // The per-artifact prefix must not swallow the change-level drop
      // 'skipped malformed artifact change': a discarded change entry is
      // record-level damage (the artifact it would create is missing from
      // the rebuild), unlike the id-interpolated per-artifact skips.
      // アーティファクト単位の接頭辞判定で、変更単位の破棄 'skipped malformed artifact change' を
      // 飲み込んではならない: 捨てられた変更エントリはレコード単位の損傷である（それが作るはずの
      // アーティファクトが再構築結果から欠ける）。ID を埋め込んだアーティファクト単位のスキップとは違う。
      (!warning.startsWith('skipped malformed artifact ') ||
        warning === 'skipped malformed artifact change') &&
      !warning.startsWith('skipped oversized metadata for artifact ') &&
      warning !== 'skipped artifact without id/title',
  );
}

// 【補足】セッションをフォーク（複製）するとき、アーティファクトレコードのペイロードを新セッション用に
// 書き換える（sessionService.ts のフォーク処理から、レコードごとに呼ばれる）。
// - ID は新セッション ID を元に stableSessionArtifactId で再計算する（同じ実体なら同じ新 ID）。
// - 秘密情報を含みそうなアーティファクト（fork-unsafe）は引き継がない。ただし後続の削除イベント等で
//   参照される可能性があるので、ID の対応表（remappedArtifactIds）にはエントリを入れておく。
// - remappedArtifactIds はレコードをまたいで共有される可変の Map（デフォルト引数で新規作成）で、
//   旧 ID → 新 ID の対応を蓄積し、墓標 ID などの付け替えに使う。
// - スナップショットでもイベントでもないペイロードはそのまま返す。
export function remapSessionArtifactPayloadForFork(
  payload: unknown,
  sourceSessionId: string,
  newSessionId: string,
  remappedArtifactIds = new Map<string, string>(),
): unknown {
  const snapshot = normalizeSnapshotPayload(payload, []);
  if (snapshot) {
    const {
      markerArtifacts: snapshotMarkerArtifacts,
      ...snapshotWithoutMarkers
    } = snapshot;
    const artifacts: PersistedSessionArtifact[] = [];
    for (const artifact of snapshot.artifacts) {
      const remapped = remapForkSafeSessionArtifactForFork(
        artifact,
        sourceSessionId,
        newSessionId,
      );
      if (!remapped) {
        seedForkArtifactIdRemap(artifact, newSessionId, remappedArtifactIds);
        continue;
      }
      remappedArtifactIds.set(artifact.id, remapped.id);
      artifacts.push(remapped);
    }
    const markerIds = new Set([
      ...(snapshot.tombstonedIds ?? []),
      ...(snapshot.stickyEphemeralIds ?? []),
    ]);
    const markerArtifacts = (snapshotMarkerArtifacts ?? [])
      .filter((artifact) => markerIds.has(artifact.id))
      .map((artifact) => {
        const remapped = remapForkSafeSessionArtifactForFork(
          artifact,
          sourceSessionId,
          newSessionId,
        );
        if (!remapped) {
          seedForkArtifactIdRemap(artifact, newSessionId, remappedArtifactIds);
          return undefined;
        }
        remappedArtifactIds.set(artifact.id, remapped.id);
        return remapped;
      })
      .filter((artifact) => artifact !== undefined);
    return {
      ...snapshotWithoutMarkers,
      sessionId: newSessionId,
      artifacts,
      ...(markerArtifacts.length > 0 ? { markerArtifacts } : {}),
      tombstonedIds: (snapshot.tombstonedIds ?? []).map((artifactId) =>
        remapArtifactIdForFork(
          artifactId,
          sourceSessionId,
          newSessionId,
          remappedArtifactIds,
        ),
      ),
      stickyEphemeralIds: (snapshot.stickyEphemeralIds ?? []).map(
        (artifactId) =>
          remapArtifactIdForFork(
            artifactId,
            sourceSessionId,
            newSessionId,
            remappedArtifactIds,
          ),
      ),
    } satisfies SessionArtifactSnapshotRecordPayload;
  }

  const event = normalizeEventPayload(payload, []);
  if (!event) return payload;
  // The source's restorable count does not survive the fork: fork-unsafe
  // artifacts are dropped and ids are remapped, so the forked session's
  // count is unknown until its own store stamps a fresh one.
  // 元セッションの復元可能件数はフォーク先には引き継がれない: フォークに安全でないアーティファクトは
  // 落とされ ID も付け替えられるので、フォーク先セッションの件数は、そのセッション自身のストアが
  // 新しい値を付与するまで不明。
  // 【補足】`artifactCount: _sourceArtifactCount` は分割代入でプロパティを取り除くためのイディオム
  // （先頭の `_` は「使わない変数」を示す慣例）。
  const { artifactCount: _sourceArtifactCount, ...eventWithoutCount } = event;
  return {
    ...eventWithoutCount,
    sessionId: newSessionId,
    changes: event.changes
      .map((change): SessionArtifactPersistedChange | undefined => {
        if (change.artifact) {
          const artifact = remapForkSafeSessionArtifactForFork(
            change.artifact,
            sourceSessionId,
            newSessionId,
          );
          if (!artifact) {
            if (change.action !== 'removed') return undefined;
            seedForkArtifactIdRemap(
              change.artifact,
              newSessionId,
              remappedArtifactIds,
            );
            const { artifact: _unsafeArtifact, ...changeWithoutArtifact } =
              change;
            return {
              ...changeWithoutArtifact,
              artifactId: remapArtifactIdForFork(
                change.artifactId,
                sourceSessionId,
                newSessionId,
                remappedArtifactIds,
              ),
            };
          }
          remappedArtifactIds.set(change.artifactId, artifact.id);
          return {
            ...change,
            artifactId: artifact.id,
            artifact,
          };
        }
        if (change.action === 'removed') {
          return {
            ...change,
            artifactId: remapArtifactIdForFork(
              change.artifactId,
              sourceSessionId,
              newSessionId,
              remappedArtifactIds,
            ),
          };
        }
        return {
          ...change,
          artifactId: remapArtifactIdForFork(
            change.artifactId,
            sourceSessionId,
            newSessionId,
            remappedArtifactIds,
          ),
        };
      })
      .filter((change) => change !== undefined),
  } satisfies SessionArtifactEventRecordPayload;
}

// 【補足】フォークに安全なら新セッション用に書き換えたアーティファクトを、安全でなければ undefined を返す。
function remapForkSafeSessionArtifactForFork(
  artifact: PersistedSessionArtifact,
  sourceSessionId: string,
  newSessionId: string,
): PersistedSessionArtifact | undefined {
  if (!isForkSafeArtifact(artifact)) return undefined;
  return remapSessionArtifactForFork(artifact, sourceSessionId, newSessionId);
}

// 【補足】引き継がない（fork-unsafe な）アーティファクトについても、安全な識別キーが得られれば
// 旧 ID → 新 ID の対応だけを登録しておく（墓標 ID などを一貫して付け替えるため）。
function seedForkArtifactIdRemap(
  artifact: PersistedSessionArtifact,
  newSessionId: string,
  remappedArtifactIds: Map<string, string>,
): void {
  const identityKey = forkSafeSessionArtifactIdentityKey(artifact);
  if (!identityKey) return;
  remappedArtifactIds.set(
    artifact.id,
    stableSessionArtifactId(newSessionId, identityKey),
  );
}

// 【補足】sessionArtifactIdentityKey と同じだが、秘密情報を含みそうな URL はキーに使わない
// （ハッシュ化されるとはいえ、秘密を含む文字列から ID を導出しないため【推測】）。
function forkSafeSessionArtifactIdentityKey(
  artifact: Pick<
    PersistedSessionArtifact,
    'workspacePath' | 'managedId' | 'url'
  >,
): string | undefined {
  if (artifact.workspacePath) return `workspace:${artifact.workspacePath}`;
  if (artifact.managedId) return `managed:${artifact.managedId}`;
  if (artifact.url && !hasRestoreUnsafeUrl(artifact.url)) {
    return `url:${artifact.url}`;
  }
  return undefined;
}

// 【補足】旧 ID を新 ID に変換する。対応表に無ければ `fork:<元セッション>:<旧ID>` から決定的に生成する。
function remapArtifactIdForFork(
  artifactId: string,
  sourceSessionId: string,
  newSessionId: string,
  remappedArtifactIds: ReadonlyMap<string, string>,
): string {
  return (
    remappedArtifactIds.get(artifactId) ??
    stableSessionArtifactId(
      newSessionId,
      `fork:${sourceSessionId}:${artifactId}`,
    )
  );
}

// 【補足】アーティファクト 1 件を新セッション用に複製する。ID を付け替え、pinned は restorable に
// 格下げし（ピン留めは元セッションでのユーザー操作なので引き継がない【推測】）、元セッション固有の
// contentRef（管理コピー）・expiresAt・clientId を削除する。
function remapSessionArtifactForFork(
  artifact: PersistedSessionArtifact,
  sourceSessionId: string,
  newSessionId: string,
): PersistedSessionArtifact {
  const identityKey = sessionArtifactIdentityKey(artifact);
  const id = identityKey
    ? stableSessionArtifactId(newSessionId, identityKey)
    : stableSessionArtifactId(
        newSessionId,
        `fork:${sourceSessionId}:${artifact.id}`,
      );
  const next: PersistedSessionArtifact = {
    ...artifact,
    id,
    retention:
      artifact.retention === 'pinned' ? 'restorable' : artifact.retention,
  };
  delete next.contentRef;
  delete next.expiresAt;
  delete next.clientId;
  return next;
}

// 【補足】フォークしてよいか: メタデータに秘密らしき値が無く、URL が（Web プレビュー
// スナップショットを除き）安全であること。
function isForkSafeArtifact(artifact: PersistedSessionArtifact): boolean {
  if (artifact.metadata && hasRestoreUnsafeMetadata(artifact.metadata)) {
    return false;
  }
  if (
    artifact.url &&
    hasRestoreUnsafeUrl(artifact.url) &&
    !getWebPreviewSnapshotId(artifact)
  ) {
    return false;
  }
  return true;
}

// 【補足】メタデータが復元/フォークに危険か（このファイルでは isForkSafeArtifact から使用）: 空キー・秘密らしきキー名（token, password 等）、
// 有限でない数値、予約キー以外での秘密らしき文字列値があれば true。
function hasRestoreUnsafeMetadata(
  metadata: Record<string, string | number | boolean | null>,
): boolean {
  for (const [key, value] of Object.entries(metadata)) {
    if (!key || isSecretLikeText(key)) {
      return true;
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
      return true;
    }
    if (
      typeof value === 'string' &&
      !isReservedWorkspaceMetadataKey(key) &&
      isSecretLikeMetadataValue(value)
    ) {
      return true;
    }
  }
  return false;
}

// 【補足】URL が復元/フォークに危険か判定する。次のいずれかで true:
// 1. URL として解析できない、または http/https 以外のスキーム
// 2. ユーザー名/パスワードを含む（`https://user:pass@host`）
// 3. クエリパラメータのキー名または値が秘密らしい（例: `?access_token=...`）
// 4. パスのセグメント（URL デコード後）が秘密らしい値
// 5. フラグメント（# 以降）が秘密らしい（OAuth の implicit flow ではトークンが # に入り得るため【推測】）
function hasRestoreUnsafeUrl(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return true;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return true;
  }
  if (parsed.username || parsed.password) {
    return true;
  }
  for (const [key, urlValue] of parsed.searchParams) {
    if (isSecretLikeText(key) || isSecretLikeUrlValue(urlValue)) {
      return true;
    }
  }
  for (const segment of parsed.pathname.split('/').filter(Boolean)) {
    let decodedSegment = segment;
    try {
      decodedSegment = decodeURIComponent(segment);
    } catch {
      // Keep scanning the raw segment if URL parsing accepted malformed escape.
      // URL の解析が不正なエスケープを受け入れていた場合は、生のセグメントのまま走査を続ける。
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
    // URL の解析が不正なエスケープを受け入れていた場合は、生のフラグメントのまま走査を続ける。
  }
  for (const candidate of candidates) {
    if (isSecretLikeText(candidate) || isSecretLikeUrlValue(candidate)) {
      return true;
    }
    for (const [key, value] of new URLSearchParams(candidate)) {
      if (isSecretLikeText(key) || isSecretLikeUrlValue(value)) {
        return true;
      }
    }
  }
  return false;
}

// 【補足】キー名などのテキストが秘密情報を示す単語を含むか。camelCase を kebab-case に変換してから
// （例: accessToken → access-Token）、区切り文字で囲まれた token/secret/password/api-key 等を探す。
function isSecretLikeText(value: string): boolean {
  const normalized = value.replace(/([a-z])([A-Z])/g, '$1-$2');
  return /(?:^|[-_.])(token|secret|password|passwd|pwd|cookie|authorization|credential|signature|sig|api[-_]?key|access[-_]?key)(?:$|[-_.=&#])/i.test(
    normalized,
  );
}

function isSecretLikeUrlValue(value: string): boolean {
  return SECRET_TOKEN_VALUE_PATTERN.test(value.trim());
}

// 【補足】メタデータ値用の判定。URL 用より緩く、値「全体」が Bearer/sk-/GitHub トークン形式の場合のみ
// true（ハッシュ値などの長い 16 進文字列は正当なメタデータであり得るため除外している【推測】）。
function isSecretLikeMetadataValue(value: string): boolean {
  return /^(?:bearer\s+\S{8,}|sk-[A-Za-z0-9_-]{12,}|(?:gh[pousr]|github_pat)_[A-Za-z0-9_/-]{12,})$/i.test(
    value.trim(),
  );
}

// 【補足】スナップショットペイロードを検証・正規化する。致命的な不備（オブジェクトでない、バージョン
// 不一致、artifacts 配列が無い、sessionId が無い）なら警告を追加して undefined。件数上限を超えた分は
// 警告付きで切り捨て、各アーティファクトは normalizePersistedArtifact で個別に検証する。
// 警告は呼び出し側から渡された配列（warnings）に push する（出力引数パターン）。
export function normalizeSnapshotPayload(
  value: unknown,
  warnings: string[],
): SessionArtifactSnapshotRecordPayload | undefined {
  if (!isRecord(value)) {
    warnings.push('skipped malformed snapshot record');
    return undefined;
  }
  if (value['v'] !== SESSION_ARTIFACT_PERSISTENCE_VERSION) {
    warnings.push(
      `skipped v${String(value['v'])} snapshot record (expected v${SESSION_ARTIFACT_PERSISTENCE_VERSION})`,
    );
    return undefined;
  }
  if (!Array.isArray(value['artifacts'])) {
    warnings.push('skipped snapshot record without artifacts array');
    return undefined;
  }
  const sessionId = getString(value, 'sessionId');
  if (!sessionId) {
    warnings.push('skipped snapshot record without sessionId');
    return undefined;
  }
  const rawArtifacts = value['artifacts'];
  if (rawArtifacts.length > MAX_PERSISTED_ARTIFACTS) {
    warnings.push(
      `snapshot artifact list truncated to ${MAX_PERSISTED_ARTIFACTS}`,
    );
  }
  const rawMarkerArtifacts = Array.isArray(value['markerArtifacts'])
    ? value['markerArtifacts']
    : [];
  if (rawMarkerArtifacts.length > MAX_PERSISTED_MARKER_ARTIFACTS) {
    warnings.push(
      `snapshot marker artifact list truncated to ${MAX_PERSISTED_MARKER_ARTIFACTS}`,
    );
  }
  const artifacts = rawArtifacts
    .slice(0, MAX_PERSISTED_ARTIFACTS)
    .map((artifact) => normalizePersistedArtifact(artifact, warnings))
    .filter((artifact) => artifact !== undefined);
  const markerArtifacts = rawMarkerArtifacts
    .slice(0, MAX_PERSISTED_MARKER_ARTIFACTS)
    .map((artifact) => normalizePersistedArtifact(artifact, warnings))
    .filter((artifact) => artifact !== undefined);
  return {
    v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
    sessionId,
    sequence: getNonNegativeInteger(value, 'sequence') ?? 0,
    recordedAt:
      getString(value, 'recordedAt', MAX_PERSISTED_TIMESTAMP_CHARS) ??
      new Date(0).toISOString(),
    artifacts,
    ...(markerArtifacts.length > 0 ? { markerArtifacts } : {}),
    tombstonedIds: getStringArray(value, 'tombstonedIds', MAX_PERSISTED_IDS),
    stickyEphemeralIds: getStringArray(
      value,
      'stickyEphemeralIds',
      MAX_PERSISTED_IDS,
    ),
  };
}

// 【補足】イベントペイロードを検証・正規化する（方針は normalizeSnapshotPayload と同じ）。
export function normalizeEventPayload(
  value: unknown,
  warnings: string[],
): SessionArtifactEventRecordPayload | undefined {
  if (!isRecord(value)) {
    warnings.push('skipped malformed event record');
    return undefined;
  }
  if (value['v'] !== SESSION_ARTIFACT_PERSISTENCE_VERSION) {
    warnings.push(
      `skipped v${String(value['v'])} event record (expected v${SESSION_ARTIFACT_PERSISTENCE_VERSION})`,
    );
    return undefined;
  }
  if (!Array.isArray(value['changes'])) {
    warnings.push('skipped event record without changes array');
    return undefined;
  }
  const sessionId = getString(value, 'sessionId', MAX_PERSISTED_ID_CHARS);
  if (!sessionId) {
    warnings.push('skipped event record without sessionId');
    return undefined;
  }
  const rawChanges = value['changes'];
  if (rawChanges.length > MAX_PERSISTED_EVENT_CHANGES) {
    warnings.push(
      `event change list truncated to ${MAX_PERSISTED_EVENT_CHANGES}`,
    );
  }
  // Derived summary hint: preserve silently when valid, drop when not. A
  // malformed count must never invalidate the authoritative journal record.
  // 派生的な要約のヒント: 正しければ黙って保持し、不正なら捨てる。不正な件数が、正本である
  // ジャーナルのレコードを無効にすることがあってはならない。
  const artifactCount = getNonNegativeInteger(value, 'artifactCount');
  return {
    v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
    sessionId,
    sequence: getNonNegativeInteger(value, 'sequence') ?? 0,
    recordedAt:
      getString(value, 'recordedAt', MAX_PERSISTED_TIMESTAMP_CHARS) ??
      new Date(0).toISOString(),
    changes: rawChanges
      .slice(0, MAX_PERSISTED_EVENT_CHANGES)
      .map((change) => normalizePersistedChange(change, warnings))
      .filter((change) => change !== undefined),
    ...(artifactCount !== undefined ? { artifactCount } : {}),
  };
}

// 【補足】変更 1 件を検証する。action が不正、または artifactId が（artifact.id からも）得られなければ破棄。
// 不明な reason は黙って省略する。
function normalizePersistedChange(
  value: unknown,
  warnings: string[],
): SessionArtifactPersistedChange | undefined {
  if (!isRecord(value)) {
    warnings.push('skipped malformed artifact change');
    return undefined;
  }
  const action = value['action'];
  if (action !== 'created' && action !== 'updated' && action !== 'removed') {
    warnings.push('skipped artifact change with invalid action');
    return undefined;
  }
  const artifact = normalizePersistedArtifact(value['artifact'], warnings);
  const artifactId =
    getString(value, 'artifactId', MAX_PERSISTED_ID_CHARS) ?? artifact?.id;
  if (!artifactId) {
    warnings.push('skipped artifact change without artifactId');
    return undefined;
  }
  const reason = value['reason'];
  return {
    action,
    artifactId,
    ...(artifact ? { artifact } : {}),
    ...(reason === 'explicit' ||
    reason === 'eviction' ||
    reason === 'unpin_to_ephemeral'
      ? { reason }
      : {}),
  };
}

// 【補足】アーティファクト 1 件を検証・正規化する。id と title は必須、kind/storage/source は
// 許可リストの値でなければアーティファクトごと破棄（警告付き）。status は不明なら 'missing'、retention は不明なら 'restorable' に
// フォールバックする。文字列フィールドは上限文字数を超えると欠落扱い（undefined）になる。
function normalizePersistedArtifact(
  value: unknown,
  warnings: string[],
): PersistedSessionArtifact | undefined {
  if (!isRecord(value)) return undefined;
  const id = getString(value, 'id', MAX_PERSISTED_ID_CHARS);
  const title = getString(value, 'title', MAX_PERSISTED_TITLE_CHARS);
  if (!id || !title) {
    warnings.push('skipped artifact without id/title');
    return undefined;
  }

  const kind = normalizeLiteral<PersistedSessionArtifactKind>(value['kind'], [
    'file',
    'link',
    'html',
    'image',
    'video',
    'audio',
    'pdf',
    'notebook',
    'document',
    'other',
  ]);
  const storage = normalizeLiteral<PersistedSessionArtifactStorage>(
    value['storage'],
    ['workspace', 'external_url', 'managed', 'published'],
  );
  const source = normalizeLiteral<PersistedSessionArtifactSource>(
    value['source'],
    ['tool', 'hook', 'client'],
  );
  const status =
    normalizeLiteral<PersistedSessionArtifactStatus>(value['status'], [
      'available',
      'missing',
      'changed',
    ]) ?? 'missing';
  const retention =
    normalizeLiteral<SessionArtifactRetention>(value['retention'], [
      'ephemeral',
      'restorable',
      'pinned',
    ]) ?? 'restorable';
  if (!kind || !storage || !source) {
    warnings.push(`skipped malformed artifact ${id}`);
    return undefined;
  }

  const metadata = normalizeMetadata(value['metadata'], warnings, id);
  const description = getString(
    value,
    'description',
    MAX_PERSISTED_DESCRIPTION_CHARS,
  );
  const workspacePath = getString(
    value,
    'workspacePath',
    MAX_PERSISTED_PATH_CHARS,
  );
  const managedId = getString(value, 'managedId', MAX_PERSISTED_FIELD_CHARS);
  const url = getString(value, 'url', MAX_PERSISTED_URL_CHARS);
  const mimeType = getString(value, 'mimeType', MAX_PERSISTED_MIME_CHARS);
  const sizeBytes = getNonNegativeInteger(value, 'sizeBytes');
  const persistedAt = getString(
    value,
    'persistedAt',
    MAX_PERSISTED_TIMESTAMP_CHARS,
  );
  const expiresAt = getString(
    value,
    'expiresAt',
    MAX_PERSISTED_TIMESTAMP_CHARS,
  );
  const contentRef = normalizeContentRef(value['contentRef']);
  const toolCallId = getString(value, 'toolCallId', MAX_PERSISTED_FIELD_CHARS);
  const toolName = getString(value, 'toolName', MAX_PERSISTED_FIELD_CHARS);
  const hookEventName = getString(
    value,
    'hookEventName',
    MAX_PERSISTED_FIELD_CHARS,
  );
  const clientId = getString(value, 'clientId', MAX_PERSISTED_FIELD_CHARS);
  return {
    id,
    kind,
    storage,
    source,
    status,
    title,
    ...(description ? { description } : {}),
    ...(workspacePath ? { workspacePath } : {}),
    ...(managedId ? { managedId } : {}),
    ...(url ? { url } : {}),
    ...(mimeType ? { mimeType } : {}),
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    ...(metadata ? { metadata } : {}),
    retention,
    clientRetained: value['clientRetained'] === true,
    createdAt:
      getString(value, 'createdAt', MAX_PERSISTED_TIMESTAMP_CHARS) ??
      new Date(0).toISOString(),
    updatedAt:
      getString(value, 'updatedAt', MAX_PERSISTED_TIMESTAMP_CHARS) ??
      new Date(0).toISOString(),
    ...(persistedAt ? { persistedAt } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(contentRef ? { contentRef } : {}),
    ...(toolCallId ? { toolCallId } : {}),
    ...(toolName ? { toolName } : {}),
    ...(hookEventName ? { hookEventName } : {}),
    ...(clientId ? { clientId } : {}),
  };
}

// 【補足】管理コピー参照を検証する。ID 形式・SHA-256 形式・サイズ・作成日時がすべて正しい場合のみ採用。
function normalizeContentRef(
  value: unknown,
): SessionArtifactContentRef | undefined {
  if (!isRecord(value) || value['kind'] !== 'managed_copy') return undefined;
  const contentId = getString(value, 'contentId', MAX_PERSISTED_FIELD_CHARS);
  const sha256 = getString(value, 'sha256', 64);
  const sizeBytes = getNonNegativeInteger(value, 'sizeBytes');
  const createdAt = getString(
    value,
    'createdAt',
    MAX_PERSISTED_TIMESTAMP_CHARS,
  );
  if (
    !contentId ||
    !CONTENT_ID_PATTERN.test(contentId) ||
    !sha256 ||
    !/^[0-9a-f]{64}$/.test(sha256) ||
    sizeBytes === undefined ||
    !createdAt
  ) {
    return undefined;
  }
  return { kind: 'managed_copy', contentId, sha256, sizeBytes, createdAt };
}

// 【補足】メタデータを検証・サニタイズする。エントリ単位で次を除外する:
// - プロトタイプ汚染につながるキー（__proto__ 等）、120 文字超のキー
// - 制御文字/不可視文字、HTML タグ・エンティティ・`javascript:`・危険な data URL・`onxxx=` 属性
//   を含むキーや文字列値（UI 表示時の XSS 対策）
// - 予約された指紋キーで形式が正しくないもの
// 値はプリミティブ（null/string/number/boolean）のみ許可。結果が 4096 バイト（指紋キーを除く）を
// 超えたらメタデータ全体を捨てる。
function normalizeMetadata(
  value: unknown,
  warnings: string[],
  artifactId: string,
): Record<string, string | number | boolean | null> | undefined {
  if (!isRecord(value)) return undefined;
  const normalized: Record<string, string | number | boolean | null> = {};
  for (const [key, item] of Object.entries(value)) {
    if (isPrototypeMetadataKey(key)) continue;
    if (key.length > 120) continue;
    if (hasControlCharacter(key) || hasUnsafeDisplayPayload(key)) continue;
    if (
      item === null ||
      typeof item === 'string' ||
      typeof item === 'number' ||
      typeof item === 'boolean'
    ) {
      if (
        isAdoptableContentFingerprintKey(key) &&
        !isContentFingerprintMetadataEntry(key, item)
      ) {
        continue;
      }
      if (
        typeof item === 'string' &&
        (hasControlCharacter(item) || hasUnsafeDisplayPayload(item))
      ) {
        continue;
      }
      normalized[key] = item;
    }
  }
  if (Object.keys(normalized).length === 0) return undefined;
  if (metadataBudgetBytes(normalized) > 4096) {
    warnings.push(`skipped oversized metadata for artifact ${artifactId}`);
    return undefined;
  }
  return normalized;
}

// 【補足】プロトタイプ汚染（prototype pollution）の原因となり得るキーかどうか。
export function isPrototypeMetadataKey(key: string): boolean {
  return key === '__proto__' || key === 'constructor' || key === 'prototype';
}

export function isReservedWorkspaceMetadataKey(key: string): boolean {
  return (
    key === WORKSPACE_CONTENT_SHA256_METADATA_KEY ||
    key === WORKSPACE_CONTENT_MTIME_MS_METADATA_KEY ||
    key === WORKSPACE_CONTENT_SIZE_BYTES_METADATA_KEY
  );
}

// 【補足】システムが採用する内容指紋キー（ワークスペース 3 種 + 公開 SHA-256）かどうか。
export function isAdoptableContentFingerprintKey(key: string): boolean {
  return (
    isReservedWorkspaceMetadataKey(key) ||
    key === PUBLISHED_CONTENT_SHA256_METADATA_KEY
  );
}

// 【補足】C0 制御文字、DEL、ゼロ幅文字、行/段落区切り（U+2028/2029）、双方向テキスト制御、BOM を検出する。
function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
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

// 【補足】表示時に HTML/スクリプトとして解釈され得る文字列か（XSS 対策の簡易フィルタ）。
// タグ開始 `<x`、HTML エンティティ、`javascript:`、HTML/JS/SVG の data URL、`onclick=` 等のイベント属性。
function hasUnsafeDisplayPayload(value: string): boolean {
  return (
    /<\s*\/?[a-z!]|&(?:#[0-9]+|#x[0-9a-f]+|[a-z][a-z0-9]+);|javascript\s*:|data\s*:\s*(?:text\/(?:html|javascript)|application\/javascript|image\/svg\+xml)/i.test(
      value,
    ) || /(?:^|[\s"'`<])on[a-z][a-z0-9-]*\s*=/i.test(value)
  );
}

// 【補足】メタデータの JSON バイト数を数える。'persisted'（既定）ではシステムが付与する
// 内容指紋エントリを除いて数え、ユーザー由来のメタデータだけが予算を消費するようにする。
// 'user' は全エントリを数える。packages/acp-bridge/src/sessionArtifacts.ts からも利用される。
export function metadataBudgetBytes(
  metadata: Record<string, string | number | boolean | null>,
  budget: 'user' | 'persisted' = 'persisted',
): number {
  if (budget === 'user') {
    return Buffer.byteLength(JSON.stringify(metadata), 'utf8');
  }
  const userMetadata = Object.fromEntries(
    Object.entries(metadata).filter(
      ([key, value]) => !isContentFingerprintMetadataEntry(key, value),
    ),
  );
  return Buffer.byteLength(JSON.stringify(userMetadata), 'utf8');
}

// 【補足】ワークスペース指紋キーで、かつ値の形式が正しい（SHA-256 は 64 桁 16 進、mtime は有限数、
// サイズは非負整数）エントリかどうか。
export function isWorkspaceContentMetadataEntry(
  key: string,
  value: string | number | boolean | null,
): boolean {
  if (key === WORKSPACE_CONTENT_SHA256_METADATA_KEY) {
    return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
  }
  if (key === WORKSPACE_CONTENT_MTIME_MS_METADATA_KEY) {
    return typeof value === 'number' && Number.isFinite(value);
  }
  if (key === WORKSPACE_CONTENT_SIZE_BYTES_METADATA_KEY) {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0;
  }
  return false;
}

export function isContentFingerprintMetadataEntry(
  key: string,
  value: string | number | boolean | null,
): boolean {
  if (isWorkspaceContentMetadataEntry(key, value)) {
    return true;
  }
  return (
    key === PUBLISHED_CONTENT_SHA256_METADATA_KEY &&
    typeof value === 'string' &&
    /^[0-9a-f]{64}$/.test(value)
  );
}

// 【補足】以下は汎用の小さな検証ヘルパー群。
// - normalizeLiteral: 値が許可リストに含まれればその値（型 T）を返す。`<T extends string>` は
//   文字列の部分型に制約したジェネリクス（Java の `<T extends ...>` と同様）。
// - getString: 指定キーの値が上限文字数以下の文字列なら返す。
// - getStringArray: 文字列配列を取り出し、上限長を超える要素を除き、末尾から maxItems 件だけ残す。
// - getNonNegativeInteger: 非負の安全な整数なら返す。
function normalizeLiteral<T extends string>(
  value: unknown,
  allowed: readonly T[],
): T | undefined {
  return typeof value === 'string' && allowed.includes(value as T)
    ? (value as T)
    : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getString(
  record: Record<string, unknown>,
  key: string,
  maxLength = MAX_PERSISTED_FIELD_CHARS,
): string | undefined {
  const value = record[key];
  if (typeof value !== 'string' || value.length > maxLength) {
    return undefined;
  }
  return value;
}

function getStringArray(
  record: Record<string, unknown>,
  key: string,
  maxItems = MAX_PERSISTED_IDS,
  maxLength = MAX_PERSISTED_ID_CHARS,
): string[] | undefined {
  const value = record[key];
  if (!Array.isArray(value)) return undefined;
  const items = value
    .filter(
      (item): item is string =>
        typeof item === 'string' && item.length <= maxLength,
    )
    .slice(-maxItems);
  return items.length > 0 ? items : undefined;
}

function getNonNegativeInteger(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = record[key];
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}
