// 【補足】このファイルの役割: チャット画面上部の「コンテキストヘッダー」。
// 左端にワークスペース（フォルダ）アイコン、中央に任意のタイトル等（content）、右側に
// 環境パネル・コンテキスト使用量・トークン使用量・右パネル・スケジュールタスク・成果物（artifact）
// などの操作ボタンを並べる。表示するボタンは props で渡されたコールバックの有無で決まる
// （コールバックを渡さなければボタン自体を出さない、という設計）。
// 主な呼び出し元: client/App.tsx、client/components/managed/ManagedSessionsPage.tsx。
// 【補足】`import type` は型だけを取り込む ESM の構文で、実行時にはコードから消える（Java の import と違い、
// 値と型の import を区別する）。
import type { ReactNode } from 'react';
import {
  CalendarClockIcon,
  FolderClosedIcon,
  GaugeIcon,
  LayoutListIcon,
  LayersIcon,
  PackageIcon,
  PanelRightIcon,
} from 'lucide-react';
import { useI18n } from '../i18n';
import { useSharedNow } from '../hooks/useSharedNow';
import { formatCountdown } from './dialogs/scheduledTasksSchedule';
import styles from './ChatContextHeader.module.css';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from './ui/tooltip';

// 【補足】ヘッダーに渡す props（React コンポーネントの引数）。`?:` が付いたものは省略可能（optional）で、
// 省略すると undefined になる。多くの `onOpenXxx?` は「渡されたときだけそのボタンを表示する」スイッチを兼ねる。
interface ChatContextHeaderProps {
  // 【補足】ヘッダー中央に描画する任意の要素（タイトルなど）。ReactNode は JSX・文字列・null 等を受け付ける型。
  content: ReactNode;
  /** Names where the chat runs, beside the actions; hidden when omitted. （チャットがどこで実行されているかを操作ボタンの横に表示する。省略時は非表示） */
  location?: ReactNode;
  /**
   * Workspace shown as the header's leading icon. Omitting it means the shell
   * has no workspace: the icon stays the same folder and only its tooltip says
   * so. In a session this icon always reports the workspace; the empty-state
   * header can defer to a visible composer workspace selector.
   *
   * 日本語
   * ヘッダー先頭のアイコンが表すワークスペース名。省略は「シェルにワークスペースが無い」ことを意味する:
   * その場合もアイコンは同じフォルダのままで、ツールチップの文言だけが「ワークスペースなし」になる。
   * セッション中はこのアイコンが常にワークスペースを示す。空状態（新規タスク画面）のヘッダーでは、
   * 入力欄に表示されるワークスペース選択に表示を任せてよい。
   */
  workspaceName?: string;
  /** Full workspace path, shown as the leading icon's hover tooltip. （ワークスペースのフルパス。先頭アイコンのホバー時ツールチップに表示する） */
  workspacePath?: string;
  /**
   * Hides the leading workspace icon when the new-task composer's workspace
   * selector is visible and already names the workspace.
   *
   * 日本語
   * 新規タスク用の入力欄にワークスペース選択が表示されていて、すでにワークスペース名が見えている場合に
   * 先頭のワークスペースアイコンを隠す（同じ情報の二重表示を避けるため）。
   */
  hideWorkspaceIcon?: boolean;
  // 【補足】environment（環境パネル: サブエージェントやバックグラウンドタスクの一覧）の開閉状態と、
  // そもそもトグルボタンを出すかどうか。
  environmentOpen: boolean;
  environmentAvailable: boolean;
  /** Whether the panel holds an in-progress subagent or background task. （環境パネル内に実行中のサブエージェントやバックグラウンドタスクがあるか。true ならボタンに活動中ドットを出す） */
  environmentRunning?: boolean;
  // 【補足】右パネル（成果物などを表示するサイドパネル）の開閉状態と、トグルボタンを出すかどうか。
  // 下の 2 つのコールバックはそれぞれのトグルボタン（環境パネル / 右パネル）のクリック時に呼ばれる。
  rightPanelOpen: boolean;
  rightPanelAvailable: boolean;
  onToggleEnvironment: () => void;
  onToggleRightPanel: () => void;
  /** Opens the current workspace file tree; informational when omitted. （現在のワークスペースのファイルツリーを開く。省略時はアイコンが表示専用になりクリックできない） */
  onOpenFiles?: () => void;
  /** Opens the session token-usage panel; hidden when omitted. （セッションのトークン使用量パネルを開く。省略時はボタン非表示） */
  onOpenTokenUsage?: () => void;
  /** Opens the session context panel; hidden when omitted. （セッションのコンテキスト（LLM に渡す会話文脈の使用量）パネルを開く。省略時はボタン非表示） */
  onOpenContextUsage?: () => void;
  /** Session artifact count; the artifact entry shows when greater than 0. （セッションの成果物（artifact）数。0 より大きいときに成果物ボタンを表示する） */
  artifactCount?: number;
  /** Toggles the right panel's artifacts list tab; hidden when omitted. （右パネルの成果物一覧タブを開閉する。省略時はボタン非表示） */
  onOpenArtifacts?: () => void;
  /**
   * Whether the artifacts list tab is the active right-panel tab. With zero
   * artifacts the entry still renders as the close affordance only in that
   * case, not for unrelated open tabs.
   *
   * 日本語
   * 成果物一覧タブが右パネルで現在アクティブなタブかどうか。成果物が 0 件でも、このタブが開いている
   * 場合に限りボタンを「閉じるための操作口」として表示し続ける（他のタブが開いているだけなら表示しない）。
   * 【補足】これが無いと、成果物が 0 件になった瞬間にボタンが消え、開いたタブを閉じる手段が無くなる。
   */
  artifactsTabActive?: boolean;
  /** Session scheduled task count (durable bound + session-scoped); shown when > 0. （セッションのスケジュールタスク数（永続的に紐付いたもの + セッション限定のもの）。0 より大きいときに表示） */
  scheduledTaskCount?: number;
  /** Count of enabled/active scheduled tasks in this session. （このセッションで有効（一時停止していない）なスケジュールタスクの数） */
  scheduledTaskActiveCount?: number;
  /** Earliest next fire timestamp (epoch ms) among active tasks. （有効なタスクのうち最も早い次回実行時刻（エポックミリ秒）。null は予定なし） */
  scheduledTaskNextRunAt?: number | null;
  /** Opens the environment panel's scheduled-tasks section; hidden when omitted. （環境パネルのスケジュールタスク欄を開く。省略時はボタン非表示） */
  onOpenScheduledTasks?: () => void;
  /** Renders an optional leading action button ahead of header actions. （操作ボタン群の先頭に任意のボタンを描画する。引数は共通ボタン用の CSS クラス名） */
  renderLeadingAction?: (actionClassName: string) => ReactNode;
}

// 【補足】ヘッダー本体。引数の `{ content, location, ... }: ChatContextHeaderProps` は分割代入
// （destructuring）で、props オブジェクトの各プロパティをローカル変数として取り出している。
export function ChatContextHeader({
  content,
  location,
  workspaceName,
  workspacePath,
  hideWorkspaceIcon,
  environmentOpen,
  environmentAvailable,
  environmentRunning,
  rightPanelOpen,
  rightPanelAvailable,
  onToggleEnvironment,
  onToggleRightPanel,
  onOpenFiles,
  onOpenTokenUsage,
  onOpenContextUsage,
  artifactCount,
  onOpenArtifacts,
  artifactsTabActive,
  scheduledTaskCount,
  scheduledTaskActiveCount,
  scheduledTaskNextRunAt,
  onOpenScheduledTasks,
  renderLeadingAction,
}: ChatContextHeaderProps) {
  // 【補足】t は翻訳関数（キー → 表示言語の文字列）。
  const { t } = useI18n();
  // 【補足】「次回実行までのカウントダウン」を出すべきかの判定。ボタンが表示され、タスクが 1 件以上あり、
  // そのうち有効なものがあり、次回実行時刻が分かっている場合のみ true。
  // `?? 0` は null/undefined のとき 0 として扱う Null 合体演算子（nullish coalescing）。
  const hasActiveScheduledCountdown =
    Boolean(onOpenScheduledTasks) &&
    (scheduledTaskCount ?? 0) > 0 &&
    (scheduledTaskActiveCount ?? 0) > 0 &&
    scheduledTaskNextRunAt != null;
  // 【補足】useSharedNow は複数コンポーネントで共有する「現在時刻」を定期更新して返すフック
  // （client/hooks/useSharedNow.ts）。enabled=false の間はタイマーを動かさないので、
  // カウントダウン不要時に無駄な再描画が起きない。
  const now = useSharedNow(hasActiveScheduledCountdown);
  const scheduledCountdown =
    hasActiveScheduledCountdown && scheduledTaskNextRunAt != null
      ? formatCountdown(scheduledTaskNextRunAt - now, t)
      : null;
  // 【補足】タスクはあるが全て一時停止中かどうか。true ならボタンを「停止中」の見た目にし、カウントダウンも出さない。
  const scheduledPausedOnly =
    (scheduledTaskCount ?? 0) > 0 && (scheduledTaskActiveCount ?? 0) === 0;
  // 【補足】スケジュールタスクボタンの aria-label / title に使う文言。ネストした三項演算子なので手順で書くと:
  // 1. タスクが 0 件（または不明）なら undefined（ボタン自体も出ない）
  // 2. 全て一時停止中なら「N 件（停止中）」
  // 3. カウントダウンがあり、それが「今すぐ（dueNow）」なら「N 件 · 今すぐ」
  // 4. カウントダウンがあれば「N 件 · 次回: 5分後」のような形
  // 5. それ以外は「N 件」だけ
  const scheduledEntryLabel =
    scheduledTaskCount != null && scheduledTaskCount > 0
      ? scheduledPausedOnly
        ? t('chatHeader.scheduledTasksPaused', { count: scheduledTaskCount })
        : scheduledCountdown
          ? scheduledCountdown === t('scheduledTasks.dueNow')
            ? `${t('chatHeader.openScheduledTasks', { count: scheduledTaskCount })} · ${scheduledCountdown}`
            : `${t('chatHeader.openScheduledTasks', { count: scheduledTaskCount })} · ${t('environment.scheduledTasks.nextRun', { when: scheduledCountdown })}`
          : t('chatHeader.openScheduledTasks', { count: scheduledTaskCount })
      : undefined;
  const workspaceLabel = workspaceName ?? t('sidebar.noWorkspace');
  // 【補足】ファイルツリーを開くコールバックがあればクリック可能な <button>、無ければ表示専用の <span> として
  // 描画する。JSX では変数に入れたタグ名文字列（'button' / 'span'）をそのままコンポーネントとして使える
  // （先頭が大文字の変数名である必要がある）。
  const WorkspaceIcon = onOpenFiles ? 'button' : 'span';
  const workspaceAriaLabel = workspaceName
    ? t('workspace.paneLabel', { name: workspaceName })
    : workspaceLabel;

  // 【補足】描画内容（左から順に）:
  // 1. ワークスペースアイコン（ツールチップに名前とパス）。hideWorkspaceIcon のときは出さない
  // 2. content（中央の任意要素）と location（実行場所の表示）
  // 3. 操作ボタン群: 先頭の任意ボタン → 環境パネル → コンテキスト使用量 → トークン使用量 → 右パネル
  //    → スケジュールタスク（件数 or 1 件ならカウントダウン表示）→ 成果物（件数表示）
  // 各ボタンは `条件 && (<button ...>)` の形で、条件が偽なら何も描画しない（React は false を無視する）。
  // 【補足】成果物ボタンは件数 0 でも「右パネルが開いていて成果物タブがアクティブ」なら表示する
  // （開いたタブを閉じる手段を残すため。artifactsTabActive の説明を参照）。
  return (
    <header className={styles.header} data-testid="chat-context-header">
      {!hideWorkspaceIcon && (
        <TooltipProvider delayDuration={300}>
          <Tooltip>
            <TooltipTrigger asChild>
              <WorkspaceIcon
                type={onOpenFiles ? 'button' : undefined}
                role={onOpenFiles ? undefined : 'img'}
                onClick={onOpenFiles}
                className={styles.workspaceIcon}
                data-testid="chat-header-workspace"
                aria-label={
                  onOpenFiles
                    ? `${t('files.description')}: ${workspaceAriaLabel}`
                    : workspaceAriaLabel
                }
              >
                <FolderClosedIcon />
              </WorkspaceIcon>
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <span className={styles.workspaceTooltip}>
                <span className={styles.workspaceTooltipName}>
                  {workspaceLabel}
                </span>
                {workspaceName && workspacePath ? (
                  <span className={styles.workspaceTooltipPath}>
                    {workspacePath}
                  </span>
                ) : null}
              </span>
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      )}
      <div className={styles.content}>{content}</div>
      {location && (
        <div className="mr-2 flex min-w-0 max-w-[40%] shrink items-center">
          {location}
        </div>
      )}
      <div className={styles.actions}>
        {renderLeadingAction?.(styles.action)}
        {environmentAvailable && (
          <button
            type="button"
            className={styles.action}
            data-web-shell-environment-toggle
            aria-label={t('chatHeader.toggleEnvironment')}
            aria-pressed={environmentOpen}
            title={t('chatHeader.toggleEnvironment')}
            onClick={onToggleEnvironment}
          >
            <LayoutListIcon />
            {environmentRunning && (
              <span
                className={styles.activityDot}
                data-testid="chat-header-environment-activity"
                aria-hidden="true"
              />
            )}
          </button>
        )}
        {onOpenContextUsage && (
          <button
            type="button"
            className={styles.action}
            aria-label={t('contextUsage.title')}
            title={t('contextUsage.title')}
            onClick={onOpenContextUsage}
          >
            <LayersIcon />
          </button>
        )}
        {onOpenTokenUsage && (
          <button
            type="button"
            className={styles.action}
            aria-label={t('tokenUsage.open')}
            title={t('tokenUsage.open')}
            onClick={onOpenTokenUsage}
          >
            <GaugeIcon />
          </button>
        )}
        {rightPanelAvailable && (
          <button
            type="button"
            className={styles.action}
            aria-label={t('chatHeader.toggleRightPanel')}
            aria-pressed={rightPanelOpen}
            title={t('chatHeader.toggleRightPanel')}
            onClick={onToggleRightPanel}
          >
            <PanelRightIcon />
          </button>
        )}
        {onOpenScheduledTasks &&
          scheduledTaskCount != null &&
          scheduledTaskCount > 0 && (
            <button
              type="button"
              className={`${styles.action} ${styles.scheduledAction}${
                scheduledPausedOnly ? ` ${styles.scheduledActionPaused}` : ''
              }`}
              data-web-shell-scheduled-tasks-entry
              data-active={scheduledPausedOnly ? 'false' : 'true'}
              aria-label={scheduledEntryLabel}
              title={scheduledEntryLabel}
              onClick={onOpenScheduledTasks}
            >
              <CalendarClockIcon />
              <span className={styles.artifactCount} aria-hidden="true">
                {!scheduledPausedOnly &&
                scheduledTaskCount === 1 &&
                scheduledCountdown
                  ? scheduledCountdown
                  : scheduledTaskCount}
              </span>
            </button>
          )}
        {onOpenArtifacts &&
          artifactCount != null &&
          (artifactCount > 0 || (rightPanelOpen && artifactsTabActive)) && (
            <button
              type="button"
              className={`${styles.action} ${styles.artifactAction}`}
              data-web-shell-artifacts-entry
              aria-pressed={rightPanelOpen}
              aria-label={t('chatHeader.openArtifacts', {
                count: artifactCount,
              })}
              title={t('chatHeader.openArtifacts', { count: artifactCount })}
              onClick={onOpenArtifacts}
            >
              <PackageIcon />
              <span className={styles.artifactCount} aria-hidden="true">
                {artifactCount}
              </span>
            </button>
          )}
      </div>
    </header>
  );
}
