/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type Config,
  extractLastAssistantModelFromTranscript,
  ForkSessionService,
  type Message,
  type SessionResumeData,
  createBoundedResumeReadState,
  ResumeReadError,
  sameTranscriptSnapshots,
  selectSessionResumePoint,
  toAttachedForkWorktreeSession,
  type TranscriptStore,
} from '@qwen-code/core';
import { registerSyncCleanup } from './cleanup.js';
import type { resolveSameRepoTranscriptSession } from '@qwen-code/core';

// 【補足】このファイルの役割: 再開対象として解決済みのトランスクリプト（会話履歴ファイル）から、
// セッション再開に必要な SessionResumeData を組み立てる。
// - 通常の再開: 既存セッションの履歴をそのまま（または指定地点までで）読み込む。
// - フォーク（forkSession）: 元セッションを複製して新しいセッション ID の分岐を作る。
// 主な呼び出し元: startup/rootCommandHandler.ts、headless/sessionResume.ts。
// 戻り値は resumeModel.ts の restoreRuntimeConfigFromResumeData() などに渡され、モデル設定や履歴の復元に使われる。

// 【補足】resolveSameRepoTranscriptSession() の戻り値型（Promise の中身）を型レベルで取り出している。
// Awaited<ReturnType<typeof f>> は「関数 f を await したときの結果の型」を意味する TypeScript のユーティリティ型。

type ResolvedTranscriptSession = Awaited<
  ReturnType<typeof resolveSameRepoTranscriptSession>
>;

// 【補足】buildResumedSessionData() が必要とする依存関係。Config 全体ではなく必要な部分だけを受け取り、
// テストで差し替えやすくしている（通常は resumeSessionDepsFromConfig() で作る）。
export interface ResumeSessionDeps {
  readonly transcriptStore: TranscriptStore;
  readonly sessionId: string;
  readonly sessionArtifactProjectRoot: string;
  /** fork 的计划文件迁移；由拥有 PlanStateManager 的一方提供。 */
  // フォーク時の計画（plan）ファイルの移行処理。PlanStateManager を持つ側（呼び出し元）が提供する。
  readonly copyPlanForResume?: (input: {
    messages: readonly Message[];
    sourceSessionId: string;
    targetSessionId: string;
  }) => Promise<void>;
}

// 【補足】再開方法のオプション。
// - forkSession: 元セッションを直接再開せず、複製した新セッションとして開始する。
// - sessionMirror: フォーク結果のトランスクリプト行（entries）も戻り値に含める。
// - targetSessionId: フォーク先のセッション ID（省略時は現在のセッション ID）。
// - resumeSessionAt: 指定したメッセージ地点まで巻き戻して再開する。
// - resumeDropsTurn: 再開時に取り除くターン（未完了ターンなど）の指定。【推測】
export interface ResumeBuildOptions {
  forkSession?: boolean;
  sessionMirror?: boolean;
  targetSessionId?: string;
  resumeSessionAt?: string;
  resumeDropsTurn?: string;
}

export async function buildResumedSessionData(
  deps: ResumeSessionDeps,
  resolvedSession: ResolvedTranscriptSession,
  options: ResumeBuildOptions = {},
): Promise<SessionResumeData> {
  // 【補足】resumeAttempt は再開中であることを示す一種のロック/試行ハンドル。プロセス終了時に必ず
  // finish() されるようクリーンアップ登録する。フォークの場合は元セッションを直接使わないので即座に解放する。
  const attempt = resolvedSession.resumeAttempt;
  registerSyncCleanup(() => attempt?.finish());
  if (options.forkSession) attempt?.finish();
  // 【補足】ここから通常再開（フォークしない）の分岐。
  if (!options.forkSession) {
    let selected;
    let resumeCandidate = resolvedSession.resumeCandidate;
    let transcriptReadState = resolvedSession.transcriptReadState;
    // 【補足】特定地点からの再開: ストアから指定地点までの履歴を読み直す。
    // 先に解決した時点のスナップショットと読み直した結果が一致しない（途中でファイルが更新された）場合は
    // 不整合として ResumeReadError('snapshot') を投げる。
    if (options.resumeSessionAt) {
      if (!attempt) throw new ResumeReadError('unsafe');
      const candidate = await deps.transcriptStore
        .repository()
        .readForResume(resolvedSession.sessionPath, {
          consistency: 'flush-pending',
          sessionId: resolvedSession.sessionInfo.id,
          attempt,
          resumeSessionAt: options.resumeSessionAt,
          resumeDropsTurn: options.resumeDropsTurn,
        });
      if (!candidate) throw new ResumeReadError('snapshot');
      const selectedSnapshot = resolvedSession.transcriptReadState?.snapshot;
      if (
        selectedSnapshot &&
        !sameTranscriptSnapshots(selectedSnapshot, candidate.snapshot)
      )
        throw new ResumeReadError('snapshot');
      selected = {
        messages: [...candidate.messages],
        fileHistorySnapshots: [...candidate.fileHistorySnapshots],
      };
      transcriptReadState = createBoundedResumeReadState(candidate);
      resumeCandidate = candidate;
    } else {
      // 【補足】地点指定なし: 読み込み済みの履歴から再開地点（通常は末尾）を選ぶ。
      selected = selectSessionResumePoint(
        resolvedSession.messages,
        resolvedSession.fileHistorySnapshots,
        undefined,
        options.resumeDropsTurn,
      );
    }
    return {
      sessionId:
        resolvedSession.messages[0]?.sessionId ??
        resolvedSession.sessionInfo.id,
      messages: selected.messages,
      directories: resolvedSession.sessionInfo.directories,
      fileHistorySnapshots: selected.fileHistorySnapshots,
      // 【補足】保存された実行時設定にモデルがなければ、最後のアシスタント応答に記録されたモデルを使う。
      model:
        resolvedSession.runtimeConfig?.model ??
        extractLastAssistantModelFromTranscript(selected.messages),
      reasoningEffort: resolvedSession.runtimeConfig?.reasoningEffort,
      contextWindow: resolvedSession.runtimeConfig?.contextWindow,
      generation: resolvedSession.runtimeConfig?.generation,
      sessionPath: resolvedSession.sessionPath,
      transcriptProjectRoot: resolvedSession.sessionInfo.transcriptProjectRoot,
      originalCwd: resolvedSession.sessionInfo.originalCwd,
      worktreeSession: resolvedSession.sessionInfo.worktreeSession,
      customTitle: resolvedSession.sessionInfo.customTitle,
      transcriptReadState,
      resumeAttempt: attempt,
      resumeCandidate,
    };
  }

  // 【補足】ここからフォーク時の処理。元セッションが git worktree 上で動いていた場合は、
  // 同じ worktree にアタッチした状態で新セッションを作る。
  // ForkSessionService.createFork() が元トランスクリプトを複製し、新しいセッション ID のファイルを作成する。
  const targetSessionId = options.targetSessionId ?? deps.sessionId;
  const sourceWorktree = resolvedSession.sessionInfo.worktreeSession;
  const artifactProjectRoot =
    sourceWorktree?.originalCwd ??
    resolvedSession.sessionInfo.originalCwd ??
    deps.sessionArtifactProjectRoot;
  const targetWorktreeSession = sourceWorktree
    ? toAttachedForkWorktreeSession(sourceWorktree, targetSessionId)
    : null;
  const forkService = new ForkSessionService(deps.transcriptStore);
  const fork = await forkService.createFork({
    projectRoot: artifactProjectRoot,
    targetCwd:
      targetWorktreeSession?.worktreeCwd ??
      targetWorktreeSession?.worktreePath ??
      artifactProjectRoot,
    targetWorktreeSession,
    sourceSessionId: resolvedSession.sessionInfo.id,
    sourceSessionPath: resolvedSession.sessionPath,
    sourceProjectRoot:
      resolvedSession.sessionInfo.transcriptProjectRoot ?? artifactProjectRoot,
    sourceSessionInfo: resolvedSession.sessionInfo,
    targetSessionId,
    resumeSessionAt: options.resumeSessionAt,
    resumeDropsTurn: options.resumeDropsTurn,
  });

  await deps
    .copyPlanForResume?.({
      messages: fork.messages,
      sourceSessionId: resolvedSession.sessionInfo.id,
      targetSessionId: fork.sessionId,
    })
    .catch(() => {
      // Non-fatal — missing plan state must not block branch creation.
      // 致命的なエラーではない。計画状態がなくてもブランチを作成できるようにする。
    });

  // 【補足】strictFileHistoryRestore: true は、フォーク時はファイル変更履歴の復元を厳密に行う指定。【推測】
  // `...(cond ? {...} : {})` は条件付きでプロパティを追加する TypeScript/JavaScript の定番パターン。
  return {
    sessionId: fork.sessionId,
    sourceSessionId: resolvedSession.sessionInfo.id,
    sourceSessionPath: resolvedSession.sessionPath,
    forkTranscriptPath: fork.sessionPath,
    ...(options.sessionMirror ? { forkTranscriptEntries: fork.entries } : {}),
    transcriptReadState: fork.resumeState,
    sessionPath: fork.sessionPath,
    transcriptProjectRoot: artifactProjectRoot,
    originalCwd: artifactProjectRoot,
    worktreeSession: fork.worktreeSession,
    strictFileHistoryRestore: true,
    messages: fork.messages,
    directories: fork.directories,
    fileHistorySnapshots: fork.fileHistorySnapshots,
    model:
      fork.runtimeConfig?.model ??
      extractLastAssistantModelFromTranscript(fork.messages),
    reasoningEffort: fork.runtimeConfig?.reasoningEffort,
    contextWindow: fork.runtimeConfig?.contextWindow,
    generation: fork.runtimeConfig?.generation,
  };
}

// 【補足】Config から ResumeSessionDeps を作るヘルパー。計画ファイルのコピー失敗は握りつぶす（再開を止めない）。
export function resumeSessionDepsFromConfig(config: Config): ResumeSessionDeps {
  return {
    transcriptStore: config.getTranscriptStore(),
    sessionId: config.getSessionId(),
    sessionArtifactProjectRoot: config.getSessionArtifactProjectRoot(),
    copyPlanForResume: ({ messages, sourceSessionId, targetSessionId }) =>
      config.planStateManager
        .copyPlanForResume(
          messages,
          sourceSessionId,
          targetSessionId,
          config.storage.getPlansDir(),
        )
        .catch(() => {}),
  };
}
