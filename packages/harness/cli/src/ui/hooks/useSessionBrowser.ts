/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { useState, useCallback } from 'react';
import type { HistoryItemWithoutId } from '../types.js';
import {
  coreEvents,
  type Config,
  ForkSessionService,
  TranscriptStore,
  type SessionResumeData,
  extractLastAssistantModelFromTranscript,
  toAttachedForkWorktreeSession,
  ResumeReadError,
} from '@qwen-code/core';
import {
  SessionSelector,
  SessionError,
  type SessionInfo,
  type SessionSelectionResult,
  convertMessagesToHistoryFormats,
} from '../../utils/sessionUtils.js';
import { deleteSessionTranscript } from '../../utils/sessionTranscriptDeletion.js';
import type { SessionResumeOptions } from './useSessionResume.js';
import {
  type WorktreeStartupRequest,
} from '../../utils/worktreeStartupRequest.js';

// 【補足】このファイルの役割: 過去のセッション（会話）を選んで再開・フォーク・削除するための
// 「セッションブラウザー」の開閉状態と、選ばれたセッションを読み込む処理をまとめた React フック。
// - 呼び出し元: ui/AppContainer.tsx の useSessionBrowser(...)。戻り値は UIActionsContext 経由で
//   ui/hooks/slashCommandProcessor.ts（/resume、/continue などのスラッシュコマンド）や
//   ui/components/DialogManager.tsx（セッション一覧ダイアログ）から使われる。
// - 実際に UI 履歴とランタイムへ会話を読み込むのは、引数 onLoadHistory として渡される
//   useSessionResume.ts の loadHistoryForResume。このフックは「どのセッションを、どう読むか」を決める役。
// - セッションの検索・解決は utils/sessionUtils.ts の SessionSelector、フォークは core の ForkSessionService が担う。

// 【補足】セッションブラウザーを開くときのオプション。
// - continueLatest: 一覧を出さず、最新のセッションをそのまま再開する（/continue 相当）。
// - forkSession: 元のセッションを書き換えず、内容をコピーした新しいセッション ID で再開する（フォーク）。
// - initialSearchQuery: 一覧を開いたときの検索欄の初期値。
// - resumeTarget: ID やタイトルなどの識別子。指定があれば一覧を出さずに直接解決を試みる。
// - targetSessionId: フォーク先のセッション ID を呼び出し側が指定したいときに使う。
// - worktreeStartupRequest: 再開時に git worktree を準備する要求（useSessionResume 側で処理）。
export interface SessionBrowserOpenOptions {
  continueLatest?: boolean;
  forkSession?: boolean;
  initialSearchQuery?: string;
  initialSessionTitle?: string;
  resumeTarget?: string;
  targetSessionId?: string;
  worktreeStartupRequest?: WorktreeStartupRequest;
}

// 【補足】引数:
// - config: CLI 全体の設定兼ランタイム（Config）。transcript ストアやプロジェクトルートを取得する。
// - onLoadHistory: 解決済みセッションを UI とランタイムへ読み込むコールバック。成功したら true を返す。
// - onResumeError: 再開に失敗したときに呼ばれる（起動時の --resume 失敗を呼び出し側で扱うためなど）。
export const useSessionBrowser = (
  config: Config,
  onLoadHistory: (
    uiHistory: HistoryItemWithoutId[],
    resumedSessionData: SessionResumeData,
    resumeOptions?: SessionResumeOptions,
  ) => Promise<boolean>,
  onResumeError?: (error: unknown) => void,
) => {
  const [isSessionBrowserOpen, setIsSessionBrowserOpen] = useState(false);
  const [sessionBrowserOptions, setSessionBrowserOptions] =
    useState<SessionBrowserOpenOptions>({});

  // 【補足】SessionSelector で解決済みのセッション（resolved）を受け取り、実際に読み込む共通処理。
  // 処理の流れ:
  // 1. 現在開いているセッション自身を指定された場合（フォーク以外）は、何もせず通知だけ出して終わる。
  // 2. フォーク指定なら ForkSessionService で transcript をコピーした新セッションを作り、
  //    失敗時に作りかけのフォークを消すための cleanupFork を用意する。
  //    フォークでなければ resolved の内容から SessionResumeData（再開に必要なデータ一式）を組み立てる。
  // 3. ブラウザーを閉じ、メッセージを UI 履歴の形式に変換して onLoadHistory を呼ぶ。
  // 4. onLoadHistory が成功しなかった（false または例外）場合は、フォークの成果物を削除して元に戻す。
  // 5. 最後に必ず resumeAttempt（transcript 読み込みの実行枠＝リース）を解放する。finish() は何度呼んでも安全（冪等）。
  const loadResolvedSession = useCallback(
    async (
      resolved: SessionSelectionResult,
      sessionId: string,
      options: Pick<
        SessionBrowserOpenOptions,
        | 'forkSession'
        | 'initialSessionTitle'
        | 'targetSessionId'
        | 'worktreeStartupRequest'
      > = {},
    ) => {
      try {
      // 当前会话的 Writer 仍持有 transcript 状态，冷恢复会以 RESUME_READ_CONFLICT
      // 失败。SessionBrowser 早已把当前会话排除出可选范围，/continue 与
      // /resume <当前 id> 必须遵守同一条规则；fork 走的是新 sessionId，不受影响。
      //
      // 日本語
      // 現在のセッションは書き込み側（Writer）が transcript の状態を保持したままなので、
      // ここからコールド再開（ファイルから読み直す再開）をすると RESUME_READ_CONFLICT で失敗する。
      // SessionBrowser の一覧ではもともと現在のセッションを選択肢から外しており、
      // /continue や /resume <現在の ID> も同じ規則に従う必要がある。
      // フォークは新しい sessionId を使うので、この制限を受けない。
      if (
        !options.forkSession &&
        resolved.sessionInfo.isCurrentSession === true
      ) {
        setIsSessionBrowserOpen(false);
        coreEvents.emitFeedback('info', 'This session is already open.');
        return;
      }
      let resumedSessionData: SessionResumeData;
      let cleanupFork: ((originalError?: unknown) => Promise<void>) | undefined;
      if (options.forkSession) {
        // 【補足】フォークでは読み込み枠（resumeAttempt）を使わずに ForkSessionService が自前で読み直すため、
        // サイズ上限を超えていないかだけ確認してから枠を先に解放する。上限超過なら ResumeReadError('unsafe') で中断する。
        if (resolved.resumeCandidate && resolved.resumeAttempt) {
          if (resolved.resumeCandidate.snapshot.size > resolved.resumeAttempt.limits.maxRetainedBytes) {
            throw new ResumeReadError('unsafe');
          }
          resolved.resumeAttempt.finish();
        }
        const sourceWorktree = resolved.sessionInfo.worktreeSession;
        // 【補足】フォークの成果物（新しい transcript など）を置くプロジェクトルート。
        // 元セッションが worktree 内で動いていたならその元の作業ディレクトリ、なければ元セッションの cwd、
        // それもなければ現在の設定のルートを使う（?? は左辺が null/undefined のときだけ右辺を使う演算子）。
        const artifactProjectRoot =
          sourceWorktree?.originalCwd ??
          resolved.sessionInfo.originalCwd ??
          config.getSessionArtifactProjectRoot();
        const forkService = new ForkSessionService(config.getTranscriptStore());
        const targetSessionId = options.targetSessionId ?? randomUUID();
        const targetWorktreeSession = sourceWorktree
          ? toAttachedForkWorktreeSession(sourceWorktree, targetSessionId)
          : null;
        const fork = await forkService.createFork({
          projectRoot: artifactProjectRoot,
          targetCwd:
            targetWorktreeSession?.worktreeCwd ??
            targetWorktreeSession?.worktreePath ??
            artifactProjectRoot,
          sourceSessionId: sessionId,
          sourceSessionPath: resolved.sessionPath,
          sourceProjectRoot:
            resolved.sessionInfo.transcriptProjectRoot ?? artifactProjectRoot,
          targetSessionId,
          targetWorktreeSession,
        });
        cleanupFork = async (originalError) => {
          // 跨项目恢复会关闭原 Config 的 Store，失败补偿不能再借用它。
          // 別プロジェクトのセッションを再開すると元の Config の Store は閉じられるため、
          // 失敗時の後始末（作りかけのフォークの削除）ではそれを借りず、専用の TranscriptStore を作って使う。
          const cleanupStore = new TranscriptStore();
          try {
            await new ForkSessionService(cleanupStore).deleteForkArtifacts({
              projectRoot: artifactProjectRoot,
              sessionId: fork.sessionId,
              sessionPath: fork.sessionPath,
              ...(originalError !== undefined ? { originalError } : {}),
            });
          } finally {
            await cleanupStore.close();
          }
        };
        // 【補足】フォークの場合の再開データ。sessionId は新しいフォーク側の ID、sourceSessionId は元の ID。
        // model は保存済みのランタイム設定を優先し、なければ transcript 内の最後のアシスタント応答のモデルから推定する。
        resumedSessionData = {
          sessionId: fork.sessionId,
          sourceSessionId: sessionId,
          sourceSessionPath: resolved.sessionPath,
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
          transcriptProjectRoot: artifactProjectRoot,
          originalCwd: artifactProjectRoot,
          worktreeSession: fork.worktreeSession,
        };
      } else {
        resumedSessionData = {
          sessionId: resolved.sessionInfo.id ?? sessionId,
          messages: resolved.messages,
          directories: resolved.directories,
          fileHistorySnapshots: resolved.fileHistorySnapshots,
          model:
            resolved.runtimeConfig?.model ??
            extractLastAssistantModelFromTranscript(resolved.messages),
          reasoningEffort: resolved.runtimeConfig?.reasoningEffort,
          contextWindow: resolved.runtimeConfig?.contextWindow,
          generation: resolved.runtimeConfig?.generation,
          sessionPath: resolved.sessionPath,
          transcriptProjectRoot: resolved.sessionInfo.transcriptProjectRoot,
          originalCwd: resolved.sessionInfo.originalCwd,
          worktreeSession: resolved.sessionInfo.worktreeSession,
          customTitle: resolved.sessionInfo.customTitle,
          transcriptReadState: resolved.transcriptReadState,
          resumeAttempt: resolved.resumeAttempt,
        };
      }

      setIsSessionBrowserOpen(false);
      const historyData = convertMessagesToHistoryFormats(
        resumedSessionData.messages,
      );
      // 【補足】onLoadHistory が true を返したときだけ「再開成功」とみなす。
      // 例外でも false でも finally でフォークの後始末を行う（フォークでなければ cleanupFork は undefined で何もしない）。
      // catch で例外を一度記録してから再送出しているのは、後始末に元のエラーを渡して記録させるため。
      let didResume = false;
      let resumeError: unknown;
      try {
        didResume = await onLoadHistory(
          historyData.uiHistory,
          resumedSessionData,
          {
            worktreeStartupRequest: options.worktreeStartupRequest,
            initialSessionTitle: options.initialSessionTitle,
          },
        );
      } catch (error) {
        resumeError = error;
        throw error;
      } finally {
        if (!didResume) {
          await cleanupFork?.(resumeError);
        }
      }
      } finally {
        resolved.resumeAttempt?.finish();
      }
    },
    [config, onLoadHistory],
  );

  // 【補足】ID・タイトルなどの識別子でセッションを再開する（/resume <識別子> から呼ばれる）。
  // - 識別子が空ならセッション一覧を開く。
  // - 識別子が不正、または一致するセッションが無い場合はエラーにせず、その文字列を検索欄に入れた一覧を開く。
  // - それ以外のエラーはフィードバック表示して onResumeError に渡す。
  const resumeSessionByIdentifier = useCallback(
    async (
      identifier: string,
      options: Pick<
        SessionBrowserOpenOptions,
        | 'forkSession'
        | 'initialSessionTitle'
        | 'targetSessionId'
        | 'worktreeStartupRequest'
      > = {},
    ) => {
      const trimmed = identifier.trim();
      if (!trimmed) {
        setSessionBrowserOptions(options);
        setIsSessionBrowserOpen(true);
        return;
      }

      try {
        const sessionSelector = new SessionSelector(config);
        const resolved = await sessionSelector.resolveSession(trimmed);
        await loadResolvedSession(resolved, resolved.sessionInfo.id, {
          forkSession: options.forkSession,
          initialSessionTitle: options.initialSessionTitle,
          targetSessionId: options.targetSessionId,
          worktreeStartupRequest: options.worktreeStartupRequest,
        });
      } catch (error) {
        if (
          error instanceof SessionError &&
          (error.code === 'INVALID_SESSION_IDENTIFIER' ||
            error.code === 'NO_SESSIONS_FOUND')
        ) {
          setSessionBrowserOptions({
            initialSearchQuery: trimmed,
            forkSession: options.forkSession,
            initialSessionTitle: options.initialSessionTitle,
            targetSessionId: options.targetSessionId,
            worktreeStartupRequest: options.worktreeStartupRequest,
          });
          setIsSessionBrowserOpen(true);
          return;
        }

        coreEvents.emitFeedback('error', 'Error resuming session:', error);
        onResumeError?.(error);
      }
    },
    [config, loadResolvedSession, onResumeError],
  );

  // 【補足】最新のセッションを一覧なしで再開する（/continue や --continue 相当）。
  // セッションが 1 つもなければ「続けられる会話がない」とエラー表示するだけで終わる。
  const continueLatestSession = useCallback(
    async (
      options: Pick<
        SessionBrowserOpenOptions,
        | 'forkSession'
        | 'initialSessionTitle'
        | 'targetSessionId'
        | 'worktreeStartupRequest'
      > = {},
    ) => {
      try {
        const sessionSelector = new SessionSelector(config);
        const resolved = await sessionSelector.resolveLatestSession();
        await loadResolvedSession(resolved, resolved.sessionInfo.id, {
          forkSession: options.forkSession,
          initialSessionTitle: options.initialSessionTitle,
          targetSessionId: options.targetSessionId,
          worktreeStartupRequest: options.worktreeStartupRequest,
        });
      } catch (error) {
        if (
          error instanceof SessionError &&
          error.code === 'NO_SESSIONS_FOUND'
        ) {
          coreEvents.emitFeedback('error', 'No conversation found to continue');
          return;
        }

        coreEvents.emitFeedback('error', 'Error continuing session:', error);
      }
    },
    [config, loadResolvedSession],
  );

  return {
    isSessionBrowserOpen,
    sessionBrowserOptions,

    // 【補足】セッションブラウザーを開く入口。オプションに応じて次のどれかを行う。
    // continueLatest → 最新を直接再開 / resumeTarget → 識別子で直接再開 / それ以外 → 一覧ダイアログを表示。
    // void は「Promise の完了を待たない」ことを明示する書き方（lint の floating promise 警告を避ける）。
    openSessionBrowser: useCallback(
      (options: SessionBrowserOpenOptions = {}) => {
        const {
          continueLatest,
          forkSession,
          resumeTarget,
          initialSearchQuery,
          initialSessionTitle,
          targetSessionId,
          worktreeStartupRequest,
        } = options;
        if (continueLatest) {
          void continueLatestSession({
            forkSession,
            initialSessionTitle,
            targetSessionId,
            worktreeStartupRequest,
          });
          return;
        }

        if (resumeTarget) {
          void resumeSessionByIdentifier(resumeTarget, {
            forkSession,
            initialSessionTitle,
            targetSessionId,
            worktreeStartupRequest,
          });
          return;
        }

        setSessionBrowserOptions({
          forkSession,
          initialSearchQuery: initialSearchQuery?.trim() || undefined,
          initialSessionTitle,
          targetSessionId,
          worktreeStartupRequest,
        });
        setIsSessionBrowserOpen(true);
      },
      [continueLatestSession, resumeSessionByIdentifier],
    ),

    closeSessionBrowser: useCallback(() => {
      setSessionBrowserOptions({});
      setIsSessionBrowserOpen(false);
    }, []),

    /**
     * Loads a conversation by ID, and reinitializes the chat recording service with it.
     */
    // ID で会話を読み込み、その会話を使ってチャット記録サービスを再初期化する。
    // 【補足】一覧ダイアログ（DialogManager.tsx のセッションピッカー）で項目が選ばれたときに呼ばれる。
    // プレビュー表示のために解決済みのデータ（resolvedSession）があれば再利用し、なければここで解決する。
    // フォーク指定などは一覧を開いたときのオプション（sessionBrowserOptions）を引き継ぐ。
    handleResumeSession: useCallback(
      async (
        session: SessionInfo,
        resolvedSession?: SessionSelectionResult,
      ) => {
        try {
          const resolved =
            resolvedSession ??
            (await new SessionSelector(config).resolveSelectedSession(session));
          await loadResolvedSession(resolved, session.id, {
            forkSession: sessionBrowserOptions.forkSession,
            initialSessionTitle: sessionBrowserOptions.initialSessionTitle,
            targetSessionId: sessionBrowserOptions.targetSessionId,
            worktreeStartupRequest:
              sessionBrowserOptions.worktreeStartupRequest,
          });
        } catch (error) {
          // 预览解析携带的租约在恢复失败时必须归还；成功路径由承接方释放，幂等。
          // プレビューの解析時に取得したリース（resumeAttempt）は、再開に失敗したら必ず返す。
          // 成功時は引き継いだ側が解放する。finish() は冪等（何度呼んでも同じ結果）なので二重に呼んでも問題ない。
          resolvedSession?.resumeAttempt?.finish();
          coreEvents.emitFeedback('error', 'Error resuming session:', error);
          setIsSessionBrowserOpen(false);
          onResumeError?.(error);
        }
      },
      [config, loadResolvedSession, onResumeError, sessionBrowserOptions],
    ),

    /**
     * Deletes a session transcript file by ID.
     */
    // ID を指定してセッション記録ファイルを削除する。
    handleDeleteSession: useCallback(
      async (session: SessionInfo) => {
        try {
          const sessionPath = session.sessionPath;
          if (!sessionPath) {
            throw new Error(`Missing session path for session ${session.id}`);
          }
          // 【補足】transcript ファイル本体に加え、worktree に紐づくセッションならその情報も渡して一緒に後始末させる。
          // `...(条件 ? { key: 値 } : {})` は、条件を満たすときだけプロパティを追加するための TypeScript/JavaScript の定番の書き方。
          await deleteSessionTranscript({
            transcriptStore: config.getTranscriptStore(),
            sessionPath,
            sessionId: session.id,
            sessionArtifactProjectRoot:
              session.transcriptProjectRoot ??
              config.getSessionArtifactProjectRoot(),
            ...(session.worktreeSession !== undefined
              ? { worktreeSession: session.worktreeSession }
              : {}),
          });
        } catch (error) {
          coreEvents.emitFeedback('error', 'Error deleting session:', error);
          throw error;
        }
      },
      [config],
    ),
  };
};
