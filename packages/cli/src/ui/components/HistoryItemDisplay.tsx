/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import {
  memo,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { DOMElement } from 'ink';
import {
  escapeAnsiCtrlCodes,
  sanitizeSensitiveText,
} from '../utils/textUtils.js';
import { ToolCallStatus, type HistoryItem } from '../types.js';
import {
  UserMessage,
  UserShellMessage,
  AssistantMessage,
  AssistantMessageContent,
  ThinkMessage,
  ThinkMessageContent,
} from './messages/ConversationMessages.js';
import { ToolGroupMessage } from './messages/ToolGroupMessage.js';
import { CompressionMessage } from './messages/CompressionMessage.js';
import { SummaryMessage } from './messages/SummaryMessage.js';
import {
  InfoMessage,
  WarningMessage,
  ErrorMessage,
  RetryCountdownMessage,
  VisionNoticeMessage,
  SuccessMessage,
  AwayRecapMessage,
} from './messages/StatusMessages.js';
import { Box, Text, useStdout } from 'ink';
import { theme } from '../semantic-colors.js';
import {
  MarkdownDisplay,
  type MarkdownSourceCopyIndexOffsets,
} from '../utils/MarkdownDisplay.js';
import { AboutBox } from './AboutBox.js';
import { StatsDisplay } from './StatsDisplay.js';
import { ModelStatsDisplay } from './ModelStatsDisplay.js';
import { ToolStatsDisplay } from './ToolStatsDisplay.js';
import { SkillStatsDisplay } from './SkillStatsDisplay.js';
import { SessionSummaryDisplay } from './SessionSummaryDisplay.js';
import { Help } from './Help.js';
import type { SlashCommand } from '../commands/types.js';
import { ExtensionsList } from './views/ExtensionsList.js';
import { getMCPServerStatus } from '@qwen-code/qwen-code-core/tools/mcp-status.js';
import { SkillsList } from './views/SkillsList.js';
import { ToolsList } from './views/ToolsList.js';
import { McpStatus } from './views/McpStatus.js';
import { ContextUsage } from './views/ContextUsage.js';
import { DoctorReport } from './views/DoctorReport.js';
import { ArenaAgentCard, ArenaSessionCard } from './arena/ArenaCards.js';
import { InsightProgressMessage } from './messages/InsightProgressMessage.js';
import { BtwMessage } from './messages/BtwMessage.js';
import { AdvisorMessage } from './messages/AdvisorMessage.js';
import { MemorySavedMessage } from './messages/MemorySavedMessage.js';
import { DiffStatsDisplay } from './messages/DiffStatsDisplay.js';
import { GoalStatusMessage } from './messages/GoalStatusMessage.js';
import { useSettings } from '../contexts/SettingsContext.js';
import { ConfigContext } from '../contexts/ConfigContext.js';
import { useModRow } from '../hooks/use-mod-row.js';
import type {
  ModAssistantMessageInput,
  ModThinkingInput,
} from '@qwen-code/qwen-code-core/mods/render-tree.js';
import { useVirtualViewport } from '../contexts/VirtualViewportContext.js';
import { useThoughtExpanded } from '../contexts/ThoughtExpandedContext.js';
import { useToolDetailsExpanded } from '../contexts/ToolDetailsExpandedContext.js';
import { useMouseEvents } from '../hooks/useMouseEvents.js';
import { useMouseTrackingEnabled } from '../hooks/use-mouse-tracking-enabled.js';
import { useContextMenu } from '../context-menu/ContextMenuContext.js';
import type { MouseEvent } from '../utils/mouse.js';
import { hyperlinkAtCell } from '../utils/hyperlink-at.js';
import { getScreenBuffer } from '../selection/screen-buffer.js';
import {
  measureElementPosition,
  layoutRowForEvent,
} from '../utils/measure-element-position.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { ICON } from '../constants.js';

// 【補足】このファイルの役割: 会話履歴の 1 項目（HistoryItem）を、その type（'user' / 'gemini' /
// 'gemini_thought' / 'tool_group' / 'info' / 'error' / 'help' / 'stats' など）に応じた表示コンポーネントへ
// 振り分けて描画する。HistoryItem は types.ts で定義された判別可能ユニオン型（discriminated union）。
// 主な呼び出し元: packages/cli/src/ui/components/MainContent.tsx（メイン画面の確定済み履歴と処理中の項目）、
// SessionPreview.tsx、QuittingDisplay.tsx、agent-view/AgentChatContent.tsx。
// 追加の責務:
// - 思考（thinking）ブロックのクリックによる折りたたみ/展開（ClickableThinkMessage）
// - ツール呼び出しグループの折りたたみ（CollapsibleToolGroupMessage）
// - Mods（useModRow）によるアシスタント応答/思考テキストの表示用書き換え
// - ANSI 制御コードのエスケープ（escapeAnsiCtrlCodes）による端末表示の安全化

interface HistoryItemDisplayProps {
  item: HistoryItem;
  availableTerminalHeight?: number;
  terminalWidth: number;
  mainAreaWidth?: number;
  isPending: boolean;
  isFocused?: boolean;
  commands?: readonly SlashCommand[];
  activeShellPtyId?: number | null;
  embeddedShellFocused?: boolean;
  availableTerminalHeightLlm?: number;
  sourceCopyIndexOffsets?: MarkdownSourceCopyIndexOffsets;
  /** Force thinking blocks expanded (e.g. in SessionPreview). （思考ブロックを強制的に展開表示する。例: SessionPreview） */
  thoughtExpanded?: boolean;
  /**
   * Full-detail mode (Ctrl+O). When true, collapse is lifted:
   * thinking blocks render expanded and tool groups force `forceExpandAll`
   * + `forceShowResult` (every tool with its full, untruncated result).
   * Default false (main view stays at the #5661 partition baseline).
   *
   * 日本語
   * 全詳細モード（Ctrl+O）。true のとき折りたたみを解除する: 思考ブロックは展開表示され、
   * ツールグループは `forceExpandAll` と `forceShowResult` を強制する（すべてのツールを、
   * 切り詰めなしの完全な結果付きで表示）。既定は false（メイン表示は #5661 の分割基準のまま）。
   */
  fullDetail?: boolean;
  /**
   * Head id of the thought group this item belongs to (the `gemini_thought`
   * head id for both the head and its `gemini_thought_content` continuations).
   * Used to expand/collapse the whole group as a unit on click.
   *
   * 日本語
   * この項目が属する思考グループの先頭 id（先頭項目とその続きの `gemini_thought_content` の
   * どちらでも、`gemini_thought` 先頭項目の id を指す）。クリック時にグループ全体を
   * 1 単位として展開/折りたたみするために使う。
   */
  thoughtHeadId?: number;
  /**
   * The session owning the committed main transcript this row comes from.
   * Set only where a committed item can be drawn again.
   *
   * 日本語
   * この行の元になっている、確定済みメイントランスクリプトを所有するセッション。
   * 確定済み項目が再描画され得る場所でだけ設定される。
   * 【補足】undefined の場合は Mods への受け渡し（modInput）を行わない。
   */
  modSessionId?: string;
  isInViewport?: boolean;
}

/**
 * Wraps ThinkMessage with mouse click-to-open handling.
 * Extracted so that non-thought HistoryItemDisplay instances
 * don't pay the useMouseEvents/useRef/useCallback hook cost.
 *
 * 日本語
 * ThinkMessage をマウスのクリックで開閉できるようにするラッパー。
 * 思考以外の HistoryItemDisplay インスタンスが useMouseEvents/useRef/useCallback の
 * フックのコストを払わずに済むよう、別コンポーネントとして切り出している。
 * 【補足】クリック判定: left-press で押下位置を pressRef に記録し、同じセル上で left-release
 * された場合だけ「クリック」とみなす（途中で別セルへ move したらキャンセル）。座標は
 * measureElementPosition で得た要素の矩形と比較する。
 */
const ClickableThinkMessage: React.FC<{
  text: string;
  isPending: boolean;
  expanded: boolean;
  availableTerminalHeight?: number;
  contentWidth: number;
  durationMs?: number;
  onToggle: () => void;
}> = ({
  text,
  isPending,
  expanded,
  availableTerminalHeight,
  contentWidth,
  durationMs,
  onToggle,
}) => {
  const ref = useRef<DOMElement>(null);
  const pressRef = useRef<{ col: number; row: number } | null>(null);
  const { rows: terminalHeight } = useTerminalSize();
  const { stdout } = useStdout();
  const settings = useSettings();
  const mouseTrackingEnabled = useMouseTrackingEnabled();
  const clickable =
    useVirtualViewport(settings.merged.ui?.useTerminalBuffer) &&
    mouseTrackingEnabled;
  // Quiet while the context menu owns the pointer so a click on the menu
  // overlay can't also toggle the thought underneath it.
  // コンテキストメニューがポインターを握っている間は反応しない。メニューのオーバーレイ上の
  // クリックが、その下にある思考ブロックまで開閉してしまうのを防ぐため。
  const { menu: contextMenu } = useContextMenu();
  const isActive = !isPending && contextMenu === null;

  useMouseEvents(
    useCallback(
      (event: MouseEvent) => {
        if (!ref.current) return;
        if (event.name === 'move') {
          if (
            pressRef.current &&
            (event.col !== pressRef.current.col ||
              event.row !== pressRef.current.row)
          ) {
            pressRef.current = null;
          }
          return;
        }
        if (event.name !== 'left-press' && event.name !== 'left-release') {
          pressRef.current = null;
          return;
        }
        const metrics = measureElementPosition(ref.current);
        const col = event.col - 1;
        const row = layoutRowForEvent(ref.current, event.row, terminalHeight);
        const isInside =
          col >= metrics.x &&
          col < metrics.x + metrics.width &&
          row >= metrics.y &&
          row < metrics.y + metrics.height;
        if (event.name === 'left-press') {
          pressRef.current = isInside
            ? { col: event.col, row: event.row }
            : null;
          return;
        }
        const press = pressRef.current;
        pressRef.current = null;
        if (isInside && press?.col === event.col && press.row === event.row) {
          // 鼠标事件广播给所有订阅者：单击落在 OSC 8 链接上时，
          // ContentMouseController 负责打开链接，这里不再切换折叠，
          // 否则一次单击会既折叠思考块又打开链接。
          //
          // 日本語（上の中国語コメントの訳）
          // マウスイベントは全購読者にブロードキャストされる。クリックが OSC 8 リンク（端末の
          // ハイパーリンク）上に落ちた場合はリンクを開くのは ContentMouseController の担当なので、
          // ここでは開閉を切り替えない。そうしないと 1 回のクリックで思考ブロックの開閉と
          // リンクのオープンが両方起きてしまう。
          const url = hyperlinkAtCell(
            getScreenBuffer(stdout)?.frame ?? null,
            col,
            row,
          );
          if (!url) {
            onToggle();
          }
        }
      },
      [onToggle, terminalHeight, stdout],
    ),
    { isActive },
  );

  return (
    <Box ref={isActive ? ref : undefined}>
      <ThinkMessage
        text={text}
        isPending={isPending}
        expanded={expanded}
        availableTerminalHeight={availableTerminalHeight}
        contentWidth={contentWidth}
        durationMs={durationMs}
        clickable={clickable}
      />
    </Box>
  );
};

// 【補足】ツールグループが「ユーザーの応答や操作を必要としている」かを判定する。true のとき
// CollapsibleToolGroupMessage は設定に関わらず折りたたまない。true になる条件:
// 1. ユーザー自身が起動したツール（isUserInitiated）
// 2. 埋め込みシェルにフォーカスがあり、その PTY で実行中のツールがある
// 3. 承認待ち（Confirming）のツール、またはサブエージェント（task_execution）が承認待ちを抱えている
function hasRequiredToolInteraction(
  props: React.ComponentProps<typeof ToolGroupMessage>,
): boolean {
  if (props.isUserInitiated) return true;
  if (
    props.embeddedShellFocused &&
    props.toolCalls.some(
      (tool) =>
        tool.ptyId === props.activeShellPtyId &&
        tool.status === ToolCallStatus.Executing,
    )
  ) {
    return true;
  }

  return props.toolCalls.some((tool) => {
    if (tool.status === ToolCallStatus.Confirming) return true;
    const display = tool.resultDisplay;
    return (
      typeof display === 'object' &&
      display !== null &&
      'type' in display &&
      display.type === 'task_execution' &&
      'pendingConfirmation' in display &&
      display.pendingConfirmation !== undefined
    );
  });
}

type CollapsibleToolGroupMessageProps = React.ComponentProps<
  typeof ToolGroupMessage
> & {
  expansionKey?: string;
};

// 【補足】設定 ui.showToolCallDetails が false のとき、ツールグループを要約表示に折りたたむ。
// クリック（マウス追跡が有効な場合）または Ctrl+O で展開できる。expansionKey（バッチ id）がある場合は
// ToolDetailsExpandedContext に展開状態を記録し、無い場合はこのコンポーネント内の state で記録する。
// 【補足】`{ expansionKey, ...props }` は分割代入（destructuring）と残余（rest）構文で、
// expansionKey 以外のプロパティを props にまとめて ToolGroupMessage へそのまま渡している。
export const CollapsibleToolGroupMessage: React.FC<
  CollapsibleToolGroupMessageProps
> = ({ expansionKey, ...props }) => {
  const settings = useSettings();
  const [locallyExpanded, setLocallyExpanded] = useState(false);
  const { expandedBatchIds, expandBatch } = useToolDetailsExpanded();
  const ref = useRef<DOMElement>(null);
  const pressRef = useRef<{ col: number; row: number } | null>(null);
  const { rows: terminalHeight } = useTerminalSize();
  const mouseTrackingEnabled = useMouseTrackingEnabled();
  const clickable =
    useVirtualViewport(settings.merged.ui?.useTerminalBuffer) &&
    mouseTrackingEnabled;
  const collapsed =
    settings.merged.ui?.showToolCallDetails === false &&
    !locallyExpanded &&
    !(expansionKey && expandedBatchIds.has(expansionKey)) &&
    !props.fullDetail &&
    !hasRequiredToolInteraction(props);

  useMouseEvents(
    useCallback(
      (event: MouseEvent) => {
        if (!collapsed || !ref.current) return;
        if (event.name === 'move') {
          if (
            pressRef.current &&
            (event.col !== pressRef.current.col ||
              event.row !== pressRef.current.row)
          ) {
            pressRef.current = null;
          }
          return;
        }
        if (event.name !== 'left-press' && event.name !== 'left-release') {
          pressRef.current = null;
          return;
        }
        const metrics = measureElementPosition(ref.current);
        const col = event.col - 1;
        const row = layoutRowForEvent(ref.current, event.row, terminalHeight);
        const isInside =
          col >= metrics.x &&
          col < metrics.x + metrics.width &&
          row >= metrics.y &&
          row < metrics.y + metrics.height;
        if (event.name === 'left-press') {
          pressRef.current = isInside
            ? { col: event.col, row: event.row }
            : null;
          return;
        }
        const press = pressRef.current;
        pressRef.current = null;
        if (isInside && press?.col === event.col && press.row === event.row) {
          if (expansionKey) {
            expandBatch(expansionKey);
          } else {
            setLocallyExpanded(true);
          }
        }
      },
      [collapsed, terminalHeight, expansionKey, expandBatch],
    ),
    { isActive: collapsed && clickable },
  );

  if (!collapsed) return <ToolGroupMessage {...props} />;

  return (
    <ToolGroupMessage
      {...props}
      hideDetails
      expandHint={clickable ? 'click to expand' : 'ctrl+o to expand'}
      summaryRef={ref}
    />
  );
};

// 【補足】項目の種類ごとの上マージン（空行数）。応答の先頭（'gemini'）や思考の先頭は 1 行空け、
// 同じ応答の続き（'gemini_content' 等）やステータス系メッセージは詰めて表示する。
function getHistoryItemMarginTop(item: HistoryItem): number {
  switch (item.type) {
    case 'gemini':
    case 'gemini_thought':
      return 1;
    case 'gemini_content':
    case 'gemini_thought_content':
    case 'info':
    case 'success':
    case 'warning':
    case 'error':
    case 'retry_countdown':
    case 'memory_saved':
    case 'tool_group':
    case 'tool_use_summary':
    case 'notification':
    case 'compression':
    case 'summary':
    case 'insight_progress':
    case 'btw':
    case 'advisor':
    case 'away_recap':
    case 'user':
    case 'user_prompt_submit_blocked':
    case 'stop_hook_loop':
    case 'stop_hook_system_message':
    case 'goal_status':
    case 'goal_state':
    case 'vision_notice':
      return 0;
    default:
      return 1;
  }
}

const HistoryItemDisplayComponent: React.FC<HistoryItemDisplayProps> = ({
  item,
  availableTerminalHeight,
  terminalWidth,
  mainAreaWidth,
  isPending,
  commands,
  isFocused = true,
  activeShellPtyId,
  embeddedShellFocused,
  availableTerminalHeightLlm,
  sourceCopyIndexOffsets,
  thoughtExpanded,
  fullDetail = false,
  thoughtHeadId,
  modSessionId,
  isInViewport = false,
}) => {
  const marginTop = getHistoryItemMarginTop(item);
  const {
    allExpanded,
    expandedHeadIds,
    toggle: toggleThought,
  } = useThoughtExpanded();
  // A thought spans the `gemini_thought` head plus its trailing
  // `gemini_thought_content` items; all of them key off the head id so one
  // click expands the whole group. Continuations receive the head id via
  // `thoughtHeadId`; the head itself falls back to its own id.
  //
  // 日本語
  // 1 つの思考は `gemini_thought` の先頭項目と、それに続く `gemini_thought_content` 項目群に
  // またがる。すべて先頭 id をキーにするので、1 回のクリックでグループ全体が展開される。
  // 続きの項目は `thoughtHeadId` で先頭 id を受け取り、先頭項目自身は自分の id にフォールバックする。
  // 【補足】?? は null/undefined のときだけ右辺を使う演算子（0 や '' は採用される点が || と異なる）。
  const thoughtGroupId =
    item.type === 'gemini_thought' || item.type === 'gemini_thought_content'
      ? item.thoughtGroupId
      : undefined;
  const thoughtGroupHeadId = thoughtGroupId ?? thoughtHeadId ?? item.id;
  // Ctrl+O full-detail forces every thought open; otherwise honor an explicit
  // `thoughtExpanded` prop, then the global Alt+T toggle / per-group click set.
  // Ctrl+O の全詳細モードではすべての思考を開く。それ以外では、明示的な `thoughtExpanded` プロパティを
  // 優先し、次にグローバルな Alt+T の切り替え / グループごとのクリックで開いた集合に従う。
  const resolvedThoughtExpanded =
    fullDetail ||
    (thoughtExpanded ??
      (allExpanded || expandedHeadIds.has(thoughtGroupHeadId)));
  // A committed reply block, or an expanded block of thinking, is offered to
  // the Mods, which may rewrite the text it shows; the stored item keeps its
  // own.
  // 確定済みの応答ブロック、または展開された思考ブロックは Mods に渡され、Mods は表示する
  // テキストを書き換えることがある。保存されている項目自体のテキストはそのまま保たれる。
  // 【補足】ストリーミング中（isPending）や modSessionId 未設定のときは Mods に渡さない（modInput が undefined）。
  // useModRow の第 4 引数（visible）により、思考ブロックはビューポート内にあるときだけ Mods に描画を依頼し、
  // 画面外ではキャッシュ済みの結果を読むだけにする（hooks/use-mod-row.ts 参照）。
  const config = useContext(ConfigContext);
  const isThought =
    item.type === 'gemini_thought' || item.type === 'gemini_thought_content';
  const thoughtText = isThought ? item.text.trimEnd() : '';
  const modInput = useMemo<
    ModAssistantMessageInput | ModThinkingInput | undefined
  >(() => {
    if (modSessionId === undefined || isPending) return undefined;
    if (item.type === 'gemini' || item.type === 'gemini_content')
      return {
        surface: 'terminal',
        component: 'AssistantMessage',
        requestId: String(item.id),
        props: { text: item.text, isFirstOfReply: item.type === 'gemini' },
      };
    if (isThought && resolvedThoughtExpanded && thoughtText.trim())
      return {
        surface: 'terminal',
        component: 'Thinking',
        requestId: String(item.id),
        props: { text: thoughtText },
      };
    return undefined;
  }, [
    modSessionId,
    isPending,
    item,
    isThought,
    resolvedThoughtExpanded,
    thoughtText,
  ]);
  const modProps = useModRow(
    config,
    modSessionId,
    modInput,
    !isThought || isInViewport,
  );
  const settings = useSettings();
  const showTimestamps = settings.merged.output?.showTimestamps === true;

  const sourceCopyText =
    modProps && (item.type === 'gemini' || item.type === 'gemini_content')
      ? item.text
      : undefined;
  const itemForDisplay = useMemo(
    () =>
      escapeAnsiCtrlCodes(
        modProps &&
          (item.type === 'gemini' ||
            item.type === 'gemini_content' ||
            isThought)
          ? { ...item, text: modProps.text }
          : item,
      ),
    [item, modProps, isThought],
  );
  const contentWidth = terminalWidth - 4;
  const boxWidth = mainAreaWidth || contentWidth;

  // 【補足】JSX 内の既存コメント {/* Render standard message types */} の訳: 標準のメッセージ種別を描画する。
  // 以下は `itemForDisplay.type === '...' && (...)` の並びで、一致した type のコンポーネントだけが描画される
  // （Java の switch 文に相当する振り分けを JSX の条件付きレンダリングで書いている）。
  return (
    <Box
      flexDirection="column"
      key={itemForDisplay.id}
      marginTop={marginTop}
      marginLeft={2}
      marginRight={2}
    >
      {/* Render standard message types */}
      {itemForDisplay.type === 'user' && (
        <UserMessage text={itemForDisplay.text} />
      )}
      {itemForDisplay.type === 'notification' && (
        <InfoMessage text={itemForDisplay.text} />
      )}
      {itemForDisplay.type === 'user_shell' && (
        <UserShellMessage text={itemForDisplay.text} />
      )}
      {itemForDisplay.type === 'gemini' && (
        <>
          {showTimestamps && itemForDisplay.timestamp != null && (
            <Text dimColor>
              [
              {new Date(itemForDisplay.timestamp).toLocaleTimeString('en-US', {
                hour12: false,
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit',
              })}
              ]
            </Text>
          )}
          <AssistantMessage
            text={itemForDisplay.text}
            images={itemForDisplay.images}
            omittedImageCount={itemForDisplay.omittedImageCount}
            isPending={isPending}
            availableTerminalHeight={
              availableTerminalHeightLlm ?? availableTerminalHeight
            }
            contentWidth={contentWidth}
            sourceCopyIndexOffsets={sourceCopyIndexOffsets}
            sourceCopyText={sourceCopyText}
          />
        </>
      )}
      {itemForDisplay.type === 'gemini_content' && (
        <AssistantMessageContent
          text={itemForDisplay.text}
          images={itemForDisplay.images}
          omittedImageCount={itemForDisplay.omittedImageCount}
          isPending={isPending}
          availableTerminalHeight={
            availableTerminalHeightLlm ?? availableTerminalHeight
          }
          contentWidth={contentWidth}
          sourceCopyIndexOffsets={sourceCopyIndexOffsets}
          sourceCopyText={sourceCopyText}
        />
      )}
      {itemForDisplay.type === 'gemini_thought' && (
        <ClickableThinkMessage
          text={itemForDisplay.text.trimEnd()}
          isPending={isPending && itemForDisplay.isStreaming !== false}
          expanded={resolvedThoughtExpanded}
          availableTerminalHeight={
            availableTerminalHeightLlm ?? availableTerminalHeight
          }
          contentWidth={contentWidth}
          durationMs={itemForDisplay.durationMs}
          onToggle={() => toggleThought(thoughtGroupHeadId)}
        />
      )}
      {itemForDisplay.type === 'gemini_thought_content' && (
        <ThinkMessageContent
          text={itemForDisplay.text.trimEnd()}
          isPending={isPending && itemForDisplay.isStreaming !== false}
          expanded={resolvedThoughtExpanded}
          availableTerminalHeight={
            availableTerminalHeightLlm ?? availableTerminalHeight
          }
          contentWidth={contentWidth}
        />
      )}
      {itemForDisplay.type === 'info' && (
        <InfoMessage
          text={itemForDisplay.text}
          linkUrl={itemForDisplay.linkUrl}
          linkText={itemForDisplay.linkText}
          presentation={itemForDisplay.presentation}
        />
      )}
      {itemForDisplay.type === 'success' && (
        <SuccessMessage text={itemForDisplay.text} />
      )}
      {itemForDisplay.type === 'warning' && (
        <WarningMessage text={itemForDisplay.text} />
      )}
      {itemForDisplay.type === 'error' && (
        <ErrorMessage text={itemForDisplay.text} hint={itemForDisplay.hint} />
      )}
      {itemForDisplay.type === 'retry_countdown' && (
        <RetryCountdownMessage text={itemForDisplay.text} />
      )}
      {itemForDisplay.type === 'vision_notice' && (
        <VisionNoticeMessage text={itemForDisplay.text} />
      )}
      {itemForDisplay.type === 'about' && (
        <AboutBox {...itemForDisplay.systemInfo} width={boxWidth} />
      )}
      {itemForDisplay.type === 'help' && commands && (
        <Help commands={commands} width={boxWidth} />
      )}
      {itemForDisplay.type === 'stats' && (
        <StatsDisplay duration={itemForDisplay.duration} width={boxWidth} />
      )}
      {itemForDisplay.type === 'diff_stats' && (
        <DiffStatsDisplay model={itemForDisplay.model} />
      )}
      {itemForDisplay.type === 'model_stats' && (
        <ModelStatsDisplay width={boxWidth} />
      )}
      {itemForDisplay.type === 'tool_stats' && (
        <ToolStatsDisplay width={boxWidth} />
      )}
      {itemForDisplay.type === 'skill_stats' && (
        <SkillStatsDisplay width={boxWidth} />
      )}
      {itemForDisplay.type === 'quit' && (
        <SessionSummaryDisplay
          duration={itemForDisplay.duration}
          width={boxWidth}
        />
      )}
      {itemForDisplay.type === 'tool_group' && (
        <CollapsibleToolGroupMessage
          toolCalls={itemForDisplay.tools}
          groupId={itemForDisplay.id}
          availableTerminalHeight={availableTerminalHeight}
          contentWidth={contentWidth}
          isFocused={isFocused}
          isPending={isPending}
          activeShellPtyId={activeShellPtyId}
          embeddedShellFocused={embeddedShellFocused}
          memoryWriteCount={itemForDisplay.memoryWriteCount}
          memoryReadCount={itemForDisplay.memoryReadCount}
          isUserInitiated={itemForDisplay.isUserInitiated}
          fullDetail={fullDetail}
          expansionKey={itemForDisplay.batchId}
        />
      )}
      {itemForDisplay.type === 'tool_use_summary' && (
        <Box flexDirection="row">
          <Box width={2} flexShrink={0}>
            <Text dimColor>{ICON.CIRCLE_FILLED}</Text>
          </Box>
          <Text dimColor>{itemForDisplay.summary}</Text>
        </Box>
      )}
      {itemForDisplay.type === 'compression' && (
        <CompressionMessage compression={itemForDisplay.compression} />
      )}
      {itemForDisplay.type === 'summary' && (
        <SummaryMessage summary={itemForDisplay.summary} />
      )}
      {itemForDisplay.type === 'extensions_list' && <ExtensionsList />}
      {itemForDisplay.type === 'tools_list' && (
        <ToolsList
          contentWidth={contentWidth}
          tools={itemForDisplay.tools}
          showDescriptions={itemForDisplay.showDescriptions}
        />
      )}
      {itemForDisplay.type === 'skills_list' && (
        <SkillsList skills={itemForDisplay.skills} />
      )}
      {itemForDisplay.type === 'mcp_status' && (
        <McpStatus {...itemForDisplay} serverStatus={getMCPServerStatus} />
      )}
      {itemForDisplay.type === 'context_usage' && (
        <ContextUsage
          modelName={itemForDisplay.modelName}
          totalTokens={itemForDisplay.totalTokens}
          contextWindowSize={itemForDisplay.contextWindowSize}
          breakdown={itemForDisplay.breakdown}
          builtinTools={itemForDisplay.builtinTools}
          mcpTools={itemForDisplay.mcpTools}
          instructionFiles={itemForDisplay.instructionFiles}
          memoryFiles={itemForDisplay.memoryFiles}
          skills={itemForDisplay.skills}
          isEstimated={itemForDisplay.isEstimated}
          showDetails={itemForDisplay.showDetails}
        />
      )}
      {itemForDisplay.type === 'doctor' && (
        <DoctorReport
          checks={itemForDisplay.checks}
          summary={itemForDisplay.summary}
          width={boxWidth}
        />
      )}
      {itemForDisplay.type === 'arena_agent_complete' && (
        <ArenaAgentCard agent={itemForDisplay.agent} width={boxWidth} />
      )}
      {itemForDisplay.type === 'arena_session_complete' && (
        <ArenaSessionCard
          sessionStatus={itemForDisplay.sessionStatus}
          task={itemForDisplay.task}
          totalDurationMs={itemForDisplay.totalDurationMs}
          agents={itemForDisplay.agents}
          width={boxWidth}
        />
      )}
      {itemForDisplay.type === 'insight_progress' && (
        <InsightProgressMessage progress={itemForDisplay.progress} />
      )}
      {itemForDisplay.type === 'btw' && itemForDisplay.btw && (
        <BtwMessage btw={itemForDisplay.btw} containerWidth={contentWidth} />
      )}
      {itemForDisplay.type === 'advisor' && (
        <AdvisorMessage
          text={itemForDisplay.text}
          model={itemForDisplay.model}
          containerWidth={contentWidth}
        />
      )}
      {itemForDisplay.type === 'user_prompt_submit_blocked' && (
        <Box flexDirection="column">
          <Text color={theme.status.warning}>
            {`✕ UserPromptSubmit operation blocked by hook:\n${itemForDisplay.reason}\n\nOriginal prompt: ${sanitizeSensitiveText(itemForDisplay.originalPrompt)}`}
          </Text>
        </Box>
      )}
      {itemForDisplay.type === 'stop_hook_loop' && (
        <InfoMessage
          text={`Ran ${itemForDisplay.stopHookCount} stop hooks\n  ⎿  Stop hook error: ${itemForDisplay.reasons[itemForDisplay.reasons.length - 1]}`}
        />
      )}
      {itemForDisplay.type === 'stop_hook_system_message' && (
        <Box flexDirection="column">
          <Text color={theme.text.primary}> ⎿ Stop says:</Text>
          <Box marginLeft={4} flexDirection="column">
            <MarkdownDisplay
              text={itemForDisplay.message}
              isPending={false}
              contentWidth={contentWidth - 4}
            />
          </Box>
        </Box>
      )}
      {itemForDisplay.type === 'memory_saved' && (
        <MemorySavedMessage item={itemForDisplay} />
      )}
      {itemForDisplay.type === 'away_recap' && (
        <AwayRecapMessage text={itemForDisplay.text} />
      )}
      {itemForDisplay.type === 'goal_status' && (
        <GoalStatusMessage
          kind={itemForDisplay.kind}
          condition={itemForDisplay.condition}
          iterations={itemForDisplay.iterations}
          durationMs={itemForDisplay.durationMs}
          lastReason={itemForDisplay.lastReason}
        />
      )}
      {itemForDisplay.type === 'goal_state' && (
        <GoalStatusMessage
          snapshot={itemForDisplay.snapshot}
          cause={itemForDisplay.cause}
        />
      )}
    </Box>
  );
};

// Memoized so the Ctrl+O transcript — which re-renders on every scroll tick —
// skips re-rendering frozen-snapshot items whose props are shallowly unchanged.
// The transcript hands stable `item` references (from the freeze snapshot), so
// the default shallow compare is effective. Harmless for the main view, whose
// items live in Ink's `<Static>` and render once anyway.
//
// 日本語
// メモ化（memo）しているのは、スクロールのたびに再描画される Ctrl+O のトランスクリプトで、
// props が浅い比較で変わっていない凍結スナップショットの項目の再描画を省くため。
// トランスクリプトは（凍結スナップショット由来の）安定した `item` 参照を渡すので、既定の浅い比較が有効に働く。
// メイン表示では項目は Ink の `<Static>` 内にあり、どのみち 1 回しか描画されないので害はない。
const HistoryItemDisplay = memo(HistoryItemDisplayComponent);
HistoryItemDisplay.displayName = 'HistoryItemDisplay';

export { HistoryItemDisplay };
