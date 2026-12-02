/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * BackgroundTaskViewContext — React state for the Background tasks
 * dialog. Subscription plumbing (registry callbacks → entries) lives in
 * `useBackgroundTaskView`, invoked once here so it owns the single-slot
 * `setStatusChangeCallback` for the TUI's lifetime.
 *
 * 日本語
 * BackgroundTaskViewContext — 「バックグラウンドタスク」ダイアログの React 状態。購読の配線
 * （各レジストリのコールバック → entries 一覧）は `useBackgroundTaskView`（hooks/useBackgroundTaskView.ts）にあり、
 * ここで 1 回だけ呼び出すことで、1 つしか登録できない `setStatusChangeCallback` を TUI の生存期間中ずっと所有する。
 *
 * 【補足】このファイルの役割（補足）:
 * - バックグラウンドで動くサブエージェント・シェル・モニター・dream（メモリ整理）・ワークフローを 1 つの一覧として扱い、
 *   選択位置、ダイアログの表示モード（一覧 / 詳細）、フッターのピル（BackgroundTasksPill）や LiveAgentPanel の
 *   フォーカス状態を管理する。停止・再開・一時停止といった操作も提供する。
 * - BackgroundTaskViewProvider は ui/startInteractiveUI.tsx に配置され、components/background-view/ 配下の
 *   BackgroundTasksDialog・BackgroundTasksPill・LiveAgentPanel や InputPrompt.tsx、DialogManager.tsx などが利用する。
 * - ワークフローの承認待ち（pendingApprovals）を検出すると、ダイアログを自動で開いてユーザーに気づかせる。
 */

import {
  createContext,
  useContext,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  entryId,
  type DialogEntry,
  useBackgroundTaskView,
} from '../hooks/useBackgroundTaskView.js';

const debugLogger = createDebugLogger('BG_TASK_VIEW');

// ─── Types ──────────────────────────────────────────────────
// ─── 型定義 ───

// 【補足】ダイアログの表示モード。'detail-from-panel' は LiveAgentPanel から詳細を開いた場合で、
// 詳細を閉じると一覧ではなくパネルに戻る（exitDetail() 参照）。
export type BackgroundDialogMode =
  | 'closed'
  | 'list'
  | 'detail'
  | 'detail-from-panel';

export interface BackgroundTaskViewState {
  /**
   * Live snapshot of every background entry across both registries
   * (subagents + managed shells), ordered by `startTime`. Each entry carries
   * a `kind` discriminator so renderers can dispatch on agent vs shell.
   *
   * 日本語
   * 両方のレジストリ（サブエージェント + 管理対象シェル）にまたがる全バックグラウンド項目の最新スナップショット。
   * `startTime` 順に並ぶ。各項目は `kind` という判別子を持ち、描画側はエージェントかシェルかで処理を分岐できる。
   * 【補足】実際の kind は 'agent' / 'shell' / 'monitor' / 'dream' / 'workflow' の 5 種類（cancelSelected() の switch 参照）。
   */
  entries: readonly DialogEntry[];
  /** Index into `entries` for the currently focused row (0-based). （現在フォーカスしている行の `entries` 内インデックス。0 始まり） */
  selectedIndex: number;
  /** `'closed'` when the overlay isn't mounted; otherwise the active mode. （オーバーレイ非表示なら `'closed'`、それ以外は現在のモード） */
  dialogMode: BackgroundDialogMode;
  /** Convenience boolean: `dialogMode !== 'closed'`. （便利用の真偽値: `dialogMode !== 'closed'`） */
  dialogOpen: boolean;
  /**
   * True when the approval auto-surface effect opened the dialog and the
   * user has not navigated explicitly yet. Keypress dispatch is a
   * broadcast, so the dialog disarms its destructive list keys until a
   * navigation key acknowledges the auto-open (#16432).
   *
   * 日本語
   * 承認待ちの自動表示エフェクトがダイアログを開き、ユーザーがまだ明示的に操作していないとき true。
   * キー入力の配信はブロードキャストなので、ナビゲーションキーで自動表示が確認されるまで、
   * ダイアログは一覧の破壊的なキー操作（停止など）を無効化しておく（#16432）。
   * 【補足】入力欄に向けて打っていたキーが、突然開いたダイアログで誤ってタスク停止などを実行するのを防ぐため。
   */
  autoOpened: boolean;
  /**
   * True when the footer pill owns keyboard focus (highlighted, awaiting
   * Enter to open the dialog). Mirrors the Arena tab-bar focus pattern.
   *
   * 日本語
   * フッターのピル（BackgroundTasksPill）がキーボードフォーカスを持つとき true（ハイライト表示され、
   * Enter でダイアログを開くのを待っている状態）。Arena のタブバーのフォーカス方式に倣っている。
   */
  pillFocused: boolean;
  /**
   * True when LiveAgentPanel owns keyboard focus for row navigation.
   *
   * 日本語
   * LiveAgentPanel が行移動のためのキーボードフォーカスを持つとき true。
   * 【補足】livePanelSelectedIndex はそのパネル内で選択中の行。
   */
  livePanelFocused: boolean;
  livePanelSelectedIndex: number;
}

// 【補足】moveSelectionUp / moveSelectionDown は移動できたら true、端で動けなければ false を返す
// （呼び出し側は false のとき別の処理、例えばフォーカスを外すなどに回せる）。
export interface BackgroundTaskViewActions {
  moveSelectionUp(): boolean;
  moveSelectionDown(): boolean;
  openDialog(): void;
  closeDialog(): void;
  enterDetail(): void;
  exitDetail(): void;
  /** Stop or abandon the currently selected entry. （選択中の項目を停止、または破棄する） */
  cancelSelected(): void;
  /** Resume the currently selected paused entry. （選択中の一時停止中の項目を再開する） */
  resumeSelected(): Promise<void>;
  /**
   * Cooperatively pause or resume the selected workflow. Returns whether
   * the registry accepted the transition, or `null` when the keypress does
   * not apply to the selection (not a backgrounded workflow in a pausable
   * state). A `false` verdict means the run's state changed mid-race.
   *
   * 日本語
   * 選択中のワークフローを協調的に（cooperatively）一時停止 / 再開する。レジストリが状態遷移を受け付けたかを返し、
   * キー操作が選択項目に当てはまらない場合（一時停止可能な状態のバックグラウンドワークフローでない）は `null` を返す。
   * `false` は、競合の途中で実行状態が変わったことを意味する。
   */
  toggleSelectedWorkflowPause(): boolean | null;
  enterDetailFromPanel(): void;
  /** Clear the auto-open disarm after the first explicit navigation. （最初の明示的なナビゲーション後に、自動表示による無効化を解除する） */
  acknowledgeAutoOpen(): void;
  setPillFocused(focused: boolean): void;
  setLivePanelFocused(focused: boolean): void;
  setLivePanelSelectedIndex(index: number): void;
  /** Pre-select a specific entry index before opening the dialog. （ダイアログを開く前に特定の項目インデックスを選択しておく） */
  setSelectedIndex(index: number): void;
}

// ─── Context ────────────────────────────────────────────────
// ─── コンテキスト ───（状態と操作を別 Context に分け、操作だけ使うコンポーネントの再描画を減らす）

export const BackgroundTaskViewStateContext =
  createContext<BackgroundTaskViewState | null>(null);
export const BackgroundTaskViewActionsContext =
  createContext<BackgroundTaskViewActions | null>(null);

// ─── Defaults (used when no provider is mounted) ────────────
// ─── 既定値（プロバイダーがマウントされていないときに使う）───

const DEFAULT_STATE: BackgroundTaskViewState = {
  entries: [],
  selectedIndex: 0,
  dialogMode: 'closed',
  dialogOpen: false,
  autoOpened: false,
  pillFocused: false,
  livePanelFocused: false,
  livePanelSelectedIndex: 0,
};

const noop = () => {};
const noopBool = () => false;

const DEFAULT_ACTIONS: BackgroundTaskViewActions = {
  moveSelectionUp: noopBool,
  moveSelectionDown: noopBool,
  openDialog: noop,
  closeDialog: noop,
  enterDetail: noop,
  exitDetail: noop,
  enterDetailFromPanel: noop,
  acknowledgeAutoOpen: noop,
  cancelSelected: noop,
  resumeSelected: async () => {},
  toggleSelectedWorkflowPause: () => null,
  setPillFocused: noop,
  setLivePanelFocused: noop,
  setLivePanelSelectedIndex: noop,
  setSelectedIndex: noop,
};

// ─── Hooks ──────────────────────────────────────────────────
// ─── フック ───（`??` により、プロバイダー外では null の代わりに既定値を返す）

export function useBackgroundTaskViewState(): BackgroundTaskViewState {
  return useContext(BackgroundTaskViewStateContext) ?? DEFAULT_STATE;
}

export function useBackgroundTaskViewActions(): BackgroundTaskViewActions {
  return useContext(BackgroundTaskViewActionsContext) ?? DEFAULT_ACTIONS;
}

// ─── Provider ───────────────────────────────────────────────
// ─── プロバイダー ───

interface BackgroundTaskViewProviderProps {
  config?: Config;
  children: React.ReactNode;
}

export function BackgroundTaskViewProvider({
  config,
  children,
}: BackgroundTaskViewProviderProps) {
  const { entries } = useBackgroundTaskView(config ?? null);

  // 【補足】選択はインデックスと項目 ID（entryId）の両方で保持する。一覧が並べ替わっても ID で同じ項目を追跡でき、
  // 項目が消えたときはインデックスで近くの行にフォールバックする（下の selectedIndex の計算を参照）。

  const [selection, setSelection] = useState<{ index: number; id?: string }>({
    index: 0,
  });
  const setSelectedIndex = useCallback(
    (index: number) => {
      const entry = entries[index];
      setSelection({ index, id: entry ? entryId(entry) : undefined });
    },
    [entries],
  );
  const [dialogMode, setDialogMode] = useState<BackgroundDialogMode>('closed');
  const [autoOpened, setAutoOpened] = useState(false);
  const [pillFocused, setPillFocused] = useState(false);
  const [livePanelFocused, setLivePanelFocusedRaw] = useState(false);
  const [livePanelSelectedIndex, setLivePanelSelectedIndex] = useState(0);
  // 【補足】LiveAgentPanel にフォーカスを入れるときは、パネル内の選択を先頭に戻す。
  const setLivePanelFocused = useCallback((focused: boolean) => {
    setLivePanelFocusedRaw(focused);
    if (focused) setLivePanelSelectedIndex(0);
  }, []);
  const dialogOpen = dialogMode !== 'closed';
  const hasEntries = entries.length > 0;

  // Drop stale pill focus once the pill itself unmounts — i.e., when the
  // registry is empty. The pill stays rendered while terminal entries
  // exist (so the user can reopen the dialog post-termination), so we
  // intentionally do *not* drop focus on the running → terminal flip.
  // ピル自体がアンマウントされたら（＝レジストリが空になったら）古いピルのフォーカスを外す。
  // 終了状態の項目が残っている間はピルは表示されたまま（終了後もダイアログを開き直せるように）なので、
  // 実行中 → 終了状態への切り替わりでは意図的にフォーカスを外さない。
  useEffect(() => {
    if (pillFocused && !hasEntries) setPillFocused(false);
  }, [pillFocused, hasEntries]);

  // 【補足】エージェント項目がなくなったら LiveAgentPanel のフォーカスも外す。
  const hasAgentEntries = entries.some((e) => e.kind === 'agent');
  useEffect(() => {
    if (livePanelFocused && !hasAgentEntries) setLivePanelFocusedRaw(false);
  }, [livePanelFocused, hasAgentEntries]);

  // A workflow approval can only be answered from the detail view, and the
  // registry rejects the call outright when no host answers it. Surface a
  // parked approval once per approvalId so a blocked workflow shows up as a
  // selected row instead of only a footer badge. Only the queue head is
  // latchable: it is the one approval the detail view renders, so latching
  // an approval parked behind it would mark it surfaced without ever
  // displaying it, and it would never prompt once it becomes head (#16432).
  // The latch stays a set because each entry has its own head. Auto-open
  // lands in list mode, never detail: detail arms the tool confirmation with
  // focus, and a stray Enter aimed at the composer the dialog just unmounted
  // would approve the background command (#16432 R1-2). Entering detail
  // stays an explicit user navigation.
  //
  // 日本語
  // ワークフローの承認は詳細ビューからしか応答できず、応答するホストがなければレジストリは呼び出しを即座に拒否する。
  // そこで、承認待ちで止まっている承認を approvalId ごとに 1 回だけ表に出し、ブロックされたワークフローが
  // フッターのバッジだけでなく選択された行として見えるようにする。ラッチ（記録）できるのはキューの先頭だけ:
  // 詳細ビューが描画する承認はそれ 1 つなので、その後ろに並ぶ承認をラッチすると、一度も表示されないまま
  // 「表示済み」とされ、先頭になっても二度と促されなくなる（#16432）。各項目がそれぞれ先頭を持つので、ラッチは Set のまま。
  // 自動表示は詳細ではなく一覧モードで開く: 詳細はツール確認をフォーカス付きで有効化するため、ダイアログが今アンマウントした
  // 入力欄に向けた Enter が紛れ込むと、バックグラウンドのコマンドを承認してしまう（#16432 R1-2）。
  // 詳細に入るのはあくまでユーザーの明示的な操作とする。
  const surfacedApprovalIdsRef = useRef<Set<string>>(new Set());
  // Parked queue-head ids at the moment the user closed the dialog. Without
  // this, the close itself re-runs the effect, which finds the next entry
  // that still holds a parked approval and re-opens in the same frame — with
  // two parked workflows Escape looks broken and re-arms the disarm. A
  // genuinely new approval changes the snapshot and surfaces normally.
  // ユーザーがダイアログを閉じた時点の、承認待ちキュー先頭 ID の一覧。これがないと、閉じる操作自体が
  // エフェクトを再実行し、まだ承認待ちを抱える次の項目を見つけて同じフレームで再び開いてしまう。
  // 承認待ちのワークフローが 2 つあると Escape が壊れているように見え、無効化も再び有効になる。
  // 本当に新しい承認が来ればスナップショットが変わるので、通常どおり表に出る。
  // 【補足】parkedHeadIds は各ワークフローの先頭承認 ID を '|' で連結した文字列で、変化検出のためのスナップショット。
  const parkedHeadIds = entries
    .map((entry) =>
      entry.kind === 'workflow' && entry.pendingApprovals[0]
        ? entry.pendingApprovals[0].approvalId
        : '',
    )
    .join('|');
  const closedParkedHeadIdsRef = useRef<string | null>(null);
  // 【補足】自動表示エフェクト: ダイアログが閉じているときだけ動き、未表示の承認待ちを持つ最初のワークフローを選択して
  // 一覧モードで開く（autoOpened=true で破壊的キーを無効化）。ユーザーが閉じた直後で状況が変わっていなければ何もしない。
  useEffect(() => {
    if (dialogMode !== 'closed') return;
    if (closedParkedHeadIdsRef.current !== null) {
      if (closedParkedHeadIdsRef.current === parkedHeadIds) return;
      closedParkedHeadIdsRef.current = null;
    }
    const index = entries.findIndex(
      (entry) =>
        entry.kind === 'workflow' &&
        !!entry.pendingApprovals[0] &&
        !surfacedApprovalIdsRef.current.has(
          entry.pendingApprovals[0].approvalId,
        ),
    );
    const entry = entries[index];
    if (entry?.kind !== 'workflow') return;
    const approval = entry.pendingApprovals[0];
    if (!approval) return;
    surfacedApprovalIdsRef.current.add(approval.approvalId);
    setSelectedIndex(index);
    // Same invariant `openDialog` establishes: dialog open ⇒ pill unfocused.
    // The pill subscribes on `pillFocused` alone, so leaving it focused lets
    // its Enter run `openDialog()` and clear the disarm (#16432 R3-2).
    // `openDialog` と同じ不変条件: ダイアログが開いていればピルはフォーカスを持たない。
    // ピルは `pillFocused` だけを見てキーを購読するので、フォーカスを残すとピルの Enter が `openDialog()` を実行し、
    // 無効化を解除してしまう（#16432 R3-2）。
    setPillFocused(false);
    setAutoOpened(true);
    setDialogMode('list');
  }, [entries, dialogMode, parkedHeadIds, setSelectedIndex]);

  // Registry updates re-sort rows. Keep the chosen task selected by identity,
  // falling back to the stored index if that task has been removed.
  // レジストリが更新されると行が並べ替わる。選んだタスクは ID で選択し続け、そのタスクが
  // 削除されていたら保存しておいたインデックス（範囲内にクランプ）にフォールバックする。
  const identityIndex = entries.findIndex(
    (entry) => entryId(entry) === selection.id,
  );
  const selectedIndex =
    identityIndex >= 0
      ? identityIndex
      : Math.max(0, Math.min(selection.index, entries.length - 1));

  // Remember the displayed position so removal falls back near the row the
  // user last saw, even after a reorder moved the selected task.
  // 表示位置を記憶しておき、並べ替えで選択タスクが移動した後でも、削除時にはユーザーが最後に見た行の近くへ
  // フォールバックできるようにする。
  // 【補足】`current === selection` の比較で、エフェクト実行までに別の更新が入っていた場合は上書きしない。
  useEffect(() => {
    if (identityIndex < 0 || selection.index === identityIndex) return;
    setSelection((current) =>
      current === selection ? { ...current, index: identityIndex } : current,
    );
  }, [identityIndex, selection]);

  const moveSelectionUp = useCallback((): boolean => {
    if (selectedIndex <= 0) return false;
    setSelectedIndex(selectedIndex - 1);
    return true;
  }, [selectedIndex, setSelectedIndex]);

  const moveSelectionDown = useCallback((): boolean => {
    if (entries.length === 0) return false;
    if (selectedIndex >= entries.length - 1) return false;
    setSelectedIndex(selectedIndex + 1);
    return true;
  }, [entries.length, selectedIndex, setSelectedIndex]);

  // 【補足】ユーザー操作でダイアログを開く。現在の選択で ID を確定し直し、自動表示フラグを下ろし、ピルのフォーカスを外す。
  const openDialog = useCallback(() => {
    setSelectedIndex(selectedIndex);
    setAutoOpened(false);
    setDialogMode('list');
    setPillFocused(false);
  }, [selectedIndex, setSelectedIndex]);

  const closeDialog = useCallback(() => {
    // A dismissal before the acknowledgment would consume the latch with the
    // approval never seen: the dialog closes, the effect skips the latched
    // head forever and the run falls back to the badge-only hang this PR
    // removes. Swallow it like the other composer-aimed keys; Ctrl+C reaches
    // here through `closeAnyOpenDialog` too (#16432 R3-1).
    // 確認（acknowledge）前に閉じると、承認が一度も見られないままラッチを消費してしまう: ダイアログが閉じ、
    // エフェクトはラッチ済みの先頭を永遠にスキップし、実行はこの PR が解消したはずの「バッジだけで止まる」状態に戻る。
    // 入力欄向けの他のキーと同様に握りつぶす。Ctrl+C も `closeAnyOpenDialog` 経由でここに来る（#16432 R3-1）。
    if (autoOpened) return;
    closedParkedHeadIdsRef.current = parkedHeadIds;
    setAutoOpened(false);
    setDialogMode('closed');
  }, [autoOpened, parkedHeadIds]);

  const acknowledgeAutoOpen = useCallback(() => {
    setAutoOpened(false);
  }, []);

  const enterDetail = useCallback(() => {
    if (entries.length === 0) return;
    setDialogMode('detail');
  }, [entries.length]);

  const enterDetailFromPanel = useCallback(() => {
    if (entries.length === 0) return;
    setDialogMode('detail-from-panel');
  }, [entries.length]);

  // 【補足】詳細ビューを閉じる。パネルから開いた場合はダイアログごと閉じてパネルにフォーカスを戻し、
  // それ以外は一覧モードに戻る。
  const exitDetail = useCallback(() => {
    if (dialogMode === 'detail-from-panel') {
      setDialogMode('closed');
      setLivePanelFocusedRaw(true);
    } else {
      setDialogMode('list');
    }
  }, [dialogMode]);

  // 【補足】選択中の項目を種類（kind）ごとの方法で停止する。一時停止中のエージェントは停止ではなく破棄（abandon）する。
  const cancelSelected = useCallback(() => {
    if (!config) return;
    const target = entries[selectedIndex];
    if (!target) return;
    if (target.kind === 'agent' && target.status === 'paused') {
      config.abandonBackgroundAgent(target.agentId);
      return;
    }
    // Registry cancel paths are no-ops outside their actionable states,
    // so no pre-check here. Shell cancel goes through
    // requestCancel — it triggers the AbortController only and lets the
    // spawn's settle path record the real terminal moment + outcome
    // (mirrors the task_stop tool path in #3687). Monitor cancel is
    // synchronous: settle + abort happen inside the registry's cancel(),
    // matching its own task_stop path.
    // レジストリの cancel 系処理は、操作可能な状態以外では何もしない（no-op）ので、ここで事前チェックはしない。
    // シェルの停止は requestCancel 経由: AbortController を発火させるだけで、実際の終了時刻と結果の記録は
    // 起動側（spawn）の決着処理に任せる（#3687 の task_stop ツールの経路と同じ）。モニターの停止は同期的で、
    // レジストリの cancel() 内で決着と中断の両方が行われる（こちらも自身の task_stop 経路と同じ）。
    switch (target.kind) {
      case 'agent':
        config.getBackgroundTaskRegistry().cancel(target.agentId);
        break;
      case 'shell':
        config.getBackgroundShellRegistry().requestCancel(target.shellId);
        break;
      case 'monitor':
        config.getMonitorRegistry().cancel(target.monitorId);
        break;
      case 'dream': {
        // Aborts the dream fork-agent via MemoryManager.cancelTask;
        // the manager flips status to 'cancelled' before aborting, and
        // the runDream finally block releases the consolidation lock as
        // the agent unwinds. Same one-shot fire-and-forget shape as
        // shell.requestCancel above.
        //
        // cancelTask returns false in the contract-violation path
        // (running record without an AbortController). Today this is
        // unreachable because the controller is registered before
        // storeWith fires the notify, but if a future refactor
        // breaks the invariant a silent ignore here would let the
        // user think the cancel took. Log + leave the dialog open.
        //
        // 日本語
        // MemoryManager.cancelTask 経由で dream（メモリ整理）のフォークエージェントを中断する。マネージャーは中断前に
        // 状態を 'cancelled' に切り替え、エージェントの巻き戻り中に runDream の finally ブロックが統合ロックを解放する。
        // 上の shell.requestCancel と同じ、1 回きりの撃ちっぱなし（fire-and-forget）の形。
        //
        // cancelTask は契約違反の経路（AbortController を持たない実行中レコード）では false を返す。
        // 現状は、storeWith が通知を発火する前にコントローラーが登録されるので到達しないが、将来のリファクタリングで
        // この不変条件が崩れた場合、ここで黙って無視すると、ユーザーは停止できたと思い込んでしまう。
        // そのためログを残し、ダイアログは開いたままにする。
        const ok = config.getMemoryManager().cancelTask(target.dreamId);
        if (!ok) {
          debugLogger.warn(
            `cancelSelected: dream task ${target.dreamId} could not be cancelled ` +
              `(internal state inconsistency — see MemoryManager.cancelTask warn).`,
          );
        }
        break;
      }
      case 'workflow':
        // Aborts the orchestrator + in-flight dispatches via the
        // registry's cancel — rejects queued work, flips status to
        // 'cancelled', and signals
        // the AbortController the WorkflowTool wired into the run.
        // The tool's catch arm sees signal.aborted and records the
        // terminal in the registry; the registry.cancel here is the
        // first half of that race (idempotent on either ordering).
        // レジストリの cancel 経由で、オーケストレーターと実行中のディスパッチを中断する。キュー済みの作業を拒否し、
        // 状態を 'cancelled' にし、WorkflowTool が実行に結び付けた AbortController にシグナルを送る。
        // ツールの catch 節は signal.aborted を見てレジストリに終了を記録する。ここでの registry.cancel は
        // その競合の前半にあたる（どちらの順序でも冪等）。
        config.getWorkflowRunRegistry().cancel(target.runId, Date.now());
        break;
      default: {
        // 【補足】網羅性チェック（exhaustiveness check）: すべての kind を case で処理していれば target は never 型になる。
        // DialogEntry に新しい kind が追加されて case が漏れると、ここでコンパイルエラーになって気づける。
        const _exhaustive: never = target;
        throw new Error(
          `cancelSelected: unknown DialogEntry kind: ${JSON.stringify(_exhaustive)}`,
        );
      }
    }
  }, [config, entries, selectedIndex]);

  // 【補足】選択中のエージェントが一時停止中で、再開を妨げる理由（resumeBlockedReason）がなければ再開する。
  const resumeSelected = useCallback(async () => {
    if (!config) return;
    const target = entries[selectedIndex];
    if (
      !target ||
      target.kind !== 'agent' ||
      target.status !== 'paused' ||
      target.resumeBlockedReason
    ) {
      return;
    }
    await config.resumeBackgroundAgent(target.agentId);
  }, [config, entries, selectedIndex]);

  const toggleSelectedWorkflowPause = useCallback((): boolean | null => {
    if (!config) return null;
    const target = entries[selectedIndex];
    if (!target || target.kind !== 'workflow' || !target.isBackgrounded) {
      return null;
    }
    const registry = config.getWorkflowRunRegistry();
    if (target.status === 'running') return registry.pause(target.runId);
    if (target.status === 'paused') return registry.resume(target.runId);
    // R12 (doudouOUC): `pausing` can last a full subagent dispatch, so a
    // silent keypress reads as a stuck UI. The registry refuses the
    // transition (returns false), which lights the existing rejection
    // flash — same surface as any other refused pause/resume.
    // R12（doudouOUC 氏の指摘）: `pausing`（一時停止処理中）はサブエージェントの 1 回のディスパッチ全体の間続きうるので、
    // キーを押しても無反応だと UI が固まったように見える。レジストリはこの遷移を拒否（false を返す）し、
    // 既存の拒否フラッシュ表示が点灯する — 他の拒否された一時停止/再開と同じ見え方になる。
    if (target.status === 'pausing') return registry.pause(target.runId);
    return null;
  }, [config, entries, selectedIndex]);

  const state: BackgroundTaskViewState = useMemo(
    () => ({
      entries,
      selectedIndex,
      dialogMode,
      dialogOpen,
      autoOpened,
      pillFocused,
      livePanelFocused,
      livePanelSelectedIndex,
    }),
    [
      entries,
      selectedIndex,
      dialogMode,
      dialogOpen,
      autoOpened,
      pillFocused,
      livePanelFocused,
      livePanelSelectedIndex,
    ],
  );

  const actions: BackgroundTaskViewActions = useMemo(
    () => ({
      moveSelectionUp,
      moveSelectionDown,
      openDialog,
      closeDialog,
      enterDetail,
      enterDetailFromPanel,
      exitDetail,
      acknowledgeAutoOpen,
      cancelSelected,
      resumeSelected,
      toggleSelectedWorkflowPause,
      setPillFocused,
      setLivePanelFocused,
      setLivePanelSelectedIndex,
      setSelectedIndex,
    }),
    [
      moveSelectionUp,
      moveSelectionDown,
      openDialog,
      closeDialog,
      enterDetail,
      enterDetailFromPanel,
      exitDetail,
      acknowledgeAutoOpen,
      cancelSelected,
      resumeSelected,
      toggleSelectedWorkflowPause,
      setPillFocused,
      setLivePanelFocused,
      setLivePanelSelectedIndex,
      setSelectedIndex,
    ],
  );

  return (
    <BackgroundTaskViewStateContext.Provider value={state}>
      <BackgroundTaskViewActionsContext.Provider value={actions}>
        {children}
      </BackgroundTaskViewActionsContext.Provider>
    </BackgroundTaskViewStateContext.Provider>
  );
}
