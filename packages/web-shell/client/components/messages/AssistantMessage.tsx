// 【補足】このファイルの役割: チャット画面でアシスタント（AI）の返信と「思考（thinking）」を描画するコンポーネント群。
// - AssistantMessage: 返信本文（Markdown）、作者表示、コピー/評価/分岐ボタンなどのフッター。
// - ThinkingMessage / ThinkingSummaryHeader: モデルの推論過程（thinking）の折りたたみ表示と経過時間。
// - ThinkingTranslateButton: 思考の中国語翻訳、または（ToolApproval.tsx から）シェルコマンドの解説を
//   LLM に生成させてポップオーバーに表示するボタン。
// 主な呼び出し元: components/MessageItem.tsx（AssistantMessageRow 経由 / ThinkingMessage 直接）、
// components/messages/ToolApproval.tsx（ThinkingTranslateButton）、ModAssistantMessage.tsx。
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from 'react';
import {
  LightbulbIcon,
  SplitIcon,
  ThumbsDownIcon,
  ThumbsUpIcon,
} from 'lucide-react';
import { Markdown } from './Markdown';
import { SelectionCopyMenu } from './SelectionCopyMenu';
import { ThinkingBody, useThinkingBodyRewrite } from './ThinkingBody';
import { getShadowAwareActiveElement, isFocusUnclaimed } from '../../utils/dom';
import { TurnSources } from '../sources/TurnSources';
import {
  useWebShellCustomization,
  type WebShellAssistantFeedbackRating,
  type WebShellAssistantTurnFooterRenderInfo,
  type WebShellSource,
} from '../../customization';
import { useI18n } from '../../i18n';
import {
  useTranscriptDocumentExpanded,
  useTranscriptRenderMode,
} from '../../transcriptRenderMode';
import { formatTimestamp } from '../MessageTimestamp';
import {
  warnClipboardWriteFailure,
  writeClipboardText,
} from '../../utils/clipboard';
import { useCopiedFlash } from '../../hooks/useCopiedFlash';
import { getSelectedReplyText } from '../../utils/selectionClipboard';
import type {
  DaemonSessionGenerationEvent,
  QwenAgentMessageMeta,
} from '@qwen-code/sdk/daemon';
import type { DaemonMessageAuthor } from '../../adapters/messageTypes';
import { AuthorAvatar } from './AuthorAvatar';
import { SquadTag } from './squad-tag';
import { AgentMessageDetails, isBlankAgentText } from './agent-message-details';
import { Button } from '../ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '../ui/tooltip';
import flashStyles from '../MessageLocateFlash.module.css';
import styles from './AssistantMessage.module.css';
import { HookStatistics } from './HookStatistics';
import type { HookStatisticsTurn } from './hook-statistics-context';

// 【補足】AssistantMessage の props。主なもの:
// - content: 返信の Markdown 原文。displayContent: 実際に表示する文字列（Mod の書き換え等で content と異なり得る）。
// - isStreaming: 生成中（ストリーミング受信中）か。生成中はフッターや選択コピーを出さない。
// - hookTurn: フック実行統計（HookStatistics）を表示するターン情報。
// - onBranchSession: このメッセージ地点から会話を分岐（新セッション作成）するコールバック。
// - copySource: 「テキストとしてコピー」時に読み取る DOM 要素（省略時は本文の DOM）。
export interface AssistantMessageProps {
  hookTurn?: HookStatisticsTurn;
  content: string;
  author?: DaemonMessageAuthor;
  /** A workspace agent's reply: its run status, error, steps and tokens. （ワークスペースエージェントの返信情報: 実行状態・エラー・ステップ・トークン数。） */
  agentMessage?: QwenAgentMessageMeta;
  isStreaming?: boolean;
  timestamp?: number;
  onBranchSession?: () => void | Promise<void>;
  showFooterActions?: boolean;
  footerAlwaysVisible?: boolean;
  showBranchAction?: boolean;
  /** Satisfied / not-satisfied marks are only offered when this is set. （これが true のときだけ「満足/不満足」評価ボタンを表示する。） */
  showAssistantFeedback?: boolean;
  assistantFeedbackRating?: WebShellAssistantFeedbackRating;
  onAssistantFeedbackRate?: (
    rating: WebShellAssistantFeedbackRating | null,
  ) => void;
  isLocateFlashing?: boolean;
  customFooterInfo?: WebShellAssistantTurnFooterRenderInfo;
  turnSources?: readonly WebShellSource[];
  onSourceOpen?: (source: WebShellSource) => void;
  displayContent?: string;
  copySource?: RefObject<HTMLDivElement | null>;
}

// 【補足】memo() で包むと、props が浅い比較で変わらない限り再描画をスキップする（長い会話での性能対策）。
// 分割代入の `= false` などは props 未指定時の既定値。
export const AssistantMessage = memo(function AssistantMessage({
  hookTurn,
  content,
  author,
  agentMessage,
  isStreaming,
  timestamp,
  onBranchSession,
  showFooterActions = false,
  footerAlwaysVisible = false,
  showBranchAction = false,
  showAssistantFeedback = false,
  assistantFeedbackRating,
  onAssistantFeedbackRate,
  isLocateFlashing = false,
  customFooterInfo,
  turnSources,
  onSourceOpen,
  displayContent = content,
  copySource,
}: AssistantMessageProps) {
  const { t } = useI18n();
  const renderMode = useTranscriptRenderMode();
  const documentMode = renderMode === 'document';
  const { renderAssistantTurnFooter } = useWebShellCustomization();
  const contentRef = useRef<HTMLDivElement>(null);
  const [copied, flashCopied] = useCopiedFlash();
  const [markdownCopied, flashMarkdownCopied] = useCopiedFlash();
  const [branchPending, setBranchPending] = useState(false);
  // An agent reply of only whitespace or invisible characters (a leader's
  // U+200B, recorded before the daemon classified it) shows no bubble text;
  // a squad leader's such reply is its `no_action` line.
  // 日本語
  // 空白や不可視文字（リーダーが送る U+200B。デーモンが分類する前に記録されたもの）だけのエージェント返信は
  // 吹き出しに本文を出さない。スクワッド（squad: エージェントのチーム）リーダーのそうした返信は
  // 「対応不要（no_action）」の 1 行として表示する。
  const blankAgentReply =
    agentMessage?.kind === 'agent_message' &&
    !isStreaming &&
    isBlankAgentText(content);
  // 【補足】フッター（コピー等のボタン行）を出す条件: 本文があり、空返信でなく、生成完了済み（フック統計がある場合は生成中でも可）、
  // 表示すべき要素（アクション/フック統計/出典）があり、かつドキュメントモード（`/export html` の静的出力）でないこと。
  const showFooter =
    !!content &&
    !blankAgentReply &&
    (!isStreaming || hookTurn !== undefined) &&
    (showFooterActions ||
      hookTurn !== undefined ||
      (turnSources?.length ?? 0) > 0) &&
    !documentMode;
  // 【補足】ホストアプリが useWebShellCustomization で独自フッターを注入できる拡張ポイント。
  const customFooter = useMemo(
    () =>
      customFooterInfo
        ? renderAssistantTurnFooter?.(customFooterInfo)
        : undefined,
    [customFooterInfo, renderAssistantTurnFooter],
  );
  const handleBranch = useCallback(async () => {
    if (!onBranchSession || branchPending) return;
    setBranchPending(true);
    try {
      await onBranchSession();
    } catch {
      // host owns error surfacing
      // エラーの表示はホスト側（onBranchSession の実装側）の責任なので、ここでは握りつぶす。
    } finally {
      setBranchPending(false);
    }
  }, [branchPending, onBranchSession]);
  // 【補足】コピー処理。'markdown' は原文をそのまま、'text' は描画済み DOM 全体を選択範囲（Range）にして
  // getSelectedReplyText で見た目どおりのプレーンテキストを抽出する（取れなければ原文にフォールバック）。
  // 成功時は数秒間チェックマークを表示（useCopiedFlash）、失敗時は警告ログ。
  const handleCopy = useCallback(
    (format: 'text' | 'markdown') => {
      let value = content;
      if (format === 'text') {
        const body = (copySource ?? contentRef).current;
        if (!body) return;
        const range = body.ownerDocument.createRange();
        range.selectNodeContents(body);
        const extracted = getSelectedReplyText(body, range);
        value = extracted && extracted.trim() ? extracted : content;
      }
      void writeClipboardText(value)
        .then(format === 'text' ? flashCopied : flashMarkdownCopied)
        .catch(warnClipboardWriteFailure);
    },
    [content, copySource, flashCopied, flashMarkdownCopied],
  );
  // Clicking the lit icon clears the mark; clicking the other one switches it.
  // 点灯中のアイコンを押すと評価を解除し、もう一方を押すと評価を切り替える。
  const handleFeedback = useCallback(
    (
      rating: WebShellAssistantFeedbackRating,
      event: ReactMouseEvent<HTMLButtonElement>,
    ) => {
      if (!onAssistantFeedbackRate) return;
      onAssistantFeedbackRate(
        assistantFeedbackRating === rating ? null : rating,
      );
      // A pointer click leaves the button focused, and the row's
      // `:focus-within` rule would then pin this hover-only row open after the
      // pointer leaves. Keyboard activation reports detail 0, so it keeps focus
      // and the row stays reachable from the keyboard.
      // 日本語
      // マウスでクリックするとボタンにフォーカスが残り、行の `:focus-within` ルールのせいで
      // ホバー時だけ出すはずの行が、ポインタが離れた後も開いたままになる。キーボード操作では
      // detail が 0 になるので、その場合はフォーカスを保ち、行をキーボードから操作できるままにする。
      if (event.detail > 0) event.currentTarget.blur();
    },
    [assistantFeedbackRating, onAssistantFeedbackRate],
  );
  const feedbackButtonClass = useCallback(
    (rating: WebShellAssistantFeedbackRating) => {
      const activeClass =
        rating === 'up'
          ? styles.feedbackButtonActiveUp
          : styles.feedbackButtonActiveDown;
      return `${styles.copyButton} ${styles.feedbackButton}${
        assistantFeedbackRating === rating ? ` ${activeClass}` : ''
      }`;
    },
    [assistantFeedbackRating],
  );
  const squadName =
    agentMessage?.kind === 'agent_message'
      ? agentMessage.author?.squadName
      : undefined;
  // The squad shown beside the author: the one it leads, or the one whose
  // leader it answered as a member. Only the leader's counts for no_action.
  // 日本語
  // 作者の横に出すスクワッド名: 自分が率いるスクワッド、またはメンバーとして回答したスクワッド。
  // no_action 判定に使うのはリーダーの場合（squadName）だけ。
  const squadLabel =
    squadName ??
    (agentMessage?.kind === 'agent_message'
      ? agentMessage.author?.memberSquadName
      : undefined);
  if (
    agentMessage?.kind === 'agent_message' &&
    (agentMessage.squadOutcome === 'no_action' ||
      (blankAgentReply &&
        !!squadName &&
        (agentMessage.status ?? 'completed') === 'completed'))
  ) {
    // A squad leader that decided nothing was needed: one muted line, not a
    // message: the squad's tag, then a plain sentence. The sentence is in the
    // main dictionary so exported transcripts can show it (the collaboration
    // dictionary is stubbed there).
    // 日本語
    // 何もする必要がないと判断したスクワッドリーダー: メッセージではなく控えめな 1 行
    // （スクワッドのタグ + 平文）を表示する。この文言はメイン辞書にあるので、エクスポートされた
    // トランスクリプトでも表示できる（コラボレーション用辞書はトランスクリプトではスタブ化されている）。
    // 【補足】t() は翻訳が無いとキー文字列をそのまま返すため、キーと一致したら '—' を表示する。
    const noActionKey = 'agentMessage.noAction';
    const noActionLabel = t(noActionKey, {
      name: author?.name ?? agentMessage.author?.name ?? '',
    }).trim();
    return (
      <div
        className={styles.squadNoAction}
        data-squad-outcome="no_action"
        role="note"
      >
        {squadName && <SquadTag name={squadName} />}
        <span className={styles.squadNoActionText}>
          {noActionLabel === noActionKey ? '—' : noActionLabel}
        </span>
      </div>
    );
  }
  // 【補足】通常の返信描画: 作者 → 本文（選択コピー対応の Markdown）→ エージェント詳細 → カスタムフッター → フッター。
  // SelectionCopyMenu は、本文の一部を選択したときにコピー用メニューを出す（対話モードかつ生成完了時のみ）。
  return (
    <div className={styles.message}>
      {author && (
        <div className={styles.author}>
          <AuthorAvatar name={author.name} color={author.color} />
          <span className={styles.authorName}>{author.name}</span>
          {squadLabel && <SquadTag name={squadLabel} />}
        </div>
      )}
      {content && !blankAgentReply && (
        <div
          ref={contentRef}
          className={`${styles.content}${
            isLocateFlashing ? ` ${flashStyles.flash}` : ''
          }`}
        >
          <SelectionCopyMenu
            className={styles.contentBody}
            content={displayContent}
            enabled={renderMode === 'interactive' && !isStreaming}
          >
            <Markdown
              content={displayContent}
              source="assistant"
              isStreaming={isStreaming}
            />
          </SelectionCopyMenu>
        </div>
      )}
      {agentMessage?.kind === 'agent_message' && (
        <AgentMessageDetails meta={agentMessage} />
      )}
      {customFooter && (
        <div className={styles.customFooter}>{customFooter}</div>
      )}
      {showFooter && (
        <TooltipProvider delayDuration={300} disableHoverableContent>
          <div
            className={`${styles.messageFooter}${footerAlwaysVisible ? ` ${styles.messageFooterVisible}` : ''}`}
          >
            {showFooterActions && (
              <>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      className={styles.copyButton}
                      aria-label={t('assistant.copyContent')}
                      onClick={() => handleCopy('text')}
                    >
                      {copied ? <CheckIcon /> : <CopyIcon />}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top" variant="black">
                    {t('assistant.copyContent')}
                  </TooltipContent>
                </Tooltip>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      className={styles.copyButton}
                      aria-label={t('assistant.copyMarkdownSource')}
                      onClick={() => handleCopy('markdown')}
                    >
                      {markdownCopied ? <CheckIcon /> : <MarkdownIcon />}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top" variant="black">
                    {t('assistant.copyMarkdownSource')}
                  </TooltipContent>
                </Tooltip>
              </>
            )}
            {showFooterActions && showAssistantFeedback && (
              <>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      className={feedbackButtonClass('up')}
                      aria-label={t('assistant.satisfied')}
                      aria-pressed={assistantFeedbackRating === 'up'}
                      onClick={(event) => handleFeedback('up', event)}
                    >
                      <ThumbsUpIcon />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top" variant="black">
                    {t('assistant.satisfied')}
                  </TooltipContent>
                </Tooltip>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      className={feedbackButtonClass('down')}
                      aria-label={t('assistant.dissatisfied')}
                      aria-pressed={assistantFeedbackRating === 'down'}
                      onClick={(event) => handleFeedback('down', event)}
                    >
                      <ThumbsDownIcon />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top" variant="black">
                    {t('assistant.dissatisfied')}
                  </TooltipContent>
                </Tooltip>
              </>
            )}
            {showFooterActions && showBranchAction && onBranchSession && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    className={`${styles.copyButton} ${styles.branchButton}`}
                    aria-label={t('assistant.branch')}
                    disabled={branchPending}
                    onClick={() => void handleBranch()}
                  >
                    <SplitIcon aria-hidden="true" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top" variant="black">
                  {t('assistant.branch')}
                </TooltipContent>
              </Tooltip>
            )}
            {hookTurn && <HookStatistics turn={hookTurn} />}
            {turnSources?.length ? (
              <TurnSources sources={turnSources} onOpen={onSourceOpen} />
            ) : null}
            {showFooterActions && timestamp !== undefined && (
              <span className={styles.footerTime} aria-hidden="true">
                {formatTimestamp(timestamp)}
              </span>
            )}
          </div>
        </TooltipProvider>
      )}
    </div>
  );
});

// 【補足】以下 3 つはフッターボタン用のインライン SVG アイコン（コピー / Markdown コピー / コピー完了）。
function CopyIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M5.2 4.4V3.2c0-.7.5-1.2 1.2-1.2h5.4c.7 0 1.2.5 1.2 1.2v5.4c0 .7-.5 1.2-1.2 1.2h-1.2"
        fill="none"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.3"
      />
      <rect
        x="3"
        y="5.2"
        width="7.8"
        height="7.8"
        rx="1.2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
      />
    </svg>
  );
}

function MarkdownIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="1" y="3" width="14" height="10" rx="1.2" />
      <path d="M3.5 10V6l2 2 2-2v4M11 6v4m-1.5-1.5L11 10l1.5-1.5" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="m3.5 8.3 3 3L12.8 5"
        fill="none"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.6"
      />
    </svg>
  );
}

// 【補足】ThinkingMessage の props。generateContent は翻訳ボタン用の LLM 生成関数（無ければボタンを出さない）。
interface ThinkingMessageProps {
  content: string;
  author?: DaemonMessageAuthor;
  isStreaming?: boolean;
  /** A subagent's thought, drawn outside its tool card. （サブエージェントの思考。ツールカードの外に描画される。） */
  fromSubagent?: boolean;
  timestamp?: number;
  isLocateFlashing?: boolean;
  generateContent?: SessionContentGenerator;
}

// 【補足】セッションのモデルに 1 回限りのプロンプトを投げ、結果をイベント列で返す関数の型。
// AsyncGenerator は `for await (const ev of gen)` で逐次受け取れる非同期イテレータ（Java の Stream とは異なり pull 型・非同期）。
// signal（AbortSignal）で途中キャンセルできる。イベントは thinking / delta（差分テキスト）/ done / error。
export type SessionContentGenerator = (
  prompt: string,
  opts?: { signal?: AbortSignal },
) => AsyncGenerator<DaemonSessionGenerationEvent>;

interface ThinkingTranslation {
  text: string;
  inputTokens?: number;
  outputTokens?: number;
}

// 【補足】翻訳結果のモジュール全体キャッシュ（最大 200 件）。キーは「モード:言語:原文」。
// Map は挿入順を保持するので、「削除してから再挿入」で最近使ったものを末尾へ移し、
// 上限超過時は先頭（最も古い）を捨てる、簡易 LRU（Least Recently Used）キャッシュになっている。
const thinkingTranslationCache = new Map<string, ThinkingTranslation>();
const THINKING_TRANSLATION_CACHE_MAX_ENTRIES = 200;

function cacheThinkingTranslation(
  key: string,
  translation: ThinkingTranslation,
): void {
  thinkingTranslationCache.delete(key);
  thinkingTranslationCache.set(key, translation);
  if (thinkingTranslationCache.size <= THINKING_TRANSLATION_CACHE_MAX_ENTRIES) {
    return;
  }
  const oldestKey = thinkingTranslationCache.keys().next().value;
  if (oldestKey !== undefined) thinkingTranslationCache.delete(oldestKey);
}

interface ThinkingSummaryHeaderProps {
  thinkingActive: boolean;
  thinkingExpanded: boolean;
  documentMode: boolean;
  /** Pre-localized running/done label, including the elapsed duration. （翻訳済みの「思考中/思考完了」ラベル。経過時間を含む。） */
  summaryText: string;
  /** Whose thought this is, in a transcript with several agents. （複数エージェントがいるトランスクリプトで、誰の思考かを示す名前。） */
  authorName?: string;
  /**
   * Thought content for the zh-CN translate button. Omitted while streaming —
   * the button is hidden then — so streamed content growth does not defeat the
   * summary header's memo boundary.
   *
   * 日本語
   * 簡体中国語の翻訳ボタン用の思考テキスト。ストリーミング中は省略する（その間ボタンは非表示）。
   * こうすることで、ストリーミングで本文が伸びるたびにヘッダーの memo が無効化されるのを防ぐ。
   */
  translateContent?: string;
  showTranslateButton: boolean;
  hideTranslateWhenClosed: boolean;
  generateContent?: SessionContentGenerator;
  onToggle: () => void;
}

/**
 * Collapsed thinking row: label, elapsed duration, and the streaming shine.
 * Memoized so streamed thought deltas re-render only the expanded body (or
 * nothing when collapsed) instead of this header on every chunk.
 *
 * 日本語
 * 折りたたまれた思考の行: ラベル、経過時間、ストリーミング中の光る演出。
 * memo 化しているので、思考の差分が届いても再描画されるのは展開中の本文だけ
 * （折りたたみ中なら何も再描画しない）で、チャンクごとにこのヘッダーを描き直さない。
 * 【補足】ヘッダー全体のクリックで開閉。ドキュメントモード（エクスポート HTML）では開閉不可。
 */
const ThinkingSummaryHeader = memo(function ThinkingSummaryHeader({
  thinkingActive,
  thinkingExpanded,
  documentMode,
  summaryText,
  authorName,
  translateContent,
  showTranslateButton,
  hideTranslateWhenClosed,
  generateContent,
  onToggle,
}: ThinkingSummaryHeaderProps) {
  const { t } = useI18n();
  const summaryRef = useRef<HTMLButtonElement>(null);
  return (
    <div
      className={`${styles.thinkingHeader}${
        thinkingExpanded ? ` ${styles.thinkingHeaderExpanded}` : ''
      }`}
      onClick={(event) => {
        if (
          !documentMode &&
          event.currentTarget.contains(event.target as Node)
        ) {
          onToggle();
        }
      }}
    >
      <button
        ref={summaryRef}
        type="button"
        disabled={documentMode}
        tabIndex={documentMode ? -1 : undefined}
        className={styles.thinkingSummary}
        aria-expanded={documentMode ? undefined : thinkingExpanded}
        title={
          documentMode
            ? undefined
            : thinkingExpanded
              ? t('thinking.collapse')
              : t('thinking.expand')
        }
      >
        <span className={styles.thinkingSummaryIcon} aria-hidden="true">
          <ThinkingDoneIcon />
        </span>
        {authorName && (
          <span className={styles.thinkingAuthor}>{authorName}</span>
        )}
        <span
          className={
            thinkingActive
              ? `${styles.thinkingSummaryText} ${styles.thinkingSummaryTextActive}`
              : styles.thinkingSummaryText
          }
        >
          {summaryText}
        </span>
      </button>
      {showTranslateButton &&
        translateContent !== undefined &&
        generateContent && (
          <ThinkingTranslateButton
            content={translateContent}
            generateContent={generateContent}
            className={styles.translateButton}
            hideWhenClosed={hideTranslateWhenClosed}
            fallbackFocusRef={summaryRef}
          />
        )}
      <span
        className={
          thinkingExpanded
            ? styles.thinkingChevronDown
            : styles.thinkingChevronRight
        }
        aria-hidden="true"
      />
    </div>
  );
});

// 【補足】思考ブロック全体。経過時間の計測ロジック:
// 1. startTimeRef: メッセージのタイムスタンプ（無ければマウント時刻）を開始時刻とする。
// 2. ストリーミング中は 1 秒ごとに now を更新して「思考中 Ns」を表示。
// 3. ストリーミング中を一度でも観測した後に終わったら finishedAt を記録し、所要時間を固定表示。
//    （履歴から読み込んだ完了済み思考は所要時間が不明なので、時間なしのラベルになる）
// 翻訳ボタンは UI 言語が中国語（簡体/繁体）で、生成完了済みかつ generateContent がある場合のみ表示。
export const ThinkingMessage = memo(function ThinkingMessage({
  content,
  author,
  isStreaming,
  fromSubagent,
  timestamp,
  isLocateFlashing = false,
  generateContent,
}: ThinkingMessageProps) {
  const { language, t } = useI18n();
  const transcriptRenderMode = useTranscriptRenderMode();
  const documentMode = transcriptRenderMode === 'document';
  const documentExpanded = useTranscriptDocumentExpanded();
  const [thinkingExpanded, setThinkingExpanded] = useState(false);
  const [rewritten, onRewrittenChange] = useThinkingBodyRewrite(content);
  const showThinking = documentMode ? documentExpanded : thinkingExpanded;
  const thinkingActive = isStreaming === true;
  const startTimeRef = useRef(timestamp ?? Date.now());
  const sawActiveRef = useRef(thinkingActive);
  const [now, setNow] = useState(() => Date.now());
  const [finishedAt, setFinishedAt] = useState<number | null>(null);
  // `content` grows on every streamed chunk; keying on the boolean instead of
  // the string keeps the timer effect from tearing down and re-creating the
  // interval per chunk, while still starting once content first appears.
  // 日本語
  // `content` はストリーミングのチャンクごとに伸びる。文字列ではなく真偽値を依存配列に使うことで、
  // チャンクごとにタイマーの effect が破棄・再作成されるのを防ぎつつ、最初に内容が現れた時点で開始できる。
  const hasContent = Boolean(content);

  useEffect(() => {
    if (!hasContent || !thinkingActive) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [hasContent, thinkingActive]);

  useEffect(() => {
    if (!content) return;
    if (thinkingActive) {
      sawActiveRef.current = true;
      setFinishedAt(null);
      return;
    }
    if (sawActiveRef.current && finishedAt === null) {
      setFinishedAt(Date.now());
    }
  }, [content, finishedAt, thinkingActive]);

  const thinkingDurationMs =
    thinkingActive || finishedAt !== null
      ? (thinkingActive ? now : finishedAt!) - startTimeRef.current
      : undefined;
  const thinkingSummaryKey = getThinkingSummaryKey({
    isStreaming,
    durationMs: thinkingDurationMs,
  });
  const thinkingDuration =
    thinkingDurationMs !== undefined
      ? formatThinkingDuration(thinkingDurationMs)
      : '';

  const handleToggle = useCallback(() => {
    if (!documentMode) setThinkingExpanded((v) => !v);
  }, [documentMode]);

  const summaryText = t(
    thinkingSummaryKey,
    thinkingDuration ? { duration: thinkingDuration } : {},
  );

  return (
    <div
      className={`${styles.message}${
        isLocateFlashing ? ` ${flashStyles.flash}` : ''
      }`}
    >
      {content && (
        <div className={styles.thinking}>
          <div className={styles.thinkingBody}>
            <ThinkingSummaryHeader
              thinkingActive={thinkingActive}
              thinkingExpanded={showThinking}
              documentMode={documentMode}
              summaryText={summaryText}
              authorName={author?.name}
              translateContent={thinkingActive ? undefined : content}
              showTranslateButton={
                !documentMode &&
                (language === 'zh-CN' || language === 'zh-TW') &&
                !thinkingActive &&
                generateContent !== undefined
              }
              hideTranslateWhenClosed={!fromSubagent && rewritten}
              generateContent={generateContent}
              onToggle={handleToggle}
            />
            {showThinking && (
              <div className={styles.thinkingExpandedClip}>
                <div className={styles.thinkingExpandedInner}>
                  <div className={styles.thinkingExpandedWrap}>
                    <ThinkingBody
                      content={content}
                      isStreaming={isStreaming}
                      fromSubagent={fromSubagent}
                      onRewrittenChange={onRewrittenChange}
                    />
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
});

// 【補足】mode: 'translate' は思考の翻訳、'explain-shell' はシェルコマンドの解説（ToolApproval.tsx の承認画面から使う）。
// hideWhenClosed: ポップオーバーが閉じている間はボタン自体を隠す。fallbackFocusRef: ボタンが消えたときのフォーカス移動先。
interface ThinkingTranslateButtonProps {
  content: string;
  generateContent?: SessionContentGenerator;
  className?: string;
  mode?: 'translate' | 'explain-shell';
  hideWhenClosed?: boolean;
  fallbackFocusRef?: RefObject<HTMLButtonElement | null>;
}

// 【補足】翻訳/解説ボタン + ポップオーバー。開いたときに LLM へプロンプトを送り、ストリーミングで結果を表示する。
export function ThinkingTranslateButton({
  content,
  generateContent,
  className,
  mode = 'translate',
  hideWhenClosed,
  fallbackFocusRef,
}: ThinkingTranslateButtonProps) {
  const { language, t } = useI18n();
  const [translationOpen, setTranslationOpen] = useState(false);
  const [translation, setTranslation] = useState<ThinkingTranslation>();
  const [translationLoading, setTranslationLoading] = useState(false);
  const [translationThinking, setTranslationThinking] = useState(false);
  const [translationError, setTranslationError] = useState(false);
  const translationAbortRef = useRef<AbortController | undefined>(undefined);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const setTriggerRef = useCallback(
    (node: HTMLButtonElement | null) => {
      const previous = triggerRef.current;
      // A rewrite can remove the focused trigger after its popover has closed.
      // 書き換え（Mod による思考の書き換え等）で、ポップオーバーを閉じた後にフォーカス中のボタンが DOM から消えることがある。
      // 【補足】その場合はフォーカスが迷子にならないよう、代替要素（要約ボタン）へフォーカスを移す。
      if (
        !node &&
        previous &&
        getShadowAwareActiveElement(previous) === previous
      ) {
        fallbackFocusRef?.current?.focus({ preventScroll: true });
      }
      triggerRef.current = node;
    },
    [fallbackFocusRef],
  );

  // 【補足】アンマウント時に進行中の生成リクエストを中断（AbortController.abort()）する。
  useEffect(
    () => () => {
      translationAbortRef.current?.abort();
    },
    [],
  );

  // 【補足】翻訳/解説の実行:
  // 1. キャッシュにあれば（force でなければ）それを使って終了。
  // 2. 前回の生成を中断し、新しい AbortController を作る（最新の要求だけを有効にするため）。
  // 3. 対象言語を決めてプロンプトを組み立て、generateContent のイベントを for await で順に処理。
  //    thinking → 「考え中」表示、delta → テキストを追記、done → キャッシュに保存（トークン数も保持）、error → 例外。
  // 4. 途中で別の要求に置き換わったら（translationAbortRef が変わったら）黙って終了。
  // 5. done が来ないまま終わった場合や例外は、中断によるものでなければエラー表示にする。
  // 【補足】プロンプト文字列は英語のまま LLM に送る（出力言語だけ targetLanguage で指定）。
  const translate = useCallback(
    async (force = false) => {
      if (!generateContent || (translationLoading && !force)) return;
      const cacheKey = `${mode}:${language}:${content}`;
      const cached = thinkingTranslationCache.get(cacheKey);
      if (cached && !force) {
        cacheThinkingTranslation(cacheKey, cached);
        setTranslation(cached);
        return;
      }

      if (force) thinkingTranslationCache.delete(cacheKey);
      translationAbortRef.current?.abort();
      const controller = new AbortController();
      translationAbortRef.current = controller;
      setTranslation({ text: '' });
      setTranslationThinking(false);
      setTranslationError(false);
      setTranslationLoading(true);
      let text = '';
      let completed = false;
      try {
        const targetLanguage =
          language === 'zh-TW'
            ? 'Traditional Chinese'
            : language === 'zh-CN'
              ? 'Simplified Chinese'
              : 'English';
        const prompt =
          mode === 'explain-shell'
            ? `Explain the following shell command in ${targetLanguage}. Describe what it does and call out any notable risks. Be concise and output only the explanation.\n\n\`\`\`shell\n${content}\n\`\`\``
            : `Translate the following model reasoning into ${targetLanguage}. Preserve its meaning and Markdown formatting. Output only the translation.\n\n${content}`;
        for await (const event of generateContent(prompt, {
          signal: controller.signal,
        })) {
          if (translationAbortRef.current !== controller) return;
          if (event.type === 'thinking') {
            setTranslationThinking(true);
          } else if (event.type === 'delta') {
            setTranslationThinking(false);
            text += event.text;
            setTranslation({ text });
          } else if (event.type === 'done') {
            if (!text.trim()) throw new Error('Translation was empty');
            completed = true;
            const result = {
              text,
              inputTokens: event.inputTokens,
              outputTokens: event.outputTokens,
            };
            cacheThinkingTranslation(cacheKey, result);
            setTranslation(result);
          } else if (event.type === 'error') {
            throw new Error(event.message);
          }
        }
        if (!completed) throw new Error('Translation stream ended early');
      } catch {
        if (!controller.signal.aborted) setTranslationError(true);
      } finally {
        if (translationAbortRef.current === controller) {
          translationAbortRef.current = undefined;
          setTranslationThinking(false);
          setTranslationLoading(false);
        }
      }
    },
    [content, generateContent, language, mode, translationLoading],
  );

  const handleTranslationOpenChange = useCallback(
    (open: boolean) => {
      setTranslationOpen(open);
      if (open) void translate();
    },
    [translate],
  );

  // 【補足】生成中なら中断、完了後なら閉じる（同じボタンで兼用）。
  const handleCancelOrCloseTranslation = useCallback(() => {
    const controller = translationAbortRef.current;
    translationAbortRef.current = undefined;
    controller?.abort();
    setTranslationThinking(false);
    setTranslationLoading(false);
    setTranslationOpen(false);
  }, []);

  // 【補足】非表示になった時点で生成中なら中断する。
  const hidden = hideWhenClosed && !translationOpen;
  useEffect(() => {
    if (hidden && translationAbortRef.current) handleCancelOrCloseTranslation();
  }, [hidden, handleCancelOrCloseTranslation]);

  if (hidden) return null;

  return (
    <Popover open={translationOpen} onOpenChange={handleTranslationOpenChange}>
      <PopoverTrigger asChild>
        <button
          ref={setTriggerRef}
          type="button"
          className={className}
          title={t(
            mode === 'explain-shell'
              ? 'approval.explain'
              : 'thinking.translate',
          )}
          data-approval-shortcuts-ignore={
            mode === 'explain-shell' && translationOpen ? '' : undefined
          }
          onClick={(event) => event.stopPropagation()}
        >
          {mode === 'explain-shell' && <LightbulbIcon aria-hidden="true" />}
          {t(
            mode === 'explain-shell'
              ? 'approval.explain'
              : 'thinking.translate',
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        onCloseAutoFocus={(event) => {
          const fallback = fallbackFocusRef?.current;
          if (
            hideWhenClosed &&
            fallback &&
            isFocusUnclaimed(fallback.getRootNode())
          ) {
            event.preventDefault();
            fallback.focus({ preventScroll: true });
          }
        }}
        // A width utility lets tailwind-merge drop PopoverContent's default w-72;
        // a CSS-module width ties on specificity and loses when utilities load later.
        // 幅は Tailwind のユーティリティで指定すると、tailwind-merge が PopoverContent 既定の w-72 を取り除いてくれる。
        // CSS Modules で幅を指定すると詳細度が同じになり、ユーティリティ CSS が後から読み込まれると負けてしまう。
        className={`${styles.translationPopover} w-[min(480px,calc(100vw-32px))]`}
        data-approval-shortcuts-ignore={
          mode === 'explain-shell' ? '' : undefined
        }
      >
        <div className={styles.translationTitle}>
          {t(
            mode === 'explain-shell'
              ? 'approval.explanation'
              : 'thinking.translation',
          )}
        </div>
        {translationError ? (
          <div className={styles.translationError}>
            {t(
              mode === 'explain-shell'
                ? 'approval.explanationFailed'
                : 'thinking.translationFailed',
            )}
          </div>
        ) : translation?.text ? (
          <div
            className={`${styles.thinkingExpandedWrap} ${styles.translationContent}`}
          >
            <Markdown
              content={translation.text}
              source={mode === 'explain-shell' ? 'assistant' : 'thinking'}
              isStreaming={translationLoading}
            />
          </div>
        ) : (
          <div className={styles.translationPending}>
            {t(
              translationThinking
                ? mode === 'explain-shell'
                  ? 'approval.explanationThinking'
                  : 'thinking.translationThinking'
                : mode === 'explain-shell'
                  ? 'approval.explaining'
                  : 'thinking.translating',
            )}
          </div>
        )}
        <div className={styles.translationFooter}>
          <div className={styles.translationUsage}>
            {!translationLoading && translation?.text && (
              <>
                <span>
                  {t('thinking.inputTokens', {
                    count: translation.inputTokens ?? '--',
                  })}
                </span>
                <span>
                  {t('thinking.outputTokens', {
                    count: translation.outputTokens ?? '--',
                  })}
                </span>
              </>
            )}
          </div>
          <div className={styles.translationActions}>
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => void translate(true)}
            >
              {t(
                mode === 'explain-shell'
                  ? 'approval.reExplain'
                  : 'thinking.retranslate',
              )}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={
                !translationLoading && !translation?.text && !translationError
              }
              onClick={handleCancelOrCloseTranslation}
            >
              {t(
                translationLoading
                  ? 'thinking.cancelTranslation'
                  : 'thinking.closeTranslation',
              )}
            </Button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

// 【補足】思考ラベルの i18n キーを決める: 生成中 → running、1 秒未満で完了 → doneBriefly、それ以外 → done。
export function getThinkingSummaryKey({
  isStreaming,
  durationMs,
}: {
  isStreaming?: boolean;
  durationMs?: number;
}): 'thinking.running' | 'thinking.done' | 'thinking.doneBriefly' {
  if (isStreaming) return 'thinking.running';
  return durationMs !== undefined && durationMs < 1_000
    ? 'thinking.doneBriefly'
    : 'thinking.done';
}

// 【補足】経過ミリ秒を「Ns」「Nm」「Nm Ns」形式に整形する（最低 1 秒）。例: 75000 → "1m 15s"。
export function formatThinkingDuration(ms: number): string {
  const totalSec = Math.max(1, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return sec > 0 ? `${min}m ${sec}s` : `${min}m`;
}

// 【補足】思考ラベル横の電球アイコン（SVG）。
export function ThinkingDoneIcon() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 18 18"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M7.2 15.2h4"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
      />
      <path
        d="M6.5 13.1h5.4"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
      />
      <path
        d="M9.1 2.8c-3 0-5.1 2.3-5.1 5 0 1.7.8 3.1 2.1 4 .5.4.8.8.8 1.4h4.5c0-.6.3-1 .8-1.4 1.3-.9 2.1-2.3 2.1-4 0-.8-.2-1.6-.6-2.3"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M13.2 1.8 14 3.6l1.8.8-1.8.8-.8 1.8-.8-1.8-1.8-.8 1.8-.8.8-1.8Z"
        fill="currentColor"
      />
    </svg>
  );
}
