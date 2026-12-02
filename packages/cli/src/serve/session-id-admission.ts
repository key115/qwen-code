/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: クライアントが「セッション ID を指定して」セッションを作成・復元する
// ときの受け入れ判定（admission）。同じ ID のセッションが
// - 既にどこかのブリッジ（ワークスペースランタイム）で動いている（live）
// - 作成・復元の途中である（pending）
// - ディスク上に履歴として永続化されている（persisted）
// 場合に衝突として拒否し、ID の二重利用を防ぐ。予約（reservation）は処理完了・失敗時に release() で解放する。
// 呼び出し元: server.ts で createRequestedSessionIdAdmission() により 1 つ生成され
// （routes/session.ts も deps で渡されなければ自前で生成する）、
// routes/session.ts、acp-http/dispatch.ts、server/session-restore.ts、
// conversations/standalone-session-service.ts が reserveCreate()/reserveRestore() を呼ぶ。

import {
  SessionIdCaseConflictError,
  SessionService,
} from '@qwen-code/qwen-code-core';
import { access } from 'node:fs/promises';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
} from './acp-session-bridge.js';
import { normalizeSessionIdForLookup } from '../config/session-id.js';
import type { SessionArchiveCoordinator } from './server/session-archive.js';

// 【補足】予約の対象。どのブリッジ（＝どのワークスペースランタイム）で作成/復元しようとしているか。
export interface RequestedSessionIdTarget {
  readonly bridge: AcpSessionBridge;
  readonly workspaceCwd: string;
  readonly workspaceId?: string;
}

// 【補足】永続化済みセッションを探す場所（ワークスペースと runtimeBaseDir の組）。
export interface RequestedSessionIdPersistenceTarget {
  readonly workspaceCwd: string;
  readonly runtimeBaseDir: string;
}

// 【補足】予約ハンドル。release() は何度呼んでも安全（2 回目以降は何もしない）。
export interface RequestedSessionIdReservation {
  release(): void;
}

// 【補足】エラーコード。文字列リテラルのユニオン型で、Java の enum に近い使い方をする。
// - session_id_conflict: 同じ ID が既に存在するか作成中。
// - session_workspace_conflict: 別のワークスペースランタイムで動作中・復元中。
// - session_id_admission_unavailable: 状態確認自体に失敗（再試行可能）。
export type RequestedSessionIdAdmissionErrorCode =
  | 'session_id_conflict'
  | 'session_workspace_conflict'
  | 'session_id_admission_unavailable';

// 【補足】コンストラクタ引数に `readonly` を付けると、その引数が同名の公開フィールドになる
// （TypeScript の「パラメータプロパティ」。Java のフィールド宣言＋代入を省略した形）。
// details は HTTP エラー応答に含める付加情報（衝突の種類、相手のワークスペースなど）。
export class RequestedSessionIdAdmissionError extends Error {
  override readonly name = 'RequestedSessionIdAdmissionError';

  constructor(
    readonly code: RequestedSessionIdAdmissionErrorCode,
    readonly sessionId: string,
    message: string,
    readonly details: {
      conflict?: 'live' | 'pending' | 'persisted';
      workspaceCwd?: string;
      workspaceId?: string;
      liveWorkspaceCwd?: string;
      liveWorkspaceId?: string;
      retryable?: boolean;
    } = {},
  ) {
    super(message);
  }
}

// 【補足】進行中の予約の状態。作成（create）は 1 件のみ、復元（restore）は同じブリッジからの
// 同時復元を参照カウント（count）で束ねる。
interface PendingCreate {
  readonly kind: 'create';
  readonly target: RequestedSessionIdTarget;
}

interface PendingRestore {
  readonly kind: 'restore';
  readonly target: RequestedSessionIdTarget;
  count: number;
}

type PendingAdmission = PendingCreate | PendingRestore;

// 【補足】指定 ID のセッションがディスクに存在するかを調べる。
// 1. 大文字小文字を無視して通常のセッション履歴を探す。候補が衝突（大文字小文字違いが複数）していても
//    「存在する」とみなす。
// 2. worktree セッション用のパスを active（現役）/archived（アーカイブ済み）の両方で access() し、
//    あれば存在。ENOENT（ファイル無し）以外のエラーは握りつぶさず投げる。
// `['active', 'archived'] as const` は配列要素を文字列リテラル型として固定する書き方。
// 呼び出し元: 本ファイルの reserveCreate()、server.ts。
export async function requestedSessionIdPersistenceExists(
  sessionService: SessionService,
  sessionId: string,
): Promise<boolean> {
  try {
    if (
      (await sessionService.findSessionIdIgnoringCase(sessionId)) !== undefined
    ) {
      return true;
    }
  } catch (error) {
    if (error instanceof SessionIdCaseConflictError) return true;
    throw error;
  }

  for (const state of ['active', 'archived'] as const) {
    try {
      await access(
        sessionService.getWorktreeSessionPathForArchiveState(sessionId, state),
      );
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return false;
}

export interface RequestedSessionIdAdmissionOptions {
  readonly archiveCoordinator: SessionArchiveCoordinator;
  readonly getBridges: () => readonly AcpSessionBridge[];
  readonly getPersistenceTargets: () => readonly RequestedSessionIdPersistenceTarget[];
  /**
   * Resolves the registered workspace id for a live bridge, so conflict
   * responses can name the foreign owner. Absent for bridges whose runtime
   * is no longer registered (a replaced generation still draining).
   *
   * 日本語
   * 稼働中のブリッジに対応する登録済みワークスペース ID を解決する。これにより衝突応答で
   * 他の所有者を名指しできる。ランタイムがもう登録されていないブリッジ（置き換えられ、
   * まだ排出（drain）中の旧世代）では未定義になる。
   */
  readonly getBridgeWorkspaceId?: (
    bridge: AcpSessionBridge,
  ) => string | undefined;
}

// 【補足】reserveCreate は永続化確認のためディスク I/O を伴うので非同期（Promise を返す）。
// reserveRestore はメモリ上の状態だけを見るので同期。
export interface RequestedSessionIdAdmission {
  reserveCreate(
    sessionId: string,
    target: RequestedSessionIdTarget,
  ): Promise<RequestedSessionIdReservation>;
  reserveRestore(
    sessionId: string,
    target: RequestedSessionIdTarget,
  ): RequestedSessionIdReservation;
}

export function createRequestedSessionIdAdmission({
  archiveCoordinator,
  getBridges,
  getPersistenceTargets,
  getBridgeWorkspaceId,
}: RequestedSessionIdAdmissionOptions): RequestedSessionIdAdmission {
  // 【補足】正規化済みセッション ID → 進行中の予約。このクロージャ内だけで共有される状態。
  // Node.js はシングルスレッドなので、await を挟まない区間ではロック無しで安全に読み書きできる。
  const pending = new Map<string, PendingAdmission>();

  // 【補足】すべてのブリッジに問い合わせ、その ID を現在動かしているもの（live 所有者）を集める。
  // ブリッジ一覧の取得や問い合わせ自体が失敗した場合は、判定不能として再試行可能エラーにする
  // （「無い」と誤判定して二重作成しないための fail-closed）。
  const liveOwners = (
    sessionId: string,
  ): Array<{
    bridge: AcpSessionBridge;
    workspaceCwd: string;
    workspaceId?: string;
  }> => {
    const owners: Array<{
      bridge: AcpSessionBridge;
      workspaceCwd: string;
      workspaceId?: string;
    }> = [];
    let bridges: readonly AcpSessionBridge[];
    try {
      bridges = getBridges();
    } catch {
      throw new RequestedSessionIdAdmissionError(
        'session_id_admission_unavailable',
        sessionId,
        `Unable to enumerate live bridges for session "${sessionId}".`,
        { retryable: true },
      );
    }
    for (const bridge of new Set(bridges)) {
      try {
        const summary = bridge.getSessionSummary(sessionId);
        owners.push({
          bridge,
          workspaceCwd: summary.workspaceCwd,
          workspaceId: getBridgeWorkspaceId?.(bridge),
        });
      } catch (error) {
        if (error instanceof SessionNotFoundError) continue;
        throw new RequestedSessionIdAdmissionError(
          'session_id_admission_unavailable',
          sessionId,
          `Unable to verify whether session "${sessionId}" is already live.`,
          { retryable: true },
        );
      }
    }
    return owners;
  };

  // 【補足】衝突エラー（同一 ID）と、ワークスペース衝突エラー（別ランタイムで使用中）を作るヘルパー。
  const conflict = (
    sessionId: string,
    conflictKind: 'live' | 'pending' | 'persisted',
    workspaceCwd?: string,
  ) =>
    new RequestedSessionIdAdmissionError(
      'session_id_conflict',
      sessionId,
      `Session "${sessionId}" already exists or is being created.`,
      {
        conflict: conflictKind,
        ...(workspaceCwd ? { liveWorkspaceCwd: workspaceCwd } : {}),
      },
    );

  const workspaceConflict = (
    sessionId: string,
    target: RequestedSessionIdTarget,
    conflictKind: 'live' | 'pending',
    liveWorkspaceCwd?: string,
    liveWorkspaceId?: string,
  ) =>
    new RequestedSessionIdAdmissionError(
      'session_workspace_conflict',
      sessionId,
      `Session "${sessionId}" is already live or restoring in another workspace runtime.`,
      {
        conflict: conflictKind,
        workspaceCwd: target.workspaceCwd,
        ...(target.workspaceId ? { workspaceId: target.workspaceId } : {}),
        ...(liveWorkspaceCwd ? { liveWorkspaceCwd } : {}),
        ...(liveWorkspaceId ? { liveWorkspaceId } : {}),
      },
    );

  // 【補足】予約ハンドルを作る。release() は:
  // - 二重解放を無視する（released フラグ）。
  // - pending の中身が別の予約に置き換わっていたら何もしない（他人の予約を消さない）。
  // - restore で参照カウントが 2 以上なら減らすだけ、最後の 1 つなら pending から削除する。
  const createReservation = (
    sessionId: string,
    state: PendingAdmission,
  ): RequestedSessionIdReservation => {
    let released = false;
    return {
      release() {
        if (released) return;
        released = true;
        if (pending.get(sessionId) !== state) return;
        if (state.kind === 'restore' && state.count > 1) {
          state.count--;
          return;
        }
        pending.delete(sessionId);
      },
    };
  };

  return {
    // 【補足】新規作成の予約。手順:
    // 1. ID を正規化し、live・pending の衝突をメモリ上で確認する（同期）。
    // 2. 先に pending に登録してから await に入る（同時リクエストが同じ ID を通さないように）。
    // 3. アーカイブ処理と競合しないよう共有ロック（runSharedMany）の中で、重複を除いた全永続化先を
    //    並列に調べる（Promise.all）。重複除去のキーは `runtimeBaseDir\0workspaceCwd`。
    // 4. 見つかれば persisted 衝突。いずれのエラーでも予約を解放してから再送出する。
    async reserveCreate(rawSessionId, target) {
      const sessionId = normalizeSessionIdForLookup(rawSessionId);
      const live = liveOwners(sessionId)[0];
      if (live) throw conflict(sessionId, 'live', live.workspaceCwd);
      if (pending.has(sessionId)) throw conflict(sessionId, 'pending');

      const state: PendingCreate = { kind: 'create', target };
      pending.set(sessionId, state);
      const reservation = createReservation(sessionId, state);
      try {
        let persisted: RequestedSessionIdPersistenceTarget | undefined;
        try {
          persisted = await archiveCoordinator.runSharedMany(
            [sessionId],
            async () => {
              const targets = [
                ...new Map(
                  getPersistenceTargets().map((entry) => [
                    `${entry.runtimeBaseDir}\0${entry.workspaceCwd}`,
                    entry,
                  ]),
                ).values(),
              ];
              const results = await Promise.all(
                targets.map(async (entry) => {
                  const sessionService = new SessionService(
                    entry.workspaceCwd,
                    { runtimeBaseDir: entry.runtimeBaseDir },
                  );
                  return {
                    entry,
                    exists: await requestedSessionIdPersistenceExists(
                      sessionService,
                      sessionId,
                    ),
                  };
                }),
              );
              return results.find((result) => result.exists)?.entry;
            },
          );
        } catch {
          throw new RequestedSessionIdAdmissionError(
            'session_id_admission_unavailable',
            sessionId,
            `Unable to verify persisted state for session "${sessionId}".`,
            { retryable: true },
          );
        }
        if (persisted) {
          throw conflict(sessionId, 'persisted', persisted.workspaceCwd);
        }
        return reservation;
      } catch (error) {
        reservation.release();
        throw error;
      }
    },

    // 【補足】復元の予約。他のブリッジで動作中なら workspace 衝突、作成中なら通常の衝突。
    // 同じブリッジからの復元が既に進行中なら参照カウントを増やして相乗りさせる
    // （複数クライアントが同時に同じセッションを開くケース）。
    reserveRestore(rawSessionId, target) {
      const sessionId = normalizeSessionIdForLookup(rawSessionId);
      const foreignLive = liveOwners(sessionId).find(
        (owner) => owner.bridge !== target.bridge,
      );
      if (foreignLive) {
        throw workspaceConflict(
          sessionId,
          target,
          'live',
          foreignLive.workspaceCwd,
          foreignLive.workspaceId,
        );
      }

      const existing = pending.get(sessionId);
      if (existing?.kind === 'create') {
        throw conflict(sessionId, 'pending');
      }
      if (existing?.kind === 'restore') {
        if (existing.target.bridge !== target.bridge) {
          throw workspaceConflict(
            sessionId,
            target,
            'pending',
            existing.target.workspaceCwd,
            existing.target.workspaceId,
          );
        }
        existing.count++;
        return createReservation(sessionId, existing);
      }

      const state: PendingRestore = { kind: 'restore', target, count: 1 };
      pending.set(sessionId, state);
      return createReservation(sessionId, state);
    },
  };
}
