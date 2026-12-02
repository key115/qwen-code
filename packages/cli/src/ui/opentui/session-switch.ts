/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Real session switch operations for the OpenTUI backend (audit 01 G-5,
 * 05 G-04/G-10): `/resume <id|title>` and `/branch`. These reproduce the ink
 * hooks (`useResumeCommand` / `useBranchCommand`) against the OpenTUI host:
 * the SAME core-before-UI swap order, the SAME rollback semantics (a failure
 * between the core swap and the UI swap puts the core back on the previous
 * session), and the SAME persisted-state steps (turn-boundary rebuild,
 * branch-title computation, background-agent recovery).
 *
 * The one renderer-specific seam: ink replays the resumed transcript through
 * `buildResumedHistoryItems` into its own history; the OpenTUI transcript is
 * the neutral streaming model, so the visible replay additionally flows
 * through `projectHistoryToStreamEvents` from the same canonical items as a
 * single commit. Those exact source IDs also load into the command host.
 *
 * 日本語
 * OpenTUI バックエンド用の実際のセッション切り替え操作（監査 01 G-5、05 G-04/G-10）:
 * `/resume <id|タイトル>` と `/branch`。これらは ink のフック（`useResumeCommand` / `useBranchCommand`）を
 * OpenTUI のホストに対して再現する。すなわち、同じ「core を先、UI を後」に切り替える順序、同じロールバックの
 * 意味（core の切り替えと UI の切り替えの間で失敗したら core を前のセッションに戻す）、そして同じ永続状態の
 * 手順（ターン境界の再構築、ブランチタイトルの算出、バックグラウンドエージェントの復元）である。
 *
 * レンダラー固有の継ぎ目は 1 つだけ。ink は再開したトランスクリプトを `buildResumedHistoryItems` で
 * 自分の履歴に再生するが、OpenTUI のトランスクリプトは中立のストリーミングモデルなので、画面上の再生は
 * さらに、同じ正規の項目から `projectHistoryToStreamEvents` を通して 1 回のコミットとして流れる。
 * その同じ元 ID がコマンドホストにも読み込まれる。
 */

// 【補足】このファイルの役割: セッションの再開（/resume）と分岐（/branch）の本体処理。
// 主な呼び出し元: opentui-host.ts（ホストの handleResume/handleBranch メソッドから this を host として渡す。
// opentui-dialog-mount.tsx のセッション選択ダイアログや commands-dispatch.ts もこのメソッド経由で呼ぶ）、
// start-opentui-ui.tsx（起動時の履歴構築で buildUiHistoryItems を使う）。
// 重要な設計: 「二相の切り替え」。
//   (1) core 側（Config.startNewSession、チャットクライアント初期化）を先に切り替える
//   (2) UI 側（履歴表示・セッション ID・タイトル）を切り替える ← ここがコミットポイント
// (1) の後 (2) の前に失敗したら core を元のセッションに戻す（ロールバック）。(2) 以降の失敗はロールバックしない。
// さらにテレメトリ（使用量集計）の「スワップトランザクション」で同時実行を 1 つに制限し、失敗時は集計を元に戻す。

import { randomUUID } from 'node:crypto';
import { getInteractiveModSession } from '../../services/interactive-mod-session.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { WorkflowModeSnapshot } from '@qwen-code/qwen-code-core/core/workflow-mode.js';
import { buildSessionRecoveryPlan } from '@qwen-code/qwen-code-core/core/session-recovery.js';
import { SessionStartSource } from '@qwen-code/qwen-code-core/hooks/types.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import {
  SessionService,
  computeUniqueBranchTitle,
} from '@qwen-code/qwen-code-core/services/sessionService.js';
import type { ResumedSessionData } from '@qwen-code/qwen-code-core/services/sessionService.js';
import type { HistoryItem, HistoryItemWithoutId } from '../types.js';
import { MessageType } from '../types.js';
import type { LoadedSettings } from '../../config/settings.js';
import {
  applyCollapsePolicyAndSummary,
  buildResumedHistoryItems,
} from '../utils/resumeHistoryUtils.js';
import {
  buildBackgroundWorkBlockedMessage,
  hasBlockingBackgroundWork,
  resetBackgroundStateForSessionSwitch,
} from '../utils/backgroundWorkUtils.js';
import { waitForGoalRuntime } from '../utils/goal-runtime.js';
import { flushRunUsageOnSessionSwap } from '../../utils/usage-persistence.js';
import { projectHistoryToStreamEvents } from './item-projection.js';
import type { OpenTuiStreamEvent } from './event-adapter.js';

// 【補足】Java のインターフェースと同様、実装側（opentui-host.ts の OpenTuiHost）がこれらのメソッドを提供する。
// テストでは簡易なモックオブジェクトで差し替えられる。
/** The UI surfaces a session switch touches (backend-provided). （セッション切り替えが触る UI 側の窓口。バックエンドが提供する） */
export interface SessionSwitchHost {
  config: Config;
  settings: LoadedSettings;
  // 【補足】履歴に 1 項目を追加し、採番された ID を返す（エラーや通知の表示に使う）。
  addItem(item: HistoryItemWithoutId, timestamp: number): number;
  /** Clears the command history AND the visible transcript. （コマンド用の履歴と、画面上のトランスクリプトの両方を消去する） */
  clearItems(): void;
  /** Replaces the command (ink-shaped) history. （コマンド用の（ink 形式の）履歴を置き換える） */
  loadHistory(items: HistoryItem[]): void;
  /** UI-side session reset (SessionStats/session id refresh). （UI 側のセッションリセット。セッション統計やセッション ID を更新する） */
  startNewSession(sessionId: string): void;
  // 【補足】画面に出すセッション名（タイトル）を設定する。null で無題。
  setSessionName(name: string | null): void;
  // 【補足】保留中の状態（入力待ちの確認ダイアログ等）を破棄する。
  clearPendingState(): void;
  /** Replays the resumed transcript (single commit, ends with `done`). （再開したトランスクリプトを再生する。1 回のコミットで、末尾は `done`） */
  resetTranscript(events: OpenTuiStreamEvent[]): void;
}

// 【補足】バックグラウンドタスクが動いている間は切り替え/分岐を拒否するときのメッセージ。
const BACKGROUND_WORK_SWITCH_BLOCKED_MESSAGE =
  "Stop the current session's running background tasks before resuming another session.";

const BACKGROUND_WORK_BRANCH_BLOCKED_MESSAGE =
  "Stop the current session's running background tasks before branching the conversation.";

// 【補足】保存済みセッション → UI 履歴項目に変換し、設定 ui.history.collapseOnResume /
// collapsePreviewCount に従って古い履歴を折りたたむ（要約表示にする）。
/** Collapse-policy application shared by resume and branch (ink parity). （再開と分岐で共有する、折りたたみポリシーの適用。ink と同等） */
export function buildUiHistoryItems(
  sessionData: ResumedSessionData,
  host: Pick<SessionSwitchHost, 'config' | 'settings'>,
): HistoryItem[] {
  const rawItems = buildResumedHistoryItems(sessionData, host.config);
  const collapseOnResume =
    host.settings.merged.ui?.history?.collapseOnResume ?? false;
  const collapsePreviewCount =
    host.settings.merged.ui?.history?.collapsePreviewCount ?? 0;
  return applyCollapsePolicyAndSummary(
    rawItems,
    collapseOnResume,
    collapsePreviewCount,
  );
}

/**
 * Parity of `useResumeCommand.handleResume`: loads the session, swaps core
 * first (rolling back on failure), then swaps the UI and replays the
 * transcript.
 *
 * 日本語
 * `useResumeCommand.handleResume` と同等: セッションを読み込み、先に core を切り替え（失敗したらロールバック）、
 * その後 UI を切り替えてトランスクリプトを再生する。
 *
 * 【補足】処理手順:
 *   0. バックグラウンド作業中なら拒否、テレメトリのスワップ枠を確保できなければ拒否
 *   1. セッションファイル（JSONL）を読み込み、復元計画（recoveryPlan）と UI 履歴項目を作る
 *   2. core 切り替え: バックグラウンド状態リセット → Mod ツール無効化 → config.startNewSession →
 *      ターン境界の再構築 → チャットクライアント再初期化 → 一時停止中のバックグラウンドエージェント復元
 *   3. UI 切り替え（コミット）: セッション ID・タイトル・履歴・トランスクリプトを差し替え、テレメトリ確定
 *   失敗時: core だけ切り替わっていれば元のセッションに戻してテレメトリを中止、それ以外はテレメトリを閉じるだけ。
 *   いずれの場合もエラー行を履歴に追加する（例外は呼び出し元に投げない）。
 */
export async function handleResumeSession(
  host: SessionSwitchHost,
  sessionId: string,
): Promise<void> {
  const { config } = host;

  if (hasBlockingBackgroundWork(config)) {
    host.addItem(
      {
        type: MessageType.ERROR,
        text: buildBackgroundWorkBlockedMessage(
          config,
          BACKGROUND_WORK_SWITCH_BLOCKED_MESSAGE,
        ),
      },
      Date.now(),
    );
    return;
  }

  // Open the telemetry swap transaction BEFORE touching the outgoing
  // session (ink useResumeCommand parity): the slot is the only
  // serialization for session switches, and a failed swap must restore
  // the usage aggregate. A false return means another /resume or /branch
  // already holds the single swap slot — reject instead of entangling.
  //
  // 日本語
  // 出ていくセッションに触れる「前に」テレメトリのスワップトランザクションを開く（ink の useResumeCommand と同等）。
  // この枠がセッション切り替えを直列化する唯一の仕組みであり、切り替えに失敗したら使用量の集計を
  // 元に戻さなければならない。false が返るのは、別の /resume か /branch がすでに唯一の枠を持っているということ。
  // 絡み合わせずに拒否する。
  // 【補足】`?.()` でメソッドが無いクライアントでは呼ばず、`?? true` で「枠を確保できた」扱いにする。
  const telemetrySwapOpened =
    config.getLlmClient()?.beginTelemetrySwap?.() ?? true;
  if (!telemetrySwapOpened) {
    host.addItem(
      {
        type: MessageType.ERROR,
        text: 'A session switch is already in progress. Try again in a moment.',
      },
      Date.now(),
    );
    return;
  }

  // 【補足】ロールバック判断用の状態フラグ。coreSwapped=core 切り替え済み、uiSwapped=UI 切り替え（コミット）済み、
  // toolsInvalidated=Mod のツールを無効化したので失敗時に restoreTools が必要。
  const oldSessionId = config.getSessionId();
  let oldWorkflowMode: WorkflowModeSnapshot | undefined;
  let coreSwapped = false;
  let uiSwapped = false;
  let toolsInvalidated = false;

  try {
    oldWorkflowMode = await config.captureWorkflowModeState?.();
    const cwd = config.getTargetDir();
    const sessionService = new SessionService(cwd, {
      worktreeRoot: config.getWorktreeRoot?.(),
    });
    sessionService.assertLegacySessionExecution(sessionId);
    const sessionData = await sessionService.loadSession(sessionId);
    if (!sessionData) {
      // Nothing was replayed — close this attempt's unarmed transaction.
      // 何も再生されていない。この試行の、まだ実質的な変更が無い（unarmed）トランザクションを閉じる。
      config.getLlmClient()?.commitTelemetrySwap?.();
      return;
    }
    const customTitle = sessionService.getSessionTitle(sessionId);

    // 【補足】セッションの復元計画。履歴が欠損・破損している場合などに、ユーザーへ出す通知（visibleNotice）を
    // 含む。clean（正常）や degraded_history 以外で通知があれば、履歴の末尾に INFO 項目として追加する。
    const recoveryPlan = buildSessionRecoveryPlan({
      sessionId,
      conversation: sessionData.conversation,
      historyGaps: sessionData.historyGaps,
    });
    const uiHistoryItems = buildUiHistoryItems(sessionData, host);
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
      } as HistoryItem);
    }

    // 1. Core swap first (ink order): any failure before the UI commits
    //    rolls the core back to the previous session below.
    // 1. まず core を切り替える（ink と同じ順序）。UI がコミットする前のどんな失敗も、
    //    下の処理で core を前のセッションへ戻す。
    resetBackgroundStateForSessionSwitch(config);
    const modSession = getInteractiveModSession(config);
    modSession?.invalidateTools();
    toolsInvalidated = modSession !== undefined;
    config.startNewSession(sessionId, sessionData);
    coreSwapped = true;
    await waitForGoalRuntime(config);
    // Rebuild turn boundary tracking so rewind works within resumed sessions.
    // 再開したセッションの中でも巻き戻し（rewind）が使えるよう、ターン境界の追跡情報を再構築する。
    config
      .getChatRecordingService()
      ?.rebuildTurnBoundaries(sessionData.conversation.messages);
    await config.getGeminiClient()?.initialize?.();

    const recovered = await config.loadPausedBackgroundAgents(sessionId);
    const recoveredNotice =
      recovered.length > 0
        ? config
            .getBackgroundAgentResumeService()
            .buildRecoveredBackgroundAgentsNotice(recovered.length)
        : null;

    // 2. UI swap. The commit point is the UI-side session re-key: from here
    //    on a failure must not roll core back OR undo the telemetry replay.
    // 2. UI を切り替える。コミットポイントは UI 側のセッションの再キー付け（startNewSession）で、
    //    ここから先の失敗では core を戻してはならず、テレメトリの再生も取り消してはならない。
    host.startNewSession(sessionId);
    host.setSessionName(customTitle ?? null);
    host.clearPendingState();
    host.clearItems();
    host.loadHistory(uiHistoryItems);
    host.resetTranscript(
      projectHistoryToStreamEvents(uiHistoryItems, { config }),
    );
    if (recoveredNotice) {
      host.addItem(
        { type: MessageType.INFO, text: recoveredNotice },
        Date.now(),
      );
    }
    uiSwapped = true;
    flushRunUsageOnSessionSwap(config, oldSessionId);
    config.getLlmClient()?.commitTelemetrySwap?.();
    await getInteractiveModSession(config)?.syncSession('resume');
  } catch (error) {
    if (coreSwapped && !uiSwapped) {
      try {
        resetBackgroundStateForSessionSwitch(config);
        getInteractiveModSession(config)?.invalidateTools();
        config.startNewSession(oldSessionId, undefined);
        if (oldWorkflowMode) config.restoreWorkflowModeState(oldWorkflowMode);
        await config.loadPausedBackgroundAgents(oldSessionId).catch(() => {});
        // Re-hydrate the client against the restored session, mirroring the
        // other three rollback routes (useResumeCommand, useBranchCommand,
        // the TUI session-switch): startNewSession cleared the reviewed-schema
        // evidence, and without a fresh startChat the chat keeps serving the
        // abandoned session's replayed history, so the next hidden deferred
        // call is refused as un-reviewed even though its tool_search block is
        // still in context. Must run BEFORE abortTelemetrySwap below — the
        // re-initialize replays the old session's history on top of the
        // abandoned session's replay, and restore overwrites rather than
        // subtracts, so the final state is exactly pre-swap (#9833).
        //
        // 日本語
        // 復元したセッションに対してクライアントを再ハイドレート（再初期化）する。他の 3 つのロールバック経路
        // （useResumeCommand、useBranchCommand、TUI のセッション切り替え）と同じ。startNewSession は
        // 「スキーマ確認済み」の証跡を消してしまい、新たに startChat しないとチャットは放棄したセッションの
        // 再生済み履歴を返し続ける。すると、tool_search ブロックがまだコンテキストにあるのに、次の隠れた
        // 遅延（deferred）呼び出しが「未確認」として拒否される。これは下の abortTelemetrySwap より前に
        // 実行しなければならない。再初期化は放棄したセッションの再生の上に古いセッションの履歴を再生し、
        // restore は差し引きではなく上書きなので、最終状態は切り替え前とぴったり同じになる（#9833）。
        await config.getGeminiClient()?.initialize?.();
      } catch (rollbackErr) {
        config
          .getDebugLogger()
          .warn(`Rollback after failed /resume init failed: ${rollbackErr}`);
      }
      // Core is back on the old session: restore the usage aggregate to
      // pre-swap state, dropping the abandoned session's replayed history.
      // core は元のセッションに戻った。使用量の集計を切り替え前の状態に戻し、
      // 放棄したセッションの再生済み履歴を捨てる。
      if (toolsInvalidated && config.getSessionId() === oldSessionId) {
        await getInteractiveModSession(config)?.restoreTools();
      }
      config.getLlmClient()?.abortTelemetrySwap?.();
    } else {
      // Either the core swap never happened (nothing was replayed — the
      // transaction is unarmed) or the UI already committed (the replay
      // belongs to the session the user is on): close this attempt's
      // transaction without restoring.
      // core の切り替えが起きていない（何も再生されておらずトランザクションは unarmed）か、UI がすでに
      // コミット済み（再生はユーザーが今いるセッションのもの）のどちらか。復元せずにこの試行の
      // トランザクションを閉じる。
      if (
        toolsInvalidated &&
        !uiSwapped &&
        config.getSessionId() === oldSessionId
      ) {
        await getInteractiveModSession(config)?.restoreTools();
      }
      config.getLlmClient()?.commitTelemetrySwap?.();
    }
    host.addItem(
      {
        type: MessageType.ERROR,
        text: `Failed to resume session: ${
          error instanceof Error ? error.message : String(error)
        }`,
      },
      Date.now(),
    );
  }
}

/**
 * Derives a short one-line title from the first real user message in the
 * transcript (parity of useBranchCommand.deriveFirstPrompt).
 *
 * 日本語
 * トランスクリプト中の最初の本物のユーザーメッセージから、短い 1 行のタイトルを導出する
 * （useBranchCommand.deriveFirstPrompt と同等）。
 * 【補足】subtype 付きのユーザー記録（コマンド等の内部記録）は飛ばし、空白を 1 つにまとめて最大 100 文字にする。
 * 見つからなければ 'Branched conversation'。
 */
function deriveFirstPrompt(messages: ChatRecord[]): string {
  for (const record of messages) {
    if (record.type !== 'user') continue;
    if (record.subtype) continue;
    const parts = record.message?.parts;
    if (!parts) continue;
    for (const part of parts) {
      if ('text' in part && typeof part.text === 'string' && part.text) {
        const collapsed = part.text.replace(/\s+/g, ' ').trim().slice(0, 100);
        if (collapsed) return collapsed;
      }
    }
  }
  return 'Branched conversation';
}

/**
 * Parity of `useBranchCommand.handleBranch`: flush + snapshot the outgoing
 * recorder, fork the JSONL, persist a unique branch title, swap core then UI,
 * and announce the fork with the two-line info pair.
 *
 * 日本語
 * `useBranchCommand.handleBranch` と同等: 出ていく側の記録器（recorder）をフラッシュしてスナップショットを取り、
 * JSONL をフォーク（複製）し、一意なブランチタイトルを永続化し、core → UI の順に切り替え、
 * 2 行の INFO でフォークしたことを知らせる。
 *
 * 【補足】/branch は「現在の会話を複製して新しいセッション ID で続きを行う」機能。元の会話は
 * `/resume <元の ID>` で戻れる。失敗時は、作成済みのフォークファイルを削除して後片付けする。
 */
export async function handleBranchSession(
  host: SessionSwitchHost,
  name?: string,
): Promise<void> {
  const { config } = host;

  if (hasBlockingBackgroundWork(config)) {
    host.addItem(
      {
        type: MessageType.ERROR,
        text: buildBackgroundWorkBlockedMessage(
          config,
          BACKGROUND_WORK_BRANCH_BLOCKED_MESSAGE,
        ),
      },
      Date.now(),
    );
    return;
  }

  // Telemetry swap transaction (ink useBranchCommand parity): the slot is
  // the only serialization for session switches; see the resume handler.
  // テレメトリのスワップトランザクション（ink の useBranchCommand と同等）。この枠がセッション切り替えを
  // 直列化する唯一の仕組みである。詳しくは resume のハンドラーを参照。
  const telemetrySwapOpened =
    config.getLlmClient()?.beginTelemetrySwap?.() ?? true;
  if (!telemetrySwapOpened) {
    host.addItem(
      {
        type: MessageType.ERROR,
        text: 'A session switch is already in progress. Try again in a moment.',
      },
      Date.now(),
    );
    return;
  }

  const oldSessionId = config.getSessionId();
  let oldWorkflowMode: WorkflowModeSnapshot | undefined;
  const newSessionId = randomUUID();
  const sessionService = config.getSessionService();

  let coreSwapped = false;
  let uiSwapped = false;
  let toolsInvalidated = false;
  // 【補足】forkCreated=フォークファイル作成済み（失敗時に削除が必要）、prevSessionData=ロールバック用の元セッション。
  let forkCreated = false;
  let prevSessionData: ResumedSessionData | undefined;

  try {
    oldWorkflowMode = await config.captureWorkflowModeState?.();
    // 1. Flush the outgoing recorder so the source tail is on disk before
    //    the fork (a degraded source must not fork).
    // 1. 出ていく側の記録器をフラッシュし、フォーク前に元の末尾をディスクに書き出す
    //    （劣化した元からフォークしてはならない）。
    const outgoingRecording = config.getChatRecordingService();
    outgoingRecording?.finalize();
    await outgoingRecording?.flush();

    // 2. Snapshot the parent JSONL for rollback (best-effort).
    // 2. ロールバック用に親の JSONL のスナップショットを取る（ベストエフォート）。
    try {
      prevSessionData = await sessionService.loadSession(oldSessionId);
    } catch {
      // sessionId + recorder still roll back without the snapshot.
      // スナップショットが無くても、セッション ID と記録器はロールバックできる。
    }

    // 3. Fork the JSONL on disk.
    // 3. ディスク上の JSONL をフォークする。
    await sessionService.forkSession(oldSessionId, newSessionId);
    forkCreated = true;

    // 4. Load the fork to derive its title before it becomes live.
    // 4. フォークが稼働状態になる前に読み込み、タイトルを導出する。
    const provisional = await sessionService.loadSession(newSessionId);
    if (!provisional) {
      throw new Error('Failed to load newly forked session');
    }

    // 5. Persist the branch title before switching core or UI.
    // 5. core や UI を切り替える前に、ブランチのタイトルを永続化する。
    // 【補足】名前指定があれば 'manual'、無ければ最初のプロンプトから自動生成して 'auto'。
    // computeUniqueBranchTitle は既存タイトルと重複しないよう番号を付ける。
    const baseName =
      name ?? deriveFirstPrompt(provisional.conversation.messages);
    const effectiveTitle = await computeUniqueBranchTitle(
      baseName,
      sessionService,
    );
    const titlePersisted = await sessionService.renameSession(
      newSessionId,
      effectiveTitle,
      name ? 'manual' : 'auto',
    );
    if (!titlePersisted) {
      throw new Error('Failed to persist branch title');
    }

    // 6. Reload after the title append so the new recorder starts from the
    //    actual JSONL tail.
    // 6. タイトルの追記後に読み込み直し、新しい記録器が実際の JSONL の末尾から始まるようにする。
    const resumed = await sessionService.loadSession(newSessionId);
    if (!resumed) {
      throw new Error('Failed to reload titled branch session');
    }

    // 7. Core swap first.
    // 7. まず core を切り替える。
    const modSession = getInteractiveModSession(config);
    modSession?.invalidateTools();
    toolsInvalidated = modSession !== undefined;
    config.startNewSession(newSessionId, resumed);
    coreSwapped = true;
    await waitForGoalRuntime(config);
    await config.getGeminiClient()?.initialize?.(SessionStartSource.Branch);

    // 8. UI swap.
    // 8. UI を切り替える。
    const uiHistoryItems = buildUiHistoryItems(resumed, host);
    host.startNewSession(newSessionId);
    host.clearPendingState();
    host.clearItems();
    host.loadHistory(uiHistoryItems);
    host.resetTranscript(
      projectHistoryToStreamEvents(uiHistoryItems, { config }),
    );
    uiSwapped = true;
    // The UI re-key commits the swap: from here on a failure keeps the
    // replay — it belongs to the session the user is on.
    // UI の再キー付けで切り替えがコミットされる。ここから先の失敗では再生内容を残す
    // （それはユーザーが今いるセッションのものだから）。
    flushRunUsageOnSessionSwap(config, oldSessionId);
    config.getLlmClient()?.commitTelemetrySwap?.();
    resetBackgroundStateForSessionSwitch(config);

    await getInteractiveModSession(config)?.syncSession('resume');

    // 9. Apply the persisted title to the session-name surface.
    // 9. 永続化したタイトルをセッション名の表示に反映する。
    host.setSessionName(effectiveTitle);

    // 10. Announce (two info items, Claude-style).
    // 10. 告知する（Claude 風に INFO 項目を 2 つ）。
    const titleInfo = name ? ` "${name}"` : '';
    host.addItem(
      {
        type: MessageType.INFO,
        text: `Branched conversation${titleInfo}. You are now in the branch.`,
      },
      Date.now(),
    );
    host.addItem(
      {
        type: MessageType.INFO,
        text: `To resume the original: /resume ${oldSessionId}`,
      },
      Date.now(),
    );
  } catch (err) {
    if (coreSwapped && !uiSwapped) {
      try {
        getInteractiveModSession(config)?.invalidateTools();
        config.startNewSession(oldSessionId, prevSessionData);
        if (oldWorkflowMode) config.restoreWorkflowModeState(oldWorkflowMode);
        await config.getGeminiClient()?.initialize?.();
      } catch (rollbackErr) {
        config
          .getDebugLogger()
          .warn(`Rollback after failed /branch init failed: ${rollbackErr}`);
      }
      // Core is back on the old session: restore the usage aggregate.
      // core は元のセッションに戻った。使用量の集計を元に戻す。
      if (toolsInvalidated && config.getSessionId() === oldSessionId) {
        await getInteractiveModSession(config)?.restoreTools();
      }
      config.getLlmClient()?.abortTelemetrySwap?.();
    } else {
      // Unarmed (core never swapped) or already committed (UI re-keyed):
      // close this attempt's transaction without restoring.
      // unarmed（core は切り替わっていない）か、すでにコミット済み（UI が再キー付け済み）。
      // 復元せずにこの試行のトランザクションを閉じる。
      if (
        toolsInvalidated &&
        !uiSwapped &&
        config.getSessionId() === oldSessionId
      ) {
        await getInteractiveModSession(config)?.restoreTools();
      }
      config.getLlmClient()?.commitTelemetrySwap?.();
    }
    // 【補足】UI がコミットされていなければ、作成したフォーク（新セッションのファイル）を削除する。
    if (forkCreated && !uiSwapped) {
      try {
        await sessionService.removeSession(newSessionId);
      } catch (cleanupErr) {
        config
          .getDebugLogger()
          .warn(`Failed to clean up failed branch session: ${cleanupErr}`);
      }
    }
    host.addItem(
      {
        type: MessageType.ERROR,
        text: `Failed to branch conversation: ${
          err instanceof Error ? err.message : String(err)
        }`,
      },
      Date.now(),
    );
  }
}
