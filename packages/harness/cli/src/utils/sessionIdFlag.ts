/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import {
  getSessionTranscriptPath,
  isValidSessionIdUuid,
} from '@qwen-code/core';
import type { CliArgs } from '../config/config.js';

// 【補足】このファイルの役割: セッション関連の CLI フラグ（--session-id、--continue、--resume、
// --fork-session、--resume-session-at、--resume-drops-turn）の組み合わせを検証する。
// 主な呼び出し元: startup/rootCommandHandler.ts（起動時に getSessionIdUsageError() と
// getSessionIdAvailabilityError() を呼び、エラーなら起動を中止してメッセージを表示する）。
// 下の定数はユーザーに表示するエラーメッセージ（文字列そのものは変更しないこと）。

export const SESSION_ID_USAGE_ERROR =
  '--session-id can only be used with --continue or --resume when --fork-session is also specified.';
export const INVALID_SESSION_ID_ERROR =
  'Invalid session ID. Must be a valid UUID.';
export const FORK_SESSION_USAGE_ERROR =
  '--fork-session must be used with --continue or --resume.';
export const RESUME_SESSION_AT_USAGE_ERROR =
  '--resume-session-at must be used with --resume.';
export const RESUME_DROPS_TURN_USAGE_ERROR =
  '--resume-drops-turn must be used with --resume-session-at.';

// 【補足】--session-id が指定され、かつリモートセッション（--remote-session）ではない場合に true。
// この場合だけローカルのトランスクリプトファイル名として sessionId を使うので検証が必要になる。
// `Pick<CliArgs, 'a' | 'b'>` は CliArgs 型から必要なプロパティだけを抜き出した型（テストで小さな値を渡せる）。
function usesLocalTranscriptSessionId(
  argv: Pick<CliArgs, 'sessionId' | 'remoteSession'>,
): boolean {
  return argv.sessionId !== undefined && argv.remoteSession === undefined;
}

// 【補足】フラグの組み合わせの誤りを検出し、エラーメッセージを返す（問題なければ null）。
// チェック順:
//   1. --resume-session-at は --resume と併用必須
//   2. --resume-drops-turn は --resume-session-at と併用必須
//   3. --fork-session は --continue か --resume と併用必須
//   4. --session-id を --continue/--resume と使うなら --fork-session も必須（既存セッションの ID は変えられないため）
//   5. --session-id は UUID 形式であること
export function getSessionIdUsageError(
  argv: Pick<
    CliArgs,
    | 'sessionId'
    | 'continue'
    | 'forkSession'
    | 'resume'
    | 'resumeSessionAt'
    | 'resumeDropsTurn'
    | 'remoteSession'
  >,
): string | null {
  if (argv.resumeSessionAt !== undefined && argv.resume === undefined) {
    return RESUME_SESSION_AT_USAGE_ERROR;
  }

  if (argv.resumeDropsTurn !== undefined && argv.resumeSessionAt === undefined) {
    return RESUME_DROPS_TURN_USAGE_ERROR;
  }

  if (argv.forkSession && !argv.continue && argv.resume === undefined) {
    return FORK_SESSION_USAGE_ERROR;
  }

  if (!usesLocalTranscriptSessionId(argv)) {
    return null;
  }

  // sessionId is guaranteed defined after usesLocalTranscriptSessionId
  // usesLocalTranscriptSessionId の後では sessionId は必ず定義されている。
  // 【補足】末尾の `!` は非 null アサーション（non-null assertion）。コンパイラに「undefined ではない」と伝えるだけで、実行時チェックはしない。
  const sessionId = argv.sessionId!;

  if ((argv.continue || argv.resume !== undefined) && !argv.forkSession) {
    return SESSION_ID_USAGE_ERROR;
  }

  if (!isValidSessionIdUuid(sessionId)) {
    return INVALID_SESSION_ID_ERROR;
  }

  return null;
}

// 【補足】指定された --session-id のトランスクリプトファイルが既に存在しないかを確認する。
// 存在すれば「使用中」エラーを返し、存在しない（ENOENT）なら null。それ以外のファイルシステムエラーは再送出する。
// 既存 ID を再利用すると他セッションの履歴を上書き・混在させてしまうため、このチェックが必要。
export async function getSessionIdAvailabilityError(
  projectRoot: string,
  argv: Pick<CliArgs, 'sessionId' | 'remoteSession'>,
): Promise<string | null> {
  if (!usesLocalTranscriptSessionId(argv)) {
    return null;
  }

  // sessionId is guaranteed defined after usesLocalTranscriptSessionId
  // usesLocalTranscriptSessionId の後では sessionId は必ず定義されている。
  const sessionId = argv.sessionId!;
  const transcriptPath = getSessionTranscriptPath(projectRoot, sessionId);
  try {
    await fs.access(transcriptPath);
    return `Session ID ${sessionId} is already in use.`;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}
