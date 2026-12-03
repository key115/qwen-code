/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッションに紐づく Git worktree 状態の「旧形式」を読むための互換層。
// 現行バージョンは worktree 状態をセッション記録（JSONL）に直接書くが、旧バージョンは
// SessionStateStore の別ファイル（sidecar）に 'worktreeSession' セグメントとして保存していた。
// - resolveSessionWorktreeState: JSONL を優先し、無ければ sidecar を読む
//   （packages/harness/cli/src/utils/sessionTranscriptDeletion.ts のセッション削除処理から呼ばれる）。
// - getLegacyWorktreeState / projectLegacyWorktreeState: worktree-discovery.ts や sessionResumeData.ts
//   からも使われる。新しいセッションに対して sidecar を書くことはない（読み取り専用）。
import type { TranscriptWorktreeSession } from '../protocol/transcript/entry.js';
import { runLogger } from '../utils/runLogger.js';
import { SessionStateDecryptionError } from './session-state-crypto.js';
import type { SessionStateStore } from './session-state-store.js';
import { TranscriptRepository } from './transcript/repository.js';

interface LegacyWorktreeStateReadOptions {
  /** 删除操作必须保留无法解密的 owner 状态；恢复流程仍可兼容忽略。 （削除操作では、復号できない owner 状態を保持しなければならない（＝エラーにする）。復元フローでは従来どおり無視してよい。） */
  failOnDecryptionError?: boolean;
}

// 【補足】戻り値の 3 状態: オブジェクト＝worktree 状態あり、null＝JSONL に「worktree なし」と明示記録あり、
// undefined＝情報なし。TypeScript では null と undefined を区別して意味を持たせることが多い（Java には undefined がない）。
/** 优先采用 JSONL 的对象/null 状态，仅对尚无状态的历史会话读取 sidecar。 （JSONL にある状態（オブジェクトまたは null）を優先し、まだ状態を持たない過去セッションに対してのみ sidecar を読む。） */
export async function resolveSessionWorktreeState(
  sessionPath: string,
  sessionId: string,
  stateStore?: SessionStateStore,
  options: LegacyWorktreeStateReadOptions = {},
): Promise<TranscriptWorktreeSession | null | undefined> {
  // 【補足】metadata プロファイルでインデックスだけを読み込む（全メッセージは読まない軽量読み込み）。
  const index = await new TranscriptRepository().loadIndex(sessionPath, {
    profile: { kind: 'metadata' },
  });
  const state = index?.metadata.worktreeSessions.get(sessionId);
  if (state !== undefined || !stateStore) {
    return state;
  }
  const legacyState = await getLegacyWorktreeState(stateStore, options);
  return legacyState ? projectLegacyWorktreeState(legacyState) : undefined;
}

const LEGACY_WORKTREE_STATE_SEGMENT_KEY = 'worktreeSession';

/** 旧版本写入 SessionStateStore 的 Worktree sidecar，仅用于兼容读取。 （旧バージョンが SessionStateStore に書き込んだ Worktree sidecar。互換のための読み取り専用。） */
export interface PersistedWorktreeState {
  originalCwd: string;
  worktreePath: string;
  worktreeName: string;
  lifecycle?: 'owner';
  worktreeBranch?: string;
  originalBranch?: string;
  originalHeadCommit?: string;
  sessionId: string;
  hookBased?: boolean;
  enteredExisting?: boolean;
}

// 【補足】戻り値型 `state is PersistedWorktreeState` は型ガード（type guard）。true を返した後の
// 呼び出し側では state が PersistedWorktreeState 型として扱える（Java の instanceof 後のキャストを関数化したもの）。
/** 校验旧 sidecar 的运行时形状，避免损坏数据进入 Worktree 恢复流程。 （旧 sidecar の実行時の形を検証し、壊れたデータが Worktree 復元フローに入り込まないようにする。） */
function isPersistedWorktreeState(
  state: unknown,
): state is PersistedWorktreeState {
  if (typeof state !== 'object' || state === null || Array.isArray(state)) {
    return false;
  }
  const candidate = state as Record<string, unknown>;
  const hasRequiredString = (key: string) =>
    typeof candidate[key] === 'string' && candidate[key].trim().length > 0;
  const hasOptionalString = (key: string) =>
    candidate[key] === undefined || typeof candidate[key] === 'string';
  const hasOptionalBoolean = (key: string) =>
    candidate[key] === undefined || typeof candidate[key] === 'boolean';

  return (
    hasRequiredString('originalCwd') &&
    hasRequiredString('worktreePath') &&
    hasRequiredString('worktreeName') &&
    hasRequiredString('sessionId') &&
    (candidate['lifecycle'] === undefined ||
      candidate['lifecycle'] === 'owner') &&
    hasOptionalString('worktreeBranch') &&
    hasOptionalString('originalBranch') &&
    hasOptionalString('originalHeadCommit') &&
    hasOptionalBoolean('hookBased') &&
    hasOptionalBoolean('enteredExisting')
  );
}

// 【補足】復号失敗（SessionStateDecryptionError）は failOnDecryptionError が false なら警告して null 扱い、
// true（削除処理）なら例外を再送出する。形が不正なデータは常に例外にして、永続化データを変更させない。
/** 读取旧 sidecar；新会话不得调用对应写路径。 （旧 sidecar を読む。新しいセッションでは対応する書き込み経路を呼んではならない。） */
export async function getLegacyWorktreeState(
  store: SessionStateStore,
  options: LegacyWorktreeStateReadOptions = {},
): Promise<PersistedWorktreeState | null> {
  let state: unknown;
  try {
    state = await store.getSegment<unknown>(
      LEGACY_WORKTREE_STATE_SEGMENT_KEY,
    );
  } catch (error) {
    if (
      error instanceof SessionStateDecryptionError &&
      !options.failOnDecryptionError
    ) {
      runLogger.warn(
        '[legacy-worktree-session-state] failed to decrypt legacy worktree sidecar; treating it as unavailable.',
      );
      return null;
    }
    throw error;
  }
  if (state === null || state === undefined) return null;
  if (!isPersistedWorktreeState(state)) {
    throw new Error(
      'Invalid legacy worktree state; the persisted session was left unchanged.',
    );
  }
  return state;
}

/** 将旧 sidecar 投影成 JSONL 状态，worktreeCwd 留给 restore 统一推导。 （旧 sidecar を JSONL 用の状態形式に変換する。worktreeCwd は restore 側でまとめて導出するので設定しない。） */
export function projectLegacyWorktreeState(
  state: PersistedWorktreeState,
): TranscriptWorktreeSession {
  return {
    originalCwd: state.originalCwd,
    worktreePath: state.worktreePath,
    worktreeName: state.worktreeName,
    worktreeBranch: state.worktreeBranch,
    originalBranch: state.originalBranch,
    originalHeadCommit: state.originalHeadCommit,
    sessionId: state.sessionId,
    // 【補足】旧形式で lifecycle が無いものは「既存 worktree に後から参加した」扱いの 'attached' にする。
    lifecycle: state.lifecycle === 'owner' ? 'owner' : 'attached',
    hookBased: state.hookBased,
    enteredExisting: state.enteredExisting,
  };
}
