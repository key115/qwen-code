/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: セッションの「成果物ライブラリ（artifact library）」を
// ワークスペース単位で読み出し・削除するためのデーモン側ヘルパー。
// - 成果物（artifact）とは、セッション中にエージェントが作成・登録したファイル等の記録で、
//   acp-bridge の SessionArtifactStore が管理する。
// - セッションが「稼働中（live）」なら ACP ブリッジ（runtime.bridge）経由で操作し、
//   稼働していない（cold）ならディスク上の会話記録（JSONL）を書き込みリース（lease）で排他したうえで直接書き換える。
// - 主な呼び出し元: packages/cli/src/serve/routes/session.ts（成果物の一覧・削除ルート）と
//   packages/cli/src/serve/server/workspace-artifact-cache.ts（読み出し結果のキャッシュ）。
// - artifactLibraryMemberError() は各種ドメイン例外を HTTP ステータス/エラーコードへ変換する共通関数。
import {
  SessionArtifactStore,
  type SessionArtifactMutationResult,
  type SessionArtifactsEnvelope,
} from '@qwen-code/acp-bridge/sessionArtifacts';
import {
  SessionNotFoundError,
  SessionConflictError,
  SessionArchivingError,
} from '../acp-session-bridge.js';
import {
  SessionArtifactLibraryError,
  SessionStorageEntryError,
  type SessionListItem,
} from '@qwen-code/qwen-code-core/services/sessionService.js';
import { SessionWriterError } from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import {
  SessionTranscriptTooLargeError,
  type SessionTranscriptLimitDimension,
} from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import { tryReadRuntimeWorktreeRoot } from './worktree-root.js';

// 【補足】ライブラリ表示用のセッション属性（表示名・作成日時・アクティブ/アーカイブ状態・起動元種別など）。
export interface ArtifactLibrarySessionMetadata {
  displayName?: string;
  createdAt: string;
  archiveState: 'active' | 'archived';
  sourceType: string;
  sourceId?: string;
}

// 【補足】acp-bridge の成果物一覧レスポンス（SessionArtifactsEnvelope）に、セッションのメタデータを足した型。
// `extends` によるインターフェースの継承は Java と同様の考え方。
export interface WorkspaceSessionArtifactsEnvelope
  extends SessionArtifactsEnvelope {
  session: ArtifactLibrarySessionMetadata;
}

// 【補足】リクエスト自体が不正なとき（ID 不足など）にルート側で投げる例外。HTTP ステータスとエラーコードを保持する。
// コンストラクタ引数に `readonly` を付けると、同名のプロパティ宣言と代入が自動で行われる（パラメータプロパティ）。
export class ArtifactLibraryRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

// 【補足】一括操作で、個々のセッション/成果物ごとに返すエラー情報の形。
// 会話記録のサイズ超過（413）のときだけ snapshotSize / maxBytes などの詳細項目が付く。
export interface ArtifactLibraryMemberError {
  status: number;
  code: string;
  message: string;
  snapshotSize?: number;
  maxBytes?: number;
  dimension?: SessionTranscriptLimitDimension;
  measuredBytes?: number;
  retryable?: boolean;
}

// 【補足】任意の例外を ArtifactLibraryMemberError（HTTP ステータス + コード + メッセージ）に変換する。
// `instanceof` で例外クラスを順に判定し、対応表は次のとおり:
// - ArtifactLibraryRequestError → 例外が持つ status/code をそのまま使う
// - SessionNotFoundError → 404
// - SessionStorageEntryError → 別プロジェクト（foreign_project）のファイルなら存在を隠すため 404、
//   それ以外（ファイル状態の不整合）は 409
// - SessionArtifactLibraryError / SessionConflictError / SessionArchivingError → 409（競合）
// - SessionWriterError（書き込みリース取得失敗など）→ 例外が持つ httpStatus
// - SessionTranscriptTooLargeError → 413（大きすぎる）。詳細値は存在するものだけを条件付きスプレッドで足す
// - それ以外 → 500。内部メッセージを漏らさないよう固定文言にしている
// 【補足】呼び出し元は packages/cli/src/serve/routes/session.ts の一括取得・一括削除処理。
export function artifactLibraryMemberError(
  error: unknown,
): ArtifactLibraryMemberError {
  if (error instanceof ArtifactLibraryRequestError)
    return { status: error.status, code: error.code, message: error.message };
  if (error instanceof SessionNotFoundError)
    return { status: 404, code: error.code, message: error.message };
  if (error instanceof SessionStorageEntryError)
    return error.reason === 'foreign_project'
      ? {
          status: 404,
          code: 'session_not_found',
          message: 'Session not found.',
        }
      : {
          status: 409,
          code: 'session_storage_conflict',
          message: error.message,
        };
  if (error instanceof SessionArtifactLibraryError)
    return { status: 409, code: error.code, message: error.message };
  if (error instanceof SessionWriterError)
    return {
      status: error.httpStatus,
      code: error.errorKind,
      message: error.message,
    };
  if (error instanceof SessionConflictError)
    return { status: 409, code: 'session_conflict', message: error.message };
  if (error instanceof SessionArchivingError)
    return { status: 409, code: 'session_archiving', message: error.message };
  if (error instanceof SessionTranscriptTooLargeError)
    return {
      status: 413,
      code: 'transcript_too_large',
      message: error.message,
      snapshotSize: error.snapshotSize,
      maxBytes: error.maxBytes,
      ...(error.dimension !== 'snapshot' ? { dimension: error.dimension } : {}),
      ...(error.measuredBytes !== undefined
        ? { measuredBytes: error.measuredBytes }
        : {}),
      ...(error.retryable !== undefined ? { retryable: error.retryable } : {}),
    };
  return {
    status: 500,
    code: 'artifact_library_failed',
    message: 'Could not access session artifacts.',
  };
}

// 【補足】一括削除の結果 1 件分。`{ artifactId } & (A | B)` は交差型（&）とユニオン型（|）の組み合わせで、
// 「artifactId を必ず持ち、さらに成功結果（A）かエラー結果（B）のどちらか」という意味になる。
export type ArtifactLibraryRemovalResult = { artifactId: string } & (
  | SessionArtifactMutationResult
  | { sessionId: string; error: ArtifactLibraryMemberError }
);

// 【補足】1 つのセッションから複数の成果物をまとめて削除する。
// 引数 assertCanMutate は、呼び出し元（routes/session.ts）がランタイムの停止・入れ替え等で
// 変更不可になっていないかを確認するコールバック。不可なら例外を投げて処理を中断する。
// 処理の流れ:
// 1. セッションが稼働中なら、ブリッジに 1 件ずつ削除を依頼する。個々の失敗は結果配列にエラーとして積み、
//    他の成果物の処理は続ける（部分成功を許す）。
// 2. 稼働中でなければ、ディスク上の会話記録の所在（active / archived / conflict）を調べる。
// 3. active なら書き込みリース、archived ならメンテナンス用リースを取得して他プロセスとの同時書き込みを防ぐ。
// 4. 会話記録から成果物を削除し、削除できた ID だけに 'removed' の変更を記録した結果を返す。
// 5. finally で必ずリースを解放する（Java の try-finally と同じ）。
export async function removeWorkspaceLibraryArtifacts(
  runtime: WorkspaceRuntime,
  sessionId: string,
  artifactIds: string[],
  assertCanMutate: () => void,
): Promise<ArtifactLibraryRemovalResult[]> {
  assertCanMutate();
  if (isLive(runtime, sessionId)) {
    const results: ArtifactLibraryRemovalResult[] = [];
    // 【補足】ループの各回で再確認するのは、await の間にランタイムが閉じられる可能性があるため【推測】。
    for (const artifactId of artifactIds) {
      assertCanMutate();
      try {
        results.push({
          ...(await runtime.bridge.removeSessionArtifactForWorkspaceOwner(
            sessionId,
            artifactId,
          )),
          artifactId,
        });
      } catch (error) {
        results.push({
          sessionId,
          artifactId,
          error: artifactLibraryMemberError(error),
        });
      }
    }
    return results;
  }
  // 【補足】ここからは稼働していない（cold）セッションの経路。
  const service = createWorkspaceRuntimeSessionService(runtime);
  const location = await service.getMaintainableSessionLocation(sessionId);
  if (!location) throw new SessionNotFoundError(sessionId);
  if (location === 'conflict') throw new SessionConflictError(sessionId);
  // 【補足】`as const` を付けて 'daemon' / 'never' をリテラル型として渡す（string に広がるのを防ぐ）。
  // processKind: リースを持つプロセスの種別。reclaimPolicy: 'never' は、死んだプロセスが残した古いロックを
  // 勝手に回収しないという意味（安全側の設定）。
  const options = {
    processKind: 'daemon' as const,
    reclaimPolicy: 'never' as const,
  };
  // 【補足】takeoverPolicy: 'certified' は、正しく封印（sealed）された既存ロックだけを証明照合のうえ引き継ぐ指定
  // （packages/core/src/services/session-writer-lease.ts 参照）。
  // アーカイブ済みセッションには通常の書き込みリースではなく `.maintenance` 用の別リースを使う。
  const lease =
    location === 'active'
      ? await service.acquireSessionWriterLease(sessionId, {
          ...options,
          takeoverPolicy: 'certified',
        })
      : await service.acquireSessionMaintenanceLease(sessionId, options);
  try {
    const removed = await service.removeSessionArtifactsForLibrary(
      sessionId,
      artifactIds,
      {
        // 【補足】assertStorageUnchanged: 書き込み直前に、リースを保持し続けていて会話記録ファイルが
        // 外部から変更されていないことを確認するコールバック。
        assertStorageUnchanged: () => lease.assertOwnedAndUnchanged(),
        assertCanMutate,
      },
    );
    // 【補足】undefined はセッションファイル自体が見つからなかったことを表す。
    if (removed === undefined) throw new SessionNotFoundError(sessionId);
    return artifactIds.map((artifactId) => ({
      v: 1,
      sessionId,
      artifactId,
      changes: removed.includes(artifactId)
        ? [{ action: 'removed', artifactId, reason: 'explicit' }]
        : [],
    }));
  } finally {
    await lease.release();
  }
}

// 【補足】ブリッジにセッション概要を問い合わせて、現在メモリ上で稼働中かを判定する。
// 稼働していなければ SessionNotFoundError が投げられるので false を返し、それ以外の例外は呼び出し元へ伝播させる。
function isLive(runtime: WorkspaceRuntime, sessionId: string) {
  try {
    runtime.bridge.getSessionSummary(sessionId);
    return true;
  } catch (error) {
    if (error instanceof SessionNotFoundError) return false;
    throw error;
  }
}

// 【補足】稼働していないセッションの成果物ライブラリをディスクから読み出す。
// workspace-artifact-cache.ts の cold エントリ読み込みから呼ばれる。
// 1. 会話記録の所在を確認（無ければ 404、active/archived 両方にあれば conflict）。
// 2. 成果物スナップショットとセッション一覧用メタデータを読む。
// 3. SessionArtifactStore で永続化済みライブラリを組み立て、セッション属性を付けて返す。
//    表示名はユーザーが付けたタイトル（customTitle）を優先し、無ければ最初のプロンプトを使う。
export async function readPersistedWorkspaceArtifactLibrary(
  runtime: WorkspaceRuntime,
  sessionId: string,
): Promise<WorkspaceSessionArtifactsEnvelope> {
  const service = createWorkspaceRuntimeSessionService(runtime);
  const location = await service.getMaintainableSessionLocation(sessionId);
  if (!location) throw new SessionNotFoundError(sessionId);
  if (location === 'conflict') throw new SessionConflictError(sessionId);
  const snapshot = await service.readSessionArtifactSnapshot(sessionId);
  if (!snapshot) throw new SessionNotFoundError(sessionId);
  const metadata = await service.getSessionListItem(sessionId, location);
  if (!metadata) throw new SessionNotFoundError(sessionId);
  const envelope = await new SessionArtifactStore({
    sessionId,
    workspaceCwd: runtime.workspaceCwd,
    runtimeBaseDir: runtime.sessionRuntimeBaseDir,
    // 【補足】worktreeRoot は関数として渡し、必要になった時点で遅延評価させている。
    // `?.` はオプショナルチェーン（左辺が null/undefined なら undefined を返す）。
    worktreeRoot: () => tryReadRuntimeWorktreeRoot(runtime)?.normalized,
  }).readPersistedLibrary(snapshot);
  const displayName = metadata.customTitle || metadata.prompt;
  return {
    ...envelope,
    session: {
      ...(displayName ? { displayName } : {}),
      createdAt: metadata.startTime,
      archiveState: location,
      sourceType: metadata.sourceType ?? 'default',
      ...(metadata.sourceId !== undefined
        ? { sourceId: metadata.sourceId }
        : {}),
    },
  };
}

// 【補足】セッション一覧用のメタデータだけを読む（稼働中セッションの成果物キャッシュから使われる）。
// 見つからなければ例外ではなく undefined を返す点が readPersistedWorkspaceArtifactLibrary() と異なる。
export async function readPersistedWorkspaceSessionMetadata(
  runtime: WorkspaceRuntime,
  sessionId: string,
): Promise<SessionListItem | undefined> {
  const service = createWorkspaceRuntimeSessionService(runtime);
  const location = await service.getMaintainableSessionLocation(sessionId);
  if (location === 'conflict') throw new SessionConflictError(sessionId);
  return location ? service.getSessionListItem(sessionId, location) : undefined;
}

// 【補足】成果物を 1 件だけ削除する版。流れは removeWorkspaceLibraryArtifacts() と同じだが、
// エラーは結果に積まずにそのまま例外として投げる（呼び出し元の routes/session.ts でまとめて HTTP エラーに変換）。
// 【補足】削除対象が既に無かった場合は例外ではなく changes が空の結果を返す。
export async function removeWorkspaceLibraryArtifact(
  runtime: WorkspaceRuntime,
  sessionId: string,
  artifactId: string,
  assertCanMutate: () => void,
): Promise<SessionArtifactMutationResult> {
  assertCanMutate();
  if (isLive(runtime, sessionId)) {
    return runtime.bridge.removeSessionArtifactForWorkspaceOwner(
      sessionId,
      artifactId,
    );
  }
  const service = createWorkspaceRuntimeSessionService(runtime);
  const location = await service.getMaintainableSessionLocation(sessionId);
  if (!location) throw new SessionNotFoundError(sessionId);
  if (location === 'conflict') throw new SessionConflictError(sessionId);
  const options = {
    processKind: 'daemon' as const,
    reclaimPolicy: 'never' as const,
  };
  const lease =
    location === 'active'
      ? await service.acquireSessionWriterLease(sessionId, {
          ...options,
          takeoverPolicy: 'certified',
        })
      : await service.acquireSessionMaintenanceLease(sessionId, options);
  try {
    const removed = await service.removeSessionArtifactForLibrary(
      sessionId,
      artifactId,
      {
        assertStorageUnchanged: () => lease.assertOwnedAndUnchanged(),
        assertCanMutate,
      },
    );
    if (removed === undefined) throw new SessionNotFoundError(sessionId);
    return {
      v: 1,
      sessionId,
      changes: removed
        ? [{ action: 'removed', artifactId, reason: 'explicit' }]
        : [],
    };
  } finally {
    await lease.release();
  }
}
