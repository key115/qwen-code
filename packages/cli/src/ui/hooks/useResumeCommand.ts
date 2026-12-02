/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useCallback } from 'react';
import type { WorkflowModeSnapshot } from '@qwen-code/qwen-code-core/core/workflow-mode.js';
import { getInteractiveModSession } from '../../services/interactive-mod-session.js';
import {
  SessionService,
  buildSessionRecoveryPlan,
  type Config,
  type ResumedSessionData,
  type SessionListItem,
} from '@qwen-code/qwen-code-core';
import {
  buildResumedHistoryItems,
  applyCollapsePolicyAndSummary,
  computeResumedPromptCountSeed,
  computeResumedUserTurnCount,
} from '../utils/resumeHistoryUtils.js';
import type { UseHistoryManagerReturn } from './useHistoryManager.js';
import { MessageType, type HistoryItemWithoutId } from '../types.js';
import {
  hasBlockingBackgroundWork,
  buildBackgroundWorkBlockedMessage,
  resetBackgroundStateForSessionSwitch,
} from '../utils/backgroundWorkUtils.js';
import type { LoadedSettings } from '../../config/settings.js';
import { waitForGoalRuntime } from '../utils/goal-runtime.js';
import { flushRunUsageOnSessionSwap } from '../../utils/usage-persistence.js';

// 【補足】このファイルの役割: /resume コマンド（過去セッションの再開）の UI 側処理をまとめた
// React フック useResumeCommand を提供する。
// - 呼び出し元: packages/cli/src/ui/AppContainer.tsx（useResumeCommand({...})）。
//   セッション選択ダイアログ（SessionPicker）の onSelect から handleResume が呼ばれる。
// - handleResume の大まかな流れ:
//   1. バックグラウンド作業が実行中なら拒否（エラーメッセージを履歴に追加）。
//   2. テレメトリ（使用量計測）の切り替えトランザクションを開始（beginTelemetrySwap）。
//      同時に別の /resume や /branch が進行中なら拒否する。
//   3. SessionService でディスク上の JSONL からセッションを読み込み、UI 用の履歴項目を組み立てる。
//   4. core（Config / LLM クライアント）を新セッションへ切り替え → UI を切り替え、の順で実行。
//   5. 途中で失敗した場合、core だけ切り替わっていれば旧セッションへロールバックする。
// - 同様の処理を OpenTUI 版では packages/cli/src/ui/opentui/session-switch.ts が持つ。

// 【補足】フックの引数。historyManager は Pick<> で必要な 3 メソッドだけに依存を絞っている。
// startNewSession / seedPromptCount は UI 側（AppContainer）のセッション ID・プロンプト数を
// 更新するコールバック。clearPendingState / setSessionName / remount は任意（`?`）。
export interface UseResumeCommandOptions {
  config: Config | null;
  settings: LoadedSettings;
  historyManager: Pick<
    UseHistoryManagerReturn,
    'addItem' | 'clearItems' | 'loadHistory'
  >;
  /**
   * Optional override for history replacement. AppContainer passes a
   * latch-reconciling wrapper here so same-id resume (which changes no
   * sessionId the re-arm effect could observe) still reconciles the
   * context-files announcement latch. Defaults to historyManager.loadHistory.
   *
   * 日本語
   * 履歴の置き換え処理の任意の差し替え。AppContainer はここに、ラッチ（一度きりのフラグ）を
   * 整合させるラッパーを渡す。これにより、同じ ID のセッションを再開する場合（再設定用の effect が
   * 観測できる sessionId の変化が起きない）でも、コンテキストファイル読み込み告知のラッチが整合する。
   * 既定値は historyManager.loadHistory。
   */
  loadHistory?: UseHistoryManagerReturn['loadHistory'];
  startNewSession: (sessionId: string) => void;
  seedPromptCount: (count: number, userPromptCountSeed?: number) => void;
  clearPendingState?: () => void;
  setSessionName?: (name: string | null) => void;
  remount?: () => void;
}

export interface UseResumeCommandResult {
  isResumeDialogOpen: boolean;
  /** Pre-filtered sessions for the picker (when multiple title matches). （ピッカー用に事前に絞り込んだセッション（タイトルが複数一致したとき）。） */
  resumeMatchedSessions: SessionListItem[] | undefined;
  openResumeDialog: (matchedSessions?: SessionListItem[]) => void;
  closeResumeDialog: () => void;
  /**
   * Async — the implementation awaits SessionService and SessionStart hooks.
   * Callers that need to chain post-resume work should `await` it; pure
   * fire-and-forget callers (the resume dialog's `onSelect`) can ignore the
   * promise.
   *
   * 日本語
   * 非同期 — 実装は SessionService と SessionStart フックを await する。再開後の処理を
   * 続けて行いたい呼び出し側は `await` すべき。投げっぱなし（fire-and-forget）の呼び出し側
   * （再開ダイアログの `onSelect`）は Promise を無視してよい。
   */
  handleResume: (sessionId: string) => Promise<void>;
}

// 【補足】バックグラウンドタスク実行中に別セッションへ切り替えようとしたときのエラー文言。
// ファイル末尾で export され、テストなどから参照される。
const BACKGROUND_WORK_SWITCH_BLOCKED_MESSAGE =
  "Stop the current session's running background tasks before resuming another session.";

export function useResumeCommand(
  options: UseResumeCommandOptions,
): UseResumeCommandResult {
  const [isResumeDialogOpen, setIsResumeDialogOpen] = useState(false);
  const [resumeMatchedSessions, setResumeMatchedSessions] = useState<
    SessionListItem[] | undefined
  >();

  // 【補足】ダイアログを開く。matchedSessions を渡すと（/resume <title> で複数一致した場合）
  // その候補だけをピッカーに表示する。
  const openResumeDialog = useCallback(
    (matchedSessions?: SessionListItem[]) => {
      setResumeMatchedSessions(matchedSessions);
      setIsResumeDialogOpen(true);
    },
    [],
  );

  const closeResumeDialog = useCallback(() => {
    setIsResumeDialogOpen(false);
    setResumeMatchedSessions(undefined);
  }, []);

  const {
    config,
    settings,
    historyManager,
    loadHistory: loadHistoryOverride,
    startNewSession,
    seedPromptCount,
    clearPendingState,
    setSessionName,
    remount,
  } = options;

  const { addItem, clearItems } = historyManager;
  const loadHistory = loadHistoryOverride ?? historyManager.loadHistory;
  // 【補足】指定 ID のセッションを再開する本体。成功・失敗とも例外は外に投げず、
  // 失敗時は履歴にエラーメッセージを追加する。
  const handleResume = useCallback(
    async (sessionId: string) => {
      if (!config) {
        return;
      }

      // 【補足】実行中のバックグラウンドエージェント/シェル等があると、それらは現セッションに
      // 紐づいているため切り替えを拒否する（../utils/backgroundWorkUtils.ts）。
      if (hasBlockingBackgroundWork(config)) {
        const blockedMessage: HistoryItemWithoutId = {
          type: MessageType.ERROR,
          text: buildBackgroundWorkBlockedMessage(
            config,
            BACKGROUND_WORK_SWITCH_BLOCKED_MESSAGE,
          ),
        };
        addItem(blockedMessage, Date.now());
        closeResumeDialog();
        return;
      }

      // Close dialog immediately to prevent input capture during async operations.
      // 非同期処理の間にダイアログが入力を奪わないよう、すぐにダイアログを閉じる。
      closeResumeDialog();

      // Open the telemetry swap transaction BEFORE touching the outgoing
      // session. Opening takes the session-switch latch and captures the
      // outgoing session for the undo snapshot; see the lifetime contract
      // in beginTelemetrySwap's JSDoc in core client.ts (#9833, #9844).
      // A false return means another /resume or /branch already holds the
      // single swap slot — reject instead of entangling; the in-flight swap
      // settles the slot itself. Opening before the outgoing-session
      // capture and the incoming loadSession await also means a failure of
      // that pre-swap work can never settle a transaction this attempt did
      // not open.
      //
      // 日本語
      // 出ていく（現在の）セッションに触れる *前に*、テレメトリの切り替えトランザクションを開始する。
      // 開始時にセッション切り替えのラッチを取得し、取り消し用スナップショットのために現在のセッションを
      // 記録する。寿命に関する契約は core の client.ts にある beginTelemetrySwap の JSDoc を参照
      // （#9833, #9844）。false が返った場合は、別の /resume や /branch がすでに唯一の切り替え枠を
      // 持っている — 絡み合わせずに拒否する。進行中の切り替えが自分で枠を解放する。
      // 現セッションの記録や新セッションの loadSession の await より前に開始しておくことで、
      // 切り替え前の処理が失敗しても、この試行が開始していないトランザクションを確定させてしまう
      // ことは決してない。
      // 【補足】`?.()` はメソッドが存在しなければ呼ばずに undefined を返す。LLM クライアントが
      // テレメトリ切り替えに対応していない場合は `?? true` で「開始できた」とみなす。
      let swapOpened = false;
      const telemetrySwapOpened =
        config.getLlmClient()?.beginTelemetrySwap?.() ?? true;
      if (!telemetrySwapOpened) {
        addItem(
          {
            type: MessageType.ERROR,
            text: 'A session switch is already in progress. Try again in a moment.',
          } as HistoryItemWithoutId,
          Date.now(),
        );
        return;
      }
      swapOpened = true;

      // Capture the outgoing session under the latch: before this point a
      // concurrent picker swap could still roll back and change the session
      // the user is on, and rolling back against that stale id would land
      // on a session the UI never shows (#9844).
      // ラッチ取得後に、出ていくセッションを記録する: この時点より前だと、並行するピッカーの
      // 切り替えがまだロールバックしてユーザーのいるセッションを変える可能性があり、その古い ID に
      // 対してロールバックすると UI が一度も表示しないセッションに着地してしまう（#9844）。
      // 【補足】以下のフラグは catch 節でどこまで進んだかを判定し、ロールバック範囲を決めるために使う。
      // - coreSwapped: core 側（Config）が新セッションに切り替わった
      // - uiSwapped: UI 側も切り替わった（コミット済み）
      // - toolsInvalidated: mod セッションのツール一覧を無効化した（失敗時に復元が必要）
      const oldSessionId = config.getSessionId();
      let oldWorkflowMode: WorkflowModeSnapshot | undefined;
      let coreSwapped = false;
      let uiSwapped = false;
      let toolsInvalidated = false;
      let recoveredBackgroundAgentsNotice: string | null = null;

      try {
        oldWorkflowMode = await config.captureWorkflowModeState?.();
        const cwd = config.getTargetDir();
        const sessionService = new SessionService(cwd, {
          worktreeRoot: config.getWorktreeRoot?.(),
        });
        // 【補足】再開対象が managed 実行エンジンのセッション（トランスクリプトが managed 形式）なら
        // 従来（legacy）エンジンでは実行できないので例外を投げる（→ catch 節でエラー表示）。
        sessionService.assertLegacySessionExecution(sessionId);
        const sessionData = await sessionService.loadSession(sessionId);

        if (!sessionData) {
          // Close the transaction this attempt opened; nothing was replayed.
          // Forgetting this would leave the single slot occupied and every
          // later swap rejected (#9844).
          // この試行が開始したトランザクションを閉じる。何も再生（replay）していない。
          // これを忘れると唯一の枠が占有されたままになり、以後の切り替えがすべて拒否される（#9844）。
          config.getLlmClient()?.commitTelemetrySwap?.();
          return;
        }

        // Restore session name tag from custom title.
        // カスタムタイトルからセッション名タグを復元する。
        const customTitle = sessionService.getSessionTitle(sessionId);

        // Build UI history items.
        // UI 用の履歴項目を組み立てる。
        // 【補足】recoveryPlan: 会話記録に欠損（historyGaps）があるかなどを判定した復旧計画。
        // 'clean' / 'degraded_history' 以外で visibleNotice があれば、履歴末尾に INFO として告知を追加する。
        // collapseOnResume 設定が有効なら古い履歴を折りたたみ、プレビュー件数だけ残す。
        const recoveryPlan = buildSessionRecoveryPlan({
          sessionId,
          conversation: sessionData.conversation,
          historyGaps: sessionData.historyGaps,
        });
        const rawItems = buildResumedHistoryItems(sessionData, config);
        const collapseOnResume =
          settings.merged.ui?.history?.collapseOnResume ?? false;
        const collapsePreviewCount =
          settings.merged.ui?.history?.collapsePreviewCount ?? 0;

        const uiHistoryItems = applyCollapsePolicyAndSummary(
          rawItems,
          collapseOnResume,
          collapsePreviewCount,
        );
        if (
          recoveryPlan.kind !== 'clean' &&
          recoveryPlan.kind !== 'degraded_history' &&
          recoveryPlan.visibleNotice
        ) {
          const nextId = (uiHistoryItems.at(-1)?.id ?? 0) + 1;
          uiHistoryItems.push({
            id: nextId,
            type: MessageType.INFO,
            text: recoveryPlan.visibleNotice,
          });
        }

        // 1. Swap core first. Matches useBranchCommand's core-before-UI
        //    pattern: if anything fails between core swap and UI swap,
        //    the catch block rolls core back to the old session so the
        //    user is not stranded with a half-live client. The transaction
        //    opened above covers the initialize() replay (#9833; see
        //    beginTelemetrySwap's JSDoc in core client.ts).
        // 1. まず core を切り替える。useBranchCommand の「core を UI より先に」のパターンに合わせている:
        //    core の切り替えと UI の切り替えの間で何かが失敗したら、catch 節が core を旧セッションに
        //    戻すので、ユーザーが中途半端に生きたクライアントに取り残されることはない。上で開始した
        //    トランザクションは initialize() による再生もカバーする（#9833。core の client.ts の
        //    beginTelemetrySwap の JSDoc 参照）。
        resetBackgroundStateForSessionSwitch(config);
        const modSession = getInteractiveModSession(config);
        modSession?.invalidateTools();
        toolsInvalidated = modSession !== undefined;
        config.startNewSession(sessionId, sessionData);
        coreSwapped = true;
        await waitForGoalRuntime(config);
        // Rebuild turn boundary tracking so rewind works within resumed sessions.
        // 再開したセッション内でも巻き戻し（rewind）が機能するよう、ターン境界の追跡を再構築する。
        config
          .getChatRecordingService()
          ?.rebuildTurnBoundaries(sessionData.conversation.messages);
        await config.getLlmClient()?.initialize?.();

        // 【補足】再開したセッションで一時停止中だったバックグラウンドエージェントをディスクから
        // 読み戻し、1 件以上あれば後で履歴に告知を出す。
        const recovered = await config.loadPausedBackgroundAgents(sessionId);
        if (recovered.length > 0) {
          recoveredBackgroundAgentsNotice = config
            .getBackgroundAgentResumeService()
            .buildRecoveredBackgroundAgentsNotice(recovered.length);
        }

        // 2. Swap UI. Once this commits, rolling core back is unsafe —
        //    it would leave UI on the resumed session but recorder writing
        //    into the old JSONL (split-brain). The commit point is the
        //    stats-provider re-key itself: from here on a failure must not
        //    roll core back OR undo the telemetry replay — the re-keyed
        //    display would read the abandoned session's dropped bucket as
        //    zeros, and core would be split-brained against the UI key.
        //    The remaining steps (name, history items, notice) are display
        //    state for a swap that has already committed.
        // 2. UI を切り替える。これが確定したら core をロールバックするのは危険 — UI は再開した
        //    セッションにいるのに記録係（recorder）は古い JSONL に書き込む状態（スプリットブレイン）に
        //    なる。確定点は統計プロバイダーのキー付け替えそのもの: ここから先の失敗では core を
        //    ロールバックしてもテレメトリの再生を取り消してもいけない — キーを付け替えた表示は放棄された
        //    セッションの破棄済みバケットをゼロとして読んでしまい、core は UI のキーとスプリットブレインになる。
        //    残りの手順（名前、履歴項目、告知）は、すでに確定した切り替えのための表示状態にすぎない。
        startNewSession(sessionId);
        // startNewSession resets the counter, so seed afterward.
        // startNewSession がカウンターをリセットするので、その後で初期値を設定する。
        seedPromptCount(
          computeResumedPromptCountSeed(
            sessionData.conversation.messages,
            sessionId,
          ),
          computeResumedUserTurnCount(sessionData.conversation.messages),
        );
        uiSwapped = true;
        flushRunUsageOnSessionSwap(config, oldSessionId);
        config.getLlmClient()?.commitTelemetrySwap?.();
        await getInteractiveModSession(config)?.syncSession('resume');
        setSessionName?.(customTitle ?? null);
        clearPendingState?.();
        clearItems();
        loadHistory(uiHistoryItems, sessionId);
        if (recoveredBackgroundAgentsNotice) {
          addItem(
            {
              type: MessageType.INFO,
              text: recoveredBackgroundAgentsNotice,
            },
            Date.now(),
          );
        }

        // SessionStart hook is handled during chat initialization so its
        // additionalContext can be injected into the resumed model context.
        // SessionStart フックはチャット初期化中に処理されるので、その additionalContext は
        // 再開したモデルのコンテキストに注入できる。

        // Refresh terminal UI.
        // 端末 UI を再描画する。
        remount?.();
      } catch (error) {
        if (coreSwapped && !uiSwapped) {
          // Core switched to the resumed session but UI hasn't swapped
          // yet — put core back on the old session, otherwise the
          // recorder would keep writing new user messages into the
          // orphaned session JSONL while UI still shows the old session.
          // core は再開先のセッションに切り替わったが UI はまだ切り替わっていない — core を旧セッションに
          // 戻す。そうしないと、UI は旧セッションを表示しているのに、記録係は新しいユーザーメッセージを
          // 孤立したセッションの JSONL に書き続けてしまう。
          try {
            resetBackgroundStateForSessionSwitch(config);
            // Best-effort snapshot of the old session's persisted state so
            // the re-initialize below re-hydrates the chat history from its
            // replay branch. undefined still rolls back sessionId +
            // recorder (the load-bearing invariant); the re-initialize then
            // starts an empty chat on the old session — still safer than
            // leaving the client on the abandoned session's replayed
            // history.
            // 下の再初期化が再生（replay）分岐からチャット履歴を復元できるよう、旧セッションの
            // 永続化済み状態をベストエフォートで取得する。undefined でも sessionId と記録係は
            // ロールバックされる（これが要となる不変条件）。その場合、再初期化は旧セッション上で
            // 空のチャットを開始する — それでも、放棄したセッションの再生済み履歴にクライアントを
            // 残すよりは安全である。
            let prevSessionData: ResumedSessionData | undefined;
            try {
              prevSessionData = await new SessionService(
                config.getTargetDir(),
                { worktreeRoot: config.getWorktreeRoot?.() },
              ).loadSession(oldSessionId);
            } catch {
              // Best-effort — see above.
              // ベストエフォート — 上記参照。
            }
            getInteractiveModSession(config)?.invalidateTools();
            config.startNewSession(oldSessionId, prevSessionData);
            if (oldWorkflowMode)
              config.restoreWorkflowModeState(oldWorkflowMode);
            // Re-hydrate the client against the restored session, mirroring
            // /branch's rollback: without it the client's chat stays on the
            // abandoned session's replayed history, and the abort below
            // clears initializedSessionId (it names the abandoned session) —
            // a same-session /resume of the old session would then skip
            // initialize()'s early return, whose replay wipes the old
            // session's live bucket (skill invocations are never persisted)
            // and re-adds its stored telemetry on top of the aggregate that
            // already contains it (#9844 review). Best-effort: if this
            // throws too, sessionId + recorder are still back on the old
            // session, which is the load-bearing invariant.
            // /branch のロールバックと同様に、復元したセッションに対してクライアントを再水和
            // （re-hydrate）する: これがないとクライアントのチャットは放棄したセッションの再生済み履歴に
            // 残り、下の abort が initializedSessionId（放棄したセッションを指している）を消去する —
            // すると旧セッションへの同一セッション /resume が initialize() の早期 return を素通りし、
            // その再生が旧セッションの生きたバケットを消し（スキル呼び出しは永続化されない）、
            // 既に含んでいる集計の上に保存済みテレメトリを二重に加算してしまう（#9844 のレビュー）。
            // ベストエフォート: これも失敗しても sessionId と記録係は旧セッションに戻っており、
            // それが要となる不変条件である。
            await config.getLlmClient()?.initialize?.();
            // The forward path cleared the old session's in-memory
            // background agents (resetBackgroundStateForSessionSwitch above,
            // ~L158) before swapping core. After rolling core back to the old
            // session, reload them so `list_agents` reflects the old session's
            // still-on-disk sidecars again; otherwise the user lands back on
            // the old session with an empty roster until the next process
            // start or successful /resume. Best-effort — the guard inside
            // loadPausedBackgroundAgents requires the session to already be
            // current, which the startNewSession above satisfies.
            // 順方向の処理は、core を切り替える前に旧セッションのメモリ上のバックグラウンド
            // エージェントを消去した（上の resetBackgroundStateForSessionSwitch、~L158）。core を
            // 旧セッションに戻した後、それらを再読み込みして `list_agents` が旧セッションのディスク上に
            // 残っているサイドカーを再び反映するようにする。そうしないと、ユーザーは次のプロセス起動か
            // /resume の成功まで、空の名簿のまま旧セッションに戻ることになる。ベストエフォート —
            // loadPausedBackgroundAgents 内のガードはそのセッションがすでに現在のセッションであることを
            // 要求するが、上の startNewSession がそれを満たす。
            // 【注意: 実装との差異】「~L158」は古い行番号。現在のファイルでは
            // resetBackgroundStateForSessionSwitch の順方向呼び出しは handleResume 内の
            // 「1. Swap core first」直後（コメント追加前の基準コミットで 222 行目付近）にある。
            await config
              .loadPausedBackgroundAgents(oldSessionId)
              .catch(() => {});
          } catch (rollbackErr) {
            config
              .getDebugLogger()
              .warn(
                `Rollback after failed /resume init failed: ${rollbackErr}`,
              );
          }
          // Core is back on the old session: put the usage aggregate (and
          // the two affected session buckets) back to pre-swap state,
          // dropping the abandoned session's replayed history. Must run
          // AFTER the rollback's re-initialize above — that re-initialize
          // replays the old session's history on top of the abandoned
          // session's replay, and restore overwrites rather than subtracts,
          // so the final state is exactly pre-swap (#9833).
          // core は旧セッションに戻った: 使用量の集計（と影響を受けた 2 つのセッションのバケット）を
          // 切り替え前の状態に戻し、放棄したセッションの再生済み履歴を捨てる。上のロールバック中の
          // 再初期化より *後* に実行する必要がある — その再初期化は放棄したセッションの再生の上に
          // 旧セッションの履歴を再生し、restore は差し引きではなく上書きするので、最終状態が
          // 正確に切り替え前になる（#9833）。
          // 【補足】ツールの無効化を行っていて、かつ実際に旧セッションへ戻れている場合だけツールを復元する。
          if (toolsInvalidated && config.getSessionId() === oldSessionId) {
            await getInteractiveModSession(config)?.restoreTools();
          }
          config.getLlmClient()?.abortTelemetrySwap?.();
        } else if (swapOpened) {
          // Either the core swap never happened (nothing was replayed — the
          // transaction is unarmed) or the UI already committed (the replay
          // belongs to the session the user is on): close THIS attempt's
          // transaction without restoring. Never settle a transaction this
          // attempt did not open — the shared slot may hold a different
          // in-flight swap (#9844). See beginTelemetrySwap's JSDoc in core
          // client.ts.
          // core の切り替えが起きなかった（何も再生されていない — トランザクションは未武装）か、
          // UI がすでに確定した（再生はユーザーのいるセッションのもの）かのどちらか: 復元せずに
          // *この* 試行のトランザクションを閉じる。この試行が開始していないトランザクションを決して
          // 確定させないこと — 共有の枠は別の進行中の切り替えを保持しているかもしれない（#9844）。
          // core の client.ts の beginTelemetrySwap の JSDoc を参照。
          if (
            toolsInvalidated &&
            !uiSwapped &&
            config.getSessionId() === oldSessionId
          ) {
            await getInteractiveModSession(config)?.restoreTools();
          }
          config.getLlmClient()?.commitTelemetrySwap?.();
        }
        addItem(
          {
            type: MessageType.ERROR,
            text: `Failed to resume session: ${error instanceof Error ? error.message : String(error)}`,
          } as HistoryItemWithoutId,
          Date.now(),
        );
        closeResumeDialog();
        remount?.();
      }
    },
    [
      closeResumeDialog,
      config,
      addItem,
      clearItems,
      loadHistory,
      startNewSession,
      seedPromptCount,
      clearPendingState,
      setSessionName,
      remount,
      settings.merged.ui?.history?.collapseOnResume,
      settings.merged.ui?.history?.collapsePreviewCount,
    ],
  );

  return {
    isResumeDialogOpen,
    resumeMatchedSessions,
    openResumeDialog,
    closeResumeDialog,
    handleResume,
  };
}

export { BACKGROUND_WORK_SWITCH_BLOCKED_MESSAGE };
