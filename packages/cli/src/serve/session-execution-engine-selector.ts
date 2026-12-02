/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「ペア（paired）Bridge」で、各セッションを Legacy 実行エンジン
// （従来の `qwen --acp` 子プロセス）と Managed 実行エンジンのどちらで動かすかを決める選択器を作る。
// - 新規作成（spawn）: Managed が存在し、用途が対象内で、互換性チェックが通れば Managed。
//   それ以外は Legacy に落とす（新規なので安全に Legacy を選べる）。
// - 読み込み/再開（load/resume）: 永続化されたトランスクリプト（会話履歴ファイル）に記録された
//   所有エンジンに従う。判定できない・Managed が動かせない場合は Legacy に落とさずエラーにする
//   （別エンジンで履歴を開くと整合性が壊れるため、fail-closed）。
// 呼び出し元: server.ts（createServeApp）と run-qwen-serve.ts（ワークスペースランタイム生成時、
// runtime.createPairedExecutionEngines 経由）。生成物は BridgeOptions.executionEngines に渡され、
// packages/acp-bridge がセッション生成・復元時に select() を呼ぶ。

import type {
  BridgeExecutionEngine,
  BridgeExecutionSelection,
  BridgeOptions,
} from '@qwen-code/acp-bridge/bridgeOptions';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import type { ChannelFactory } from '@qwen-code/acp-bridge/channel';
import { SessionExecutionEngineError } from '@qwen-code/qwen-code-core/services/session-execution-engine.js';
import { readSessionTranscriptSnapshot } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import {
  SessionIdCaseConflictError,
  SessionService,
} from '@qwen-code/qwen-code-core/services/sessionService.js';

// 【補足】Managed エンジンの互換性判定結果。判別可能ユニオン（discriminated union）で、
// status が 'compatible' なら追加情報なし、'deferred'（今は対象外）/'unknown'（判定不能）なら
// 理由文字列 reason を持つ。Java なら sealed interface と record の組み合わせに相当する。
export type ManagedExecutionEngineCompatibility =
  | { readonly status: 'compatible' }
  | { readonly status: 'deferred' | 'unknown'; readonly reason: string };

/** A Managed engine a paired host may select, with its compatibility rule. （ペアのホストが選択しうる Managed エンジンと、その互換性ルール。） */
// 【補足】factory はチャネル（子プロセス等との通信路）を作る関数。evaluate は同期値でも
// Promise でも返せる（`T | Promise<T>`）ので、呼び出し側は常に await して扱う。
export interface ManagedExecutionEngine {
  readonly factory: ChannelFactory;
  evaluate(
    selection: BridgeExecutionSelection,
  ):
    | ManagedExecutionEngineCompatibility
    | Promise<ManagedExecutionEngineCompatibility>;
}

// 【補足】選択器の設定。runtimeBaseDir はセッション履歴ファイルの保存基点（SessionService に渡す）。
export interface SessionExecutionEngineSelectorOptions {
  readonly runtimeBaseDir: string;
  /** Optional lazy resolver for the workspace's `worktree.root` setting (or fail-closed sentinel). （ワークスペースの `worktree.root` 設定を遅延解決する任意の関数（または fail-closed 用の番兵値）。） */
  readonly getWorktreeRoot?: () =>
    | string
    | undefined
    | Promise<string | undefined>;
  /** Absent while no Managed engine exists for ordinary hosts. （通常のホストに Managed エンジンが存在しない間は未指定。） */
  readonly managed?: ManagedExecutionEngine;
}

/**
 * Selection for a paired Bridge. A new session runs on Managed only when its
 * purpose is eligible and the engine proves it compatible. A cold load or
 * resume runs on the owner proven by the whole persisted transcript;
 * unreadable, conflicting or empty history, and a Managed owner that cannot
 * run here, are rejected instead of falling back to Legacy.
 *
 * 日本語
 * ペア Bridge 用の選択処理。新規セッションが Managed で動くのは、その用途が対象であり、かつ
 * エンジンが互換性を証明した場合だけ。コールドロード（cold load）や再開（resume）は、永続化された
 * トランスクリプト全体から証明された所有エンジン上で動く。読めない・矛盾する・空の履歴や、
 * ここでは動かせない Managed 所有のセッションは、Legacy にフォールバックせず拒否する。
 *
 * 【補足】処理の流れ（load/resume の場合）:
 * 1. worktree ルートを解決し、SessionService を作る。
 * 2. 大文字小文字を無視して永続化済みのセッション ID を探す（resolvePersistedSessionId）。
 * 3. トランスクリプトのスナップショットを読み、executionEngine（所有エンジン）を得る。
 *    見つからなければ SessionNotFoundError。
 * 4. 所有が検証済み（verified）でなければ SessionExecutionEngineError。
 * 5. legacy 所有なら 'legacy'。managed 所有なら互換性チェックを通れば 'managed'、通らなければエラー。
 */
export function createSessionExecutionEngineSelector(
  options: SessionExecutionEngineSelectorOptions,
): (selection: BridgeExecutionSelection) => Promise<BridgeExecutionEngine> {
  return async (selection) => {
    const { managed } = options;
    if (selection.operation === 'spawn') {
      if (!managed || isDeferredCreation(selection)) return 'legacy';
      const compatibility = await checkCompatibility(managed, selection);
      return compatibility.status === 'compatible' ? 'managed' : 'legacy';
    }
    const { sessionId, workspaceCwd } = selection.request;
    const worktreeRoot = await options.getWorktreeRoot?.();
    const service = new SessionService(workspaceCwd, {
      runtimeBaseDir: options.runtimeBaseDir,
      ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
    });
    const persistedSessionId = await resolvePersistedSessionId(
      service,
      sessionId,
    );
    const snapshot =
      persistedSessionId === undefined
        ? undefined
        : await readSessionTranscriptSnapshot(
            service.getSessionTranscriptPath(persistedSessionId),
            persistedSessionId,
            false,
          );
    if (!snapshot) throw new SessionNotFoundError(sessionId);
    const owner = snapshot.executionEngine;
    if (owner.status !== 'verified') {
      throw new SessionExecutionEngineError(sessionId, owner.reason);
    }
    if (owner.engine === 'legacy') return 'legacy';
    const compatibility: ManagedExecutionEngineCompatibility = managed
      ? await checkCompatibility(managed, selection)
      : { status: 'unknown', reason: 'no Managed engine is available' };
    if (compatibility.status === 'compatible') return 'managed';
    throw new SessionExecutionEngineError(
      sessionId,
      `belongs to managed, which cannot run here: ${compatibility.reason}`,
    );
  };
}

/**
 * The Bridge's paired construction for one workspace runtime. Without a
 * Managed engine the Managed factory is never selected; it exists because the
 * Bridge requires both.
 *
 * 日本語
 * 1 つのワークスペースランタイム用に、Bridge のペア構成を組み立てる。Managed エンジンが
 * 無い場合 Managed のファクトリは決して選ばれないが、Bridge が両方を必須とするため存在する。
 *
 * 【補足】引数の型 `SessionExecutionEngineSelectorOptions & { legacy }` は交差型（intersection type）で、
 * 両方のプロパティを併せ持つ型を意味する（Java の「インターフェースを 2 つ実装した型」に近い）。
 * 戻り値の `NonNullable<BridgeOptions['executionEngines']>` は、BridgeOptions の executionEngines
 * プロパティの型から undefined/null を除いたもの（インデックスアクセス型 + ユーティリティ型）。
 */
export function createPairedExecutionEngines(
  options: SessionExecutionEngineSelectorOptions & {
    readonly legacy: ChannelFactory;
  },
): NonNullable<BridgeOptions['executionEngines']> {
  return {
    legacy: options.legacy,
    managed: options.managed?.factory ?? managedEngineUnavailable,
    select: createSessionExecutionEngineSelector(options),
  };
}

// 【補足】Managed エンジンが無いときのダミーファクトリ。選択器が 'managed' を返さないので
// 通常は呼ばれないが、万一呼ばれたら明示的に失敗させる。
const managedEngineUnavailable: ChannelFactory = async () => {
  throw new Error('No Managed execution engine is available in this host.');
};

// First-phase purposes that stay on Legacy whatever the configuration.
// Creator-attributed sources can only make a session ineligible.
// 第一段階では、設定にかかわらず Legacy に留まる用途。
// 作成元（creator）が付与したソース情報は、セッションを対象外にする方向にしか働かない。
// 【補足】次のいずれかなら Managed の対象外（Legacy 固定）:
// デーモン所有のスタンドアロンセッション、サブセッション（親あり）、worktree/branch 指定、
// sourceType が指定されていて、それが 'default' 以外か、sourceId も付いている場合。
// 引数型の `Extract<Union, { operation: 'spawn' }>` はユニオン型から spawn の分岐だけを取り出す
// ユーティリティ型で、これにより selection.request が BridgeSpawnRequest として扱える。
function isDeferredCreation(
  selection: Extract<BridgeExecutionSelection, { operation: 'spawn' }>,
): boolean {
  const { request } = selection;
  return (
    selection.daemonOwnedStandalone ||
    request.parentSessionId !== undefined ||
    request.worktree !== undefined ||
    request.branch !== undefined ||
    (request.sourceType !== undefined &&
      (request.sourceType !== 'default' || request.sourceId !== undefined))
  );
}

// 【補足】Managed エンジンの evaluate() を呼ぶ。例外が出ても選択処理全体を壊さないよう
// 'unknown' に変換する（spawn なら Legacy に落ち、load/resume ならエラーになる）。
async function checkCompatibility(
  managed: ManagedExecutionEngine,
  selection: BridgeExecutionSelection,
): Promise<ManagedExecutionEngineCompatibility> {
  try {
    return await managed.evaluate(selection);
  } catch {
    return { status: 'unknown', reason: 'the compatibility check failed' };
  }
}

// Resolves the spelling the ACP child restores, so both read one transcript.
// ACP 子プロセスが復元するときと同じ綴り（大文字小文字）の ID を解決し、両者が同じトランスクリプトを読むようにする。
// 【補足】大文字小文字違いの候補が複数ある（case_conflict）場合でも、要求された ID と完全一致する
// 候補があればそれを採用する。それ以外の例外は呼び出し元へ再送出する。
async function resolvePersistedSessionId(
  service: SessionService,
  sessionId: string,
): Promise<string | undefined> {
  try {
    return await service.findSessionIdIgnoringCase(sessionId);
  } catch (error) {
    if (
      error instanceof SessionIdCaseConflictError &&
      error.reason === 'case_conflict' &&
      error.candidateSessionId === sessionId
    ) {
      return sessionId;
    }
    throw error;
  }
}
