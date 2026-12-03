/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Headless 会话自己的恢复解析：`--continue` / `--resume` / fork 在 open 之前完成，
 * 不依赖入口 Config，也不再经过启动路由。读取会话历史用的是进程级 transcript 存储。
 *
 * 日本語
 * Headless セッション自身が行う再開（resume）情報の解決。`--continue` / `--resume` / fork（分岐）の処理は
 * セッションを open する前に完了させる。エントリーポイントの Config には依存せず、起動ルーティングも経由しない。
 * 会話履歴の読み込みにはプロセス単位の transcript（会話記録）ストアを使う。
 */

// 【補足】このファイルの役割: CLI 引数から「どの過去セッションを再開するか」を決め、
// 再開用データ（SessionResumeData）を組み立てて返す。呼び出し元は headlessSession.ts の
// HeadlessSession.openSession()。戻り値が undefined なら新規セッションとして開始する。
// 再開に失敗した場合はエラーメッセージを出し、入力エラーの終了コード（FATAL_INPUT_ERROR）でプロセスを終了する。

import {
  coreEvents,
  ExitCodes,
  resolveLatestSameRepoTranscriptSession,
  resolveSameRepoTranscriptSession,
  sessionId as generatedSessionId,
  sessionLogger,
  TranscriptSessionError,
  TranscriptStore,
  type SessionResumeData,
} from '@qwen-code/core';
import type { CliArgs } from '../config/config.js';
import { runExitCleanupWithTimeout } from '../utils/cleanup.js';
import { buildResumedSessionData } from '../utils/resumeSessionData.js';

export interface HeadlessResumeInput {
  readonly cliArgs: CliArgs;
  readonly workspaceRoot: string;
}

// 【補足】判定の順序:
//   1. --remote-session は対話モード専用なので、指定されていればエラー終了。
//   2. --continue: 同じリポジトリの最新の transcript を探して再開データを作る（見つからなければエラー終了）。
//   3. --resume <id>: 指定 ID（空文字はエラー）の transcript を探して再開データを作る。
//      resumeSessionAt / resumeDropsTurn で「どの時点から再開するか」も指定できる。
//   4. どれも無ければ undefined（新規セッション）。
// --fork-session が付いていれば buildResumedSessionData() が元の履歴を新しいセッション ID に複製（fork）する。
// exitOnResumeError() は Promise<never>（戻らない）なので、catch の後に値を返さなくても型エラーにならない。
export async function resolveHeadlessResume(
  input: HeadlessResumeInput,
): Promise<SessionResumeData | undefined> {
  const { cliArgs, workspaceRoot } = input;
  if (cliArgs.remoteSession) {
    coreEvents.emitFeedback(
      'error',
      '--remote-session currently requires interactive mode.',
    );
    await exitOnResumeError(
      '--remote-session requires interactive mode',
      'gemini.remoteSession',
    );
  }

  // 【補足】`??` は null 合体演算子。左辺が null/undefined のときだけ右辺（プロセス起動時に生成済みの ID）を使う。
  const currentSessionId = cliArgs.sessionId ?? generatedSessionId;
  const deps = {
    transcriptStore: new TranscriptStore(),
    sessionId: currentSessionId,
    sessionArtifactProjectRoot: workspaceRoot,
  };

  if (cliArgs.continue) {
    try {
      const resolved = await resolveLatestSameRepoTranscriptSession(
        workspaceRoot,
        currentSessionId,
      );
      return await buildResumedSessionData(deps, resolved, {
        forkSession: cliArgs.forkSession,
        sessionMirror: cliArgs.sessionMirror,
        targetSessionId: cliArgs.sessionId,
      });
    } catch (error) {
      const message =
        error instanceof TranscriptSessionError &&
        error.code === 'NO_SESSIONS_FOUND'
          ? 'No conversation found to continue'
          : `Error continuing session: ${describeError(error)}`;
      coreEvents.emitFeedback('error', message);
      await exitOnResumeError(message, 'gemini.resume', error);
    }
  }

  if (cliArgs.resume !== undefined) {
    const trimmedResume = cliArgs.resume.trim();
    if (!trimmedResume) {
      const message =
        'Error resuming session: --resume requires a session identifier outside interactive mode.';
      coreEvents.emitFeedback('error', message);
      await exitOnResumeError(
        '--resume requires a session identifier outside interactive mode',
        'gemini.resume',
      );
    }
    try {
      const resolved = await resolveSameRepoTranscriptSession(
        workspaceRoot,
        trimmedResume,
        currentSessionId,
      );
      return await buildResumedSessionData(deps, resolved, {
        forkSession: cliArgs.forkSession,
        sessionMirror: cliArgs.sessionMirror,
        resumeSessionAt: cliArgs.resumeSessionAt,
        resumeDropsTurn: cliArgs.resumeDropsTurn,
        targetSessionId: cliArgs.sessionId,
      });
    } catch (error) {
      const message = `Error resuming session: ${describeError(error)}`;
      coreEvents.emitFeedback('error', message);
      await exitOnResumeError(message, 'gemini.resume', error);
    }
  }

  return undefined;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown error';
}

// 【補足】再開エラー時の終了処理。後片付け（タイムアウト付き）を走らせ、終了理由をセッションログに残してから
// process.exit() で即時終了する。gracefulExit ではなく直接 exit するのは、まだセッションを開く前で
// 片付けるべきセッション資源が無いため【推測】。
async function exitOnResumeError(
  message: string,
  source: string,
  cause?: unknown,
): Promise<never> {
  await runExitCleanupWithTimeout();
  sessionLogger.setExitContext({
    reason: 'input_error',
    exit_code: ExitCodes.FATAL_INPUT_ERROR,
    message,
    source,
    error_name: cause instanceof Error ? cause.name : undefined,
    error_stack: cause instanceof Error ? cause.stack : undefined,
  });
  return process.exit(ExitCodes.FATAL_INPUT_ERROR);
}
