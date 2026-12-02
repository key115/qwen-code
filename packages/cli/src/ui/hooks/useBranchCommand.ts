/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback } from 'react';
import type { WorkflowModeSnapshot } from '@qwen-code/qwen-code-core/core/workflow-mode.js';
import { getInteractiveModSession } from '../../services/interactive-mod-session.js';
import { randomUUID } from 'node:crypto';
import {
  type Config,
  type ChatRecord,
  type ResumedSessionData,
  SessionStartSource,
  computeUniqueBranchTitle,
  normalizeDerivedBranchTitle,
} from '@qwen-code/qwen-code-core';
import {
  buildResumedHistoryItems,
  applyCollapsePolicyAndSummary,
  computeResumedPromptCountSeed,
  computeResumedUserTurnCount,
} from '../utils/resumeHistoryUtils.js';
import type { UseHistoryManagerReturn } from './useHistoryManager.js';
import type { LoadedSettings } from '../../config/settings.js';
import { t } from '../../i18n/index.js';
import {
  hasBlockingBackgroundWork,
  buildBackgroundWorkBlockedMessage,
  resetBackgroundStateForSessionSwitch,
} from '../utils/backgroundWorkUtils.js';
import { waitForGoalRuntime } from '../utils/goal-runtime.js';
import { flushRunUsageOnSessionSwap } from '../../utils/usage-persistence.js';

// 【補足】このファイルの役割: `/branch` コマンド（現在の会話をフォーク＝分岐し、新しいセッション ID で
// 続きから作業できるようにする）の本体を実装するフック。呼び出し元: packages/cli/src/ui/AppContainer.tsx。
// セッションは JSONL ファイルとしてディスクに記録されており、フォークは
// SessionService.forkSession（packages/core 側）がファイルを複製して行う。
// 失敗時に「core 側のセッション」と「UI 側の表示」が別々のセッションを指す不整合（split-brain）を
// 起こさないよう、coreSwapped / uiSwapped などのフラグで段階を追跡し、catch で適切にロールバックする。

// 【補足】実行中のバックグラウンドタスクがあると分岐できない旨のメッセージ（i18n の翻訳キーを兼ねる）。
const BACKGROUND_WORK_BRANCH_BLOCKED_MESSAGE =
  "Stop the current session's running background tasks before branching the conversation.";

/**
 * Derives a short one-line title from the first *real* user message in the
 * transcript. Mirrors Claude Code's `deriveFirstPrompt` (see
 * claude-code/src/commands/branch/branch.ts): collapse whitespace, truncate
 * to 100 chars, fall back to "Branched conversation" when the transcript
 * has no user text.
 *
 * Reads ChatRecord[] — the JSONL-level transcript — NOT the Gemini API
 * `Content[]` history. The latter is prepended with environment / CLAUDE.md /
 * context injections by the runtime; its first role=user entry is a
 * synthetic bootstrap message, not anything the user typed.
 *
 * Records with a `subtype` are skipped — those are cron-fired prompts,
 * notifications, slash-command echoes, etc., not genuine user input.
 *
 * 日本語
 * 会話記録の中で最初の「本物の」ユーザーメッセージから、短い 1 行のタイトルを導出する。
 * Claude Code の `deriveFirstPrompt`（claude-code/src/commands/branch/branch.ts）と同じ:
 * 空白をまとめ、100 文字に切り詰め、ユーザーのテキストが無ければ "Branched conversation" にする。
 *
 * 読むのは ChatRecord[] — JSONL レベルの会話記録 — であり、Gemini API の `Content[]` 履歴ではない。
 * 後者はランタイムによって環境情報や CLAUDE.md、コンテキストの注入が先頭に付加されており、最初の
 * role=user のエントリは合成された起動用メッセージで、ユーザーが入力したものではない。
 *
 * `subtype` を持つレコードはスキップする — それらは cron で発火したプロンプト、通知、
 * スラッシュコマンドのエコーなどで、本物のユーザー入力ではない。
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

// 【補足】フックの引数。historyManager は UI 履歴の操作、startNewSession / seedPromptCount は UI 側の
// セッション切り替えとプロンプト番号の初期化、remount は端末 UI の再描画を行う、呼び出し側から渡される関数。
export interface UseBranchCommandOptions {
  config: Config | null;
  settings: LoadedSettings;
  historyManager: Pick<
    UseHistoryManagerReturn,
    'clearItems' | 'loadHistory' | 'addItem'
  >;
  startNewSession: (sessionId: string) => void;
  seedPromptCount: (count: number, userPromptCountSeed?: number) => void;
  clearPendingState?: () => void;
  setSessionName?: (name: string | null) => void;
  remount?: () => void;
}

export interface UseBranchCommandResult {
  handleBranch: (name?: string) => Promise<void>;
}

/**
 * Orchestrates `/branch`:
 *   1. Capture the current (soon-to-be-parent) sessionId for the resume hint.
 *   2. Finalize and flush the outgoing recorder so the source tail is on disk.
 *   3. Call `SessionService.forkSession` to write a new JSONL under a new id.
 *   4. Load the fork, compute and persist its unique branch title, then reload.
 *   5. Switch the core config and UI to the fully persisted fork.
 *   6. Fire the SessionStart hook.
 *   7. Announce the fork with Claude-style two-line info item:
 *        `Branched conversation "foo". You are now in the branch.`
 *        `To resume the original: /resume <oldSessionId>`
 *
 * Mirrors claude-code/src/commands/branch/branch.ts.
 *
 * 日本語
 * `/branch` の処理全体をまとめる:
 *   1. resume の案内に使うため、現在の（まもなく親になる）sessionId を取得する。
 *   2. 送り出す側のレコーダーを確定してフラッシュし、元セッションの末尾をディスクに書き出す。
 *   3. `SessionService.forkSession` を呼び、新しい id で新しい JSONL を書き出す。
 *   4. フォークを読み込み、一意な分岐タイトルを計算して保存し、再読み込みする。
 *   5. core の config と UI を、完全に保存済みのフォークへ切り替える。
 *   6. SessionStart フックを発火する。
 *   7. Claude 風の 2 行の情報項目でフォークを告知する:
 *        `Branched conversation "foo". You are now in the branch.`
 *        `To resume the original: /resume <oldSessionId>`
 *
 * claude-code/src/commands/branch/branch.ts と同じ挙動。
 * 【補足】実装中のコメントの番号（0〜11）はこの JSDoc の番号とは対応しておらず、より細かい段階を表す
 * （10 番は欠番）。SessionStart フックは手順 7 の initialize(SessionStartSource.Branch) 内で発火すると【推測】。
 */
export function useBranchCommand(
  options: UseBranchCommandOptions,
): UseBranchCommandResult {
  const {
    config,
    historyManager,
    startNewSession,
    seedPromptCount,
    clearPendingState,
    setSessionName,
    remount,
  } = options;

  const handleBranch = useCallback(
    async (name?: string) => {
      if (!config) return;

      // 【補足】バックグラウンドのエージェント等が動いている間は分岐を拒否する（それらは元のセッションに
      // 紐付いているため、切り替えると結果の行き先が失われる【推測】）。
      if (hasBlockingBackgroundWork(config)) {
        historyManager.addItem(
          {
            type: 'error',
            text: buildBackgroundWorkBlockedMessage(
              config,
              t(BACKGROUND_WORK_BRANCH_BLOCKED_MESSAGE),
            ),
          },
          Date.now(),
        );
        return;
      }

      const newSessionId = randomUUID();
      const sessionService = config.getSessionService();

      // Recaptured under the swap latch below (step 0) — the value read
      // before the latch could name a session a concurrent swap's rollback
      // is about to change (#9844).
      // 下の切り替えラッチ（手順 0）の下で取得し直す — ラッチ取得前に読んだ値は、並行する切り替えの
      // ロールバックによってまさに変わろうとしているセッションを指している可能性がある（#9844）。
      // 【補足】以下のフラグは失敗時のロールバック範囲を決めるための進捗記録:
      // coreSwapped=core を新セッションへ切り替え済み、uiSwapped=UI を切り替え済み（確定点）、
      // toolsInvalidated=Mods のツールを無効化済み、forkCreated=フォークのファイルを作成済み。
      let oldSessionId = config.getSessionId();
      let oldWorkflowMode: WorkflowModeSnapshot | undefined;
      let coreSwapped = false;
      let uiSwapped = false;
      let toolsInvalidated = false;
      let forkCreated = false;
      // Whether THIS attempt opened the swap transaction: the catch block
      // may only settle a transaction it opened itself. A latch-rejected
      // attempt owns none — it throws in step 0 BEFORE `swapOpened = true`,
      // so this stays false — and the shared slot may hold a different
      // in-flight swap (#9844).
      //
      // 日本語
      // この試行自身が切り替えトランザクションを開いたか: catch ブロックは自分で開いたトランザクションしか
      // 決着させてはならない。ラッチで拒否された試行は何も所有しない — `swapOpened = true` より前の手順 0 で
      // 例外を投げるので false のまま — そして共有スロットには別の進行中の切り替えが入っている可能性がある（#9844）。
      let swapOpened = false;
      let prevSessionData: ResumedSessionData | undefined;

      try {
        // 0. Open the telemetry swap transaction BEFORE touching the
        //    outgoing session. Opening takes the session-switch latch and
        //    fixes the outgoing session for this attempt; see the lifetime
        //    contract in beginTelemetrySwap's JSDoc in core client.ts
        //    (#9833, #9844).
        //
        //    A false return means another /resume or /branch already holds
        //    the single swap slot. Throw (rather than early-return) so the
        //    catch block still reports the failure; throwing BEFORE
        //    `swapOpened = true` keeps the catch from settling the slot,
        //    which belongs to the in-flight swap.
        //
        // 日本語
        // 0. 送り出す側のセッションに触れる「前に」、テレメトリの切り替えトランザクションを開く。
        //    開くとセッション切り替えのラッチを取得し、この試行で送り出すセッションが確定する。
        //    core の client.ts にある beginTelemetrySwap の JSDoc の寿命に関する契約を参照（#9833、#9844）。
        //
        //    false が返ったら、別の /resume か /branch が既に唯一の切り替えスロットを保持している。
        //    早期 return ではなく throw して、catch ブロックが失敗を報告できるようにする。
        //    `swapOpened = true` より前に throw することで、進行中の切り替えのものであるスロットを
        //    catch が決着させないようにする。
        const telemetrySwapOpened =
          config.getLlmClient()?.beginTelemetrySwap?.() ?? true;
        if (!telemetrySwapOpened) {
          throw new Error(
            'A session switch is already in progress. Try again in a moment.',
          );
        }
        swapOpened = true;
        // Capture the outgoing session under the latch: before this point a
        // concurrent picker swap could still roll back and change the
        // session the user is on, and forking/rolling back against that
        // stale id would land on a session the UI never shows (#9844).
        // ラッチの下で送り出すセッションを取得する: この時点より前は、並行するピッカーからの切り替えが
        // まだロールバックしてユーザーのいるセッションを変える可能性があり、その古い id に対して
        // フォーク／ロールバックすると、UI が決して表示しないセッションに行き着いてしまう（#9844）。
        oldSessionId = config.getSessionId();
        oldWorkflowMode = await config.captureWorkflowModeState?.();

        // 1. Flush outgoing recorder. A degraded source must not fork because
        //    the visible, unpersisted tail would be silently missing.
        //    It must happen BEFORE the parent snapshot
        //    so the snapshot captures `finalize()`'s trailing custom_title
        //    record — without that, a rollback restores the recorder with
        //    a stale `lastCompletedUuid` and the next user message attaches
        //    its parentUuid to a record that's no longer the JSONL tail.
        //
        // 日本語
        // 1. 送り出す側のレコーダーをフラッシュする。劣化した（保存に問題のある）元セッションはフォークしては
        //    ならない。画面に見えているが保存されていない末尾が、黙って欠落してしまうため。
        //    これは親のスナップショットより「前に」行う必要がある。そうすればスナップショットに `finalize()` が
        //    末尾に書く custom_title レコードが含まれる — それが無いと、ロールバック時にレコーダーが古い
        //    `lastCompletedUuid` で復元され、次のユーザーメッセージの parentUuid が、もはや JSONL の末尾ではない
        //    レコードに繋がってしまう。
        const outgoingRecording = config.getChatRecordingService();
        const sourceCustomTitle = outgoingRecording?.getCurrentCustomTitle();
        outgoingRecording?.finalize();
        await outgoingRecording?.flush();
        const sourceDisplayName =
          name === undefined && sourceCustomTitle === undefined
            ? await sessionService.getSessionDisplayName(oldSessionId)
            : undefined;

        // 2. Snapshot the parent JSONL state for rollback. `/branch` is
        //    guarded on `isIdleRef`, so the file isn't being mutated
        //    concurrently between this load and the swap below.
        // 2. ロールバック用に親の JSONL の状態をスナップショットする。`/branch` は `isIdleRef` で
        //    ガードされているので、この読み込みと下の切り替えの間にファイルが並行して変更されることはない。
        try {
          prevSessionData = await sessionService.loadSession(oldSessionId);
        } catch {
          // Best-effort snapshot. Falling back to undefined still rolls
          // back sessionId + recorder, which is the load-bearing invariant;
          // we just lose the parentUuid chain on the restored recorder.
          // ベストエフォートのスナップショット。undefined にフォールバックしても sessionId とレコーダーは
          // ロールバックされ、それが肝心の不変条件である。失うのは復元したレコーダーの parentUuid の連鎖だけ。
        }

        // 3. Fork the JSONL on disk.
        // 3. ディスク上の JSONL をフォークする。
        await sessionService.forkSession(oldSessionId, newSessionId);
        forkCreated = true;

        // 4. Load the fork to derive its title before it becomes live.
        // 4. 有効化する前にフォークを読み込み、タイトルを導出する。
        const provisional = await sessionService.loadSession(newSessionId);
        if (!provisional) {
          throw new Error('Failed to load newly forked session');
        }

        // 5. Persist the branch title before switching core or UI. A failed
        //    title write leaves the parent active and the catch path removes
        //    the incomplete fork.
        // A base that is empty, whitespace-only, or exactly a legacy
        // `(Branch)`/`(Branch N)` token falls back to the first prompt here,
        // while the daemon route falls back to the session-id prefix; no
        // picker name survives either way, so each client keeps its own
        // degradation.
        //
        // 日本語
        // 5. core や UI を切り替える前に分岐タイトルを保存する。タイトルの書き込みに失敗した場合は親が
        //    有効なままで、catch の経路が不完全なフォークを削除する。
        // 元の名前が空、空白のみ、または旧形式の `(Branch)`/`(Branch N)` トークンそのものの場合、ここでは
        // 最初のプロンプトにフォールバックするが、daemon のルートではセッション id の接頭辞にフォールバックする。
        // どちらの場合もピッカーの名前は残らないので、各クライアントが独自の劣化（代替）方法を持つ。
        // 【補足】タイトルの優先順位: 引数 name → 元セッションのカスタムタイトル（正規化）→ 元セッションの
        // 表示名 → 最初のユーザープロンプト。computeUniqueBranchTitle が既存タイトルと重複しないよう番号を付ける。
        const baseName =
          name ??
          (sourceCustomTitle
            ? normalizeDerivedBranchTitle(sourceCustomTitle)
            : sourceDisplayName?.trim() || undefined) ??
          deriveFirstPrompt(provisional.conversation.messages);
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

        // 6. Reload after the title append so the new recorder starts from
        //    the actual JSONL tail and hydrates the persisted title/source.
        // 6. タイトルの追記後に再読み込みし、新しいレコーダーが実際の JSONL の末尾から始まり、
        //    保存済みのタイトル／由来を読み込むようにする。
        const resumed = await sessionService.loadSession(newSessionId);
        if (!resumed) {
          throw new Error('Failed to reload titled branch session');
        }

        // 7. Swap core first. Anything that can still fail (startNewSession,
        //    client init) runs while the UI is still showing the parent
        //    session, so a throw leaves the user safely on the parent
        //    instead of stranded with a cleared history and a half-live
        //    client. `coreSwapped` gates the rollback path in the catch
        //    block below — without it, a failure between swap and UI
        //    update would leave core on the fork while UI still shows
        //    the parent, silently recording user input into an orphan.
        //    The transaction opened in step 0 covers the initialize()
        //    replay (#9833; see beginTelemetrySwap's JSDoc in core
        //    client.ts).
        //
        // 日本語
        // 7. まず core を切り替える。まだ失敗し得る処理（startNewSession、クライアントの初期化）は UI が親セッションを
        //    表示している間に実行するので、例外が起きてもユーザーは履歴が消えて半分だけ有効なクライアントに
        //    取り残されることなく、安全に親に留まる。`coreSwapped` は下の catch ブロックのロールバック経路を
        //    制御する — これが無いと、切り替えと UI 更新の間の失敗で core はフォーク、UI は親を表示したままとなり、
        //    ユーザー入力が孤立したフォークに黙って記録されてしまう。
        //    手順 0 で開いたトランザクションが initialize() による再生をカバーする（#9833。core の client.ts にある
        //    beginTelemetrySwap の JSDoc を参照）。
        const modSession = getInteractiveModSession(config);
        modSession?.invalidateTools();
        toolsInvalidated = modSession !== undefined;
        config.startNewSession(newSessionId, resumed);
        coreSwapped = true;
        await waitForGoalRuntime(config);
        await config.getLlmClient()?.initialize?.(SessionStartSource.Branch);

        // 8. Swap UI. Once this commits, rolling core back is unsafe —
        //    it would leave UI on the branch but recorder writing into
        //    the parent JSONL (the inverse split-brain). The commit point
        //    is the stats-provider re-key itself: from here on a failure
        //    must not roll core back OR undo the telemetry replay — the
        //    re-keyed display would read the fork's dropped bucket as
        //    zeros. `uiSwapped` gates the catch block's core rollback;
        //    post-commit failures (history items, remount, announce) are
        //    non-fatal and surfaced as an error item.
        //
        // 日本語
        // 8. UI を切り替える。これが確定すると core のロールバックは危険になる — UI は分岐側なのにレコーダーは
        //    親の JSONL に書き込むという、逆向きの不整合（split-brain）になるため。確定点は統計プロバイダーの
        //    キー付け替えそのもの: ここから先の失敗では core のロールバックもテレメトリの再生の取り消しも
        //    してはならない — 付け替え後の表示が、フォーク側の破棄されたバケットを 0 として読んでしまう。
        //    `uiSwapped` は catch ブロックでの core のロールバックを制御する。確定後の失敗（履歴項目、再マウント、
        //    告知）は致命的ではなく、エラー項目として表示する。
        const rawItems = buildResumedHistoryItems(resumed, config);
        const collapseOnResume =
          options.settings.merged.ui?.history?.collapseOnResume ?? false;
        const collapsePreviewCount =
          options.settings.merged.ui?.history?.collapsePreviewCount ?? 0;
        const uiHistoryItems = applyCollapsePolicyAndSummary(
          rawItems,
          collapseOnResume,
          collapsePreviewCount,
        );
        startNewSession(newSessionId);
        // startNewSession resets the counter, so seed afterward.
        // startNewSession がカウンターをリセットするので、その後で初期値を設定する。
        seedPromptCount(
          computeResumedPromptCountSeed(
            resumed.conversation.messages,
            newSessionId,
          ),
          computeResumedUserTurnCount(resumed.conversation.messages),
        );
        uiSwapped = true;
        flushRunUsageOnSessionSwap(config, oldSessionId);
        config.getLlmClient()?.commitTelemetrySwap?.();
        await getInteractiveModSession(config)?.syncSession('resume');
        clearPendingState?.();
        historyManager.clearItems();
        historyManager.loadHistory(uiHistoryItems, newSessionId);
        resetBackgroundStateForSessionSwitch(config);

        // 9. Apply the already-persisted title to the prompt bar.
        // 9. 保存済みのタイトルをプロンプトバーに反映する。
        setSessionName?.(effectiveTitle);

        // Refresh terminal UI.
        // 端末 UI を再描画する。
        remount?.();

        // 11. Announce. Two history items mirror Claude's success message
        //    (branched line + resume hint). The quoted name is the raw
        //    user-provided `name`; no generated numeric suffix — that decoration
        //    belongs in the picker/prompt bar, not in the user-facing
        //    announcement.
        // 11. 告知する。2 つの履歴項目で Claude の成功メッセージ（分岐した旨の行と resume の案内）を再現する。
        //    引用符内の名前はユーザーが指定した生の `name` で、自動生成の番号の接尾辞は付けない —
        //    その装飾はピッカーやプロンプトバーのためのもので、ユーザー向けの告知には含めない。
        const titleInfo = name ? ` "${name}"` : '';
        historyManager.addItem(
          {
            type: 'info',
            text: t(
              'Branched conversation{{titleInfo}}. You are now in the branch.',
              { titleInfo },
            ),
          },
          Date.now(),
        );
        historyManager.addItem(
          {
            type: 'info',
            text: t('To resume the original: /resume {{sessionId}}', {
              sessionId: oldSessionId,
            }),
          },
          Date.now(),
        );
      } catch (err) {
        if (coreSwapped && !uiSwapped) {
          // Core switched to the fork but UI hasn't swapped yet — put core
          // back on the parent, otherwise the recorder would keep writing
          // new user messages into the orphan fork JSONL while UI still
          // shows the parent.
          //
          // Skipped once `uiSwapped` is true: at that point UI is already
          // on the branch, so reverting core would create the inverse
          // split-brain (UI on branch, recorder on parent). Post-UI-swap
          // failures (hook, remount, announce) are non-fatal and
          // surfaced as an error item without unwinding the swap.
          //
          // 日本語
          // core はフォークに切り替わったが UI はまだ切り替わっていない — core を親に戻す。そうしないと、
          // UI が親を表示している間に、レコーダーが新しいユーザーメッセージを孤立したフォークの JSONL へ
          // 書き込み続けてしまう。
          //
          // `uiSwapped` が true になったらスキップする: その時点で UI は既に分岐側にあるので、core を戻すと
          // 逆向きの不整合（UI は分岐、レコーダーは親）を生む。UI 切り替え後の失敗（フック、再マウント、告知）は
          // 致命的ではなく、切り替えを巻き戻さずにエラー項目として表示する。
          try {
            getInteractiveModSession(config)?.invalidateTools();
            config.startNewSession(oldSessionId, prevSessionData);
            if (oldWorkflowMode)
              config.restoreWorkflowModeState(oldWorkflowMode);
            // Re-hydrate chat history against the restored session. Best-
            // effort: if this throws too, sessionId + recorder are still
            // back on the parent, which is the load-bearing invariant.
            // 復元したセッションに対してチャット履歴を再構築する。ベストエフォート: これも例外を投げたとしても、
            // sessionId とレコーダーは親に戻っており、それが肝心の不変条件である。
            await config.getLlmClient()?.initialize?.();
          } catch (rollbackErr) {
            config
              .getDebugLogger()
              .warn(
                `Rollback after failed /branch init failed: ${rollbackErr}`,
              );
          }
          // Core is back on the parent: put the usage aggregate (and the
          // two affected session buckets) back to pre-swap state. Must run
          // AFTER the rollback's re-initialize above — that re-initialize
          // replays the parent's history on top of the fork's already-
          // committed replay, and restore overwrites rather than subtracts,
          // so the final state is exactly pre-swap (#9833).
          //
          // 日本語
          // core は親に戻った: 使用量の集計（と影響を受けた 2 つのセッションのバケット）を切り替え前の状態に戻す。
          // 上のロールバックでの再初期化より「後に」実行しなければならない — その再初期化は、フォーク側で既に
          // 確定した再生の上に親の履歴を再生する。復元は減算ではなく上書きなので、最終状態は正確に切り替え前になる（#9833）。
          if (toolsInvalidated && config.getSessionId() === oldSessionId) {
            await getInteractiveModSession(config)?.restoreTools();
          }
          config.getLlmClient()?.abortTelemetrySwap?.();
        } else if (swapOpened) {
          // Either the core swap never happened (nothing was replayed — the
          // transaction is unarmed) or the UI already committed (the replay
          // belongs to the session the user is on): close THIS attempt's
          // transaction without restoring. `swapOpened` alone is the settle
          // guard: a latch-rejected attempt throws in step 0 before
          // `swapOpened = true`, so it owns no transaction here, and the
          // shared slot may hold a different in-flight swap (#9844). See
          // beginTelemetrySwap's JSDoc in core client.ts.
          //
          // 日本語
          // core の切り替えが起きなかった（何も再生されていない — トランザクションは未使用）か、UI が既に確定した
          // （再生はユーザーのいるセッションに属する）かのどちらか: 復元せずに、この試行のトランザクションを閉じる。
          // 決着させてよいかの判定は `swapOpened` だけで行う: ラッチで拒否された試行は `swapOpened = true` より前の
          // 手順 0 で例外を投げるので、ここではトランザクションを所有しておらず、共有スロットには別の進行中の切り替えが
          // 入っている可能性がある（#9844）。core の client.ts にある beginTelemetrySwap の JSDoc を参照。
          if (
            toolsInvalidated &&
            !uiSwapped &&
            config.getSessionId() === oldSessionId
          ) {
            await getInteractiveModSession(config)?.restoreTools();
          }
          config.getLlmClient()?.commitTelemetrySwap?.();
        }
        // 【補足】UI 確定前に失敗した場合、作成済みのフォーク（ディスク上の JSONL）を削除して後片付けする。
        if (forkCreated && !uiSwapped) {
          try {
            await sessionService.removeSession(newSessionId);
          } catch (cleanupErr) {
            config
              .getDebugLogger()
              .warn(`Failed to clean up failed branch session: ${cleanupErr}`);
          }
        }
        historyManager.addItem(
          {
            type: 'error',
            text: t('Failed to branch conversation: {{message}}', {
              message: err instanceof Error ? err.message : String(err),
            }),
          },
          Date.now(),
        );
      }
    },
    [
      config,
      historyManager,
      startNewSession,
      seedPromptCount,
      clearPendingState,
      setSessionName,
      remount,
      options.settings.merged.ui?.history?.collapseOnResume,
      options.settings.merged.ui?.history?.collapsePreviewCount,
    ],
  );

  return { handleBranch };
}
