/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  extractLastAssistantModelFromTranscript,
  ForkSessionService,
  getDisplayablePromptText,
  toAttachedForkWorktreeSession,
  type Message,
} from '@qwen-code/core';
import {
  getPreferredContextWindow,
  getPreferredGeneration,
  getPreferredReasoningEffort,
} from '../../utils/modelPreference.js';
import { extractFirstUserMessage } from '../../utils/sessionUtils.js';
import {
  CommandKind,
  type CommandContext,
  type SlashCommand,
} from './types.js';

// 【補足】このファイルの役割: スラッシュコマンド /branch [タイトル] の定義。
// 現在の会話をコピー（フォーク）した新しいセッションを作り、そちらへ切り替える。
// Git のブランチのように「ここから別の方向で試す」ための機能で、元の会話は
// `/resume <元のセッションID>` で再開できる。フォーク処理の本体は core の ForkSessionService。
// 大まかな流れ:
//   1. 現在のセッション ID・保存先・表示可能なメッセージがあるか確認
//   2. モデル設定などを含む実行時スナップショットを取得
//   3. 重複しないブランチ名を決めて、新しいセッション（トランスクリプト）を作成
//   4. UI を新セッションに切り替え（resumeSession）。失敗したら作成物を削除してエラーにする
export const branchCommand: SlashCommand = {
  name: 'branch',
  description: 'Create a new session branch from the current conversation',
  kind: CommandKind.BUILT_IN,
  autoExecute: true,
  omitInputFromTranscript: true,
  action: async (context: CommandContext, args: string) => {
    const config = context.services.agentContext?.config;
    if (!config) {
      return {
        type: 'message',
        messageType: 'error',
        content: 'Session context not available.',
      };
    }

    const sourceSessionId = config.getSessionId();
    const artifactProjectRoot = config.getSessionArtifactProjectRoot();
    if (!sourceSessionId || !artifactProjectRoot) {
      return {
        type: 'message',
        messageType: 'error',
        content: 'No conversation to branch.',
      };
    }

    // 【補足】ユーザー発言とアシスタント応答が 1 件もない（システムメッセージだけ等）なら、分岐する意味がないので拒否する。
    const messages = (context.messages ?? []) as Message[];
    const visibleMessages = messages.filter(
      (message) => message.type === 'user' || message.type === 'assistant',
    );
    if (visibleMessages.length === 0) {
      return {
        type: 'message',
        messageType: 'error',
        content: 'No conversation to branch.',
      };
    }

    try {
      const sourceSessionPath = config.getActiveSessionTranscriptPath();
      const forkService = new ForkSessionService(config.getTranscriptStore());
      const modelKey = config.getModel();
      const identity = config.getModelRequestIdentity();
      const listed = await config.getModelProviderManager().getModel(modelKey);
      // 【補足】上の await の間に、ユーザーがモデルやセッションを切り替えている可能性がある。
      // 取得前に控えた値と現在値が食い違えば、誤った設定でフォークしないよう中止する。
      // （エラーメッセージは中国語で「会話の対象が変わったため、ブランチを取り消しました。」の意）
      if (
        modelKey !== config.getModel() ||
        identity !== config.getModelRequestIdentity() ||
        sourceSessionId !== config.getSessionId()
      )
        throw new Error('会话目标已变化，分支已取消。');
      // 【補足】フォーク元の状態（メッセージ、ワークスペースのディレクトリ、ファイル変更履歴のスナップショット、
      // モデル・推論強度・コンテキスト長などの実行時設定）をまとめて取得する。
      // `?? null` は「未設定（undefined）なら null として保存する」ための変換。
      const runtimeSnapshot = await forkService.captureActiveSessionSnapshot({
        projectRoot: artifactProjectRoot,
        sourceSessionId,
        sourceSessionPath,
        messages,
        directories: config.getWorkspaceContext().getDirectories(),
        fileHistorySnapshots:
          config.getFileHistoryManager()?.getSnapshots() ?? [],
        runtimeConfig: {
          model: modelKey,
          reasoningEffort: getPreferredReasoningEffort(config, listed) ?? null,
          contextWindow: getPreferredContextWindow(config, listed) ?? null,
          generation: getPreferredGeneration(config, listed) ?? null,
        },
      });
      // 【補足】ブランチ名の候補を優先順に選ぶ（`||` で最初の空でない値を採用）:
      // 引数 → ユーザー設定のタイトル → AI 生成タイトル → 最後のプロンプト → 最初のユーザー発言。
      // その後、既存セッション名と重ならないよう generateUniqueBranchTitle で一意化する。
      const titleBase =
        args.trim() ||
        runtimeSnapshot.customTitle ||
        runtimeSnapshot.aiTitle ||
        getDisplayablePromptText(runtimeSnapshot.lastPrompt) ||
        extractFirstUserMessage(visibleMessages);
      const targetTitle = await forkService.generateUniqueBranchTitle(
        artifactProjectRoot,
        titleBase,
        { excludeSessionIds: [sourceSessionId] },
      );
      const targetSessionId = randomUUID();
      // 【補足】git worktree 上で作業中なら、新セッションも同じ worktree に紐付ける。
      const activeWorktree = config.getWorktreeSettings?.();
      const fork = await forkService.createFork({
        projectRoot: artifactProjectRoot,
        sourceSessionId,
        targetSessionId,
        targetTitle,
        runtimeSnapshot,
        targetWorktreeSession: activeWorktree
          ? toAttachedForkWorktreeSession(activeWorktree, targetSessionId)
          : null,
      });

      // 【補足】切り替えに失敗したとき、作成したフォークのファイル類を削除してから例外を投げ直す後始末関数。
      // 戻り値型 Promise<never> は「正常に返ることはない（必ず throw する）」ことを表す。
      const removeForkAndThrow = async (error: unknown): Promise<never> => {
        await forkService.deleteForkArtifacts({
          projectRoot: artifactProjectRoot,
          sessionId: fork.sessionId,
          sessionPath: fork.sessionPath,
          originalError: error,
        });
        throw error;
      };
      // 【補足】UI を新しいセッションに切り替える。モデルはフォーク時の設定を優先し、
      // なければトランスクリプト中の最後のアシスタント応答で使われたモデルを使う。
      let didResume: boolean;
      try {
        didResume = await context.ui.resumeSession({
          sessionId: fork.sessionId,
          sourceSessionId,
          sourceSessionPath,
          messages: fork.messages,
          directories: fork.directories,
          fileHistorySnapshots: fork.fileHistorySnapshots,
          model:
            fork.runtimeConfig?.model ??
            extractLastAssistantModelFromTranscript(fork.messages),
          reasoningEffort: fork.runtimeConfig?.reasoningEffort,
          contextWindow: fork.runtimeConfig?.contextWindow,
          generation: fork.runtimeConfig?.generation,
          sessionPath: fork.sessionPath,
          forkTranscriptPath: fork.sessionPath,
          transcriptProjectRoot: artifactProjectRoot,
          worktreeSession: fork.worktreeSession,
          customTitle: targetTitle,
        });
      } catch (error) {
        return await removeForkAndThrow(error);
      }
      if (!didResume) {
        return await removeForkAndThrow(
          new Error('Failed to resume the branched conversation.'),
        );
      }

      return {
        type: 'local_command_result',
        text: `Branched conversation. You are now in the branch. To resume the original: /resume ${sourceSessionId}`,
      };
    } catch (error) {
      return {
        type: 'message',
        messageType: 'error',
        content:
          error instanceof Error
            ? `Failed to branch conversation: ${error.message}`
            : 'Failed to branch conversation.',
      };
    }
  },
};
