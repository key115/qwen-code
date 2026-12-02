// 【補足】このファイルの役割: トランスクリプト上の「システムメッセージ」（種類が 'system' のメッセージ。
// variant は info/error/warning）を描画するコンポーネント。components/MessageItem.tsx から呼ばれる。
// 1 つのコンポーネントが source（発生元）・data（構造化データ）・content（本文）を見て表示形式を振り分ける:
// - バックグラウンドタスク結果の開始行、ターン途中で注入されたユーザーメッセージ、ESC による中断表示
// - 各種「パネル」: コンテキスト使用量（ContextUsageMessage）、/stats（StatsMessage）、
//   /status（StatusMessage）、MCP・タスク状況（daemon-status-cards 経由）、ゴール状況（GoalStatusMessage）
// - バックグラウンドタスク完了通知、ビジョンブリッジ（画像変換）通知、/compress の結果などの国際化表示
// - どれにも当たらなければ Markdown（error/warning は <pre>）で本文をそのまま表示する
import { formatSubscriptionQuotaDisplay } from '@qwen-code/qwen-code-core/utils/subscription-quota.js';
import { useSubagentDetails } from '../../subagentDetailsContext';
import { parseBackgroundTurn } from '../../utils/background-turn';
import { memo, useCallback } from 'react';
import {
  CheckIcon,
  CircleCheckIcon,
  CircleMinusIcon,
  CircleXIcon,
  CopyIcon,
  LinkIcon,
  FileTextIcon,
  InfoIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  warnClipboardWriteFailure,
  writeClipboardText,
} from '../../utils/clipboard';
import {
  formatCompressionTokens,
  parseContextCompressionMeta,
} from '../../utils/contextCompression';
import { useCopiedFlash } from '../../hooks/useCopiedFlash';
import { formatTurnDuration } from '../../utils/turnDuration';
import {
  ContextUsageMessage,
  parseContextUsageMessage,
} from './ContextUsageMessage';
import type { DaemonContextMemoryDetail } from '@qwen-code/web-shell/daemon-react-sdk';
import { StatsMessage, parseStatsMessage } from './StatsMessage';
import { StatusMessage, parseStatusMessage } from './StatusMessage';
import { useDaemonStatusCards } from './daemon-status-cards-context';
import { GoalStatusMessage, parseGoalStatusMessage } from './GoalStatusMessage';
import { Markdown } from './Markdown';
import { UserMessage } from './UserMessage';
import { Button } from '../ui/button';
import styles from './SystemMessage.module.css';

// 【補足】props の主な意味: content = 本文、variant = 重要度、source = 発生元の種別文字列
// （'recap'・'goal'・'prompt_cancelled' など）、data = 発生元ごとの構造化データ（型は unknown なので
// 使う側で型ガードして読む）。on〜 はクリック時のコールバック（親の MessageItem / App から渡される）。
interface SystemMessageProps {
  content: string;
  variant: 'info' | 'error' | 'warning';
  source?: string;
  data?: unknown;
  images?: Array<{ data: string; mimeType: string }>;
  files?: Array<{
    name: string;
    mimeType: string;
    attachmentId?: string;
  }>;
  /** Run /context detail, exactly like typing it (context-usage panels). （/context detail を入力したのと同じように実行する（コンテキスト使用量パネル用）） */
  onShowContextDetail?: () => void;
  /** Open a context instruction file in a read-only preview. （コンテキスト指示ファイル（QWEN.md 等）を読み取り専用プレビューで開く） */
  onOpenMemoryFile?: (
    file: DaemonContextMemoryDetail,
    workspaceCwd: string,
  ) => void;
  // 【補足】バックグラウンドタスクを起動したツール呼び出し（callId）の位置へスクロールする。見つかれば true。
  onLocateBackgroundSource?: (messageId: string, callId?: string) => boolean;
  /** Click an image to preview it in the right panel. （画像をクリックすると右パネルでプレビューする） */
  onImagePreview?: (src: string, alt?: string) => void;
  onAttachmentPreview?: (file: {
    name: string;
    mimeType?: string;
    attachmentId?: string;
  }) => void;
  // 【補足】エラー表示の下に「再試行」ボタンを出すかどうかと、その押下時の処理。
  showRetryHint?: boolean;
  onRetryClick?: () => void;
}

// 【補足】「ビジョンブリッジ」通知（source='vision_bridge_notice'）を UI 言語の文言に整形する。
// 画像を扱えないモデル向けに、別の視覚モデルで画像をテキスト化した結果（成功/失敗/スキップ、変換件数、
// 省略件数、外部送信の有無）を伝える。data は unknown なので、各フィールドを typeof 等で 1 つずつ検証し、
// 形が想定外なら undefined を返して呼び出し側で元の content 表示にフォールバックさせる。
// t は useI18n() の戻り値の t 関数の型（ReturnType<typeof useI18n>['t'] で型だけを取り出している）。
function formatVisionBridgeNotice(
  data: unknown,
  t: ReturnType<typeof useI18n>['t'],
): string | undefined {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return undefined;
  }
  const notice = data as Record<string, unknown>;
  const status = notice['status'];
  if (status !== 'ok' && status !== 'failed' && status !== 'skipped') {
    return undefined;
  }
  const modelName =
    typeof notice['modelName'] === 'string'
      ? notice['modelName']
      : t('visionBridge.model');
  const modelEndpoint = notice['modelEndpoint'];
  const target =
    typeof modelEndpoint === 'string'
      ? `${modelName} (${modelEndpoint})`
      : modelName;
  const convertedCount = notice['convertedCount'];
  const omittedCount = notice['omittedCount'];
  const egressOccurred = notice['egressOccurred'];
  if (
    typeof convertedCount !== 'number' ||
    !Number.isFinite(convertedCount) ||
    !Number.isInteger(convertedCount) ||
    convertedCount < 0 ||
    typeof omittedCount !== 'number' ||
    !Number.isFinite(omittedCount) ||
    !Number.isInteger(omittedCount) ||
    omittedCount < 0 ||
    typeof egressOccurred !== 'boolean'
  ) {
    return undefined;
  }
  return t(`visionBridge.${status}`, {
    modelName,
    target,
    convertedCount,
    omittedCount,
    egressOccurred: egressOccurred ? 1 : 0,
  });
}

/**
 * Localized replacement for the `/compress` sentences: the daemon formats its
 * own English lines (kept for text-only ACP hosts), so every row of the
 * compression flow is rendered here in this UI's language, with grouping that
 * follows the UI language rather than the browser locale.
 *
 * The warning is the one exception — it is server-authored prose, so it is
 * shown verbatim, on its own line (two trailing spaces = Markdown hard break,
 * matching how the daemon itself joins it).
 *
 * 日本語
 * `/compress` の文章を UI 言語に置き換えたもの。デーモンは自前の英語の行を整形して送ってくる
 * （テキストのみの ACP ホスト向けに残している）ため、圧縮フローの各行はここでこの UI の言語で描画し直す。
 * 数値の桁区切りもブラウザのロケールではなく UI の言語に合わせる。
 *
 * 警告だけは例外で、サーバーが書いた文章なのでそのまま、独立した行に表示する（末尾の空白 2 つ =
 * Markdown の強制改行。デーモン自身が連結するやり方と同じ）。
 *
 * 【補足】phase ごとの表示: 'notice' = 指示ファイルが上限で切り詰められた旨、'progress' = 圧縮中、
 * 'noop' = 圧縮不要、それ以外（完了）= 「X トークン → Y トークン」（推定値なら推定である旨の表記付き）。
 */
function formatContextCompression(
  data: unknown,
  t: ReturnType<typeof useI18n>['t'],
  language: string,
): string | undefined {
  const meta = parseContextCompressionMeta(data);
  if (!meta) return undefined;
  if (meta.phase === 'notice') {
    return t('contextCompression.instructionsTruncated', {
      max: formatCompressionTokens(meta.instructionsLimit, false, language),
    });
  }
  if (meta.phase === 'progress') return t('contextUsage.compressing');
  if (meta.phase === 'noop') return t('contextCompression.noop');
  const { result } = meta;
  const line = t('contextCompression.result', {
    from: formatCompressionTokens(
      result.originalTokenCount,
      result.originalTokenCountIsEstimated,
      language,
    ),
    to: formatCompressionTokens(
      result.newTokenCount,
      result.newTokenCountIsEstimated,
      language,
    ),
  });
  return result.warning ? `${line}  \n${result.warning}` : line;
}

export const SystemMessage = memo(function SystemMessage({
  content,
  variant,
  source,
  data,
  images,
  files,
  onShowContextDetail,
  onOpenMemoryFile,
  onLocateBackgroundSource,
  onImagePreview,
  onAttachmentPreview,
  showRetryHint = false,
  onRetryClick,
}: SystemMessageProps) {
  const { language, t } = useI18n();
  // 【補足】サブスクリプションの利用枠（クォータ）超過エラーなら、data の情報から UI 言語の文言に置き換える。
  // `'subscriptionQuota' in data` は TypeScript の in 演算子による型ガードで、以降 data.subscriptionQuota を参照できる。
  if (
    variant === 'error' &&
    data &&
    typeof data === 'object' &&
    'subscriptionQuota' in data
  ) {
    content =
      formatSubscriptionQuotaDisplay(data.subscriptionQuota, t) ?? content;
  }
  // 【補足】ログイン資格情報の失効メッセージは英語固定でコアから届くため、完全一致で検出して翻訳文言に差し替える
  // （同じ文字列は packages/harness/core/src/qwen/subscription/session.ts 等にある）。
  if (
    content ===
    'Your login credentials are no longer valid. Run /auth to sign in again.'
  ) {
    content = t('subscription.loginRequired');
  }
  // 【補足】ここでのフック呼び出し（use〜）は、下の早期 return より前に置かれている。React のフックは
  // 毎回同じ順序で呼ぶ必要がある（条件分岐の中で呼ぶと描画ごとに順序が変わり不具合になる）ため。
  // statusCards: MCP/タスク状況カードの描画関数をコンテキスト（daemon-status-cards-context.ts）経由で受け取る。
  // 実体は daemon-status-cards.tsx で、App.tsx / ChatPane.tsx / WebShellTranscript.tsx が Provider で渡す。
  // 【推測】重い McpStatusMessage / TasksStatusMessage をこのファイルから直接 import しないための注入。
  const statusCards = useDaemonStatusCards();
  const subagentDetails = useSubagentDetails();
  const backgroundDetails = subagentDetails?.onOpenBackground;
  const openSession = subagentDetails?.onOpenSession;
  const [copied, flashCopied] = useCopiedFlash();
  const handleCopy = useCallback(() => {
    void writeClipboardText(content)
      .then(() => {
        flashCopied();
      })
      .catch(warnClipboardWriteFailure);
  }, [content, flashCopied]);
  // 【補足】バックグラウンドタスク（サブエージェント・シェル・他セッションからの返信など）の結果を受けて
  // 新しいターンが始まったことを示す 1 行の通知。状態に応じたアイコン、種類、ラベル、
  // 「起動元へ移動」「詳細を開く」ボタンを並べる。
  if (source === 'background_notification_turn_started') {
    const turn = parseBackgroundTurn(data);
    const backgroundTask = (
      data as
        | {
            backgroundTask?: {
              status?: string;
              fromSession?: { sessionId?: unknown; workspaceCwd?: unknown };
            };
          }
        | undefined
    )?.backgroundTask;
    // A reply from another session opens that session, not task details.
    // 他セッションからの返信の場合は、タスク詳細ではなくそのセッションを開く。
    const fromSession = backgroundTask?.fromSession;
    const openFromSession =
      openSession && turn && typeof fromSession?.sessionId === 'string'
        ? () =>
            openSession({
              sessionId: fromSession.sessionId as string,
              ...(typeof fromSession.workspaceCwd === 'string'
                ? { workspaceCwd: fromSession.workspaceCwd }
                : {}),
              title: turn.label ?? turn.kind,
            })
        : undefined;
    const taskStatus = backgroundTask?.status;
    const markerLabel =
      taskStatus === 'completed'
        ? t('system.taskCompleted')
        : taskStatus === 'failed'
          ? t('system.taskFailed')
          : taskStatus === 'cancelled'
            ? t('system.taskCancelled')
            : t('background.result');
    const MarkerIcon =
      taskStatus === 'completed'
        ? CircleCheckIcon
        : taskStatus === 'failed'
          ? CircleXIcon
          : taskStatus === 'cancelled'
            ? CircleMinusIcon
            : InfoIcon;
    // 【補足】下の JSX 内の既存コメント「A peer turn has no task behind it to show the details of.」の訳:
    // peer（他セッションからの返信）のターンには、詳細を表示すべきタスクが背後に無い。
    // そのため「詳細」ボタンは、他セッションを開ける場合か peer 以外のターンのときだけ出す。
    return (
      <div
        className={`${styles.notificationBubble} ${styles.backgroundResult}`}
        role="status"
        data-background-turn-start
      >
        <span
          className={styles.notificationIcon}
          data-tone={
            taskStatus === 'completed'
              ? 'success'
              : taskStatus === 'failed'
                ? 'error'
                : 'info'
          }
          aria-label={markerLabel}
          title={markerLabel}
          role="img"
        >
          <MarkerIcon aria-hidden="true" />
        </span>
        <span className="shrink-0 text-muted-foreground">
          {t(
            turn?.kind === 'peer' || backgroundTask?.fromSession
              ? 'background.peer'
              : turn?.kind === 'agent'
                ? 'background.agent'
                : 'background.task',
          )}
        </span>
        <span aria-hidden="true" className="text-muted-foreground">
          ·
        </span>
        <span
          className="min-w-0 flex-1 truncate"
          title={turn?.label ?? turn?.kind ?? content}
        >
          {turn?.label ?? turn?.kind ?? content}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-2">
          {onLocateBackgroundSource && turn?.toolUseId && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-auto gap-1 p-0 font-normal text-muted-foreground hover:bg-transparent hover:text-foreground"
              onClick={() => onLocateBackgroundSource('', turn.toolUseId)}
            >
              <LinkIcon size={12} aria-hidden="true" />
              {t('background.source')}
            </Button>
          )}
          {/* A peer turn has no task behind it to show the details of. */}
          {(openFromSession ||
            (backgroundDetails && turn && turn.kind !== 'peer')) && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-auto gap-1 p-0 font-normal text-muted-foreground hover:bg-transparent hover:text-foreground"
              onClick={() =>
                openFromSession ? openFromSession() : backgroundDetails?.(turn!)
              }
            >
              <FileTextIcon size={12} aria-hidden="true" />
              {t('background.details')}
            </Button>
          )}
        </span>
      </div>
    );
  }
  // 【補足】応答の途中でユーザーが送った追加メッセージ（保留キューからターンに注入されたもの）は、
  // ユーザーの吹き出しとして表示する。
  if (source === 'mid_turn_message_injected') {
    return (
      <UserMessage
        content={content}
        images={images}
        files={files}
        onImagePreview={onImagePreview}
        onAttachmentPreview={onAttachmentPreview}
      />
    );
  }
  // The user ESC-cancelled a live stream. Render it right-aligned and subtle —
  // a user-initiated stop reads as belonging to the user side of the transcript.
  // ユーザーが ESC でストリーミングを中断した。右寄せで控えめに表示する —
  // ユーザーが起こした停止なので、トランスクリプトのユーザー側に属するものとして見せる。
  // 【補足】data.elapsedMs があれば「◯秒後に停止」、無ければ単に「停止」と表示する。
  if (source === 'prompt_cancelled') {
    const elapsedMs =
      data && typeof data === 'object' && 'elapsedMs' in data
        ? data.elapsedMs
        : undefined;
    return (
      <div className={styles.cancelled} role="status">
        <span>
          {typeof elapsedMs === 'number' &&
          Number.isFinite(elapsedMs) &&
          elapsedMs >= 0
            ? t('turn.stoppedAfter', {
                duration: formatTurnDuration(elapsedMs),
              })
            : t('turn.stopped')}
        </span>
      </div>
    );
  }
  // 【補足】ここから下は info メッセージの「パネル判定」の連鎖。各 parse 関数は該当しなければ null を返すので、
  // 上から順に試して最初に当たったパネルを描く（コンテキスト使用量 → /stats → /status → MCP →
  // タスク状況 → ゴール）。flushMessage は吹き出しの余白を詰めてパネルを全幅で見せるためのスタイル。
  const contextUsage =
    variant === 'info' ? parseContextUsageMessage(content, data) : null;
  if (contextUsage) {
    return (
      <div className={styles.flushMessage}>
        <ContextUsageMessage
          status={contextUsage}
          onShowDetail={onShowContextDetail}
          onOpenMemoryFile={
            onOpenMemoryFile
              ? (file) =>
                  onOpenMemoryFile(
                    file,
                    contextUsage.workspaceRoot ?? contextUsage.workspaceCwd,
                  )
              : undefined
          }
        />
      </div>
    );
  }

  const statsData =
    variant === 'info' ? parseStatsMessage(content, data) : null;
  if (statsData) {
    return (
      <div className={styles.flushMessage}>
        <StatsMessage view={statsData.view} status={statsData.status} />
      </div>
    );
  }

  const statusInfo = variant === 'info' ? parseStatusMessage(content) : null;
  if (statusInfo) {
    return (
      <div className={styles.flushMessage}>
        <StatusMessage info={statusInfo} />
      </div>
    );
  }

  const mcpStatusCard =
    variant === 'info' ? statusCards.renderMcpStatus?.(content) : null;
  if (mcpStatusCard) {
    return <div className={styles.flushMessage}>{mcpStatusCard}</div>;
  }

  const tasksStatusCard =
    variant === 'info' ? statusCards.renderTasksStatus?.(content) : null;
  if (tasksStatusCard) {
    return <div className={styles.flushMessage}>{tasksStatusCard}</div>;
  }

  // 【補足】ゴール状況は source='goal' のときは data から、それ以外は content 文字列から復元する。
  const goalStatus =
    variant === 'info'
      ? source === 'goal'
        ? parseGoalStatusMessage(data)
        : parseGoalStatusMessage(content)
      : null;
  if (goalStatus) {
    return (
      <div className={styles.flushMessage}>
        <GoalStatusMessage status={goalStatus} />
      </div>
    );
  }

  // 【補足】ここからは通常のテキスト表示。モデル切り替えの要約は空白・改行をそのまま保つため <pre>、
  // recap（要約）は専用スタイル。バックグラウンドタスク完了通知は別のバブル表示にする。
  const preserveWhitespace =
    variant === 'info' && source === 'model_switch_summary';
  const isRecap = variant === 'info' && source === 'recap';
  const isTaskNotification =
    variant === 'info' &&
    (source === 'background_notification' ||
      source === 'background_task_completed');
  const notificationData =
    isTaskNotification && typeof data === 'object' && data !== null
      ? (data as Record<string, unknown>)
      : undefined;
  // 【補足】通知の data から指定キーの値を型を確かめて取り出す小さなヘルパー（型が違えば undefined）。
  const stringField = (key: string): string | undefined => {
    const value = notificationData?.[key];
    return typeof value === 'string' ? value : undefined;
  };
  const numberField = (key: string): number | undefined => {
    const value = notificationData?.[key];
    return typeof value === 'number' ? value : undefined;
  };
  const taskStatus = stringField('status');
  const taskNotificationLabel =
    taskStatus === 'completed'
      ? t('system.taskCompleted')
      : taskStatus === 'failed'
        ? t('system.taskFailed')
        : taskStatus === 'cancelled'
          ? t('system.taskCancelled')
          : t('system.taskNotification');
  const taskNotificationTone =
    taskStatus === 'completed'
      ? 'success'
      : taskStatus === 'failed'
        ? 'error'
        : 'neutral';
  const TaskNotificationIcon =
    taskStatus === 'completed'
      ? CircleCheckIcon
      : taskStatus === 'failed'
        ? CircleXIcon
        : taskStatus === 'cancelled'
          ? CircleMinusIcon
          : InfoIcon;

  const visionBridgeContent =
    source === 'vision_bridge_notice'
      ? formatVisionBridgeNotice(data, t)
      : undefined;
  const contextCompressionContent =
    source === 'context_compression'
      ? formatContextCompression(data, t, language)
      : undefined;
  // 【補足】`??`（Null 合体演算子）で、整形できた方を優先し、どちらも undefined なら元の content を使う。
  const displayContent =
    contextCompressionContent ?? visionBridgeContent ?? content;

  const taskKind = stringField('kind');
  const taskCommandLabel = stringField('commandLabel');
  const taskDescription = stringField('description');
  const taskEventCount = numberField('eventCount');
  const taskDroppedLines = numberField('droppedLines');
  // 【補足】タスク完了通知の本文を、種類（shell/monitor/agent）と終了状態から i18n キー
  // `notification.<kind>.<status>` を組み立てて UI 言語の文言にする。即時実行関数（IIFE）で値を 1 つ作っている。
  // 必要な情報が欠けていれば undefined を返し、デーモンが送ってきた content を Markdown でそのまま表示する。
  const taskI18nText = (() => {
    if (!taskKind || !taskStatus) return undefined;
    if (
      taskStatus !== 'completed' &&
      taskStatus !== 'failed' &&
      taskStatus !== 'cancelled'
    ) {
      return undefined;
    }
    const key = `notification.${taskKind}.${taskStatus}` as const;
    if (taskKind === 'shell') {
      return taskCommandLabel
        ? t(key, { command: taskCommandLabel })
        : undefined;
    }
    if (taskKind === 'monitor' || taskKind === 'agent') {
      return taskDescription
        ? t(key, {
            description: taskDescription,
            events: taskEventCount ?? 0,
            droppedLines: taskDroppedLines ?? 0,
          })
        : undefined;
    }
    return undefined;
  })();

  const renderedContent = preserveWhitespace ? (
    <pre>{displayContent}</pre>
  ) : variant === 'info' ? (
    <Markdown content={displayContent} />
  ) : (
    <pre>{displayContent}</pre>
  );

  // 【補足】awaitingProcessing=true は、通知がまだエージェントに処理されていない（保留中）ことを示し、
  // 「保留中」ラベルを出す。
  if (isTaskNotification) {
    return (
      <div
        className={`${styles.notificationBubble} ${styles.backgroundResult}`}
      >
        <span
          className={styles.notificationIcon}
          data-tone={taskNotificationTone}
          role="img"
          aria-label={taskNotificationLabel}
          title={taskNotificationLabel}
        >
          <TaskNotificationIcon aria-hidden="true" />
        </span>
        <div
          className={`min-w-0 flex-1${taskI18nText ? ' truncate' : ''}`}
          title={taskI18nText}
        >
          {taskI18nText ?? <Markdown content={content} />}
        </div>
        {notificationData?.['awaitingProcessing'] === true && (
          <span className="ml-auto shrink-0 text-muted-foreground">
            {t('background.pending')}
          </span>
        )}
      </div>
    );
  }

  // 【補足】通常のシステムメッセージ。turn_error のエラーにはコピーボタンを付け、
  // showRetryHint のときは再試行ボタンを出す。
  return (
    <div
      className={`${styles.message} ${styles[variant]} ${
        preserveWhitespace ? styles.modelSwitch : ''
      } ${isRecap ? styles.recap : ''}`}
    >
      <div className={styles.content}>
        {renderedContent}
        {showRetryHint && onRetryClick && (
          <div className={styles.retryHint}>
            <button
              type="button"
              className={styles.retryButton}
              onClick={onRetryClick}
            >
              {t('retry.hint')}
            </button>
          </div>
        )}
        {source === 'turn_error' && variant === 'error' && (
          <div className={styles.actions} data-web-shell-message-actions>
            <button
              type="button"
              className={styles.copyButton}
              title={t('common.copy')}
              aria-label={t('common.copy')}
              onClick={handleCopy}
            >
              {copied ? (
                <CheckIcon aria-hidden="true" />
              ) : (
                <CopyIcon aria-hidden="true" />
              )}
            </button>
          </div>
        )}
      </div>
    </div>
  );
});
