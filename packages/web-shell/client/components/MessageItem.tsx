// 【補足】このファイルの役割: 会話トランスクリプト中の 1 メッセージ（1 行）を描画するディスパッチャー。
// message.role（user / assistant / thinking / tool_group / plan / system / user_shell / btw /
// insight_progress / insight_ready / insight_error）に応じて messages/ 配下の専用コンポーネントを選び、
// さらに次の共通処理を被せる:
//   1. ErrorBoundary で 1 メッセージ単位に描画エラーを隔離する（1 件の失敗で画面全体を壊さない）
//   2. テキスト選択を再有効化するラッパー（data-user-selectable）
//   3. MessageTimestamp（ホバー時刻表示・コピー/編集/削除/ターン呼び出し一覧ボタン）
// MessageList.tsx から各メッセージについて呼ばれる。長い会話でも再描画を抑えるため、
// React.memo + 独自比較関数 areMessageItemPropsEqual() で props が実質同じなら再描画をスキップする。
import {
  memo,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactElement,
} from 'react';
import type {
  ACPToolCall,
  Message,
  PermissionRequest,
  TodoItem,
  ToolGroupMessage,
} from '../adapters/types';
import type { DaemonContextMemoryDetail } from '@qwen-code/web-shell/daemon-react-sdk';
import { CompactModeContext } from '../WebShellContexts';
import type {
  WebShellAssistantFeedbackRating,
  WebShellAssistantTurnFooterRenderInfo,
  WebShellSource,
} from '../customization';
import { useI18n } from '../i18n';
import { ErrorBoundary } from './ErrorBoundary';
import { MessageTimestamp } from './MessageTimestamp';
import { UserMessage } from './messages/UserMessage';
import { QuestionAnswerMessage } from './messages/QuestionAnswerMessage';
import {
  extractText,
  getQuestionAnswerResult,
  isCompletedAskUserQuestion,
} from './messages/toolFormatting';
import {
  ThinkingMessage,
  type SessionContentGenerator,
} from './messages/AssistantMessage';
import { AssistantMessageRow } from './messages/AssistantMessageRow';
import { SystemMessage } from './messages/SystemMessage';
import { ToolGroup } from './messages/ToolGroup';
import type { TurnOutputOpenRequest } from './artifacts/TurnOutputs';
import { isSummaryRunId } from './summaryRunId';
import { PlanMessage } from './messages/PlanMessage';
import { BtwMessage } from './messages/BtwMessage';
import { UserShellMessage } from './messages/UserShellMessage';
import { InsightProgress } from './InsightProgress';
import { InsightReady } from './InsightReady';
import type {
  AttachmentPreviewRequest,
  DaemonAssistantMessage,
} from '../adapters/messageTypes';
import { isTurnCallsPrompt, useOpenTurnCalls } from '../turnCallsContext';
import { HookStatistics } from './messages/HookStatistics';
import type { HookStatisticsTurn } from './messages/hook-statistics-context';

// 【補足】props の多くは「あれば該当ボタン/機能を表示する」オプションのコールバック。
// 追加・変更したら下の areMessageItemPropsEqual() にも比較を足さないと、変更が画面に反映されない点に注意。
interface MessageItemProps {
  hookTurn?: HookStatisticsTurn;
  message: Message;
  pendingApproval?: PermissionRequest | null;
  /** Run /context detail, exactly like typing it (context-usage panels). （/context detail を、入力したのと全く同じように実行する（コンテキスト使用量パネル用）） */
  onShowContextDetail?: () => void;
  /** Open a context instruction file in a read-only preview. （コンテキスト指示ファイル（QWEN.md 等）を読み取り専用プレビューで開く） */
  onOpenMemoryFile?: (
    file: DaemonContextMemoryDetail,
    workspaceCwd: string,
  ) => void;
  onLocateBackgroundSource?: (messageId: string, callId?: string) => boolean;
  /** Click an uploaded image in a user message to preview it in the right panel. （ユーザーメッセージ内のアップロード画像をクリックして右パネルでプレビューする） */
  onImagePreview?: (src: string, alt?: string) => void;
  onAttachmentPreview?: (file: AttachmentPreviewRequest) => void;
  onTurnOutputOpen?: (request: TurnOutputOpenRequest) => void;
  onToolResultOpen?: (itemId: string) => void;
  onInsightReportOpen?: (path: string) => void;
  workspaceCwd?: string;
  showRetryHint?: boolean;
  onRetryClick?: () => void;
  sendFailed?: boolean;
  sendFailedStatus?: 'failed' | 'uncertain';
  onRetrySend?: () => void;
  /**
   * Open the in-place editor for this user message. Return `true` when a host
   * owns the edit lifecycle — then the inline editor stays closed.
   *
   * 日本語
   * このユーザーメッセージのその場編集エディターを開く。ホストが編集のライフサイクルを自前で
   * 管理する場合は `true` を返す — その場合インラインエディターは閉じたままになる。
   */
  onEditUserMessage?: () => boolean | void;
  onDeleteMessage?: () => void;
  deleteMessageDisabled?: boolean;
  /**
   * Send the text the user confirmed in the inline editor. Resolves `false`
   * when the resend was refused or failed; the editor stays open then.
   *
   * 日本語
   * インラインエディターでユーザーが確定したテキストを送信する。再送信が拒否・失敗した場合は
   * `false` で解決する。そのときエディターは開いたままになる。
   * 【補足】戻り値型 `boolean | void | Promise<boolean | void>` は同期・非同期どちらの実装も受け付けるため。
   */
  onSubmitUserMessageEdit?: (
    content: string,
  ) => boolean | void | Promise<boolean | void>;
  onBranchSession?: (branchRecordId?: string) => void | Promise<void>;
  branchRecordId?: string;
  showAssistantActions?: boolean;
  assistantFooterAlwaysVisible?: boolean;
  showAssistantBranch?: boolean;
  /** Turn id marks are keyed by; unset hides the marks for this message. （評価マーク（フィードバック）のキーとなるターン ID。未設定ならこのメッセージのマークを隠す） */
  assistantFeedbackTurnId?: string;
  /** Admitted prompt id of the turn; unset hides the marks for this message. （受理されたそのターンのプロンプト ID。未設定ならこのメッセージのマークを隠す） */
  assistantFeedbackPromptId?: string;
  assistantFeedbackRating?: WebShellAssistantFeedbackRating;
  onAssistantFeedbackRate?: (
    promptId: string,
    turnId: string,
    rating: WebShellAssistantFeedbackRating | null,
  ) => void;
  isLocateFlashing?: boolean;
  assistantTurnFooterInfo?: WebShellAssistantTurnFooterRenderInfo;
  turnSources?: readonly WebShellSource[];
  onSourceOpen?: (source: WebShellSource) => void;
  generateContent?: SessionContentGenerator;
}

// 【補足】memo(コンポーネント, 比較関数) は、比較関数が true を返すと再描画をスキップする（Java には無い React の最適化）。
export const MessageItem = memo(function MessageItem({
  message,
  pendingApproval,
  onShowContextDetail,
  onOpenMemoryFile,
  onLocateBackgroundSource,
  onImagePreview,
  onAttachmentPreview,
  onTurnOutputOpen,
  onToolResultOpen,
  onInsightReportOpen,
  workspaceCwd,
  showRetryHint = false,
  onRetryClick,
  sendFailed = false,
  sendFailedStatus,
  onRetrySend,
  onEditUserMessage,
  onDeleteMessage,
  deleteMessageDisabled,
  onSubmitUserMessageEdit,
  onBranchSession,
  branchRecordId,
  showAssistantActions = false,
  hookTurn,
  assistantFooterAlwaysVisible = false,
  showAssistantBranch = false,
  assistantFeedbackTurnId,
  assistantFeedbackPromptId,
  assistantFeedbackRating,
  onAssistantFeedbackRate,
  isLocateFlashing = false,
  assistantTurnFooterInfo,
  turnSources,
  onSourceOpen,
  generateContent,
}: MessageItemProps) {
  const { t } = useI18n();
  // The inline editor is owned here because the toggle (in the timestamp row)
  // and the edited bubble are siblings under this row.
  // インラインエディターの状態はここで持つ。切り替えボタン（タイムスタンプ行にある）と
  // 編集中の吹き出しが、この行の下で兄弟要素になっているため。
  const [editingUserMessage, setEditingUserMessage] = useState(false);
  // Held while the resend is in flight so the editor can show progress and
  // survive a refusal instead of dropping the user's text.
  // 再送信の処理中は保持し、エディターが進捗を表示でき、拒否されてもユーザーの入力テキストを
  // 失わずに済むようにする。
  const [submittingUserMessageEdit, setSubmittingUserMessageEdit] =
    useState(false);
  const openUserMessageEditor = useCallback(() => {
    if (onEditUserMessage?.() === true) return;
    setEditingUserMessage(true);
  }, [onEditUserMessage]);
  const closeUserMessageEditor = useCallback(() => {
    setEditingUserMessage(false);
  }, []);
  // 【補足】編集送信: Promise.resolve() で同期/非同期の戻り値を統一し、例外は false（失敗）扱いにする。
  // 結果が明示的な false でなければ成功とみなしてエディターを閉じる。
  const submitUserMessageEdit = useCallback(
    (content: string) => {
      if (!onSubmitUserMessageEdit) return;
      setSubmittingUserMessageEdit(true);
      void Promise.resolve(onSubmitUserMessageEdit(content))
        .catch(() => false)
        .then((accepted) => {
          setSubmittingUserMessageEdit(false);
          if (accepted !== false) setEditingUserMessage(false);
        });
    },
    [onSubmitUserMessageEdit],
  );
  // 【補足】親から受け取ったコールバックに、このメッセージ固有の引数（branchRecordId / promptId 等）を
  // 束縛した関数を useMemo で作る。依存が変わらない限り同じ関数インスタンスを返し、子の不要な再描画を防ぐ。
  const boundBranchSession = useMemo(
    () =>
      onBranchSession && branchRecordId
        ? () => onBranchSession(branchRecordId)
        : undefined,
    [onBranchSession, branchRecordId],
  );
  const boundFeedbackRate = useMemo(
    () =>
      onAssistantFeedbackRate && assistantFeedbackPromptId
        ? (rating: WebShellAssistantFeedbackRating | null) =>
            onAssistantFeedbackRate(
              assistantFeedbackPromptId,
              assistantFeedbackTurnId ?? '',
              rating,
            )
        : undefined,
    [
      onAssistantFeedbackRate,
      assistantFeedbackPromptId,
      assistantFeedbackTurnId,
    ],
  );
  const compactMode = useContext(CompactModeContext);
  // 【補足】ask_user_question ツール 1 件だけのツールグループで、回答済みのものは「質問と回答」として
  // ユーザー側（右寄せ）のスタイルで表示する。ユーザーメッセージと、ターン途中に注入されたメッセージ
  // （mid_turn_message_injected）も同様にユーザー風スタイル。
  const questionTool =
    message.role === 'tool_group' &&
    message.tools.length === 1 &&
    isCompletedAskUserQuestion(message.tools[0])
      ? message.tools[0]
      : undefined;
  const questionAnswer = questionTool
    ? getQuestionAnswerResult(questionTool)
    : null;
  const isUserStyled =
    !!questionAnswer ||
    message.role === 'user' ||
    (message.role === 'system' &&
      message.source === 'mid_turn_message_injected');
  const openTurnCalls = useOpenTurnCalls();
  // 【補足】即時実行関数（IIFE）で role ごとの本体要素を作る。switch (message.role) の各 case 内では
  // TypeScript が判別可能なユニオン型を絞り込むため、role 固有のプロパティ（tools, todos など）を型安全に参照できる。
  const body = ((): ReactElement | null => {
    switch (message.role) {
      case 'user':
        return (
          <UserMessage
            content={message.content}
            source={message.source}
            images={message.images}
            files={message.files}
            inputAnnotations={message.inputAnnotations}
            isLocateFlashing={isLocateFlashing}
            sendFailed={sendFailed}
            sendFailedStatus={sendFailedStatus}
            onRetrySend={onRetrySend}
            editing={editingUserMessage}
            submittingEdit={submittingUserMessageEdit}
            onEditSubmit={submitUserMessageEdit}
            onEditCancel={closeUserMessageEditor}
            onImagePreview={onImagePreview}
            onAttachmentPreview={onAttachmentPreview}
            author={message.author}
            sentFrom={message.sentFrom}
            sentTo={message.agentMessage?.sentTo}
          />
        );
      case 'assistant':
        return (
          <AssistantMessageRow
            messageId={message.id}
            hookTurn={hookTurn}
            content={message.content}
            author={message.author}
            agentMessage={message.agentMessage}
            isStreaming={message.isStreaming}
            timestamp={message.timestamp}
            onBranchSession={boundBranchSession}
            showFooterActions={showAssistantActions}
            footerAlwaysVisible={assistantFooterAlwaysVisible}
            showBranchAction={showAssistantBranch}
            showAssistantFeedback={assistantFeedbackPromptId !== undefined}
            assistantFeedbackRating={assistantFeedbackRating}
            onAssistantFeedbackRate={boundFeedbackRate}
            isLocateFlashing={isLocateFlashing}
            customFooterInfo={assistantTurnFooterInfo}
            turnSources={turnSources}
            onSourceOpen={onSourceOpen}
          />
        );
      case 'thinking':
        return (
          <ThinkingMessage
            content={message.content}
            author={message.author}
            isStreaming={message.isStreaming}
            fromSubagent={message.parentToolCallId !== undefined}
            timestamp={message.timestamp}
            isLocateFlashing={isLocateFlashing}
            generateContent={generateContent}
          />
        );
      case 'tool_group':
        // 【補足】未回答で本文テキストも無い質問ツールは何も表示しない。回答済みなら QuestionAnswerMessage で表示
        // （回答も本文も空なら非表示）。それ以外は通常の ToolGroup（ツール呼び出しの一覧/詳細パネル）。
        if (
          questionTool &&
          !questionAnswer &&
          !extractText(questionTool)?.trim()
        ) {
          return null;
        }
        if (questionAnswer && questionTool) {
          if (!questionAnswer.answers.length && !questionAnswer.text.trim())
            return null;
          return (
            <QuestionAnswerMessage
              tool={questionTool}
              result={questionAnswer}
              isLocateFlashing={isLocateFlashing}
            />
          );
        }
        return (
          <ToolGroup
            tools={message.tools}
            onTurnOutputOpen={onTurnOutputOpen}
            onToolResultOpen={onToolResultOpen}
            thoughts={message.thoughts}
            compactSummary={compactMode && isSummaryRunId(message.id)}
            pendingApproval={pendingApproval}
            workspaceCwd={workspaceCwd}
            isLocateFlashing={isLocateFlashing}
            generateContent={generateContent}
          />
        );
      case 'plan':
        return (
          <PlanMessage
            id={message.id}
            todos={message.todos}
            isLocateFlashing={isLocateFlashing}
          />
        );
      case 'system':
        return (
          <SystemMessage
            content={message.content}
            variant={message.variant}
            source={message.source}
            data={message.data}
            images={message.images}
            files={message.files}
            onShowContextDetail={onShowContextDetail}
            onOpenMemoryFile={onOpenMemoryFile}
            onLocateBackgroundSource={onLocateBackgroundSource}
            onImagePreview={onImagePreview}
            onAttachmentPreview={onAttachmentPreview}
            showRetryHint={showRetryHint && message.retryable === true}
            onRetryClick={onRetryClick}
          />
        );
      case 'user_shell':
        return (
          <UserShellMessage command={message.command} output={message.output} />
        );
      case 'btw':
        return (
          <BtwMessage
            question={message.question}
            answer={message.answer}
            isPending={message.isPending}
          />
        );
      case 'insight_progress':
        return (
          <InsightProgress
            progress={{
              stage: message.stage,
              progress: message.progress,
              detail: message.detail,
            }}
          />
        );
      case 'insight_ready':
        return (
          <InsightReady
            path={message.path}
            onInsightReportOpen={onInsightReportOpen}
          />
        );
      case 'insight_error':
        return (
          <div style={{ color: 'var(--error-color, #e06c75)' }}>
            {message.error}
          </div>
        );
      default:
        return null;
    }
  })();

  if (body === null) return null;

  // Isolate each message's render: a throw in Markdown/KaTeX/Mermaid/a tool
  // panel degrades to an inline notice rather than white-screening the whole
  // (embeddable) transcript. `resetKeys={[message]}` lets a streamed/edited/
  // retried update recover on its own; a stable broken message stays on the
  // fallback without looping.
  // 各メッセージの描画を隔離する: Markdown/KaTeX/Mermaid/ツールパネルでの例外は、（埋め込み可能な）
  // トランスクリプト全体を真っ白にするのではなく、その場の注意書きに格下げする。`resetKeys={[message]}` により、
  // ストリーミング・編集・再試行による更新で自動的に復帰でき、変化しない壊れたメッセージは
  // ループせず fallback のままになる。
  const safeBody = (
    <ErrorBoundary
      label={`message:${message.role}`}
      resetKeys={[message]}
      fallback={<MessageRenderError align={isUserStyled ? 'end' : 'start'} />}
    >
      {body}
    </ErrorBoundary>
  );

  // Re-enable text selection on every message row so users can long-press /
  // drag-select reply text. The blanket `html * { user-select: none }` in
  // standalone.css disables selection on UI chrome (native-app feel); this
  // attribute opts the message subtree back in, including descendants
  // (Markdown body, code blocks, tool panels, sub-messages).
  //
  // `display: contents` keeps this wrapper out of layout: several parents
  // (e.g. MessageTimestamp's chat row) are flex containers whose items used
  // to be the message body itself. A plain div here becomes the flex item
  // instead and shrinks to its content width, squeezing user chat bubbles
  // (whose max-width: 80% then resolves against the shrunken wrapper) so
  // even short messages wrap mid-word. The user-select re-enable rule
  // matches `[data-user-selectable] *`, so the boxless wrapper does not
  // affect it.
  //
  // 日本語
  // すべてのメッセージ行でテキスト選択を再び有効にし、ユーザーが返信テキストを長押し・ドラッグで
  // 選択できるようにする。standalone.css の一括指定 `html * { user-select: none }` は UI の枠部分の選択を
  // 無効にしている（ネイティブアプリ風の操作感のため）。この属性でメッセージのサブツリー（Markdown 本文、
  // コードブロック、ツールパネル、サブメッセージなどの子孫を含む）を選択可能に戻す。
  //
  // `display: contents` でこのラッパーをレイアウトから外す: いくつかの親（例: MessageTimestamp のチャット行）は
  // flex コンテナで、以前はメッセージ本体そのものがその flex アイテムだった。ここに普通の div を置くと
  // それが flex アイテムになって内容幅まで縮み、ユーザーの吹き出し（max-width: 80% が縮んだラッパー基準で
  // 解決される）を押しつぶして、短いメッセージでも単語の途中で折り返してしまう。選択の再有効化ルールは
  // `[data-user-selectable] *` にマッチするので、ボックスを持たないラッパーでも影響しない。
  const selectableSafeBody = (
    <div data-user-selectable="true" style={{ display: 'contents' }}>
      {safeBody}
      {hookTurn && message.role !== 'assistant' && (
        <div className="flex items-center pb-6">
          <HookStatistics turn={hookTurn} />
        </div>
      )}
    </div>
  );

  // 【補足】アシスタントメッセージ: フッター操作（コピー・分岐・評価等）を表示する場合は
  // AssistantMessageRow 側が時刻なども描画するのでラッパー無し、そうでなければ MessageTimestamp で包む。
  if (message.role === 'assistant') {
    if (showAssistantActions) {
      return selectableSafeBody;
    }
    return (
      <MessageTimestamp timestamp={message.timestamp}>
        {selectableSafeBody}
      </MessageTimestamp>
    );
  }

  // The cancellation marker is a right-aligned, full-width turn-terminal row;
  // a hover timestamp would overlap its text, so skip the MessageTimestamp
  // wrapper. The data-user-selectable div is still applied for consistency.
  // キャンセルマーカーは右寄せで全幅の「ターン終端」行なので、ホバー時の時刻表示が文字に重なってしまう。
  // そのため MessageTimestamp のラッパーは使わない。一貫性のため data-user-selectable の div は付けたままにする。
  if (message.role === 'system' && message.source === 'prompt_cancelled') {
    return selectableSafeBody;
  }

  // A turn's identity is its leading user message's id, so the entry is
  // available as soon as the turn exists — including while it is still running.
  // ターンの識別子はその先頭のユーザーメッセージの id なので、ターンが存在した時点で
  // （まだ実行中であっても）入口を表示できる。
  // 【補足】「ターンの呼び出し一覧（turn calls）」ボタンは、対象となるプロンプトのユーザーメッセージにだけ付く。
  const turnCallsTurnId =
    openTurnCalls &&
    message.role === 'user' &&
    isTurnCallsPrompt(message.source, message.content)
      ? message.id
      : undefined;
  return (
    <MessageTimestamp
      timestamp={message.timestamp}
      hideTimestamp={
        message.role === 'system' &&
        (message.source === 'background_task_completed' ||
          message.source === 'background_notification_turn_started')
      }
      chatMode={isUserStyled}
      toolGroupSpacing={message.role === 'tool_group' && compactMode}
      copyText={
        isUserStyled && 'content' in message ? message.content : undefined
      }
      copyTitle={t('common.copy')}
      onEdit={
        onEditUserMessage && !editingUserMessage
          ? openUserMessageEditor
          : undefined
      }
      editTitle={t('userMessage.edit')}
      onDelete={onDeleteMessage}
      deleteDisabled={deleteMessageDisabled}
      deleteTitle={t('messageDelete.entry')}
      onOpenTurnCalls={
        openTurnCalls && turnCallsTurnId
          ? () => openTurnCalls(turnCallsTurnId)
          : undefined
      }
      turnCallsTitle={t('turnCalls.open')}
    >
      {selectableSafeBody}
    </MessageTimestamp>
  );
}, areMessageItemPropsEqual);

// Aligns with the message it replaces: user messages are right-aligned bubbles,
// so the notice sits on the right too and still reads as that user turn's prompt
// (a left-aligned notice would look like it belongs to the previous turn's
// output). Assistant and other rows are left-aligned, matching their layout.
//
// 日本語
// 置き換える元のメッセージに位置を合わせる: ユーザーメッセージは右寄せの吹き出しなので、注意書きも右に置き、
// そのユーザーターンのプロンプトとして読めるようにする（左寄せにすると前のターンの出力に属して見える）。
// アシスタントやその他の行は左寄せで、それぞれのレイアウトに合わせる。
function MessageRenderError({ align }: { align: 'start' | 'end' }) {
  const { t } = useI18n();
  return (
    <div
      role="alert"
      style={{
        display: 'flex',
        justifyContent: align === 'end' ? 'flex-end' : 'flex-start',
      }}
    >
      <span
        style={{
          color: 'var(--error-color, #e06c75)',
          fontSize: '0.85em',
          opacity: 0.85,
        }}
      >
        {t('message.renderError')}
      </span>
    </div>
  );
}

// 【補足】React.memo 用の比較関数。true なら「同じ props」とみなし再描画しない。
// コールバックは参照比較（親が useCallback で安定化している前提）、pendingApproval は id だけ、
// hookTurn は識別子 3 つだけを比較する。message は areMessagesEqual() で描画に効くフィールドだけを深く比較する。
// 新しい prop を追加したらここにも比較を追加しないと、値が変わっても再描画されない不具合になる。
function areMessageItemPropsEqual(
  prev: MessageItemProps,
  next: MessageItemProps,
): boolean {
  if (prev.pendingApproval?.id !== next.pendingApproval?.id) return false;
  if (prev.onShowContextDetail !== next.onShowContextDetail) return false;
  if (prev.onOpenMemoryFile !== next.onOpenMemoryFile) return false;
  if (prev.onLocateBackgroundSource !== next.onLocateBackgroundSource)
    return false;
  if (prev.onImagePreview !== next.onImagePreview) return false;
  if (prev.onAttachmentPreview !== next.onAttachmentPreview) return false;
  if (prev.onTurnOutputOpen !== next.onTurnOutputOpen) return false;
  if (prev.onToolResultOpen !== next.onToolResultOpen) return false;
  if (prev.workspaceCwd !== next.workspaceCwd) return false;
  if (prev.showRetryHint !== next.showRetryHint) return false;
  if (prev.onRetryClick !== next.onRetryClick) return false;
  if (prev.sendFailed !== next.sendFailed) return false;
  if (prev.sendFailedStatus !== next.sendFailedStatus) return false;
  if (prev.onRetrySend !== next.onRetrySend) return false;
  if (prev.onEditUserMessage !== next.onEditUserMessage) return false;
  if (prev.onDeleteMessage !== next.onDeleteMessage) return false;
  if (prev.deleteMessageDisabled !== next.deleteMessageDisabled) return false;
  if (prev.onSubmitUserMessageEdit !== next.onSubmitUserMessageEdit)
    return false;
  if (prev.onInsightReportOpen !== next.onInsightReportOpen) return false;
  if (prev.onBranchSession !== next.onBranchSession) return false;
  if (prev.branchRecordId !== next.branchRecordId) return false;
  if (prev.showAssistantActions !== next.showAssistantActions) return false;
  if (
    prev.hookTurn?.sessionId !== next.hookTurn?.sessionId ||
    prev.hookTurn?.promptId !== next.hookTurn?.promptId ||
    prev.hookTurn?.recordId !== next.hookTurn?.recordId
  )
    return false;
  if (prev.assistantFooterAlwaysVisible !== next.assistantFooterAlwaysVisible)
    return false;
  if (prev.showAssistantBranch !== next.showAssistantBranch) return false;
  if (prev.assistantFeedbackTurnId !== next.assistantFeedbackTurnId)
    return false;
  if (prev.assistantFeedbackPromptId !== next.assistantFeedbackPromptId)
    return false;
  if (prev.assistantFeedbackRating !== next.assistantFeedbackRating)
    return false;
  if (prev.onAssistantFeedbackRate !== next.onAssistantFeedbackRate)
    return false;
  if (prev.isLocateFlashing !== next.isLocateFlashing) return false;
  if (prev.generateContent !== next.generateContent) return false;
  if (
    prev.turnSources !== next.turnSources ||
    prev.onSourceOpen !== next.onSourceOpen
  )
    return false;
  if (
    !areAssistantTurnFooterInfosEqual(
      prev.assistantTurnFooterInfo,
      next.assistantTurnFooterInfo,
    )
  ) {
    return false;
  }
  return areMessagesEqual(prev.message, next.message);
}

function areAssistantTurnFooterInfosEqual(
  prev?: WebShellAssistantTurnFooterRenderInfo,
  next?: WebShellAssistantTurnFooterRenderInfo,
): boolean {
  if (prev === next) return true;
  if (!prev || !next) return false;
  return (
    prev.turnId === next.turnId &&
    prev.message.id === next.message.id &&
    prev.message.content === next.message.content &&
    prev.message.isStreaming === next.message.isStreaming &&
    prev.message.timestamp === next.message.timestamp
  );
}

/** Re-parsed on every projection, so compared by what renders. （投影のたびに再解析されて参照が変わるので、描画に影響する内容で比較する） */
function agentMessagesEqual(
  prev: DaemonAssistantMessage['agentMessage'],
  next: DaemonAssistantMessage['agentMessage'],
): boolean {
  if (prev === next) return true;
  if (!prev || !next) return false;
  return (
    prev.status === next.status &&
    prev.error === next.error &&
    prev.totalTokens === next.totalTokens &&
    prev.squadOutcome === next.squadOutcome &&
    prev.author?.squadName === next.author?.squadName &&
    prev.author?.memberSquadName === next.author?.memberSquadName &&
    (prev.steps ?? []).length === (next.steps ?? []).length &&
    (prev.steps ?? []).every(
      (step, index) =>
        step.title === next.steps?.[index]?.title &&
        step.status === next.steps?.[index]?.status,
    )
  );
}

// 【補足】`Extract<Message, { role: 'user' }>` はユニオン型 Message から role が 'user' の型だけを取り出すユーティリティ型。
function stableFilesEqual(
  prev: Extract<Message, { role: 'user' }>['files'] | undefined,
  next: Extract<Message, { role: 'user' }>['files'] | undefined,
): boolean {
  if (prev === next) return true;
  if (!prev || !next || prev.length !== next.length) return false;
  return prev.every((file, index) => {
    const other = next[index];
    return (
      other !== undefined &&
      file.name === other.name &&
      file.mimeType === other.mimeType &&
      file.text === other.text &&
      file.attachmentId === other.attachmentId &&
      file.data === other.data
    );
  });
}

// 【補足】2 つのメッセージが「描画上同じ」かを role ごとに比較する。各 case で next.role も確認しているのは、
// TypeScript に next の型を絞り込ませるため（prev の role で分岐しても next の型は自動では絞られない）。
// 【推測】user の比較には inputAnnotations / sentFrom / agentMessage.sentTo が含まれていないので、
// それらだけが変化した場合は再描画されない（通常は送信後に変わらない値なので問題にならない想定）。
function areMessagesEqual(prev: Message, next: Message): boolean {
  if (prev === next) return true;
  if (prev.id !== next.id || prev.role !== next.role) return false;
  if (prev.timestamp !== next.timestamp) return false;
  if (
    prev.author?.name !== next.author?.name ||
    prev.author?.color !== next.author?.color
  )
    return false;
  switch (prev.role) {
    case 'user':
      return (
        next.role === 'user' &&
        prev.content === next.content &&
        prev.source === next.source &&
        stableImagesEqual(prev.images, next.images) &&
        stableFilesEqual(prev.files, next.files)
      );
    case 'assistant':
      return (
        next.role === 'assistant' &&
        prev.content === next.content &&
        prev.isStreaming === next.isStreaming &&
        agentMessagesEqual(prev.agentMessage, next.agentMessage)
      );
    case 'thinking':
      return (
        next.role === 'thinking' &&
        prev.content === next.content &&
        prev.isStreaming === next.isStreaming &&
        prev.parentToolCallId === next.parentToolCallId
      );
    case 'system':
      return (
        next.role === 'system' &&
        prev.content === next.content &&
        prev.variant === next.variant &&
        prev.retryable === next.retryable &&
        prev.source === next.source &&
        prev.data === next.data &&
        stableImagesEqual(prev.images, next.images)
      );
    case 'user_shell':
      return (
        next.role === 'user_shell' &&
        prev.command === next.command &&
        prev.output === next.output &&
        prev.cwd === next.cwd
      );
    case 'btw':
      return (
        next.role === 'btw' &&
        prev.question === next.question &&
        prev.answer === next.answer &&
        prev.isPending === next.isPending
      );
    case 'insight_progress':
      return (
        next.role === 'insight_progress' &&
        prev.stage === next.stage &&
        prev.progress === next.progress &&
        prev.detail === next.detail
      );
    case 'insight_ready':
      return next.role === 'insight_ready' && prev.path === next.path;
    case 'insight_error':
      return next.role === 'insight_error' && prev.error === next.error;
    case 'plan':
      return next.role === 'plan' && areTodosEqual(prev.todos, next.todos);
    case 'tool_group':
      return (
        next.role === 'tool_group' &&
        areToolGroupThoughtsEqual(prev.thoughts, next.thoughts) &&
        prev.tools.length === next.tools.length &&
        prev.tools.every((tool, index) =>
          areToolCallsEqual(tool, next.tools[index]),
        )
      );
    default:
      return false;
  }
}

function areTodosEqual(prev: TodoItem[], next: TodoItem[]): boolean {
  return (
    prev.length === next.length &&
    prev.every((todo, index) => {
      const other = next[index];
      return (
        other &&
        todo.id === other.id &&
        todo.content === other.content &&
        todo.status === other.status &&
        todo.priority === other.priority
      );
    })
  );
}

function areToolCallsEqual(
  prev: ACPToolCall,
  next: ACPToolCall | undefined,
): boolean {
  if (!next) return false;
  return (
    prev.callId === next.callId &&
    prev.toolName === next.toolName &&
    prev.status === next.status &&
    prev.subagentSessionReady === next.subagentSessionReady &&
    prev.title === next.title &&
    prev.kind === next.kind &&
    prev.startTime === next.startTime &&
    prev.endTime === next.endTime &&
    prev.subContent === next.subContent &&
    stableJson(prev.args) === stableJson(next.args) &&
    stableJson(prev.rawOutput) === stableJson(next.rawOutput) &&
    stableJson(prev.toolResult) === stableJson(next.toolResult) &&
    prev.wasCancelled === next.wasCancelled &&
    stableJson(prev.locations) === stableJson(next.locations) &&
    stableJson(prev.content) === stableJson(next.content) &&
    areToolListsEqual(prev.subTools, next.subTools)
  );
}

function areToolGroupThoughtsEqual(
  prev: ToolGroupMessage['thoughts'],
  next: ToolGroupMessage['thoughts'],
): boolean {
  if (prev === next) return true;
  if (!prev || !next || prev.length !== next.length) return false;
  return prev.every(
    (thought, index) =>
      thought.id === next[index]?.id &&
      thought.content === next[index]?.content &&
      thought.isStreaming === next[index]?.isStreaming &&
      thought.beforeToolCallId === next[index]?.beforeToolCallId &&
      thought.parentToolCallId === next[index]?.parentToolCallId,
  );
}

function areToolListsEqual(
  prev: ACPToolCall[] | undefined,
  next: ACPToolCall[] | undefined,
): boolean {
  if (!prev && !next) return true;
  if (!prev || !next || prev.length !== next.length) return false;
  return prev.every((tool, index) => areToolCallsEqual(tool, next[index]));
}

// 【補足】オブジェクト → JSON 文字列のキャッシュ。WeakMap はキーのオブジェクトが不要になれば GC で自動的に消えるので、
// メモリリークしない（Java の WeakHashMap に相当）。オブジェクトが不変（immutable）である前提で、
// 同じ参照を毎回 JSON.stringify するコストを省いている。その場で書き換えられた場合はキャッシュが古くなる点に注意。
const jsonCache = new WeakMap<object, string>();

function stableImagesEqual(
  a:
    | Array<{
        data: string;
        mimeType: string;
        attachmentId?: string;
      }>
    | undefined,
  b:
    | Array<{
        data: string;
        mimeType: string;
        attachmentId?: string;
      }>
    | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every(
    (img, i) =>
      img.data === b[i].data &&
      img.mimeType === b[i].mimeType &&
      img.attachmentId === b[i].attachmentId,
  );
}

// 【補足】ツール引数・結果など任意の値を比較用の文字列に変換する。循環参照などで JSON.stringify が失敗したら
// String() にフォールバックする。
function stableJson(value: unknown): string {
  if (value === undefined) return '';
  if (value !== null && typeof value === 'object') {
    let cached = jsonCache.get(value);
    if (cached !== undefined) return cached;
    try {
      cached = JSON.stringify(value);
    } catch {
      cached = String(value);
    }
    jsonCache.set(value, cached);
    return cached;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
