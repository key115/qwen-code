/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  coreEvents,
  type Config,
  type SessionResumeData,
  type Message,
  sessionStatsService,
  SessionEndReason,
  runLogger,
  createSessionResumeWriterBinding,
  getResumeArtifactWorktreeStates,
  toTranscriptWorktreeSession,
} from '@qwen-code/core';
import type { HistoryItemWithoutId } from '../types.js';
import type { ReplaceMessagesFn } from './localSession.shared.js';
import type { UseHistoryManagerReturn } from './useHistoryManager.js';
import { convertMessagesToHistoryFormats } from '../../utils/sessionUtils.js';
import {
  attachResumedSubagentTrace,
  loadResumedSubagentHistory,
  type ResumedSubagentTrace,
} from '../../utils/subagentResume.js';
import { restoreRuntimeConfigFromResumeData } from '../../utils/resumeModel.js';
import { needsProjectRebuild } from '../../interactiveProjectRuntime.js';
import {
  applyWorktreeStartupRequest,
  type WorktreeStartupRequest,
} from '../../utils/worktreeStartupRequest.js';

// 【補足】このファイルの役割: 過去のセッション（会話）を現在の CLI に読み込んで「再開」する処理の中核フック。
// - 呼び出し元: ui/AppContainer.tsx の useSessionResume({...})。
// - 戻り値の loadHistoryForResume は useSessionBrowser.ts の onLoadHistory として渡され、
//   /resume・/continue・セッション一覧からの再開すべてがここを通る。
// - 起動時の --resume（resumedSessionData）や --worktree 指定（worktreeStartupRequest）も、
//   ランタイムの準備ができた時点でこのフックが自動的に処理する。
// 再開では「UI の履歴表示」と「LLM に送るランタイム側のメッセージ列（会話コンテキスト）」の両方を
// 再開先の内容に置き換える必要があり、さらに統計・トークン数・モデル設定・計画ファイル・worktree なども復元する。

// 【補足】要求された worktree に入れなかったときにユーザーへ表示する警告文（英語の UI 文言）。
// 「自動入力を一時停止した。新しいプロンプトを送れば現在のディレクトリで続行し、キュー内の入力も再開する。
// 再試行したければ再起動する。最初の CLI プロンプトをまだ実行したいなら再送信する」という意味。
const WORKTREE_STARTUP_FAILURE_MESSAGE =
  'The requested worktree could not be entered. Automatic input is paused. Send a new prompt to continue in the current directory and resume queued input, or restart to retry. Resubmit the initial CLI prompt if you still want to run it.';

// 【補足】フックの引数。主なもの:
// - historyManager: UI の履歴表示を管理するオブジェクト（useHistoryManager.ts）。
// - requestTranscriptReplacement: 端末に描画済みの古い出力（スクロールバック）を消して描き直す要求。
// - isRuntimeReady: エージェントのランタイム（Config・クライアント）の初期化が終わったか。
// - resumedSessionData: 起動時の --resume で読み込んだ再開データ（なければ通常起動）。
// - replaceMessages: ランタイム側の会話メッセージ列を置き換える関数（localSession.shared.ts の型）。
// - onProjectResume: 再開先が別プロジェクトのとき、Config ごと作り直して再開する処理（AppContainer から渡される）。
// - onInitialResumeComplete: 起動時の再開が終わったら成否を通知するコールバック。
interface UseSessionResumeParams {
  config: Config;
  historyManager: UseHistoryManagerReturn;
  requestTranscriptReplacement: () => void;
  isRuntimeReady: boolean;
  setQuittingMessages: (messages: null) => void;
  resumedSessionData?: SessionResumeData;
  worktreeStartupRequest?: WorktreeStartupRequest;
  /** One-time startup actions (resume, worktree) wait while this is true. */
  // true の間は、セッション再開やワークツリーの処理など起動時に一度だけ行う操作を待機させる。
  isStartupHeld: boolean;
  replaceMessages?: ReplaceMessagesFn;
  /** Recount the installed history with the restored model and prompt context. */
  // 読み込んだ履歴を、復元したモデルとプロンプトのコンテキストで数え直す。
  refreshContextTokenCount: () => Promise<void>;
  /**
   * Receives the resumed session's stored custom title (undefined when it has
   * none) once the runtime has switched to that session.
   */
  // ランタイムが再開先に切り替わったところで、そのセッションに保存されていたカスタムタイトルを受け取る。
  // なければ undefined。
  onResumedCustomTitle?: (title: string | undefined, sessionId: string) => void;
  onProjectResume?: ProjectResumeHandler;
  initialResumeOptions?: SessionResumeOptions;
  onInitialResumeComplete?: (success: boolean) => void | Promise<void>;
}

// 【補足】別プロジェクトのセッションを再開するハンドラーの型。成功したら true を返す。
// 実体は interactiveProjectRuntime.ts 側の処理で、Config を作り直してからそのプロジェクトで再開する。
export type ProjectResumeHandler = (
  data: SessionResumeData,
  options: SessionResumeOptions,
) => Promise<boolean>;

export interface SessionResumeOptions {
  /** 浏览器选择会话时也必须在恢复事务内完成 Worktree 切换。 （セッションブラウザーで選んだ場合も、worktree への切り替えは再開処理の一連の流れ（トランザクション）の中で完了させなければならない。） */
  worktreeStartupRequest?: WorktreeStartupRequest;
  /**
   * Fire SessionEnd(resume) for the outgoing session right before the
   * runtime switch. Only set for mid-session resume; the initial startup
   * resume has no live outgoing session to end.
   */
  // ランタイムを切り替える直前に、それまでのセッションの SessionEnd(resume) を発火させる。
  // 実行途中の再開にだけ設定する。
  // 起動時に再開する場合は終了させる既存のセッションがない。
  endOutgoingSession?: boolean;
  initialSessionTitle?: string;
}

// 【補足】警告ログを出すラッパー。ログ出力自体が例外を投げても握りつぶし、再開処理を止めない。
function logSessionResumeWarning(
  event: string,
  error: unknown,
  ...details: string[]
): void {
  try {
    runLogger.warn(event, error, ...details);
  } catch {
    // Session outcome must not depend on diagnostic logging availability.
    // 診断ログを出せるかどうかが、セッションの結果に影響してはならない。
  }
}

// 【補足】ユーザーへのフィードバック（警告・エラー表示）を出すラッパー。表示に失敗したらログに記録するだけにする。
function emitSessionResumeFeedback(
  severity: 'warning' | 'error',
  message: string,
  error: unknown,
): void {
  try {
    coreEvents.emitFeedback(severity, message, error);
  } catch (feedbackError) {
    logSessionResumeWarning(
      '[session.resume] feedback_failed',
      feedbackError,
      `severity=${severity}`,
      `message=${message}`,
    );
  }
}

// 【補足】UI 履歴に表示されているツール呼び出し（tool_group 内の各ツール）の callId を集める。
// サブエージェントの実行記録を、どのツール呼び出し（task ツールなど）に紐づけるかの判定に使う。
function collectVisibleToolCallIds(
  items: readonly HistoryItemWithoutId[],
): ReadonlySet<string> {
  const visibleToolCallIds = new Set<string>();

  for (const item of items) {
    if (item.type !== 'tool_group') {
      continue;
    }
    for (const tool of item.tools) {
      visibleToolCallIds.add(tool.callId);
    }
  }

  return visibleToolCallIds;
}

// 【補足】次の 2 関数は、ログ用に「種類:件数」の要約文字列（例: "user:3,assistant:5"）を作るだけの補助関数。
function summarizeMessageTypes(messages: readonly Message[]): string {
  const counts = new Map<string, number>();
  for (const message of messages) {
    counts.set(message.type, (counts.get(message.type) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([type, count]) => `${type}:${count}`)
    .join(',');
}

function summarizeHistoryTypes(items: readonly HistoryItemWithoutId[]): string {
  const counts = new Map<string, number>();
  for (const item of items) {
    counts.set(item.type, (counts.get(item.type) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([type, count]) => `${type}:${count}`)
    .join(',');
}

/**
 * Hook to handle session resumption logic.
 * Provides a callback to load history for resume and automatically
 * handles command-line resume on mount.
 */
// セッションの再開を扱うフック。
// 再開用の履歴を読み込むコールバックを提供し、マウント時にはコマンドラインで指定された再開を自動処理する。
export function useSessionResume({
  config,
  historyManager,
  requestTranscriptReplacement,
  isRuntimeReady,
  setQuittingMessages,
  resumedSessionData,
  worktreeStartupRequest,
  isStartupHeld,
  replaceMessages = async () => {},
  refreshContextTokenCount,
  onResumedCustomTitle,
  onProjectResume,
  initialResumeOptions,
  onInitialResumeComplete,
}: UseSessionResumeParams) {
  // 自动 Prompt/队列也会在首轮 effect 中检查此状态，不能等恢复 effect 才封锁输入。
  // 自動送信されるプロンプトやキューも最初の effect でこの状態を確認するため、
  // 再開用の effect が動くのを待ってから入力を止めるのでは遅い。そこで初期値の時点で「再開中」にしておく。
  // 【補足】useState(() => ...) は初期値を関数で渡す書き方（初回描画時に一度だけ評価される）。
  const [isResuming, setIsResuming] = useState(
    () => resumedSessionData !== undefined,
  );
  // 【補足】--resume なしで worktree 指定だけがある起動のとき、その適用が終わるまで true。
  const [isApplyingInitialWorktree, setIsApplyingInitialWorktree] = useState(
    () =>
      worktreeStartupRequest !== undefined && resumedSessionData === undefined,
  );
  const worktreeStartupRequestRef = useRef(worktreeStartupRequest);
  const hasAppliedInitialWorktreeRequest = useRef(false);
  // 【補足】worktree に入れなかった場合に true にし、自動入力（初期プロンプトやキュー）の送信を止める。
  // 意図しないディレクトリでエージェントが動き出すのを防ぐため。ユーザーが新しいプロンプトを送ると resumeAutomaticInput で解除される。
  const [isAutomaticInputBlocked, setIsAutomaticInputBlocked] = useState(false);
  const resumeAutomaticInput = useCallback(() => {
    setIsAutomaticInputBlocked(false);
  }, []);
  // 【補足】起動時の再開でプロジェクトの復元が完了するまで true。成功時に false へ戻す。
  const [isRestoringProject, setIsRestoringProject] = useState(
    () => onInitialResumeComplete !== undefined,
  );
  // 【補足】再開処理の二重実行を防ぐフラグ。state ではなく ref なので、同じ描画内の連続呼び出しでも即座に反映される。
  const resumeInFlightRef = useRef(false);
  // Held in a ref so an inline callback from the caller does not recreate
  // loadHistoryForResume on every render.
  // 呼び出し元が行内でコールバックを作っても、描画ごとに loadHistoryForResume を作り直さないよう参照に保持する。
  const onResumedCustomTitleRef = useRef(onResumedCustomTitle);
  useEffect(() => {
    onResumedCustomTitleRef.current = onResumedCustomTitle;
  }, [onResumedCustomTitle]);

  // 【補足】UI 履歴に、サブエージェント（task ツールなどで起動された子エージェント）の実行記録を結合する。
  // 手順:
  // 1. 履歴に表示されているツール呼び出しの callId を集める。
  // 2. 各サブエージェント記録を、親のツール呼び出し ID（parentToolUseId）ごとにまとめる（表示されていないものは捨てる）。
  // 3. tool_group 内の各ツールに、対応する記録のうち最新のものを attachResumedSubagentTrace で付け足す。
  // これにより、再開後もサブエージェントの進行内容をツール表示の中で確認できる。
  const mergeResumedHistory = useCallback(
    (
      uiHistory: HistoryItemWithoutId[],
      resumedSubagentHistory: ResumedSubagentTrace[],
    ): HistoryItemWithoutId[] => {
      if (resumedSubagentHistory.length === 0) {
        return uiHistory;
      }

      const visibleToolCallIds = collectVisibleToolCallIds(uiHistory);

      const subagentByParentToolUseId = new Map<
        string,
        ResumedSubagentTrace[]
      >();

      for (const trace of resumedSubagentHistory) {
        if (
          !trace.parentToolUseId ||
          !visibleToolCallIds.has(trace.parentToolUseId)
        ) {
          continue;
        }

        const group = subagentByParentToolUseId.get(trace.parentToolUseId);
        if (group) {
          group.push(trace);
        } else {
          subagentByParentToolUseId.set(trace.parentToolUseId, [trace]);
        }
      }

      const merged: HistoryItemWithoutId[] = [];
      for (const item of uiHistory) {
        if (item.type !== 'tool_group') {
          merged.push(item);
          continue;
        }

        const nextTools = item.tools.map((tool) => {
          const matches = subagentByParentToolUseId.get(tool.callId);
          if (!matches) {
            return tool;
          }

          const latestTrace = matches[matches.length - 1];
          return attachResumedSubagentTrace(tool, latestTrace);
        });

        merged.push({
          ...item,
          tools: nextTools,
        });
      }

      return merged;
    },
    [],
  );

  // Use refs to avoid dependency chain that causes infinite loop
  // 無限ループを招く依存関係の連鎖を防ぐため、参照を使う。
  const historyManagerRef = useRef(historyManager);
  const requestTranscriptReplacementRef = useRef(requestTranscriptReplacement);

  useEffect(() => {
    historyManagerRef.current = historyManager;
    requestTranscriptReplacementRef.current = requestTranscriptReplacement;
  });

  // 【補足】再開処理の本体。uiHistory（UI 表示用の履歴）と resumedData（ランタイム用の再開データ）を受け取り、
  // 成功なら true を返す。おおまかな手順:
  // 1. ランタイム未準備、または別の再開が実行中なら即座に false（読み込み枠 resumeAttempt は返却）。
  // 2. 再開先が別プロジェクトなら onProjectResume に丸ごと任せる（必要なら先に SessionEnd フックを発火）。
  // 3. 統計を再開先のメッセージから復元し、必要なら旧セッションの SessionEnd フックを発火する。
  // 4. replaceMessages でランタイム側の会話を差し替える。ここが「戻れない地点（コミット）」で、
  //    以降の失敗は runtimeSwitchCommitted=true として「再開はしたが UI 更新に失敗」と扱う。
  // 5. worktree 要求の適用、モデル等のランタイム設定の復元、コンテキストのトークン数の再計算、タイトル保存。
  // 6. サブエージェント記録を読み込み、UI 履歴を一括で入れ替え、端末の古い表示を消す。
  // 7. 計画ファイルのコピー、worktree 状態の記録を行って true を返す。
  // finally では必ず読み込み枠の解放・二重実行フラグの解除・isResuming の解除を行う。
  const loadHistoryForResume = useCallback(
    async (
      uiHistory: HistoryItemWithoutId[],
      resumedData: SessionResumeData,
      resumeOptions: SessionResumeOptions = {},
    ): Promise<boolean> => {
      if (!isRuntimeReady || resumeInFlightRef.current) {
        resumedData.resumeAttempt?.finish();
        return false;
      }

      resumeInFlightRef.current = true;
      setIsResuming(true);
      let runtimeSwitchCommitted = false;
      try {
        // 【補足】再開先のプロジェクトルートが現在と違う場合（interactiveProjectRuntime.ts の needsProjectRebuild）。
        if (onProjectResume && needsProjectRebuild(config, resumedData)) {
          if (resumeOptions.endOutgoingSession) {
            await config
              .getHookSystem()
              ?.fireSessionEndEvent(SessionEndReason.Resume)
              .catch((error) =>
                logSessionResumeWarning(
                  '[session.resume] outgoing_session_end_failed',
                  error,
                ),
              );
          }
          return await onProjectResume(resumedData, {
            ...resumeOptions,
            worktreeStartupRequest:
              resumeOptions.worktreeStartupRequest ??
              worktreeStartupRequestRef.current,
          });
        }
        const resumeSourceSessionId =
          resumedData.sourceSessionId ?? resumedData.sessionId;
        const outgoingSessionId = config.getSessionId();
        runLogger.log(
          '[session.resume] load.start',
          `outgoing_session=${outgoingSessionId ?? 'none'}`,
          `target_session=${resumedData.sessionId}`,
          `source_session=${resumeSourceSessionId}`,
          `runtime_messages=${resumedData.messages.length}`,
          `runtime_message_types=${summarizeMessageTypes(resumedData.messages) || 'none'}`,
          `ui_history_items=${uiHistory.length}`,
          `ui_history_types=${summarizeHistoryTypes(uiHistory) || 'none'}`,
          `directories=${resumedData.directories?.length ?? 0}`,
          `file_history_snapshots=${resumedData.fileHistorySnapshots?.length ?? 0}`,
          `session_path=${resumedData.sessionPath ?? 'none'}`,
          `transcript_project_root=${resumedData.transcriptProjectRoot ?? 'none'}`,
          `project_root=${config.getProjectRoot()}`,
          `target_dir=${config.getTargetDir()}`,
        );
        // 【補足】トークン使用量などのセッション統計を、再開先のメッセージ履歴から復元する。
        sessionStatsService.hydrateFromMessages(
          resumedData.sessionId,
          resumedData.messages,
        );

        if (resumeOptions.endOutgoingSession) {
          // The outgoing session is about to be replaced. Fire SessionEnd
          // while it is still the active session, mirroring ACP's
          // replaceSession teardown ordering.
          // 現在のセッションを置き換える直前、そのセッションがまだ有効なうちに SessionEnd を発火させる。
          // ACP の replaceSession の終了処理と同じ順序。
          try {
            await config
              .getHookSystem()
              ?.fireSessionEndEvent(SessionEndReason.Resume);
          } catch (err) {
            logSessionResumeWarning(
              '[session.resume] outgoing_session_end_failed',
              err,
            );
          }
        }
        runLogger.log(
          '[session.resume] replace_messages.start',
          `target_session=${resumedData.sessionId}`,
          `runtime_messages=${resumedData.messages.length}`,
        );
        const startupWorktreeRequest = worktreeStartupRequestRef.current;
        const pendingWorktreeRequest =
          resumeOptions.worktreeStartupRequest ?? startupWorktreeRequest;
        // 【補足】`import('...').型名` は、ファイル先頭で import せずにその場で型だけ参照する TypeScript の書き方。
        // replaceMessages に渡すオプション。restoreExistingSession=true で「既存セッションの復元」として扱い、
        // coldResume があれば transcript ファイルから読み直す（コールド再開）。setConfigSessionId=true で
        // Config のセッション ID も再開先に切り替える。
        const replaceOptions: import('./localSession.shared.js').ReplaceMessagesOptions =
          {
            restoreExistingSession: true,
            coldResume: resumedData.resumeAttempt
              ? { attempt: resumedData.resumeAttempt }
              : undefined,
            fileHistorySnapshots: resumedData.fileHistorySnapshots,
            sourceSessionId: resumedData.sourceSessionId,
            // fork transcript 由 ForkSessionService 一次写入快照；TUI resume 只恢复
            // 内存与备份，不再逐条补写。非 fork 仍按 source != target 决定。
            // フォークの transcript には ForkSessionService がスナップショットを一括で書き込み済み。
            // そのため TUI の再開ではメモリ上の状態とバックアップだけを復元し、1 件ずつの書き足しはしない（false）。
            // フォーク以外は undefined のままにし、従来どおり「元 ID と再開先 ID が異なるか」で判断させる。
            persistFileHistoryToTranscript:
              resumedData.forkTranscriptPath === undefined ? undefined : false,
            copyFileHistoryBackups:
              resumedData.forkTranscriptPath === undefined ? undefined : false,
            sessionPath: resumedData.sessionPath,
            setConfigSessionId: true,
            targetWorkspaceDirectories: resumedData.directories,
            transcriptProjectRoot: resumedData.transcriptProjectRoot,
            originalCwd: resumedData.originalCwd,
            worktreeSession: resumedData.worktreeSession,
          };
        // 【補足】transcript の書き込み側（Writer）を取得する途中でファイルのスナップショットが古くなり読み直された場合に、
        // 読み直した内容を resumedData にも反映させるための仕組み。onRefresh を包み、反映（commit）の際に
        // replaceOptions と uiHistory も新しい内容で作り直して、メッセージと表示が同じ版から作られるようにしている。
        const resumeBinding = createSessionResumeWriterBinding(
          resumedData,
          config.getSessionArtifactProjectRoot(),
        );
        if (resumeBinding)
          replaceOptions.resume = {
            ...resumeBinding,
            onRefresh: async (fresh, state) => {
              const commit = await resumeBinding.onRefresh(fresh, state);
              return () => {
                commit();
                replaceOptions.worktreeSession = resumedData.worktreeSession;
                replaceOptions.fileHistorySnapshots =
                  resumedData.fileHistorySnapshots;
                uiHistory = convertMessagesToHistoryFormats(
                  resumedData.messages,
                ).uiHistory;
              };
            },
          };
        await replaceMessages(
          resumedData.messages,
          resumedData.sessionId,
          replaceOptions,
        );
        runtimeSwitchCommitted = true;
        // 显式启动请求还可能进入另一个 checkout，先保留 Restore 推导的子目录。
        // 明示的な起動要求（worktree 指定）によって別のチェックアウトへ移る可能性があるので、
        // その前に、復元処理（Restore）が導いた worktree 設定を控えておく（後で worktree 状態の記録に使う）。
        const restoredWorktreeSettings = config.getWorktreeSettings();
        onResumedCustomTitleRef.current?.(
          resumedData.customTitle,
          resumedData.sessionId,
        );
        runLogger.log(
          '[session.resume] replace_messages.done',
          `target_session=${resumedData.sessionId}`,
        );
        // 【補足】worktree 要求があれば適用する。失敗しても再開自体は成功扱いにし、自動入力だけを止めて警告を出す。
        // 起動時の要求を使い切ったら ref を空にして、次の再開で二重に適用しないようにする。
        if (pendingWorktreeRequest) {
          try {
            await applyWorktreeStartupRequest(config, pendingWorktreeRequest);
            setIsAutomaticInputBlocked(false);
          } catch (error) {
            setIsAutomaticInputBlocked(true);
            logSessionResumeWarning(
              '[session.resume] requested_worktree_failed',
              error,
              `target_session=${resumedData.sessionId}`,
            );
            emitSessionResumeFeedback(
              'warning',
              WORKTREE_STARTUP_FAILURE_MESSAGE,
              error,
            );
          } finally {
            if (pendingWorktreeRequest === startupWorktreeRequest) {
              worktreeStartupRequestRef.current = undefined;
            }
          }
        }
        // 【補足】再開先で使っていたモデル・推論強度（reasoning effort）などを復元し（utils/resumeModel.ts）、
        // 直前のプロンプトのトークン数を 0 に戻してから、復元後の内容でコンテキストのトークン数を数え直す。
        await restoreRuntimeConfigFromResumeData(config, resumedData);
        sessionStatsService.setLastPromptTokenCount(0);
        try {
          await refreshContextTokenCount();
        } catch (error) {
          logSessionResumeWarning(
            '[session.resume] context_count_refresh_failed',
            error,
            `target_session=${resumedData.sessionId}`,
          );
        }
        if (resumeOptions.initialSessionTitle) {
          await config.persistSessionTitle(
            resumeOptions.initialSessionTitle,
          );
        }

        // 【補足】サブエージェントの記録を読み込む。読み込みに失敗しても空配列として続行する（.catch で [] を返す）。
        // 元 ID と再開先 ID が同じなら現在の transcript パス、フォークなら元セッションのパスから読む。
        const resumedSubagentHistory = await loadResumedSubagentHistory(
          resumedData.worktreeSession?.originalCwd ??
            resumedData.transcriptProjectRoot ??
            config.getSessionArtifactProjectRoot(),
          resumeSourceSessionId,
          resumeSourceSessionId === resumedData.sessionId
            ? config.getActiveSessionTranscriptPath()
            : resumedData.sourceSessionPath,
        ).catch(() => [] as ResumedSubagentTrace[]);

        // Load the resumed state into the UI and runtime message chain.
        // 再開する状態を UI とランタイムのメッセージ列に読み込む。
        setQuittingMessages(null);
        // Bulk-load in one state update: a long resumed session can carry
        // 1000+ history items, and per-item addItem() calls would schedule
        // that many state updates (each copying the growing history array),
        // driving the CPU spike users see while a big session resumes.
        // 一度の状態更新でまとめて読み込む。
        // 長いセッションでは履歴が 1,000 件を超える場合があり、個別に addItem() を呼ぶと同じ回数の状態更新が予約される。
        // 毎回、伸びていく履歴配列をコピーするため、大きなセッションを再開したときの CPU 使用率の急上昇につながる。
        historyManagerRef.current.loadHistoryItems(
          mergeResumedHistory(uiHistory, resumedSubagentHistory),
        );
        runLogger.log(
          '[session.resume] ui_history.loaded',
          `target_session=${resumedData.sessionId}`,
          `ui_history_items=${uiHistory.length}`,
          `subagent_traces=${resumedSubagentHistory.length}`,
        );
        // Resume replaces the active session identity. Clear the old native
        // transcript so scrollback cannot mix rows from two different sessions.
        // 再開によって有効なセッションの識別子が変わる。
        // スクロール履歴に二つのセッションの行が混在しないよう、古い端末の記録を消す。
        requestTranscriptReplacementRef.current();

        // Copy the plan file from the resumed session into the current session
        // so the model has access to the previously approved plan without re-reading.
        // 再開したセッションの計画ファイルを現在のセッションにコピーし、モデルが読み直さずに以前承認された計画を参照できるようにする。
        const plansDir = config.storage.getPlansDir();
        const currentSessionId = config.getSessionId();
        await config.planStateManager
          .copyPlanForResume(
            resumedData.messages,
            resumeSourceSessionId,
            currentSessionId,
            plansDir,
          )
          .catch(() => {
            // Non-fatal — plan copy failure should not block session resume.
            // 計画をコピーできなくても致命的なエラーにせず、セッションの再開を続ける。
          });

        // 【補足】復元時点と現在の worktree 設定を、セッション成果物の worktree 状態として Config に記録する。
        // 後で終了時の後始末やセッション一覧の表示に使われる。transcriptReadState は再開時だけの一時データなので削除する。
        const currentWorktreeSettings = config.getWorktreeSettings();
        config.setSessionArtifactWorktreeStates(
          getResumeArtifactWorktreeStates(resumedData, [
            restoredWorktreeSettings
              ? toTranscriptWorktreeSession(
                  restoredWorktreeSettings,
                  resumedData.sessionId,
                )
              : undefined,
            currentWorktreeSettings
              ? toTranscriptWorktreeSession(
                  currentWorktreeSettings,
                  config.getSessionId(),
                )
              : undefined,
          ]),
        );
        delete resumedData.transcriptReadState;
        runLogger.log(
          '[session.resume] load.done',
          `target_session=${resumedData.sessionId}`,
          `current_session=${config.getSessionId()}`,
        );
        return true;
      } catch (error) {
        // 【補足】ランタイムの切り替え（replaceMessages）が済んだ後の失敗は、セッション自体は切り替わっているので
        // true（成功）を返し、警告だけ表示する。false を返すと呼び出し側がフォークを削除するなど、状態が食い違ってしまう。
        if (runtimeSwitchCommitted) {
          logSessionResumeWarning(
            '[session.resume] post_commit_refresh_failed',
            error,
            `target_session=${resumedData.sessionId}`,
            `current_session=${config.getSessionId()}`,
          );
          emitSessionResumeFeedback(
            'warning',
            'The session resumed, but the interface could not finish refreshing.',
            error,
          );
          return true;
        }
        logSessionResumeWarning(
          '[session.resume] load.failed',
          error,
          `target_session=${resumedData.sessionId}`,
          `current_session=${config.getSessionId()}`,
        );
        emitSessionResumeFeedback(
          'error',
          'Failed to resume session. Please try again.',
          error,
        );
        return false;
      } finally {
        resumedData.resumeAttempt?.finish();
        resumeInFlightRef.current = false;
        setIsResuming(false);
      }
    },
    [
      config,
      isRuntimeReady,
      mergeResumedHistory,
      replaceMessages,
      refreshContextTokenCount,
      setQuittingMessages,
      onProjectResume,
    ],
  );

  // Handle interactive resume from the command line (-r/--resume without -p/--prompt-interactive).
  // Only once startup is no longer held and the client is initialized, though.
  // -p/--prompt-interactive を伴わない -r/--resume による対話的な再開を扱う。
  // 起動の待機が解除され、クライアントが初期化されてから実行する。
  // 【補足】起動時の --resume を一度だけ処理するためのフラグ。effect は依存値が変わるたびに再実行されるので、
  // これがないと同じセッションを何度も読み込んでしまう。
  const hasLoadedResumedSession = useRef(false);
  useEffect(() => {
    if (
      resumedSessionData &&
      !isStartupHeld &&
      isRuntimeReady &&
      !hasLoadedResumedSession.current
    ) {
      hasLoadedResumedSession.current = true;
      const historyData = convertMessagesToHistoryFormats(
        resumedSessionData.messages,
      );
      void loadHistoryForResume(historyData.uiHistory, resumedSessionData, {
        ...initialResumeOptions,
        endOutgoingSession: false,
      }).then(async (success) => {
        await onInitialResumeComplete?.(success);
        if (success) setIsRestoringProject(false);
      });
    }
  }, [
    resumedSessionData,
    isStartupHeld,
    isRuntimeReady,
    loadHistoryForResume,
    initialResumeOptions,
    onInitialResumeComplete,
  ]);

  // 【補足】--resume なしで worktree 指定だけがある起動のときの処理。
  // 空のメッセージで新規セッションの Writer を作ってから worktree に切り替える。失敗したら自動入力を止めて警告する。
  // `void (async () => { ... })()` は、useEffect 内で async 処理を走らせるための即時実行関数
  // （useEffect のコールバック自体は async にできないため）。
  useEffect(() => {
    const pendingWorktreeRequest = worktreeStartupRequestRef.current;
    if (
      resumedSessionData ||
      !pendingWorktreeRequest ||
      !isRuntimeReady ||
      isStartupHeld ||
      hasAppliedInitialWorktreeRequest.current
    ) {
      return;
    }
    hasAppliedInitialWorktreeRequest.current = true;

    void (async () => {
      try {
        // 先由编排器创建稳定归属的 Writer，再切换到 Worktree 运行根。
        // まず制御側（オーケストレーター）で所有者が確定した Writer を作り、その後で worktree の実行ルートへ切り替える。
        await replaceMessages([], config.getSessionId(), {
          restoreExistingSession: false,
        });
        await applyWorktreeStartupRequest(config, pendingWorktreeRequest);
      } catch (error) {
        setIsAutomaticInputBlocked(true);
        runLogger.warn(
          '[session.startup] requested_worktree_failed',
          error,
          `session=${config.getSessionId()}`,
        );
        emitSessionResumeFeedback(
          'warning',
          WORKTREE_STARTUP_FAILURE_MESSAGE,
          error,
        );
      } finally {
        worktreeStartupRequestRef.current = undefined;
        setIsApplyingInitialWorktree(false);
      }
    })();
  }, [
    config,
    isStartupHeld,
    isRuntimeReady,
    replaceMessages,
    resumedSessionData,
  ]);

  // 【補足】isResuming は「再開・初期 worktree 適用・プロジェクト復元のいずれかが進行中」を表し、
  // 呼び出し側（AppContainer.tsx）はこれが true の間、入力欄やキュー処理を止める。
  return {
    loadHistoryForResume,
    isResuming: isResuming || isApplyingInitialWorktree || isRestoringProject,
    isAutomaticInputBlocked,
    resumeAutomaticInput,
  };
}
