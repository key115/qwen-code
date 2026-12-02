// 【補足】このファイルの役割: チャット画面の「ユーザーメッセージ」（右寄せの吹き出し）を描画する。
// - 本文テキスト（スラッシュコマンドの強調・URL のリンク化）、添付画像/ファイル、
//   入力欄で挿入された参照タグ（composer tag。@ファイル参照など）のチップ表示。
// - その場編集（editing）、送信失敗時の再送ボタン、長文の折りたたみ（400px 超）。
// - スケジュールタスク実行（scheduled task run）や cron/loop による自動トリガーのメッセージは専用の見た目で表示する。
// - 他セッションから送られた/他セッションへ送ったメッセージ、ワークスペースエージェントが投稿したメッセージの表示。
// 主な呼び出し元: components/MessageItem.tsx、messages/SystemMessage.tsx、
// workspace-agents/session-agent-live-runs.tsx。ReadonlyComposerTag は QueuedPromptDisplay.tsx でも使われる。
// ホストアプリは customization（useWebShellCustomization）経由で本文やタグの描画を差し替えられる。
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { CalendarClockIcon } from 'lucide-react';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '../ui/tooltip';
import { FileTypeIcon } from '../FileTypeIcon';
import { FileAttachmentContent } from '../FileAttachmentContent';
import { describeCron } from '../dialogs/scheduledTasksSchedule';
import {
  getComposerTagDisplay,
  getComposerTagIconUrl,
  getComposerTagLabel,
  getComposerTagValue,
  getComposerTagViewModel,
  isBuiltinComposerTagIconUrl,
  isPreviewableFileComposerTag,
  parseUserMessageContentSafely,
  splitComposerTagContentByAnnotations,
} from '../../utils/composerTag';
import {
  isAutomaticTriggerSource,
  isDetailFreeAutomaticEcho,
} from '../../utils/automatic-trigger';
import type {
  DaemonInputAnnotation,
  DaemonInputSourceAnnotation,
  SessionMessageTarget,
} from '@qwen-code/sdk/daemon';
import { isSafeImageSrc } from './Markdown';
import { LinkifiedText } from './LinkifiedText';
import { useWebShellCustomization } from '../../customization';
import type {
  ComposerTagClickHandler,
  ComposerTagRenderer,
  WebShellComposerTag,
  WebShellComposerTagIconMap,
} from '../../customization';
import type {
  AttachmentPreviewRequest,
  DaemonMessageAuthor,
} from '../../adapters/messageTypes';
import { AuthorAvatar } from './AuthorAvatar';
import type { ImageTabSource } from '../artifacts/ArtifactPanel';
import { useI18n } from '../../i18n';
import {
  useTranscriptDocumentExpanded,
  useTranscriptRenderMode,
} from '../../transcriptRenderMode';
import { cssUrlVar } from '../../utils/cssUrlVar';
import { workspaceBasename } from '../../utils/workspace';
import flashStyles from '../MessageLocateFlash.module.css';
import styles from './UserMessage.module.css';

// 【補足】添付画像。data は base64 文字列または data: URL。attachmentId はプレビューパネルで原本を開くための ID。
interface UserMessageImage {
  data: string;
  mimeType: string;
  attachmentId?: string;
}

// 【補足】添付ファイル。中身は Blob（data）かテキスト（text）で保持されるか、attachmentId だけを持つ。
interface UserMessageFile {
  name: string;
  mimeType: string;
  data?: Blob;
  text?: string;
  attachmentId?: string;
}

// 【補足】UserMessage の props。source はメッセージの発生源（'cron' / 'loop' なら自動トリガー表示）。
// inputAnnotations は送信時に記録された参照タグの位置情報（daemon 側の注釈）で、タグのチップ表示の根拠になる。
// sendFailed/sendFailedStatus は送信失敗（'uncertain' は届いたか不明）の表示と再送ボタンに使う。
interface UserMessageProps {
  content: string;
  source?: string;
  images?: UserMessageImage[];
  files?: UserMessageFile[];
  inputAnnotations?: readonly DaemonInputAnnotation[];
  isLocateFlashing?: boolean;
  sendFailed?: boolean;
  sendFailedStatus?: 'failed' | 'uncertain';
  onRetrySend?: () => void;
  /** Render the message as an in-place editor instead of rendered content. （描画済みの内容ではなく、その場で編集するエディターとして表示する。） */
  editing?: boolean;
  /** The edited text is being sent; the editor stays open and inert. （編集したテキストを送信中。エディターは開いたまま操作不能になる。） */
  submittingEdit?: boolean;
  /** Submit trimmed text; attachment-only messages may have empty text. （前後の空白を除いたテキストを送信する。添付のみのメッセージではテキストが空でもよい。） */
  onEditSubmit?: (content: string) => void;
  onEditCancel?: () => void;
  /** Click an uploaded image to preview it in the right panel. （アップロードされた画像をクリックすると右パネルでプレビューする。） */
  onImagePreview?: (src: string, alt?: string, source?: ImageTabSource) => void;
  onAttachmentPreview?: (file: AttachmentPreviewRequest) => void;
  /** Set when a workspace agent, not the user, posted this message. （ユーザーではなくワークスペースエージェントがこのメッセージを投稿した場合に設定される。） */
  author?: DaemonMessageAuthor;
  /** Set when another session sent this message here. （別のセッションがこのメッセージをここへ送った場合に設定される。） */
  sentFrom?: DaemonInputSourceAnnotation;
  /** Set when the user sent this message to another session with `/send`. （ユーザーが `/send` でこのメッセージを別セッションへ送った場合に設定される。） */
  sentTo?: SessionMessageTarget;
}

// 【補足】スケジュールタスク実行時のプロンプトを解析した結果（タスク名・ID・cron 式・起動時刻・起動種別・本来の指示）。
interface ScheduledTaskRunContent {
  name: string;
  id: string;
  cron: string;
  triggeredAt: string;
  trigger: 'scheduled' | 'manual';
  prompt: string;
}

// Mirrors `SCHEDULED_TASK_RUN_INSTRUCTION` in cli/src/runtime/scheduled-task-run.ts
// (the client cannot import that package): the header `buildScheduledTaskRunPrompt`
// puts ahead of the task's own instructions. Change both together.
// 日本語
// cli/src/runtime/scheduled-task-run.ts の `SCHEDULED_TASK_RUN_INSTRUCTION` を写したもの
// （クライアントはそのパッケージを import できない）: `buildScheduledTaskRunPrompt` がタスク自身の指示の前に置くヘッダー。
// 変更するときは両方を一緒に変えること。
const SCHEDULED_TASK_RUN_INSTRUCTION =
  'This is a scheduled task run. Execute the instructions below now. Do not create or modify a schedule unless the instructions explicitly ask you to.';

// 【補足】メッセージ本文がスケジュールタスク実行のプロンプト形式かを判定し、各項目を取り出す。
// 想定する形式（buildScheduledTaskRunPrompt が生成）:
//   Scheduled task: <名前>
//   Task ID: <ID>
//   Schedule: <cron 式>
//   Triggered at: <時刻>
//   Trigger: scheduled|manual
//   Session: new chat for this run
//   （空行）<固定の指示文>（空行）<タスク本来の指示>
// 1 つでも形式が合わなければ null を返し、通常のユーザーメッセージとして表示させる。
// 【補足】`lines[4]!` の `!` は非 null アサーション（undefined でないとコンパイラに伝える。実行時チェックは無い）。
function parseScheduledTaskRunContent(
  content: string,
): ScheduledTaskRunContent | null {
  const separator = `\n\n${SCHEDULED_TASK_RUN_INSTRUCTION}\n\n`;
  const separatorIndex = content.indexOf(separator);
  if (separatorIndex < 0) return null;
  const lines = content.slice(0, separatorIndex).split('\n');
  if (lines.length !== 6 || lines[5] !== 'Session: new chat for this run') {
    return null;
  }
  const values = [
    ['Scheduled task: ', lines[0]],
    ['Task ID: ', lines[1]],
    ['Schedule: ', lines[2]],
    ['Triggered at: ', lines[3]],
    ['Trigger: ', lines[4]],
  ] as const;
  if (values.some(([prefix, line]) => !line?.startsWith(prefix))) return null;
  const trigger = lines[4]!.slice('Trigger: '.length);
  if (trigger !== 'scheduled' && trigger !== 'manual') return null;
  return {
    name: lines[0]!.slice('Scheduled task: '.length),
    id: lines[1]!.slice('Task ID: '.length),
    cron: lines[2]!.slice('Schedule: '.length),
    triggeredAt: lines[3]!.slice('Triggered at: '.length),
    trigger,
    prompt: content.slice(separatorIndex + separator.length),
  };
}

// 【補足】スケジュールタスク実行メッセージの専用表示（タスク名、cron の人間向け説明、起動時刻、起動種別バッジ、
// タスク ID、本来の指示）。起動時刻が日付として解釈できなければ元の文字列をそのまま出す。
function ScheduledTaskRunMessage({ run }: { run: ScheduledTaskRunContent }) {
  const { language, t } = useI18n();
  const triggeredAt = new Date(run.triggeredAt);
  const triggeredAtLabel = Number.isNaN(triggeredAt.getTime())
    ? run.triggeredAt
    : triggeredAt.toLocaleString(language);
  return (
    <div
      className={styles.scheduledTaskRun}
      data-web-shell-scheduled-task-run-message
    >
      <div className={styles.scheduledTaskHeader}>
        <span className={styles.scheduledTaskIcon} aria-hidden="true">
          <CalendarClockIcon />
        </span>
        <span className={styles.scheduledTaskHeading}>
          <span className={styles.scheduledTaskEyebrow}>
            {t('scheduledTasks.runContext.title')}
          </span>
          <strong className={styles.scheduledTaskName}>{run.name}</strong>
        </span>
      </div>
      <div className={styles.scheduledTaskMeta}>
        <span className={styles.scheduledTaskMetaItem} title={run.cron}>
          <span>{t('scheduledTasks.runContext.schedule')}</span>
          <code>{describeCron(run.cron, t)}</code>
        </span>
        <span className={styles.scheduledTaskMetaItem}>
          <span>{t('scheduledTasks.runContext.triggeredAt')}</span>
          <time dateTime={run.triggeredAt}>{triggeredAtLabel}</time>
        </span>
        <span className={styles.scheduledTaskBadge}>
          {t(
            run.trigger === 'manual'
              ? 'scheduledTasks.runContext.trigger.manual'
              : 'scheduledTasks.runContext.trigger.scheduled',
          )}
        </span>
        <span className={styles.scheduledTaskBadge}>
          {t('scheduledTasks.sessionMode.perRun')}
        </span>
      </div>
      <div className={styles.scheduledTaskId}>
        {t('scheduledTasks.runContext.taskId')}: <code>{run.id}</code>
      </div>
      <div className={styles.scheduledTaskPrompt}>
        {renderUserMessageText(run.prompt)}
      </div>
    </div>
  );
}

// 【補足】cron / loop による自動トリガーメッセージの表示。1 行の要約を見出しに出し、詳細（指示全文）がある場合は
// 「もっと見る」ボタンで開閉する。文書モードではボタンを出さず、展開状態は呼び出し側から渡される。
function AutomaticTriggerMessage({
  source,
  summary,
  hasDetails,
  expanded,
  onToggle,
  children,
}: {
  source: 'cron' | 'loop';
  summary: string;
  hasDetails: boolean;
  expanded: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const documentMode = useTranscriptRenderMode() === 'document';
  return (
    <div
      className={styles.scheduledTaskRun}
      data-web-shell-automatic-trigger-message
      data-source={source}
    >
      <div
        className={`${styles.scheduledTaskHeader} ${styles.automaticTriggerHeader}`}
      >
        <span className={styles.scheduledTaskIcon} aria-hidden="true">
          <CalendarClockIcon />
        </span>
        <span className={styles.scheduledTaskHeading}>
          <span className={styles.scheduledTaskEyebrow}>
            {t('userMessage.automatic.title')}
          </span>
          <span
            className={`${styles.scheduledTaskName}${
              hasDetails ? '' : ` ${styles.automaticEchoSummary}`
            }`}
            data-web-shell-automatic-trigger-summary
            title={summary}
          >
            {summary}
          </span>
        </span>
        {!documentMode && hasDetails && (
          <button
            type="button"
            className={`${styles.toggleButton} ${styles.automaticTriggerToggle}`}
            aria-expanded={expanded}
            onClick={onToggle}
          >
            {t(expanded ? 'userMessage.showLess' : 'userMessage.showMore')}
          </button>
        )}
      </div>
      {expanded && hasDetails && (
        <div
          className={styles.scheduledTaskPrompt}
          data-web-shell-automatic-trigger-instructions
        >
          {children}
        </div>
      )}
    </div>
  );
}

// 【補足】ユーザーのテキストを React ノードの配列に変換する。
// 正規表現の split にキャプチャグループが 2 つあるので、結果は [通常テキスト, 行頭/改行, スラッシュトークン, 通常テキスト, ...]
// の 3 つ周期になる。添字 % 3 === 2 が行頭の `/xxx`（スラッシュコマンド）で、強調用の span で包む。
// isContinuation（直前にタグなどがある続きの断片）の場合、断片の先頭が `/` でも行頭ではないので強調しない。
// `://` を含む断片は LinkifiedText で URL をリンクにする。
function renderUserMessageText(text: string, isContinuation?: boolean) {
  // Preserve captured line breaks separately from the slash tokens.
  // 日本語
  // キャプチャした改行はスラッシュトークンとは別の要素として保持する。
  return text.split(/(^|\r\n?|\n)(\/[^ \r\n]*)/g).map((part, index) => {
    const content = part.includes('://') ? (
      <LinkifiedText key={index} text={part} />
    ) : (
      part
    );
    return index % 3 === 2 &&
      (!isContinuation || index > 2 || text[0] !== '/') ? (
      <span key={index} data-web-shell-user-slash-command>
        {content}
      </span>
    ) : (
      content
    );
  });
}

// 【補足】送信時の注釈（inputAnnotations）がある場合の既定の本文描画。本文をテキストとタグの断片に分け、
// タグは ReadonlyComposerTag で読み取り専用チップとして描画する。プレビュー可能なファイルタグには
// ファイルプレビュー用のクリックハンドラーを渡す。
function DefaultUserMessageContent({
  composerTagIcons,
  content,
  inputAnnotations,
  onComposerTagClick,
  onFileTagClick,
  renderComposerTag,
  renderComposerTagTooltip,
}: {
  composerTagIcons?: WebShellComposerTagIconMap;
  content: string;
  inputAnnotations?: readonly DaemonInputAnnotation[];
  onComposerTagClick?: ComposerTagClickHandler;
  onFileTagClick?: ComposerTagClickHandler;
  renderComposerTag?: ComposerTagRenderer;
  renderComposerTagTooltip?: ComposerTagRenderer;
}) {
  // Submit-time annotations are the source of truth for reference chips.
  // Unannotated serialized text stays plain text.
  // 日本語
  // 参照チップ（タグ）の表示は送信時の注釈を唯一の根拠とする。
  // 注釈の無いシリアライズ済みテキスト（タグのような文字列）はプレーンテキストのままにする。
  const segments = useMemo(
    () => splitComposerTagContentByAnnotations(content, inputAnnotations),
    [content, inputAnnotations],
  );
  return (
    <>
      {segments.map((segment, index) =>
        segment.type === 'text' ? (
          renderUserMessageText(segment.text, index > 0)
        ) : (
          <ReadonlyComposerTag
            composerTagIcons={composerTagIcons}
            key={`${segment.tag.id}:${index}`}
            onComposerTagClick={
              segment.tag.kind === 'file'
                ? isPreviewableFileComposerTag(segment.tag)
                  ? onFileTagClick
                  : onComposerTagClick
                : onComposerTagClick
            }
            renderComposerTag={renderComposerTag}
            renderComposerTagTooltip={renderComposerTagTooltip}
            tag={segment.tag}
            title={segment.tag.serialized}
            preserveCustomKindLabel
          />
        ),
      )}
    </>
  );
}

// 【補足】ユーザーメッセージ本体。memo() で props が変わらない限り再描画を省略する。
export const UserMessage = memo(function UserMessage({
  content,
  source,
  images,
  files,
  inputAnnotations,
  isLocateFlashing = false,
  sendFailed = false,
  sendFailedStatus = 'failed',
  onRetrySend,
  editing = false,
  submittingEdit = false,
  onEditSubmit,
  onEditCancel,
  onImagePreview,
  onAttachmentPreview,
  author,
  sentFrom,
  sentTo,
}: UserMessageProps) {
  const { t } = useI18n();
  const documentMode = useTranscriptRenderMode() === 'document';
  const documentExpanded = useTranscriptDocumentExpanded();
  const {
    parseUserMessageContent,
    renderUserMessageContent,
    composerTagIcons,
    renderComposerTag,
    renderComposerTagTooltip,
    onComposerTagClick,
  } = useWebShellCustomization();
  const contentRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [heightOverflowing, setHeightOverflowing] = useState(false);
  // The draft lives here so opening the editor always starts from the message
  // as recorded, not from a stale keystroke the user cancelled earlier.
  // 日本語
  // 下書きをここに持つことで、エディターを開くと常に記録されたメッセージから始まり、
  // ユーザーが以前キャンセルした古い入力から始まることがない。
  const [draft, setDraft] = useState(content);
  useEffect(() => {
    if (editing) setDraft(content);
  }, [editing, content]);
  // 【補足】編集の送信。テキストも添付も無い場合や送信中は何もしない。
  const submitEdit = useCallback(() => {
    const next = draft.trim();
    if ((!next && !images?.length && !files?.length) || submittingEdit) return;
    onEditSubmit?.(next);
  }, [draft, files?.length, images?.length, onEditSubmit, submittingEdit]);
  const handleEditKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      if (submittingEdit) return;
      // An IME candidate window owns Enter and Escape while composing.
      // 日本語
      // IME（日本語入力など）の変換中は、Enter と Escape は変換候補ウィンドウのものなので処理しない。
      // 【補足】keyCode === 229 は一部ブラウザで変換中のキー入力を表す値（isComposing が使えない場合の保険）。
      // Enter（Shift なし）で送信、Shift+Enter は改行、Escape で編集キャンセル。
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)
        return;
      if (event.key === 'Escape') {
        event.preventDefault();
        onEditCancel?.();
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        submitEdit();
      }
    },
    [onEditCancel, submitEdit, submittingEdit],
  );
  // 【補足】ファイルタグのクリック時: プレビュー可能ならパスから添付プレビューを開き、ホストのハンドラーにも通知する。
  const handleComposerTagClick = useCallback<ComposerTagClickHandler>(
    (info) => {
      if (isPreviewableFileComposerTag(info.tag)) {
        onAttachmentPreview?.({
          name: info.tag.value.split(/[\\/]/).pop() ?? info.tag.value,
          workspacePath: info.tag.value,
        });
      }
      onComposerTagClick?.(info);
    },
    [onAttachmentPreview, onComposerTagClick],
  );
  const fileTagClick =
    onAttachmentPreview || onComposerTagClick
      ? handleComposerTagClick
      : undefined;
  const scheduledTaskRun = useMemo(
    () => parseScheduledTaskRunContent(content),
    [content],
  );
  // 【補足】自動トリガー（cron/loop）表示にするかの判定。スケジュールタスク実行の形式でなく、
  // ホストが本文/タグの描画を差し替えておらず、source が 'cron' か 'loop' の場合だけ。
  const automaticTriggerSource =
    !scheduledTaskRun &&
    // A host-provided renderer owns the complete body, including any redaction.
    // 日本語
    // ホストが提供する描画関数は、伏せ字処理（redaction）も含め本文全体を担当する。
    !renderUserMessageContent &&
    !parseUserMessageContent &&
    !renderComposerTag &&
    !renderComposerTagTooltip &&
    isAutomaticTriggerSource(source)
      ? source
      : undefined;
  const automaticPresentation = useMemo(() => {
    if (!automaticTriggerSource) return undefined;
    return {
      summary: content.replace(/\s+/g, ' ').trim(),
      // These runtime echoes contain only a label, not the full modelText.
      // 日本語
      // これらのランタイムのエコーはラベルだけを含み、モデルに渡した全文（modelText）は含まない。
      hasDetails: !isDetailFreeAutomaticEcho(content),
    };
  }, [automaticTriggerSource, content]);
  // 【補足】「展開状態の世代」。内容・添付数・編集状態・自動トリガー種別のいずれかが変わったら
  // 展開（もっと見る）状態をリセットするための比較用スナップショット。
  // 描画中に setState する「前回の props と比較して state を調整する」React のパターンを使っている。
  const expansionGeneration = {
    // Replay aliases do not change the automatic variant or hide its details.
    // 日本語
    // リプレイ時の別名（エイリアス）は、自動トリガーの表示形式を変えたり詳細を隠したりしない。
    automatic: automaticTriggerSource !== undefined,
    content,
    imageCount: images?.length ?? 0,
    fileCount: files?.length ?? 0,
    editing,
  };
  const [detailsGeneration, setDetailsGeneration] =
    useState(expansionGeneration);
  if (
    detailsGeneration.automatic !== expansionGeneration.automatic ||
    detailsGeneration.content !== content ||
    detailsGeneration.imageCount !== expansionGeneration.imageCount ||
    detailsGeneration.fileCount !== expansionGeneration.fileCount ||
    detailsGeneration.editing !== editing
  ) {
    // React compares this render against committed state, so an abandoned render cannot leak its generation into the current presentation.
    // 日本語
    // React はこの描画をコミット済みの state と比較するので、破棄された描画の世代が現在の表示に漏れ出すことはない。
    setDetailsGeneration(expansionGeneration);
    setExpanded(false);
  }
  const interactiveDetailsExpanded =
    detailsGeneration.automatic === expansionGeneration.automatic &&
    detailsGeneration.content === content &&
    detailsGeneration.imageCount === expansionGeneration.imageCount &&
    detailsGeneration.fileCount === expansionGeneration.fileCount &&
    detailsGeneration.editing === editing &&
    expanded;
  const automaticInstructionsExpanded =
    !automaticTriggerSource ||
    (automaticPresentation?.hasDetails &&
      (documentMode ? documentExpanded : interactiveDetailsExpanded));
  // 【補足】本文の描画内容を決める（優先順）:
  // 1. スケジュールタスク実行 → 専用表示。
  // 2. 自動トリガーで詳細が閉じている → null（要約だけ見せる）。
  // 3. ホストの renderUserMessageContent が値を返せばそれを使う。
  // 4. 送信時の注釈があれば DefaultUserMessageContent。
  // 5. ホストの parseUserMessageContent（または既定の解析）でテキスト/タグ断片に分け、連続するテキスト断片は結合して描画。
  //    解析に失敗したらプレーンテキストとして描画する。
  const renderedContent = useMemo(() => {
    if (scheduledTaskRun) {
      return <ScheduledTaskRunMessage run={scheduledTaskRun} />;
    }
    if (!automaticInstructionsExpanded) return null;
    const explicit = renderUserMessageContent?.({
      content,
      images,
      files,
      inputAnnotations,
    });
    if (explicit !== undefined && explicit !== null) return explicit;
    if (inputAnnotations && inputAnnotations.length > 0) {
      return (
        <DefaultUserMessageContent
          composerTagIcons={composerTagIcons}
          content={content}
          inputAnnotations={inputAnnotations}
          onComposerTagClick={onComposerTagClick}
          onFileTagClick={fileTagClick}
          renderComposerTag={renderComposerTag}
          renderComposerTagTooltip={renderComposerTagTooltip}
        />
      );
    }
    const parts = parseUserMessageContentSafely(
      content,
      parseUserMessageContent,
      '[WebShell] failed to parse user message content',
    );
    if (!parts) return renderUserMessageText(content);
    const mergedParts: Array<(typeof parts)[number]> = [];
    for (const part of parts) {
      const previous = mergedParts.at(-1);
      if (part.type === 'text' && previous?.type === 'text') {
        mergedParts[mergedParts.length - 1] = {
          type: 'text',
          text: previous.text + part.text,
        };
      } else {
        mergedParts.push(part);
      }
    }
    return mergedParts.map((part, index) => {
      if (part.type === 'text') {
        return renderUserMessageText(part.text, index > 0);
      }
      return (
        <ReadonlyComposerTag
          key={`${part.tag.id}-${index}`}
          tag={part.tag}
          composerTagIcons={composerTagIcons}
          renderComposerTag={renderComposerTag}
          renderComposerTagTooltip={renderComposerTagTooltip}
          onComposerTagClick={
            part.tag.kind === 'file'
              ? isPreviewableFileComposerTag(part.tag)
                ? fileTagClick
                : onComposerTagClick
              : onComposerTagClick
          }
        />
      );
    });
  }, [
    content,
    images,
    files,
    inputAnnotations,
    fileTagClick,
    onComposerTagClick,
    parseUserMessageContent,
    composerTagIcons,
    renderComposerTag,
    renderComposerTagTooltip,
    renderUserMessageContent,
    scheduledTaskRun,
    automaticInstructionsExpanded,
  ]);
  const bodyContent =
    automaticTriggerSource && automaticPresentation ? (
      <AutomaticTriggerMessage
        source={automaticTriggerSource}
        summary={automaticPresentation.summary}
        hasDetails={automaticPresentation.hasDetails}
        expanded={documentMode ? documentExpanded : interactiveDetailsExpanded}
        onToggle={() => setExpanded((value) => !value)}
      >
        {renderedContent}
      </AutomaticTriggerMessage>
    ) : (
      renderedContent
    );

  // 【補足】本文の高さが 400px を超えるか測り、超えていれば折りたたみ表示と「もっと見る」ボタンを有効にする。
  const measureOverflow = useCallback(() => {
    const el = contentRef.current;
    if (!el) return;
    setHeightOverflowing(el.scrollHeight > 400);
  }, []);

  // The generation above handles variant changes without resetting aliases.
  // 日本語
  // 上の世代管理が表示形式の変化を扱うので、ここでエイリアスをリセットすることはない。
  useLayoutEffect(() => {
    if (!automaticTriggerSource) {
      setExpanded(false);
      measureOverflow();
    }
    // `editing` is a dep so leaving the editor re-measures the re-shown
    // content: it is `hidden` while editing, which reads as zero height.
    // 日本語
    // `editing` を依存に含めるのは、エディターを閉じたときに再表示された内容を測り直すため:
    // 編集中は内容が `hidden` になっていて、高さが 0 と読めてしまう。
  }, [
    content,
    images?.length,
    files?.length,
    editing,
    automaticTriggerSource,
    measureOverflow,
  ]);

  // 【補足】ResizeObserver で本文要素のサイズ変化（画像の読み込み、ウィンドウ幅の変更など）を監視し、
  // そのたびに高さを測り直す。effect の後始末で監視を解除する。古い環境（ResizeObserver が無い）では何もしない。
  useEffect(() => {
    const el = contentRef.current;
    if (
      !el ||
      automaticTriggerSource ||
      typeof ResizeObserver === 'undefined'
    ) {
      return;
    }
    const observer = new ResizeObserver(measureOverflow);
    observer.observe(el);
    return () => observer.disconnect();
  }, [
    content,
    files?.length,
    editing,
    automaticTriggerSource,
    measureOverflow,
  ]);

  // 【補足】以下の JSX の構成: 送信元/送信先セッション表示 → 投稿者（エージェント）→
  // [送信失敗の再送ボタン] + [添付画像 → 添付ファイル → 吹き出し（本文 or 編集エリア、もっと見るボタン）]。
  // 画像は isSafeImageSrc() で安全な data: URL かを確認してから表示する（不正な src による XSS 等の防止）。
  // 添付ファイルはプレビュー可能なときだけ role="button" + tabIndex でキーボード操作可能にする。
  const retryLabel =
    sendFailedStatus === 'uncertain'
      ? t('userMessage.retryUncertain')
      : t('userMessage.retrySend');

  return (
    <div className={styles.chatMessageRow} data-web-shell-user-row>
      <div className={styles.chatMessageColumn}>
        {sentFrom && (
          <div
            className={styles.sentFrom}
            data-web-shell-user-sent-from=""
            title={sentFrom.workspaceCwd}
          >
            {t('user.sentFrom', {
              session: sentFrom.title?.trim() || t('sidebar.untitledSession'),
              workspace: workspaceBasename(sentFrom.workspaceCwd),
            })}
          </div>
        )}
        {sentTo && (
          <div
            className={styles.sentFrom}
            data-web-shell-user-sent-to=""
            title={sentTo.workspaceCwd}
          >
            {t('user.sentTo', {
              session: sentTo.title?.trim() || t('sidebar.untitledSession'),
              workspace: workspaceBasename(sentTo.workspaceCwd),
            })}
          </div>
        )}
        {author && (
          <div className={styles.author}>
            <AuthorAvatar name={author.name} color={author.color} />
            <span className={styles.authorName}>{author.name}</span>
          </div>
        )}
        <div className={styles.chatMessageBodyRow}>
          {sendFailed && onRetrySend && (
            <TooltipProvider delayDuration={200} disableHoverableContent>
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    className={styles.sendFailureIndicator}
                    onClick={onRetrySend}
                    aria-label={retryLabel}
                    data-send-failed-status={sendFailedStatus}
                  >
                    <svg
                      viewBox="0 0 16 16"
                      aria-hidden="true"
                      width="12"
                      height="12"
                    >
                      <path
                        d="M8 3.25v5.5"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                      />
                      <circle cx="8" cy="12" r="1.15" fill="currentColor" />
                    </svg>
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top" variant="black">
                  {retryLabel}
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          )}
          <div
            className={`${styles.chatMessageContentColumn}${
              isLocateFlashing && content.trim().length === 0
                ? ` ${flashStyles.flash}`
                : ''
            }`}
          >
            {images && images.length > 0 && (
              <div className={styles.chatImages} data-web-shell-user-images>
                {images.map((img, index) => {
                  const src = img.data.startsWith('data:')
                    ? img.data
                    : `data:${img.mimeType};base64,${img.data}`;
                  if (!isSafeImageSrc(src)) return null;
                  return (
                    <img
                      key={index}
                      src={src}
                      alt={t('user.uploadedImage', { index: index + 1 })}
                      className={`${styles.chatImageThumb}${
                        onImagePreview
                          ? ` ${styles.chatImageThumbInteractive}`
                          : ''
                      }`}
                      onClick={
                        onImagePreview
                          ? () =>
                              onImagePreview(
                                src,
                                t('user.uploadedImage', { index: index + 1 }),
                                img.attachmentId
                                  ? {
                                      kind: 'attachment',
                                      attachmentId: img.attachmentId,
                                    }
                                  : undefined,
                              )
                          : undefined
                      }
                    />
                  );
                })}
              </div>
            )}
            {files && files.length > 0 && (
              <div className={styles.chatFiles} data-web-shell-user-files>
                {files.map((file, index) => {
                  const previewable = Boolean(
                    onAttachmentPreview &&
                      (file.data !== undefined ||
                        file.text !== undefined ||
                        file.attachmentId),
                  );
                  return (
                    <span
                      key={`${file.name}-${index}`}
                      className={`${styles.chatFileChip}${
                        previewable ? ` ${styles.chatFileChipPreviewable}` : ''
                      }`}
                      role={previewable ? 'button' : undefined}
                      tabIndex={previewable ? 0 : undefined}
                      onClick={
                        previewable
                          ? () => onAttachmentPreview?.(file)
                          : undefined
                      }
                      onKeyDown={(event) => {
                        if (
                          previewable &&
                          (event.key === 'Enter' || event.key === ' ')
                        ) {
                          event.preventDefault();
                          onAttachmentPreview?.(file);
                        }
                      }}
                    >
                      <FileAttachmentContent
                        name={file.name}
                        mimeType={file.mimeType}
                      />
                    </span>
                  );
                })}
              </div>
            )}
            {(content.trim().length > 0 || editing) && (
              <div
                className={`${styles.chatBubble}${
                  scheduledTaskRun || automaticTriggerSource
                    ? ` ${styles.scheduledTaskBubble}`
                    : ''
                }${
                  automaticTriggerSource
                    ? ` ${styles.automaticTriggerBubble}`
                    : ''
                }${isLocateFlashing ? ` ${flashStyles.flash}` : ''}`}
                data-web-shell-user-bubble
              >
                <div
                  ref={contentRef}
                  className={`${styles.chatContent} ${
                    heightOverflowing &&
                    !documentMode &&
                    !expanded &&
                    !automaticTriggerSource
                      ? styles.chatContentCollapsed
                      : ''
                  }`}
                  hidden={editing}
                >
                  {bodyContent}
                </div>
                {editing && (
                  <div className={styles.editArea}>
                    <textarea
                      className={styles.editInput}
                      value={draft}
                      onChange={(event) => setDraft(event.target.value)}
                      onKeyDown={handleEditKeyDown}
                      aria-label={t('userMessage.edit')}
                      readOnly={submittingEdit}
                      autoFocus
                    />
                    <div className={styles.editActions}>
                      <button
                        type="button"
                        className={styles.editCancel}
                        onClick={onEditCancel}
                        disabled={submittingEdit}
                      >
                        {t('common.cancel')}
                      </button>
                      <button
                        type="button"
                        className={styles.editSubmit}
                        onClick={submitEdit}
                        disabled={
                          submittingEdit ||
                          (!draft.trim() && !images?.length && !files?.length)
                        }
                      >
                        {submittingEdit
                          ? t('userMessage.editSending')
                          : t('userMessage.editSubmit')}
                      </button>
                    </div>
                  </div>
                )}
                {heightOverflowing &&
                  !documentMode &&
                  !editing &&
                  !automaticTriggerSource && (
                    <button
                      type="button"
                      className={styles.toggleButton}
                      onClick={() => setExpanded((value) => !value)}
                    >
                      <span>
                        {expanded
                          ? t('userMessage.showLess')
                          : t('userMessage.showMore')}
                      </span>
                      <svg
                        className={`${styles.toggleIcon} ${
                          expanded ? styles.toggleIconExpanded : ''
                        }`}
                        viewBox="0 0 16 16"
                        aria-hidden="true"
                      >
                        <path
                          d="m4 6 4 4 4-4"
                          fill="none"
                          stroke="currentColor"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    </button>
                  )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
});

// 【補足】タグのツールチップ用の表示文字列。
function getTagText(tag: WebShellComposerTag): string {
  return getComposerTagDisplay(tag);
}

// 【補足】読み取り専用の参照タグ（チップ）。ユーザーメッセージ内や送信待ちプロンプト（QueuedPromptDisplay.tsx）で使う。
// - ホストの renderComposerTag / renderComposerTagTooltip があればそれで描画する。例外はログに出して既定表示にフォールバック。
// - アイコン URL は組み込みアイコンか安全な画像 src の場合だけ使い、CSS 変数（cssUrlVar）経由で設定する。
// - クリック/Enter/Space でホストの onComposerTagClick に、タグ情報とクリック位置の矩形（anchorRect）を渡す。
//   stopPropagation で外側の要素（メッセージ行など）へのクリック伝播を止める。
// 【補足】`'user-message' as const` はリテラル型として固定するための指定（string に広がらないようにする）。
export function ReadonlyComposerTag({
  tag,
  composerTagIcons,
  renderComposerTag,
  renderComposerTagTooltip,
  onComposerTagClick,
  title,
  preserveCustomKindLabel = false,
}: {
  tag: WebShellComposerTag;
  composerTagIcons: WebShellComposerTagIconMap | undefined;
  renderComposerTag: ComposerTagRenderer | undefined;
  renderComposerTagTooltip: ComposerTagRenderer | undefined;
  onComposerTagClick: ComposerTagClickHandler | undefined;
  title?: string;
  preserveCustomKindLabel?: boolean;
}) {
  const info = { tag, placement: 'user-message' as const, readonly: true };
  let custom: ReactNode | null | undefined;
  let tooltip: ReactNode | null | undefined;
  try {
    custom = renderComposerTag?.(info);
  } catch (error) {
    console.warn('[WebShell] user message tag render failed', error);
  }
  try {
    tooltip = renderComposerTagTooltip?.(info);
  } catch (error) {
    console.warn('[WebShell] user message tag tooltip render failed', error);
  }
  const clickable = Boolean(onComposerTagClick);
  const viewModel = preserveCustomKindLabel
    ? getComposerTagViewModel(tag, composerTagIcons)
    : null;
  const rawTagLabel = getComposerTagLabel(tag);
  const tagValue = viewModel?.tagValue ?? getComposerTagValue(tag);
  const tagLabel = viewModel?.tagLabel ?? (tag.kind ? '' : rawTagLabel);
  const fallback = viewModel?.fallback ?? tag.id;
  const iconUrl =
    tag.icon ??
    viewModel?.iconUrl ??
    getComposerTagIconUrl(tag.kind, composerTagIcons);
  const safeIconUrl =
    iconUrl && (isBuiltinComposerTagIconUrl(iconUrl) || isSafeImageSrc(iconUrl))
      ? iconUrl
      : undefined;
  return (
    <span
      className={`${styles.messageTag}${
        clickable ? ` ${styles.messageTagClickable}` : ''
      }`}
      role={clickable ? 'button' : undefined}
      tabIndex={clickable ? 0 : undefined}
      title={title ?? getTagText(tag)}
      onClick={(event) => {
        if (!clickable) return;
        event.stopPropagation();
        onComposerTagClick?.({
          ...info,
          anchorRect: event.currentTarget.getBoundingClientRect(),
        });
      }}
      onKeyDown={(event) => {
        if (!clickable) return;
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        onComposerTagClick?.({
          ...info,
          anchorRect: event.currentTarget.getBoundingClientRect(),
        });
      }}
    >
      {custom ?? (
        <>
          {isPreviewableFileComposerTag(tag) &&
          !tag.icon &&
          safeIconUrl === getComposerTagIconUrl('file') ? (
            <FileTypeIcon
              name={tagValue}
              size={16}
              className={styles.fileTagIcon}
              aria-hidden="true"
            />
          ) : safeIconUrl ? (
            <span
              className={styles.messageTagIcon}
              style={cssUrlVar('--user-message-tag-icon-url', safeIconUrl)}
              aria-hidden="true"
            />
          ) : null}
          {tagLabel && (
            <span className={styles.messageTagLabel}>{tagLabel}</span>
          )}
          {tagValue ? (
            <span className={styles.messageTagValue}>{tagValue}</span>
          ) : !tagLabel ? (
            <span className={styles.messageTagLabel}>{fallback}</span>
          ) : null}
        </>
      )}
      {tooltip !== undefined && tooltip !== null && (
        <span className={styles.messageTagTooltip} role="tooltip">
          {tooltip}
        </span>
      )}
    </span>
  );
}
