/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Presentational transcript renderer for a single AgentCore. Subscribes
 * to the core's event emitter internally and force-renders on updates,
 * so consumers only pass state props and don't wire their own listeners.
 *
 * 日本語
 * 1 つの AgentCore の会話履歴（transcript）を描画する表示用コンポーネント。
 * コアのイベントエミッター（event emitter）を内部で購読し、更新時に強制再描画するため、
 * 利用側は状態の props を渡すだけでよく、自前でリスナーを配線する必要がない。
 */

// 【補足】このファイルの役割:
// - Arena / チームメイトなどのサブエージェント 1 体分の会話（ユーザー発言・モデル応答・ツール呼び出し）
//   をメイン画面と同じ HistoryItemDisplay で描画する。
// - 呼び出し元: ./AgentChatView.tsx（Arena タブ。interactiveAgent あり＝ライブ表示）。
//   interactiveAgent を省略すると読み取り専用の transcript 表示になる。
// - データ変換は ./agentHistoryAdapter.ts の agentMessagesToHistoryItems() が担当する。
// - 描画経路は 2 つ: (1) VP（仮想ビューポート）モード＝ScrollableList で画面全体を自前スクロール、
//   (2) 従来モード＝Ink の <Static> に確定済み項目を書き出し、端末ネイティブのスクロールバックに任せる。
// - Ink は React の仕組みで端末 UI を描くライブラリ。<Box>/<Text> は HTML の div/span に相当する。

import { Box, Text, Static } from 'ink';
import { useMemo, useState, useEffect, useCallback, useRef } from 'react';
import type { AgentCore } from '@qwen-code/qwen-code-core/agents/runtime/agent-core.js';
import { AgentEventType } from '@qwen-code/qwen-code-core/agents/runtime/agent-events.js';
import type { AgentStatusChangeEvent } from '@qwen-code/qwen-code-core/agents/runtime/agent-events.js';
import type { AgentInteractive } from '@qwen-code/qwen-code-core/agents/runtime/agent-interactive.js';
import { AgentStatus } from '@qwen-code/qwen-code-core/agents/runtime/agent-types.js';
import { getGitBranch } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import { useUIState } from '../../contexts/UIStateContext.js';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';
import { useKeypress } from '../../hooks/useKeypress.js';
import { useAgentViewActions } from '../../contexts/AgentViewContext.js';
import { HistoryItemDisplay } from '../HistoryItemDisplay.js';
import { useThoughtExpanded } from '../../contexts/ThoughtExpandedContext.js';
import { ToolCallStatus, type HistoryItem } from '../../types.js';
import { theme } from '../../semantic-colors.js';
import { RespondingSpinner } from '../RespondingSpinner.js';
import { agentMessagesToHistoryItems } from './agentHistoryAdapter.js';
import { AgentHeader } from './AgentHeader.js';
import { buildThoughtHeadIdMap } from '../../utils/historyUtils.js';
import {
  ScrollableList,
  SCROLL_TO_ITEM_END,
  type ScrollableListRef,
} from '../shared/ScrollableList.js';
import { TextSelectionController } from '../../selection/use-text-selection.js';
import { ContentMouseController } from '../../context-menu/ContentMouseController.js';
import { useContextMenu } from '../../context-menu/ContextMenuContext.js';

// Virtual-viewport item wrapper for the VP scroll path. `pending` preserves
// the committed/live split: items from an executing/confirming tool group
// onward render through the interactive path so approval dialogs keep
// receiving input inside the viewport (same contract as the `<Static>` path).
//
// 日本語
// VP（仮想ビューポート）スクロール経路で使う、表示項目のラッパー型。`pending` は
// 「確定済み（committed）／ライブ（live）」の区別を保持する。実行中・確認待ちのツールグループ
// 以降の項目はインタラクティブな経路で描画され、承認ダイアログがビューポート内でも入力を
// 受け取り続けられる（`<Static>` 経路と同じ約束事）。
// 【補足】TypeScript の判別可能ユニオン型（discriminated union）。`kind` の値で型が絞り込まれる
// （Java の sealed interface + record の組み合わせに近い）。
type AgentVpItem =
  | { kind: 'header' }
  | { kind: 'history'; item: HistoryItem; pending: boolean }
  | { kind: 'spinner' };

// Pure functions with no closure deps — defined outside the component so
// they are stable references and never invalidate useMemo deps (mirrors
// MainContent's virtual-path helpers).
//
// 日本語
// クロージャに依存しない純粋関数。コンポーネント外で定義することで参照が常に同一となり、
// useMemo の依存配列を無効化しない（MainContent の仮想経路ヘルパーと同じ方針）。
// 【補足】estimatedHeight は描画前の高さ見積もり（先頭のヘッダーは 4 行、他は 3 行）、
// isStatic は「もう変化しない項目か」を ScrollableList に伝える判定。
const agentVpEstimatedHeight = (index: number) => (index === 0 ? 4 : 3);
const agentVpKeyExtractor = (vpItem: AgentVpItem) =>
  vpItem.kind === 'header'
    ? 'agent-header'
    : vpItem.kind === 'spinner'
      ? 'agent-spinner'
      : // Adapter ids are index-stable across the pending→committed
        // transition, so the key must not encode pending-ness.
        // （アダプターの id は pending→確定 の遷移をまたいでもインデックス基準で安定しているので、
        // key に pending かどうかを含めてはならない。含めると遷移時に再マウントされる。）
        `h-${vpItem.item.id}`;
const agentVpIsStatic = (vpItem: AgentVpItem) =>
  vpItem.kind === 'header' || (vpItem.kind === 'history' && !vpItem.pending);

export interface AgentChatContentProps {
  /** The agent's AgentCore — the source of truth for transcript state. （エージェントの AgentCore。会話履歴状態の唯一の情報源） */
  core: AgentCore;
  /**
   * The InteractiveAgent wrapper, if any. Present for live arena tabs;
   * omit for read-only transcript surfaces. When provided, drives the
   * spinner and the embedded-shell affordance — all reads happen inside
   * this component, which re-renders on the relevant events, so state
   * stays fresh without plumbing props from an ancestor that doesn't
   * subscribe.
   *
   * 日本語
   * InteractiveAgent ラッパー（あれば）。ライブの Arena タブでは渡され、読み取り専用の
   * transcript 表示では省略する。渡された場合はスピナーと埋め込みシェル操作を制御する。
   * 読み取りはすべてこのコンポーネント内で行い、関連イベントで再描画されるため、
   * イベントを購読していない祖先から props を中継しなくても状態は最新に保たれる。
   */
  interactiveAgent?: AgentInteractive | null;
  /** Stable identifier used for memo keys and the Static remount key. （メモ化キーと Static の再マウントキーに使う安定した識別子） */
  instanceKey: string;
  /** Optional display name shown in the header. （ヘッダーに表示する任意の表示名） */
  modelName?: string;
}

export const AgentChatContent = ({
  core,
  interactiveAgent,
  instanceKey,
  modelName,
}: AgentChatContentProps) => {
  const readonly = !interactiveAgent;
  const uiState = useUIState();
  const {
    historyRemountKey,
    availableTerminalHeight,
    constrainHeight,
    dialogsVisible,
    // VP mode owns the whole screen — no terminal-native scrollback — so
    // the transcript gets the same scrollable virtual viewport the main
    // conversation view uses (#9507).
    // （VP モードは画面全体を占有し端末ネイティブのスクロールバックが無いため、会話履歴にも
    // メイン会話画面と同じスクロール可能な仮想ビューポートを与える。）
    // 【補足】分割代入で `useTerminalBuffer` を `useVirtualScroll` という別名で取り出している。
    useTerminalBuffer: useVirtualScroll,
  } = uiState;
  const { columns: terminalWidth } = useTerminalSize();
  // Ctrl+O full-detail, matching MainContent. Thinking blocks in this view
  // already honored the toggle (HistoryItemDisplay reads the context itself),
  // but the tool side never received it — so a truncated args row could
  // advertise `(ctrl+o)` for a key that did nothing here.
  //
  // 日本語
  // Ctrl+O の全詳細表示（MainContent と同じ）。この画面の思考（thinking）ブロックは既に
  // このトグルに従っていた（HistoryItemDisplay がコンテキストを自分で読む）が、ツール側には
  // 渡されていなかった。そのため切り詰められた引数行が、ここでは何も起きないキーとして
  // `(ctrl+o)` を案内してしまうことがあった。
  const { allExpanded: fullDetail } = useThoughtExpanded();
  // An open right-click menu owns the pointer and keyboard: the viewport goes
  // quiet so scroll keys and wheel ticks don't leak into the content under it.
  // The selection controller only PAUSES — deactivating clears the selection
  // the menu's Copy Selection offers. The mouse controller itself stays
  // ungated: it owns the open menu's pointer interaction and closes it.
  //
  // 日本語
  // 右クリックメニューが開いている間はポインターとキーボードをメニューが占有する。
  // ビューポートは静かにして、スクロールキーやホイールが下のコンテンツに漏れないようにする。
  // テキスト選択コントローラーは「一時停止」だけ行う（無効化すると、メニューの
  // 「Copy Selection」が対象とする選択範囲が消えてしまうため）。マウスコントローラー自体は
  // 制限しない（開いたメニューのポインター操作を担い、メニューを閉じる役割があるため）。
  const { menu: contextMenuOpen } = useContextMenu();
  const contentWidth = terminalWidth - 4;
  const scrollRef = useRef<ScrollableListRef<AgentVpItem>>(null);

  // Force re-render on message updates and status changes.
  // STREAM_TEXT is deliberately excluded — model text is shown only after
  // each round completes (via committed messages), avoiding per-chunk re-renders.
  //
  // 日本語
  // メッセージ更新やステータス変化のたびに強制再描画する。
  // STREAM_TEXT（ストリーミングのテキスト断片）は意図的に除外している。モデルのテキストは
  // 各ラウンド完了後に確定メッセージとしてのみ表示し、チャンクごとの再描画を避ける。
  // 【補足】AgentCore は React の state ではなく独自の可変データを持つため、React に変更を
  // 知らせる手段として「ダミーの state（renderTick）を増やす」手法を使っている。
  const [, setRenderTick] = useState(0);
  const tickRef = useRef(0);
  const forceRender = useCallback(() => {
    tickRef.current += 1;
    setRenderTick(tickRef.current);
  }, []);

  // 【補足】core のイベントエミッター（Node.js の EventEmitter 相当）に各イベントのリスナーを登録し、
  // useEffect のクリーンアップ関数（return した関数）でアンマウント時／core 変更時に解除する。
  // 解除しないとリスナーが残り続け、メモリリークやアンマウント後の setState が発生する。
  useEffect(() => {
    const emitter = core.getEventEmitter();

    const onStatusChange = (_event: AgentStatusChangeEvent) => forceRender();
    const onToolCall = () => forceRender();
    const onToolResult = () => forceRender();
    const onRoundEnd = () => forceRender();
    const onApproval = () => forceRender();
    const onOutputUpdate = () => forceRender();
    const onFinish = () => forceRender();

    emitter.on(AgentEventType.STATUS_CHANGE, onStatusChange);
    emitter.on(AgentEventType.TOOL_CALL, onToolCall);
    emitter.on(AgentEventType.TOOL_RESULT, onToolResult);
    emitter.on(AgentEventType.ROUND_END, onRoundEnd);
    emitter.on(AgentEventType.TOOL_WAITING_APPROVAL, onApproval);
    emitter.on(AgentEventType.TOOL_OUTPUT_UPDATE, onOutputUpdate);
    emitter.on(AgentEventType.FINISH, onFinish);

    return () => {
      emitter.off(AgentEventType.STATUS_CHANGE, onStatusChange);
      emitter.off(AgentEventType.TOOL_CALL, onToolCall);
      emitter.off(AgentEventType.TOOL_RESULT, onToolResult);
      emitter.off(AgentEventType.ROUND_END, onRoundEnd);
      emitter.off(AgentEventType.TOOL_WAITING_APPROVAL, onApproval);
      emitter.off(AgentEventType.TOOL_OUTPUT_UPDATE, onOutputUpdate);
      emitter.off(AgentEventType.FINISH, onFinish);
    };
  }, [core, forceRender]);

  const messages = core.getMessages();
  const pendingApprovals = core.getPendingApprovals();
  const liveOutputs = core.getLiveOutputs();
  const shellPids = core.getShellPids();

  // Read status/PTY/timing state fresh on every render — this component
  // re-renders on STATUS_CHANGE/TOOL_CALL/TOOL_OUTPUT_UPDATE so the reads
  // stay current without prop plumbing from a non-subscribed ancestor.
  //
  // 日本語
  // ステータス・PTY・実行時間の状態は毎回の描画で最新値を読む。このコンポーネントは
  // STATUS_CHANGE/TOOL_CALL/TOOL_OUTPUT_UPDATE で再描画されるため、購読していない祖先から
  // props を中継しなくても値は最新に保たれる。
  // 【補足】interactiveAgent が無い（読み取り専用）場合は `?.` で undefined になり、`??` により
  // COMPLETED とみなす（スピナーを出さない）。activePtyId は実行中シェルの PTY（疑似端末）の
  // 先頭 1 つ、無ければ null。
  const status = interactiveAgent?.getStatus() ?? AgentStatus.COMPLETED;
  const executionStartTimes = interactiveAgent?.getExecutionStartTimes();
  const activePtyId =
    shellPids.size > 0
      ? ((shellPids.values().next().value as number | undefined) ?? null)
      : null;
  const isRunning =
    status === AgentStatus.RUNNING || status === AgentStatus.INITIALIZING;

  // Embedded-shell focus (Ctrl+F toggle). Lives here so the auto-reset
  // effect sees a fresh activePtyId — AgentChatView above us doesn't
  // subscribe to agent events, so driving this from there would leave
  // focus stuck on a terminated PTY.
  //
  // 日本語
  // 埋め込みシェルへのフォーカス（Ctrl+F で切り替え）。自動リセットの effect が最新の
  // activePtyId を見られるようにここに置く。上位の AgentChatView はエージェントのイベントを
  // 購読していないため、そこで管理すると終了済みの PTY にフォーカスが残ったままになる。
  const [embeddedShellFocused, setEmbeddedShellFocused] = useState(false);
  const { setAgentShellFocused } = useAgentViewActions();

  useEffect(() => {
    if (readonly) return;
    setAgentShellFocused(embeddedShellFocused);
    // Intentionally not resetting on unmount: calling setState on a parent
    // context provider during effect cleanup triggers React error #185
    // ("Cannot update a component while rendering a different component")
    // when both child and provider unmount in the same commit phase.
    // （アンマウント時に意図的にリセットしない。effect のクリーンアップ中に親のコンテキスト
    // プロバイダーへ setState すると、子とプロバイダーが同じコミットフェーズでアンマウントされる場合に
    // React エラー #185 が発生するため。）
    // 【補足】フォーカス状態を AgentViewContext に共有し、タブバーや入力欄がキー入力を譲るのに使う。
  }, [embeddedShellFocused, readonly, setAgentShellFocused]);

  // 【補足】シェルが終了して PTY が無くなったら、埋め込みシェルのフォーカスを自動で外す。
  useEffect(() => {
    if (!activePtyId) setEmbeddedShellFocused(false);
  }, [activePtyId]);

  useKeypress(
    (key) => {
      if (readonly) return;
      if (key.ctrl && key.name === 'f') {
        if (activePtyId || embeddedShellFocused) {
          setEmbeddedShellFocused((prev) => !prev);
        }
      }
    },
    // An open right-click menu owns the keys, and KeypressContext broadcasts
    // without consuming, so this subscriber has to go quiet itself: flipping
    // embedded-shell focus deactivates both controllers below, which closes
    // the menu and CLEARS the selection its Copy Selection item offers.
    // （右クリックメニューが開いている間はメニューがキーを所有する。KeypressContext は
    // キーを消費せず全購読者へ配信するため、この購読者が自分で黙る必要がある。埋め込みシェルの
    // フォーカスを切り替えると下の両コントローラーが無効化され、メニューが閉じて、
    // Copy Selection が対象とする選択範囲が消えてしまう。）
    { isActive: !readonly && contextMenuOpen === null },
  );

  // tickRef.current in deps ensures we rebuild when events fire even if
  // messages.length and pendingApprovals.size haven't changed (e.g. a
  // tool result updates an existing entry in place).
  //
  // 日本語
  // 依存配列に tickRef.current を入れることで、messages.length や pendingApprovals.size が
  // 変わらない場合（例: ツール結果が既存エントリをその場で更新した）でもイベント発火時に再構築する。
  // 【補足】AgentMessage[] → HistoryItem[] 変換（agentHistoryAdapter.ts）の結果をメモ化している。
  const allItems = useMemo(
    () =>
      agentMessagesToHistoryItems(
        messages,
        pendingApprovals,
        liveOutputs,
        shellPids,
        executionStartTimes,
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      instanceKey,
      messages.length,
      pendingApprovals.size,
      liveOutputs.size,
      shellPids.size,
      executionStartTimes?.size,
      tickRef.current,
    ],
  );

  // Any tool_group with an Executing or Confirming tool — plus everything
  // after it — stays in the live area so confirmation dialogs remain
  // interactive (Ink's <Static> cannot receive input).
  //
  // 日本語
  // 実行中（Executing）または確認待ち（Confirming）のツールを含む tool_group と、それ以降の
  // 全項目はライブ領域に残し、確認ダイアログが操作可能なままにする（Ink の <Static> は入力を受け取れない）。
  // 【補足】末尾から逆順に探し、該当する最も後ろの位置を分割点にする。該当なしなら全件が確定済み。
  const splitIndex = useMemo(() => {
    for (let idx = allItems.length - 1; idx >= 0; idx--) {
      const item = allItems[idx]!;
      if (
        item.type === 'tool_group' &&
        item.tools.some(
          (t) =>
            t.status === ToolCallStatus.Executing ||
            t.status === ToolCallStatus.Confirming,
        )
      ) {
        return idx;
      }
    }
    return allItems.length;
  }, [allItems]);

  const committedItems = allItems.slice(0, splitIndex);
  const pendingItems = allItems.slice(splitIndex);

  const thoughtHeadIdByItem = useMemo(
    () => buildThoughtHeadIdMap(allItems),
    [allItems],
  );

  const agentWorkingDir = core.runtimeContext.getTargetDir() ?? '';
  // Cache the branch — it won't change during the agent's lifetime and
  // getGitBranch uses synchronous execSync which blocks the render loop.
  // （ブランチ名はキャッシュする。エージェントの生存期間中に変わらず、getGitBranch は
  // 同期的な execSync を使うため描画ループをブロックしてしまう。）
  const agentGitBranch = useMemo(
    () => (agentWorkingDir ? getGitBranch(agentWorkingDir) : ''),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [instanceKey],
  );

  const agentModelId = core.modelConfig.model ?? '';

  // ── VP (Virtualized History) path ───────────────────────────────────
  // The whole transcript — header, committed items, live items, spinner —
  // lives in one scrollable viewport pinned to the tail, so Page Up /
  // Page Down / wheel can reach earlier output even though the app owns
  // the screen. The legacy `<Static>` path below is unchanged for
  // `useTerminalBuffer: false`, where terminal-native scrollback works.
  //
  // 日本語
  // ── VP（仮想化履歴）経路 ──
  // ヘッダー・確定済み項目・ライブ項目・スピナーを含む会話履歴全体を、末尾に固定された 1 つの
  // スクロール可能なビューポートに置く。アプリが画面を占有していても Page Up / Page Down /
  // ホイールで過去の出力に戻れる。下の従来の `<Static>` 経路は `useTerminalBuffer: false`
  // （端末ネイティブのスクロールバックが使える）向けにそのまま残している。
  const virtualItems = useMemo(
    (): AgentVpItem[] => [
      { kind: 'header' },
      ...allItems.map((item, idx) => ({
        kind: 'history' as const,
        item,
        pending: idx >= splitIndex,
      })),
      ...(isRunning ? [{ kind: 'spinner' as const }] : []),
    ],
    [allItems, splitIndex, isRunning],
  );

  // 【補足】VP 項目 1 つを描画する関数。pending 項目は isPending=true・isFocused 等を渡して
  // 確認ダイアログやシェル入力を操作可能にし、確定済み項目は静的表示に必要な props だけ渡す。
  const renderVirtualItem = useCallback(
    ({ item: vpItem }: { item: AgentVpItem }) => {
      if (vpItem.kind === 'header') {
        return (
          <AgentHeader
            modelId={agentModelId}
            modelName={modelName}
            workingDirectory={agentWorkingDir}
            gitBranch={agentGitBranch}
          />
        );
      }
      if (vpItem.kind === 'spinner') {
        return (
          <Box marginX={2} marginTop={1}>
            <RespondingSpinner />
          </Box>
        );
      }
      if (vpItem.pending) {
        return (
          <HistoryItemDisplay
            item={vpItem.item}
            isPending={true}
            terminalWidth={terminalWidth}
            mainAreaWidth={contentWidth}
            fullDetail={fullDetail}
            availableTerminalHeight={
              constrainHeight ? availableTerminalHeight : undefined
            }
            isFocused={!readonly}
            activeShellPtyId={activePtyId}
            embeddedShellFocused={embeddedShellFocused}
          />
        );
      }
      return (
        <HistoryItemDisplay
          item={vpItem.item}
          isPending={false}
          terminalWidth={terminalWidth}
          mainAreaWidth={contentWidth}
          thoughtHeadId={thoughtHeadIdByItem.get(vpItem.item)}
          fullDetail={fullDetail}
        />
      );
    },
    [
      agentModelId,
      modelName,
      agentWorkingDir,
      agentGitBranch,
      terminalWidth,
      contentWidth,
      constrainHeight,
      availableTerminalHeight,
      readonly,
      fullDetail,
      activePtyId,
      embeddedShellFocused,
      thoughtHeadIdByItem,
    ],
  );

  // A teammate's pending tool approval renders its ToolConfirmationMessage as
  // a tail item INSIDE this windowed viewport, and `dialogsVisible` is derived
  // from main-app dialog state only (AppContainer.tsx) — a scheduler approval
  // never reaches it. On the legacy `<Static>` path below, pending items are
  // rendered outside `<Static>` so they can never scroll away; the VP path has
  // no such guarantee. Scrolling the tail out of `[renderRangeStart,
  // renderRangeEnd]` unmounts the dialog together with its `useKeypress`
  // subscription, which blocks the agent round with nothing on screen to
  // answer and no timeout to recover it.
  //
  // 日本語
  // チームメイトの保留中ツール承認は、ToolConfirmationMessage をこのウィンドウ化された
  // ビューポート「内」の末尾項目として描画する。一方 `dialogsVisible` はメインアプリの
  // ダイアログ状態（AppContainer.tsx）からのみ導出され、スケジューラーの承認は反映されない。
  // 従来の `<Static>` 経路では pending 項目は `<Static>` の外に描画されるのでスクロールで
  // 消えることはないが、VP 経路にはその保証がない。末尾が `[renderRangeStart, renderRangeEnd]`
  // の範囲外へスクロールされると、ダイアログはその `useKeypress` 購読ごとアンマウントされ、
  // 画面上に応答手段もタイムアウトによる回復手段もないままエージェントのラウンドがブロックされる。
  const approvalPending = pendingApprovals.size > 0;

  // Two halves, both required. Quieting the viewport alone would trap a user
  // who scrolled up BEFORE the approval arrived — the dialog is already out of
  // the render window and, with the scroll keys now dead, could never be
  // brought back. So pull the tail into view first, then take the keys away.
  //
  // 日本語
  // 2 つの対策の両方が必要。ビューポートを静かにするだけだと、承認が届く「前に」上へ
  // スクロールしていたユーザーが閉じ込められる（ダイアログは既に描画範囲外で、スクロールキーも
  // 無効なので二度と表示できない）。そこで、まず末尾を表示範囲に引き戻し、その後キーを取り上げる。
  // 【補足】approvalScrolledRef は「この承認待ちに対して一度だけ scrollToEnd する」ためのフラグ。
  // 承認が無くなったらリセットし、次の承認で再びスクロールする。
  const approvalScrolledRef = useRef(false);
  useEffect(() => {
    if (!useVirtualScroll) return;
    if (!approvalPending) {
      approvalScrolledRef.current = false;
      return;
    }
    if (approvalScrolledRef.current) return;
    approvalScrolledRef.current = true;
    scrollRef.current?.scrollToEnd();
  }, [approvalPending, useVirtualScroll]);

  // 【補足】VP 経路の描画。ScrollableList はダイアログ表示中・埋め込みシェル操作中・承認待ち・
  // 右クリックメニュー表示中はフォーカスを持たない（スクロールキーを奪わない）。
  // TextSelectionController（マウスでのテキスト選択）と ContentMouseController（リンククリック・
  // 右クリックメニュー）を併せてマウントする。
  // （下の JSX コメント「SGR mouse tracking is armed…」の訳）SGR マウストラッキングは上の
  // ScrollableList が有効化し、端末からマウス操作を奪う。トラッキングで失われる機能＝OSC 8
  // リンクのクリックと右クリックのコンテキストメニューを取り戻すコントローラーを、MainContent の
  // VP 経路と同様にマウントする。メニュー自体は、このタブの上位にある DefaultAppLayout の共有
  // <ContextMenuOverlay /> が描画する。
  if (useVirtualScroll) {
    return (
      <>
        <ScrollableList
          ref={scrollRef}
          hasFocus={
            !dialogsVisible &&
            !embeddedShellFocused &&
            !approvalPending &&
            contextMenuOpen === null
          }
          data={virtualItems}
          renderItem={renderVirtualItem}
          estimatedItemHeight={agentVpEstimatedHeight}
          keyExtractor={agentVpKeyExtractor}
          initialScrollIndex={virtualItems.length <= 1 ? 0 : SCROLL_TO_ITEM_END}
          isStaticItem={agentVpIsStatic}
          containerHeight={Math.max(0, availableTerminalHeight ?? 0)}
          showScrollbar={uiState.showScrollbar ?? true}
        />
        <TextSelectionController
          isActive={!dialogsVisible && !embeddedShellFocused}
          eventsPaused={contextMenuOpen !== null}
          getViewportRect={() => scrollRef.current?.getViewportRect() ?? null}
          getScrollState={() =>
            scrollRef.current?.getScrollState() ?? {
              scrollTop: 0,
              scrollHeight: 0,
              innerHeight: 0,
            }
          }
          hitTestScrollbar={(location) =>
            scrollRef.current?.hitTestScrollbar(location) ?? false
          }
        />
        {/* SGR mouse tracking is armed by ScrollableList above, which takes
            the mouse away from the terminal. Mount the controller that gives
            back what tracking costs — OSC 8 link clicks and the right-click
            context menu — exactly as MainContent does on its VP path. The
            menu itself is painted by the shared <ContextMenuOverlay /> in
            DefaultAppLayout, which sits above this tab. */}
        <ContentMouseController
          isActive={!dialogsVisible && !embeddedShellFocused}
          getViewportRect={() => scrollRef.current?.getViewportRect() ?? null}
          hitTestScrollbar={(location) =>
            scrollRef.current?.hitTestScrollbar(location) ?? false
          }
        />
      </>
    );
  }

  // 【補足】従来経路（useTerminalBuffer: false）。確定済み項目は <Static> で一度だけ端末に
  // 書き出し（以後は再描画しない）、pending 項目とスピナーはその下のライブ領域で毎回描画する。
  // （下の JSX コメントの訳）
  // - 「Committed message history…」: 確定済みメッセージ履歴。key に historyRemountKey を含める。
  //   refreshStatic() が端末をクリアするとこのキーが更新され、Static が再マウントされて
  //   クリア後の画面に全項目を再出力する。
  // - 「Live area…」: ライブ領域＝確認待ちまたは実行中のツールグループ。確認ダイアログを
  //   操作可能にするため Static の外に置く必要がある。
  // - 「Spinner」: 実行中スピナー。
  return (
    <Box flexDirection="column">
      {/* Committed message history.
          key includes historyRemountKey: when refreshStatic() clears the
          terminal it bumps the key, forcing Static to remount and re-emit
          all items on the cleared screen. */}
      <Static
        key={`agent-${instanceKey}-${historyRemountKey}`}
        items={[
          <AgentHeader
            key="agent-header"
            modelId={agentModelId}
            modelName={modelName}
            workingDirectory={agentWorkingDir}
            gitBranch={agentGitBranch}
          />,
          ...committedItems.map((item) => (
            <HistoryItemDisplay
              key={item.id}
              item={item}
              isPending={false}
              terminalWidth={terminalWidth}
              mainAreaWidth={contentWidth}
              thoughtHeadId={thoughtHeadIdByItem.get(item)}
              fullDetail={fullDetail}
            />
          )),
        ]}
      >
        {(item) => item}
      </Static>

      {/* Live area — tool groups awaiting confirmation or still executing.
          Must remain outside Static so confirmation dialogs are interactive. */}
      {pendingItems.map((item) => (
        <HistoryItemDisplay
          key={item.id}
          item={item}
          isPending={true}
          terminalWidth={terminalWidth}
          mainAreaWidth={contentWidth}
          fullDetail={fullDetail}
          availableTerminalHeight={
            constrainHeight ? availableTerminalHeight : undefined
          }
          isFocused={!readonly}
          activeShellPtyId={activePtyId}
          embeddedShellFocused={embeddedShellFocused}
        />
      ))}

      {/* Spinner */}
      {isRunning && (
        <Box marginX={2} marginTop={1}>
          <RespondingSpinner />
        </Box>
      )}
    </Box>
  );
};

// Re-exported helper for consumers that render an error panel when the
// backing agent/core isn't available (e.g. a race where the registry
// entry exists but `core` hasn't been attached yet).
//
// 日本語
// バックエンドのエージェント／コアが利用できないときにエラーパネルを描画する利用側向けの
// 再エクスポート用ヘルパー（例: レジストリのエントリはあるが `core` がまだ紐付いていない競合状態）。
// 【補足】呼び出し元: ./AgentChatView.tsx（エージェントが見つからない場合）。
export const AgentChatMissing = ({ label }: { label: string }) => (
  <Box marginX={2}>
    <Text color={theme.status.error}>{label}</Text>
  </Box>
);
