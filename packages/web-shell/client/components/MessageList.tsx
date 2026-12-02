// 【補足】このファイルの役割: Web Shell のチャット履歴（トランスクリプト）本体を描画する
// MessageList コンポーネントと、その表示用データ変換関数群を定義する。
// - 受け取った Message[]（daemon から届いたメッセージ）を DisplayItem[]（表示行）へ変換する
//   （ツールグループの分割・コンパクト集約、並列エージェントのグループ化、ターン折りたたみ、
//   ターン成果物カードの挿入など）。
// - 仮想スクロール（@tanstack/react-virtual）、末尾追従スクロール、過去履歴のページング、
//   セッションタイムライン（右側のターン一覧）、メッセージ位置へのジャンプ（ハイライト）を担う。
// - 主な利用元: components/TranscriptViewport.tsx、components/DaemonTranscriptViewport.tsx、
//   components/WebShellTranscript.tsx。MessageListHandle は App.tsx / ChatPane.tsx /
//   hooks/useMessageNavigation.ts からスクロール操作に使われる。
// - export されている純粋関数（groupParallelAgents, applyTurnCollapse 等）は
//   MessageList.test.ts で単体テストされている。
import { getSourcesByTurn } from './sources/sourceEntries';
import {
  forwardRef,
  memo,
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useCallback,
  useMemo,
  useState,
  useTransition,
  type CSSProperties,
  type ReactNode,
  type FocusEvent as ReactFocusEvent,
  type MouseEvent as ReactMouseEvent,
  type MutableRefObject,
} from 'react';
import { createPortal } from 'react-dom';
import {
  measureElement as measureVirtualElement,
  useVirtualizer,
} from '@tanstack/react-virtual';
import type {
  DaemonContextMemoryDetail,
  DaemonSessionArtifact,
} from '@qwen-code/sdk/daemon';
import type {
  ToolGroupMessage as DaemonToolGroupMessage,
  ThinkingMessage as DaemonThinkingMessage,
  Message,
  ACPToolCall,
  TurnCollapseHead,
} from '../adapters/types';
import type { PermissionRequest } from '../adapters/types';
import {
  groupParallelAgents as groupParallelAgentsBase,
  isAgentOnlyToolGroup,
  type ParallelAgentDisplayItem,
} from '../adapters/parallelAgentGrouping';
import {
  backgroundShellTaskId,
  isBackgroundSubAgentToolCall,
  isTerminalBackgroundAgentStatus,
  isSubAgentToolCall,
  projectTerminalBackgroundAgentTool,
  type TerminalBackgroundAgentStatus,
} from '../adapters/toolClassification';
import { CompactModeContext } from '../WebShellContexts';
import {
  useWebShellCustomization,
  type WebShellAssistantFeedbackRating,
  type WebShellAssistantTurnFooterRenderInfo,
  type WebShellSource,
} from '../customization';
import { useI18n } from '../i18n';
import { formatContextTokens } from '../utils/formatTokenCount';
import { isAutomaticTriggerSource } from '../utils/automatic-trigger';
import { formatTurnDuration } from '../utils/turnDuration';
import { useWebShellPortalRoot } from '../portalRoot';
import { useTranscriptRenderMode } from '../transcriptRenderMode';
import { useAssistantFeedback } from '../hooks/useAssistantFeedback';
import {
  feedbackUserMessageOf,
  notifyAssistantFeedback,
  shouldOfferAssistantFeedback,
} from '../utils/assistantFeedback';
import { MessageItem } from './MessageItem';
import { Checkbox } from './ui/checkbox';
import { streamingTailUpdatePosition } from './streaming-tail';
import type { MessageDeletionControls } from '../hooks/useMessageDeletion';
import { summaryRunFirstMemberId, summaryRunId } from './summaryRunId';
import type { SessionContentGenerator } from './messages/AssistantMessage';
import type { HookStatisticsTurn } from './messages/hook-statistics-context';
import { collectHookStatisticsTurns } from './messages/hook-statistics-turns';
import { MessageTimestamp } from './MessageTimestamp';
import {
  TurnOutputs,
  type TurnOutputFileChange,
  type TurnOutputOpenRequest,
  type TurnOutputScheduledTask,
} from './artifacts/TurnOutputs';
import { ParallelAgentsGroup } from './messages/tools/ParallelAgentsGroup';
import { useSharedNow } from '../hooks/useSharedNow';
import { useChatNavigationVisible } from '../hooks/useChatNavigationVisible';
import {
  isActiveToolStatus,
  isCompletedAskUserQuestion,
  isAskUserQuestionToolName,
  toolContainsCallId,
} from './messages/toolFormatting';
import { McpAppSessionContext } from '../mcpAppHostContext';
import { getMcpAppDisplay } from './messages/McpApp';
import {
  collectCardRevisions,
  GeneratedUiRevisionsContext,
  type GeneratedUiRevision,
  type GeneratedUiRevisions,
} from '../generated-ui/revisions';
import {
  createToolRevealStore,
  ToolRevealProvider,
  useToolRevealStore,
} from '../toolRevealContext';
import turnCollapseStyles from './TurnCollapseRow.module.css';
import flashStyles from './MessageLocateFlash.module.css';
import styles from './MessageList.module.css';
import {
  SESSION_TIMELINE_MIN_VISIBLE_ENTRIES,
  WEB_SHELL_TRANSCRIPT_RELOAD_BLOCKS,
} from '../constants/sessions';
import type { AttachmentPreviewRequest } from '../adapters/messageTypes';

const noopTurnOutputAction = () => undefined;
const RELOAD_TRANSCRIPT_DELAY_MS = 15_000;
const TURN_LAYOUT_ANIMATION_MS = 180;
const AGENT_SUMMARY_COLLAPSE_DELAY_MS = 400;
// A reconciled-terminal sibling whose completion notification is delayed (not
// lost) lands within moments; bound the unmatched-completion hold so a truly
// lost notification cannot hide the final footer forever.
//
// 日本語
// 照合済み（reconciled）で終了扱いになった兄弟エージェントの完了通知が「遅れて」届く場合
// （失われたのではなく）は、すぐに到着する。対応の取れない完了通知を待つ時間に上限を設け、
// 本当に失われた通知のせいで最終フッターが永遠に隠れたままにならないようにする。
const UNMATCHED_AGENT_COMPLETION_GRACE_MS = 5_000;

// 【補足】MessageList に渡されるプロパティ（props）。Java でいえば コンストラクタ引数の DTO に近い。
// `?:` は省略可能（optional）なプロパティ。on〜 で始まるものは親コンポーネントが渡すコールバック。
export interface MessageListProps {
  deletion?: MessageDeletionControls;
  messages: Message[];
  frozenViewport?: boolean;
  hookStatisticsSessionId?: string;
  terminalBackgroundShellTaskIds?: ReadonlySet<string>;
  pendingApproval: PermissionRequest | null;
  /** Run /context detail, exactly like typing it (context-usage panels). （/context detail を入力したのと同じように実行する。コンテキスト使用量パネル用） */
  onShowContextDetail?: () => void;
  /** Open a context instruction file in a read-only preview. （コンテキスト指示ファイル（QWEN.md 等）を読み取り専用プレビューで開く） */
  onOpenMemoryFile?: (
    file: DaemonContextMemoryDetail,
    workspaceCwd: string,
  ) => void;
  /** Click an uploaded image in a user message to preview it in the right panel. （ユーザーメッセージ内のアップロード画像をクリックすると右パネルでプレビューする） */
  onImagePreview?: (src: string, alt?: string) => void;
  onAttachmentPreview?: (file: AttachmentPreviewRequest) => void;
  onInsightReportOpen?: (path: string) => void;
  /** Open the in-place editor; return true when a host owns the lifecycle. （その場編集エディタを開く。ホスト側がライフサイクルを管理する場合は true を返す） */
  onEditUserMessage?: (
    targetTurnIndex: number,
    content: string,
  ) => boolean | void;
  /** Send the text confirmed in the in-place editor. `false` keeps it open. （その場編集で確定したテキストを送信する。`false` を返すとエディタは開いたまま） */
  onSubmitUserMessageEdit?: (
    targetTurnIndex: number,
    content: string,
  ) => boolean | void | Promise<boolean | void>;
  loadingTranscript?: boolean;
  catchingUp?: boolean;
  hasOlderHistory?: boolean;
  loadingOlderHistory?: boolean;
  historyCapacityReached?: boolean;
  historyPaginationError?: boolean;
  onLoadOlderHistory?: (options?: { force?: boolean }) => Promise<void>;
  /**
   * Identity of the session whose transcript `messages` show. Block ids are
   * per-session ordinals, so changing it resets the reading pause, collapse
   * overrides, pagination keep-open, pending page snapshots and scroll anchor.
   *
   * 日本語
   * `messages` が表示しているトランスクリプトのセッション識別子。ブロック ID は
   * セッションごとの連番なので、この値が変わると「読書中の一時停止」、折りたたみの上書き、
   * ページングによる展開維持、保留中のページスナップショット、スクロールアンカーをリセットする。
   */
  sessionKey?: string;
  transcriptBlockCount?: number;
  transcriptActivity?: {
    getSnapshot(): {
      lastEventId?: number;
      blocks?: { readonly length: number };
    };
    subscribe(listener: () => void): () => void;
  };
  onReloadTranscript?: (signal: AbortSignal) => Promise<void>;
  transcriptReloadPaused?: boolean;
  /**
   * True while the agent is still answering. The newest turn then stays
   * expanded and un-collapsible so streaming output is never hidden. When
   * false, stale assistant/thinking/tool-group-thought streaming flags left
   * by a restored replay are settled before render — and stay settled when
   * the session responds again, for as long as their content is unchanged —
   * which is what hosts observe through MarkdownRenderContext.isStreaming.
   *
   * 日本語
   * エージェントがまだ応答中なら true。その間、最新ターンは展開されたまま折りたためず、
   * ストリーミング出力が隠れることはない。false の場合、復元されたリプレイが残した
   * 古い assistant / thinking / tool-group 内 thought の「ストリーミング中」フラグを描画前に
   * 確定（false に）する。セッションが再び応答し始めても、内容が変わらない限り確定状態を保つ。
   * ホストはこれを MarkdownRenderContext.isStreaming として観測する。
   */
  isResponding?: boolean;
  welcomeHeader?: ReactNode;
  centerWelcomeHeader?: boolean;
  workspaceCwd?: string;
  tailContent?: ReactNode;
  tailKey?: string;
  virtualScrollThreshold?: number;
  activeTurnStartedAt?: number;
  /**
   * When true, scroll the tail content into view the moment it first appears
   * even if the user had scrolled up. Opt-in per caller so unrelated inline
   * panels don't yank the reader to the bottom. Defaults to false.
   *
   * 日本語
   * true の場合、末尾コンテンツ（tailContent）が初めて現れた瞬間に、ユーザーが上へ
   * スクロールしていても末尾を表示位置へスクロールする。無関係なインラインパネルで
   * 読者が最下部へ引き戻されないよう、呼び出し側ごとのオプトイン。既定は false。
   */
  autoScrollTailIntoView?: boolean;
  /**
   * Height reserved for app-level floating UI below the transcript, such as the
   * bottom todo/status panel. When it changes while the transcript is following
   * the bottom, perform one more bottom alignment after layout settles.
   *
   * 日本語
   * トランスクリプトの下に重なるアプリ全体のフローティング UI（下部の todo / ステータス
   * パネル等）のために確保する高さ。最下部追従中にこれが変わったら、レイアウト確定後に
   * もう一度最下部へ合わせ直す。
   */
  bottomOverlayInset?: number;
  hideSessionTimeline?: boolean;
  timelineAction?: ReactNode;
  hideFirstUserMessage?: boolean;
  firstTurnMetrics?: {
    durationMs?: number;
    inputTokens?: number;
    outputTokens?: number;
    cachedTokens?: number;
  };
  includeSubagentToolUsageInMetrics?: boolean;
  showRetryHint?: boolean;
  onRetryClick?: () => void;
  failedPromptMessageId?: string;
  failedPromptStatus?: 'failed' | 'uncertain';
  onRetryFailedPrompt?: () => void;
  onBranchSession?: (branchRecordId?: string) => void | Promise<void>;
  onCanScrollToBottomChange?: (canScrollToBottom: boolean) => void;
  turnFileChanges?: ReadonlyMap<string, readonly TurnOutputFileChange[]>;
  turnArtifacts?: ReadonlyMap<string, readonly DaemonSessionArtifact[]>;
  sourceEntries?: readonly WebShellSource[];
  sourceSessionId?: string;
  mcpAppSessionId?: string;
  onSourceOpen?: (source: WebShellSource) => void;
  turnScheduledTasks?: ReadonlyMap<string, readonly TurnOutputScheduledTask[]>;
  onReviewChanges?: (
    changes: readonly TurnOutputFileChange[],
    selectedPath?: string,
  ) => void;
  onOpenArtifact?: (artifactId: string, previewContent?: string) => void;
  onOpenScheduledTask?: (task: TurnOutputScheduledTask) => void;
  onTurnOutputOpen?: (request: TurnOutputOpenRequest) => void;
  onToolResultOpen?: (itemId: string) => void;
  onError?: (error: unknown, fallback: string) => void;
  generateContent?: SessionContentGenerator;
}

function sameIdentities(
  left: readonly unknown[],
  right: readonly unknown[],
): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => Object.is(value, right[index]))
  );
}

function getLastUserMessageId(messages: Message[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role === 'user') return msg.id;
  }
  return null;
}

function getLastMessage(messages: Message[]): Message | undefined {
  return messages[messages.length - 1];
}

function getLastTurnStartMessageId(messages: Message[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg && isTurnStartMessage(msg)) return msg.id;
  }
  return null;
}

// 【補足】DisplayItem は仮想リストの 1 行に相当する「表示用アイテム」の判別共用体
// （discriminated union）。`type` フィールドで種類を見分ける（Java の sealed interface +
// instanceof 分岐に近い）。
// - 'message': 通常のメッセージ 1 件（最終回答なら turnCollapse でターン指標を持つ）
// - 'parallel_agents': 並列実行されたサブエージェント群をまとめた 1 行
// - 'turn_collapse': 折りたたまれたターンの見出し行
// - 'turn_outputs': ターンの成果物（ファイル変更・アーティファクト・予約タスク）カード
// `Extract<U, {type:'message'}>` はユニオン U から該当メンバーだけを取り出す型ユーティリティ。
export type DisplayItem =
  | (Extract<ParallelAgentDisplayItem, { type: 'message' }> & {
      /** Metrics info for the final answer assistant message. （最終回答の assistant メッセージに付く指標情報） */
      turnCollapse?: TurnCollapseHead;
    })
  | Extract<ParallelAgentDisplayItem, { type: 'parallel_agents' }>
  | {
      type: 'turn_collapse';
      key: string;
      turnCollapse: TurnCollapseHead;
    }
  | {
      type: 'turn_outputs';
      key: string;
      turnId: string;
      changes: readonly TurnOutputFileChange[];
      artifacts: readonly DaemonSessionArtifact[];
      scheduledTasks: readonly TurnOutputScheduledTask[];
    };

interface LocateFlashTarget {
  messageId: string;
  callId?: string;
}

export type TurnTimelineNodeKind =
  | 'thought'
  | 'commentary'
  | 'tool'
  | 'agents'
  | 'plan'
  | 'status'
  | 'none';

export interface TurnTimelineNode {
  kind: TurnTimelineNodeKind;
  timestamp?: number;
  label?: string;
}

export interface SessionTimelineEntry {
  id: string;
  label: string;
  detail: string;
  timestamp?: number;
  nodeKinds: TurnTimelineNodeKind[];
  isScheduledTask?: boolean;
}

export interface SessionTimelineRange {
  startIndex: number;
  endIndex: number;
  currentIndex: number;
}

function isForceExpandGroup(
  msg: Message,
  pendingApproval: PermissionRequest | null,
): boolean {
  if (msg.role !== 'tool_group') return false;
  if (
    pendingApproval?.toolCallId &&
    msg.tools.some((t) => toolContainsCallId(t, pendingApproval.toolCallId!))
  )
    return true;
  return false;
}

function isStandaloneTool(tool: ACPToolCall): boolean {
  return isCompletedAskUserQuestion(tool) || !!getMcpAppDisplay(tool.rawOutput);
}

// 【補足】複数ツールを含む tool_group のうち、単独表示すべきツール（回答済みの
// AskUserQuestion や MCP App 表示を持つツール）を独立した tool_group に切り出す。
// 例: [Read, AskUser(完了), Grep] → [Read] / [AskUser] / [Grep] の 3 メッセージ。
// 2 つ目以降の分割片には `${元id}-${先頭ツールのcallId}` という ID を振り、React key の衝突を防ぐ。
// 変更が無ければ元の配列をそのまま返す（参照同一性を保ち、useMemo の再計算を減らすため）。
function splitStandaloneToolGroups(messages: Message[]): Message[] {
  const result: Message[] = [];
  let changed = false;

  for (const message of messages) {
    if (
      message.role !== 'tool_group' ||
      message.tools.length < 2 ||
      !message.tools.some(isStandaloneTool)
    ) {
      result.push(message);
      continue;
    }

    changed = true;
    let segment: ACPToolCall[] = [];
    let segmentIndex = 0;
    const pushSegment = (tools: ACPToolCall[]) => {
      if (tools.length === 0) return;
      result.push({
        ...message,
        id:
          segmentIndex++ === 0
            ? message.id
            : `${message.id}-${tools[0]!.callId}`,
        tools,
      });
    };

    for (const tool of message.tools) {
      if (isStandaloneTool(tool)) {
        pushSegment(segment);
        segment = [];
        pushSegment([tool]);
      } else {
        segment.push(tool);
      }
    }
    pushSegment(segment);
  }

  return changed ? result : messages;
}

// 【補足】コンパクト表示モード用: 連続する thinking と tool_group を 1 つの
// 「要約 tool_group」に集約する。承認待ちツールを含むグループと単独表示ツールは集約しない
// （承認 UI や MCP App が折りたたまれて見えなくならないように）。
function mergeCompactToolGroups(
  messages: Message[],
  pendingApproval: PermissionRequest | null,
): Message[] {
  const result: Message[] = [];
  let i = 0;

  const isMergedToolGroup = (m: Message): boolean =>
    m.role === 'tool_group' &&
    !isForceExpandGroup(m, pendingApproval) &&
    !m.tools.some(isStandaloneTool);

  while (i < messages.length) {
    const msg = messages[i];
    const isThinking = msg.role === 'thinking';

    if (!isThinking && !isMergedToolGroup(msg)) {
      result.push(msg);
      i++;
      continue;
    }

    // A run of thinking + adjacent tool groups aggregates into one summary,
    // keeping the original interleaved order.
    // 連続する thinking と隣接 tool_group のまとまり（run）を、元の交互の順序を保ったまま
    // 1 つの要約に集約する。
    const run: Message[] = [];
    let lastRunIdx = i - 1;
    let j = i;
    while (j < messages.length) {
      const next = messages[j];
      if (next.role === 'thinking' || isMergedToolGroup(next)) {
        run.push(next);
        lastRunIdx = j;
        j++;
        continue;
      }
      break;
    }

    const tools = run
      .filter((m): m is DaemonToolGroupMessage => m.role === 'tool_group')
      .flatMap((group) => group.tools);
    if (
      tools.length === 0 ||
      run.length <= 1 ||
      (run.length >= 2 && run.every(isAgentOnlyToolGroup))
    ) {
      // A lone thought or tool stays a standalone row: only multi-item runs
      // aggregate into a summary. A parallel-agent-only run keeps its direct
      // x/x row; it nests only when thinking or other tools join the run.
      // 単独の thought やツールは独立した行のまま残す（要約にするのは複数要素の run のみ）。
      // 並列エージェントだけの run は直接の x/x 行を保ち、thinking や他ツールが加わったときだけ
      // 要約の中に入れ子にする。
      for (const item of run) result.push(item);
      i = lastRunIdx + 1;
      continue;
    }

    // Each thought remembers the tool that follows it. Consecutive agents may
    // later render as one row anchored at the first agent; launch narration
    // bound to later agents follows that aggregate row.
    // 各 thought は直後に続くツールを記憶する（beforeToolCallId）。連続するエージェントは後で
    // 先頭エージェントを基点とする 1 行にまとめて描画されることがあり、後続エージェントに
    // 紐づく起動時の説明文はその集約行に従う。
    const thoughts: NonNullable<DaemonToolGroupMessage['thoughts']> = [];
    const thoughtsAwaitingTool: Array<(typeof thoughts)[number]> = [];
    for (const item of run) {
      if (item.role === 'thinking') {
        const thought = {
          id: item.id,
          content: item.content,
          ...(item.isStreaming === true ? { isStreaming: true } : {}),
          ...(item.parentToolCallId
            ? { parentToolCallId: item.parentToolCallId }
            : {}),
        };
        thoughts.push(thought);
        thoughtsAwaitingTool.push(thought);
      } else if (item.role === 'tool_group' && item.tools.length > 0) {
        const firstToolCallId = item.tools[0]!.callId;
        for (const thought of thoughtsAwaitingTool) {
          thought.beforeToolCallId = firstToolCallId;
        }
        thoughtsAwaitingTool.length = 0;
      }
    }
    result.push({
      // Synthetic id so the aggregated group never collides with an original
      // message key: React then remounts instead of carrying the expanded
      // summary state into non-compact mode.
      // 集約グループが元メッセージの key と衝突しないよう合成 ID を使う。これにより React は
      // 展開済みの要約状態を非コンパクトモードへ持ち越さず、再マウントする。
      id: summaryRunId(run[0]!.id),
      role: 'tool_group',
      tools,
      ...(thoughts.length > 0 ? { thoughts } : {}),
      timestamp: run[0]!.timestamp,
    });
    i = lastRunIdx + 1;
  }

  return result;
}

// 【補足】ストリーミング中の高速パス: コンパクト集約済みリストの末尾付近（tailPosition は
// 負のインデックス）にある要約グループの最後の thought だけを、届いた thinking の内容で
// 差し替えた新しい配列を返す。毎フレーム全メッセージを再集約するコストを避けるため。
// 条件に合わない場合は undefined を返し、呼び出し側は通常の全再計算にフォールバックする。
function updateCompactStreamingThinkingTail(
  messages: readonly Message[],
  tail: DaemonThinkingMessage,
  tailPosition: number,
): Message[] | undefined {
  const group = messages.at(tailPosition);
  if (
    group?.role !== 'tool_group' ||
    summaryRunFirstMemberId(group.id) === undefined ||
    !group.thoughts?.length
  ) {
    return undefined;
  }
  const thought = group.thoughts[group.thoughts.length - 1];
  if (thought?.isStreaming !== true) return undefined;

  const thoughts = group.thoughts.slice();
  thoughts[thoughts.length - 1] = {
    ...thought,
    content: tail.content,
    isStreaming: true,
  };
  const result = messages.slice();
  result[result.length + tailPosition] = {
    ...group,
    thoughts,
    ...(group.id === summaryRunId(tail.id)
      ? { timestamp: tail.timestamp }
      : {}),
  };
  return result;
}

// 【補足】ストリーミング中フラグ（isStreaming）が残ったままのメッセージを「確定済み」に
// したコピーを返す（イミュータブル更新。変更が無ければ同じ参照を返す）。
function settleStaleStreamingMessage(message: Message): Message {
  if (message.role === 'assistant' || message.role === 'thinking') {
    return message.isStreaming ? { ...message, isStreaming: false } : message;
  }
  if (message.role !== 'tool_group' || !message.thoughts?.length)
    return message;
  let changed = false;
  const thoughts = message.thoughts.map((thought) => {
    if (!thought.isStreaming) return thought;
    changed = true;
    return { ...thought, isStreaming: false };
  });
  return changed ? { ...message, thoughts } : message;
}

/**
 * The content a settleable message carries, ignoring streaming flags. The
 * idle-settle latch records it so a responding render can tell a stale replay
 * row (content never changes) from a genuinely live row that reused the id
 * (content grows every tick).
 *
 * 日本語
 * 確定対象メッセージが持つ内容（ストリーミングフラグは無視）。アイドル時の確定ラッチは
 * これを記録しておき、応答中の描画で「古いリプレイ行（内容が変わらない）」と
 * 「同じ ID を再利用した本当に生きている行（毎ティック内容が増える）」を区別できるようにする。
 */
function staleStreamingContentSignature(message: Message): string | undefined {
  if (message.role === 'assistant' || message.role === 'thinking') {
    return message.content;
  }
  if (message.role === 'tool_group' && message.thoughts?.length) {
    return JSON.stringify(message.thoughts.map((thought) => thought.content));
  }
  return undefined;
}

/** Settled copies are pure in the source message; reuse them per source
 * object instead of recloning the same latched rows every streaming frame.
 * （確定済みコピーは元メッセージだけで決まる純粋な値なので、ストリーミングの毎フレームで
 * 同じラッチ済み行を複製し直さず、元オブジェクト単位で WeakMap にキャッシュして再利用する）
 * 【補足】WeakMap はキーのオブジェクトが不要になれば GC で自動的にエントリも消える。 */
function settleStaleStreamingMessageCached(
  cache: WeakMap<Message, Message>,
  message: Message,
): Message {
  const cached = cache.get(message);
  if (cached !== undefined) return cached;
  const next = settleStaleStreamingMessage(message);
  cache.set(message, next);
  return next;
}

/**
 * Ids an idle render settled, mapped to the content they held at settle time.
 * Reads ignore latches recorded for another `sessionKey`: block ids are
 * per-projection ordinals, so a different session's latch can never be
 * trusted to denote the rows on screen.
 *
 * 日本語
 * アイドル時の描画で確定させた ID と、確定時点の内容の対応表。別の `sessionKey` で
 * 記録されたラッチは読み取り時に無視する。ブロック ID は投影（projection）ごとの連番なので、
 * 別セッションのラッチが画面上の行を指しているとは決して信用できないため。
 */
interface SettledStaleMessages {
  sessionKey: string | undefined;
  ids: ReadonlyMap<string, string>;
}

// 【補足】Message[] → DisplayItem[] 変換の入口。終了済みバックグラウンドエージェントの
// ツール表示を正規化してから、adapters/parallelAgentGrouping.ts の groupParallelAgents で
// 並列エージェントを 1 行にまとめる。getSessionTimelineEntries や MessageList 本体から呼ばれる。
export function groupParallelAgents(sourceMessages: Message[]): DisplayItem[] {
  return groupParallelAgentsBase(
    normalizeTerminalBackgroundAgentTools(sourceMessages),
  );
}

// 【補足】仮想スクロールの各行に使う安定キーを作る。種類ごとに接頭辞を付けて衝突を防ぐ。
// 実行中ターンの折りたたみ行は開始時刻（liveStartedAt）もキーに含め、新しい実行で
// 行が作り直されるようにしている。
export function getDisplayItemVirtualKey(item: DisplayItem): string {
  if (item.type === 'parallel_agents') return `group:${item.key}`;
  if (item.type === 'turn_outputs') return `outputs:${item.key}`;
  if (item.type === 'turn_collapse') {
    const liveKey = item.turnCollapse.liveStartedAt;
    return liveKey === undefined
      ? `tc:${item.key}`
      : `tc:${item.key}:${liveKey}`;
  }
  return `msg:${item.key}`;
}

// 【補足】各ターンの末尾に「ターン成果物カード」（turn_outputs: ファイル変更・
// アーティファクト・予約タスク）を挿入する。ターン境界はユーザー/シェルプロンプト行で判定。
// 最終ターンは応答中（isResponding）の間は成果物が確定していないので挿入しない。
export function attachTurnOutputs(
  items: DisplayItem[],
  isResponding: boolean,
  turnFileChanges?: ReadonlyMap<string, readonly TurnOutputFileChange[]>,
  turnArtifacts?: ReadonlyMap<string, readonly DaemonSessionArtifact[]>,
  turnScheduledTasks?: ReadonlyMap<string, readonly TurnOutputScheduledTask[]>,
): DisplayItem[] {
  if (
    (!turnFileChanges || turnFileChanges.size === 0) &&
    (!turnArtifacts || turnArtifacts.size === 0) &&
    (!turnScheduledTasks || turnScheduledTasks.size === 0)
  ) {
    return items;
  }

  const result: DisplayItem[] = [];
  let currentTurnId: string | null = null;
  const pushTurnOutputs = (turnId: string | null, isFinalTurn: boolean) => {
    if (isFinalTurn && isResponding) return;
    if (!turnId) return;
    const changes = turnFileChanges?.get(turnId) ?? [];
    const artifacts = turnArtifacts?.get(turnId) ?? [];
    const scheduledTasks = turnScheduledTasks?.get(turnId) ?? [];
    if (
      changes.length === 0 &&
      artifacts.length === 0 &&
      scheduledTasks.length === 0
    ) {
      return;
    }
    // The card closes the turn's own content, so it belongs above a local recap
    // that trails the turn rather than after it. Status rows are not turn
    // content, and the walk stops at the turn's own last row, so the card can
    // never land inside the turn.
    // このカードはターン自身の内容を締めくくるものなので、ターンの後ろに続くローカルの
    // 要約（recap）より上に置く。ステータス行はターンの内容ではなく、走査はターン自身の
    // 最後の行で止まるため、カードがターンの途中に入り込むことはない。
    let insertAt = result.length;
    for (let index = result.length - 1; index >= 0; index -= 1) {
      const item = result[index];
      if (item.type !== 'message' || item.message.role !== 'system') break;
      if (item.message.source === 'recap') insertAt = index;
    }
    result.splice(insertAt, 0, {
      type: 'turn_outputs',
      key: turnId,
      turnId,
      changes,
      artifacts,
      scheduledTasks,
    });
  };

  for (const item of items) {
    if (item.type === 'message' && isTurnStartMessage(item.message)) {
      pushTurnOutputs(currentTurnId, false);
      currentTurnId = item.message.id;
    } else if (!currentTurnId && item.type === 'message') {
      currentTurnId = item.message.id;
    } else if (!currentTurnId && item.type === 'parallel_agents') {
      currentTurnId = item.turnId;
    }
    result.push(item);
  }
  pushTurnOutputs(currentTurnId, true);
  return result;
}

// 【補足】実行中（または自動展開中）の並列エージェント行を、そのターンの末尾へ移動する。
// 実行中のエージェント群が常にターンの一番下（最新の位置）に見えるようにするため。
export function pinActiveParallelAgentsToTurnEnd(
  items: DisplayItem[],
  automaticallyExpandedKeys?: ReadonlySet<string>,
): DisplayItem[] {
  const shouldPin = (item: DisplayItem) =>
    item.type === 'parallel_agents' &&
    (automaticallyExpandedKeys?.has(item.key) === true ||
      item.agents.some((agent) => isActiveToolStatus(agent.status)));
  const hasPinnedGroup = items.some((item) => shouldPin(item));
  if (!hasPinnedGroup) return items;

  const result: DisplayItem[] = [];
  let activeGroups: DisplayItem[] = [];
  const flushActiveGroups = () => {
    result.push(...activeGroups);
    activeGroups = [];
  };

  for (const item of items) {
    if (item.type === 'message' && isTurnStartMessage(item.message)) {
      flushActiveGroups();
      result.push(item);
    } else if (shouldPin(item)) {
      activeGroups.push(item);
    } else {
      result.push(item);
    }
  }
  flushActiveGroups();
  return result;
}

export interface ApplyTurnCollapseOptions {
  /**
   * Per-turn user override keyed by the turn's user-message id:
   * `true` = forced expanded, `false` = forced collapsed. Turns absent from the
   * map follow the default (completed turns collapse).
   *
   * 日本語
   * ターンごとのユーザーによる上書き。キーはターンのユーザーメッセージ ID。
   * `true` = 強制展開、`false` = 強制折りたたみ。マップに無いターンは既定動作
   * （完了したターンは折りたたむ）に従う。
   */
  overrides: ReadonlyMap<string, boolean>;
  /**
   * True while the agent is still answering. The final turn then stays expanded
   * and un-collapsible so live output is never hidden.
   *
   * 日本語
   * エージェントが応答中なら true。その間、最終ターンは展開されたまま折りたためず、
   * 実行中の出力が隠れることはない。
   */
  isResponding: boolean;
  activeTurnStartedAt?: number;
  backgroundSummaryGraceActive?: boolean;
  /**
   * Whether the final turn's collapse should keep waiting for unmatched
   * background-agent completions. Pass false once the bounded grace expires
   * so a lost notification cannot pin the turn expanded forever.
   *
   * 日本語
   * 最終ターンの折りたたみを、対応の取れないバックグラウンドエージェント完了通知の到着まで
   * 待たせ続けるかどうか。上限付きの猶予が切れたら false を渡し、失われた通知のせいで
   * ターンが永遠に展開されたまま固定されないようにする。
   */
  waitForUnmatchedAgentCompletions?: boolean;
  /**
   * Bound the matched-notification ordering wait (final answer already on
   * screen before the completion landed, summary narration still expected).
   * Pass false once the caller's grace window expires so a summary that never
   * arrives cannot pin the turn (and its parallel-agents group) open forever.
   *
   * 日本語
   * 対応の取れた通知の「順序待ち」（完了通知が届く前に最終回答が既に画面にあり、
   * 要約の説明文がまだ届く見込みの状態）に上限を設ける。呼び出し側の猶予時間が切れたら
   * false を渡し、届かない要約のせいでターン（とその並列エージェントグループ）が
   * 永遠に開いたままにならないようにする。
   */
  waitForOrderedNarration?: boolean;
  terminalBackgroundShellTaskIds?: ReadonlySet<string>;
  automaticallyExpandedAgentKeys?: ReadonlySet<string>;
  /**
   * Tool-call id of a pending approval, if any. The turn containing it is
   * force-expanded so the inline approve/reject UI is never folded away (mirrors
   * compact mode's `isForceExpandGroup`).
   *
   * 日本語
   * 承認待ちのツール呼び出し ID（あれば）。それを含むターンは強制展開され、インラインの
   * 承認/拒否 UI が折りたたまれて隠れることはない（コンパクトモードの
   * `isForceExpandGroup` と同じ考え方）。
   */
  pendingApprovalCallId?: string | null;
  includeSubagentToolUsageInMetrics?: boolean;
  /**
   * Turns kept expanded despite being complete. Two sources: pagination
   * split-turn detection (the tail was on screen before pagination completed
   * the user prompt), and the anchor fallback (a turn collapsed while a
   * history anchor sat on it). Entries persist until the user toggles the
   * turn or the screen is cleared; an explicit user toggle always wins.
   *
   * 日本語
   * 完了していても展開したまま保つターン。由来は 2 つ: ページングによる分割ターン検出
   * （ページングでユーザープロンプトが補完される前に、ターンの末尾部分が既に画面に
   * 表示されていた場合）と、アンカーのフォールバック（履歴アンカーが載っている間に
   * ターンが折りたたまれた場合）。エントリはユーザーがターンを切り替えるか画面がクリア
   * されるまで残る。ユーザーの明示的な切り替えが常に優先される。
   */
  paginatedExpanded?: ReadonlySet<string>;
  /** Master switch; when false the items pass through untouched. （マスタースイッチ。false の場合アイテムはそのまま素通りする） */
  enabled: boolean;
}

/**
 * A workspace agent's reply in the session. It is never the session's own
 * answer: its record can land inside a main-model turn (the user prompted
 * while the agent ran), and taking it as that turn's final answer would fold
 * the main reply on collapse and move the copy / feedback / branch footer
 * onto the agent's reply.
 *
 * 日本語
 * セッション内のワークスペースエージェントからの返信かどうか。これはセッション自身の回答では
 * ない。その記録はメインモデルのターンの途中に入り込むことがあり（エージェント実行中に
 * ユーザーがプロンプトを送った場合）、それをターンの最終回答とみなすと、折りたたみ時に
 * メインの回答が畳まれ、コピー/フィードバック/ブランチのフッターがエージェントの返信側に
 * 移ってしまう。
 */
function isAgentReply(item: DisplayItem): boolean {
  return (
    item.type === 'message' &&
    item.message.role === 'assistant' &&
    item.message.agentMessage?.kind === 'agent_message'
  );
}

function isFinalContentCandidate(
  item: DisplayItem,
  includeBackgroundNotifications: boolean,
): boolean {
  return (
    item.type === 'message' &&
    !isAgentReply(item) &&
    (item.message.role === 'assistant' ||
      (includeBackgroundNotifications &&
        item.message.role === 'system' &&
        item.message.source === 'background_notification')) &&
    // `content` is typed `string`, but daemon SSE text can be undefined at
    // runtime (transcriptToMessages copies `textBlock.text` through). Guard it:
    // `applyTurnCollapse` runs in render, so a bare `.trim()` would blank the
    // whole transcript.
    // `content` の型は `string` だが、daemon の SSE テキストは実行時に undefined になりうる
    // （transcriptToMessages が `textBlock.text` をそのまま写すため）。ガードしておく:
    // `applyTurnCollapse` は描画中に動くので、素の `.trim()` で例外が出るとトランスクリプト
    // 全体が真っ白になってしまう。
    !!item.message.content &&
    item.message.content.trim().length > 0
  );
}

// 【補足】ターン範囲 (start, end] を後ろから走査し、「最終回答」とみなせる行の
// インデックスを返す（無ければ -1）。回答テキストより後ろにツール実行などの作業行がある場合、
// その回答は途中経過なので最終回答にしない。バックグラウンド通知でターンが再開された
// マーカーを越えたら「後続作業あり」フラグをリセットする。
function findFinalAnswerIndex(
  items: readonly DisplayItem[],
  start: number,
  end: number,
  includeBackgroundNotifications = true,
): number {
  let hasLaterWork = false;
  for (let i = end; i > start; i--) {
    const item = items[i]!;
    if (
      item.type === 'message' &&
      item.message.role === 'system' &&
      item.message.source === 'background_notification_turn_started'
    ) {
      hasLaterWork = false;
    } else if (isExecutionWorkStep(item)) {
      hasLaterWork = true;
    } else if (
      !hasLaterWork &&
      isFinalContentCandidate(item, includeBackgroundNotifications)
    ) {
      return i;
    }
  }
  return -1;
}

function collectFinalAssistantTurnIds(
  items: readonly DisplayItem[],
  {
    isResponding,
    latestTurnAwaitsAgentSummary,
    gateBackgroundAgentStatus,
  }: {
    isResponding: boolean;
    latestTurnAwaitsAgentSummary: boolean;
    gateBackgroundAgentStatus: boolean;
  },
): ReadonlyMap<string, string> {
  const userIdxs: number[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.type === 'message' && isTurnStartMessage(item.message)) {
      userIdxs.push(i);
    }
  }

  const turnIdByAssistantId = new Map<string, string>();
  for (let k = 0; k < userIdxs.length; k++) {
    const start = userIdxs[k];
    const end = (k + 1 < userIdxs.length ? userIdxs[k + 1] : items.length) - 1;
    if (
      k === userIdxs.length - 1 &&
      (isResponding ||
        (gateBackgroundAgentStatus && latestTurnAwaitsAgentSummary))
    ) {
      continue;
    }
    // A turn that still owns active background-agent work is not final,
    // whether it is the latest turn or the user has moved on to a newer one.
    // 実行中のバックグラウンドエージェント作業を抱えるターンは、最新ターンであっても、
    // ユーザーが既に新しいターンへ進んでいても、確定（final）とはみなさない。
    if (
      gateBackgroundAgentStatus &&
      turnHasActiveBackgroundAgent(items, start, end)
    ) {
      continue;
    }
    const turnHead = items[start];
    const answerIdx = findFinalAnswerIndex(items, start, end, false);
    if (answerIdx < 0) continue;
    const item = items[answerIdx];
    if (
      turnHead?.type === 'message' &&
      item.type === 'message' &&
      item.message.role === 'assistant'
    ) {
      turnIdByAssistantId.set(item.message.id, turnHead.message.id);
    }
  }
  return turnIdByAssistantId;
}

// A passive completion can split one streamed answer into several rows.
// Keep those segments, but stop at work or an automatic execution marker.
// 受動的な完了通知（background_task_completed）によって、1 つのストリーミング回答が
// 複数行に分割されることがある。それらの断片は回答の一部として残すが、作業行や自動実行の
// マーカーに当たったら遡りを止める。
function findAnswerStartIndex(
  items: readonly DisplayItem[],
  start: number,
  answerIdx: number,
): number {
  let answerStartIdx = answerIdx;
  if (answerIdx < 0 || !isFinalContentCandidate(items[answerIdx]!, false)) {
    return answerStartIdx;
  }
  let crossedCompletion = false;
  for (let i = answerIdx - 1; i > start; i--) {
    const item = items[i]!;
    if (item.type !== 'message') break;
    if (item.message.role === 'system' && item.message.source === 'mod_log') {
      continue;
    }
    if (
      item.message.role === 'system' &&
      item.message.source === 'background_task_completed'
    ) {
      crossedCompletion = true;
    } else if (crossedCompletion && item.message.role === 'assistant') {
      answerStartIdx = i;
      crossedCompletion = false;
    } else {
      break;
    }
  }
  return answerStartIdx;
}

function isTurnFromSession(data: unknown): boolean {
  if (!data || typeof data !== 'object' || !('backgroundTask' in data)) {
    return false;
  }
  const task = (data as { backgroundTask?: { fromSession?: unknown } })
    .backgroundTask;
  return !!task?.fromSession;
}

/**
 * A turn's hideable "steps": tool activity, plans, mid-turn assistant text,
 * non-final background notifications, and background result markers. Final
 * content and other system/shell/insight rows (errors, cancellations, command
 * output) are kept visible even when the turn is collapsed.
 *
 * 日本語
 * ターンの「隠せるステップ」: ツール実行、プラン、ターン途中の assistant テキスト、
 * 最終でないバックグラウンド通知、バックグラウンド結果マーカー。最終的な内容や、
 * その他の system/shell/insight 行（エラー、キャンセル、コマンド出力）はターンを
 * 折りたたんでも表示したまま残す。
 */
function isHideableStep(item: DisplayItem, isFinalAnswer: boolean): boolean {
  if (item.type === 'parallel_agents') return true;
  if (item.type === 'turn_outputs') return false;
  if (item.type === 'turn_collapse') return false;
  switch (item.message.role) {
    case 'tool_group':
      return !item.message.tools.some(isCompletedAskUserQuestion);
    case 'plan':
      return true;
    case 'assistant':
      // An agent's reply is its own message, kept like a user row.
      // エージェントの返信は独立したメッセージなので、ユーザー行と同様に表示を残す。
      return !isFinalAnswer && !isAgentReply(item);
    case 'thinking':
      return true;
    case 'system':
      if (item.message.source === 'background_notification') {
        return !isFinalAnswer;
      }
      // A turn another session's reply started keeps its source in view.
      // 別セッションからの返信で始まったターンは、その発生源の行を表示したまま残す。
      if (
        item.message.source === 'background_notification_turn_started' &&
        isTurnFromSession(item.message.data)
      ) {
        return false;
      }
      return (
        item.message.source === 'background_notification_turn_started' ||
        item.message.source === 'background_task_completed' ||
        item.message.source === 'vision_bridge_notice'
      );
    case 'user':
    case 'user_shell':
    case 'btw':
    case 'insight_progress':
    case 'insight_ready':
    case 'insight_error':
      return false;
    default: {
      // Compile-time exhaustiveness: a newly added DaemonMessage role fails to
      // assign to `never` here. At runtime (e.g. a newer daemon sending an
      // unknown role) it falls through as not-hideable — kept visible rather
      // than crashing the transcript or vanishing from a collapsed turn.
      // コンパイル時の網羅性チェック: DaemonMessage に新しい role が追加されると、ここで
      // `never` への代入が型エラーになる（Java の switch パターンマッチの網羅性に近い）。
      // 実行時（例: 新しい daemon が未知の role を送ってきた場合）は「隠せない」扱いで
      // 素通りさせる。トランスクリプトをクラッシュさせたり折りたたみで消したりせず表示を残す。
      const _exhaustive: never = item.message;
      return false;
    }
  }
}

function isMidTurnInjectedDebugMessage(message: { source?: string }): boolean {
  return message.source === 'mid_turn_message_injected';
}

export function getTurnTimelineNode(
  item: DisplayItem,
  t?: (key: string, vars?: Record<string, string | number>) => string,
): TurnTimelineNode {
  if (item.type === 'parallel_agents') {
    return {
      kind: 'agents',
      timestamp: item.timestamp,
      label: t ? t('timeline.parallelAgents') : 'Parallel agents',
    };
  }
  if (item.type === 'turn_outputs') return { kind: 'none' };
  if (item.type !== 'message') return { kind: 'none' };

  const { message } = item;
  switch (message.role) {
    case 'thinking':
      return {
        kind: 'thought',
        timestamp: message.timestamp,
        label: t ? t('timeline.thinking') : 'Thinking',
      };
    case 'assistant':
      if (item.turnCollapse)
        return { kind: 'none', timestamp: message.timestamp };
      if (!compactTimelineText(message.content, 1))
        return { kind: 'none', timestamp: message.timestamp };
      return {
        kind: 'commentary',
        timestamp: message.timestamp,
        label: t ? t('timeline.assistantUpdate') : 'Assistant update',
      };
    case 'tool_group': {
      const count = message.tools.length;
      return {
        kind: 'tool',
        timestamp: message.timestamp,
        label: t
          ? t('timeline.toolCalls', { count })
          : `${count} tool call${count === 1 ? '' : 's'}`,
      };
    }
    case 'plan':
      return {
        kind: 'plan',
        timestamp: message.timestamp,
        label: t ? t('timeline.planUpdate') : 'Plan update',
      };
    case 'system':
      return isMidTurnInjectedDebugMessage(message)
        ? {
            kind: 'status',
            timestamp: message.timestamp,
            label: t ? t('timeline.statusUpdate') : 'Status update',
          }
        : { kind: 'none', timestamp: message.timestamp };
    case 'user':
    case 'user_shell':
    case 'btw':
    case 'insight_progress':
    case 'insight_ready':
    case 'insight_error':
      return { kind: 'none', timestamp: message.timestamp };
    default: {
      const _exhaustive: never = message;
      return { kind: 'none' };
    }
  }
}

function compactTimelineText(
  raw: string | null | undefined,
  maxLength: number,
  options: { stripMarkdown?: boolean } = {},
): string {
  const source =
    options.stripMarkdown === true ? cleanTimelineMarkdown(raw) : (raw ?? '');
  const compact = source.replace(/\s+/g, ' ').trim();
  if (maxLength <= 0) return '';
  if (!compact) return '';
  const chars = Array.from(compact);
  return chars.length > maxLength
    ? `${chars.slice(0, maxLength - 1).join('')}…`
    : compact;
}

// 【補足】タイムライン表示用に Markdown 記法を簡易的に取り除く。コードは一時的に
// \u0000番号\u0000 のプレースホルダーへ退避し、強調記号の除去処理から守ってから最後に戻す。
function cleanTimelineMarkdown(raw: string | null | undefined): string {
  if (!raw) return '';
  const inlinePlaceholders: string[] = [];
  const stashInline = (value: string) => {
    const key = `\u0000${inlinePlaceholders.length}\u0000`;
    inlinePlaceholders.push(value);
    return key;
  };

  let cleaned = raw
    .replace(/```[^\n`]*\n?([\s\S]*?)```/g, (_match, code: string) =>
      stashInline(code),
    )
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`\n]+)`/g, (_match, code: string) => stashInline(code))
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '');

  cleaned = stripBalancedTimelineMarker(cleaned, '~~');
  cleaned = stripBalancedTimelineMarker(cleaned, '**');
  cleaned = stripBalancedTimelineMarker(cleaned, '__');
  cleaned = cleaned
    .replace(/\*([^*\s][^*]*?\S)\*/g, '$1')
    .replace(
      /(^|[^\p{L}\p{N}_])_([^_\s][^_]*?\S)_(?=$|[^\p{L}\p{N}_])/gu,
      '$1$2',
    );

  for (const [index, value] of inlinePlaceholders.entries()) {
    cleaned = cleaned.split(`\u0000${index}\u0000`).join(value);
  }
  return cleaned;
}

function stripBalancedTimelineMarker(raw: string, marker: string): string {
  let result = '';
  let index = 0;
  while (index < raw.length) {
    const start = raw.indexOf(marker, index);
    if (start === -1) return result + raw.slice(index);

    const contentStart = start + marker.length;
    const end = raw.indexOf(marker, contentStart);
    if (end === -1) return result + raw.slice(index);

    const content = raw.slice(contentStart, end);
    result +=
      content.trim().length === 0
        ? raw.slice(index, end + marker.length)
        : raw.slice(index, start) + content;
    index = end + marker.length;
  }
  return result;
}

function timelineLabelForTurn(
  message: Message,
  t?: (key: string, vars?: Record<string, string | number>) => string,
): string {
  const raw =
    message.role === 'user'
      ? message.content
      : message.role === 'user_shell'
        ? message.command
        : '';
  const compact = compactTimelineText(raw, 32);
  if (!compact) return t ? t('timeline.userTurn') : 'User turn';
  return compact;
}

function isScheduledTaskMessage(message: {
  role: Message['role'];
  source?: string;
}): boolean {
  return message.role === 'user' && isAutomaticTriggerSource(message.source);
}

// Collapse and timeline turns start at chat prompts and shell prompts; new-chat
// auto-follow still uses getLastUserMessageId so shell prompts do not jump.
// 折りたたみとタイムラインのターンは、チャットプロンプトとシェルプロンプトから始まる。
// 新規チャットの自動追従は引き続き getLastUserMessageId を使うので、シェルプロンプトでは
// 表示位置がジャンプしない。
function isTurnStartMessage(message: Message): boolean {
  return message.role === 'user' || message.role === 'user_shell';
}

// Find the turn head (user message id) owning the message referenced by a
// `msg:` row key, when the message is still present.
// `msg:` 形式の行キーが指すメッセージを所有するターン先頭（ユーザーメッセージ ID）を探す
// （そのメッセージがまだ存在する場合のみ）。
function turnIdOfMessageRow(
  messages: Message[],
  rowKey: string,
): string | undefined {
  if (!rowKey.startsWith('msg:')) return undefined;
  let messageId = rowKey.slice('msg:'.length);
  // Compact-aggregate row keys embed the run's first member id. Resolve
  // through it so the key still maps to its turn when looked up in the raw
  // message list, including after a page extending the run re-keyed the
  // aggregate.
  // コンパクト集約行のキーには run の先頭メンバー ID が埋め込まれている。それを経由して
  // 解決することで、生のメッセージ一覧で引いてもキーが正しいターンに対応する
  // （run を延長するページの読み込みで集約行のキーが変わった後でも）。
  messageId = summaryRunFirstMemberId(messageId) ?? messageId;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.id !== messageId) continue;
    for (let j = i; j >= 0; j--) {
      const candidate = messages[j];
      if (candidate && isTurnStartMessage(candidate)) return candidate.id;
    }
    return undefined;
  }
  return undefined;
}

// True when the given turn currently renders as a collapsed turn_collapse row.
// 指定ターンが現在、折りたたまれた turn_collapse 行として描画されていれば true。
function isTurnCollapsedInVisibleItems(
  items: DisplayItem[],
  turnId: string,
): boolean {
  for (const item of items) {
    if (item.type === 'turn_collapse' && item.turnCollapse.turnId === turnId) {
      return item.turnCollapse.collapsed;
    }
  }
  return false;
}

function timelineDetailSnippetForMessage(
  message: Message,
  t?: (key: string, vars?: Record<string, string | number>) => string,
): string {
  switch (message.role) {
    case 'thinking':
      // Thinking content may include private model reasoning; keep details label-only.
      // thinking の内容にはモデルの非公開の推論が含まれうるので、詳細はラベルだけにする。
      return t ? t('timeline.kind.thought') : 'thinking';
    case 'assistant':
      return compactTimelineText(message.content, 120, { stripMarkdown: true });
    case 'tool_group': {
      const count = message.tools.length;
      return t
        ? t('timeline.toolCalls', { count })
        : `${count} tool call${count === 1 ? '' : 's'}`;
    }
    case 'plan':
      return t ? t('timeline.planDetail') : 'plan update';
    case 'system':
      return isMidTurnInjectedDebugMessage(message)
        ? compactTimelineText(message.content, 120, { stripMarkdown: true })
        : '';
    case 'user':
    case 'user_shell':
    case 'btw':
    case 'insight_progress':
    case 'insight_ready':
    case 'insight_error':
      return '';
    default: {
      const _exhaustive: never = message;
      return '';
    }
  }
}

function timelineDetailSnippetForItem(
  item: DisplayItem,
  t?: (key: string, vars?: Record<string, string | number>) => string,
): string {
  if (item.type === 'parallel_agents') {
    const count = item.agents.length;
    return t
      ? t('timeline.parallelAgentsDetail', { count })
      : `${count} parallel agent${count === 1 ? '' : 's'}`;
  }
  if (item.type === 'turn_outputs') return '';
  if (item.type !== 'message') return '';
  return timelineDetailSnippetForMessage(item.message, t);
}

function getKindLabel(
  kind: TurnTimelineNodeKind,
  t?: (key: string, vars?: Record<string, string | number>) => string,
): string {
  if (!t) return SESSION_TIMELINE_KIND_LABEL[kind];
  return t(`timeline.kind.${kind}`);
}

function timelineDetailForTurn(
  turnItems: readonly DisplayItem[],
  finalAssistantId: string | null,
  nodeKinds: readonly TurnTimelineNodeKind[],
  t?: (key: string, vars?: Record<string, string | number>) => string,
): string {
  if (finalAssistantId !== null) {
    for (const item of turnItems) {
      if (item.type !== 'message') continue;
      const { message } = item;
      if (message.id !== finalAssistantId || message.role !== 'assistant') {
        continue;
      }
      const finalAnswerDetail = compactTimelineText(message.content, 180, {
        stripMarkdown: true,
      });
      if (finalAnswerDetail) return finalAnswerDetail;
    }
  }

  const snippets: string[] = [];
  for (let i = 0; i < turnItems.length; i += 1) {
    const item = turnItems[i]!;
    if (
      item.type === 'message' &&
      finalAssistantId !== null &&
      item.message.id === finalAssistantId
    ) {
      continue;
    }
    const snippet = timelineDetailSnippetForItem(item, t);
    if (snippet) snippets.push(snippet);
  }

  const detail = compactTimelineText(snippets.join(' · '), 180);
  if (detail) return detail;
  if (nodeKinds.length > 0) {
    return nodeKinds.map((kind) => getKindLabel(kind, t)).join(' · ');
  }
  return t ? t('timeline.noActivity') : 'No activity';
}

// 【補足】セッションタイムライン（ターン一覧ナビゲーション）のエントリを作る。
// メッセージをターン先頭（user / user_shell）で区切り、各ターンについて
// ラベル（プロンプト先頭 32 文字）、詳細（最終回答の要約、無ければ各ステップの要約）、
// 含まれるノード種別（thought/tool/agents など）をまとめる。
export function getSessionTimelineEntries(
  messages: readonly Message[],
  t?: (key: string, vars?: Record<string, string | number>) => string,
): SessionTimelineEntry[] {
  const entries: SessionTimelineEntry[] = [];
  let turnStart: Message | null = null;
  let turnItems: Message[] = [];

  const pushTurn = () => {
    if (!turnStart) return;
    const timelineItems = groupParallelAgents(turnItems);
    const finalAssistantIndex = findFinalAnswerIndex(
      timelineItems,
      -1,
      timelineItems.length - 1,
      false,
    );
    const finalAssistantItem =
      finalAssistantIndex >= 0 ? timelineItems[finalAssistantIndex] : null;
    const finalAssistantId =
      finalAssistantItem?.type === 'message' &&
      finalAssistantItem.message.role === 'assistant' &&
      !finalAssistantItem.message.isStreaming &&
      compactTimelineText(finalAssistantItem.message.content, 1, {
        stripMarkdown: true,
      }).length > 0
        ? finalAssistantItem.message.id
        : null;
    const nodeKinds: TurnTimelineNodeKind[] = [];
    for (const item of timelineItems) {
      if (
        item.type === 'message' &&
        finalAssistantId !== null &&
        item.message.id === finalAssistantId
      ) {
        continue;
      }
      const node = getTurnTimelineNode(item, t);
      if (node.kind !== 'none' && !nodeKinds.includes(node.kind)) {
        nodeKinds.push(node.kind);
      }
    }

    entries.push({
      id: turnStart.id,
      label: timelineLabelForTurn(turnStart, t),
      detail: timelineDetailForTurn(
        timelineItems,
        finalAssistantId,
        nodeKinds,
        t,
      ),
      timestamp: turnStart.timestamp,
      nodeKinds,
      ...(isScheduledTaskMessage(turnStart) ? { isScheduledTask: true } : {}),
    });
  };

  for (const message of messages) {
    if (isTurnStartMessage(message)) {
      pushTurn();
      turnStart = message;
      turnItems = [];
      continue;
    }
    if (turnStart) {
      turnItems.push(message);
    }
  }
  pushTurn();

  return entries;
}

function TimelineClockIcon() {
  return (
    <svg
      className={styles.sessionTimelineDetailsIcon}
      viewBox="0 0 16 16"
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="8" cy="8" r="6.25" />
      <path d="M8 4.5v4l-2.5 2" />
    </svg>
  );
}

function toolTimelineSignature(tool: ACPToolCall): string {
  const rawOutput =
    tool.rawOutput && typeof tool.rawOutput === 'object'
      ? (tool.rawOutput as Record<string, unknown>)
      : undefined;
  return [
    tool.callId,
    tool.toolName,
    tool.kind ?? '',
    tool.status,
    tool.parentToolCallId ?? '',
    tool.subContent ? 'sub-content' : '',
    tool.subTools?.length ?? 0,
    String(tool.args?.subagent_type ?? ''),
    tool.args?.run_in_background === true ? 'background' : '',
    String(rawOutput?.['type'] ?? ''),
    String(rawOutput?.['status'] ?? ''),
  ].join(':');
}

// 【補足】タイムラインの再計算が必要かを判定するための文字列シグネチャ。タイムラインに
// 影響する情報だけを連結する（ストリーミング中の本文は 'streaming' に置き換え、
// 1 文字ごとの再計算を避ける）。
export function getSessionTimelineSignature(
  messages: readonly Message[],
): string {
  return messages
    .map((message) => {
      const base = `${message.id}:${message.role}:${message.timestamp ?? ''}`;
      switch (message.role) {
        case 'assistant':
        case 'thinking':
          return `${base}:${message.isStreaming ? 'streaming' : message.content}`;
        case 'tool_group':
          return `${base}:${message.tools.map(toolTimelineSignature).join(',')}`;
        case 'system':
          return `${base}:${message.variant}:${message.source ?? ''}:${message.content}`;
        case 'user':
          return `${base}:${message.content}`;
        case 'user_shell':
          return `${base}:${message.command}`;
        case 'plan':
        case 'btw':
        case 'insight_progress':
        case 'insight_ready':
        case 'insight_error':
          return base;
        default: {
          const _exhaustive: never = message;
          return base;
        }
      }
    })
    .join('|');
}

function isExecutionWorkStep(item: DisplayItem): boolean {
  if (item.type === 'parallel_agents') return true;
  if (item.type === 'turn_outputs') return false;
  if (item.type === 'turn_collapse') return false;
  return item.message.role === 'tool_group' || item.message.role === 'plan';
}

function activeExecutionKey(item: DisplayItem): string | null {
  if (item.type === 'turn_outputs') return null;

  if (item.type === 'turn_collapse') {
    if (item.turnCollapse.liveStartedAt === undefined) return null;
    if (
      item.turnCollapse.toolCallCount === undefined ||
      item.turnCollapse.toolCallCount <= 0
    ) {
      return null;
    }
    return `turn:${item.turnCollapse.turnId}:${item.turnCollapse.toolCallCount}`;
  }

  if (item.type === 'parallel_agents') {
    const activeAgents = item.agents.filter((agent) =>
      isActiveToolStatus(agent.status),
    );
    if (activeAgents.length === 0) return null;
    return `agents:${item.key}:${activeAgents.map((agent) => agent.callId).join(',')}`;
  }

  if (item.message.role !== 'tool_group') return null;
  const activeTools = item.message.tools.filter((tool) =>
    isActiveToolStatus(tool.status),
  );
  if (activeTools.length === 0) return null;
  return `tools:${item.message.id}:${activeTools.map((tool) => tool.callId).join(',')}`;
}

function latestActiveExecutionKey(
  items: readonly DisplayItem[],
): string | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const key = activeExecutionKey(items[i]!);
    if (key) return key;
  }
  return null;
}

function terminalTurnTimestamp(item: DisplayItem): number | undefined {
  if (item.type !== 'message' || item.message.role !== 'system') {
    return undefined;
  }
  return item.message.source === 'prompt_cancelled' ||
    item.message.source === 'turn_error'
    ? item.message.timestamp
    : undefined;
}

function isTurnErrorItem(item: DisplayItem): boolean {
  return (
    item.type === 'message' &&
    item.message.role === 'system' &&
    item.message.source === 'turn_error'
  );
}

function assistantContentTimestamp(item: DisplayItem): number | undefined {
  if (item.type !== 'message' || item.message.role !== 'assistant') {
    return undefined;
  }
  return item.message.content?.trim() ? item.message.timestamp : undefined;
}

/**
 * Main-agent token usage contribution of a row. Subagent usage is carried by
 * the root agent tool's execution summary and is added separately below.
 *
 * 日本語
 * 行ごとのメインエージェントのトークン使用量。サブエージェントの使用量は、ルートの
 * エージェントツールの実行サマリ（executionSummary）に含まれており、下で別途加算する。
 */
function itemAssistantUsage(item: DisplayItem):
  | {
      inputTokens: number;
      outputTokens: number;
      cachedTokens?: number;
    }
  | undefined {
  return item.type === 'message' && item.message.role === 'assistant'
    ? item.message.usage
    : undefined;
}

interface TurnTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
}

function finiteTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function subagentUsage(
  tool: ACPToolCall,
): { callId: string; usage: TurnTokenUsage } | undefined {
  if (tool.parentToolCallId || !isSubAgentToolCall(tool)) return undefined;
  const raw =
    tool.rawOutput && typeof tool.rawOutput === 'object'
      ? (tool.rawOutput as Record<string, unknown>)
      : undefined;
  const summary =
    raw?.['executionSummary'] && typeof raw['executionSummary'] === 'object'
      ? (raw['executionSummary'] as Record<string, unknown>)
      : undefined;
  const inputTokens = finiteTokenCount(summary?.['inputTokens']);
  const outputTokens = finiteTokenCount(summary?.['outputTokens']);
  if (inputTokens === undefined && outputTokens === undefined) return undefined;
  const cachedTokens = finiteTokenCount(summary?.['cachedTokens']);
  return {
    callId: tool.callId,
    usage: {
      inputTokens: inputTokens ?? 0,
      outputTokens: outputTokens ?? 0,
      ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    },
  };
}

function itemSubagentUsages(
  item: DisplayItem,
): Array<{ callId: string; usage: TurnTokenUsage }> {
  if (item.type === 'parallel_agents') {
    return item.agents.flatMap((agent) => subagentUsage(agent) ?? []);
  }
  if (item.type !== 'message' || item.message.role !== 'tool_group') return [];
  return item.message.tools.flatMap((tool) => subagentUsage(tool) ?? []);
}

function itemToolCallCount(item: DisplayItem): number {
  if (item.type === 'parallel_agents') return item.agents.length;
  if (item.type === 'turn_outputs') return 0;
  if (item.type === 'turn_collapse') return 0;
  return item.message.role === 'tool_group'
    ? item.message.tools.filter(
        (tool) => !isAskUserQuestionToolName(tool.toolName),
      ).length
    : 0;
}

/**
 * Walk backwards from `index` to the user-message row that heads its turn and
 * return that turn's id, or null when `index` precedes the first turn.
 *
 * 日本語
 * `index` から後ろ向きに、そのターンの先頭にあるユーザーメッセージ行まで遡り、
 * そのターンの ID を返す。`index` が最初のターンより前なら null を返す。
 */
export function findTurnIdForIndex(
  items: readonly DisplayItem[],
  index: number,
): string | null {
  for (let i = Math.min(index, items.length - 1); i >= 0; i--) {
    const item = items[i];
    if (item.type === 'message' && isTurnStartMessage(item.message)) {
      return item.message.id;
    }
  }
  return null;
}

export function getTurnIdByDisplayIndex(
  items: readonly DisplayItem[],
): Array<string | null> {
  const turnIds: Array<string | null> = [];
  let currentTurnId: string | null = null;
  for (const item of items) {
    if (item.type === 'message' && isTurnStartMessage(item.message)) {
      currentTurnId = item.message.id;
    }
    turnIds.push(currentTurnId);
  }
  return turnIds;
}

function timelineIndexForDisplayIndex(
  visibleItems: readonly DisplayItem[],
  index: number,
  entryIndexById: ReadonlyMap<string, number>,
  turnIdByDisplayIndex?: readonly (string | null)[],
): number | null {
  const turnId =
    turnIdByDisplayIndex === undefined
      ? findTurnIdForIndex(visibleItems, index)
      : (turnIdByDisplayIndex[index] ?? null);
  if (!turnId) return null;
  return entryIndexById.get(turnId) ?? null;
}

// 【補足】画面に見えている行インデックス群から、タイムライン上で「いま見えている範囲」
// （開始/終了エントリ番号と現在位置）を求める。タイムラインのハイライト表示に使う。
export function getSessionTimelineRangeForIndexes(
  visibleItems: readonly DisplayItem[],
  visibleItemIndexes: readonly number[],
  entryIndexById: ReadonlyMap<string, number>,
  currentItemIndex?: number | null,
  turnIdByDisplayIndex: readonly (string | null)[] = getTurnIdByDisplayIndex(
    visibleItems,
  ),
): SessionTimelineRange | null {
  let startIndex = Number.POSITIVE_INFINITY;
  let endIndex = -1;

  for (const visibleItemIndex of visibleItemIndexes) {
    if (visibleItemIndex < 0 || visibleItemIndex >= visibleItems.length) {
      continue;
    }
    const timelineIndex = timelineIndexForDisplayIndex(
      visibleItems,
      visibleItemIndex,
      entryIndexById,
      turnIdByDisplayIndex,
    );
    if (timelineIndex === null) continue;
    startIndex = Math.min(startIndex, timelineIndex);
    endIndex = Math.max(endIndex, timelineIndex);
  }

  if (endIndex < 0) return null;

  const currentIndex =
    currentItemIndex === undefined || currentItemIndex === null
      ? null
      : timelineIndexForDisplayIndex(
          visibleItems,
          currentItemIndex,
          entryIndexById,
          turnIdByDisplayIndex,
        );

  return {
    startIndex,
    endIndex,
    currentIndex:
      currentIndex !== null &&
      currentIndex >= startIndex &&
      currentIndex <= endIndex
        ? currentIndex
        : endIndex,
  };
}

/**
 * Fold each completed turn down to its prompt and final answer, hiding the
 * intermediate steps (thinking, tool calls, mid-turn assistant text) behind a
 * toggle attached to the prompt row. A turn spans one user message up to the
 * next; its "final answer" is the last assistant row carrying visible content.
 * The leading user row of every collapsible turn is tagged with a
 * `TurnCollapseHead`; when collapsed, the hidden middle rows are dropped and the
 * final answer's own thinking is stripped so only its purple-prefixed content
 * remains. Returns the original array untouched when disabled or when there is
 * nothing to collapse.
 *
 * 日本語
 * 完了した各ターンを「プロンプトと最終回答」だけに畳み、途中のステップ（thinking、
 * ツール呼び出し、ターン途中の assistant テキスト）をプロンプト行に付いたトグルの裏に隠す。
 * ターンは 1 つのユーザーメッセージから次のユーザーメッセージ直前までで、その「最終回答」は
 * 可視内容を持つ最後の assistant 行。折りたためる各ターンの先頭ユーザー行には
 * `TurnCollapseHead` が付き、折りたたみ時は隠れる中間行が取り除かれ、最終回答自身の
 * thinking も除かれて紫色の接頭辞付きの内容だけが残る。無効時や畳むものが無い場合は
 * 元の配列をそのまま返す。
 * 【注意: 実装との差異】この JSDoc は本来 applyTurnCollapse（下方で export されている関数）の
 * 説明だが、someTurnToolCall の直前に置かれている。また現行実装では先頭ユーザー行ではなく、
 * その直後に独立した 'turn_collapse' 行を挿入して TurnCollapseHead を持たせている。
 * 「最終回答自身の thinking を除く」処理も applyTurnCollapse 内には見当たらない。
 */
/** Does any tool-carrying row in [start, end] hold a tool matching `pred`? （範囲 [start, end] のツールを持つ行に、`pred` を満たすツールがあるか） */
function someTurnToolCall(
  items: readonly DisplayItem[],
  start: number,
  end: number,
  pred: (tool: ACPToolCall) => boolean,
): boolean {
  for (let i = start; i <= end; i++) {
    const item = items[i];
    if (item.type === 'parallel_agents') {
      if (item.agents.some(pred)) return true;
    } else if (item.type === 'message' && item.message.role === 'tool_group') {
      if (item.message.tools.some(pred)) return true;
    }
  }
  return false;
}

/** Does any tool group / parallel-agents row in [start, end] own `callId`? （範囲 [start, end] のツールグループ/並列エージェント行が `callId` を持つか） */
function turnOwnsCallId(
  items: DisplayItem[],
  start: number,
  end: number,
  callId: string | null | undefined,
): boolean {
  if (!callId) return false;
  return someTurnToolCall(items, start, end, (tool) =>
    toolContainsCallId(tool, callId),
  );
}

function turnHasActiveAgent(
  items: DisplayItem[],
  start: number,
  end: number,
): boolean {
  return someTurnToolCall(
    items,
    start,
    end,
    (tool) => isSubAgentToolCall(tool) && isActiveToolStatus(tool.status),
  );
}

function turnHasMcpApp(
  items: DisplayItem[],
  start: number,
  end: number,
): boolean {
  return someTurnToolCall(
    items,
    start,
    end,
    (tool) => getMcpAppDisplay(tool.rawOutput) !== undefined,
  );
}

function completedBackgroundShellTaskIds(
  items: readonly DisplayItem[],
  terminalTaskIds?: ReadonlySet<string>,
) {
  const taskIds = new Set(terminalTaskIds);
  for (const item of items) {
    if (item.type !== 'message' || item.message.role !== 'system') continue;
    if (
      item.message.source !== 'background_notification' &&
      item.message.source !== 'background_task_completed' &&
      item.message.source !== 'background_notification_turn_started'
    )
      continue;
    let data = item.message.data;
    if (
      item.message.source === 'background_notification_turn_started' &&
      data &&
      typeof data === 'object' &&
      'backgroundTask' in data
    ) {
      data = data.backgroundTask ?? data;
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
    if (!('kind' in data) || data.kind !== 'shell') continue;
    // Shell background notifications are terminal-only.
    // シェルのバックグラウンド通知は終了時にしか来ないので、通知があれば完了済みとみなせる。
    const taskId = 'taskId' in data ? data.taskId : undefined;
    if (typeof taskId === 'string') taskIds.add(taskId);
  }
  return taskIds;
}

function turnHasPendingBackgroundShell(
  items: readonly DisplayItem[],
  start: number,
  end: number,
  completedTaskIds: ReadonlySet<string>,
): boolean {
  return someTurnToolCall(items, start, end, (tool) => {
    const taskId = backgroundShellTaskId(tool);
    return taskId !== undefined && !completedTaskIds.has(taskId);
  });
}

function turnHasActiveBackgroundAgent(
  items: readonly DisplayItem[],
  start: number,
  end: number,
): boolean {
  return someTurnToolCall(
    items,
    start,
    end,
    (tool) =>
      isBackgroundSubAgentToolCall(tool) && isActiveToolStatus(tool.status),
  );
}

function turnHasAutomaticallyExpandedAgent(
  items: DisplayItem[],
  start: number,
  end: number,
  automaticallyExpandedAgentKeys: ReadonlySet<string> | undefined,
): boolean {
  if (!automaticallyExpandedAgentKeys?.size) return false;
  for (let i = start; i <= end; i++) {
    const item = items[i];
    if (
      item.type === 'parallel_agents' &&
      automaticallyExpandedAgentKeys.has(item.key)
    ) {
      return true;
    }
  }
  return false;
}

function backgroundAgentCallIds(item: DisplayItem): string[] {
  // Launches core rejected (status 'failed') never registered a background
  // task, so no completion notification can ever arrive for them; counting
  // them as awaited would keep the turn open forever.
  // core が起動を拒否したもの（status 'failed'）はバックグラウンドタスクとして登録されて
  // いないため、完了通知は決して届かない。待ち対象に数えるとターンが永遠に開いたままになる。
  if (item.type === 'parallel_agents') {
    return item.agents
      .filter(
        (agent) =>
          isBackgroundSubAgentToolCall(agent) && agent.status !== 'failed',
      )
      .map((agent) => agent.callId);
  }
  if (item.type === 'message' && item.message.role === 'tool_group') {
    return item.message.tools
      .filter(
        (tool) =>
          isBackgroundSubAgentToolCall(tool) && tool.status !== 'failed',
      )
      .map((tool) => tool.callId);
  }
  return [];
}

// 【補足】system メッセージがバックグラウンドエージェントの完了通知なら、
// { callId（対応するツール呼び出し ID。不明なら無し）, 終了ステータス, 終了時刻 } を返す。
// data が無い古い形式でも本文が "background agent " で始まれば完了扱いにする。
function backgroundAgentCompletionForMessage(message: Message): {
  callId?: string;
  status: TerminalBackgroundAgentStatus;
  endTime?: number;
} | null {
  if (
    message.role !== 'system' ||
    (message.source !== 'background_notification' &&
      message.source !== 'background_task_completed' &&
      message.source !== 'background_notification_turn_started')
  ) {
    return null;
  }
  const identifiesAgent =
    message.content
      ?.trimStart()
      .toLowerCase()
      .startsWith('background agent ') === true;
  let data = message.data;
  if (
    message.source === 'background_notification_turn_started' &&
    data &&
    typeof data === 'object' &&
    'backgroundTask' in data
  ) {
    data = data.backgroundTask ?? data;
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return identifiesAgent
      ? {
          status: 'completed',
          ...(message.timestamp !== undefined
            ? { endTime: message.timestamp }
            : {}),
        }
      : null;
  }
  const { kind, toolUseId, status } = data as {
    kind?: unknown;
    toolUseId?: unknown;
    status?: unknown;
  };
  if (kind !== 'agent' && !(kind === undefined && identifiesAgent)) return null;
  const terminalStatus =
    status === undefined
      ? 'completed'
      : isTerminalBackgroundAgentStatus(status)
        ? status
        : undefined;
  if (!terminalStatus) return null;
  return {
    ...(typeof toolUseId === 'string' ? { callId: toolUseId } : {}),
    status: terminalStatus,
    ...(message.timestamp !== undefined ? { endTime: message.timestamp } : {}),
  };
}

function backgroundAgentCompletion(
  item: DisplayItem,
): ReturnType<typeof backgroundAgentCompletionForMessage> {
  return item.type === 'message'
    ? backgroundAgentCompletionForMessage(item.message)
    : null;
}

// 【補足】完了通知が届いているのにツール側の状態がまだ「実行中」のバックグラウンド
// エージェントを、通知のステータス/終了時刻で終了状態に投影（projection）して表示を揃える。
// 1) 全メッセージから完了通知を callId 単位で集める → 2) 該当ツールを置き換えた新配列を返す。
function normalizeTerminalBackgroundAgentTools(messages: Message[]): Message[] {
  const updates = new Map<
    string,
    NonNullable<ReturnType<typeof backgroundAgentCompletionForMessage>>
  >();
  for (const message of messages) {
    const completion = backgroundAgentCompletionForMessage(message);
    if (completion?.callId) updates.set(completion.callId, completion);
  }
  if (updates.size === 0) return messages;

  let changed = false;
  const normalized = messages.map((message) => {
    if (message.role !== 'tool_group') return message;
    let toolsChanged = false;
    const tools = message.tools.map((tool) => {
      const update = updates.get(tool.callId);
      if (
        !update ||
        !isBackgroundSubAgentToolCall(tool) ||
        !isActiveToolStatus(tool.status)
      ) {
        return tool;
      }
      const normalizedTool = projectTerminalBackgroundAgentTool(
        tool,
        update.status,
        update.endTime,
      );
      if (normalizedTool === tool) return tool;
      toolsChanged = true;
      return normalizedTool;
    });
    if (!toolsChanged) return message;
    changed = true;
    return { ...message, tools };
  });
  return changed ? normalized : messages;
}

interface BackgroundAgentSummaryState {
  lastNotificationIndex: number;
  sawAgentCompletion: boolean;
  unmatchedAgentCallIds: ReadonlySet<string>;
}

// Returns null when nothing in this turn's tail awaits a background summary:
// no notification landed, or a terminal turn status precedes every one.
// このターン末尾にバックグラウンド要約を待つものが何も無ければ null を返す
// （通知が 1 件も届いていない、またはすべての通知より後ろにターン終了ステータスがある場合）。
function backgroundAgentSummaryState(
  items: DisplayItem[],
  start: number,
  end: number,
  agentNotificationsOnly: boolean,
): BackgroundAgentSummaryState | null {
  let lastNotificationIndex = -1;
  let latestNotificationAgentCallId: string | undefined;
  for (let i = end; i > start; i--) {
    const item = items[i];
    if (item.type !== 'message' || item.message.role !== 'system') continue;
    if (
      item.message.source === 'turn_error' ||
      item.message.source === 'prompt_cancelled'
    ) {
      if (lastNotificationIndex < 0) return null;
      continue;
    }
    if (item.message.source === 'background_notification') {
      const completion = backgroundAgentCompletion(item);
      if (agentNotificationsOnly && !completion) continue;
      if (lastNotificationIndex < 0) {
        lastNotificationIndex = i;
        latestNotificationAgentCallId = completion?.callId;
      }
    }
  }
  if (lastNotificationIndex < 0) return null;

  let latestAgentLaunchIndex = -1;
  if (latestNotificationAgentCallId) {
    for (let i = end; i >= 0; i--) {
      if (
        backgroundAgentCallIds(items[i]).includes(latestNotificationAgentCallId)
      ) {
        latestAgentLaunchIndex = i;
        break;
      }
    }
  }
  // A notification can land turns after its launch, so the callId-correlated
  // scan above may cross turns. The anonymous fallback must stay inside this
  // turn: sweeping older turns would let a launch whose notification was lost
  // pin this turn open forever.
  // 通知は起動から数ターン後に届くことがあるため、上の callId 照合による走査はターンを
  // またぎうる。一方、匿名（callId 無し）のフォールバックはこのターン内に留める必要がある:
  // 古いターンまで走査すると、通知が失われた起動のせいでこのターンが永遠に開いたままになる。
  for (let i = end; i >= start; i--) {
    if (latestAgentLaunchIndex >= 0) break;
    if (backgroundAgentCallIds(items[i]).length > 0) {
      latestAgentLaunchIndex = i;
      break;
    }
  }

  const unmatchedAgentCallIds = new Set<string>();
  let sawAgentCompletion = false;
  if (latestAgentLaunchIndex >= 0) {
    let batchStart = latestAgentLaunchIndex;
    for (let i = latestAgentLaunchIndex; i >= 0; i--) {
      const item = items[i];
      if (item.type === 'message' && isTurnStartMessage(item.message)) {
        batchStart = i;
        break;
      }
    }

    const anonymousCompletionCandidates: Array<ReadonlySet<string>> = [];
    for (let i = batchStart; i <= end; i++) {
      const item = items[i];
      for (const callId of backgroundAgentCallIds(item)) {
        unmatchedAgentCallIds.add(callId);
      }
      const completion = backgroundAgentCompletion(item);
      if (!completion) continue;
      sawAgentCompletion = true;
      if (completion.callId) {
        unmatchedAgentCallIds.delete(completion.callId);
      } else {
        anonymousCompletionCandidates.push(new Set(unmatchedAgentCallIds));
      }
    }
    for (const candidates of anonymousCompletionCandidates) {
      for (const callId of candidates) {
        if (!unmatchedAgentCallIds.has(callId)) continue;
        unmatchedAgentCallIds.delete(callId);
        break;
      }
    }
  }
  return { lastNotificationIndex, sawAgentCompletion, unmatchedAgentCallIds };
}

function turnAwaitsBackgroundSummary(
  items: DisplayItem[],
  start: number,
  end: number,
  agentNotificationsOnly = false,
  waitForUnmatchedAgentCompletions = true,
  waitForOrderedNarration = true,
): boolean {
  const state = backgroundAgentSummaryState(
    items,
    start,
    end,
    agentNotificationsOnly,
  );
  if (!state) return false;
  // A lost completion may hold the turn only for the caller's grace window;
  // the ordering rule below is reserved for matched notifications whose
  // summary narration is still expected. It is bounded the same way: when the
  // model already delivered its final answer before the notification and no
  // narration follows within the caller's grace window, the wait releases so
  // the turn (and its parallel-agents group) can collapse.
  // 失われた完了通知がターンを保持できるのは呼び出し側の猶予時間の間だけ。下の順序ルールは、
  // 要約の説明文がまだ届く見込みのある「対応の取れた通知」専用。こちらも同様に上限付きで、
  // 通知より前にモデルが既に最終回答を出していて、猶予時間内に説明文が続かなければ待ちを
  // 解除し、ターン（とその並列エージェントグループ）を折りたためるようにする。
  if (state.sawAgentCompletion && state.unmatchedAgentCallIds.size > 0) {
    return waitForUnmatchedAgentCompletions;
  }
  for (let i = state.lastNotificationIndex + 1; i <= end; i++) {
    const item = items[i];
    if (item.type === 'message' && item.message.role === 'thinking') {
      return false;
    }
  }
  return (
    waitForOrderedNarration &&
    findFinalAnswerIndex(items, start, end, false) < state.lastNotificationIndex
  );
}

// 【補足】ターン折りたたみの本体（説明は上方の誤配置された JSDoc を参照）。処理の流れ:
// 1. ターン先頭（user / user_shell）のインデックスを集める。
// 2. 各ターンについて、実行中エージェント・MCP App・未完了シェル・承認待ちなど
//    「開いたままにすべき条件」と、最終回答の位置を調べる。
// 3. 隠せるステップ数・トークン使用量・ツール呼び出し数・経過時間などの指標を集計する。
// 4. ユーザー行の直後に 'turn_collapse' 行を挿入し、折りたたみ時は中間ステップを除外する。
export function applyTurnCollapse(
  items: DisplayItem[],
  {
    overrides,
    isResponding,
    activeTurnStartedAt,
    backgroundSummaryGraceActive = true,
    waitForUnmatchedAgentCompletions = true,
    waitForOrderedNarration = true,
    terminalBackgroundShellTaskIds,
    automaticallyExpandedAgentKeys,
    pendingApprovalCallId,
    includeSubagentToolUsageInMetrics = true,
    paginatedExpanded,
    enabled,
  }: ApplyTurnCollapseOptions,
): DisplayItem[] {
  if (!enabled || items.length === 0) return items;

  const userIdxs: number[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.type === 'message' && isTurnStartMessage(item.message)) {
      userIdxs.push(i);
    }
  }
  if (userIdxs.length === 0) return items;

  const completedShellTaskIds = completedBackgroundShellTaskIds(
    items,
    terminalBackgroundShellTaskIds,
  );

  const result: DisplayItem[] = [];
  // Anything before the first prompt (e.g. a session-restore banner) is not
  // part of any turn and passes through verbatim.
  // 最初のプロンプトより前にあるもの（例: セッション復元のバナー）はどのターンにも属さないので、
  // そのまま出力する。
  for (let i = 0; i < userIdxs[0]; i++) result.push(items[i]);

  for (let k = 0; k < userIdxs.length; k++) {
    const start = userIdxs[k];
    const end = (k + 1 < userIdxs.length ? userIdxs[k + 1] : items.length) - 1;
    const head = items[start] as Extract<DisplayItem, { type: 'message' }>;
    const turnId = head.message.id;
    const promptTs = head.message.timestamp;
    const isLastTurn = k === userIdxs.length - 1;
    const isActiveTurn = isLastTurn && isResponding;
    const hasActiveAgent = turnHasActiveAgent(items, start, end);
    const hasMcpApp = turnHasMcpApp(items, start, end);
    const hasPendingBackgroundShell = turnHasPendingBackgroundShell(
      items,
      start,
      end,
      completedShellTaskIds,
    );
    const hasAutomaticallyExpandedAgent = turnHasAutomaticallyExpandedAgent(
      items,
      start,
      end,
      automaticallyExpandedAgentKeys,
    );
    const awaitsBackgroundSummary =
      isLastTurn &&
      backgroundSummaryGraceActive &&
      turnAwaitsBackgroundSummary(
        items,
        start,
        end,
        false,
        waitForUnmatchedAgentCompletions,
        waitForOrderedNarration,
      );
    const hasPendingApproval = turnOwnsCallId(
      items,
      start,
      end,
      pendingApprovalCallId,
    );

    const answerIdx = findFinalAnswerIndex(items, start, end);
    const answerStartIdx = findAnswerStartIndex(items, start, answerIdx);
    const exchangeAnswers: Array<[number, number]> = [];
    const keepExchangeAnswer = (from: number, to: number) => {
      const idx = findFinalAnswerIndex(items, from, to);
      if (idx >= 0) {
        exchangeAnswers.push([findAnswerStartIndex(items, from, idx), idx]);
      }
    };
    let promptAnswerEnd: number | undefined;
    let exchangeStart = start;
    let exchangeFromSession = false;
    for (let i = start + 1; i <= end; i++) {
      const item = items[i]!;
      if (
        item.type !== 'message' ||
        item.message.role !== 'system' ||
        item.message.source !== 'background_notification_turn_started'
      ) {
        continue;
      }
      const nextFromSession = isTurnFromSession(item.message.data);
      if (exchangeStart === start) promptAnswerEnd = i - 1;
      if (nextFromSession && promptAnswerEnd !== undefined) {
        keepExchangeAnswer(start, promptAnswerEnd);
        promptAnswerEnd = undefined;
      }
      if (exchangeFromSession) keepExchangeAnswer(exchangeStart, i - 1);
      exchangeStart = i;
      exchangeFromSession = nextFromSession;
    }
    const isAnswerAt = (i: number) =>
      (i >= answerStartIdx && i <= answerIdx) ||
      exchangeAnswers.some(([from, to]) => i >= from && i <= to);
    let hiddenCount = 0;
    let terminalTs: number | undefined;
    let cancelledElapsedMs: number | undefined;
    let assistantTs: number | undefined;
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedTokens = 0;
    let toolCallCount = 0;
    let thinkingCount = 0;
    let hasUsage = false;
    const countedSubagents = new Set<string>();
    let hasTurnError = false;
    for (let i = start + 1; i <= end; i++) {
      const item = items[i]!;
      const isStep = isHideableStep(item, isAnswerAt(i));
      if (isStep) {
        hiddenCount++;
      }
      if (isTurnErrorItem(item)) {
        hasTurnError = true;
      }
      toolCallCount += itemToolCallCount(item);
      if (item.type === 'message' && item.message.role === 'thinking') {
        thinkingCount++;
      } else if (
        item.type === 'message' &&
        item.message.role === 'tool_group' &&
        item.message.thoughts
      ) {
        // Compact mode folds thinking into tool summaries; count it too.
        // コンパクトモードでは thinking がツール要約の中に畳み込まれているので、それも数える。
        thinkingCount += item.message.thoughts.length;
      }
      if (
        item.type === 'message' &&
        item.message.role === 'system' &&
        item.message.source === 'prompt_cancelled'
      ) {
        const data = item.message.data;
        const elapsed =
          data && typeof data === 'object' && 'elapsedMs' in data
            ? data.elapsedMs
            : undefined;
        if (
          typeof elapsed === 'number' &&
          Number.isFinite(elapsed) &&
          elapsed >= 0
        ) {
          cancelledElapsedMs = elapsed;
        }
      }
      const terminalTimestamp = terminalTurnTimestamp(item);
      if (terminalTimestamp !== undefined) {
        terminalTs =
          terminalTs === undefined
            ? terminalTimestamp
            : Math.max(terminalTs, terminalTimestamp);
      }
      const assistantTimestamp = assistantContentTimestamp(item);
      if (assistantTimestamp !== undefined) {
        assistantTs =
          assistantTs === undefined
            ? assistantTimestamp
            : Math.max(assistantTs, assistantTimestamp);
      }
      const usage = itemAssistantUsage(item);
      if (usage) {
        inputTokens += usage.inputTokens;
        outputTokens += usage.outputTokens;
        cachedTokens += usage.cachedTokens ?? 0;
        hasUsage = true;
      }
      if (includeSubagentToolUsageInMetrics) {
        for (const subagent of itemSubagentUsages(item)) {
          if (countedSubagents.has(subagent.callId)) continue;
          countedSubagents.add(subagent.callId);
          inputTokens += subagent.usage.inputTokens;
          outputTokens += subagent.usage.outputTokens;
          cachedTokens += subagent.usage.cachedTokens ?? 0;
          hasUsage = true;
        }
      }
    }

    const liveStartedAt =
      isActiveTurn || awaitsBackgroundSummary
        ? (activeTurnStartedAt ?? promptTs ?? Date.now())
        : undefined;
    const lastStepTs = terminalTs ?? assistantTs;
    const elapsedMs =
      cancelledElapsedMs ??
      (promptTs !== undefined &&
      lastStepTs !== undefined &&
      lastStepTs >= promptTs
        ? lastStepTs - promptTs
        : undefined);
    const hasMetrics =
      hasUsage || elapsedMs !== undefined || liveStartedAt !== undefined;

    if (hasPendingApproval || (hiddenCount === 0 && !hasMetrics)) {
      // Nothing to add: the inline approve/reject UI must stay reachable, or the
      // turn has neither foldable steps nor a measured metric. Emit it untouched.
      // 追加するものが無い: インラインの承認/拒否 UI には常に到達できる必要があるか、
      // そのターンには畳めるステップも計測済みの指標も無い。そのまま出力する。
      for (let i = start; i <= end; i++) result.push(items[i]);
      continue;
    }

    // A turn with foldable steps gets a chevron and defaults to expanded while
    // streaming, while background work is still active, or when the latest
    // turn is incomplete; otherwise it collapses once a newer turn starts. A
    // step-less turn (e.g. a plain "hi" reply) has nothing to fold, so it stays
    // expanded and shows a chevron-less metrics line. An explicit user toggle
    // always wins; a turn whose tail was shown before pagination finished its
    // head stays open so that content never vanishes mid-read.
    // 畳めるステップを持つターンにはシェブロン（▸）が付き、ストリーミング中、バックグラウンド
    // 作業が実行中、または最新ターンが未完了の間は既定で展開される。それ以外は新しいターンが
    // 始まった時点で折りたたまれる。ステップの無いターン（例: 単なる「hi」への返答）は畳むものが
    // 無いので展開のままで、シェブロン無しの指標行を表示する。ユーザーの明示的な切り替えが
    // 常に優先され、ページングで先頭が補完される前に末尾が表示されていたターンは、読書中に
    // 内容が消えないよう開いたままにする。
    const shouldStayOpen =
      isActiveTurn ||
      hasActiveAgent ||
      hasMcpApp ||
      hasPendingBackgroundShell ||
      hasAutomaticallyExpandedAgent ||
      awaitsBackgroundSummary ||
      ((hasTurnError || answerIdx < 0) && isLastTurn);
    const expanded =
      hiddenCount === 0
        ? true
        : overrides.has(turnId)
          ? (overrides.get(turnId) as boolean)
          : paginatedExpanded?.has(turnId)
            ? true
            : shouldStayOpen;
    const collapsed = !expanded;
    // Push the user message
    // ユーザーメッセージを出力する
    result.push({
      type: 'message',
      key: head.key,
      message: head.message,
    });

    // Insert standalone turn_collapse item right after user message
    // This keeps the toggle at the top of the turn regardless of expand state
    // ユーザーメッセージの直後に独立した turn_collapse 行を挿入する。
    // こうすることで、展開状態にかかわらずトグルが常にターンの先頭に来る。
    const turnCollapseInfo: TurnCollapseHead = {
      turnId,
      collapsed,
      hiddenCount,
      ...(elapsedMs !== undefined ? { elapsedMs } : {}),
      ...(hasUsage ? { inputTokens, outputTokens } : {}),
      ...(cachedTokens > 0 ? { cachedTokens } : {}),
      ...(toolCallCount > 0 ? { toolCallCount } : {}),
      ...(thinkingCount > 0 ? { thinkingCount } : {}),
      ...(liveStartedAt !== undefined ? { liveStartedAt } : {}),
    };
    result.push({
      type: 'turn_collapse',
      key: `tc-${turnId}`,
      turnCollapse: turnCollapseInfo,
    });

    if (!collapsed) {
      for (let i = start + 1; i <= end; i++) {
        const item = items[i]!;
        // Attach turnCollapse to final answer for metrics display
        // 指標表示のため、最終回答に turnCollapse を付ける
        if (
          i === answerIdx &&
          item.type === 'message' &&
          item.message.role === 'assistant'
        ) {
          result.push({
            ...item,
            turnCollapse: turnCollapseInfo,
          });
        } else {
          result.push(item);
        }
      }
      continue;
    }

    // Collapsed: omit hideable rows so their DOM and layout work disappear.
    // Keep the final answer and non-step rows (errors, cancellations, command
    // output) in their original places. Expanded rows remain individual
    // virtualizer entries instead of one oversized turn wrapper.
    // 折りたたみ時: 隠せる行を除外し、その DOM とレイアウト処理を無くす。最終回答と
    // ステップでない行（エラー、キャンセル、コマンド出力）は元の位置に残す。展開時の行は
    // 1 つの巨大なターンラッパーではなく、仮想リスト（virtualizer）の個別エントリのまま保つ。
    for (let i = start + 1; i <= end; i++) {
      const item = items[i];
      if (i === answerIdx && isActiveTurn) continue;
      if (
        i === answerIdx &&
        item.type === 'message' &&
        item.message.role === 'assistant'
      ) {
        result.push({
          ...item,
          turnCollapse: turnCollapseInfo,
        });
        continue;
      }
      if (!isHideableStep(item, isAnswerAt(i))) result.push(item);
    }
  }

  return result;
}

/**
 * Locate a tool by call id when available because compacting or splitting can
 * move it under a different message id. Otherwise locate the message itself.
 *
 * 日本語
 * callId があればツールを callId で探す（コンパクト集約や分割によって、ツールが別の
 * メッセージ ID の下へ移動していることがあるため）。無ければメッセージ自体を ID で探す。
 * 【補足】scrollToMessage（メッセージ位置へのジャンプ）で使われる。
 */
export function findDisplayItemIndex(
  items: readonly DisplayItem[],
  messageId: string,
  callId?: string,
): number {
  if (callId) {
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (
        (item.type === 'message' &&
          item.message.role === 'tool_group' &&
          item.message.tools.some((tool) =>
            toolContainsCallId(tool, callId),
          )) ||
        (item.type === 'parallel_agents' &&
          item.agents.some((agent) => toolContainsCallId(agent, callId)))
      ) {
        return i;
      }
    }
    return -1;
  }

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.type === 'message' && item.message.id === messageId) {
      return i;
    }
  }
  return -1;
}

function displayItemMatchesLocateTarget(
  item: DisplayItem,
  target: LocateFlashTarget | null,
): boolean {
  if (!target) return false;
  const callId = target.callId;
  if (item.type === 'message') {
    return callId
      ? item.message.role === 'tool_group' &&
          item.message.tools.some((tool) => toolContainsCallId(tool, callId))
      : item.message.id === target.messageId;
  }
  if (item.type === 'parallel_agents') {
    return (
      !!callId && item.agents.some((agent) => toolContainsCallId(agent, callId))
    );
  }
  if (item.type === 'turn_outputs') return false;
  return false;
}

function displayItemSourceBlockIds(
  item: DisplayItem | undefined,
  messages: readonly Message[],
): string | undefined {
  if (!item) return undefined;
  if (item.type === 'message') return item.message.sourceBlockIds?.join(',');
  const sources = messages.filter((message) => {
    if (item.type === 'parallel_agents') {
      return (
        message.role === 'tool_group' &&
        item.agents.some((agent) =>
          message.tools.some((tool) => toolContainsCallId(tool, agent.callId)),
        )
      );
    }
    return (
      message.id ===
      (item.type === 'turn_outputs' ? item.turnId : item.turnCollapse.turnId)
    );
  });
  return (
    sources.flatMap((message) => message.sourceBlockIds ?? []).join(',') ||
    undefined
  );
}

// 【補足】親コンポーネントが ref 経由で呼べる命令的 API（useImperativeHandle で公開）。
// React は通常データ駆動だが、「この位置へスクロール」のような操作はメソッド呼び出しの方が
// 自然なため、この形をとる。hooks/useMessageNavigation.ts や ConversationSearch.tsx から使われる。
export interface MessageListHandle {
  /**
   * Scroll the transcript so the given message is visible and briefly
   * highlight it. Returns false when the message is not in the list.
   *
   * 日本語
   * 指定メッセージが見えるようにトランスクリプトをスクロールし、一瞬ハイライトする。
   * メッセージが一覧に無ければ false を返す。
   */
  scrollToMessage: (messageId: string, callId?: string) => boolean;
  /** 定位持久化历史搜索结果；调用方可取消仍在加载的选择。 （永続化された履歴の検索結果の位置へ移動する。読み込み中の選択は呼び出し側が取り消せる） */
  scrollToSearchHit?: (
    hit: import('../daemon/session/turn-navigation-store').ConversationSearchHit,
    isCurrent?: () => boolean,
  ) => Promise<boolean | 'cancelled'>;
  /** Resume bottom-follow mode and scroll to the latest output. （最下部追従モードを再開し、最新の出力までスクロールする） */
  scrollToBottom: (behavior?: ScrollBehavior) => void;
}

// 【補足】仮想スクロール関連の定数。ESTIMATE_* は実測前の行の高さ見積もり（px）、
// FOLLOW_BOTTOM_THRESHOLD_PX は「最下部にいる」とみなす距離、LOAD_OLDER_HISTORY_THRESHOLD_PX は
// 上端にこれだけ近づいたら過去履歴を読み込む距離。行数が VIRTUAL_SCROLL_THRESHOLD を超えると
// 仮想スクロール（見えている行だけ DOM に描画する方式）に切り替える。
const HEADER_INDEX = 0;
const ESTIMATE_HEADER = 120;
const ESTIMATE_MESSAGE = 80;
const ESTIMATE_TURN_COLLAPSE = 32;
const ESTIMATE_TAIL = 240;
const FOLLOW_BOTTOM_THRESHOLD_PX = 30;
const LOAD_OLDER_HISTORY_THRESHOLD_PX = 160;
const OLDER_HISTORY_ANCHOR_WAIT_FRAMES = 30;
export const VIRTUAL_SCROLL_THRESHOLD = 200;

export function shouldUseVirtualScroll(
  totalCount: number,
  threshold = VIRTUAL_SCROLL_THRESHOLD,
): boolean {
  return totalCount > threshold;
}

export function shouldAdjustVirtualScrollPosition(
  itemEnd: number,
  scrollOffset: number,
): boolean {
  return itemEnd <= scrollOffset;
}

type Translate = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

function durationMetricText(elapsedMs: number | undefined): string {
  return elapsedMs !== undefined && elapsedMs >= 0
    ? formatTurnDuration(elapsedMs)
    : '';
}

function tokenMetricText(collapse: TurnCollapseHead, t: Translate): string {
  if (
    collapse.inputTokens === undefined ||
    collapse.outputTokens === undefined
  ) {
    return '';
  }
  const cachedTokens = collapse.cachedTokens ?? 0;
  const cached =
    cachedTokens > 0 && collapse.inputTokens > 0
      ? ` (${formatContextTokens(cachedTokens)} ${t('turn.cached')}, ${Math.round(
          (cachedTokens / collapse.inputTokens) * 100,
        )}%)`
      : '';
  return `↑${formatContextTokens(collapse.inputTokens)}${cached} ↓${formatContextTokens(
    collapse.outputTokens,
  )}`;
}

function turnMetricsText(collapse: TurnCollapseHead, t: Translate): string {
  const parts: string[] = [];
  const tokenMetric = tokenMetricText(collapse, t);
  if (tokenMetric) parts.push(tokenMetric);
  if (collapse.toolCallCount !== undefined && collapse.toolCallCount > 0) {
    parts.push(t('turn.toolCalls', { count: collapse.toolCallCount }));
  }
  if (collapse.thinkingCount !== undefined && collapse.thinkingCount > 0) {
    parts.push(t('turn.thinkingCount', { count: collapse.thinkingCount }));
  }
  return parts.join(' · ');
}

function hasNonDurationMetrics(collapse: TurnCollapseHead): boolean {
  return (
    (collapse.inputTokens !== undefined &&
      collapse.outputTokens !== undefined) ||
    (collapse.toolCallCount !== undefined && collapse.toolCallCount > 0)
  );
}

interface TurnCollapseRowProps {
  turnCollapse: TurnCollapseHead;
  onToggleCollapse: (turnId: string, nextExpanded: boolean) => void;
}

function hasTurnMetadataRow(turn: TurnCollapseHead): boolean {
  return (
    turn.hiddenCount > 0 ||
    turn.liveStartedAt !== undefined ||
    hasNonDurationMetrics(turn)
  );
}

// 【補足】ターン折りたたみ行（「処理済み 12s ↑1.2k ↓300 · 3 tool calls ▸」のような行）。
// memo() で props が変わらない限り再描画しない。実行中（liveStartedAt あり）は useSharedNow で
// 現在時刻を購読して経過時間を毎秒更新し、elapsedSeenRef で表示値が逆戻りしないようにしている。
const TurnCollapseRow = memo(function TurnCollapseRow({
  turnCollapse,
  onToggleCollapse,
}: TurnCollapseRowProps) {
  const { t } = useI18n();
  const hasToggle = turnCollapse.hiddenCount > 0;
  const liveStartedAt = turnCollapse.liveStartedAt;
  const showMetadataRow = hasTurnMetadataRow(turnCollapse);

  const now = useSharedNow(liveStartedAt !== undefined && showMetadataRow);
  const elapsedSeenRef = useRef(0);
  const previousLiveStartedAtRef = useRef<number | undefined>(liveStartedAt);
  if (previousLiveStartedAtRef.current !== liveStartedAt) {
    previousLiveStartedAtRef.current = liveStartedAt;
    elapsedSeenRef.current = 0;
  }
  let displayElapsedMs: number | undefined;
  if (liveStartedAt !== undefined && showMetadataRow) {
    elapsedSeenRef.current = Math.max(
      elapsedSeenRef.current,
      Math.max(0, now - liveStartedAt),
    );
    displayElapsedMs = elapsedSeenRef.current;
  } else if (showMetadataRow && turnCollapse.elapsedMs !== undefined) {
    elapsedSeenRef.current = 0;
    displayElapsedMs = turnCollapse.elapsedMs;
  } else {
    elapsedSeenRef.current = 0;
    displayElapsedMs = undefined;
  }

  const visibleMetrics = durationMetricText(displayElapsedMs);
  const hiddenMetrics = turnMetricsText(turnCollapse, t);
  const summaryMetrics = turnMetricsText(turnCollapse, t);
  const statusLabel =
    liveStartedAt !== undefined ? t('turn.processing') : t('turn.processed');
  const showVisibleMetrics = !!visibleMetrics && showMetadataRow;
  const showHiddenMetrics = !!hiddenMetrics && showMetadataRow;
  const showSummaryMetrics = !!summaryMetrics && showMetadataRow;

  if (!showMetadataRow) return null;
  const toggleExpanded = () => {
    if (!hasToggle) return;
    const nextExpanded = turnCollapse.collapsed;
    onToggleCollapse(turnCollapse.turnId, nextExpanded);
  };

  return (
    <div
      className={
        hasToggle
          ? `${turnCollapseStyles.collapseRow} ${turnCollapseStyles.collapseRowClickable}`
          : turnCollapseStyles.collapseRow
      }
      role={hasToggle ? 'button' : undefined}
      tabIndex={hasToggle ? 0 : undefined}
      aria-expanded={hasToggle ? !turnCollapse.collapsed : undefined}
      aria-label={
        hasToggle
          ? turnCollapse.collapsed
            ? t('turn.expand')
            : t('turn.collapse')
          : undefined
      }
      title={
        hasToggle
          ? turnCollapse.collapsed
            ? t('turn.expand')
            : t('turn.collapse')
          : undefined
      }
      onClick={hasToggle ? toggleExpanded : undefined}
      onKeyDown={
        hasToggle
          ? (event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return;
              event.preventDefault();
              toggleExpanded();
            }
          : undefined
      }
    >
      <span className={turnCollapseStyles.collapseLabel}>
        <span className={turnCollapseStyles.processedLabel}>
          {statusLabel}
          {showVisibleMetrics && (
            <span className={turnCollapseStyles.processedMeta}>
              {' '}
              {visibleMetrics}
            </span>
          )}
        </span>
        {showSummaryMetrics && (
          <span className={turnCollapseStyles.summaryMetrics}>
            {summaryMetrics}
          </span>
        )}
        {showHiddenMetrics && (
          <span className={turnCollapseStyles.hiddenMetrics}>
            {hiddenMetrics}
          </span>
        )}
      </span>
      {hasToggle && (
        <span
          data-testid={`toggle-${turnCollapse.turnId}`}
          className={turnCollapseStyles.collapseIcon}
          onClick={(event) => {
            event.stopPropagation();
            toggleExpanded();
          }}
        >
          <span
            className={
              turnCollapse.collapsed
                ? turnCollapseStyles.chevronRight
                : turnCollapseStyles.chevronDown
            }
            aria-hidden="true"
          />
        </span>
      )}
    </div>
  );
});

function getChatRowClassName(item: DisplayItem): string | undefined {
  if (item.type === 'turn_collapse') return styles.turnStatusRow;
  if (item.type === 'turn_outputs') return styles.turnContentRow;
  if (item.type !== 'message') return undefined;
  if (item.turnCollapse) return styles.turnAnswerRow;
  return undefined;
}

const SESSION_TIMELINE_KIND_LABEL: Record<TurnTimelineNodeKind, string> = {
  thought: 'thinking',
  commentary: 'assistant update',
  tool: 'tool calls',
  agents: 'parallel agents',
  plan: 'plan update',
  status: 'status update',
  none: 'turn',
};

type SessionTimelineTooltip = {
  entry: SessionTimelineEntry;
  top: number;
  left: number;
  clamped: boolean;
  themeVars: CSSProperties;
};

const SESSION_TIMELINE_TOOLTIP_THEME_VARS = [
  '--background',
  '--foreground',
  '--muted-foreground',
  '--border',
  '--font-sans',
];

const SESSION_TIMELINE_TOOLTIP_ID = 'session-timeline-detail-tooltip';

// 【補足】トランスクリプト横に表示するセッションタイムライン（ターンごとの目盛り一覧）。
// 現在位置のエントリを中央へ自動スクロールし、ホバー/フォーカスでターン詳細のツールチップを
// ポータル（useWebShellPortalRoot）に描画する。プログラムによるスクロール中は
// programmaticScrollRef / focusScrollGuardRef でツールチップを閉じないようにしている。
const SessionTimeline = memo(function SessionTimeline({
  entries,
  currentTurnId,
  currentRange,
  hidden,
  onSelect,
  action,
}: {
  action?: ReactNode;
  entries: readonly SessionTimelineEntry[];
  currentTurnId: string | null;
  currentRange: SessionTimelineRange | null;
  hidden: boolean;
  onSelect: (turnId: string) => void;
}) {
  const portalRoot = useWebShellPortalRoot();
  const { t } = useI18n();
  const panelRef = useRef<HTMLElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const programmaticScrollRef = useRef(false);
  const focusScrollGuardRef = useRef(false);
  const focusScrollGuardFrameRef = useRef<number | null>(null);
  const focusScrollGuardFallbackRef = useRef<number | null>(null);
  const [tooltip, setTooltip] = useState<SessionTimelineTooltip | null>(null);

  const currentIndex =
    currentRange !== null
      ? currentRange.currentIndex
      : entries.findIndex((entry) => entry.id === currentTurnId);

  const hideTooltip = useCallback(() => setTooltip(null), []);

  const handleViewportScroll = useCallback(() => {
    if (programmaticScrollRef.current || focusScrollGuardRef.current) return;
    hideTooltip();
  }, [hideTooltip]);

  const buildTooltip = useCallback(
    (entry: SessionTimelineEntry, el: HTMLElement) => {
      const panel = panelRef.current;
      if (!panel) return null;
      const computedStyle = getComputedStyle(panel);
      const rect = el.getBoundingClientRect();
      return {
        entry,
        top: rect.top + rect.height / 2,
        // Anchor to the 28px hovered tick, not the full-width button.
        // 横幅いっぱいのボタンではなく、ホバーされた 28px の目盛りを基準に位置を決める。
        left: rect.left + 28 + 8,
        clamped: false,
        themeVars: Object.fromEntries(
          SESSION_TIMELINE_TOOLTIP_THEME_VARS.map((name) => [
            name,
            computedStyle.getPropertyValue(name),
          ]),
        ) as CSSProperties,
      };
    },
    [],
  );

  const findTooltipAnchor = useCallback((entry: SessionTimelineEntry) => {
    const viewport = viewportRef.current;
    if (!viewport) return null;
    const item = Array.from(
      viewport.querySelectorAll<HTMLElement>(
        '[data-testid="session-timeline-entry"]',
      ),
    ).find((node) => node.getAttribute('data-turn-id') === entry.id);
    return item?.querySelector<HTMLButtonElement>('button') ?? null;
  }, []);

  const isTooltipAnchorVisible = useCallback((anchor: HTMLElement) => {
    const viewport = viewportRef.current;
    if (!viewport) return false;
    const viewportRect = viewport.getBoundingClientRect();
    const anchorRect = anchor.getBoundingClientRect();
    return (
      anchorRect.bottom >= viewportRect.top &&
      anchorRect.top <= viewportRect.bottom
    );
  }, []);

  const syncTooltip = useCallback(() => {
    setTooltip((current) => {
      if (!current) return null;
      const anchor = findTooltipAnchor(current.entry);
      if (!anchor || !isTooltipAnchorVisible(anchor)) return null;
      return buildTooltip(current.entry, anchor);
    });
  }, [buildTooltip, findTooltipAnchor, isTooltipAnchorVisible]);

  const showTooltip = useCallback(
    (entry: SessionTimelineEntry, el: HTMLElement) => {
      setTooltip(buildTooltip(entry, el));
    },
    [buildTooltip],
  );

  const guardFocusScroll = useCallback(() => {
    if (typeof window === 'undefined') return;
    if (focusScrollGuardFrameRef.current !== null) {
      window.cancelAnimationFrame(focusScrollGuardFrameRef.current);
    }
    if (focusScrollGuardFallbackRef.current !== null) {
      window.clearTimeout(focusScrollGuardFallbackRef.current);
    }
    focusScrollGuardRef.current = true;
    focusScrollGuardFrameRef.current = window.requestAnimationFrame(() => {
      focusScrollGuardFrameRef.current = null;
      focusScrollGuardRef.current = false;
      syncTooltip();
    });
    focusScrollGuardFallbackRef.current = window.setTimeout(() => {
      focusScrollGuardFallbackRef.current = null;
      focusScrollGuardRef.current = false;
    }, 100);
  }, [syncTooltip]);

  useLayoutEffect(() => {
    if (hidden) return;
    const viewport = viewportRef.current;
    if (!viewport || currentIndex < 0) return;
    const item = viewport.querySelector<HTMLElement>(
      `[data-timeline-index="${currentIndex}"]`,
    );
    if (!item) return;
    const itemCenter = item.offsetTop + item.offsetHeight / 2;
    const maxScrollTop = viewport.scrollHeight - viewport.clientHeight;
    const nextScrollTop = Math.max(
      0,
      Math.min(itemCenter - viewport.clientHeight / 2, maxScrollTop),
    );
    if (viewport.scrollTop === nextScrollTop) return;
    programmaticScrollRef.current = true;
    viewport.scrollTop = nextScrollTop;
    const frame = window.requestAnimationFrame(() => {
      programmaticScrollRef.current = false;
      syncTooltip();
    });
    const fallback = window.setTimeout(() => {
      programmaticScrollRef.current = false;
    }, 100);
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(fallback);
      programmaticScrollRef.current = false;
    };
  }, [currentIndex, hidden, syncTooltip]);

  useLayoutEffect(() => {
    if (!tooltip || typeof window === 'undefined') return;
    window.addEventListener('resize', syncTooltip);
    return () => {
      window.removeEventListener('resize', syncTooltip);
    };
  }, [syncTooltip, tooltip]);

  useLayoutEffect(
    () => () => {
      if (focusScrollGuardFrameRef.current !== null) {
        window.cancelAnimationFrame(focusScrollGuardFrameRef.current);
      }
      if (focusScrollGuardFallbackRef.current !== null) {
        window.clearTimeout(focusScrollGuardFallbackRef.current);
      }
      focusScrollGuardRef.current = false;
    },
    [],
  );

  useLayoutEffect(() => {
    if (!tooltip || tooltip.clamped) return;
    const panel = panelRef.current;
    const tooltipEl = tooltipRef.current;
    if (!panel || !tooltipEl || typeof window === 'undefined') return;
    const rect = tooltipEl.getBoundingClientRect();
    const margin = 12;
    let nextTop = tooltip.top;
    if (rect.top < margin) {
      nextTop += margin - rect.top;
    } else if (rect.bottom > window.innerHeight - margin) {
      nextTop -= rect.bottom - (window.innerHeight - margin);
    }
    if (nextTop === tooltip.top) return;
    setTooltip((current) =>
      current?.entry.id === tooltip.entry.id
        ? { ...current, top: nextTop, clamped: true }
        : current,
    );
  }, [tooltip]);

  if (hidden || entries.length === 0) return null;

  return (
    <div className={styles.sessionTimelineLayer} aria-hidden="false">
      <nav
        ref={panelRef}
        className={styles.sessionTimelinePanel}
        aria-label={t('timeline.sessionTimeline')}
        data-testid="session-timeline"
        onMouseLeave={hideTooltip}
      >
        <div
          ref={viewportRef}
          className={styles.sessionTimelineViewport}
          data-testid="session-timeline-viewport"
          onScroll={handleViewportScroll}
        >
          <ol className={styles.sessionTimelineList}>
            {entries.map((entry, index) => {
              const isInCurrentRange =
                currentRange !== null &&
                index >= currentRange.startIndex &&
                index <= currentRange.endIndex;
              const isCurrent =
                currentRange !== null
                  ? index === currentRange.currentIndex
                  : entry.id === currentTurnId;
              const nodeKinds = entry.nodeKinds.join(',');
              const ariaLabel = [
                `${t('timeline.turnPrefix', { index: index + 1 })}: ${entry.label}`,
                isCurrent ? t('timeline.currentTurn') : null,
              ]
                .filter(Boolean)
                .join('. ');
              const revealTooltip = (
                event:
                  | ReactMouseEvent<HTMLButtonElement>
                  | ReactFocusEvent<HTMLButtonElement>,
              ) => showTooltip(entry, event.currentTarget);
              const revealFocusedTooltip = (
                event: ReactFocusEvent<HTMLButtonElement>,
              ) => {
                guardFocusScroll();
                showTooltip(entry, event.currentTarget);
              };
              const describedByTooltip = tooltip?.entry.id === entry.id;
              return (
                <li
                  key={entry.id}
                  className={styles.sessionTimelineItem}
                  data-testid="session-timeline-entry"
                  data-turn-id={entry.id}
                  data-timeline-index={index}
                  data-node-kinds={nodeKinds}
                  data-in-current-range={isInCurrentRange ? 'true' : undefined}
                >
                  <button
                    type="button"
                    className={joinClassNames(
                      styles.sessionTimelineButton,
                      isInCurrentRange
                        ? styles.sessionTimelineButtonInRange
                        : undefined,
                      isCurrent
                        ? styles.sessionTimelineButtonCurrent
                        : undefined,
                    )}
                    aria-current={isCurrent ? 'step' : undefined}
                    aria-describedby={
                      describedByTooltip
                        ? SESSION_TIMELINE_TOOLTIP_ID
                        : undefined
                    }
                    aria-label={ariaLabel}
                    onClick={() => onSelect(entry.id)}
                    onFocus={revealFocusedTooltip}
                    onBlur={hideTooltip}
                    onMouseEnter={revealTooltip}
                    onMouseLeave={hideTooltip}
                  >
                    <span className={styles.sessionTimelineTick} />
                  </button>
                </li>
              );
            })}
          </ol>
        </div>
        {action}
        {tooltip &&
          typeof document !== 'undefined' &&
          createPortal(
            <div
              ref={tooltipRef}
              className={styles.sessionTimelineDetails}
              id={SESSION_TIMELINE_TOOLTIP_ID}
              data-testid="session-timeline-detail"
              data-title={tooltip.entry.label}
              data-detail={tooltip.entry.detail}
              data-scheduled-task={
                tooltip.entry.isScheduledTask ? 'true' : undefined
              }
              role="tooltip"
              style={{
                ...tooltip.themeVars,
                top: tooltip.top,
                left: tooltip.left,
              }}
            >
              <span className={styles.sessionTimelineDetailsTitle}>
                {tooltip.entry.isScheduledTask && <TimelineClockIcon />}
                <span className={styles.sessionTimelineDetailsTitleText}>
                  {tooltip.entry.label}
                </span>
              </span>
              <span className={styles.sessionTimelineDetailsDetail}>
                {tooltip.entry.detail}
              </span>
            </div>,
            portalRoot ?? document.body,
          )}
      </nav>
    </div>
  );
});

function joinClassNames(
  ...classNames: Array<string | undefined>
): string | undefined {
  const result = classNames.filter(Boolean).join(' ');
  return result || undefined;
}

const EMPTY_SESSION_TIMELINE_ENTRIES: SessionTimelineEntry[] = [];

function LoadingTranscriptSkeleton({ label }: { label: string }) {
  return (
    <>
      <div role="status" aria-live="polite" className={styles.srOnly}>
        {label}
      </div>
      <div
        className={styles.loadingSkeleton}
        data-testid="message-list-loading-skeleton"
        aria-hidden="true"
      >
        <div className={styles.loadingSkeletonUserRow}>
          <div className={styles.loadingSkeletonUserBubble}>
            <span className={styles.loadingSkeletonLineWide} />
            <span className={styles.loadingSkeletonLineShort} />
          </div>
        </div>
        <div className={styles.loadingSkeletonAssistantRow}>
          <div className={styles.loadingSkeletonAssistantBlock}>
            <span className={styles.loadingSkeletonLineMedium} />
            <span className={styles.loadingSkeletonLineWide} />
            <span className={styles.loadingSkeletonLineNarrow} />
          </div>
        </div>
        <div className={styles.loadingSkeletonUserRow}>
          <div className={styles.loadingSkeletonUserBubbleCompact}>
            <span className={styles.loadingSkeletonLineMedium} />
          </div>
        </div>
        <div className={styles.loadingSkeletonAssistantRow}>
          <div className={styles.loadingSkeletonAssistantBlock}>
            <span className={styles.loadingSkeletonLineWide} />
            <span className={styles.loadingSkeletonLineMedium} />
          </div>
        </div>
      </div>
    </>
  );
}

// 【補足】生成 UI カード（generated-ui）の改訂関係（どのカードがどのカードに置き換えられたか）と、
// 置き換え先カードへジャンプする locate() を React Context で子孫に提供する。
// locate は revealStore にフォーカス要求を登録してからスクロールし、見つからなければ取り消す。
function GeneratedUiRevisionsProvider({
  messages,
  scrollToMessage,
  children,
}: {
  messages: readonly Message[];
  scrollToMessage: (messageId: string, callId: string) => boolean;
  children: ReactNode;
}) {
  const parentRevealStore = useToolRevealStore();
  const revealStore = useMemo(
    () => parentRevealStore ?? createToolRevealStore(),
    [parentRevealStore],
  );
  // Keyed by content so streaming updates elsewhere keep the same value.
  // 内容（JSON 文字列）をキーにすることで、他の箇所のストリーミング更新では同じ値を保つ
  // （messages 配列の参照が変わっても、改訂情報が同じなら Context 値を作り直さない）。
  const revisionKey = useMemo(
    () => JSON.stringify([...collectCardRevisions(messages)]),
    [messages],
  );
  const revisions = useMemo<GeneratedUiRevisions>(
    () => ({
      replacedBy: new Map(
        JSON.parse(revisionKey) as Array<[string, GeneratedUiRevision]>,
      ),
      locate: ({ messageId, callId }) => {
        const scroll = () => scrollToMessage(messageId, callId);
        revealStore.request(callId, (target) => {
          target.focus({ preventScroll: true });
          scroll();
        });
        if (!scroll()) revealStore.cancel(callId);
      },
    }),
    [revisionKey, revealStore, scrollToMessage],
  );

  return (
    <ToolRevealProvider store={revealStore}>
      <GeneratedUiRevisionsContext.Provider value={revisions}>
        {children}
      </GeneratedUiRevisionsContext.Provider>
    </ToolRevealProvider>
  );
}

// 【補足】本ファイルの主コンポーネント。memo（props が浅く等しければ再描画しない）と
// forwardRef（親が ref で MessageListHandle を受け取れるようにする）でラップしている。
// 大まかな処理の流れ:
// 1. messages → mergedMessages（ツールグループ分割・コンパクト集約・古いストリーミングフラグの確定）
// 2. → displayItems（並列エージェントのグループ化・ターン成果物カード挿入）
// 3. → applyTurnCollapse によるターン折りたたみ → 仮想スクロールで描画
// ストリーミング中は末尾 1 行だけが変わることが多いので、各段階で
// streamingTailPosition を使った差分更新（キャッシュの末尾だけ差し替え）を行い、再計算を抑えている。
export const MessageList = memo(
  forwardRef<MessageListHandle, MessageListProps>(function MessageList(
    {
      messages,
      deletion,
      frozenViewport = false,
      hookStatisticsSessionId,
      sessionKey,
      terminalBackgroundShellTaskIds,
      pendingApproval,
      onShowContextDetail,
      onOpenMemoryFile,
      onImagePreview,
      onAttachmentPreview,
      onInsightReportOpen,
      onEditUserMessage,
      onSubmitUserMessageEdit,
      loadingTranscript,
      catchingUp,
      hasOlderHistory = false,
      loadingOlderHistory = false,
      historyCapacityReached = false,
      historyPaginationError = false,
      onLoadOlderHistory,
      transcriptBlockCount = 0,
      transcriptActivity,
      onReloadTranscript,
      isResponding = false,
      transcriptReloadPaused = isResponding,
      activeTurnStartedAt,
      welcomeHeader,
      centerWelcomeHeader = false,
      workspaceCwd,
      tailContent,
      tailKey = 'tail',
      virtualScrollThreshold = VIRTUAL_SCROLL_THRESHOLD,
      autoScrollTailIntoView = false,
      bottomOverlayInset = 0,
      hideSessionTimeline = false,
      timelineAction,
      hideFirstUserMessage = false,
      firstTurnMetrics,
      includeSubagentToolUsageInMetrics = true,
      showRetryHint = false,
      onRetryClick,
      failedPromptMessageId,
      failedPromptStatus,
      onRetryFailedPrompt,
      onBranchSession,
      onCanScrollToBottomChange,
      turnFileChanges,
      turnArtifacts,
      sourceEntries,
      sourceSessionId,
      mcpAppSessionId = sourceSessionId,
      onSourceOpen,
      turnScheduledTasks,
      onReviewChanges,
      onOpenArtifact,
      onOpenScheduledTask,
      onTurnOutputOpen,
      onToolResultOpen,
      onError,
      generateContent,
    },
    ref,
  ) {
    const frozenViewportRef = useRef(frozenViewport);
    frozenViewportRef.current = frozenViewport;
    const { t } = useI18n();
    const transcriptRenderMode = useTranscriptRenderMode();
    const compactMode = useContext(CompactModeContext);
    const editableUserTurn = useMemo(() => {
      const turnIndexById = new Map<string, number>();
      let lastId: string | undefined;
      let turnIndex = 0;
      for (const message of messages) {
        if (message.role !== 'user' || message.agentMessage?.sentTo) continue;
        turnIndexById.set(message.id, turnIndex);
        lastId = message.id;
        turnIndex += 1;
      }
      return { lastId, turnIndexById };
    }, [messages]);
    const historicalEdgeTurns = useMemo(() => {
      if (!frozenViewport) return undefined;
      const ids = [...editableUserTurn.turnIndexById.keys()];
      return new Set(
        ids.filter((_, index) => index === 0 || index === ids.length - 1),
      );
    }, [editableUserTurn, frozenViewport]);
    // Render-phase caches below are reusable only against this post-commit
    // identity. An abandoned render cannot advance it, so its cache writes are
    // rejected by the next committed render.
    // 以下の描画フェーズ用キャッシュは、このコミット後の参照（previousMessagesRef）と一致する
    // 場合にだけ再利用できる。破棄された描画（React の並行レンダリングで中断されたもの）は
    // これを進められないため、そのキャッシュ書き込みは次のコミット済み描画で拒否される。
    // 【補足】useLayoutEffect は DOM 反映（コミット）直後に同期実行されるので、
    // 「コミットされた描画の messages」だけが previousMessagesRef に入る。
    const previousMessagesRef = useRef<Message[] | undefined>(undefined);
    const streamingTailPosition = streamingTailUpdatePosition(
      previousMessagesRef.current,
      messages,
    );
    useLayoutEffect(() => {
      previousMessagesRef.current = messages;
    }, [messages]);
    const mergedMessagesCache = useRef<
      | {
          sourceMessages: readonly Message[];
          compactMode: boolean;
          pendingApproval: PermissionRequest | null;
          value: Message[];
        }
      | undefined
    >(undefined);
    // Rows an idle render found still carrying a streaming flag stay settled
    // when the session responds again, but only while their content matches
    // the recorded signature — a stale replay row never grows, so growth
    // releases the id and lets a genuinely live row that reused it stream
    // again. Advanced only post-commit — render-phase writes go to the
    // pending ref.
    // アイドル時の描画でまだストリーミングフラグを持っていた行は、セッションが再び応答しても
    // 確定状態のまま保つ。ただし内容が記録したシグネチャと一致する間だけ。古いリプレイ行は
    // 内容が増えないので、内容が増えたらその ID を解放し、同じ ID を再利用した本当に生きている
    // 行を再びストリーミングさせる。確定状態の更新はコミット後にだけ行い、描画フェーズの
    // 書き込みは pending 側の ref に入れる。
    const settledStaleMessagesRef = useRef<SettledStaleMessages | undefined>(
      undefined,
    );
    const pendingSettledMessagesRef = useRef<SettledStaleMessages | undefined>(
      undefined,
    );
    const settledStaleCopiesRef = useRef<WeakMap<Message, Message> | undefined>(
      undefined,
    );
    // 【補足】段階 1: messages → mergedMessages。ストリーミング末尾だけが変わった場合は
    // 前回結果をコピーして末尾だけ差し替える高速パス、それ以外は分割・集約を全再計算する。
    const mergedMessages = useMemo(() => {
      const cached = mergedMessagesCache.current;
      let value: Message[] | undefined;
      if (
        streamingTailPosition &&
        cached?.sourceMessages === previousMessagesRef.current &&
        cached?.compactMode === compactMode &&
        cached.pendingApproval === pendingApproval
      ) {
        const tail = messages.at(streamingTailPosition);
        if (
          tail?.role === 'assistant' &&
          cached.value.at(streamingTailPosition)?.id === tail.id
        ) {
          value = cached.value.slice();
          value[value.length + streamingTailPosition] = tail;
        } else if (tail?.role === 'thinking') {
          value = compactMode
            ? updateCompactStreamingThinkingTail(
                cached.value,
                tail,
                streamingTailPosition,
              )
            : splitStandaloneToolGroups(messages);
        }
      }
      if (!value) {
        const standaloneTools = splitStandaloneToolGroups(messages);
        value = compactMode
          ? mergeCompactToolGroups(standaloneTools, pendingApproval)
          : standaloneTools;
      }
      mergedMessagesCache.current = {
        sourceMessages: messages,
        compactMode,
        pendingApproval,
        value,
      };
      // A restored replay can retain streaming flags on assistant/thinking
      // text after the daemon has already reported the whole session idle,
      // and nothing repairs them at the source. Idle renders settle those
      // flags for display — stale tool statuses are not covered — and record
      // the settled ids so responding renders keep them settled instead of
      // reviving them until the next idle render. The cache keeps the
      // unsettled array so the compact thinking-tail patcher can still find
      // the streaming flag it patches on.
      // 復元されたリプレイでは、daemon がセッション全体をアイドルと報告した後も assistant /
      // thinking テキストにストリーミングフラグが残ることがあり、発生源で修復するものは無い。
      // アイドル時の描画で表示上それらのフラグを確定させ（古いツールステータスは対象外）、
      // 確定した ID を記録して、応答中の描画でも次のアイドル描画まで復活させずに確定状態を保つ。
      // キャッシュには未確定の配列を残すので、コンパクト thinking 末尾の差し替え処理は
      // 自身が書き換え対象とするストリーミングフラグを引き続き見つけられる。
      // 【補足】`??=` は左辺が null/undefined のときだけ代入する演算子（遅延初期化）。
      const settleCopyCache = (settledStaleCopiesRef.current ??= new WeakMap());
      const committedLatch = settledStaleMessagesRef.current;
      const settledIds =
        committedLatch !== undefined && committedLatch.sessionKey === sessionKey
          ? committedLatch.ids
          : undefined;
      if (isResponding) {
        // Only the branch that produced a pending latch may promote it; a
        // discarded idle render's write must not leak into this commit.
        // pending のラッチを昇格させてよいのはそれを作った分岐だけ。破棄されたアイドル描画の
        // 書き込みがこのコミットに漏れてはならない。
        pendingSettledMessagesRef.current = undefined;
        if (!settledIds?.size) return value;
        let surviving: Map<string, string> | undefined;
        let changed = false;
        const settled = value.map((message) => {
          // A latched aggregated group also latches its first member's id so
          // the row stays settled when a pending approval force-expands the
          // run; keep that entry alive while the group is present.
          // ラッチされた集約グループは先頭メンバーの ID もラッチしている。承認待ちで run が
          // 強制展開されても行が確定状態のままになるように。グループが存在する間はその
          // エントリを生かしておく。
          const memberId = summaryRunFirstMemberId(message.id);
          if (memberId !== undefined) {
            const memberSignature = settledIds.get(memberId);
            if (memberSignature !== undefined) {
              (surviving ??= new Map()).set(memberId, memberSignature);
            }
          }
          // The standalone first member of a latched group re-aggregates once
          // the pending approval resolves; keep the group entry alive too.
          // ラッチ済みグループの先頭メンバーが単独行になっている場合、承認待ちが解消されると
          // 再び集約される。グループ側のエントリも生かしておく。
          const groupSignature = settledIds.get(summaryRunId(message.id));
          if (groupSignature !== undefined) {
            (surviving ??= new Map()).set(
              summaryRunId(message.id),
              groupSignature,
            );
          }
          const signature = settledIds.get(message.id);
          if (signature === undefined) return message;
          if (staleStreamingContentSignature(message) !== signature) {
            // The content moved past the settle point: this row is genuinely
            // live, not stale — release the id and let it stream.
            // 内容が確定時点より進んでいる: この行は古いのではなく本当に生きている。
            // ID を解放してストリーミングさせる。
            return message;
          }
          (surviving ??= new Map()).set(message.id, signature);
          changed = true;
          return settleStaleStreamingMessageCached(settleCopyCache, message);
        });
        // Release and prune post-commit: rows no longer present and rows
        // whose content changed drop out of the latch.
        // 解放と整理はコミット後に行う: もう存在しない行と内容が変わった行はラッチから外れる。
        if ((surviving?.size ?? 0) !== settledIds.size) {
          pendingSettledMessagesRef.current = {
            sessionKey,
            ids: surviving ?? new Map(),
          };
        }
        return changed ? settled : value;
      }
      let stale: Map<string, string> | undefined;
      const settled = value.map((message) => {
        const next = settleStaleStreamingMessageCached(
          settleCopyCache,
          message,
        );
        if (next !== message) {
          const signature = staleStreamingContentSignature(message);
          if (signature !== undefined) {
            (stale ??= new Map()).set(message.id, signature);
            // The aggregated group's synthetic id dissolves when a pending
            // approval force-expands the run; latch the first member's id too
            // so its standalone re-emission stays settled.
            // 承認待ちで run が強制展開されると集約グループの合成 ID は消えるので、先頭メンバーの
            // ID もラッチし、単独行として再出力されても確定状態のままにする。
            const memberId = summaryRunFirstMemberId(message.id);
            const firstThought =
              message.role === 'tool_group'
                ? message.thoughts?.[0]?.content
                : undefined;
            if (memberId !== undefined && firstThought !== undefined) {
              stale.set(memberId, firstThought);
            }
            if (message.role === 'thinking') {
              stale.set(
                summaryRunId(message.id),
                JSON.stringify([message.content]),
              );
            }
          }
        }
        return next;
      });
      if (!stale) return value;
      pendingSettledMessagesRef.current = {
        sessionKey,
        ids: new Map([...(settledIds ?? []), ...stale]),
      };
      return settled;
    }, [
      compactMode,
      isResponding,
      messages,
      pendingApproval,
      sessionKey,
      streamingTailPosition,
    ]);
    useLayoutEffect(() => {
      const pending = pendingSettledMessagesRef.current;
      if (!pending) return;
      settledStaleMessagesRef.current = pending;
      pendingSettledMessagesRef.current = undefined;
    }, [mergedMessages]);
    const displayItemsCache = useRef<
      | {
          sourceMessages: readonly Message[];
          compactMode: boolean;
          pendingApproval: PermissionRequest | null;
          isResponding: boolean;
          turnFileChanges?: ReadonlyMap<
            string,
            readonly TurnOutputFileChange[]
          >;
          turnArtifacts?: ReadonlyMap<string, readonly DaemonSessionArtifact[]>;
          turnScheduledTasks?: ReadonlyMap<
            string,
            readonly TurnOutputScheduledTask[]
          >;
          value: DisplayItem[];
        }
      | undefined
    >(undefined);
    // 【補足】段階 2: mergedMessages → displayItems（並列エージェントのグループ化と
    // ターン成果物カードの挿入）。ここでも応答中の末尾更新は前回結果を差し替えるだけにする。
    const displayItems = useMemo(() => {
      const cached = displayItemsCache.current;
      let value: DisplayItem[] | undefined;
      if (
        streamingTailPosition &&
        isResponding &&
        cached?.sourceMessages === previousMessagesRef.current &&
        cached?.compactMode === compactMode &&
        cached.pendingApproval === pendingApproval &&
        cached.isResponding === isResponding &&
        cached.turnFileChanges === turnFileChanges &&
        cached.turnArtifacts === turnArtifacts &&
        cached.turnScheduledTasks === turnScheduledTasks
      ) {
        const tail = mergedMessages.at(streamingTailPosition);
        const previousTail = cached.value.at(streamingTailPosition);
        if (
          tail &&
          previousTail?.type === 'message' &&
          previousTail.message.id === tail.id
        ) {
          value = cached.value.slice();
          value[value.length + streamingTailPosition] = {
            ...previousTail,
            message: tail,
          };
        }
      }
      value ??= attachTurnOutputs(
        groupParallelAgents(mergedMessages),
        isResponding,
        turnFileChanges,
        turnArtifacts,
        turnScheduledTasks,
      );
      displayItemsCache.current = {
        sourceMessages: messages,
        compactMode,
        pendingApproval,
        isResponding,
        turnFileChanges,
        turnArtifacts,
        turnScheduledTasks,
        value,
      };
      return value;
    }, [
      mergedMessages,
      messages,
      streamingTailPosition,
      compactMode,
      pendingApproval,
      isResponding,
      turnFileChanges,
      turnArtifacts,
      turnScheduledTasks,
    ]);
    const latestBackgroundNotificationId = useMemo(() => {
      for (let i = mergedMessages.length - 1; i >= 0; i -= 1) {
        const message = mergedMessages[i];
        if (
          message?.role === 'system' &&
          message.source === 'background_notification'
        ) {
          return message.id;
        }
      }
      return null;
    }, [mergedMessages]);
    const [
      backgroundNotificationBaselineId,
      setBackgroundNotificationBaselineId,
    ] = useState<string | null>(latestBackgroundNotificationId);
    const loadingBackgroundNotificationHistory = Boolean(
      loadingTranscript || catchingUp,
    );
    const wasLoadingBackgroundNotificationHistory = useRef(
      loadingBackgroundNotificationHistory,
    );
    const hasEstablishedBackgroundNotificationBaseline = useRef(
      mergedMessages.length > 0,
    );
    const firstMessageBatchEstablishesBackgroundNotificationBaseline =
      !hasEstablishedBackgroundNotificationBaseline.current &&
      mergedMessages.length > 0;
    const establishingBackgroundNotificationBaseline =
      loadingBackgroundNotificationHistory ||
      wasLoadingBackgroundNotificationHistory.current ||
      firstMessageBatchEstablishesBackgroundNotificationBaseline;
    useLayoutEffect(() => {
      if (establishingBackgroundNotificationBaseline) {
        setBackgroundNotificationBaselineId(latestBackgroundNotificationId);
      }
      if (mergedMessages.length > 0) {
        hasEstablishedBackgroundNotificationBaseline.current = true;
      }
      wasLoadingBackgroundNotificationHistory.current =
        loadingBackgroundNotificationHistory;
    }, [
      establishingBackgroundNotificationBaseline,
      latestBackgroundNotificationId,
      loadingBackgroundNotificationHistory,
      mergedMessages.length,
    ]);
    // 【補足】「基準線（baseline）」の考え方: 履歴読み込み中や最初のメッセージ到着時点で既に
    // あったバックグラウンド通知は「過去のもの」として基準線に記録する。基準線より新しい通知が
    // 届いたときだけ要約待ちの猶予（grace）を有効にし、過去の通知で復元時にターンが
    // 開きっぱなしになるのを防ぐ。
    const backgroundSummaryGraceActive =
      !establishingBackgroundNotificationBaseline &&
      latestBackgroundNotificationId !== null &&
      backgroundNotificationBaselineId !== latestBackgroundNotificationId;
    const latestTurnStartIndex = useMemo(() => {
      for (let i = displayItems.length - 1; i >= 0; i -= 1) {
        const item = displayItems[i];
        if (item.type === 'message' && isTurnStartMessage(item.message)) {
          return i;
        }
      }
      return 0;
    }, [displayItems]);
    // Forced-'pending' background-agent statuses only mean "live work" where
    // reconciliation can classify them; a static transcript has no live state,
    // so a stale card there must not suppress the final footer.
    // 強制的に 'pending' とされたバックグラウンドエージェントの状態が「実行中の作業」を意味する
    // のは、照合（reconciliation）で分類できる場合だけ。静的なトランスクリプトには生きた状態が
    // 無いので、そこに残った古いカードで最終フッターを抑止してはならない。
    const gateBackgroundAgentStatus = transcriptRenderMode === 'interactive';
    const latestTurnHasActiveBackgroundAgent = useMemo(
      () =>
        gateBackgroundAgentStatus &&
        turnHasActiveBackgroundAgent(
          displayItems,
          latestTurnStartIndex,
          displayItems.length - 1,
        ),
      [displayItems, gateBackgroundAgentStatus, latestTurnStartIndex],
    );
    const latestTurnBackgroundSummaryState = useMemo(
      () =>
        backgroundAgentSummaryState(
          displayItems,
          latestTurnStartIndex,
          displayItems.length - 1,
          true,
        ),
      [displayItems, latestTurnStartIndex],
    );
    // The grace reset/timer keys on the unmatched set, not the raw
    // notification id: a notification that cannot change which agents are
    // unmatched — an earlier-turn agent completing, or any monitor/shell-task
    // notification — must neither restart the bound nor re-arm an expired one.
    // 猶予のリセット/タイマーは、生の通知 ID ではなく「未対応エージェントの集合」をキーにする。
    // どのエージェントが未対応かを変えない通知（以前のターンのエージェント完了や、
    // monitor / shell タスクの通知など）で、上限タイマーを再始動したり、期限切れの猶予を
    // 再設定したりしてはならない。
    const latestTurnUnmatchedAgentKey = useMemo(() => {
      const callIds = latestTurnBackgroundSummaryState?.unmatchedAgentCallIds;
      return callIds && callIds.size > 0 ? [...callIds].sort().join('|') : '';
    }, [latestTurnBackgroundSummaryState]);
    const latestTurnHoldsUnmatchedAgentCompletion =
      backgroundSummaryGraceActive &&
      !latestTurnHasActiveBackgroundAgent &&
      (latestTurnBackgroundSummaryState?.sawAgentCompletion ?? false) &&
      (latestTurnBackgroundSummaryState?.unmatchedAgentCallIds.size ?? 0) > 0;
    const [
      unmatchedCompletionGraceExpired,
      setUnmatchedCompletionGraceExpired,
    ] = useState(false);
    // Re-arm the latch only when the episode changes: the unmatched set or
    // the turn itself changed, or streaming ended and the hold can gate the
    // footer again. A benign matched-notification hold never consumes the
    // latch because the timer below only runs for unmatched completions.
    // ラッチを再設定するのは「エピソード」が変わったときだけ: 未対応集合やターン自体が
    // 変わった、またはストリーミングが終わって保持が再びフッターを制御できるようになったとき。
    // 無害な対応済み通知による保持がラッチを消費することはない（下のタイマーは未対応の完了の
    // ときにしか動かないため）。
    useEffect(() => {
      setUnmatchedCompletionGraceExpired(false);
    }, [latestTurnUnmatchedAgentKey, latestTurnStartIndex, isResponding]);
    useEffect(() => {
      // isResponding hides the turn anyway, so the grace must not be
      // consumed while streaming; the full window starts when the hold can
      // actually gate the final footer.
      // 応答中（isResponding）はどのみちターンが隠れているので、ストリーミング中に猶予を
      // 消費してはならない。保持が実際に最終フッターを制御できるようになった時点から
      // 猶予時間をまるごと開始する。
      // 【補足】useEffect が返す関数はクリーンアップ。依存値が変わるかアンマウント時に
      // タイマーを解除する。
      if (!latestTurnHoldsUnmatchedAgentCompletion || isResponding) return;
      const timer = setTimeout(
        () => setUnmatchedCompletionGraceExpired(true),
        UNMATCHED_AGENT_COMPLETION_GRACE_MS,
      );
      return () => clearTimeout(timer);
    }, [
      latestTurnHoldsUnmatchedAgentCompletion,
      latestTurnUnmatchedAgentKey,
      latestTurnStartIndex,
      isResponding,
    ]);
    // The ordering rule (the final answer already on screen before a matched
    // completion notification, summary narration still expected) has no
    // natural expiry: a model that finished before its background agents
    // reconciled would pin the turn — and its parallel-agents group — open
    // forever. Bound it with the same grace window as unmatched completions.
    // 順序ルール（対応済みの完了通知より前に最終回答が既に画面にあり、要約の説明文がまだ届く
    // 見込みの状態）には自然な期限が無い: バックグラウンドエージェントの照合前に終わった
    // モデルは、ターン（とその並列エージェントグループ）を永遠に開いたままにしてしまう。
    // 未対応の完了と同じ猶予時間で上限を設ける。
    const latestTurnHoldsOrderedSummary = useMemo(
      () =>
        backgroundSummaryGraceActive &&
        !latestTurnHasActiveBackgroundAgent &&
        !isResponding &&
        (latestTurnBackgroundSummaryState?.sawAgentCompletion ?? false) &&
        (latestTurnBackgroundSummaryState?.unmatchedAgentCallIds.size ?? 0) ===
          0 &&
        turnAwaitsBackgroundSummary(
          displayItems,
          latestTurnStartIndex,
          displayItems.length - 1,
          true,
          true,
          true,
        ),
      [
        backgroundSummaryGraceActive,
        displayItems,
        isResponding,
        latestTurnBackgroundSummaryState,
        latestTurnHasActiveBackgroundAgent,
        latestTurnStartIndex,
      ],
    );
    const [orderedSummaryGraceExpired, setOrderedSummaryGraceExpired] =
      useState(false);
    // Key the grace on the latest turn's own agent-completion notification,
    // not the global latest background notification: a monitor/shell-task
    // banner landing mid-wait must neither restart the bound nor re-arm an
    // expired one (the same rule the unmatched latch follows), or an active
    // background task could pin the waiting turn open indefinitely.
    // 猶予のキーは、全体で最新のバックグラウンド通知ではなく、最新ターン自身のエージェント
    // 完了通知にする: 待機中に monitor / shell タスクのバナーが届いても、上限タイマーを
    // 再始動したり期限切れの猶予を再設定したりしてはならない（未対応ラッチと同じルール）。
    // さもないと、実行中のバックグラウンドタスクが待機中のターンを無期限に開いたままにしうる。
    const latestTurnOrderedNotificationId = useMemo(() => {
      const state = latestTurnBackgroundSummaryState;
      if (!state || state.lastNotificationIndex < 0) return '';
      const item = displayItems[state.lastNotificationIndex];
      return item?.type === 'message' ? item.message.id : '';
    }, [displayItems, latestTurnBackgroundSummaryState]);
    useEffect(() => {
      setOrderedSummaryGraceExpired(false);
    }, [latestTurnOrderedNotificationId, latestTurnStartIndex, isResponding]);
    useEffect(() => {
      if (!latestTurnHoldsOrderedSummary) return;
      const timer = setTimeout(
        () => setOrderedSummaryGraceExpired(true),
        UNMATCHED_AGENT_COMPLETION_GRACE_MS,
      );
      return () => clearTimeout(timer);
    }, [
      latestTurnHoldsOrderedSummary,
      latestTurnOrderedNotificationId,
      latestTurnStartIndex,
      isResponding,
    ]);
    const latestTurnAwaitsAgentSummary = useMemo(
      () =>
        backgroundSummaryGraceActive &&
        turnAwaitsBackgroundSummary(
          displayItems,
          latestTurnStartIndex,
          displayItems.length - 1,
          true,
          latestTurnHasActiveBackgroundAgent ||
            !unmatchedCompletionGraceExpired,
          !orderedSummaryGraceExpired,
        ),
      [
        backgroundSummaryGraceActive,
        displayItems,
        latestTurnHasActiveBackgroundAgent,
        latestTurnStartIndex,
        orderedSummaryGraceExpired,
        unmatchedCompletionGraceExpired,
      ],
    );
    const latestTurnParallelAgentKeys = useMemo(() => {
      const keys = new Set<string>();
      for (let i = latestTurnStartIndex; i < displayItems.length; i += 1) {
        const item = displayItems[i];
        if (item.type === 'parallel_agents') keys.add(item.key);
      }
      return keys;
    }, [displayItems, latestTurnStartIndex]);
    const backgroundSummaryAgentContext = useMemo(() => {
      if (!backgroundSummaryGraceActive) {
        return { key: null };
      }
      let notificationIndex = -1;
      let callId: string | undefined;
      for (let i = displayItems.length - 1; i >= 0; i -= 1) {
        const item = displayItems[i];
        if (
          item.type !== 'message' ||
          item.message.role !== 'system' ||
          item.message.source !== 'background_notification'
        ) {
          continue;
        }
        const completion = backgroundAgentCompletion(item);
        if (!completion) continue;
        notificationIndex = i;
        callId = completion.callId;
        break;
      }
      for (let i = notificationIndex - 1; i >= 0; i -= 1) {
        const item = displayItems[i];
        if (item.type !== 'parallel_agents') continue;
        if (!callId || item.agents.some((agent) => agent.callId === callId)) {
          return { key: item.key };
        }
      }
      return { key: null };
    }, [backgroundSummaryGraceActive, displayItems]);
    const containerRef = useRef<HTMLDivElement>(null);
    const isSessionTimelineVisible = useChatNavigationVisible(
      containerRef,
      !hideSessionTimeline,
    );
    const [automaticallyExpandedAgentKeys, setAutomaticallyExpandedAgentKeys] =
      useState<ReadonlySet<string>>(() => new Set());
    const handleAutomaticAgentExpansionChange = useCallback(
      (key: string, expanded: boolean) => {
        setAutomaticallyExpandedAgentKeys((current) => {
          if (current.has(key) === expanded) return current;
          const next = new Set(current);
          if (expanded) next.add(key);
          else next.delete(key);
          return next;
        });
      },
      [],
    );
    const sessionTimelineCache = useRef<{
      signature: string;
      t: typeof t;
      entries: SessionTimelineEntry[];
    } | null>(null);
    // Signature + entries are O(transcript text); only pay while the rail can show.
    // シグネチャとエントリの計算はトランスクリプト全文に比例するコスト（O(n)）がかかるので、
    // タイムラインのレールが表示されうる間だけ計算する。
    const sessionTimelineEntries = useMemo(() => {
      if (!isSessionTimelineVisible) return EMPTY_SESSION_TIMELINE_ENTRIES;
      const signature = getSessionTimelineSignature(mergedMessages);
      if (
        sessionTimelineCache.current?.signature !== signature ||
        sessionTimelineCache.current?.t !== t
      ) {
        sessionTimelineCache.current = {
          signature,
          t,
          entries: getSessionTimelineEntries(mergedMessages, t),
        };
      }
      return sessionTimelineCache.current.entries;
    }, [isSessionTimelineVisible, mergedMessages, t]);
    const sessionTimelineEntryIndexById = useMemo(
      () =>
        new Map(
          sessionTimelineEntries.map((entry, index) => [entry.id, index]),
        ),
      [sessionTimelineEntries],
    );
    const fallbackCurrentTimelineTurnId = useMemo(
      () => getLastTurnStartMessageId(mergedMessages),
      [mergedMessages],
    );
    const [sessionTimelineRange, setSessionTimelineRange] =
      useState<SessionTimelineRange | null>(null);
    const currentTimelineTurnId =
      sessionTimelineRange !== null
        ? (sessionTimelineEntries[sessionTimelineRange.currentIndex]?.id ??
          fallbackCurrentTimelineTurnId)
        : fallbackCurrentTimelineTurnId;
    const finalAssistantTurnIdsCache = useRef<
      | {
          sourceMessages: readonly Message[];
          isResponding: boolean;
          latestTurnAwaitsAgentSummary: boolean;
          gateBackgroundAgentStatus: boolean;
          value: ReadonlyMap<string, string>;
        }
      | undefined
    >(undefined);
    const finalAssistantTurnIdByAssistantId = useMemo(() => {
      const cached = finalAssistantTurnIdsCache.current;
      let value: ReadonlyMap<string, string>;
      if (
        streamingTailPosition &&
        isResponding &&
        cached?.sourceMessages === previousMessagesRef.current &&
        cached?.isResponding === isResponding &&
        cached.latestTurnAwaitsAgentSummary === latestTurnAwaitsAgentSummary &&
        cached.gateBackgroundAgentStatus === gateBackgroundAgentStatus
      ) {
        value = cached.value;
      } else {
        value = collectFinalAssistantTurnIds(displayItems, {
          isResponding,
          latestTurnAwaitsAgentSummary,
          gateBackgroundAgentStatus,
        });
      }
      finalAssistantTurnIdsCache.current = {
        sourceMessages: messages,
        isResponding,
        latestTurnAwaitsAgentSummary,
        gateBackgroundAgentStatus,
        value,
      };
      return value;
    }, [
      displayItems,
      messages,
      streamingTailPosition,
      gateBackgroundAgentStatus,
      isResponding,
      latestTurnAwaitsAgentSummary,
    ]);
    const latestFinalAssistantTurnId = useMemo(() => {
      let latest: string | undefined;
      for (const turnId of finalAssistantTurnIdByAssistantId.values()) {
        latest = turnId;
      }
      return latest;
    }, [finalAssistantTurnIdByAssistantId]);

    // ── Per-turn collapse ────────────────────────────────────────────────
    // Completed turns fold down to their prompt + final answer (toggle on the
    // prompt row). `collapseOverrides` records explicit user toggles keyed by
    // the turn's user-message id; turns absent from it follow the default
    // (collapsed once complete). `displayItems` stays the full, pre-collapse
    // list — used only to locate rows hidden inside a collapsed turn — while
    // `visibleItems` is what actually renders.
    // ── ターンごとの折りたたみ ──
    // 完了したターンはプロンプト + 最終回答だけに畳まれる（トグルはプロンプト行に付く）。
    // `collapseOverrides` はユーザーの明示的な切り替えを、ターンのユーザーメッセージ ID を
    // キーに記録する。そこに無いターンは既定（完了したら折りたたむ）に従う。`displayItems` は
    // 折りたたみ前の完全なリストのまま保ち（折りたたまれたターン内に隠れた行を探すためだけに
    // 使う）、実際に描画されるのは `visibleItems`。
    const {
      collapseCompletedTurns,
      sourceReferences,
      assistantFeedback,
      overscan = 15,
    } = useWebShellCustomization();
    // `sourceSessionId` is the transcript's own session, which is what a mark
    // belongs to.
    // `sourceSessionId` はこのトランスクリプト自身のセッションで、評価（mark）はそこに属する。
    const {
      ratings: assistantFeedbackRatings,
      rate: rateAssistantFeedback,
      ratingForTurn: assistantFeedbackRatingForTurn,
    } = useAssistantFeedback(sourceSessionId);
    // A turn's mark is keyed by the daemon-stamped prompt id, which a replay
    // only carries on the prompt's own (turn-head) block — see
    // `shouldOfferAssistantFeedback` and the adapter's prompt-id pass.
    // ターンの評価は daemon が付与したプロンプト ID をキーにしており、リプレイではその ID は
    // プロンプト自身（ターン先頭）のブロックにしか載っていない
    // （`shouldOfferAssistantFeedback` とアダプターのプロンプト ID 付与処理を参照）。
    const assistantFeedbackHeadById = useMemo(() => {
      const heads = new Map<string, Message>();
      for (const message of messages) {
        if (isTurnStartMessage(message)) heads.set(message.id, message);
      }
      return heads;
    }, [messages]);
    const hookTurns = useMemo<ReadonlyMap<string, HookStatisticsTurn>>(() => {
      const sessionId = hookStatisticsSessionId ?? sourceSessionId;
      return sessionId && transcriptRenderMode !== 'document'
        ? collectHookStatisticsTurns(messages, sessionId)
        : new Map();
    }, [
      messages,
      hookStatisticsSessionId,
      sourceSessionId,
      transcriptRenderMode,
    ]);
    const assistantFeedbackEnabled = shouldOfferAssistantFeedback({
      renderMode: transcriptRenderMode,
      sessionId: sourceSessionId,
      options: assistantFeedback,
    });
    // Kept in a ref so a host passing the options object inline does not
    // invalidate the handler (and therefore every rendered message) per render.
    // ref に保持することで、ホストがオプションオブジェクトをインラインで渡しても、描画のたびに
    // ハンドラ（ひいては描画済みの全メッセージ）が無効化されないようにする。
    // 【補足】useCallback の依存配列に入れずに最新値を参照するための定番パターン。
    const assistantFeedbackOptionsRef = useRef(assistantFeedback);
    assistantFeedbackOptionsRef.current = assistantFeedback;
    const messagesRef = useRef(messages);
    messagesRef.current = messages;
    const handleAssistantFeedbackRate = useCallback(
      (
        promptId: string,
        turnId: string,
        rating: WebShellAssistantFeedbackRating | null,
      ) => {
        const previousRating = assistantFeedbackRatingForTurn(promptId);
        rateAssistantFeedback(promptId, rating);
        const onRate = assistantFeedbackOptionsRef.current?.onRate;
        if (!onRate) return;
        notifyAssistantFeedback(onRate, {
          rating,
          previousRating,
          sessionId: sourceSessionId,
          promptId,
          userMessage: feedbackUserMessageOf(messagesRef.current, turnId),
        });
      },
      [assistantFeedbackRatingForTurn, rateAssistantFeedback, sourceSessionId],
    );
    const sourcesByTurnCache = useRef<
      | {
          sourceMessages: readonly Message[];
          dependencies: readonly unknown[];
          value: ReadonlyMap<string, readonly WebShellSource[]>;
        }
      | undefined
    >(undefined);
    const sourcesByTurn = useMemo(() => {
      const dependencies = [
        sourceEntries,
        workspaceCwd,
        sourceSessionId,
        sourceReferences,
      ] as const;
      const cached = sourcesByTurnCache.current;
      return streamingTailPosition &&
        isResponding &&
        cached &&
        cached.sourceMessages === previousMessagesRef.current &&
        sameIdentities(cached.dependencies, dependencies)
        ? cached.value
        : getSourcesByTurn(
            messages,
            sourceEntries ?? [],
            workspaceCwd,
            sourceSessionId,
            sourceReferences,
          );
    }, [
      messages,
      sourceEntries,
      workspaceCwd,
      sourceSessionId,
      sourceReferences,
      streamingTailPosition,
      isResponding,
    ]);
    useLayoutEffect(() => {
      // Keep StrictMode replays and abandoned renders out of the cache.
      // StrictMode による二重実行や破棄された描画の結果をキャッシュに入れないようにする
      // （コミット後に走る useLayoutEffect でのみ書き込む）。
      sourcesByTurnCache.current = {
        sourceMessages: messages,
        dependencies: [
          sourceEntries,
          workspaceCwd,
          sourceSessionId,
          sourceReferences,
        ],
        value: sourcesByTurn,
      };
    }, [
      messages,
      sourceEntries,
      workspaceCwd,
      sourceSessionId,
      sourceReferences,
      sourcesByTurn,
    ]);
    const collapseEnabled = collapseCompletedTurns ?? true;
    const [collapseOverrides, setCollapseOverrides] = useState<
      ReadonlyMap<string, boolean>
    >(() => new Map());
    // Turns kept expanded despite being complete. Two sources: pagination
    // split-turn detection (tail was on screen before the user prompt
    // arrived), and the anchor fallback (a turn collapsed while a history
    // anchor sat on it). Entries persist until the user toggles the turn or
    // the screen is cleared.
    // 完了していても展開したまま保つターン。由来は 2 つ: ページングによる分割ターン検出
    // （ユーザープロンプトが届く前にターン末尾が画面に表示されていた）と、アンカーの
    // フォールバック（履歴アンカーが載っている間にターンが折りたたまれた）。エントリは
    // ユーザーがターンを切り替えるか画面がクリアされるまで残る。
    const [paginatedExpandedTurns, setPaginatedExpandedTurns] = useState<
      ReadonlySet<string>
    >(() => new Set());
    // Pending split-turn detection snapshots keyed by load generation: a load
    // can resolve SDK-side before its page commits to the transcript, letting
    // a next load enqueue its own snapshot before the earlier page lands.
    // 保留中の分割ターン検出スナップショット（読み込み世代番号がキー）。読み込みは SDK 側で
    // 完了してからページがトランスクリプトに反映されるまで間があるため、先のページが届く前に
    // 次の読み込みが自分のスナップショットを積むことがある。
    const pendingPaginationTurnCompares = useRef(
      new Map<number, { ids: Set<string>; resolved: boolean }>(),
    );
    const [turnLayoutPending, startTurnLayoutTransition] = useTransition();
    const turnLayoutTransitionStarted = useRef(false);
    const turnLayoutRowTops = useRef(new Map<string, number>());
    const turnLayoutAnimationTimer = useRef<number | undefined>(undefined);
    const turnLayoutAnimations = useRef<Animation[]>([]);
    // 【補足】ここから先はスクロール制御用の可変状態。useRef は再描画を起こさずに値を保持する
    // 「インスタンス変数」のようなもの（Java のフィールドに近い）。主なもの:
    // - shouldFollow: 最下部追従モード中か（新しい出力に合わせて自動スクロールする）
    // - followPausedByUserRef / userScrollIntentUntil: ユーザーが手動スクロールしたことの記録
    // - olderHistory*: 上端到達時の過去履歴読み込みと、読み込み後のスクロール位置復元
    // - reloadTranscript*: 一定時間後にトランスクリプトを再取得する仕組み（AbortController で中断可能）
    const shouldFollow = useRef(true);
    if (frozenViewport) shouldFollow.current = false;
    const followPausedByUserRef = useRef(false);
    const userScrollIntentUntil = useRef(0);
    const lastScrollTop = useRef(0);
    const olderHistoryLoadInFlight = useRef(false);
    const olderHistoryLoadGeneration = useRef(0);
    const scrollCooldown = useRef(false);
    const scrollCooldownCount = useRef(0);
    const locateScrollTimer = useRef<ReturnType<typeof setTimeout> | null>(
      null,
    );
    const pendingBottomFollowAfterCooldown = useRef(false);
    const initialBottomFollowPending = useRef(true);
    const sessionTimelineFrame = useRef<number | null>(null);
    const lastReportedCanScrollToBottom = useRef<boolean | null>(null);
    const didTrackLastUserMsgRef = useRef(false);
    const prevLastUserMsgId = useRef<string | null>(null);
    const pendingNewUserSmoothScroll = useRef(false);
    const prevLoadingTranscript = useRef(loadingTranscript);
    const pendingTranscriptBottomScroll = useRef(Boolean(loadingTranscript));
    const transcriptBottomScrollFrame = useRef<number | undefined>(undefined);
    const transcriptBottomScrollSettleFrame = useRef<number | undefined>(
      undefined,
    );
    const prevBottomOverlayInset = useRef(bottomOverlayInset);
    const prevActiveExecutionKey = useRef<string | null>(null);
    const prevCatchingUp: MutableRefObject<boolean | undefined> =
      useRef(catchingUp);
    const catchingUpRef = useRef(catchingUp);
    const prevHasTailContent = useRef(false);
    const pendingFollowRecheck = useRef(false);
    const pendingFollowRecheckFrame = useRef<number | undefined>(undefined);
    const pendingOverflowFrame = useRef<number | undefined>(undefined);
    catchingUpRef.current = catchingUp;
    const olderHistoryRetryBlocked = useRef(false);
    const olderHistoryAnchorFrame = useRef<number | undefined>(undefined);
    const olderHistoryAnchorWaitFrame = useRef<number | undefined>(undefined);
    const olderHistoryTopCheckFrame = useRef<number | undefined>(undefined);
    const pendingOlderHistoryTopLoad = useRef<number | undefined>(undefined);
    const reloadTranscriptTimer = useRef<number | undefined>(undefined);
    const reloadTranscriptAbort = useRef<AbortController | undefined>(
      undefined,
    );
    const transcriptReloadBaseline = useRef<
      | {
          lastEventId?: number;
        }
      | undefined
    >(undefined);
    const transcriptBlockCountRef = useRef(transcriptBlockCount);
    const transcriptReloadPausedRef = useRef(transcriptReloadPaused);
    transcriptBlockCountRef.current = transcriptBlockCount;
    transcriptReloadPausedRef.current =
      transcriptReloadPaused || frozenViewport;
    const lastUnderfillAutoLoad = useRef<{
      loader: typeof onLoadOlderHistory;
      totalVirtualSize: number;
    } | null>(null);
    const [olderHistoryAnchor, setOlderHistoryAnchor] = useState<{
      scrollHeight: number;
      scrollTop: number;
      messageCount: number;
      virtual: boolean;
      settled: boolean;
      generation: number;
      rowKey?: string;
      rowTop?: number;
    } | null>(null);
    const restoringOlderHistoryRef = useRef(false);
    restoringOlderHistoryRef.current = olderHistoryAnchor?.virtual === true;
    const mergedMessageCountRef = useRef(mergedMessages.length);
    useLayoutEffect(() => {
      mergedMessageCountRef.current = mergedMessages.length;
    }, [mergedMessages.length]);
    const rawMessagesRef = useRef(messages);
    useLayoutEffect(() => {
      rawMessagesRef.current = messages;
    }, [messages]);
    const [
      suppressOlderHistoryLoadingStatus,
      setSuppressOlderHistoryLoadingStatus,
    ] = useState(false);

    // Shared subset of the per-session reset performed by the render-phase
    // session switch below and the /clear effect; each caller keeps its
    // remaining resets at the call site.
    // 下の描画フェーズでのセッション切り替えと /clear 用 effect が行うセッション単位リセットの
    // 共通部分。残りのリセットはそれぞれの呼び出し箇所で行う。
    const resetSessionScopedViewState = useCallback(() => {
      if (pendingFollowRecheckFrame.current !== undefined) {
        window.cancelAnimationFrame(pendingFollowRecheckFrame.current);
        pendingFollowRecheckFrame.current = undefined;
      }
      pendingFollowRecheck.current = false;
      if (turnLayoutAnimationTimer.current !== undefined) {
        window.clearTimeout(turnLayoutAnimationTimer.current);
        turnLayoutAnimationTimer.current = undefined;
      }
      turnLayoutTransitionStarted.current = false;
      turnLayoutRowTops.current.clear();
      for (const animation of turnLayoutAnimations.current) {
        animation.cancel();
      }
      turnLayoutAnimations.current = [];
      followPausedByUserRef.current = false;
      initialBottomFollowPending.current = true;
      pendingPaginationTurnCompares.current.clear();
      setCollapseOverrides((prev) => (prev.size ? new Map() : prev));
      setPaginatedExpandedTurns((prev) => (prev.size ? new Set() : prev));
    }, []);

    // Shipped routes either remount this list on a session change or, on the
    // managed route, render an empty transcript first so the /clear leg below
    // also resets; two other render sites pass no `sessionKey` at all. The
    // reset below is the component contract for any consumer that keeps one
    // instance mounted across a `sessionKey` change: block ids are
    // per-session ordinals, so stale keep-open and snapshot entries would
    // collide with the new session's reused ids, and an old anchor would
    // restore the previous session's scroll metrics into the new transcript.
    // 出荷済みのルートは、セッション変更時にこのリストを再マウントするか、managed ルートでは
    // まず空のトランスクリプトを描画して下の /clear 分岐でもリセットされる。他の 2 つの描画箇所は
    // `sessionKey` を渡さない。下のリセットは、`sessionKey` が変わっても 1 つのインスタンスを
    // マウントし続ける利用者向けのコンポーネント契約: ブロック ID はセッションごとの連番なので、
    // 古い展開維持やスナップショットのエントリが新セッションで再利用された ID と衝突し、
    // 古いアンカーが前セッションのスクロール値を新しいトランスクリプトに復元してしまうため。
    // 【補足】描画中に setState する「前回の props と比較して state を調整する」React の公式パターン。
    const [trackedSessionKey, setTrackedSessionKey] = useState(sessionKey);
    if (trackedSessionKey !== sessionKey) {
      setTrackedSessionKey(sessionKey);
      resetSessionScopedViewState();
      olderHistoryLoadGeneration.current += 1;
      olderHistoryLoadInFlight.current = false;
      olderHistoryRetryBlocked.current = false;
      setOlderHistoryAnchor(null);
    }

    useEffect(() => {
      if (!hasOlderHistory) {
        olderHistoryRetryBlocked.current = false;
        lastUnderfillAutoLoad.current = null;
      }
    }, [hasOlderHistory]);

    const reportCanScrollToBottom = useCallback(() => {
      const el = containerRef.current;
      const canScrollToBottom =
        !shouldFollow.current &&
        el !== null &&
        el.scrollHeight - el.scrollTop - el.clientHeight > 1;
      if (lastReportedCanScrollToBottom.current === canScrollToBottom) return;
      lastReportedCanScrollToBottom.current = canScrollToBottom;
      onCanScrollToBottomChange?.(canScrollToBottom);
    }, [onCanScrollToBottomChange]);

    const scheduleScrollOverflowReport = useCallback(() => {
      if (pendingOverflowFrame.current !== undefined) {
        window.cancelAnimationFrame(pendingOverflowFrame.current);
      }
      pendingOverflowFrame.current = window.requestAnimationFrame(
        reportCanScrollToBottom,
      );
    }, [reportCanScrollToBottom]);

    const setShouldFollow = useCallback(
      (value: boolean) => {
        if (frozenViewportRef.current) value = false;
        if (shouldFollow.current === value) return;
        shouldFollow.current = value;
        scheduleScrollOverflowReport();
      },
      [scheduleScrollOverflowReport],
    );
    const visibleItemsCache = useRef<
      | {
          sourceMessages: readonly Message[];
          dependencies: readonly unknown[];
          value: DisplayItem[];
          virtualizerItems: DisplayItem[];
        }
      | undefined
    >(undefined);
    const reusedVisibleStreamingTailRef = useRef(false);
    const visibleItems = useMemo(() => {
      reusedVisibleStreamingTailRef.current = false;
      const dependencies = [
        historicalEdgeTurns,
        collapseOverrides,
        isResponding,
        activeTurnStartedAt,
        terminalBackgroundShellTaskIds,
        backgroundSummaryGraceActive,
        latestTurnHasActiveBackgroundAgent,
        unmatchedCompletionGraceExpired,
        orderedSummaryGraceExpired,
        collapseEnabled,
        hideFirstUserMessage,
        firstTurnMetrics,
        includeSubagentToolUsageInMetrics,
        automaticallyExpandedAgentKeys,
        compactMode,
        pendingApproval,
        turnFileChanges,
        turnArtifacts,
        turnScheduledTasks,
        paginatedExpandedTurns,
      ] as const;
      const cached = visibleItemsCache.current;
      const currentTail = displayItems.at(streamingTailPosition ?? -1);
      if (
        streamingTailPosition &&
        isResponding &&
        cached &&
        cached.sourceMessages === previousMessagesRef.current &&
        sameIdentities(cached.dependencies, dependencies) &&
        currentTail?.type === 'message' &&
        currentTail.message === mergedMessages.at(streamingTailPosition)
      ) {
        const key = getDisplayItemVirtualKey(currentTail);
        let index = -1;
        for (let i = cached.value.length - 1; i >= 0; i -= 1) {
          if (getDisplayItemVirtualKey(cached.value[i]) === key) {
            index = i;
            break;
          }
        }
        if (index >= 0) {
          const previousTail = cached.value[index];
          if (previousTail?.type === 'message') {
            const value = cached.value.slice();
            value[index] = {
              ...previousTail,
              message: currentTail.message,
            };
            visibleItemsCache.current = {
              sourceMessages: messages,
              dependencies,
              value,
              virtualizerItems: cached.virtualizerItems,
            };
            reusedVisibleStreamingTailRef.current = true;
            return value;
          }
        }
      }
      const turnItems = applyTurnCollapse(displayItems, {
        overrides: collapseOverrides,
        isResponding,
        activeTurnStartedAt,
        terminalBackgroundShellTaskIds,
        backgroundSummaryGraceActive,
        waitForUnmatchedAgentCompletions:
          latestTurnHasActiveBackgroundAgent ||
          !unmatchedCompletionGraceExpired,
        waitForOrderedNarration: !orderedSummaryGraceExpired,
        automaticallyExpandedAgentKeys,
        pendingApprovalCallId: pendingApproval?.toolCallId ?? null,
        includeSubagentToolUsageInMetrics,
        paginatedExpanded: historicalEdgeTurns
          ? new Set([...paginatedExpandedTurns, ...historicalEdgeTurns])
          : paginatedExpandedTurns,
        enabled: collapseEnabled,
      });
      const collapsedItems = historicalEdgeTurns
        ? turnItems.map((item) => {
            if (
              !('turnCollapse' in item) ||
              !item.turnCollapse ||
              !historicalEdgeTurns.has(item.turnCollapse.turnId)
            )
              return item;
            const { turnId, collapsed, hiddenCount } = item.turnCollapse;
            return {
              ...item,
              turnCollapse: { turnId, collapsed, hiddenCount },
            };
          })
        : turnItems;
      let metricsApplied = false;
      const itemsWithMetrics = firstTurnMetrics
        ? collapsedItems.map((item) => {
            if (metricsApplied || item.type !== 'turn_collapse') return item;
            metricsApplied = true;
            return {
              ...item,
              turnCollapse: {
                ...item.turnCollapse,
                ...(firstTurnMetrics.durationMs !== undefined &&
                firstTurnMetrics.durationMs > 0
                  ? { elapsedMs: firstTurnMetrics.durationMs }
                  : {}),
                ...(firstTurnMetrics.inputTokens !== undefined
                  ? { inputTokens: firstTurnMetrics.inputTokens }
                  : {}),
                ...(firstTurnMetrics.outputTokens !== undefined
                  ? { outputTokens: firstTurnMetrics.outputTokens }
                  : {}),
                ...(firstTurnMetrics.cachedTokens !== undefined
                  ? { cachedTokens: firstTurnMetrics.cachedTokens }
                  : {}),
              },
            };
          })
        : collapsedItems;
      const pinnedItems = pinActiveParallelAgentsToTurnEnd(
        itemsWithMetrics,
        automaticallyExpandedAgentKeys,
      );
      if (!hideFirstUserMessage) {
        visibleItemsCache.current = {
          sourceMessages: messages,
          dependencies,
          value: pinnedItems,
          virtualizerItems: pinnedItems,
        };
        return pinnedItems;
      }
      const firstUserId = mergedMessages.find(
        (message) => message.role === 'user',
      )?.id;
      const value = firstUserId
        ? pinnedItems.filter(
            (item) =>
              item.type !== 'message' || item.message.id !== firstUserId,
          )
        : pinnedItems;
      visibleItemsCache.current = {
        sourceMessages: messages,
        dependencies,
        value,
        virtualizerItems: value,
      };
      return value;
    }, [
      displayItems,
      streamingTailPosition,
      collapseOverrides,
      isResponding,
      activeTurnStartedAt,
      terminalBackgroundShellTaskIds,
      backgroundSummaryGraceActive,
      latestTurnHasActiveBackgroundAgent,
      unmatchedCompletionGraceExpired,
      orderedSummaryGraceExpired,
      collapseEnabled,
      historicalEdgeTurns,
      hideFirstUserMessage,
      firstTurnMetrics,
      includeSubagentToolUsageInMetrics,
      mergedMessages,
      messages,
      automaticallyExpandedAgentKeys,
      compactMode,
      pendingApproval,
      turnFileChanges,
      turnArtifacts,
      turnScheduledTasks,
      paginatedExpandedTurns,
    ]);
    const virtualizerItems =
      visibleItemsCache.current?.sourceMessages === messages
        ? visibleItemsCache.current.virtualizerItems
        : visibleItems;
    const hasVisibleRowKey = useCallback(
      (key: string) =>
        virtualizerItems.some(
          (item) => String(getDisplayItemVirtualKey(item)) === key,
        ),
      [virtualizerItems],
    );
    const visibleTurnIdsCache = useRef<
      | {
          length: number;
          value: Array<string | null>;
        }
      | undefined
    >(undefined);
    const visibleTurnIdByDisplayIndex = useMemo(() => {
      if (
        reusedVisibleStreamingTailRef.current &&
        visibleTurnIdsCache.current?.length === visibleItems.length
      ) {
        return visibleTurnIdsCache.current.value;
      }
      const value = getTurnIdByDisplayIndex(visibleItems);
      visibleTurnIdsCache.current = { length: visibleItems.length, value };
      return value;
    }, [visibleItems]);

    const hasEnoughSessionTimelineEntries =
      sessionTimelineEntries.length >= SESSION_TIMELINE_MIN_VISIBLE_ENTRIES;

    // ── Scroll-follow state ──────────────────────────────────────────────
    //
    // The scroll behavior follows 6 rules:
    //
    //   1. Default follow-bottom — while the user is looking at the bottom,
    //      new content (streaming tokens, tool cards expanding, approval
    //      cards appearing, any height change) keeps the viewport pinned
    //      to the latest output.
    //
    //   2. Scroll-up pauses follow — if the user scrolls up, the page
    //      assumes they want to read history and stops auto-scrolling.
    //      Even if the model is still streaming, the viewport stays put.
    //
    //   3. Scroll-back-to-bottom resumes — when the user scrolls back
    //      near the bottom (within FOLLOW_BOTTOM_THRESHOLD_PX), follow mode
    //      re-engages
    //      and new content resumes sticking.
    //
    //   4. New message resets follow — after the user sends a message,
    //      follow mode is forced on so the model's reply scrolls in
    //      naturally.
    //
    //   5. Session restore / reconnect — during history replay
    //      (`catchingUp === true`), all auto-scrolling is suppressed to
    //      avoid fighting the rapidly replaying transcript. Once replay
    //      finishes (`catchingUp` flips to falsy), scroll to the bottom
    //      unless the user paused follow to read earlier content.
    //
    //   6. Short content — if the content doesn't overflow the container
    //      (no scrollbar), scrollToBottom is a no-op. This avoids a
    //      visual flash when the model just started replying with a
    //      short first chunk.
    //
    //   - `shouldFollow`      — whether auto-scroll is active
    //   - `lastScrollTop`     — previous scrollTop for direction detection
    //   - `prevLastUserMsgId` — tracks when a new user message appears
    //   - `prevCatchingUp`    — tracks the catchingUp → ready transition
    // ─────────────────────────────────────────────────────────────────────
    //
    // 日本語
    // ── スクロール追従の状態 ──
    // スクロールの挙動は次の 6 つのルールに従う:
    //   1. 既定は最下部追従 — ユーザーが最下部を見ている間は、新しい内容（ストリーミングの
    //      トークン、ツールカードの展開、承認カードの出現、あらゆる高さ変化）があっても
    //      表示位置を最新出力に固定し続ける。
    //   2. 上スクロールで追従を一時停止 — ユーザーが上へスクロールしたら、履歴を読みたいと
    //      みなして自動スクロールを止める。モデルがストリーミング中でも表示位置は動かさない。
    //   3. 最下部へ戻ると再開 — ユーザーが最下部付近（FOLLOW_BOTTOM_THRESHOLD_PX 以内）まで
    //      スクロールして戻ると追従モードが再び有効になり、新しい内容に張り付くようになる。
    //   4. 新規メッセージで追従をリセット — ユーザーがメッセージを送信した後は追従モードを
    //      強制的にオンにし、モデルの返答が自然にスクロールインするようにする。
    //   5. セッション復元/再接続 — 履歴リプレイ中（`catchingUp === true`）は、高速に再生される
    //      トランスクリプトとせめぎ合わないよう自動スクロールをすべて抑止する。リプレイ完了
    //      （`catchingUp` が偽になる）後は、ユーザーが以前の内容を読むために追従を止めていない
    //      限り最下部へスクロールする。
    //   6. 短い内容 — 内容がコンテナからあふれない（スクロールバーが無い）場合、
    //      scrollToBottom は何もしない。モデルが短い最初のチャンクで返答し始めたときの
    //      画面のちらつきを避けるため。
    //   - `shouldFollow`      — 自動スクロールが有効かどうか
    //   - `lastScrollTop`     — スクロール方向判定のための前回の scrollTop
    //   - `prevLastUserMsgId` — 新しいユーザーメッセージの出現を追跡する
    //   - `prevCatchingUp`    — catchingUp → 準備完了 への遷移を追跡する

    const hasTailContent = tailContent !== undefined && tailContent !== null;
    const showLoadingSkeleton = Boolean(loadingTranscript);
    const hasHeader = !!welcomeHeader;
    const headerOffset = hasHeader ? 1 : 0;
    const tailContentIndex = headerOffset + visibleItems.length;
    const totalCount = tailContentIndex + (hasTailContent ? 1 : 0);
    const uncollapsedTotalCount =
      headerOffset + displayItems.length + (hasTailContent ? 1 : 0);
    const useVirtualScroll = shouldUseVirtualScroll(
      uncollapsedTotalCount,
      virtualScrollThreshold,
    );
    const getScrollElement = useCallback((): HTMLElement | null => {
      return containerRef.current;
    }, []);

    const recheckFollowFromScrollGeometry = useCallback(() => {
      const el = containerRef.current;
      if (!el) return;
      const distanceFromBottom =
        el.scrollHeight - el.scrollTop - el.clientHeight;
      const isNearBottom = distanceFromBottom < FOLLOW_BOTTOM_THRESHOLD_PX;
      followPausedByUserRef.current = !isNearBottom;
      setShouldFollow(isNearBottom);
      scheduleScrollOverflowReport();
    }, [scheduleScrollOverflowReport, setShouldFollow]);

    const markUserScrollIntent = useCallback(() => {
      userScrollIntentUntil.current = Date.now() + 1000;
    }, []);

    const cancelTranscriptReloadTimer = useCallback(() => {
      if (reloadTranscriptTimer.current !== undefined) {
        window.clearTimeout(reloadTranscriptTimer.current);
        reloadTranscriptTimer.current = undefined;
      }
    }, []);

    const cancelTranscriptReload = useCallback(() => {
      cancelTranscriptReloadTimer();
      reloadTranscriptAbort.current?.abort();
      reloadTranscriptAbort.current = undefined;
    }, [cancelTranscriptReloadTimer]);

    const scheduleTranscriptReload = useCallback(() => {
      cancelTranscriptReloadTimer();
      const baseline = transcriptReloadBaseline.current;
      if (baseline) {
        const lastEventId = transcriptActivity?.getSnapshot().lastEventId;
        if (lastEventId === baseline.lastEventId) return;
        transcriptReloadBaseline.current = undefined;
      }
      if (
        !onReloadTranscript ||
        reloadTranscriptAbort.current !== undefined ||
        followPausedByUserRef.current ||
        transcriptReloadPausedRef.current ||
        transcriptBlockCountRef.current <= WEB_SHELL_TRANSCRIPT_RELOAD_BLOCKS
      ) {
        return;
      }
      reloadTranscriptTimer.current = window.setTimeout(() => {
        reloadTranscriptTimer.current = undefined;
        if (
          transcriptReloadPausedRef.current ||
          followPausedByUserRef.current ||
          transcriptBlockCountRef.current <= WEB_SHELL_TRANSCRIPT_RELOAD_BLOCKS
        ) {
          return;
        }
        const el = containerRef.current;
        if (!el) return;
        const distanceFromBottom =
          el.scrollHeight - el.scrollTop - el.clientHeight;
        if (distanceFromBottom >= FOLLOW_BOTTOM_THRESHOLD_PX) return;
        const controller = new AbortController();
        reloadTranscriptAbort.current = controller;
        void onReloadTranscript(controller.signal)
          .then(() => {
            if (controller.signal.aborted) return;
            const snapshot = transcriptActivity?.getSnapshot();
            transcriptReloadBaseline.current = {
              ...(snapshot?.lastEventId !== undefined
                ? { lastEventId: snapshot.lastEventId }
                : {}),
            };
          })
          .catch((error: unknown) => {
            if (!(error instanceof Error && error.name === 'AbortError')) {
              console.warn('[MessageList] transcript reload failed:', error);
            }
          })
          .finally(() => {
            if (reloadTranscriptAbort.current === controller) {
              reloadTranscriptAbort.current = undefined;
            }
          });
      }, RELOAD_TRANSCRIPT_DELAY_MS);
    }, [cancelTranscriptReloadTimer, onReloadTranscript, transcriptActivity]);

    useEffect(() => {
      transcriptReloadBaseline.current = undefined;
    }, [transcriptActivity]);

    useEffect(() => {
      if (!transcriptActivity) return cancelTranscriptReload;
      let lastEventId = transcriptActivity.getSnapshot().lastEventId;
      const unsubscribe = transcriptActivity.subscribe(() => {
        const nextLastEventId = transcriptActivity.getSnapshot().lastEventId;
        if (nextLastEventId === lastEventId) return;
        lastEventId = nextLastEventId;
        scheduleTranscriptReload();
      });
      return () => {
        unsubscribe();
        cancelTranscriptReload();
      };
    }, [transcriptActivity, scheduleTranscriptReload, cancelTranscriptReload]);

    useEffect(() => {
      if (transcriptReloadPaused) {
        cancelTranscriptReload();
        return;
      }
      scheduleTranscriptReload();
    }, [
      cancelTranscriptReload,
      transcriptReloadPaused,
      scheduleTranscriptReload,
      transcriptBlockCount,
    ]);

    const scheduleFollowRecheck = useCallback(() => {
      pendingFollowRecheck.current = true;
      if (pendingFollowRecheckFrame.current !== undefined) {
        window.cancelAnimationFrame(pendingFollowRecheckFrame.current);
      }
      pendingFollowRecheckFrame.current = window.requestAnimationFrame(() => {
        pendingFollowRecheck.current = false;
        pendingFollowRecheckFrame.current = undefined;
        recheckFollowFromScrollGeometry();
      });
    }, [recheckFollowFromScrollGeometry]);

    useEffect(
      () => () => {
        if (pendingFollowRecheckFrame.current !== undefined) {
          window.cancelAnimationFrame(pendingFollowRecheckFrame.current);
        }
        if (pendingOverflowFrame.current !== undefined) {
          window.cancelAnimationFrame(pendingOverflowFrame.current);
        }
        if (olderHistoryAnchorFrame.current !== undefined) {
          window.cancelAnimationFrame(olderHistoryAnchorFrame.current);
        }
        if (olderHistoryAnchorWaitFrame.current !== undefined) {
          window.cancelAnimationFrame(olderHistoryAnchorWaitFrame.current);
        }
        if (olderHistoryTopCheckFrame.current !== undefined) {
          window.cancelAnimationFrame(olderHistoryTopCheckFrame.current);
        }
        cancelTranscriptReload();
        if (transcriptBottomScrollFrame.current !== undefined) {
          window.cancelAnimationFrame(transcriptBottomScrollFrame.current);
        }
        if (transcriptBottomScrollSettleFrame.current !== undefined) {
          window.cancelAnimationFrame(
            transcriptBottomScrollSettleFrame.current,
          );
        }
      },
      [cancelTranscriptReload],
    );

    const handleToggleCollapse = useCallback(
      (turnId: string, nextExpanded: boolean) => {
        // Expanding/collapsing a turn is an explicit reading action. Pause
        // follow so streaming output does not yank the viewport back to the
        // tail while the user is inspecting history.
        // ターンの展開/折りたたみは明示的な「読む」操作。ユーザーが履歴を見ている間に
        // ストリーミング出力が表示位置を末尾へ引き戻さないよう、追従を一時停止する。
        const el = containerRef.current;
        // If there is no scrollbar yet, there is no meaningful "not at
        // bottom" state to report. The toggle may create overflow though, so
        // re-check after the expanded/collapsed rows have been laid out.
        // まだスクロールバーが無ければ「最下部にいない」という状態に意味は無い。ただし
        // トグルによってあふれが生じうるので、展開/折りたたみ後の行のレイアウト後に再確認する。
        if (!el || el.scrollHeight > el.clientHeight + 1) {
          followPausedByUserRef.current = true;
          setShouldFollow(false);
        }
        scheduleFollowRecheck();
        if (turnLayoutAnimationTimer.current !== undefined) {
          window.clearTimeout(turnLayoutAnimationTimer.current);
        }
        turnLayoutRowTops.current.clear();
        containerRef.current
          ?.querySelectorAll<HTMLElement>('[data-message-row-key]')
          .forEach((row) => {
            const key = row.dataset.messageRowKey;
            if (key) {
              turnLayoutRowTops.current.set(
                key,
                row.getBoundingClientRect().top,
              );
            }
          });
        turnLayoutTransitionStarted.current = true;
        startTurnLayoutTransition(() => {
          // An explicit toggle is the user's own decision: it wins over the
          // pagination keep-open and returns the turn to normal collapse
          // semantics.
          // 明示的なトグルはユーザー自身の判断なので、ページングによる展開維持より優先し、
          // そのターンを通常の折りたたみルールに戻す。
          // 【補足】startTurnLayoutTransition（useTransition）で囲むと、この state 更新は
          // 低優先度として扱われ、重い再描画中も UI の応答性が保たれる。
          setPaginatedExpandedTurns((prev) => {
            if (!prev.has(turnId)) return prev;
            const next = new Set(prev);
            next.delete(turnId);
            return next;
          });
          setCollapseOverrides((prev) => {
            const next = new Map(prev);
            next.set(turnId, nextExpanded);
            return next;
          });
        });
      },
      [scheduleFollowRecheck, setShouldFollow],
    );

    useLayoutEffect(() => {
      if (turnLayoutPending || !turnLayoutTransitionStarted.current) return;
      turnLayoutTransitionStarted.current = false;
      for (const animation of turnLayoutAnimations.current) {
        animation.cancel();
      }
      turnLayoutAnimations.current = [];
      const reduceMotion =
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (!reduceMotion) {
        containerRef.current
          ?.querySelectorAll<HTMLElement>('[data-message-row-key]')
          .forEach((row) => {
            if (typeof row.animate !== 'function') return;
            const key = row.dataset.messageRowKey;
            const previousTop = key
              ? turnLayoutRowTops.current.get(key)
              : undefined;
            if (previousTop === undefined) {
              turnLayoutAnimations.current.push(
                row.animate([{ opacity: 0 }, { opacity: 1 }], {
                  duration: TURN_LAYOUT_ANIMATION_MS,
                  easing: 'ease-out',
                }),
              );
              return;
            }
            const delta = previousTop - row.getBoundingClientRect().top;
            if (Math.abs(delta) < 1) return;
            turnLayoutAnimations.current.push(
              row.animate(
                [{ translate: `0 ${delta}px` }, { translate: '0 0' }],
                {
                  duration: TURN_LAYOUT_ANIMATION_MS,
                  easing: 'ease-out',
                },
              ),
            );
          });
      }
      turnLayoutRowTops.current.clear();
      turnLayoutAnimationTimer.current = window.setTimeout(
        () => {
          turnLayoutAnimationTimer.current = undefined;
          scheduleFollowRecheck();
        },
        reduceMotion ? 0 : TURN_LAYOUT_ANIMATION_MS,
      );
    }, [scheduleFollowRecheck, turnLayoutPending]);

    useEffect(
      () => () => {
        if (turnLayoutAnimationTimer.current !== undefined) {
          window.clearTimeout(turnLayoutAnimationTimer.current);
        }
        for (const animation of turnLayoutAnimations.current) {
          animation.cancel();
        }
        turnLayoutAnimations.current = [];
      },
      [],
    );

    const handleDisclosureClickCapture = useCallback(
      (event: ReactMouseEvent<HTMLDivElement>) => {
        const target = event.target;
        if (!(target instanceof HTMLElement)) return;
        if (!target.closest('[aria-expanded], summary')) return;
        followPausedByUserRef.current = true;
        setShouldFollow(false);
        scheduleFollowRecheck();
      },
      [scheduleFollowRecheck, setShouldFollow],
    );

    const getItemKey = useCallback(
      (index: number) => {
        if (hasHeader && index === HEADER_INDEX) return 'slot:header';
        if (hasTailContent && index === tailContentIndex) {
          return `slot:tail:${tailKey}`;
        }
        const item = virtualizerItems[index - headerOffset];
        return item ? getDisplayItemVirtualKey(item) : `slot:row:${index}`;
      },
      [
        hasHeader,
        hasTailContent,
        tailContentIndex,
        tailKey,
        virtualizerItems,
        headerOffset,
      ],
    );
    const estimateItemSize = useCallback(
      (index: number) => {
        if (hasHeader && index === HEADER_INDEX) return ESTIMATE_HEADER;
        if (hasTailContent && index === tailContentIndex) return ESTIMATE_TAIL;
        const item = virtualizerItems[index - headerOffset];
        if (item?.type === 'turn_collapse') return ESTIMATE_TURN_COLLAPSE;
        return ESTIMATE_MESSAGE;
      },
      [
        hasHeader,
        hasTailContent,
        headerOffset,
        tailContentIndex,
        virtualizerItems,
      ],
    );

    const releaseScrollCooldown = useCallback(
      (generation: number) => {
        if (scrollCooldownCount.current !== generation) return;
        scrollCooldown.current = false;
        if (!pendingBottomFollowAfterCooldown.current) return;
        pendingBottomFollowAfterCooldown.current = false;
        if (
          catchingUpRef.current ||
          followPausedByUserRef.current ||
          frozenViewportRef.current
        ) {
          return;
        }
        const el = getScrollElement();
        if (!el) return;
        const height = el.scrollHeight;
        const bottom = height - el.clientHeight;
        if (bottom <= 0) return;
        lastScrollTop.current = bottom;
        if (Math.abs(el.scrollTop - bottom) <= 1) return;
        setShouldFollow(true);
        el.scrollTop = height;
        scheduleScrollOverflowReport();
        reportCanScrollToBottom();
      },
      [
        getScrollElement,
        reportCanScrollToBottom,
        scheduleScrollOverflowReport,
        setShouldFollow,
      ],
    );

    // Rule 6: skip if content doesn't overflow (no scrollbar).
    // ルール 6: 内容があふれていない（スクロールバーが無い）なら何もしない。
    const scrollToBottom = useCallback(
      (behavior: ScrollBehavior = 'auto') => {
        if (frozenViewportRef.current) return;
        const el = getScrollElement();
        if (!el) return;
        const scrollHeight = el.scrollHeight;
        const bottom = scrollHeight - el.clientHeight;
        if (bottom <= 0) return;
        if (behavior === 'auto' && Math.abs(el.scrollTop - bottom) <= 1) {
          lastScrollTop.current = bottom;
          return;
        }
        pendingBottomFollowAfterCooldown.current = false;
        scrollCooldownCount.current += 1;
        const gen = scrollCooldownCount.current;
        scrollCooldown.current = true;
        if (behavior === 'smooth') {
          el.scrollTo({ top: scrollHeight, behavior });
        } else {
          el.scrollTop = scrollHeight;
        }
        scheduleScrollOverflowReport();
        lastScrollTop.current = bottom;
        reportCanScrollToBottom();
        const releaseCooldown = () => releaseScrollCooldown(gen);
        if (behavior === 'smooth') {
          setTimeout(releaseCooldown, 350);
        } else {
          requestAnimationFrame(releaseCooldown);
        }
      },
      [
        getScrollElement,
        releaseScrollCooldown,
        reportCanScrollToBottom,
        scheduleScrollOverflowReport,
      ],
    );

    const resumeBottomFollow = useCallback(
      (behavior: ScrollBehavior = 'smooth') => {
        followPausedByUserRef.current = false;
        setShouldFollow(true);
        scrollToBottom(behavior);
      },
      [scrollToBottom, setShouldFollow],
    );

    const virtualizer = useVirtualizer({
      count: totalCount,
      enabled: useVirtualScroll,
      getScrollElement,
      getItemKey,
      estimateSize: estimateItemSize,
      measureElement: (element, entry, instance) => {
        if (
          entry ||
          !shouldFollow.current ||
          restoringOlderHistoryRef.current ||
          frozenViewportRef.current ||
          !element.ownerDocument.defaultView?.ResizeObserver
        ) {
          return measureVirtualElement(element, entry, instance);
        }
        // When following the tail, let the observer measure newly mounted
        // rows after layout instead of reading each height during commit.
        // 末尾追従中は、コミット中に各行の高さを読む（強制レイアウトが発生する）代わりに、
        // 新しくマウントされた行の計測をレイアウト後の ResizeObserver に任せる。
        // ここではキャッシュ済みサイズか見積もり値を返す。
        const index = instance.indexFromElement(element);
        return (
          instance.itemSizeCache.get(getItemKey(index)) ??
          estimateItemSize(index)
        );
      },
      overscan,
      anchorTo: 'end',
      useFlushSync: false,
      useAnimationFrameWithResizeObserver: true,
      directDomUpdates: true,
    });
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (
      item,
      _delta,
      instance,
    ) =>
      shouldAdjustVirtualScrollPosition(
        item.end,
        containerRef.current?.scrollTop ?? instance.scrollOffset ?? 0,
      );
    const measureVirtualRow = useCallback(
      (node: HTMLDivElement | null) => {
        virtualizer.measureElement(node);
        if (!node || !restoringOlderHistoryRef.current) return;
        const index = Number(node.dataset.index);
        if (
          Number.isFinite(index) &&
          !virtualizer.itemSizeCache.has(getItemKey(index))
        ) {
          virtualizer.resizeItem(index, node.offsetHeight);
        }
      },
      [getItemKey, virtualizer],
    );
    useLayoutEffect(() => {
      if (!olderHistoryAnchor) return;
      const current = containerRef.current;
      if (
        olderHistoryAnchor.rowKey &&
        !hasVisibleRowKey(olderHistoryAnchor.rowKey)
      ) {
        // The anchor row can vanish because its turn collapsed while the page
        // was loading (a turn completed by pagination). Re-expand that turn so
        // the anchor can be restored instead of dropping the reader's position.
        // ページ読み込み中にそのターンが折りたたまれる（ページングでターンが完成した）と、
        // アンカー行が消えることがある。読者の位置を失う代わりに、そのターンを再展開して
        // アンカーを復元できるようにする。
        const anchorTurnId = turnIdOfMessageRow(
          rawMessagesRef.current,
          olderHistoryAnchor.rowKey,
        );
        if (
          anchorTurnId !== undefined &&
          isTurnCollapsedInVisibleItems(visibleItems, anchorTurnId)
        ) {
          // Re-expanding only helps when it can actually take effect: an
          // explicit user collapse override wins over the keep-open, and a
          // turn already marked keep-open yet still hidden cannot be helped.
          // Fall through and drop the anchor in those cases, or pagination
          // state stays pinned in-flight forever (every later load bails at
          // the in-flight guard).
          // 再展開が役立つのは実際に効果がある場合だけ: ユーザーの明示的な折りたたみ上書きは
          // 展開維持より優先され、既に展開維持の印があるのに隠れているターンは救えない。
          // その場合はフォールスルーしてアンカーを破棄する。さもないとページング状態が
          // 「読み込み中」に固定されたままになる（以降の読み込みはすべて読み込み中ガードで中断される）。
          if (
            collapseOverrides.get(anchorTurnId) !== false &&
            !paginatedExpandedTurns.has(anchorTurnId)
          ) {
            setPaginatedExpandedTurns((prev) =>
              prev.has(anchorTurnId) ? prev : new Set(prev).add(anchorTurnId),
            );
            // A page extending the turn's aggregated run re-keys the captured
            // row, so anchor on the turn's user row instead: the re-expanded
            // turn always renders it, and the restore path then adjusts the
            // scroll position rather than dropping the anchor.
            // ターンの集約 run を延長するページは、記録した行のキーを変えてしまうので、代わりに
            // ターンのユーザー行をアンカーにする: 再展開されたターンは必ずそれを描画し、
            // 復元処理はアンカーを破棄せずスクロール位置を調整できる。
            setOlderHistoryAnchor((anchor) =>
              anchor ? { ...anchor, rowKey: `msg:${anchorTurnId}` } : anchor,
            );
            return;
          }
        }
        if (
          olderHistoryAnchor.generation === olderHistoryLoadGeneration.current
        ) {
          olderHistoryLoadGeneration.current += 1;
        }
        olderHistoryLoadInFlight.current = false;
        pendingOlderHistoryTopLoad.current = undefined;
        setSuppressOlderHistoryLoadingStatus(false);
        setOlderHistoryAnchor(null);
        return;
      }
      if (!olderHistoryAnchor.settled) return;
      if (!current) {
        olderHistoryLoadInFlight.current = false;
        setOlderHistoryAnchor(null);
        return;
      }
      const unchanged = olderHistoryAnchor.virtual
        ? mergedMessages.length === olderHistoryAnchor.messageCount
        : current.scrollHeight === olderHistoryAnchor.scrollHeight;
      if (unchanged) {
        olderHistoryLoadInFlight.current = false;
        if (olderHistoryAnchorFrame.current !== undefined) return;
        // The loader can resolve before the parent commits prepended messages.
        // Keep the anchor through a bounded frame grace instead of clearing it
        // after one busy frame.
        // ローダーは、親が先頭に追加されたメッセージをコミットする前に完了することがある。
        // 忙しい 1 フレームでアンカーを消すのではなく、上限付きのフレーム数だけ保持して待つ。
        let remainingFrames = OLDER_HISTORY_ANCHOR_WAIT_FRAMES;
        const waitForPrepend = () => {
          olderHistoryAnchorFrame.current = undefined;
          if (
            olderHistoryAnchor.generation !== olderHistoryLoadGeneration.current
          ) {
            return;
          }
          if (
            mergedMessageCountRef.current !== olderHistoryAnchor.messageCount
          ) {
            return;
          }
          remainingFrames -= 1;
          if (remainingFrames > 0) {
            olderHistoryAnchorFrame.current =
              requestAnimationFrame(waitForPrepend);
            return;
          }
          setOlderHistoryAnchor((anchor) =>
            anchor === olderHistoryAnchor ? null : anchor,
          );
        };
        olderHistoryAnchorFrame.current = requestAnimationFrame(waitForPrepend);
        return;
      }
      if (olderHistoryAnchorFrame.current !== undefined) {
        cancelAnimationFrame(olderHistoryAnchorFrame.current);
        olderHistoryAnchorFrame.current = undefined;
      }
      olderHistoryAnchorFrame.current = requestAnimationFrame(() => {
        olderHistoryAnchorFrame.current = undefined;
        if (
          olderHistoryAnchor.generation !== olderHistoryLoadGeneration.current
        ) {
          return;
        }
        if (
          olderHistoryAnchor.rowKey &&
          !hasVisibleRowKey(olderHistoryAnchor.rowKey)
        ) {
          olderHistoryLoadInFlight.current = false;
          setOlderHistoryAnchor(null);
          return;
        }
        const anchorRow = olderHistoryAnchor.rowKey
          ? Array.from(
              current.querySelectorAll<HTMLElement>('[data-message-row-key]'),
            ).find(
              (row) => row.dataset.messageRowKey === olderHistoryAnchor.rowKey,
            )
          : undefined;
        if (anchorRow && olderHistoryAnchor.rowTop !== undefined) {
          current.scrollTop +=
            anchorRow.getBoundingClientRect().top - olderHistoryAnchor.rowTop;
        } else {
          current.scrollTop =
            olderHistoryAnchor.scrollTop +
            Math.max(0, current.scrollHeight - olderHistoryAnchor.scrollHeight);
        }
        olderHistoryLoadInFlight.current = false;
        setOlderHistoryAnchor(null);
      });
    }, [
      hasVisibleRowKey,
      mergedMessages.length,
      olderHistoryAnchor,
      visibleItems,
      collapseOverrides,
      paginatedExpandedTurns,
    ]);
    const virtualItems = virtualizer.getVirtualItems();
    const totalVirtualSize = virtualizer.getTotalSize();
    const sessionTimelineRangeState = useRef<{
      entryIndexById: ReadonlyMap<string, number>;
      headerOffset: number;
      isVisible: boolean;
      turnIdByDisplayIndex: readonly (string | null)[];
      visibleItems: readonly DisplayItem[];
    }>({
      entryIndexById: new Map(),
      headerOffset: 0,
      isVisible: false,
      turnIdByDisplayIndex: [],
      visibleItems: [],
    });
    sessionTimelineRangeState.current = {
      entryIndexById: sessionTimelineEntryIndexById,
      headerOffset,
      isVisible: isSessionTimelineVisible,
      turnIdByDisplayIndex: visibleTurnIdByDisplayIndex,
      visibleItems,
    };

    const updateSessionTimelineRange = useCallback(() => {
      const el = getScrollElement();
      const state = sessionTimelineRangeState.current;
      if (!el || !state.isVisible || state.entryIndexById.size === 0) {
        setSessionTimelineRange((prev) => (prev === null ? prev : null));
        return;
      }

      const viewportRect = el.getBoundingClientRect();
      const viewportTop = viewportRect.top;
      const viewportBottom = viewportRect.bottom;
      const viewportCenter = viewportTop + (viewportBottom - viewportTop) / 2;
      const visibleItemIndexes: number[] = [];
      let currentItemIndex: number | null = null;
      let closestDistance = Number.POSITIVE_INFINITY;

      el.querySelectorAll<HTMLElement>('[data-index]').forEach((row) => {
        const rawIndex = row.dataset.index;
        if (rawIndex === undefined) return;
        const rowIndex = Number(rawIndex);
        if (!Number.isFinite(rowIndex)) return;
        const visibleItemIndex = rowIndex - state.headerOffset;
        if (
          visibleItemIndex < 0 ||
          visibleItemIndex >= state.visibleItems.length
        ) {
          return;
        }

        const rowRect = row.getBoundingClientRect();
        if (rowRect.bottom < viewportTop || rowRect.top > viewportBottom) {
          return;
        }

        visibleItemIndexes.push(visibleItemIndex);
        const rowCenter = rowRect.top + (rowRect.bottom - rowRect.top) / 2;
        const distance = Math.abs(rowCenter - viewportCenter);
        if (distance < closestDistance) {
          closestDistance = distance;
          currentItemIndex = visibleItemIndex;
        }
      });

      const next = getSessionTimelineRangeForIndexes(
        state.visibleItems,
        visibleItemIndexes,
        state.entryIndexById,
        currentItemIndex,
        state.turnIdByDisplayIndex,
      );
      setSessionTimelineRange((prev) => {
        if (
          prev?.startIndex === next?.startIndex &&
          prev?.endIndex === next?.endIndex &&
          prev?.currentIndex === next?.currentIndex
        ) {
          return prev;
        }
        return next;
      });
    }, [getScrollElement]);

    const scheduleSessionTimelineRangeUpdate = useCallback(() => {
      if (sessionTimelineFrame.current !== null) {
        cancelAnimationFrame(sessionTimelineFrame.current);
      }
      sessionTimelineFrame.current = requestAnimationFrame(() => {
        sessionTimelineFrame.current = null;
        updateSessionTimelineRange();
      });
    }, [updateSessionTimelineRange]);

    useEffect(
      () => () => {
        if (locateScrollTimer.current !== null) {
          clearTimeout(locateScrollTimer.current);
          locateScrollTimer.current = null;
        }
        if (sessionTimelineFrame.current !== null) {
          cancelAnimationFrame(sessionTimelineFrame.current);
          sessionTimelineFrame.current = null;
        }
      },
      [],
    );

    useEffect(() => {
      scheduleSessionTimelineRangeUpdate();
    }, [
      scheduleSessionTimelineRangeUpdate,
      totalCount,
      totalVirtualSize,
      useVirtualScroll,
      virtualItems.length,
      isSessionTimelineVisible,
    ]);

    // Imperative scroll-to-message (e.g. the floating TodoPanel's "show in
    // transcript" button) with a brief highlight on the target message.
    // 命令的なメッセージ位置へのスクロール（例: フローティングの TodoPanel の「トランスクリプトで
    // 表示」ボタン）と、対象メッセージの短時間のハイライト（1.6 秒で消える）。
    const [flashTarget, setFlashTarget] = useState<LocateFlashTarget | null>(
      null,
    );
    useEffect(() => {
      if (!flashTarget) return;
      const timer = setTimeout(() => setFlashTarget(null), 1600);
      return () => clearTimeout(timer);
    }, [flashTarget]);

    // Scroll a visible row to center and flash the target message inside it.
    // 表示中の行を中央へスクロールし、その中の対象メッセージをハイライトする。
    const performScrollToRow = useCallback(
      (rowIndex: number, target: LocateFlashTarget) => {
        // Explicit navigation away from the tail — pause follow so the
        // auto-scroll driver doesn't yank the viewport straight back down,
        // and engage the same cooldown scrollToBottom uses so the scroll
        // events this triggers short-circuit handleScroll. Without it, Rule 3
        // (near-bottom → resume follow) would re-enable follow whenever the
        // target sits near the bottom, and the next streaming height change
        // would pull the viewport back to the tail. An instant (non-smooth)
        // scroll keeps that cooldown window short and deterministic.
        // 末尾から離れる明示的なナビゲーション — 自動スクロール処理が表示位置をすぐ下へ
        // 引き戻さないよう追従を一時停止し、scrollToBottom と同じクールダウンを有効にして、
        // これが起こすスクロールイベントで handleScroll が早期リターンするようにする。これが無いと、
        // 対象が最下部付近にあるときルール 3（最下部付近 → 追従再開）が追従を再び有効にし、
        // 次のストリーミングによる高さ変化で表示位置が末尾へ引き戻される。即時（smooth でない）
        // スクロールにすることで、クールダウン期間を短く決定的に保つ。
        // 【補足】scrollCooldownCount は世代番号。古いタイマーが新しいクールダウンを解除しないよう、
        // 解除時に世代が一致するか確認する。
        followPausedByUserRef.current = true;
        setShouldFollow(false);
        scrollCooldownCount.current += 1;
        const gen = scrollCooldownCount.current;
        scrollCooldown.current = true;
        if (useVirtualScroll) {
          if (frozenViewportRef.current) {
            // The viewport restores its own pixel anchor; index reconciliation
            // would keep recentering it after a later user scroll.
            // 固定ビューポートは自前でピクセル位置のアンカーを復元する。インデックスによる
            // 位置合わせ（scrollToIndex）だと、後でユーザーがスクロールしても中央へ戻し続けてしまう。
            const offset = virtualizer.getOffsetForIndex(rowIndex, 'center');
            if (offset && containerRef.current)
              containerRef.current.scrollTop = offset[0];
          } else {
            virtualizer.scrollToIndex(rowIndex, { align: 'center' });
          }
        } else {
          containerRef.current
            ?.querySelector(`[data-index="${rowIndex}"]`)
            ?.scrollIntoView({ block: 'center' });
        }
        // Release once the scroll has settled (the virtualizer may re-scroll
        // a frame or two later after measuring the target row).
        // スクロールが落ち着いたらクールダウンを解除する（仮想リストは対象行を計測した後、
        // 1〜2 フレーム遅れて再スクロールすることがある）。
        if (locateScrollTimer.current !== null) {
          clearTimeout(locateScrollTimer.current);
        }
        locateScrollTimer.current = setTimeout(() => {
          locateScrollTimer.current = null;
          if (scrollCooldownCount.current === gen) {
            releaseScrollCooldown(gen);
            scheduleSessionTimelineRangeUpdate();
            scheduleScrollOverflowReport();
          }
        }, 150);
        setFlashTarget(null);
        requestAnimationFrame(() => setFlashTarget(target));
      },
      [
        useVirtualScroll,
        virtualizer,
        setShouldFollow,
        releaseScrollCooldown,
        scheduleSessionTimelineRangeUpdate,
        scheduleScrollOverflowReport,
      ],
    );

    const scrollToMessageState = useRef<{
      visibleItems: readonly DisplayItem[];
      displayItems: readonly DisplayItem[];
      headerOffset: number;
      performScrollToRow: (rowIndex: number, target: LocateFlashTarget) => void;
    }>({
      visibleItems: [],
      displayItems: [],
      headerOffset: 0,
      performScrollToRow: () => {},
    });
    scrollToMessageState.current = {
      visibleItems,
      displayItems,
      headerOffset,
      performScrollToRow,
    };

    // A scroll target that currently sits inside a collapsed turn: expand the
    // turn, then finish the scroll once its rows materialize in `visibleItems`.
    // 現在折りたたまれたターンの中にあるスクロール対象: まずターンを展開し、その行が
    // `visibleItems` に現れてからスクロールを完了する。
    const pendingScrollRef = useRef<LocateFlashTarget | null>(null);

    const scrollToMessage = useCallback(
      (messageId: string, callId?: string): boolean => {
        const { visibleItems, displayItems, headerOffset, performScrollToRow } =
          scrollToMessageState.current;
        const visibleIndex = findDisplayItemIndex(
          visibleItems,
          messageId,
          callId,
        );
        if (visibleIndex >= 0) {
          pendingScrollRef.current = null;
          performScrollToRow(visibleIndex + headerOffset, {
            messageId,
            callId,
          });
          return true;
        }
        // Not on screen — it may be folded inside a collapsed turn. Locate it
        // in the full list, expand that turn, and defer the scroll.
        // 画面に無い — 折りたたまれたターンの中かもしれない。完全なリストで探し、そのターンを
        // 展開して、スクロールは後回しにする（下の useEffect で実行）。
        const fullIndex = findDisplayItemIndex(displayItems, messageId, callId);
        if (fullIndex < 0) return false;
        const turnId = findTurnIdForIndex(displayItems, fullIndex);
        if (!turnId) return false;
        pendingScrollRef.current = { messageId, callId };
        setCollapseOverrides((prev) => {
          if (prev.get(turnId) === true) return prev;
          const next = new Map(prev);
          next.set(turnId, true);
          return next;
        });
        return true;
      },
      [],
    );

    // 【補足】親が ref.current.scrollToMessage(...) のように呼べるよう公開する。
    // 省略可能な scrollToSearchHit はここでは公開せず、DaemonTranscriptViewport.tsx が
    // 自身の ref ハンドルで追加している。
    useImperativeHandle(
      ref,
      () => ({ scrollToMessage, scrollToBottom: resumeBottomFollow }),
      [scrollToMessage, resumeBottomFollow],
    );

    // Flush a deferred scroll once the expanded turn's rows are visible.
    // 展開したターンの行が見えるようになったら、後回しにしたスクロールを実行する。
    useEffect(() => {
      const pending = pendingScrollRef.current;
      if (!pending) return;
      const idx = findDisplayItemIndex(
        visibleItems,
        pending.messageId,
        pending.callId,
      );
      if (idx < 0) return;
      pendingScrollRef.current = null;
      performScrollToRow(idx + headerOffset, pending);
    }, [visibleItems, headerOffset, performScrollToRow]);

    const loadOlderHistory = useCallback(
      async (allowRetry = false, force = false) => {
        const el = containerRef.current;
        if (
          !el ||
          !onLoadOlderHistory ||
          loadingOlderHistory ||
          olderHistoryLoadInFlight.current ||
          (historyPaginationError && !force) ||
          (olderHistoryRetryBlocked.current && !allowRetry)
        ) {
          return;
        }
        olderHistoryRetryBlocked.current = false;
        olderHistoryLoadInFlight.current = true;
        const generation = ++olderHistoryLoadGeneration.current;
        if (olderHistoryAnchorFrame.current !== undefined) {
          cancelAnimationFrame(olderHistoryAnchorFrame.current);
          olderHistoryAnchorFrame.current = undefined;
        }
        setSuppressOlderHistoryLoadingStatus(!force);
        let virtualAnchor:
          | {
              rowKey: string;
              rowTop: number;
            }
          | undefined;
        if (useVirtualScroll) {
          const firstMessageKey = String(getItemKey(headerOffset));
          let remainingFrames = OLDER_HISTORY_ANCHOR_WAIT_FRAMES;
          virtualAnchor = await new Promise<
            | {
                rowKey: string;
                rowTop: number;
              }
            | undefined
          >((resolve) => {
            const waitForTopRange = () => {
              olderHistoryAnchorWaitFrame.current = undefined;
              if (
                generation !== olderHistoryLoadGeneration.current ||
                containerRef.current !== el ||
                !hasVisibleRowKey(firstMessageKey) ||
                remainingFrames-- <= 0
              ) {
                resolve(undefined);
                return;
              }
              const firstMessageRow = Array.from(
                el.querySelectorAll<HTMLElement>('[data-message-row-key]'),
              ).find((row) => row.dataset.messageRowKey === firstMessageKey);
              if (firstMessageRow) {
                resolve({
                  rowKey: firstMessageKey,
                  rowTop: firstMessageRow.getBoundingClientRect().top,
                });
              } else {
                olderHistoryAnchorWaitFrame.current =
                  requestAnimationFrame(waitForTopRange);
              }
            };
            olderHistoryAnchorWaitFrame.current =
              requestAnimationFrame(waitForTopRange);
          });
          if (!virtualAnchor) {
            if (generation === olderHistoryLoadGeneration.current) {
              olderHistoryLoadInFlight.current = false;
              pendingOlderHistoryTopLoad.current = undefined;
              setSuppressOlderHistoryLoadingStatus(false);
            }
            return;
          }
        }
        const previousHeight = el.scrollHeight;
        const previousTop = el.scrollTop;
        const viewportTop = el.getBoundingClientRect().top;
        const anchorRow = virtualAnchor
          ? undefined
          : Array.from(
              el.querySelectorAll<HTMLElement>('[data-message-row-key]'),
            ).find((row) => {
              const key = row.dataset.messageRowKey;
              return (
                key !== undefined &&
                key.startsWith('msg:') &&
                row.getBoundingClientRect().bottom > viewportTop
              );
            });
        followPausedByUserRef.current = true;
        setOlderHistoryAnchor({
          scrollHeight: previousHeight,
          scrollTop: previousTop,
          messageCount: mergedMessages.length,
          virtual: useVirtualScroll,
          settled: false,
          generation,
          ...(virtualAnchor ??
            (anchorRow
              ? {
                  rowKey: anchorRow.dataset.messageRowKey,
                  rowTop: anchorRow.getBoundingClientRect().top,
                }
              : {})),
        });
        try {
          // Remember which messages were on screen before the page arrives so
          // a turn the daemon split across pages (tail shown first, head
          // completing later) can be detected and kept expanded.
          // ページが届く前に画面上にあったメッセージを記録しておく。これで daemon がページを
          // またいで分割したターン（末尾が先に表示され、先頭が後から補完される）を検出し、
          // 展開したまま保てる。
          pendingPaginationTurnCompares.current.set(generation, {
            ids: new Set(rawMessagesRef.current.map((message) => message.id)),
            resolved: false,
          });
          await onLoadOlderHistory(force ? { force: true } : undefined);
          // The snapshot belongs to this load regardless of anchor state: a
          // superseding anchor drop bumps the generation mid-flight and would
          // otherwise orphan the entry unresolved at the FIFO head, wedging
          // every later split-turn detection.
          // スナップショットはアンカーの状態にかかわらずこの読み込みのもの: 後続のアンカー破棄が
          // 途中で世代番号を進めると、さもなくばエントリが未解決のまま FIFO の先頭に取り残され、
          // 以降の分割ターン検出がすべて詰まってしまう。
          const compare = pendingPaginationTurnCompares.current.get(generation);
          if (compare) compare.resolved = true;
          if (generation === olderHistoryLoadGeneration.current) {
            setOlderHistoryAnchor((anchor) =>
              anchor?.generation === generation
                ? { ...anchor, settled: true }
                : anchor,
            );
          }
        } catch {
          // A failed load commits no page, so its snapshot is always safe to
          // drop, including when the load was superseded mid-flight.
          // 失敗した読み込みはページをコミットしないので、そのスナップショットは常に安全に
          // 破棄できる（読み込みが途中で別の読み込みに置き換えられた場合も含む）。
          pendingPaginationTurnCompares.current.delete(generation);
          if (generation === olderHistoryLoadGeneration.current) {
            olderHistoryRetryBlocked.current = true;
            olderHistoryLoadInFlight.current = false;
            setOlderHistoryAnchor(null);
          }
        } finally {
          if (generation === olderHistoryLoadGeneration.current) {
            setSuppressOlderHistoryLoadingStatus(false);
          }
        }
      },
      [
        loadingOlderHistory,
        onLoadOlderHistory,
        historyPaginationError,
        getItemKey,
        hasVisibleRowKey,
        headerOffset,
        mergedMessages.length,
        useVirtualScroll,
      ],
    );

    const retryOlderHistory = useCallback(() => {
      void loadOlderHistory(true, true);
    }, [loadOlderHistory]);

    // After a pagination page commits, mark turns whose user prompt just
    // arrived while their tail was already on screen (the daemon split the
    // turn across pages). `applyTurnCollapse` keeps those expanded so the
    // content the user is reading never silently collapses.
    // ページングのページがコミットされた後、末尾が既に画面にある状態でユーザープロンプトが
    // 今届いたターン（daemon がターンをページ間で分割した）に印を付ける。`applyTurnCollapse` は
    // それらを展開したまま保ち、ユーザーが読んでいる内容が黙って折りたたまれないようにする。
    useLayoutEffect(() => {
      const pending = pendingPaginationTurnCompares.current;
      if (pending.size === 0) return;
      // Skip locally-injected messages (recap ids `local-*`): /recap re-pins
      // them at index 0 on every render and pagination cannot move them, so
      // they never reflect a page landing and would pin the head-change check
      // forever, wedging split-turn detection for the rest of the session.
      // ローカルで挿入されたメッセージ（recap の ID `local-*`）は除外する: /recap は描画のたびに
      // それらを先頭（index 0）に固定し直し、ページングでは動かせないため、ページの到着を反映せず、
      // 先頭変化の判定を永遠に止めてしまい、セッションの残りで分割ターン検出が詰まってしまう。
      const first = messages.find(
        (message) => !message?.id.startsWith('local-'),
      );
      if (!first) return;
      const oldest = pending.entries().next().value;
      if (!oldest) return;
      const [generation, compare] = oldest;
      // A page prepends older messages at the head; live messages that land
      // while the fetch is in flight append at the tail. Wait for the head to
      // change so a mid-flight live update cannot consume the snapshot before
      // the page commits (which would silently skip the split-turn detection).
      // Compare raw message ids, not the compact-mode aggregate ids: a page
      // that extends an aggregated run re-keys the synthetic summary id, but
      // the run members keep their daemon ids.
      // ページは古いメッセージを先頭に追加し、取得中に届いたライブメッセージは末尾に追加される。
      // 先頭が変わるまで待つことで、取得途中のライブ更新がページのコミット前にスナップショットを
      // 消費してしまう（分割ターン検出が黙って飛ばされる）のを防ぐ。比較はコンパクトモードの
      // 集約 ID ではなく生のメッセージ ID で行う: run を延長するページは合成要約 ID を変えるが、
      // run のメンバーは daemon 由来の ID を保つため。
      if (compare.ids.has(first.id)) return;
      const newTurnIds: string[] = [];
      for (let i = 0; i < messages.length; i++) {
        const message = messages[i];
        if (
          !message ||
          !isTurnStartMessage(message) ||
          compare.ids.has(message.id)
        ) {
          continue;
        }
        let tailShown = false;
        for (let j = i + 1; j < messages.length; j++) {
          const next = messages[j];
          if (isTurnStartMessage(next)) break;
          if (compare.ids.has(next.id)) {
            tailShown = true;
            break;
          }
        }
        if (tailShown) newTurnIds.push(message.id);
      }
      if (newTurnIds.length === 0) {
        // A changed head while the load is resolved is the page landing, so
        // consume the snapshot even when it completed no split turn —
        // otherwise every later transcript update rescans it for the rest of
        // the session. While the load is still in flight a head change is
        // not the page (a transcript reload or session/branch switch);
        // discarding the snapshot there would let the page commit that
        // follows silently skip detection — the split turn collapses again,
        // the bug this code exists to fix.
        // 読み込みが完了済みの状態で先頭が変わったならそれはページの到着なので、分割ターンを
        // 1 つも補完しなかった場合でもスナップショットを消費する（さもないと以降の
        // トランスクリプト更新のたびにセッション終了まで再走査が続く）。読み込みがまだ途中の
        // 間の先頭変化はページではない（トランスクリプト再読み込みやセッション/ブランチ切り替え）。
        // そこでスナップショットを捨てると、その後のページコミットで検出が黙って飛ばされ、
        // 分割ターンが再び折りたたまれる — まさにこのコードが修正するためにあるバグ。
        if (!compare.resolved) return;
      } else {
        setPaginatedExpandedTurns((prev) => {
          let next: Set<string> | null = null;
          for (const id of newTurnIds) {
            if (!prev.has(id)) {
              next ??= new Set(prev);
              next.add(id);
            }
          }
          return next ?? prev;
        });
      }
      pending.delete(generation);
      // The page that just committed is visible now: fold its ids into any
      // newer pending snapshot so that load's detection still recognizes the
      // tail a mid-turn page boundary showed.
      // 今コミットされたページは既に見えている: その ID を新しい保留中スナップショットにも
      // 取り込み、その読み込みの検出でも、ターン途中のページ境界で表示された末尾を認識できるようにする。
      for (const remaining of pending.values()) {
        for (const message of messages) {
          if (message) remaining.ids.add(message.id);
        }
      }
    }, [messages]);

    useEffect(() => {
      const pendingGeneration = pendingOlderHistoryTopLoad.current;
      if (
        pendingGeneration === undefined ||
        loadingOlderHistory ||
        olderHistoryAnchor ||
        olderHistoryLoadInFlight.current
      ) {
        return;
      }
      pendingOlderHistoryTopLoad.current = undefined;
      if (
        !hasOlderHistory ||
        pendingGeneration !== olderHistoryLoadGeneration.current
      ) {
        return;
      }
      const el = getScrollElement();
      if (el && el.scrollTop <= LOAD_OLDER_HISTORY_THRESHOLD_PX) {
        void loadOlderHistory(true);
      }
    }, [
      getScrollElement,
      hasOlderHistory,
      loadOlderHistory,
      loadingOlderHistory,
      olderHistoryAnchor,
    ]);

    // Rules 2 & 3: detect scroll direction to toggle follow mode.
    // Runs synchronously in the scroll handler — no rAF needed since
    // the browser already coalesces scroll events.
    // ルール 2 と 3: スクロール方向を検出して追従モードを切り替える。ブラウザが既にスクロール
    // イベントをまとめて発火するので、requestAnimationFrame を使わずスクロールハンドラ内で同期実行する。
    // 【補足】上端付近（LOAD_OLDER_HISTORY_THRESHOLD_PX 以内）に来たら過去履歴の読み込みも起動する。
    const handleScroll = useCallback(() => {
      const el = getScrollElement();
      if (!el) return;
      const curr = el.scrollTop;
      if (hasOlderHistory && curr <= LOAD_OLDER_HISTORY_THRESHOLD_PX) {
        void loadOlderHistory(true);
      }
      const hasUserScrollIntent = Date.now() <= userScrollIntentUntil.current;
      if (scrollCooldown.current && !hasUserScrollIntent) {
        lastScrollTop.current = curr;
        return;
      }
      scheduleSessionTimelineRangeUpdate();
      const prev = lastScrollTop.current;
      lastScrollTop.current = curr;
      const distanceFromBottom = el.scrollHeight - curr - el.clientHeight;
      scheduleScrollOverflowReport();

      // Rule 2: scrolling up → pause follow
      // ルール 2: 上方向のスクロール → 追従を一時停止
      if (curr < prev - 1) {
        // Container resizes can clamp scrollTop downward while the viewport is
        // still at the tail. Treat that as follow mode, not a manual scroll-up.
        // コンテナのサイズ変更で、表示位置が末尾のまま scrollTop が小さい値に補正されることがある。
        // それは手動の上スクロールではなく追従モードとして扱う。
        const isNearBottom = distanceFromBottom < FOLLOW_BOTTOM_THRESHOLD_PX;
        if (hasUserScrollIntent) {
          cancelTranscriptReload();
          followPausedByUserRef.current = true;
          setShouldFollow(false);
        } else if (isNearBottom) {
          followPausedByUserRef.current = false;
          setShouldFollow(true);
        } else if (!followPausedByUserRef.current) {
          cancelTranscriptReload();
          setShouldFollow(false);
        }
        return;
      }
      // Rule 3: near bottom → resume follow
      // Run only after non-upward scrolls. Otherwise a tiny wheel-up near the
      // tail would pause follow and immediately re-enable it in the same event.
      // ルール 3: 最下部付近 → 追従を再開。上方向でないスクロールの後にだけ実行する。さもないと
      // 末尾付近でのわずかなホイール上回転が、同じイベント内で追従を止めてすぐ再開してしまう。
      if (distanceFromBottom < FOLLOW_BOTTOM_THRESHOLD_PX) {
        followPausedByUserRef.current = false;
        setShouldFollow(true);
        scheduleTranscriptReload();
      } else {
        cancelTranscriptReload();
      }
    }, [
      getScrollElement,
      hasOlderHistory,
      loadOlderHistory,
      scheduleScrollOverflowReport,
      scheduleSessionTimelineRangeUpdate,
      scheduleTranscriptReload,
      cancelTranscriptReload,
      setShouldFollow,
    ]);

    useEffect(() => {
      const el = getScrollElement();
      if (!el) return;
      el.addEventListener('scroll', handleScroll, { passive: true });
      return () => el.removeEventListener('scroll', handleScroll);
    }, [getScrollElement, handleScroll]);

    const loadOlderHistoryIfUnderfilled = useCallback(() => {
      if (
        !hasOlderHistory ||
        loadingOlderHistory ||
        catchingUp ||
        showLoadingSkeleton
      ) {
        return;
      }
      const el = getScrollElement();
      if (!el || el.scrollHeight > el.clientHeight + 1) return;
      const previousLoad = lastUnderfillAutoLoad.current;
      if (
        previousLoad !== null &&
        previousLoad.loader === onLoadOlderHistory &&
        previousLoad.totalVirtualSize === totalVirtualSize
      ) {
        olderHistoryRetryBlocked.current = true;
        return;
      }
      lastUnderfillAutoLoad.current = {
        loader: onLoadOlderHistory,
        totalVirtualSize,
      };
      void loadOlderHistory();
    }, [
      catchingUp,
      getScrollElement,
      hasOlderHistory,
      loadOlderHistory,
      loadingOlderHistory,
      onLoadOlderHistory,
      showLoadingSkeleton,
      totalVirtualSize,
    ]);

    useEffect(() => {
      loadOlderHistoryIfUnderfilled();
    }, [loadOlderHistoryIfUnderfilled, totalVirtualSize]);

    useEffect(() => {
      const el = getScrollElement();
      if (!el) return;
      const loadOlderHistoryAtTop = () => {
        olderHistoryTopCheckFrame.current = undefined;
        if (el.scrollTop > LOAD_OLDER_HISTORY_THRESHOLD_PX) return;
        if (loadingOlderHistory || olderHistoryLoadInFlight.current) {
          pendingOlderHistoryTopLoad.current =
            olderHistoryLoadGeneration.current;
          return;
        }
        void loadOlderHistory(true);
      };
      const scheduleOlderHistoryTopCheck = () => {
        if (olderHistoryTopCheckFrame.current !== undefined) {
          cancelAnimationFrame(olderHistoryTopCheckFrame.current);
        }
        olderHistoryTopCheckFrame.current = requestAnimationFrame(
          loadOlderHistoryAtTop,
        );
      };
      const markFromWheel = (event: WheelEvent) => {
        markUserScrollIntent();
        if (event.deltaY < 0) scheduleOlderHistoryTopCheck();
      };
      const markFromTouch = () => {
        markUserScrollIntent();
      };
      const markFromTouchMove = () => scheduleOlderHistoryTopCheck();
      const markFromPointer = (event: PointerEvent) => {
        const rect = el.getBoundingClientRect();
        const scrollbarEdge = 20;
        if (
          event.clientX >= rect.right - scrollbarEdge ||
          event.clientY >= rect.bottom - scrollbarEdge
        ) {
          markUserScrollIntent();
        }
      };
      const markFromKey = (event: KeyboardEvent) => {
        if (
          event.key === 'ArrowUp' ||
          event.key === 'ArrowDown' ||
          event.key === 'PageUp' ||
          event.key === 'PageDown' ||
          event.key === 'Home' ||
          event.key === 'End' ||
          event.key === ' '
        ) {
          markUserScrollIntent();
          if (
            event.key === 'ArrowUp' ||
            event.key === 'PageUp' ||
            event.key === 'Home'
          ) {
            scheduleOlderHistoryTopCheck();
          }
        }
      };
      el.addEventListener('wheel', markFromWheel, { passive: true });
      el.addEventListener('touchstart', markFromTouch, {
        passive: true,
      });
      el.addEventListener('touchmove', markFromTouchMove, { passive: true });
      el.addEventListener('pointerdown', markFromPointer, { passive: true });
      el.addEventListener('keydown', markFromKey, { passive: true });
      return () => {
        el.removeEventListener('wheel', markFromWheel);
        el.removeEventListener('touchstart', markFromTouch);
        el.removeEventListener('touchmove', markFromTouchMove);
        el.removeEventListener('pointerdown', markFromPointer);
        el.removeEventListener('keydown', markFromKey);
        if (olderHistoryTopCheckFrame.current !== undefined) {
          cancelAnimationFrame(olderHistoryTopCheckFrame.current);
          olderHistoryTopCheckFrame.current = undefined;
        }
      };
    }, [
      getScrollElement,
      loadOlderHistory,
      loadingOlderHistory,
      markUserScrollIntent,
    ]);

    useEffect(() => {
      const el = getScrollElement();
      if (!el || typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver((entries) => {
        if (entries.some((entry) => entry.target === el)) {
          scheduleSessionTimelineRangeUpdate();
        }
        scheduleScrollOverflowReport();
        loadOlderHistoryIfUnderfilled();
        if (
          catchingUpRef.current ||
          followPausedByUserRef.current ||
          pendingFollowRecheck.current
        ) {
          return;
        }
        if (scrollCooldown.current) {
          pendingBottomFollowAfterCooldown.current = true;
          return;
        }
        setShouldFollow(true);
        scrollToBottom();
      });
      observer.observe(el);
      for (const child of Array.from(el.children)) {
        observer.observe(child);
      }
      const mutationObserver = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
          for (const node of Array.from(mutation.addedNodes)) {
            if (node instanceof HTMLElement) observer.observe(node);
          }
          for (const node of Array.from(mutation.removedNodes)) {
            if (node instanceof HTMLElement) observer.unobserve(node);
          }
        }
        scheduleScrollOverflowReport();
      });
      mutationObserver.observe(el, { childList: true });
      scheduleScrollOverflowReport();
      return () => {
        observer.disconnect();
        mutationObserver.disconnect();
      };
    }, [
      getScrollElement,
      loadOlderHistoryIfUnderfilled,
      scheduleScrollOverflowReport,
      scheduleSessionTimelineRangeUpdate,
      scrollToBottom,
      setShouldFollow,
    ]);

    // Clear screen (e.g. /clear) → reset to follow mode, drop stale per-turn
    // collapse overrides, and disarm any deferred scroll so it can't fire
    // against the next session.
    // 画面クリア（例: /clear）→ 追従モードに戻し、古いターン単位の折りたたみ上書きを捨て、
    // 後回しのスクロールが次のセッションに対して発火しないよう解除する。
    useEffect(() => {
      if (messages.length === 0) {
        // Without this a stale pre-clear snapshot survives into the next
        // session and can mislabel a complete turn as keep-open (block ids
        // are per-session ordinals), and an old follow recheck or turn-layout
        // timer reads the next transcript's geometry as a user reading pause.
        // これが無いと、クリア前の古いスナップショットが次のセッションまで残り、完了したターンを
        // 誤って展開維持と判定しうる（ブロック ID はセッションごとの連番）。また古い追従再確認や
        // ターンレイアウトのタイマーが、次のトランスクリプトの寸法を「ユーザーの読書中停止」と
        // 誤読してしまう。
        resetSessionScopedViewState();
        pendingBottomFollowAfterCooldown.current = false;
        setShouldFollow(true);
        pendingScrollRef.current = null;
        settledStaleMessagesRef.current = undefined;
        pendingSettledMessagesRef.current = undefined;
      }
    }, [messages.length, resetSessionScopedViewState, setShouldFollow]);

    // Rule 4: new user message → force follow on so the model's reply
    // scrolls into view as it streams in.
    // ルール 4: 新しいユーザーメッセージ → 追従を強制的にオンにし、モデルの返答が
    // ストリーミングされるにつれて表示されるようにする。履歴読み込み中/リプレイ中は対象外。
    useLayoutEffect(() => {
      const lastId = getLastUserMessageId(messages);
      if (catchingUp || loadingTranscript || prevLoadingTranscript.current) {
        prevLastUserMsgId.current = lastId;
        didTrackLastUserMsgRef.current = true;
        pendingNewUserSmoothScroll.current = false;
        prevLoadingTranscript.current = loadingTranscript;
        return;
      }
      prevLoadingTranscript.current = loadingTranscript;
      if (!didTrackLastUserMsgRef.current) {
        prevLastUserMsgId.current = lastId;
        didTrackLastUserMsgRef.current = true;
        pendingNewUserSmoothScroll.current = false;
        return;
      }
      const lastMessage = getLastMessage(messages);
      if (
        lastId &&
        lastMessage?.role === 'user' &&
        lastId !== prevLastUserMsgId.current
      ) {
        followPausedByUserRef.current = false;
        setShouldFollow(true);
        // A new prompt supersedes any pending "Show in transcript" scroll.
        // 新しいプロンプトは、保留中の「トランスクリプトで表示」スクロールより優先する。
        pendingScrollRef.current = null;
        pendingNewUserSmoothScroll.current = true;
      } else {
        pendingNewUserSmoothScroll.current = false;
      }
      prevLastUserMsgId.current = lastId;
    }, [messages, catchingUp, loadingTranscript, setShouldFollow]);

    // Rule 5: session restore — when catchingUp flips from true → falsy,
    // replay just finished. Preserve a reading pause across reconnects.
    // ルール 5: セッション復元 — catchingUp が true → 偽 に変わったらリプレイが終わったところ。
    // 再接続をまたいでも、ユーザーの読書中の一時停止は維持する。
    useLayoutEffect(() => {
      if (
        prevCatchingUp.current &&
        !catchingUp &&
        !followPausedByUserRef.current
      ) {
        setShouldFollow(true);
        scrollToBottom('auto');
      }
      prevCatchingUp.current = catchingUp;
    }, [catchingUp, scrollToBottom, setShouldFollow]);

    useLayoutEffect(() => {
      if (loadingTranscript) {
        pendingTranscriptBottomScroll.current = true;
        return;
      }
      if (!pendingTranscriptBottomScroll.current) return;
      if (catchingUp || messages.length === 0) return;

      pendingTranscriptBottomScroll.current = false;
      followPausedByUserRef.current = false;
      setShouldFollow(true);
      pendingScrollRef.current = null;

      if (transcriptBottomScrollFrame.current !== undefined) {
        window.cancelAnimationFrame(transcriptBottomScrollFrame.current);
      }
      if (transcriptBottomScrollSettleFrame.current !== undefined) {
        window.cancelAnimationFrame(transcriptBottomScrollSettleFrame.current);
      }
      const scrollIfStillFollowing = () => {
        if (catchingUpRef.current || followPausedByUserRef.current) return;
        setShouldFollow(true);
        scrollToBottom('auto');
      };

      transcriptBottomScrollFrame.current = window.requestAnimationFrame(() => {
        transcriptBottomScrollFrame.current = undefined;
        scrollIfStillFollowing();
        transcriptBottomScrollSettleFrame.current =
          window.requestAnimationFrame(() => {
            transcriptBottomScrollSettleFrame.current = undefined;
            scrollIfStillFollowing();
          });
      });
    }, [
      catchingUp,
      loadingTranscript,
      messages.length,
      scrollToBottom,
      setShouldFollow,
    ]);

    useLayoutEffect(() => {
      const insetChanged =
        prevBottomOverlayInset.current !== bottomOverlayInset;
      prevBottomOverlayInset.current = bottomOverlayInset;
      if (!insetChanged) return;
      if (catchingUp) return;
      if (followPausedByUserRef.current) return;
      setShouldFollow(true);
      requestAnimationFrame(() => {
        if (!catchingUpRef.current && !followPausedByUserRef.current) {
          scrollToBottom('auto');
        }
      });
    }, [bottomOverlayInset, catchingUp, scrollToBottom, setShouldFollow]);

    const runningExecutionKey = useMemo(
      () => latestActiveExecutionKey(visibleItems),
      [visibleItems],
    );

    // Tool summaries and parallel-agent boxes can grow after their first
    // render, which used to leave the row clipped behind the fixed composer.
    // Instead of observing every row resize (too noisy while streaming), scroll
    // once when a new execution row starts, and only while the user is already
    // following the bottom.
    // ツール要約や並列エージェントの枠は最初の描画後に大きくなることがあり、以前は行が
    // 固定配置の入力欄（composer）の裏に切れて隠れていた。全行のサイズ変化を監視する
    // （ストリーミング中はうるさすぎる）代わりに、新しい実行行が始まったときに一度だけ、
    // しかもユーザーが既に最下部を追従している間だけスクロールする。
    useLayoutEffect(() => {
      if (catchingUp) return;
      if (!runningExecutionKey) {
        prevActiveExecutionKey.current = null;
        return;
      }
      if (runningExecutionKey === prevActiveExecutionKey.current) return;
      prevActiveExecutionKey.current = runningExecutionKey;
      if (shouldFollow.current || !followPausedByUserRef.current) {
        requestAnimationFrame(() => {
          if (!followPausedByUserRef.current) {
            setShouldFollow(true);
            scrollToBottom();
          }
        });
      }
    }, [catchingUp, runningExecutionKey, scrollToBottom, setShouldFollow]);

    // Rule 6: an inline picker/dialog (tailContent) just appeared. It renders
    // at the very bottom of the virtualized list, so if the user had scrolled
    // up it would open below the fold and the action would look like a no-op.
    // Only opt-in callers (autoScrollTailIntoView) force-follow it into view, so
    // unrelated tail panels keep the reader's scroll position.
    // ルール 6（末尾コンテンツ版）: インラインのピッカー/ダイアログ（tailContent）が今現れた。
    // これは仮想リストの最下部に描画されるので、ユーザーが上へスクロールしていると画面外に開き、
    // 操作が何も起きなかったように見えてしまう。オプトインした呼び出し側
    // （autoScrollTailIntoView）だけが強制追従で表示させ、無関係な末尾パネルでは
    // 読者のスクロール位置を保つ。
    // 【注意: 実装との差異】「Rule 6」は上方のルール一覧では「短い内容なら何もしない」を指しており、
    // ここでの番号付けとは一致しない。
    useEffect(() => {
      if (
        autoScrollTailIntoView &&
        hasTailContent &&
        !prevHasTailContent.current
      ) {
        followPausedByUserRef.current = false;
        setShouldFollow(true);
        // Re-check follow inside the frame: if the user scrolls up in the gap
        // before it fires (Rule 2 clears the flag), don't fight them.
        // フレーム内で追従状態を再確認する: 発火までの間にユーザーが上へスクロールした
        // （ルール 2 がフラグを下ろした）なら、それに逆らわない。
        requestAnimationFrame(() => {
          if (!followPausedByUserRef.current) scrollToBottom();
        });
      }
      prevHasTailContent.current = hasTailContent;
    }, [
      autoScrollTailIntoView,
      hasTailContent,
      scrollToBottom,
      setShouldFollow,
    ]);

    // 【補足】仮想リストの index 番目の行を描画する関数。DisplayItem の種類ごとに
    // ParallelAgentsGroup / TurnOutputs / TurnCollapseRow / MessageItem を返す。
    // メッセージ行では、最終回答フッター（コピー/フィードバック/ブランチ）や
    // ユーザーメッセージ編集の可否もここで決める。
    const renderVirtualItem = useCallback(
      (index: number) => {
        const renderDisplayItem = (displayItem: DisplayItem): ReactNode => {
          if (displayItem.type === 'parallel_agents') {
            return (
              <MessageTimestamp timestamp={displayItem.timestamp}>
                <div
                  className={
                    displayItemMatchesLocateTarget(displayItem, flashTarget)
                      ? flashStyles.flash
                      : undefined
                  }
                >
                  <ParallelAgentsGroup
                    agents={displayItem.agents}
                    autoManageExpansion={
                      transcriptRenderMode === 'interactive' && !catchingUp
                    }
                    automaticCollapseDelayMs={
                      backgroundSummaryAgentContext.key === displayItem.key &&
                      !latestTurnAwaitsAgentSummary
                        ? AGENT_SUMMARY_COLLAPSE_DELAY_MS
                        : undefined
                    }
                    deferAutomaticCollapse={
                      // Defer only while the completion narration is still
                      // expected after the group's last agent notification.
                      // A group whose agents are all terminal otherwise
                      // collapses — and returns to its chronological
                      // position — even while the main agent keeps working.
                      // グループ最後のエージェント通知の後に、完了の説明文がまだ届く見込みの
                      // 間だけ自動折りたたみを遅らせる。それ以外では、全エージェントが終了した
                      // グループは、メインエージェントが作業を続けていても折りたたまれ、
                      // 時系列上の本来の位置に戻る。
                      backgroundSummaryAgentContext.key === displayItem.key &&
                      latestTurnAwaitsAgentSummary
                    }
                    expandActiveWhenLive={
                      isResponding &&
                      latestTurnParallelAgentKeys.has(displayItem.key)
                    }
                    onAutomaticExpansionChange={(expanded) =>
                      handleAutomaticAgentExpansionChange(
                        displayItem.key,
                        expanded,
                      )
                    }
                    pendingApproval={pendingApproval}
                  />
                </div>
              </MessageTimestamp>
            );
          }

          if (displayItem.type === 'turn_outputs') {
            return (
              <TurnOutputs
                changes={displayItem.changes}
                turnId={displayItem.turnId}
                artifacts={displayItem.artifacts}
                sourceSessionId={sourceSessionId}
                scheduledTasks={displayItem.scheduledTasks}
                workspaceCwd={workspaceCwd}
                onOpenRequest={onTurnOutputOpen}
                onReviewChanges={onReviewChanges ?? noopTurnOutputAction}
                onOpenArtifact={onOpenArtifact ?? noopTurnOutputAction}
                onOpenScheduledTask={
                  onOpenScheduledTask ?? noopTurnOutputAction
                }
                onError={onError}
              />
            );
          }

          if (displayItem.type === 'turn_collapse') {
            return (
              <TurnCollapseRow
                turnCollapse={displayItem.turnCollapse}
                onToggleCollapse={handleToggleCollapse}
              />
            );
          }

          const finalAssistantTurnId =
            displayItem.message.role === 'assistant'
              ? finalAssistantTurnIdByAssistantId.get(displayItem.message.id)
              : undefined;
          let assistantTurnFooterInfo:
            | WebShellAssistantTurnFooterRenderInfo
            | undefined;
          if (
            displayItem.message.role === 'assistant' &&
            finalAssistantTurnId &&
            !frozenViewport
          ) {
            assistantTurnFooterInfo = {
              turnId: finalAssistantTurnId,
              message: {
                id: displayItem.message.id,
                content: displayItem.message.content,
                isStreaming: displayItem.message.isStreaming,
                timestamp: displayItem.message.timestamp,
              },
            };
          }
          const feedbackHead = finalAssistantTurnId
            ? assistantFeedbackHeadById.get(finalAssistantTurnId)
            : undefined;
          // A live turn stamps the answer's own block while a replayed turn
          // only stamps the prompt's; both carry the same value.
          // 実行中のターンは回答自身のブロックにプロンプト ID を付与し、リプレイされたターンは
          // プロンプト側にしか付与しない。どちらも同じ値を持つ。
          const feedbackPromptId =
            displayItem.message.promptId ?? feedbackHead?.promptId;
          // An agent's reply gets a copy button only: no feedback marks (they
          // rate the session's own answer) and no branching from it.
          // エージェントの返信にはコピーボタンだけを付ける: フィードバック評価（セッション自身の
          // 回答を評価するもの）も、そこからのブランチも付けない。
          const agentReply =
            displayItem.message.role === 'assistant' &&
            displayItem.message.agentMessage?.kind === 'agent_message';
          const branchRecordId =
            displayItem.message.role === 'assistant' && !agentReply
              ? displayItem.message.branchRecordId
              : undefined;
          const editableUserContent =
            displayItem.message.role === 'user'
              ? displayItem.message.content
              : undefined;
          // Only the newest user turn can be edited, and only while the
          // transcript still holds the turn the rewind would target.
          // 編集できるのは最新のユーザーターンだけで、しかも巻き戻し対象のターンがまだ
          // トランスクリプト内に保持されている間だけ（応答中・未読込の過去履歴あり・
          // 履歴容量上限到達時は不可）。
          const userMessageEditTarget =
            editableUserContent !== undefined &&
            displayItem.message.id === editableUserTurn.lastId &&
            !isResponding &&
            !hasOlderHistory &&
            !historyCapacityReached
              ? {
                  turnIndex:
                    editableUserTurn.turnIndexById.get(
                      displayItem.message.id,
                    ) ?? 0,
                  content: editableUserContent,
                }
              : undefined;

          return (
            <MessageItem
              message={displayItem.message}
              hookTurn={hookTurns.get(displayItem.message.id)}
              onLocateBackgroundSource={
                displayItem.message.role === 'system' &&
                displayItem.message.source ===
                  'background_notification_turn_started' &&
                displayItem.message.backgroundTurn?.toolUseId &&
                findDisplayItemIndex(
                  displayItems,
                  '',
                  displayItem.message.backgroundTurn.toolUseId,
                ) >= 0
                  ? scrollToMessage
                  : undefined
              }
              onDeleteMessage={
                deletion &&
                (deletion.active || !deletion.disabled) &&
                deletion.canDelete(displayItem.message) &&
                (displayItem.message.role === 'user' ||
                  displayItem.message.localCommandId) &&
                (displayItem.message.promptId ||
                  displayItem.message.sourceRecordIds?.length ||
                  displayItem.message.localCommandId)
                  ? () => deletion.start(displayItem.message)
                  : undefined
              }
              deleteMessageDisabled={deletion?.active}
              pendingApproval={pendingApproval}
              onShowContextDetail={onShowContextDetail}
              onOpenMemoryFile={onOpenMemoryFile}
              onImagePreview={onImagePreview}
              onAttachmentPreview={onAttachmentPreview}
              onTurnOutputOpen={onTurnOutputOpen}
              onToolResultOpen={onToolResultOpen}
              onInsightReportOpen={onInsightReportOpen}
              onEditUserMessage={
                onEditUserMessage && userMessageEditTarget
                  ? () =>
                      onEditUserMessage(
                        userMessageEditTarget.turnIndex,
                        userMessageEditTarget.content,
                      )
                  : undefined
              }
              onSubmitUserMessageEdit={
                onSubmitUserMessageEdit && userMessageEditTarget
                  ? (content) =>
                      onSubmitUserMessageEdit(
                        userMessageEditTarget.turnIndex,
                        content,
                      )
                  : undefined
              }
              workspaceCwd={workspaceCwd}
              showRetryHint={showRetryHint}
              onRetryClick={onRetryClick}
              sendFailed={
                displayItem.message.role === 'user' &&
                displayItem.message.id === failedPromptMessageId
              }
              sendFailedStatus={
                displayItem.message.role === 'user' &&
                displayItem.message.id === failedPromptMessageId
                  ? failedPromptStatus
                  : undefined
              }
              onRetrySend={onRetryFailedPrompt}
              onBranchSession={onBranchSession}
              branchRecordId={branchRecordId}
              showAssistantActions={
                displayItem.message.role === 'assistant' &&
                (agentReply ||
                  finalAssistantTurnIdByAssistantId.has(displayItem.message.id))
              }
              assistantFooterAlwaysVisible={
                !isResponding &&
                finalAssistantTurnId !== undefined &&
                finalAssistantTurnId === latestFinalAssistantTurnId
              }
              showAssistantBranch={
                displayItem.message.role === 'assistant' &&
                !agentReply &&
                !isResponding &&
                branchRecordId !== undefined
              }
              assistantFeedbackTurnId={
                assistantFeedbackEnabled && !agentReply
                  ? finalAssistantTurnId
                  : undefined
              }
              assistantFeedbackPromptId={
                assistantFeedbackEnabled && !agentReply
                  ? feedbackPromptId
                  : undefined
              }
              assistantFeedbackRating={
                assistantFeedbackEnabled && !agentReply && feedbackPromptId
                  ? assistantFeedbackRatings[feedbackPromptId]
                  : undefined
              }
              onAssistantFeedbackRate={handleAssistantFeedbackRate}
              isLocateFlashing={displayItemMatchesLocateTarget(
                displayItem,
                flashTarget,
              )}
              assistantTurnFooterInfo={assistantTurnFooterInfo}
              turnSources={
                finalAssistantTurnId
                  ? sourcesByTurn.get(finalAssistantTurnId)
                  : undefined
              }
              onSourceOpen={onSourceOpen}
              generateContent={generateContent}
            />
          );
        };

        if (hasHeader && index === HEADER_INDEX) {
          return welcomeHeader;
        }

        if (hasTailContent && index === tailContentIndex) {
          return tailContent;
        }

        const itemIndex = index - headerOffset;
        const item = visibleItems[itemIndex];
        if (!item) return null;

        return renderDisplayItem(item);
      },
      [
        hasHeader,
        welcomeHeader,
        hasTailContent,
        tailContent,
        tailContentIndex,
        pendingApproval,
        catchingUp,
        isResponding,
        latestTurnAwaitsAgentSummary,
        latestTurnParallelAgentKeys,
        backgroundSummaryAgentContext,
        transcriptRenderMode,
        handleAutomaticAgentExpansionChange,
        onShowContextDetail,
        onOpenMemoryFile,
        displayItems,
        scrollToMessage,
        onImagePreview,
        onAttachmentPreview,
        onInsightReportOpen,
        onEditUserMessage,
        deletion,
        onSubmitUserMessageEdit,
        editableUserTurn,
        hasOlderHistory,
        historyCapacityReached,
        generateContent,
        headerOffset,
        visibleItems,
        flashTarget,
        finalAssistantTurnIdByAssistantId,
        latestFinalAssistantTurnId,
        assistantFeedbackEnabled,
        assistantFeedbackHeadById,
        hookTurns,
        assistantFeedbackRatings,
        handleAssistantFeedbackRate,
        frozenViewport,
        workspaceCwd,
        showRetryHint,
        onRetryClick,
        failedPromptMessageId,
        failedPromptStatus,
        onRetryFailedPrompt,
        onBranchSession,
        handleToggleCollapse,
        sourceSessionId,
        onOpenArtifact,
        onOpenScheduledTask,
        onReviewChanges,
        onTurnOutputOpen,
        onToolResultOpen,
        sourcesByTurn,
        onSourceOpen,
        onError,
      ],
    );

    const getRowClassName = useCallback(
      (item?: DisplayItem): string | undefined =>
        item ? getChatRowClassName(item) : undefined,
      [],
    );
    const autoScrollContentSignal = useVirtualScroll
      ? totalVirtualSize
      : messages;

    // Passive updates follow the resize notification after layout. Keep
    // the initial position and explicit new-prompt scroll before paint.
    // 受動的な更新（ストリーミング等）はレイアウト後のリサイズ通知（ResizeObserver）に従って
    // スクロールする。初期位置と、新しいプロンプト送信時の明示的なスクロールは、描画（paint）前に
    // ここで行う。
    useLayoutEffect(() => {
      if (catchingUp) return;
      const isNewUserMessage = pendingNewUserSmoothScroll.current;
      const isInitialContent =
        initialBottomFollowPending.current && messages.length > 0;
      if (isInitialContent) initialBottomFollowPending.current = false;
      if (
        !isNewUserMessage &&
        !isInitialContent &&
        typeof ResizeObserver !== 'undefined'
      ) {
        return;
      }
      if (scrollCooldown.current && !isNewUserMessage) {
        if (!followPausedByUserRef.current) {
          pendingBottomFollowAfterCooldown.current = true;
        }
        return;
      }
      // Preserve the new-prompt scroll even if a previous disclosure resize is
      // still settling; it targets the latest virtualizer size from this render.
      // 直前の展開/折りたたみによるリサイズがまだ落ち着いていなくても、新規プロンプトの
      // スクロールは維持する。こちらはこの描画時点の最新の仮想リストサイズを対象にするため。
      if (pendingFollowRecheck.current && !isNewUserMessage) return;
      if (
        shouldFollow.current ||
        isNewUserMessage ||
        !followPausedByUserRef.current
      ) {
        if (!followPausedByUserRef.current) {
          setShouldFollow(true);
        }
        scrollToBottom(isNewUserMessage ? 'smooth' : 'auto');
        pendingNewUserSmoothScroll.current = false;
      }
    }, [
      autoScrollContentSignal,
      totalCount,
      catchingUp,
      messages.length,
      scrollToBottom,
      setShouldFollow,
    ]);

    useLayoutEffect(() => {
      scheduleScrollOverflowReport();
    }, [autoScrollContentSignal, scheduleScrollOverflowReport, totalCount]);

    const selectionByItem = useMemo(() => {
      const selections = new Map<DisplayItem, string | undefined>();
      if (!deletion?.active) return selections;
      const groupOf = (item: DisplayItem) => {
        const messageId =
          item.type === 'message'
            ? item.message.id
            : item.type === 'turn_collapse'
              ? item.turnCollapse.turnId
              : item.turnId;
        return (
          deletion.groupByMessage.get(messageId) ??
          deletion.groupByMessage.get(
            summaryRunFirstMemberId(messageId) ?? messageId,
          )
        );
      };
      const replyGroups = new Set<string>();
      for (const item of visibleItems) {
        if (
          item.type === 'turn_collapse' &&
          hasTurnMetadataRow(item.turnCollapse)
        ) {
          const group = groupOf(item);
          const key = group ?? item.turnCollapse.turnId;
          if (!replyGroups.has(key)) {
            selections.set(item, group);
            replyGroups.add(key);
          }
        }
      }
      let turnId = 'unowned';
      for (const item of visibleItems) {
        if (item.type === 'turn_collapse' || item.type === 'turn_outputs')
          continue;
        const group = groupOf(item);
        if (item.type === 'message' && isTurnStartMessage(item.message)) {
          turnId = item.message.id;
          selections.set(item, group);
        } else {
          const key = group ?? turnId;
          if (!replyGroups.has(key)) {
            selections.set(item, group);
            replyGroups.add(key);
          }
        }
      }
      return selections;
    }, [deletion, visibleItems]);

    const renderSelection = (item: DisplayItem | undefined) => {
      if (!deletion?.active || !item || !selectionByItem.has(item)) return null;
      const groupId = selectionByItem.get(item);
      return (
        <Checkbox
          className={styles.deletionCheckbox}
          aria-label={t('messageDelete.selectGroup')}
          title={!groupId ? t('messageDelete.unavailable') : undefined}
          checked={groupId ? deletion.selected.has(groupId) : false}
          disabled={
            !groupId || deletion.disabled || !deletion.allowed.has(groupId)
          }
          onCheckedChange={() => {
            if (groupId) deletion.toggle(groupId);
          }}
        />
      );
    };

    const list = (
      <McpAppSessionContext.Provider value={mcpAppSessionId}>
        <div className={styles.listFrame}>
          <SessionTimeline
            action={timelineAction}
            entries={sessionTimelineEntries}
            currentTurnId={currentTimelineTurnId}
            currentRange={sessionTimelineRange}
            hidden={
              !isSessionTimelineVisible || !hasEnoughSessionTimelineEntries
            }
            onSelect={scrollToMessage}
          />
          <div
            ref={containerRef}
            className={joinClassNames(
              styles.list,
              deletion?.active ? styles.deletionMode : undefined,
              hasHeader && centerWelcomeHeader
                ? styles.listWithWelcomeHeader
                : undefined,
            )}
            data-web-shell-message-list
            onClickCapture={handleDisclosureClickCapture}
          >
            {showLoadingSkeleton && (
              <LoadingTranscriptSkeleton label={t('editor.sessionLoading')} />
            )}
            {loadingOlderHistory &&
              !showLoadingSkeleton &&
              !suppressOlderHistoryLoadingStatus && (
                <div className={styles.historyStatus} role="status">
                  {t('history.loadingEarlier')}
                </div>
              )}
            {historyCapacityReached && !showLoadingSkeleton && (
              <div className={styles.historyStatus} role="status">
                {t('history.capacityReached')}
              </div>
            )}
            {historyPaginationError &&
              !showLoadingSkeleton &&
              !historyCapacityReached && (
                <div className={styles.historyStatus}>
                  <span role="status">{t('history.paginationError')}</span>
                  {onLoadOlderHistory && (
                    <button
                      type="button"
                      className={styles.historyRetryButton}
                      onClick={retryOlderHistory}
                    >
                      {t('history.retry')}
                    </button>
                  )}
                </div>
              )}
            {useVirtualScroll ? (
              <div
                ref={virtualizer.containerRef}
                className={styles.virtualSizer}
              >
                {virtualItems.map((virtualRow) => (
                  <div
                    key={virtualRow.key}
                    data-index={virtualRow.index}
                    ref={measureVirtualRow}
                    className={joinClassNames(
                      styles.virtualRow,
                      getRowClassName(
                        visibleItems[virtualRow.index - headerOffset],
                      ),
                    )}
                    data-message-row-key={String(getItemKey(virtualRow.index))}
                    data-source-block-ids={displayItemSourceBlockIds(
                      visibleItems[virtualRow.index - headerOffset],
                      messages,
                    )}
                    data-web-shell-message-row
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      right: 0,
                    }}
                  >
                    {renderSelection(
                      visibleItems[virtualRow.index - headerOffset],
                    )}
                    {renderVirtualItem(virtualRow.index)}
                  </div>
                ))}
              </div>
            ) : (
              Array.from({ length: totalCount }, (_, index) => {
                const key = getItemKey(index);
                const item = visibleItems[index - headerOffset];
                return (
                  <div
                    key={key}
                    data-index={index}
                    className={getRowClassName(item)}
                    data-message-row-key={String(key)}
                    data-source-block-ids={displayItemSourceBlockIds(
                      item,
                      messages,
                    )}
                    data-web-shell-message-row
                  >
                    {renderSelection(item)}
                    {renderVirtualItem(index)}
                  </div>
                );
              })
            )}
          </div>
        </div>
      </McpAppSessionContext.Provider>
    );

    return import.meta.env.MODE !== 'transcript' &&
      transcriptRenderMode !== 'document' ? (
      <GeneratedUiRevisionsProvider
        messages={messages}
        scrollToMessage={scrollToMessage}
      >
        {list}
      </GeneratedUiRevisionsProvider>
    ) : (
      list
    );
  }),
);
