import { ManagedUserMessageQueue } from './ManagedUserMessageQueue';
import { useManagedUserMessages } from './use-managed-user-messages';
import { useManagedSideQueries } from './use-managed-side-queries';
import { ManagedSideQueryPanel } from './ManagedSideQueryPanel';
import { managedSideQueryCommand } from './managed-side-query-command';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../../i18n';
import { useManagedRecoveryText } from './managed-recovery-messages';
import shellStyles from '../../App.module.css';
import type { Message } from '../../adapters/types';
import {
  ToolDetailsContext,
  type ToolDetailsLoader,
} from '../messages/tools/ToolDetailsContext';
import { ChatSurface } from '../../chat-core/ChatSurface';
import type { WorkspaceSelectorOption } from '../WorkspaceSelector';
import { WelcomeHeader } from '../WelcomeHeader';
import { useWebShellCustomization } from '../../customization';
import { ChatContextHeader } from '../ChatContextHeader';
import { SessionRenameDialog } from '../dialogs/SessionRenameDialog';
import type {
  EditorHandle,
  ComposerSubmitCommit,
} from '../../hooks/useComposerCore';
import {
  clearComposerDraftIfMatches,
  captureComposerDraftGuard,
  getComposerDraftStorageKey,
} from '../../hooks/useComposerCore';
import { Button } from '../ui/button';
import { Badge } from '../ui/badge';
import { Input } from '../ui/input';
import { createManagedMessageProjector } from './managed-session-messages';
import {
  getManagedClientId,
  managedRequestId,
} from './managed-session-storage';
import {
  getComposerPlaceholderKey,
  getComposerPlaceholderState,
} from '../../utils/composerInputState';
import { useManagedFileReferences } from './use-managed-file-references';
import type { ComposerSubmitMetadata } from '../../hooks/useComposerCore';
import { useManagedSession } from './use-managed-session';
import {
  ManagedSessionActions,
  ManagedLifecycleConfirmation,
} from './ManagedSessionActions';
import { useManagedSessionLifecycle } from './use-managed-session-lifecycle';
import { downloadManagedSession } from './managed-session-export';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import type { ManagedLifecycleAction } from './managed-agent-provider';
import { useManagedRecovery } from './use-managed-recovery';
import {
  useManagedTurnCancel,
  type ManagedTurnCancelObserver,
} from './use-managed-turn-cancel';
import { useManagedSessionRename } from './use-managed-session-rename';
import { managedActionKey, useManagedActions } from './use-managed-actions';
import { useManagedChatControllerFromState } from './use-managed-chat-controller';
import {
  exceedsManagedQuestionAnswerLimits,
  managedQuestionAnswersFromDraft,
} from './managed-question-response';
import { useManagedContextCompression } from './use-managed-context-compression';
import { useManagedModelChange } from './use-managed-model-change';
import { useManagedApprovalChange } from './use-managed-approval-change';
import { ManagedPermissionRulesDialog } from './ManagedPermissionRulesDialog';
import { useManagedSkills } from './use-managed-skills';
import { useManagedMcp } from './use-managed-mcp';
import { isNonRetryableClientError } from './managed-request-error';
import { ManagedSessionProgress } from './ManagedSessionProgress';
import { WorkspaceBindingCreator } from './WorkspaceBindingCreator';
import { ManagedWorktreeStatus } from './ManagedSessionWorktrees';
import type { ManagedCreationSkillsSource } from './managed-creation-skills';
import { ManagedWorkspaceNavigation } from './ManagedWorkspaceNavigation';
import { ManagedSessionNavigationRow } from './ManagedSessionNavigationRow';
import {
  ManagedArchivedSessions,
  type ManagedArchivedSessionsStatus,
} from './ManagedArchivedSessions';
import { isManagedSessionRunning } from './managed-agent-provider';
import { ManagedToolResultPanel } from './ManagedToolResultPanel';
import { ManagedArtifactLibraryPage } from './ManagedArtifactLibraryPage';
import { ManagedSurfaceDecisionsDialog } from './ManagedSurfaceDecisionsDialog';
import { ManagedTaskPanel, taskCancelMessage } from './ManagedTaskPanel';
import { useManagedTasks } from './use-managed-tasks';
import { ManagedChildSessionView } from './ManagedChildSessionView';
import { ManagedDiagnosticsPanel } from './ManagedDiagnosticsPanel';
import { managedDiagnosticStatsToUsageSnapshot } from './managed-usage-stats';
import type { ManagedDiagnosticsTab } from './use-managed-diagnostics';
import { ManagedTerminalPanel } from './ManagedTerminalPanel';
import { newManagedTerminalId } from './managed-terminal-protocol';
import { useManagedDiagnosticsText } from './managed-diagnostics-messages';
import { useManagedTaskCancel } from './use-managed-task-cancel';
import { ComposerUsageStats } from '../ComposerUsageStats';
import { TodoFullList } from '../messages/TodoView';
import { getLatestSuccessfulTodos } from '../../utils/todos';
import { getShadowAwareActiveElement } from '../../utils/dom';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedAgentWorkspace,
  ManagedInputBlock,
} from './managed-agent-provider';
import { ManagedLocalFilesControl } from '../ManagedLocalFilesControl';
import type { PromptImage, PromptFile } from '../../adapters/promptTypes';
import {
  encodeManagedInput,
  isManagedInput,
  restoreManagedAttachments,
} from './managed-input';
import {
  readManagedPending,
  saveManagedPending,
} from './managed-pending-storage';

// 【補足】このファイルの役割: Web Shell の「Managed（マネージド）モード」のメイン画面。
// Java 製 managed-agent-server（packages/managed-agent-server）が管理するセッションを対象に、
// セッション一覧（サイドバーのナビゲーション）、会話表示とプロンプト入力（ChatSurface）、
// 承認（approval）・質問への回答、ターンのキャンセル、ライフサイクル操作（アーカイブ/削除等）、
// 回復（recovery）状態の表示、タスクパネル・ターミナル・診断・成果物ライブラリ・サイドクエリ（btw/recap）
// などを 1 画面に統合している。サーバー通信の大半は ./use-managed-*.ts の各フックと
// ManagedAgentProvider（./managed-agent-provider.ts、実装は ./java-managed-agent-provider.ts）が担う。
// 呼び出し元: ../../App.tsx、../../ManagedAgentWebShell.tsx、e2e フィクスチャ。
// 重要な設計: 送信は「冪等キー（idempotency key）付きの未確定送信記録（PendingPrompt）」を
// sessionStorage に保存してから行い、通信断・リロード後も同じキーで再送/破棄できるようにしている。

// 【補足】送信したがサーバーの受理がまだ確認できていないプロンプトの記録。
// - idempotencyKey: 再送時もサーバー側で同一リクエストとみなされるためのキー（二重実行防止）。
// - text / draftText: 送信テキストと、破棄時に入力欄へ戻す下書き。
// - queued: 実行中ターンの後ろにキュー投入したか。
// - sessionId: 送信先セッション（未指定なら新規セッション作成要求）。
// - input: 添付ファイル等を含む構造化入力ブロック。
interface PendingPrompt {
  idempotencyKey: string;
  text: string;
  draftText?: string;
  queued?: boolean;
  sessionId?: string;
  // Captured at submit time: the owner can be absent from the filtered or
  // paginated session page, so the page cannot re-derive it.
  // 送信時に記録しておく。所有セッションが絞り込み・ページングされた一覧に含まれない場合があり、
  // 画面側からは後で再導出できないため。
  workspaceId?: string;
  input?: ManagedInputBlock[];
}

// 【補足】別セッションに属する未確定送信に対して、ユーザーが選んだ操作（再試行 / 破棄）。
type PendingElsewhereAction = 'retry' | 'discard';

// 【補足】セッション一覧の読み込み失敗。HTTP エラーなら詳細（ステータス・コード）を保持する。
interface ManagedSessionListError {
  readonly httpError?: JavaManagedAgentHttpError;
}

// 【補足】既存のセッション一覧（current）に新しく取得したページ（page）を統合する。
// 1. page に含まれるセッションは、既知版の updatedAt が同じか新しければ既知版を、そうでなければ page 版を採用。
//    （ポーリングの応答が古いレプリカから返っても、手元の新しい情報を巻き戻さないため）
// 2. page に無い既存セッションは末尾に残す（ページングで読み込んだ分を失わないため）。
// Map は挿入順を保持するので、結果は page の順 → 残りの既存分の順になる。
function mergeManagedSessionCatalog(
  current: ManagedAgentSessionSummary[],
  page: ManagedAgentSessionSummary[],
): ManagedAgentSessionSummary[] {
  const known = new Map(current.map((session) => [session.sessionId, session]));
  const merged = new Map<string, ManagedAgentSessionSummary>();
  for (const session of page) {
    const previous = known.get(session.sessionId);
    merged.set(
      session.sessionId,
      previous && previous.updatedAt >= session.updatedAt ? previous : session,
    );
  }
  for (const session of current) {
    if (!merged.has(session.sessionId)) merged.set(session.sessionId, session);
  }
  return [...merged.values()];
}

// 【補足】sessionStorage（または restored として渡された値）から未確定送信記録を読み、
// 各フィールドの型を 1 つずつ検証する。壊れた/想定外の形のデータは undefined として無視する
// （ブラウザ保存データは改ざん・旧バージョン形式の可能性があり、そのままサーバーへ再送しないため）。
// unknown 型は「何でも入るが、型を絞り込むまで使えない」安全な any のような型。
function readPending(
  key: string,
  restored?: unknown,
): PendingPrompt | undefined {
  try {
    const value: unknown =
      restored ?? JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (typeof value !== 'object' || value === null) return undefined;
    const pending = value as Record<string, unknown>;
    if (
      typeof pending['idempotencyKey'] !== 'string' ||
      typeof pending['text'] !== 'string' ||
      (pending['queued'] !== undefined &&
        typeof pending['queued'] !== 'boolean') ||
      (pending['input'] !== undefined && !isManagedInput(pending['input']))
    )
      return undefined;
    if (
      pending['sessionId'] !== undefined &&
      typeof pending['sessionId'] !== 'string'
    )
      return undefined;
    if (
      pending['draftText'] !== undefined &&
      typeof pending['draftText'] !== 'string'
    )
      return undefined;
    if (
      pending['workspaceId'] !== undefined &&
      typeof pending['workspaceId'] !== 'string'
    )
      return undefined;
    return value as PendingPrompt;
  } catch {
    return undefined;
  }
}

// 【補足】未確定送信記録の保存/削除（value が undefined なら削除）。成功可否を返す。
// 実体は ./managed-pending-storage.ts の saveManagedPending()。
async function persistPending(
  key: string,
  value: PendingPrompt | undefined,
): Promise<boolean> {
  return saveManagedPending(key, value);
}

// 【補足】公開コンポーネント（エントリーポイント）。managedAgentProvider が渡されていれば
// 実体の ManagedSessionsContent を描画し、無ければ「利用不可」を表示するだけの薄いラッパー。
// key={provider.storageKey} により、接続先（provider）が変わると内部状態をすべて作り直す。
// 主な props: sessionId（選択中セッション）、workspaceId、各種コールバック（選択・作成通知）、
// hostSessionOnly（外部ホストに埋め込まれ単一セッションだけを表示するモード）、
// navigationTarget（セッション一覧をポータルで描画する先の DOM 要素）、interactive（操作可否）。
export function ManagedSessionsPage({
  sessionId,
  workspaceCreationOpen,
  onWorkspaceCreationOpenChange,
  onWorkspaceCreated,
  onOpenLocalWorkspace,
  daemonWorkspaces,
  onSelectDaemonWorkspace,
  onWorkspacesChange,
  onSelectSession,
  onOpenSession,
  workspaceId,
  onSelectWorkspace,
  onSessionWorkspaceChange,
  managedAgentProvider,
  hostSessionOnly = false,
  navigationTarget,
  archivedNavigationTarget,
  onArchivedSessionsStatusChange,
  renderNavigation,
  renderArchivedNavigation,
  interactive = true,
  creationSkills,
  navigationActive = interactive,
  navigationSearch = '',
}: {
  sessionId?: string;
  workspaceCreationOpen?: boolean;
  onWorkspaceCreationOpenChange?: (open: boolean) => void;
  onWorkspaceCreated?: (workspaceId: string) => void;
  onOpenLocalWorkspace?: () => void;
  daemonWorkspaces?: WorkspaceSelectorOption[];
  onSelectDaemonWorkspace?: (workspace: WorkspaceSelectorOption) => void;
  onWorkspacesChange?: (workspaces: ManagedAgentWorkspace[]) => void;
  onSelectSession: (
    sessionId: string | undefined,
    workspaceId?: string,
  ) => void;
  onOpenSession?: (sessionId: string, workspaceId?: string) => void;
  workspaceId?: string;
  onSelectWorkspace?: (workspaceId: string) => void;
  onSessionWorkspaceChange?: (workspaceId: string | null) => void;
  managedAgentProvider?: ManagedAgentProvider;
  hostSessionOnly?: boolean;
  /** Null keeps home layout while its sidebar slot is temporarily unmounted. （null の場合、サイドバーの差し込み先が一時的にアンマウントされている間もホーム用レイアウトを維持する。） */
  navigationTarget?: HTMLElement | null;
  archivedNavigationTarget?: HTMLElement | null;
  onArchivedSessionsStatusChange?: (
    status: ManagedArchivedSessionsStatus,
  ) => void;
  /** Wraps the portaled Session list so a host slot outside the shell keeps scoped CSS. （ポータルで描画するセッション一覧をラップし、シェル外のホスト側スロットでもスコープ付き CSS が効くようにする。） */
  renderNavigation?: (navigation: ReactNode) => ReactNode;
  renderArchivedNavigation?: (archived: ReactNode) => ReactNode;
  interactive?: boolean;
  creationSkills?: ManagedCreationSkillsSource;
  navigationActive?: boolean;
  navigationSearch?: string;
}) {
  const { t } = useI18n();
  if (managedAgentProvider) {
    return (
      <ManagedSessionsContent
        key={managedAgentProvider.storageKey}
        sessionId={sessionId}
        workspaceCreationOpen={workspaceCreationOpen}
        onWorkspaceCreationOpenChange={onWorkspaceCreationOpenChange}
        onWorkspaceCreated={onWorkspaceCreated}
        onOpenLocalWorkspace={onOpenLocalWorkspace}
        daemonWorkspaces={daemonWorkspaces}
        onSelectDaemonWorkspace={onSelectDaemonWorkspace}
        onWorkspacesChange={onWorkspacesChange}
        onSelectSession={onSelectSession}
        onOpenSession={onOpenSession}
        workspaceId={workspaceId}
        onSelectWorkspace={onSelectWorkspace}
        onSessionWorkspaceChange={onSessionWorkspaceChange}
        provider={managedAgentProvider}
        hostSessionOnly={hostSessionOnly}
        cancellationEnabled={managedAgentProvider.canCancel}
        navigationTarget={navigationTarget}
        archivedNavigationTarget={archivedNavigationTarget}
        onArchivedSessionsStatusChange={onArchivedSessionsStatusChange}
        renderNavigation={renderNavigation}
        renderArchivedNavigation={renderArchivedNavigation}
        interactive={interactive}
        creationSkills={creationSkills}
        navigationActive={navigationActive}
        navigationSearch={navigationSearch}
      />
    );
  }
  return <p role="status">{t('managed.unavailable')}</p>;
}

// 【補足】サーバーが返すターン失敗コード → ユーザー向けメッセージ（[英語, 簡体字, 繁体字, ロシア語]）。
// モデル API の HTTP 402/401/403/429 やタイムアウト等、原因別に対処方法を案内する。
const FAILURE_MESSAGES: Record<
  string,
  readonly [string, string, string, string]
> = {
  model_payment_required: [
    'Model API payment required (HTTP 402). Check the provider account balance and billing before retrying.',
    '模型接口要求支付（HTTP 402），可能是余额不足或计费受限。请检查供应商账户余额与计费状态后重试。',
    '模型介面要求支付（HTTP 402），可能是餘額不足或計費受限。請檢查供應商帳戶餘額與計費狀態後重試。',
    'Требуется оплата API модели (HTTP 402). Перед повтором проверьте баланс и биллинг аккаунта поставщика.',
  ],
  model_authentication_failed: [
    'Model API authentication failed (HTTP 401). Check the configured provider credentials.',
    '模型接口鉴权失败（HTTP 401）。请检查供应商凭据配置。',
    '模型介面鑑權失敗（HTTP 401）。請檢查供應商憑證配置。',
    'Ошибка аутентификации API модели (HTTP 401). Проверьте настроенные учётные данные поставщика.',
  ],
  model_access_denied: [
    'Model API access denied (HTTP 403). Check the provider account and model permissions.',
    '模型接口拒绝访问（HTTP 403）。请检查供应商账户与模型访问权限。',
    '模型介面拒絕訪問（HTTP 403）。請檢查供應商帳戶與模型訪問權限。',
    'Доступ к API модели запрещён (HTTP 403). Проверьте аккаунт поставщика и права на модель.',
  ],
  model_request_timeout: [
    'The model API request timed out. Try again later.',
    '模型接口请求超时，请稍后重试。',
    '模型介面請求超時，請稍後重試。',
    'Запрос к API модели превысил время ожидания. Попробуйте позже.',
  ],
  model_rate_limited: [
    'Model API rate limit exceeded (HTTP 429). Wait and try again later.',
    '模型接口触发限流（HTTP 429），请稍后重试。',
    '模型介面觸發限流（HTTP 429），請稍後重試。',
    'Превышен лимит запросов API модели (HTTP 429). Подождите и попробуйте позже.',
  ],
  model_request_rejected: [
    'The model API rejected the request. Check the model configuration and input.',
    '模型接口拒绝了请求，请检查模型配置与输入内容。',
    '模型介面拒絕了請求，請檢查模型配置與輸入內容。',
    'API модели отклонил запрос. Проверьте конфигурацию модели и входные данные.',
  ],
  model_service_unavailable: [
    'The model API service is unavailable. Try again later.',
    '模型接口服务暂不可用，请稍后重试。',
    '模型介面服務暫不可用，請稍後重試。',
    'Сервис API модели недоступен. Попробуйте позже.',
  ],
  model_request_failed: [
    'Model API request failed. Check the server logs for this session before retrying.',
    '模型接口请求失败，请根据当前会话检查服务日志后再重试。',
    '模型介面請求失敗，請根據當前會話檢查服務日誌後再重試。',
    'Запрос к API модели не удался. Перед повтором проверьте журналы сервера для этой сессии.',
  ],
  hosted_turn_failed: [
    'The turn failed. Check the server logs for this session to identify the cause.',
    '本轮执行失败，请根据当前会话检查服务日志以定位具体原因。',
    '本輪執行失敗，請根據當前會話檢查服務日誌以定位具體原因。',
    'Ход не удался. Проверьте журналы сервера для этой сессии, чтобы найти причину.',
  ],
};

// 【補足】Managed 画面の本体。非常に大きなコンポーネントで、おおまかに次の順で処理が並ぶ:
//   1. 各種フック（セッション詳細、回復、キャンセル、ファイル参照、スキル、MCP、タスク、サイドクエリ等）の初期化
//   2. セッション一覧の取得・ページング・マージ
//   3. 未確定送信（PendingPrompt）の保存・復元・再送・破棄とフォーカス制御
//   4. submit（プロンプト送信 / 新規セッション作成）
//   5. 描画（ナビゲーション、ヘッダー、会話、承認カード、入力欄、各種パネル）
function ManagedSessionsContent({
  sessionId,
  workspaceCreationOpen,
  onWorkspaceCreationOpenChange,
  onWorkspaceCreated,
  onOpenLocalWorkspace,
  daemonWorkspaces,
  onSelectDaemonWorkspace,
  onWorkspacesChange,
  onSelectSession,
  onOpenSession,
  workspaceId,
  onSelectWorkspace,
  onSessionWorkspaceChange,
  provider,
  hostSessionOnly,
  cancellationEnabled,
  navigationTarget,
  archivedNavigationTarget,
  onArchivedSessionsStatusChange,
  renderNavigation,
  renderArchivedNavigation,
  interactive,
  creationSkills,
  navigationActive,
  navigationSearch,
}: {
  sessionId?: string;
  workspaceCreationOpen?: boolean;
  onWorkspaceCreationOpenChange?: (open: boolean) => void;
  onWorkspaceCreated?: (workspaceId: string) => void;
  onOpenLocalWorkspace?: () => void;
  daemonWorkspaces?: WorkspaceSelectorOption[];
  onSelectDaemonWorkspace?: (workspace: WorkspaceSelectorOption) => void;
  onWorkspacesChange?: (workspaces: ManagedAgentWorkspace[]) => void;
  onSelectSession: (
    sessionId: string | undefined,
    workspaceId?: string,
  ) => void;
  onOpenSession?: (sessionId: string, workspaceId?: string) => void;
  workspaceId?: string;
  onSelectWorkspace?: (workspaceId: string) => void;
  onSessionWorkspaceChange?: (workspaceId: string | null) => void;
  provider: ManagedAgentProvider;
  hostSessionOnly: boolean;
  cancellationEnabled: boolean;
  navigationTarget?: HTMLElement | null;
  archivedNavigationTarget?: HTMLElement | null;
  onArchivedSessionsStatusChange?: (
    status: ManagedArchivedSessionsStatus,
  ) => void;
  renderNavigation?: (navigation: ReactNode) => ReactNode;
  renderArchivedNavigation?: (archived: ReactNode) => ReactNode;
  interactive: boolean;
  creationSkills?: ManagedCreationSkillsSource;
  navigationActive: boolean;
  navigationSearch: string;
}) {
  const { t, language } = useI18n();
  // 宿主定制（欢迎头等）经 WebShellCustomizationProvider 已传入；此前 Managed 页未消费，
  // 导致同一宿主下 Managed 与普通会话呈现两套欢迎区。这里与普通分支同一口径消费。
  // 与 ChatPane 消费同一份 customization：宿主传入的定制品此处同样生效，
  // 不新增宿主 API；此前只有 WelcomeHeader 被消费，导致 Managed 与 ordinary 呈现两套外壳。
  //
  // 日本語
  // ホスト側のカスタマイズ（ウェルカムヘッダー等）は WebShellCustomizationProvider 経由で既に渡されている。
  // 以前は Managed 画面がそれを使っておらず、同じホスト内で Managed と通常セッションとで
  // 2 種類のウェルカム領域が表示されていた。ここでは通常側と同じ基準で利用する。
  // ChatPane と同じ customization を使うので、ホストが渡したカスタマイズはここでも同様に有効になり、
  // 新しいホスト API は追加しない。以前は WelcomeHeader だけが使われ、Managed と通常（ordinary）とで
  // 2 種類の外枠が表示されていた。
  // 【補足】分割代入で `renderComposerFooter: CustomComposerFooter` と別名にしているのは、
  // JSX でコンポーネントとして使うには大文字始まりの名前が必要なため。`= true` は未指定時の既定値。
  const {
    renderWelcomeHeader,
    renderWelcomeFooter,
    renderComposerFooter: CustomComposerFooter,
    showManagedSessionHeader = true,
    alignManagedChatWithHost = false,
    composerPlaceholders,
  } = useWebShellCustomization();
  const diagnosticsText = useManagedDiagnosticsText();
  const recoveryText = useManagedRecoveryText();
  // 【補足】home: ホストに埋め込まれたレイアウト（一覧を外部スロットに出す / 単一セッションのみ）か。
  // clientId: ブラウザ（タブ）ごとのクライアント識別子。サーバーで操作主体の区別や冪等性に使う。
  const home = hostSessionOnly || navigationTarget !== undefined;
  const clientId = useMemo(
    () => getManagedClientId(provider.storageKey),
    [provider.storageKey],
  );
  // 【補足】選択中セッションの詳細（summary、会話イベント、シグナル等）を取得・追従するフック。
  // worktreeReady: Git worktree を使うセッションでは、その準備完了まで添付などを抑止する。
  // active: セッションのフェーズが実行中（ターン処理中）か。
  const detail = useManagedSession(provider, clientId, sessionId);
  const summary = detail.summary;
  const worktreeReady =
    !summary?.worktree || summary.worktree.state === 'ready';
  const active = summary && isManagedSessionRunning(summary.phase);
  const recovery = useManagedRecovery(
    provider,
    clientId,
    detail.summary,
    interactive,
    detail.refreshSummary,
  );
  // The recovery hold can disagree with the raw summary while the hook keeps a
  // confirmed verdict through one replica miss, so send gates follow the hook.
  // 回復フック（useManagedRecovery）は、レプリカの取りこぼしが 1 回あっても確定済みの判定を保持するため、
  // 生の summary と食い違うことがある。そのため送信可否の判定はフック側の値に従う。
  // 【補足】`a ?? b` は a が null/undefined のときだけ b を使う（0 や false はそのまま残る）。
  const recoveryCanSend = recovery.canSend ?? summary?.capabilities.canSend;
  const sessionEnded = recovery.value?.reasonCode === 'session_not_active';
  // 【補足】ターンキャンセルの結果通知（受理・決着・エラー）を受け取るオブザーバー。
  // useMemo で一度だけ作った安定オブジェクトから ref 経由で最新のハンドラへ転送することで、
  // useManagedTurnCancel に渡す参照を変えずに（＝フックの再実行を起こさずに）中身だけ差し替えられる。
  const cancelObserverRef = useRef<ManagedTurnCancelObserver | undefined>(
    undefined,
  );
  const turnCancelObserver = useMemo<ManagedTurnCancelObserver>(
    () => ({
      onAccepted: (admission) =>
        cancelObserverRef.current?.onAccepted?.(admission),
      onSettlement: (settlement) =>
        cancelObserverRef.current?.onSettlement?.(settlement),
      onError: (error) => cancelObserverRef.current?.onError?.(error),
    }),
    [],
  );
  // 【補足】実行中ターンのキャンセル。hostSessionOnly でキャンセル機能が無効な場合は sessionId を
  // undefined にしてフックを実質無効化する。
  const turnCancel = useManagedTurnCancel(
    provider,
    clientId,
    hostSessionOnly && !cancellationEnabled ? undefined : sessionId,
    detail.summary,
    interactive && (!hostSessionOnly || cancellationEnabled),
    detail.refreshSummary,
    turnCancelObserver,
  );
  // 【補足】選択中セッションが属するワークスペース ID。undefined は「まだ不明」、null は「無所属」を意味し、
  // 判明したら親（App 等）へ onSessionWorkspaceChange で通知する。
  const sessionWorkspaceId =
    sessionId && detail.summary?.sessionId === sessionId
      ? (detail.summary.workspace?.workspaceId ?? null)
      : undefined;
  useEffect(() => {
    if (sessionWorkspaceId !== undefined) {
      onSessionWorkspaceChange?.(sessionWorkspaceId);
    }
  }, [sessionWorkspaceId, onSessionWorkspaceChange]);
  // 【補足】入力欄での @ファイル参照・添付用。セッションが一致し、worktree 準備済みで、
  // サーバーが inputAttachments 機能を提供する場合だけワークスペースを渡して有効化する。
  const fileReferences = useManagedFileReferences(
    provider,
    clientId,
    detail.summary &&
      detail.summary.sessionId === sessionId &&
      worktreeReady &&
      detail.summary.capabilities.inputAttachments
      ? detail.summary.workspace
      : undefined,
    sessionId,
  );
  const skills = useManagedSkills(provider, clientId, sessionId);
  const mcp = useManagedMcp(provider, clientId, sessionId, String(interactive));
  // 【補足】ファイル参照と MCP の補完アクションを 1 つにまとめて入力欄へ渡す。
  // scopeKey は両者のスコープを JSON 連結したキーで、変化したら補完候補のキャッシュを捨てる目印になる。
  const referenceActions = useMemo(
    () =>
      fileReferences.actions || mcp
        ? {
            ...fileReferences.actions,
            ...mcp,
            scopeKey: JSON.stringify([
              fileReferences.actions?.scopeKey,
              mcp?.scopeKey,
            ]),
          }
        : undefined,
    [fileReferences.actions, mcp],
  );
  const pageRef = useRef<HTMLDivElement>(null);
  const taskTriggerRef = useRef<HTMLButtonElement>(null);
  const diagnosticsTriggerRef = useRef<HTMLButtonElement>(null);
  // 【補足】診断パネルの表示状態。どの provider/client/session に対して開いたかを一緒に保持し、
  // セッション切替やセッションシグナル受信時に閉じる（別セッションの診断を出し続けないため）。
  const [diagnosticsOwner, setDiagnosticsOwner] = useState<{
    provider: ManagedAgentProvider;
    clientId: string;
    sessionId: string;
    initialTab: ManagedDiagnosticsTab;
    trigger: HTMLElement | null;
  }>();
  useEffect(
    () => setDiagnosticsOwner(undefined),
    [provider, clientId, sessionId],
  );
  useEffect(() => {
    if (detail.signals?.session) setDiagnosticsOwner(undefined);
  }, [detail.signals?.session]);
  // 【補足】タスクパネル/ターミナルは「どのセッションで開いたか」を記録し、現在のセッションと一致する時だけ開く。
  // terminalIds はセッションごとのターミナル ID を覚えておく Map（再オープン時に同じ PTY に再接続するため）。
  const [wideTasks, setWideTasks] = useState(false);
  const [taskPanelSession, setTaskPanelSession] = useState<string>();
  const taskPanelOpen = !!sessionId && taskPanelSession === sessionId;
  const terminalTriggerRef = useRef<HTMLButtonElement>(null);
  const [terminalSession, setTerminalSession] = useState<string>();
  const terminalIds = useRef(new Map<string, string>());
  const terminalOpen = !!sessionId && terminalSession === sessionId;
  const publicChildren = detail.summary?.capabilities.childAgents === true;
  // 面板关闭时不再 3s 轮询任务列表；未结算的取消意图仍需后台对账
  // パネルを閉じている間はタスク一覧の 3 秒ポーリングを止める。ただし未決着のキャンセル要求が
  // ある間はバックグラウンドで突き合わせ（照合）を続ける必要がある。
  const [cancelPending, setCancelPending] = useState(false);
  const tasks = useManagedTasks(
    provider,
    clientId,
    sessionId,
    taskPanelOpen || cancelPending,
  );
  const [childView, setChildView] = useState<{
    provider: ManagedAgentProvider;
    clientId: string;
    root: string;
    child: string;
    trigger: Element | null;
  }>();
  useEffect(() => setChildView(undefined), [provider, clientId, sessionId]);
  // 【補足】キャンセルフックに渡す最新のタスク情報（一覧ページ + 詳細表示中のタスク）。
  const taskSnapshots = useMemo(
    () => (tasks.task ? [...tasks.page.data, tasks.task] : tasks.page.data),
    [tasks.page.data, tasks.task],
  );
  const taskCancel = useManagedTaskCancel(
    provider,
    clientId,
    sessionId,
    taskSnapshots,
    tasks.refresh,
    tasks.apply,
  );
  const cancelOutstanding = taskCancel.pendingTaskIds.length > 0;
  useEffect(() => setCancelPending(cancelOutstanding), [cancelOutstanding]);
  // 【補足】画面幅を監視し、1100px 以上ならタスクパネルを横置き（wide）にする。
  // ResizeObserver が無い環境（古いブラウザ・一部テスト環境）では window の resize だけで代用する。
  useEffect(() => {
    const element = pageRef.current;
    if (!element) return;
    const resize = () =>
      setWideTasks(element.getBoundingClientRect().width >= 1100);
    resize();
    const observer =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(resize)
        : undefined;
    observer?.observe(element);
    window.addEventListener('resize', resize);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', resize);
    };
    // A host that mounts before it has a session renders the ref-less waiting
    // section, so the measured pane appears on a later commit of the same
    // instance; without re-running here the observer never attaches.
    // セッションが決まる前にマウントするホストでは、ref を持たない待機用セクションが描画されるため、
    // 計測対象のペインは同じインスタンスの後のコミットで現れる。ここで再実行しないと
    // オブザーバーが一度も取り付けられない（そのため依存配列に sessionId 等を入れている）。
  }, [sessionId, hostSessionOnly]);
  useEffect(() => setTaskPanelSession(undefined), [provider, sessionId]);
  useEffect(() => {
    setTerminalSession(undefined);
  }, [provider, sessionId]);
  // 【補足】セッション一覧の状態群。archiveState は「通常 / アーカイブ済み」の表示切替（home では常に通常）。
  // confirmation は削除等の確認ダイアログ対象、exporting/exports はエクスポート中の表示と中断用 AbortController。
  const [sessions, setSessions] = useState<ManagedAgentSessionSummary[]>([]);
  const [archivedSummaries, setArchivedSummaries] = useState<
    ManagedAgentSessionSummary[]
  >([]);
  const [standaloneArchiveState, setArchiveState] = useState<
    'unarchived' | 'archived'
  >('unarchived');
  const archiveState = home ? 'unarchived' : standaloneArchiveState;
  const [titleQuery, setTitleQuery] = useState('');
  const [confirmation, setConfirmation] = useState<{
    session: ManagedAgentSessionSummary;
    action: ManagedLifecycleAction;
  }>();
  const [exporting, setExporting] = useState<Record<string, boolean>>({});
  const exports = useRef(new Map<string, AbortController>());
  useEffect(() => {
    setExporting({});
    const requests = exports.current;
    return () => {
      for (const abort of requests.values()) abort.abort();
      requests.clear();
    };
  }, [provider]);
  const [nextCursor, setNextCursor] = useState<string>();
  const [listLoading, setListLoading] = useState(false);
  const [listLoaded, setListLoaded] = useState(false);
  const [listError, setListError] = useState<ManagedSessionListError>();
  const [listRevision, setListRevision] = useState(0);
  // 【補足】セッション名変更。成功時は詳細・一覧の表示名を即時更新し、進行中の一覧取得を中断して
  // listRevision を進めることで一覧を取り直す（古い応答で名前が巻き戻らないようにするため）。
  const rename = useManagedSessionRename(
    provider,
    clientId,
    sessionId,
    detail.summary,
    interactive,
    (renamedSessionId, displayName) => {
      detail.applyTitle(renamedSessionId, displayName);
      listLifetime.current?.abort();
      setSessions((current) =>
        current.map((session) =>
          session.sessionId === renamedSessionId
            ? { ...session, title: displayName }
            : session,
        ),
      );
      setListRevision((current) => current + 1);
    },
  );
  const [workspaceRevision, setWorkspaceRevision] = useState(0);
  // A failure is raised on one conversation (or the new-task page). Only its
  // owner shows it, and only a request failure reads as a conversation turn —
  // an export or side-command refusal is not a failed turn in this Session.
  // エラーは特定の 1 会話（または新規タスク画面）に対して発生する。表示するのはその所有会話だけで、
  // 会話のターン失敗として見せるのはリクエスト失敗のみ。エクスポートやサイドコマンドの拒否は、
  // このセッションのターン失敗ではない。
  const [raisedError, setRaisedError] = useState<{
    sessionId?: string;
    message: string;
    pageLevel?: boolean;
  }>();
  const setError = useCallback(
    (
      message?: string,
      pageLevel = false,
      owner: string | undefined = sessionId,
    ) =>
      setRaisedError(
        message === undefined
          ? undefined
          : { sessionId: owner, message, pageLevel },
      ),
    [sessionId],
  );
  const error =
    raisedError && raisedError.sessionId === sessionId
      ? raisedError.message
      : undefined;
  const requestError = raisedError?.pageLevel ? undefined : error;
  // A request failure is a conversation message; anything else keeps the
  // page-level alert instead of posing as a failed turn in this Session. A
  // page failure has no owning conversation — exporting another Session from
  // the sidebar must still report it here.
  // リクエスト失敗は会話内のメッセージとして出し、それ以外はこのセッションのターン失敗を装わず
  // ページ全体のアラートとして出す。ページレベルの失敗には所有会話が無い。サイドバーから
  // 別セッションをエクスポートして失敗した場合も、ここで報告されなければならない。
  const pageError = raisedError?.pageLevel ? raisedError.message : undefined;
  // 【補足】discarded: 未確定送信を破棄した直後の通知用、text: 入力中テキスト、busy: 送信処理中、
  // restoreBusy: 起動時の未確定送信の復元処理中（初期値 true）。
  const [discarded, setDiscarded] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [restoreBusy, setRestoreBusy] = useState(true);
  const userMessages = useManagedUserMessages(
    provider,
    interactive ? sessionId : undefined,
  );
  // The composer, the footer and the submit guard share this send gate.
  // 入力欄（composer）、フッター、送信ガードはこの送信可否判定を共有する。
  // 【補足】ブロック条件: セッション終了済み、または（回復判定で送信不可/次ターン不許可）かつ
  // ユーザーメッセージのキュー API が無い場合。キュー API があれば実行中でもキューに積める。
  const sendsBlocked = Boolean(
    sessionId &&
      (sessionEnded ||
        ((!recoveryCanSend || recovery.value?.nextTurnAllowed === false) &&
          !userMessages.supported)),
  );
  // 【補足】btw/recap のサイドクエリ。idle は自動 recap の発火条件（ターン非実行・送信中でない・
  // キューが空）。btw/recap はサーバー機能（capabilities）が有効な場合のみ。
  const sideQueries = useManagedSideQueries(provider, clientId, sessionId, {
    idle:
      !!summary &&
      !active &&
      !busy &&
      (!provider.userMessages || !!userMessages.snapshot) &&
      !userMessages.snapshot?.messages.length,
    interactive,
    btw: summary?.sessionId === sessionId && summary?.capabilities.btw === true,
    recap:
      summary?.sessionId === sessionId && summary?.capabilities.recap === true,
  });
  const [pendingRestoreFailed, setPendingRestoreFailed] = useState(false);
  // 【補足】ツール結果/成果物パネルで表示する対象（セッションとアイテム ID）。
  // セッション切替時や、サーバーが artifacts 機能を持たない場合はクリアする。
  const [outputTarget, setOutputTarget] = useState<{
    sessionId: string;
    itemId?: string;
  }>();
  useEffect(() => setOutputTarget(undefined), [provider, sessionId]);
  useEffect(() => {
    if (detail.summary && !detail.summary.capabilities.artifacts)
      setOutputTarget(undefined);
  }, [detail.summary]);
  // The library belongs to the workspace, not the open session: it survives
  // session selection and clears only when the provider identity changes.
  // 成果物ライブラリは開いているセッションではなくワークスペースに属する。セッションを選び直しても残り、
  // provider の同一性が変わったときだけクリアされる。
  const [artifactLibraryWorkspace, setArtifactLibraryWorkspace] = useState<{
    workspaceId: string;
    label: string;
  }>();
  useEffect(() => setArtifactLibraryWorkspace(undefined), [provider]);
  // 【補足】ツール呼び出しの詳細（引数・出力）を遅延取得するローダー。ToolDetailsContext で
  // メッセージ表示側に渡され、ユーザーがツール詳細を展開したときに呼ばれる。
  // callId は "...:itemId" 形式で、最後の ':' 以降をサーバーのアイテム ID として使う。
  // 出力が切り詰められていれば「truncated」の注記を末尾に付ける。
  const loadToolDetails = useMemo<ToolDetailsLoader | undefined>(() => {
    const reader = provider.toolDetails;
    if (!sessionId || !reader) return undefined;
    return async (callId, signal) => {
      const itemId = callId.slice(callId.lastIndexOf(':') + 1);
      const detail = await reader.get(sessionId, itemId, { clientId, signal });
      return {
        args: detail.input ?? undefined,
        rawOutput:
          detail.shellResult ??
          (detail.output === null
            ? undefined
            : detail.output +
              (detail.truncated ? `\n${t('managed.truncated')}` : '')),
      };
    };
  }, [provider, sessionId, clientId, t]);
  const openResult = useCallback(
    (itemId: string) => {
      if (sessionId) setOutputTarget({ sessionId, itemId });
    },
    [sessionId],
  );
  // 【補足】未確定送信記録の sessionStorage キー。provider と clientId ごとに 1 件。
  // hostSessionOnly ではセッション ID までキーに含め、埋め込みセッション単位で分離する。
  // useState に関数を渡すと初回レンダリング時だけ実行される（遅延初期化）。
  const pendingKey = `qwen-managed-pending:${provider.storageKey}:${clientId}${hostSessionOnly ? `:host:${sessionId ?? ''}` : ''}`;
  const [pending, setPending] = useState<PendingPrompt | undefined>(() =>
    readPending(pendingKey),
  );
  // 未确认记录仍按原 client key 保存；切会话只改变展示归属，不能覆盖或重放别人的请求。
  // 未確定の記録は元の client キーのまま保存される。セッションを切り替えても表示上の所属が変わるだけで、
  // 他セッションのリクエストを上書きしたり再送したりしてはならない。
  const pendingHere = pending?.sessionId === sessionId ? pending : undefined;
  const pendingElsewhere = pending !== undefined && pendingHere === undefined;
  const pendingRef = useRef(pending);
  // 跨会话只拦提交：Retry / Discard 先回到归属会话，再复用该会话原有的
  // 重试与草稿恢复逻辑，避免在异会话里直接操作另一条会话的输入。
  // セッションをまたぐ場合は送信だけを止める。Retry / Discard はまず所有セッションへ移動してから、
  // そのセッション本来の再試行・下書き復元ロジックを再利用する。別セッション上で
  // 他セッションの入力を直接操作するのを避けるため。
  const pendingElsewhereIntent = useRef<
    { idempotencyKey: string; action: PendingElsewhereAction } | undefined
  >(undefined);
  const encoding = useRef(false);
  const focusComposer = useRef<{ sessionId: string | undefined } | undefined>(
    undefined,
  );
  // The element a discard parked focus on. Comparing against that node — not
  // against the page wrapper itself — keeps the latch dead for a user who
  // clicked any other element inside that pane.
  // 破棄（discard）処理がフォーカスを一時的に置いた要素。ページのラッパー自体ではなくこの要素と
  // 比較することで、ペイン内の他の要素をクリックしたユーザーに対してはラッチ（フォーカス復帰の予約）を
  // 無効のままにできる。
  const discardParked = useRef<HTMLElement | null>(null);
  const composerRef = useRef<EditorHandle | null>(null);
  const composerContainerRef = useRef<HTMLDivElement | null>(null);
  const composerCommit = useRef<ComposerSubmitCommit | undefined>(undefined);
  const sessionsNavRef = useRef<HTMLElement | null>(null);
  // 【補足】lifetime: 送信処理の中断用、listLifetime: 一覧取得の中断用の AbortController。
  // selection.current は常に最新の sessionId を指す ref（非同期処理の完了時に「まだ同じセッションか」を確認する）。
  const lifetime = useRef<AbortController | undefined>(undefined);
  const listLifetime = useRef<AbortController | undefined>(undefined);
  const listBusy = useRef(false);
  const selection = useRef(sessionId);
  selection.current = sessionId;
  // 【補足】一覧に表示するセッション = 一覧ページ + 選択中セッションの詳細（一覧に無くても表示するため）。
  // Map で sessionId 重複を除去し、後に来た方（詳細側）で上書きする。
  const navigationSummaries = useMemo(
    () => [
      ...new Map(
        [...sessions, ...(detail.summary ? [detail.summary] : [])].map(
          (session) => [session.sessionId, session],
        ),
      ).values(),
    ],
    [sessions, detail.summary],
  );
  const lifecycleSummaries = useMemo(
    () => [
      ...new Map(
        [...archivedSummaries, ...navigationSummaries].map((session) => [
          session.sessionId,
          session,
        ]),
      ).values(),
    ],
    [archivedSummaries, navigationSummaries],
  );
  // 【補足】セッションのライフサイクル操作（close / archive / unarchive / delete 等）。完了コールバックでは
  // 一覧を取り直し、操作対象が選択中セッションなら: 削除・アーカイブ系は選択解除、
  // アーカイブ解除は通常一覧へ切り替えて再選択・再読込、それ以外は詳細を再読込する。
  const lifecycle = useManagedSessionLifecycle(
    provider,
    clientId,
    lifecycleSummaries,
    (id, action, targetWorkspace) => {
      setListRevision((value) => value + 1);
      if (selection.current !== id) return;
      if (
        action === 'delete' ||
        action === 'archive' ||
        action === 'close_archive'
      ) {
        onSelectSession(undefined, targetWorkspace);
      } else if (action === 'unarchive') {
        setArchiveState('unarchived');
        onSelectSession(id, targetWorkspace);
        detail.reload();
      } else detail.reload();
    },
  );
  // 【補足】破壊的・不可逆な操作（close / close_archive / delete）は確認ダイアログを経由し、
  // それ以外は即座に実行する。
  function lifecycleAction(
    session: ManagedAgentSessionSummary,
    action: ManagedLifecycleAction,
  ) {
    if (['close', 'close_archive', 'delete'].includes(action))
      setConfirmation({ session, action });
    else lifecycle.start(session, action);
  }
  // 【補足】セッションを HTML / Markdown でエクスポート（ダウンロード）する。
  // 同一セッションの多重実行を防ぎ、失敗理由（未準備・大きすぎ・途中で内容が変化・その他）ごとに
  // ページレベルのエラー（pageLevel=true、所有者は対象セッション id）として表示する。
  // provider 変更時はクリーンアップで abort されるので、その場合は状態更新を行わない。
  async function exportSession(id: string, format: 'html' | 'md') {
    if (exports.current.has(id)) return;
    const abort = new AbortController();
    exports.current.set(id, abort);
    setExporting((value) => ({ ...value, [id]: true }));
    try {
      await downloadManagedSession(
        provider,
        clientId,
        id,
        format,
        abort.signal,
      );
    } catch (failure) {
      if (!abort.signal.aborted)
        setError(
          t(
            failure instanceof Error && failure.message === 'export_not_ready'
              ? 'managed.exportNotReady'
              : failure instanceof Error &&
                  failure.message === 'export_too_large'
                ? 'managed.exportTooLarge'
                : failure instanceof Error &&
                    (failure.message === 'invalid_export_snapshot' ||
                      failure.message.includes('cursor_expired') ||
                      (failure instanceof JavaManagedAgentHttpError &&
                        failure.code === 'cursor_expired'))
                  ? 'managed.exportChanged'
                  : 'managed.exportFailed',
          ),
          true,
          id,
        );
    } finally {
      if (!abort.signal.aborted) {
        exports.current.delete(id);
        setExporting((value) => ({ ...value, [id]: false }));
      }
    }
  }
  // 【補足】セッション行やヘッダーに出す操作メニュー（ライフサイクル・名前変更・エクスポート）を生成する。
  // 名前変更はサイドバー上・操作可能・provider が対応・セッションが canRename の場合だけ有効。
  const sessionActions = (
    session: ManagedAgentSessionSummary,
    sidebar = false,
  ) => (
    <ManagedSessionActions
      session={session}
      sidebar={sidebar}
      lifecycle={Boolean(provider.lifecycle)}
      state={lifecycle.states[session.sessionId]}
      exporting={exporting[session.sessionId]}
      onAction={lifecycleAction}
      onConfirm={lifecycle.confirm}
      onRename={
        sidebar &&
        interactive &&
        provider.renameSession &&
        session.capabilities.canRename === true
          ? () => rename.open(session)
          : undefined
      }
      onExport={
        provider.exportSnapshot
          ? (id, format) => void exportSession(id, format)
          : undefined
      }
    />
  );
  // 【補足】サーバーのイベント列を画面表示用 Message[] に変換する投影器（projector）。
  // 内部にキャッシュを持つため、provider/sessionId が変わったら作り直してキャッシュをリセットする
  // （依存配列に本来不要な値を入れているので、下の eslint-disable で警告を抑止している）。
  const messageProjector = useMemo(
    () => createManagedMessageProjector(),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- provider and sessionId are projector cache reset keys
    [provider, sessionId],
  );
  const truncatedLabel = t('managed.truncated');
  const transcriptMessages = useMemo(
    () => messageProjector(detail.events, truncatedLabel),
    [messageProjector, detail.events, truncatedLabel],
  );
  // 【補足】セッション失敗コードを言語別メッセージに変換。未知のコードはサーバーのメッセージをそのまま使う。
  const failureMessage = summary?.failure
    ? (FAILURE_MESSAGES[summary.failure.code]?.[
        language === 'zh-TW'
          ? 2
          : language === 'zh-CN'
            ? 1
            : language === 'ru'
              ? 3
              : 0
      ] ?? summary.failure.message)
    : undefined;
  // 【補足】回復状態が ready 以外（かつ単にターン実行中なだけではない）なら、その理由を説明する文言を出す。
  const recoveryError =
    recovery.value &&
    recovery.value.state !== 'ready' &&
    recovery.value.reasonCode !== 'turn_active'
      ? recoveryText(
          recovery.value.reasonCode === 'session_not_active'
            ? 'managed.recovery.explanation.ended'
            : `managed.recovery.explanation.${recovery.value.state}`,
        )
      : undefined;
  // A failed recovery read leaves the last verdict standing, so say that it
  // could not be confirmed rather than letting it read as current. A held
  // first miss has no published verdict at all: without this the composer is
  // disabled with nothing on the page explaining why.
  // 回復状態の読み取りに失敗すると直前の判定が残るため、それが最新であるかのように見せず
  // 「確認できなかった」と伝える。保留中の初回取りこぼしではまだ判定が公開されておらず、
  // これが無いと入力欄が無効化されているのに理由を説明するものが画面に何も無くなる。
  const recoveryNotice = recovery.error
    ? recoveryText('managed.recovery.requestFailed')
    : interactive &&
        sendsBlocked &&
        // Only a recovery-driven restriction may claim reconciliation. A
        // Session the server simply refuses to send to is not recovering,
        // and saying so would promise an outcome that never arrives.
        // 「照合中（回復中）」と言えるのは回復処理による制限の場合だけ。サーバーが単に送信を
        // 拒否しているセッションは回復中ではなく、そう表示すると来ない結果を約束することになる。
        summary?.recovery !== undefined &&
        recovery.value === undefined
      ? recoveryText('managed.recovery.explanation.recovering')
      : undefined;
  // 【補足】会話に表示する最終的なメッセージ一覧を組み立てる:
  //   1. 停止理由・詳細読込エラー・リクエスト失敗・セッション失敗・回復エラー/通知を集め、Set で重複除去。
  //   2. トランスクリプト側に同じ内容のエラーメッセージが既にあれば除外。
  //   3. 残りを system/error メッセージとして末尾に追加。リクエスト失敗だけ retryable（再試行可能）にする。
  // `(message): message is string => ...` は型ガード（type predicate）。filter 後の配列型を
  // (string | undefined)[] から string[] に絞り込むための TypeScript 構文。
  const messages = useMemo<Message[]>(() => {
    // Only the unconfirmed request itself can be retried. A transcript read
    // failure or a recovery verdict describes a different condition, and
    // resubmitting would not resolve either.
    // 再試行できるのは未確定のリクエストそのものだけ。トランスクリプト読込失敗や回復判定は
    // 別の状態を表しており、再送してもどちらも解決しない。
    const requestFailure =
      requestError ??
      (pendingHere && !busy ? t('managed.uncertain') : undefined);
    const failures = [
      ...new Set(
        [
          detail.stoppedReason,
          detail.error,
          requestFailure,
          failureMessage,
          recoveryError,
          recoveryNotice,
        ].filter((message): message is string => Boolean(message)),
      ),
    ];
    const existingErrors = new Set(
      transcriptMessages.flatMap((message) =>
        message.role === 'system' && message.variant === 'error'
          ? [message.content]
          : [],
      ),
    );
    return [
      ...transcriptMessages,
      ...failures
        .filter((message) => !existingErrors.has(message))
        .map(
          (content): Message => ({
            id: `managed-error:${sessionId ?? 'new'}:${content}`,
            role: 'system',
            variant: 'error',
            retryable: content === requestFailure,
            content,
            timestamp: Date.now(),
          }),
        ),
    ];
  }, [
    transcriptMessages,
    detail.stoppedReason,
    detail.error,
    requestError,
    failureMessage,
    recoveryError,
    recoveryNotice,
    sessionId,
    pendingHere,
    busy,
    t,
  ]);
  const latestSuccessfulTodos = useMemo(
    () => getLatestSuccessfulTodos(messages),
    [messages],
  );
  // The caveat sits beside the card rather than inside the panel, so the panel
  // is told about it: without this the dialog describes only the tool name and
  // a screen-reader user confirms an approval whose arguments are missing.
  // 注意書きはパネル内ではなく承認カードの横にあるため、その ID をパネルに伝える。これが無いと
  // ダイアログはツール名しか説明せず、スクリーンリーダー利用者は引数の情報が欠けたまま承認してしまう。
  const argumentsCaveatId = useId();
  const answerNoticeId = useId();
  // 【補足】ツール実行の承認要求や質問（question）など、ユーザーの応答待ちアクションを管理するフック。
  // publicChildren が true なら子エージェントセッションの承認要求も集める。
  const approvals = useManagedActions(
    provider,
    sessionId,
    clientId,
    // Unknown while the summary reloads, so the shown approval is kept.
    // summary の再読込中は不明（undefined）とし、表示中の承認要求をそのまま残す。
    detail.summary ? detail.summary.capabilities.actions === true : undefined,
    detail.events,
    publicChildren,
  );
  // 【補足】承認待ちになっている子セッション ID の集合（タスクパネルのバッジ表示用）。
  const childApprovalSessions = useMemo(
    () =>
      new Set(
        approvals.actions
          .filter((action) => action.sessionId !== sessionId)
          .map((action) => action.sessionId),
      ),
    [approvals.actions, sessionId],
  );
  const questionAction =
    approvals.action?.kind === 'question' ? approvals.action : undefined;
  // 【補足】応答待ちアクションの有効期限切れ判定。期限時刻にタイマーで再レンダリングを起こす。
  // 2_147_483_647 は setTimeout の最大遅延（32bit 符号付き整数の最大値ミリ秒 ≈ 24.8 日）。
  // これを超えると即時発火してしまうため、その場合はタイマーを設定しない。
  const activeActionExpiresAt = approvals.action?.expiresAt;
  const [expiredFor, setExpiredFor] = useState<number>();
  const actionExpired =
    activeActionExpiresAt !== undefined &&
    (expiredFor === activeActionExpiresAt ||
      Date.now() >= activeActionExpiresAt);
  useEffect(() => {
    if (activeActionExpiresAt === undefined) return;
    const remaining = activeActionExpiresAt - Date.now();
    if (remaining <= 0 || remaining > 2_147_483_647) return;
    const timer = setTimeout(
      () => setExpiredFor(activeActionExpiresAt),
      remaining,
    );
    return () => clearTimeout(timer);
  }, [activeActionExpiresAt]);
  // 【補足】質問への回答下書きがサーバーの上限（サイズ等）を超えていないかの判定。
  const questionTooLarge = useMemo(() => {
    if (!questionAction) return false;
    return exceedsManagedQuestionAnswerLimits(
      managedQuestionAnswersFromDraft(questionAction, approvals.questionDraft),
    );
  }, [questionAction, approvals.questionDraft]);
  const modelChange = useManagedModelChange(
    provider,
    clientId,
    sessionId,
    detail.summary,
    detail.refreshSummary,
    interactive,
  );
  const approvalChange = useManagedApprovalChange(
    provider,
    clientId,
    sessionId,
    detail.summary,
    detail.refreshSummary,
    interactive,
  );
  // 【補足】コンテキスト圧縮（会話履歴を要約してトークン数を減らす操作）。最後の引数は「今圧縮を開始してよいか」
  // を判定する関数で、送信中・エンコード中・未確定送信あり・応答待ちアクションあり・モデル/承認モード
  // 変更中などは不可。セッションが created/completed/failed/cancelled（ターン非実行）のときだけ許可する。
  const compression = useManagedContextCompression(
    provider,
    clientId,
    sessionId,
    detail.summary,
    detail.refreshSummary,
    () =>
      interactive &&
      !busy &&
      !encoding.current &&
      !detail.loading &&
      !pendingRef.current &&
      !approvals.action &&
      !modelChange.isBlocked() &&
      !approvalChange.isBlocked() &&
      ['created', 'completed', 'failed', 'cancelled'].includes(
        detail.summary?.phase ?? '',
      ),
  );
  // 【補足】ChatSurface（共通チャット UI）が期待するコントローラー形式に、Managed の状態をまとめて適合させる。
  // 承認・質問への応答、ターンキャンセル等の操作はこのコントローラー経由で行われる。
  const chatController = useManagedChatControllerFromState({
    provider,
    clientId,
    sessionId,
    detail,
    pending: approvals,
    turnCancel,
    cancelObserverRef,
    messages,
    selectedAction: approvals.action,
    retainExpiredActions: true,
    canRespondAction: () => !compression.isBlocked(),
    canCancel: cancellationEnabled && !busy,
  });
  const pendingApproval =
    chatController.pendingApprovals[0]?.request ??
    chatController.pendingQuestions[0]?.request ??
    null;
  // The reason line below is mounted exactly when this holds, so the dialog can
  // point at it without ever leaving a dangling IDREF. A latch-only render has
  // no `alert` node and no operable option left, so this line is the only place
  // a screen-reader user can hear why the card is dead.
  // 下の理由表示行はこの条件が真のときにちょうどマウントされるので、ダイアログは参照先の無い
  // IDREF（aria 属性の ID 参照）を残すことなくそれを指せる。ラッチ（拒否状態の保持）のみの描画では
  // alert ノードも操作可能な選択肢も無いため、スクリーンリーダー利用者がカードが無効な理由を
  // 聞ける場所はこの行だけになる。
  const answerNoticeShown =
    approvals.answerError !== undefined || approvals.respondForbidden;

  // 【補足】pendingKey が決まる/変わるたびに、保存済みの未確定送信記録を非同期に復元する。
  // 復元中は restoreBusy=true。失敗したら pendingRestoreFailed を立てる。
  // abort 済み（キー変更・アンマウント後）の結果は捨てる。lifetime.current はこの世代の送信処理の中断にも使われる。
  useEffect(() => {
    const abort = new AbortController();
    lifetime.current = abort;
    setPendingRestoreFailed(false);
    setRestoreBusy(true);
    // The pending key changed, so the previous controller was aborted and any
    // send it owned can never reach its own `setBusy(false)` (R7-7). Only this
    // effect may clear it: a non-host switch keeps the same key and leaves a
    // live send running under it.
    // pending キーが変わったので前のコントローラーは中断済みで、それが所有していた送信は
    // 自分の `setBusy(false)` に到達できない（R7-7）。busy を解除してよいのはこの effect だけ。
    // ホストモード以外のセッション切替ではキーが変わらず、実行中の送信がそのキーの下で続いているため。
    setBusy(false);
    void readManagedPending(pendingKey).then(
      (value) => {
        if (abort.signal.aborted) return;
        const saved = readPending(pendingKey, value);
        pendingRef.current = saved;
        setPending(saved);
        setRestoreBusy(false);
      },
      () => {
        if (!abort.signal.aborted) {
          setPendingRestoreFailed(true);
          setRestoreBusy(false);
        }
      },
    );
    return () => abort.abort();
  }, [pendingKey]);

  useEffect(() => {
    if (!hostSessionOnly) return;
    // host-session-only: failure and discard notices describe the conversation
    // they came from, so a session switch drops them. The list error shares
    // this slot — switching hides it without a retry because the list effect
    // does not depend on sessionId.
    // hostSessionOnly モード: 失敗通知や破棄通知は発生元の会話についての情報なので、セッション切替で消す。
    // 一覧のエラーも同じ表示枠を共有しており、一覧取得の effect は sessionId に依存しないため、
    // 切り替えると再試行なしで非表示になる。
    setError(undefined);
    setDiscarded(false);
  }, [provider, sessionId, hostSessionOnly, setError]);

  // submit and discardPending are recreated on every render, so the intent
  // effect below reads them through refs: depending on them directly would
  // re-run a guard that can only early-return, and wrapping either in
  // useCallback would change when their large closures are captured.
  // submit と discardPending は毎レンダリングで作り直されるため、下の intent 用 effect は ref 経由で読む。
  // 直接依存させると早期 return するだけのガードが毎回再実行され、useCallback で包むと
  // 大きなクロージャがキャプチャされるタイミングが変わってしまう。
  const submitRef = useRef<() => void>(() => {});
  const discardPendingRef = useRef<() => Promise<boolean>>(async () => false);
  // MessageItem compares this prop by identity, so an inline arrow would
  // re-render every visible message row on each page render.
  // MessageItem はこの prop を参照の同一性で比較するため、インラインのアロー関数だと
  // ページが再描画されるたびに表示中の全メッセージ行が再描画されてしまう。
  const retryMessage = useCallback(() => void submitRef.current(), []);
  // An unconfirmed send disables the composer, so retry alone would strand the
  // only copy of the draft. Discard sits with the failure it resolves. The ref
  // keeps this identity stable for the message-list memo.
  // 未確定の送信があると入力欄は無効化されるので、再試行ボタンだけだと唯一の下書きが取り残される。
  // そのため破棄ボタンを、それが解決する失敗表示のそばに置く。ref によりこの関数の同一性を保ち、
  // メッセージ一覧のメモ化を壊さない。
  const discardMessage = useCallback(() => discardPendingRef.current(), []);
  const discardPendingHere = !sessionId && pendingHere && !busy;
  const discardAction =
    pendingHere && !busy ? (
      <Button variant="ghost" size="sm" onClick={() => void discardMessage()}>
        {t('managed.discard')}
      </Button>
    ) : undefined;

  // 【補足】未確定送信があるとき Ctrl+Y で再試行するキーボードショートカット。
  // 他のキー修飾付き・IME 変換中・既に処理済みのイベントや、ページ外・ダイアログ内・入力欄以外の
  // 編集可能要素上でのキー入力は無視する。composedPath()[0] は Shadow DOM 内でも実際のイベント発生元を得るため。
  useEffect(() => {
    if (
      !interactive ||
      !pendingHere ||
      busy ||
      compression.blocked ||
      pendingApproval
    )
      return;
    const retry = (event: KeyboardEvent) => {
      if (
        event.key !== 'y' ||
        !event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey ||
        event.defaultPrevented ||
        event.isComposing
      )
        return;
      const target = event.composedPath()[0];
      // Ctrl+Y is redo in the page's other editable controls (session search,
      // workspace-creation fields) and yank in shell keymaps. Only the
      // composer's own retry is intended, so an editable target outside it
      // keeps its native binding.
      // Ctrl+Y はページ内の他の編集可能コントロール（セッション検索、ワークスペース作成欄）では
      // 「やり直し（redo）」、シェルのキーマップでは「ヤンク（yank）」である。意図しているのは
      // 入力欄自身の再試行だけなので、入力欄外の編集可能要素では本来のキー割り当てを残す。
      const editableElsewhere =
        target instanceof Element &&
        target.closest(
          'input, textarea, [contenteditable="true"], [data-web-terminal]',
        ) !== null &&
        !composerContainerRef.current?.contains(target);
      if (
        !(target instanceof Node) ||
        (target !== document.body && !pageRef.current?.contains(target)) ||
        editableElsewhere ||
        (target instanceof Element &&
          target.closest('[role="dialog"], [role="alertdialog"]'))
      )
        return;
      event.preventDefault();
      submitRef.current();
    };
    window.addEventListener('keydown', retry);
    return () => window.removeEventListener('keydown', retry);
  }, [interactive, pendingHere, busy, compression.blocked, pendingApproval]);

  // 【補足】別セッションで押された Retry / Discard の「意図」を、所有セッションへ移動した後に実行する effect。
  // 移動後に pendingHere（このセッションの未確定送信）が意図と同じ冪等キーを持つことを確認してから、
  // submit（同じキーで再送）または discardPending（破棄して下書き復元）を一度だけ呼ぶ。
  useEffect(() => {
    const intent = pendingElsewhereIntent.current;
    if (
      !intent ||
      busy ||
      !pendingHere ||
      pendingHere.idempotencyKey !== intent.idempotencyKey
    )
      return;
    pendingElsewhereIntent.current = undefined;
    if (intent.action === 'retry') void submitRef.current();
    else void discardPendingRef.current();
  }, [busy, pendingHere, sessionId]);

  // The Discard button unmounts itself, dropping focus to <body>: land it on
  // the composer that just got the draft back. The move must wait for the
  // clear to commit — the textarea is disabled while pending is set — and
  // the composer can still be absent (a workspace-binding creator replaces
  // the form) or disabled (the session cannot send), so fall back to the
  // session list landmark rather than leave the user at <body>. The latch is
  // scoped to the session whose discard armed it, and it dies as soon as
  // focus sits somewhere the discard did not put it: a user who moved on is
  // never pulled back. While the disablement can still lift — the summary
  // unknown, or an admitted Turn gating sends for its whole life — the latch
  // stays armed and retries when the summary changes.
  //
  // 日本語
  // 破棄（Discard）ボタンは押されると自分自身がアンマウントされ、フォーカスが <body> に落ちる。
  // そこで、下書きが戻ったばかりの入力欄（composer）へフォーカスを移す。この移動はクリアが
  // コミットされるまで待つ必要がある（pending がある間 textarea は無効化されているため）。また入力欄が
  // まだ存在しない（ワークスペース紐付け作成 UI がフォームを置き換えている）場合や無効（セッションが
  // 送信不可）の場合もあるので、<body> に置き去りにせずセッション一覧のランドマークへフォールバックする。
  // ラッチ（focusComposer）は破棄を行ったセッションに限定され、破棄処理が置いた場所以外に
  // フォーカスがあればすぐ無効になる。別の操作に移ったユーザーを引き戻すことはしない。
  // 無効化が解除されうる間（summary が不明、または受理済みターンが実行中ずっと送信を止めている間）は
  // ラッチを有効のままにし、summary が変わるたびに再試行する。
  useEffect(() => {
    if (!interactive) return;
    const armed = focusComposer.current;
    if (!armed || pending) return;
    if (armed.sessionId !== sessionId) {
      focusComposer.current = undefined;
      return;
    }
    const composer = composerContainerRef.current?.querySelector(
      '[contenteditable="true"], textarea:not([disabled])',
    );
    // document.activeElement retargets to the shadow host in portal mode; read
    // the focused node from the page wrapper's own root instead. A shadow root
    // with nothing focused reports null there — but so does a shadow root
    // whose user's focus sits on a host-page element outside the root, so fall
    // through to the document's active element to tell those states apart.
    // ポータル（Shadow DOM）モードでは document.activeElement がシャドウホストに付け替えられる
    // （retarget）ため、ページラッパー自身のルートからフォーカス中のノードを読む。何もフォーカスされていない
    // シャドウルートはそこで null を返すが、ユーザーのフォーカスがルート外のホストページ要素にある場合も
    // null になるので、document の activeElement にフォールスルーして両者を区別する。
    const parked =
      getShadowAwareActiveElement(pageRef.current) ?? document.activeElement;
    const unclaimed = parked === null || parked === document.body;
    // hostSessionOnly renders no list, so the fallback below parks focus on the
    // page wrapper; the latch accepts the node it parked on itself, so a user
    // who merely clicked inside that pane is still recognised as having moved
    // on.
    // hostSessionOnly では一覧を描画しないため、下のフォールバックはページラッパーにフォーカスを置く。
    // ラッチは自分が置いたノードそのものだけを「自分のもの」と認めるので、そのペイン内をクリックした
    // だけのユーザーでも「別の操作に移った」と正しく判定される。
    const ours =
      unclaimed ||
      parked === sessionsNavRef.current ||
      (discardParked.current !== null && parked === discardParked.current);
    if (composer) {
      focusComposer.current = undefined;
      if (ours) composerRef.current?.focus();
      return;
    }
    if (!ours) {
      focusComposer.current = undefined;
      return;
    }
    discardParked.current = sessionsNavRef.current ?? pageRef.current;
    discardParked.current?.focus();
    // detail.summary is the re-arm trigger: a poll or clean pass lifts the
    // disablement by delivering a new summary without touching the record.
    // detail.summary は再試行のきっかけ。ポーリングや正常な照合によって、記録には触れずに
    // 新しい summary が届き、入力欄の無効化が解除される。
  }, [pending, sessionId, detail.summary, interactive]);

  // 【補足】タイトル検索語。provider がサーバー側タイトル検索に対応している場合のみ有効で、
  // home レイアウトでは外部（ホストのサイドバー）から渡された navigationSearch を使う。
  // 検索中はサーバーの検索結果（sessions）だけを、非検索時は選択中セッションも含めた一覧を表示する。
  const listTitleQuery = provider.titleSearch
    ? home
      ? navigationSearch
      : titleQuery
    : '';
  const navigationSessions = listTitleQuery ? sessions : navigationSummaries;
  // 【補足】セッション一覧の初回ページ取得（最大 50 件）。provider・検索語・アーカイブ表示切替・
  // listRevision（明示的な再読込要求）が変わるたびに一覧をリセットして取り直す。
  // hostSessionOnly では一覧を表示しないので取得しない。
  useEffect(() => {
    if (hostSessionOnly) return;
    const abort = new AbortController();
    listLifetime.current = abort;
    listBusy.current = false;
    setSessions([]);
    setNextCursor(undefined);
    setListLoaded(false);
    setListError(undefined);
    setListLoading(true);
    void provider
      .listSessions({
        clientId,
        ...(provider.lifecycle ? { archiveState } : {}),
        ...(listTitleQuery ? { titleQuery: listTitleQuery } : {}),
        limit: 50,
        signal: abort.signal,
      })
      .then((page) => {
        if (abort.signal.aborted) return;
        setSessions((current) =>
          mergeManagedSessionCatalog(current, page.sessions),
        );
        setNextCursor(page.nextCursor);
        setListLoaded(true);
      })
      .catch((failure: unknown) => {
        if (!abort.signal.aborted)
          setListError({
            ...(failure instanceof JavaManagedAgentHttpError
              ? { httpError: failure }
              : {}),
          });
      })
      .finally(() => {
        if (!abort.signal.aborted) setListLoading(false);
      });
    return () => abort.abort();
  }, [
    provider,
    clientId,
    listRevision,
    archiveState,
    listTitleQuery,
    hostSessionOnly,
  ]);

  // 【補足】選択中セッションの最新 summary を一覧の該当行へ反映する（一覧に無ければ末尾に追加）。
  // 表示中のアーカイブ状態と食い違うセッション（例: アーカイブ一覧表示中の通常セッション）は反映しない。
  useEffect(() => {
    const current = detail.summary;
    if (
      !current ||
      current.sessionId !== sessionId ||
      (provider.lifecycle &&
        (current.lifecycleStatus === 'archived') !==
          (archiveState === 'archived'))
    )
      return;
    setSessions((rows) => {
      const previous = rows.find((row) => row.sessionId === current.sessionId);
      if (previous === current) return rows;
      return previous
        ? rows.map((row) =>
            row.sessionId === current.sessionId ? current : row,
          )
        : [...rows, current];
    });
  }, [detail.summary, sessionId, sessions, provider.lifecycle, archiveState]);

  // 【補足】選択中以外で実行中のセッション ID 一覧を 3 秒ごとにポーリングし、一覧の状態表示を更新する。
  // ID 配列を JSON 文字列化しているのは、useEffect の依存配列を「中身が同じなら同一」と扱うため
  // （配列オブジェクトは毎回新しくなり、参照比較では毎レンダリング再実行されてしまう）。
  // Promise.allSettled は一部が失敗しても全結果を待つ（Java の CompletableFuture.allOf と異なり失敗で中断しない）。
  const backgroundSessionIds = JSON.stringify(
    sessions
      .filter(
        (row) =>
          row.sessionId !== sessionId && isManagedSessionRunning(row.phase),
      )
      .map((row) => row.sessionId)
      .sort(),
  );
  useEffect(() => {
    const ids = JSON.parse(backgroundSessionIds) as string[];
    if (!ids.length) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const results = await Promise.allSettled(
        ids.map((id) =>
          provider.getSession(id, { clientId, signal: abort.signal }),
        ),
      );
      if (abort.signal.aborted) return;
      const updates = new Map<string, ManagedAgentSessionSummary>();
      results.forEach((result, index) => {
        if (
          result.status === 'fulfilled' &&
          result.value.sessionId === ids[index]
        ) {
          updates.set(result.value.sessionId, result.value);
        }
      });
      setSessions((rows) =>
        rows.map((row) => {
          const update = updates.get(row.sessionId);
          return update && update.updatedAt >= row.updatedAt ? update : row;
        }),
      );
      timer = setTimeout(() => void poll(), 3000);
    };
    timer = setTimeout(() => void poll(), 3000);
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [provider, clientId, backgroundSessionIds, listRevision]);

  // 【補足】「再読み込み」ボタン用。エラーを消し、一覧・ワークスペース・セッション詳細をすべて取り直す。
  const reloadSession = detail.reload;
  const refresh = useCallback(() => {
    setError(undefined);
    setListRevision((current) => current + 1);
    setWorkspaceRevision((current) => current + 1);
    reloadSession();
  }, [reloadSession, setError]);

  // 【補足】一覧の次ページ読み込み（カーソルページング）。listBusy で多重実行を防ぎ、
  // 現在の一覧取得世代（listLifetime）の AbortController を共有するので、一覧リセット時には一緒に中断される。
  async function loadMore() {
    const abort = listLifetime.current;
    if (!nextCursor || listBusy.current || !abort || abort.signal.aborted)
      return;
    listBusy.current = true;
    setListError(undefined);
    setListLoading(true);
    try {
      const page = await provider.listSessions({
        clientId,
        ...(provider.lifecycle ? { archiveState } : {}),
        ...(listTitleQuery ? { titleQuery: listTitleQuery } : {}),
        cursor: nextCursor,
        limit: 50,
        signal: abort.signal,
      });
      if (abort.signal.aborted) return;
      setSessions((current) => [
        ...new Map(
          [
            ...current,
            ...mergeManagedSessionCatalog(current, page.sessions),
          ].map((item) => [item.sessionId, item]),
        ).values(),
      ]);
      setNextCursor(page.nextCursor);
    } catch (failure) {
      if (!abort.signal.aborted)
        setListError({
          ...(failure instanceof JavaManagedAgentHttpError
            ? { httpError: failure }
            : {}),
        });
    } finally {
      if (!abort.signal.aborted) {
        listBusy.current = false;
        setListLoading(false);
      }
    }
  }

  // 【補足】入力欄からの送信処理。大きく 3 段階:
  //   A. `/btw` `/recap` などのサイドクエリコマンドなら、検証してサイドクエリを作成して終了。
  //   B. 未確定送信が無ければ新規 attempt を作る: 入力をエンコード（ファイル参照・画像を ManagedInputBlock に変換）
  //      → 冪等キーを採番 → sessionStorage に永続化（失敗したら送信しない）→ pending 状態にする。
  //      既に未確定送信（attempt）があれば、それを同じ冪等キーで再送する（再試行）。
  //   C. 送信: キュー投入（userMessages.command）、既存セッションへの送信（submitPrompt）、
  //      新規セッション作成（createSession）のいずれか。成功したら記録を削除し、下書きをクリアし、
  //      作成/送信先セッションを選択する。失敗時の扱いはこの関数の catch 側を参照。
  // 引数: submittedText（送信テキスト）、commit（入力欄の確定コールバック）、images / files（添付）、metadata（参照情報）。
  async function submit(
    submittedText = text,
    commit?: ComposerSubmitCommit,
    images?: PromptImage[],
    files?: PromptFile[],
    metadata?: ComposerSubmitMetadata,
  ) {
    // 【補足】段階 A: サイドクエリコマンドの処理。利用不可・添付あり・/recap に引数あり等は
    // ページレベルのエラーにする。引数なしの /btw はダイアログを開くだけ。
    const sideCommand = managedSideQueryCommand(submittedText);
    if (sideCommand) {
      if (
        !interactive ||
        !sessionId ||
        !provider.sideQueries ||
        !sideQueries.context
      ) {
        setError(
          language === 'zh-TW'
            ? '此會話暫不支援 BTW/回顧。'
            : language === 'zh-CN'
              ? '此会话暂不支持 BTW/回顾。'
              : language === 'ru'
                ? 'BTW/обзор недоступны для этой сессии.'
                : 'BTW/recap is unavailable for this session.',
          true,
        );
        return;
      }
      if (
        images?.length ||
        files?.length ||
        (sideCommand.kind === 'recap' && sideCommand.argument)
      ) {
        setError(
          language === 'zh-TW'
            ? 'BTW 僅支援文字問題，/recap 不接受參數。'
            : language === 'zh-CN'
              ? 'BTW 仅支持文本问题，/recap 不接受参数。'
              : language === 'ru'
                ? 'BTW принимает только текст; /recap не принимает аргументы.'
                : 'BTW accepts text only; /recap accepts no arguments.',
          true,
        );
        return;
      }
      if (sideCommand.kind === 'btw' && !sideCommand.argument) {
        sideQueries.show('btw');
        commit?.();
        return;
      }
      if (!sideQueries.available(sideCommand.kind)) {
        setError(
          language === 'zh-TW'
            ? '此會話暫不支援 BTW/回顧生成。'
            : language === 'zh-CN'
              ? '此会话暂不支持 BTW/回顾生成。'
              : language === 'ru'
                ? 'Генерация BTW/обзора недоступна для этой сессии.'
                : 'BTW/recap generation is unavailable for this session.',
          true,
        );
        return;
      }
      if (
        await sideQueries.create(
          sideCommand.kind === 'btw'
            ? { kind: 'btw', question: sideCommand.argument }
            : { kind: 'recap', trigger: 'manual' },
        )
      )
        commit?.();
      return;
    }
    // 【補足】送信を始めてはいけない状態のガード: ホストモードでセッション未定、別セッションの未確定送信あり、
    // 中断済み、送信中、未確定送信の復元失敗、エンコード中、ライフサイクル操作中、
    // モデル/承認モード変更中、コンテキスト圧縮中。
    const abort = lifetime.current;
    if (
      (hostSessionOnly && !sessionId) ||
      (pendingRef.current && pendingRef.current.sessionId !== sessionId) ||
      !abort ||
      abort.signal.aborted ||
      busy ||
      pendingRestoreFailed ||
      encoding.current ||
      lifecycle.blocked(sessionId) ||
      modelChange.isBlocked() ||
      approvalChange.isBlocked() ||
      compression.isBlocked()
    )
      return;
    setDiscarded(false);
    // 【補足】captureComposerDraftGuard は「今の下書き内容」を記録し、後で isDraftUnchanged() で
    // 送信後に下書きが編集されていないか確認できるようにする（送信中に追記した内容を消さないため）。
    let attempt = pendingRef.current;
    const ownerSession = attempt ? attempt.sessionId : sessionId;
    const draftKey = getComposerDraftStorageKey(
      undefined,
      `managed:${provider.storageKey}:${ownerSession ?? 'new'}`,
    );
    const isDraftUnchanged = captureComposerDraftGuard(draftKey);
    // 【補足】段階 B: 新規送信の準備。
    if (!attempt) {
      if (
        (!submittedText.trim() && !images?.length && !files?.length) ||
        sendsBlocked
      )
        return;
      let input: ManagedInputBlock[];
      encoding.current = true;
      setBusy(true);
      try {
        const prepared = await fileReferences.prepareInput(
          submittedText,
          files,
          metadata,
        );
        if (
          userMessages.supported &&
          images?.length &&
          (active ||
            userMessages.snapshot?.messages.length ||
            userMessages.snapshot?.paused)
        )
          throw new Error(t('managed.queue.imagesIdleOnly'));
        input = await encodeManagedInput(prepared.text, images, prepared.files);
        fileReferences.assertCurrent();
      } catch (failure) {
        setError(
          failure instanceof Error ? failure.message : String(failure),
          false,
          ownerSession,
        );
        return;
      } finally {
        encoding.current = false;
        setBusy(false);
      }
      // 【補足】エンコード中にセッションが切り替わっていたら送信しない。
      // queued: 既存セッションでキュー API があり、ターン実行中・キューに先客あり・キュー一時停止中のいずれかなら
      // 直接送信ではなくキューに積む。input はプレーンテキスト 1 ブロックと異なる場合（添付等）だけ保持する。
      if (abort.signal.aborted || selection.current !== sessionId) return;
      attempt = {
        idempotencyKey: managedRequestId(),
        queued:
          !!sessionId &&
          userMessages.supported &&
          (!!active ||
            !!userMessages.snapshot?.messages.length ||
            !!userMessages.snapshot?.paused),
        text: submittedText,
        draftText: composerRef.current?.getText(),
        sessionId,
        workspaceId: summary?.workspace?.workspaceId,
        ...(input.some(
          (block) =>
            block.type !== 'input_text' || block.text !== submittedText,
        )
          ? { input }
          : {}),
      };
      encoding.current = true;
      setBusy(true);
      const persisted = await persistPending(pendingKey, attempt);
      encoding.current = false;
      if (abort.signal.aborted) return;
      if (!persisted) {
        setError(t('managed.workspaceStorageUnavailable'), false, ownerSession);
        setBusy(false);
        return;
      }
      pendingRef.current = attempt;
      setPending(attempt);
      composerCommit.current = commit;
      if (selection.current !== sessionId) {
        setBusy(false);
        return;
      }
    }
    // 【補足】段階 C: 実際の送信。同じ idempotencyKey を使うので、再試行でもサーバー側で二重実行されない。
    // `!`（非 null アサーション）は「ここでは undefined でない」とコンパイラに伝える TypeScript 構文。
    setBusy(true);
    setError(undefined);
    const selectedAtSubmit = selection.current;
    try {
      const opts = {
        clientId,
        idempotencyKey: attempt.idempotencyKey,
        signal: abort.signal,
      };
      if (attempt.queued && !provider.userMessages)
        throw new Error('User message queue unavailable');
      const admission =
        attempt.sessionId && attempt.queued
          ? await provider
              .userMessages!.command(
                attempt.sessionId,
                {
                  action: 'submit',
                  input: attempt.input ?? [
                    { type: 'input_text', text: attempt.text },
                  ],
                },
                {
                  idempotencyKey: attempt.idempotencyKey,
                  signal: abort.signal,
                },
              )
              .then(() => ({ sessionId: attempt.sessionId! }))
          : attempt.sessionId
            ? await provider.submitPrompt(
                attempt.sessionId,
                {
                  text: attempt.text,
                  ...(attempt.input ? { input: attempt.input } : {}),
                },
                opts,
              )
            : await provider.createSession(
                {
                  text: attempt.text,
                  ...(attempt.input ? { input: attempt.input } : {}),
                },
                opts,
              );
      // 【補足】受理後の後処理: 自動 recap 候補をリセット、キューを再読込、未確定記録を削除、一覧を更新、
      // 下書きが送信時から変わっていなければ下書き保存と入力欄をクリア、送信時と同じ選択のままなら
      // 送信先（新規作成なら作成された）セッションを選択して詳細を再読込する。
      if (abort.signal.aborted) return;
      sideQueries.mainInputAccepted();
      if (attempt.queued) void userMessages.refresh();
      pendingRef.current = undefined;
      setPending(undefined);
      await persistPending(pendingKey, undefined);
      if (abort.signal.aborted) return;
      setListRevision((current) => current + 1);
      const clearDraft = isDraftUnchanged();
      composerCommit.current?.();
      composerCommit.current = undefined;
      if (clearDraft)
        for (const draft of [attempt.draftText, attempt.text]) {
          if (draft !== undefined) clearComposerDraftIfMatches(draftKey, draft);
        }
      const editor = composerRef.current;
      if (
        clearDraft &&
        selection.current === attempt.sessionId &&
        editor &&
        [attempt.draftText, attempt.text].includes(editor.getText())
      ) {
        editor.clear();
        setText('');
      }
      if (selection.current === selectedAtSubmit) {
        if (summary?.workspace)
          onSelectSession(admission.sessionId, summary.workspace.workspaceId);
        else onSelectSession(admission.sessionId);
        detail.reload();
      }
    } catch (failure) {
      // 【補足】失敗時の扱い: 再試行しても成功しないクライアントエラー（4xx の多く）なら未確定記録を破棄し、
      // 送信テキストと添付を入力欄に戻す。それ以外（通信断・5xx など受理されたか不明な失敗）は記録を残し、
      // 同じ冪等キーで再試行/破棄できるようにする。どちらの場合もエラーを送信先セッションに紐付けて表示する。
      if (abort.signal.aborted) return;
      if (isNonRetryableClientError(failure)) {
        pendingRef.current = undefined;
        setPending(undefined);
        await persistPending(pendingKey, undefined);
        if (abort.signal.aborted) return;
        if (selection.current === selectedAtSubmit) setText(attempt.text);
        if (selection.current === selectedAtSubmit)
          restoreManagedAttachments(composerRef.current, attempt.input);
      }
      if (selection.current === selectedAtSubmit)
        setError(
          failure instanceof Error ? failure.message : String(failure),
          false,
          attempt.sessionId,
        );
    } finally {
      if (!abort.signal.aborted) setBusy(false);
    }
  }

  // Keep the intent effect on the latest closure without re-running it.
  // intent 用 effect を再実行させずに、常に最新のクロージャ（submit）を参照させる。
  submitRef.current = submit;

  // 【補足】添付機能が使えるかをセッションごとに保持する ref。summary が一時的に未取得でも
  // 直前の判定を保ち、セッションが変わったら false にリセットする（入力欄の添付ボタン制御に使う）。
  const attachmentCapability = useRef({ sessionId, enabled: false });
  if (attachmentCapability.current.sessionId !== sessionId)
    attachmentCapability.current = { sessionId, enabled: false };
  if (summary)
    attachmentCapability.current.enabled =
      summary.capabilities.inputAttachments === true && worktreeReady;
  const cancel = useCallback(async () => {
    const abort = lifetime.current;
    if (!abort || abort.signal.aborted) return;
    await chatController.cancel();
  }, [chatController]);

  // 【補足】currentSummary: 選択中セッションと一致する summary（切替直後の古い summary を使わないため）。
  // sideQueryButtons: BTW / Recap ボタン。機能が有効か、過去のクエリ・recap が存在する場合に表示する。
  const currentSummary = summary?.sessionId === sessionId ? summary : undefined;
  const sideQueryButtons =
    provider.sideQueries && sideQueries.context ? (
      <>
        {(currentSummary?.capabilities.btw ||
          sideQueries.queries.some((query) => query.kind === 'btw')) && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => sideQueries.show('btw')}
          >
            BTW
          </Button>
        )}
        {(currentSummary?.capabilities.recap ||
          sideQueries.context.latestRecapContentVersion ||
          sideQueries.queries.some((query) => query.kind === 'recap')) && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => sideQueries.show('recap')}
          >
            {language === 'zh-TW'
              ? '回顧'
              : language === 'zh-CN'
                ? '回顾'
                : language === 'ru'
                  ? 'Обзор'
                  : 'Recap'}
          </Button>
        )}
      </>
    ) : null;
  const diagnosticsAvailable = Boolean(
    currentSummary?.capabilities.diagnostics &&
      !detail.signals?.session &&
      provider.diagnostics,
  );
  // 【補足】診断パネルを開く。閉じた後にフォーカスを戻すため、トリガー要素（明示指定 → 現在のフォーカス要素 →
  // 診断ボタンの順）を記録しておく。
  const openDiagnostics = useCallback(
    (initialTab: ManagedDiagnosticsTab, trigger?: HTMLElement | null) => {
      if (!currentSummary || !diagnosticsAvailable) return;
      const activeEl = getShadowAwareActiveElement(pageRef.current);
      setDiagnosticsOwner({
        provider,
        clientId,
        sessionId: currentSummary.sessionId,
        initialTab,
        trigger:
          trigger ??
          (activeEl instanceof HTMLElement
            ? activeEl
            : diagnosticsTriggerRef.current),
      });
    },
    [clientId, currentSummary, diagnosticsAvailable, provider],
  );
  // 【補足】入力欄フッターの使用量表示（ComposerUsageStats）用に、診断 API の統計を使用量スナップショット形式へ変換する。
  const loadManagedUsageStats = useCallback(
    async (targetSessionId: string, signal?: AbortSignal) => {
      const diagnostics = provider.diagnostics;
      if (!diagnostics) {
        return { sessionId: targetSessionId, promptCount: 0, models: {} };
      }
      const stats = await diagnostics.getStatistics(targetSessionId, {
        clientId,
        signal,
      });
      return managedDiagnosticStatsToUsageSnapshot(stats);
    },
    [clientId, provider],
  );
  const diagnosticsButton = diagnosticsAvailable ? (
    <Button
      ref={diagnosticsTriggerRef}
      variant="outline"
      size="sm"
      onClick={() => openDiagnostics('context', diagnosticsTriggerRef.current)}
    >
      {diagnosticsText('title')}
    </Button>
  ) : null;
  const terminalPanelOpen =
    terminalOpen &&
    currentSummary?.capabilities.terminal === true &&
    !!provider.terminal;
  const terminalId = sessionId
    ? terminalIds.current.get(`${provider.storageKey}:${sessionId}`)
    : undefined;
  // A non-true capabilities.terminal reading is transient server state (a DB
  // or filesystem blip in a session-list poll), not proof the terminal died.
  // The panel therefore stays mounted across capability dips: unmounting would
  // send the release frame and SIGKILL a live PTY. The relay is the authority
  // on loss — it maps worker loss to a non-retryable close code that renders
  // the terminal-lost notice. Genuine close still unmounts via onClose and
  // session change below.
  //
  // 日本語
  // capabilities.terminal が true でないのはサーバーの一時的な状態（セッション一覧ポーリング中の DB や
  // ファイルシステムの瞬断）であり、ターミナルが終了した証拠ではない。そのため機能フラグが一時的に
  // 落ちてもパネルはマウントしたままにする。アンマウントすると解放フレームが送られ、動作中の PTY
  // （疑似端末）が SIGKILL されてしまう。喪失を判断する権限はリレー側にあり、ワーカー喪失を
  // 再試行不可のクローズコードに対応付け、「ターミナル喪失」の通知を表示させる。本当に閉じる場合は
  // 引き続き onClose と下のセッション切替によってアンマウントされる。
  // 【補足】toggleTerminal はターミナルパネルの開閉。初回はセッションごとにターミナル ID を採番して保持する。
  function toggleTerminal() {
    if (terminalPanelOpen) {
      setTerminalSession(undefined);
      return;
    }
    if (!sessionId || !currentSummary || !provider.terminal) return;
    const key = `${provider.storageKey}:${sessionId}`;
    if (!terminalIds.current.has(key)) {
      terminalIds.current.set(key, newManagedTerminalId());
    }
    setTerminalSession(sessionId);
  }
  const terminalButton =
    interactive &&
    currentSummary?.capabilities.terminal === true &&
    provider.terminal ? (
      <Button
        ref={terminalTriggerRef}
        variant="outline"
        size="sm"
        aria-expanded={terminalPanelOpen}
        onClick={toggleTerminal}
      >
        {t('terminal.title')}
      </Button>
    ) : null;
  const localFilesButton =
    provider.clientFiles && currentSummary?.capabilities.clientFiles ? (
      <ManagedLocalFilesControl
        provider={provider}
        sessionId={currentSummary.sessionId}
        sessionName={
          currentSummary.title === currentSummary.sessionId
            ? undefined
            : currentSummary.title
        }
        triggerClassName="inline-flex h-8 w-8 items-center justify-center rounded-md border border-input bg-background text-muted-foreground hover:bg-accent hover:text-accent-foreground"
      />
    ) : null;
  // 【補足】表示するモデル名（変更中の選択 → サーバーのモデル → エージェント ID の順で採用）と、
  // コンテキスト使用量（入力トークン数 / コンテキストウィンドウサイズ）が信頼できる値かの判定。
  // 圧縮直後やモデル変更直後は古い値なので「不明」扱いにする。Number.isSafeInteger で異常値も弾く。
  const modelContext = currentSummary?.modelContext;
  const selectedModel = modelChange.selection?.modelId;
  const displayedModel =
    hostSessionOnly && !modelChange.supported
      ? ''
      : (selectedModel ??
        modelContext?.modelId ??
        (hostSessionOnly ? undefined : currentSummary?.agentId) ??
        '');
  const contextUsageKnown =
    !compression.usageInvalidated &&
    (!selectedModel || modelContext?.modelId === selectedModel) &&
    modelContext?.inputTokens !== undefined &&
    Number.isSafeInteger(modelContext.inputTokens) &&
    modelContext.inputTokens >= 0 &&
    modelContext.contextWindowSize !== undefined &&
    Number.isSafeInteger(modelContext.contextWindowSize) &&
    modelContext.contextWindowSize > 0;
  // 【補足】home レイアウトで、キャンセル可能なターンが実行中のとき Esc キーでキャンセルする。
  // IME 変換中（isComposing / keyCode 229）、ページ外、ダイアログ内のキー入力は対象外。
  useEffect(() => {
    if (
      !home ||
      !interactive ||
      pendingApproval ||
      busy ||
      !cancellationEnabled ||
      !summary?.capabilities.canCancel ||
      !summary.activeTurnId
    )
      return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229
      )
        return;
      const target = event.target;
      if (
        !(target instanceof Node) ||
        (target !== document.body && !pageRef.current?.contains(target)) ||
        (target instanceof Element &&
          target.closest('[role="dialog"], [role="alertdialog"]'))
      )
        return;
      event.preventDefault();
      void cancel();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    home,
    interactive,
    pendingApproval,
    busy,
    cancellationEnabled,
    summary,
    cancel,
  ]);
  // Cancel authority differs from submit authority: the creator may stop a
  // running bound Turn after the Workspace stops admitting new work, so the
  // control is not tied to the composer and the server's 409 is the gate.
  // キャンセル権限は送信権限とは異なる。ワークスペースが新しい作業の受け付けを止めた後でも、
  // 作成者は実行中の紐付きターンを停止できる。そのためこのボタンは入力欄の状態に連動させず、
  // 可否はサーバーの 409（Conflict）応答で判断する。
  const cancelButton =
    cancellationEnabled &&
    summary?.capabilities.canCancel &&
    summary.activeTurnId ? (
      <Button
        type="button"
        variant="outline"
        disabled={busy}
        onClick={() => void cancel()}
      >
        {t('managed.cancel')}
      </Button>
    ) : null;
  // 【補足】未確定送信の所有セッションへ移動する（所有者なし＝新規作成要求なら選択を解除して新規画面へ）。
  function openPendingOwner(current: PendingPrompt | undefined) {
    const owner = current?.sessionId;
    // Route through openSession like every other navigation entry: it clears
    // the draft/error of the conversation being left and forwards the owner's
    // workspace. A request with no owner clears the selection instead.
    // 他のナビゲーションと同様に openSession を経由する。離れる会話の下書き・エラーを消し、
    // 所有セッションのワークスペースを引き継ぐ。所有者の無いリクエストは代わりに選択を解除する。
    if (!owner) {
      onSelectSession(undefined);
      setText('');
      setError(undefined);
      return;
    }
    openSession(
      owner,
      // The owner may not be on the current (filtered, paginated, or
      // host-mode empty) page, so prefer the workspace captured when the
      // request was submitted.
      // 所有セッションは現在の一覧（絞り込み済み、ページング中、またはホストモードで空）に無い
      // かもしれないので、送信時に記録したワークスペースを優先する。
      current?.workspaceId ??
        lifecycleSummaries.find((session) => session.sessionId === owner)
          ?.workspace?.workspaceId,
    );
  }
  // Retry / Discard belong to the conversation that owns the unconfirmed
  // send: navigate there first, then let the effect above reuse that
  // conversation's own retry (same idempotency key) or draft restoration.
  // Retry / Discard は未確定送信を所有する会話に属する操作。まずそこへ移動し、上の effect に
  // その会話自身の再試行（同じ冪等キー）または下書き復元を再利用させる。
  function runPendingElsewhereAction(action: PendingElsewhereAction) {
    const current = pendingRef.current;
    if (!current) return;
    pendingElsewhereIntent.current = {
      idempotencyKey: current.idempotencyKey,
      action,
    };
    openPendingOwner(current);
  }
  // 放弃的是一条无法确认的发送意图，不是已经落库的消息；恢复到原会话
  // 输入框后继续编辑，避免用户丢失唯一一份草稿。持久记录先清除成功才放手：
  // 清除失败时它是唯一一份持久副本，不能只清掉内存里的状态。
  // 破棄するのは確認できなかった送信の「意図」であり、既に保存済みのメッセージではない。
  // 元の会話の入力欄に戻して編集を続けられるようにし、唯一の下書きを失わせない。
  // 永続記録の削除に成功してから手放す。削除に失敗した場合はそれが唯一の永続コピーなので、
  // メモリ上の状態だけを消してはならない。
  async function discardPending(): Promise<boolean> {
    const current = pendingRef.current;
    if (!current || current.sessionId !== sessionId) return false;
    const abort = lifetime.current;
    if (!(await persistPending(pendingKey, undefined))) {
      if (!abort?.signal.aborted)
        setError(t('managed.pendingDiscardFailed'), true);
      return false;
    }
    if (abort?.signal.aborted) return false;
    pendingRef.current = undefined;
    setPending(undefined);
    setText(current.text);
    composerRef.current?.setText(current.text);
    restoreManagedAttachments(composerRef.current, current.input);
    composerCommit.current = undefined;
    setError(undefined);
    // A create that committed server-side before an unconfirmed failure is
    // otherwise invisible until the user happens to press Refresh.
    // 確認できない失敗の前にサーバー側でセッション作成が確定していた場合、こうしないと
    // ユーザーが「再読み込み」を押すまでそのセッションが見えない。
    if (current.sessionId === undefined) setListRevision((value) => value + 1);
    focusComposer.current = { sessionId };
    setDiscarded(true);
    return true;
  }

  discardPendingRef.current = discardPending;

  // 【補足】セッションを開く共通処理。onOpenSession（あれば）または onSelectSession で親に通知し、
  // 入力テキストとエラーをクリアする。
  function openSession(id: string, targetWorkspaceId?: string) {
    const open = onOpenSession ?? onSelectSession;
    if (targetWorkspaceId) open(id, targetWorkspaceId);
    else open(id);
    setText('');
    setError(undefined);
  }

  // 【補足】セッション一覧ナビゲーション（JSX 内にコメントを書けないためここで説明）:
  //   - 閲覧専用時のエラー、各セッションのライフサイクル操作の進行状態（ターン実行中なら「先に停止」/
  //     キャンセル or そのタスクを開くボタン、確認・再試行ボタン）
  //   - 非 home: 通常/アーカイブ切替ボタン、タイトル検索欄
  //   - 一覧読込エラー（HTTP ステータス・コード・リクエスト ID）と再試行
  //   - home かつワークスペース紐付け対応なら ManagedWorkspaceNavigation（ワークスペース単位のツリー表示）、
  //     そうでなければ以降のフラットな一覧
  const navigation = (
    <nav
      ref={sessionsNavRef}
      tabIndex={-1}
      aria-label={t('managed.sessions')}
      className={`flex min-h-0 flex-col gap-1 overflow-y-auto ${home ? '' : 'max-h-48 md:max-h-none'}`}
    >
      {!interactive && error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {Object.entries(lifecycle.states).map(([id, state]) => (
        <div
          key={id}
          role="status"
          className="flex flex-wrap items-center gap-2 text-sm"
        >
          <span>
            {lifecycleSummaries.find((session) => session.sessionId === id)
              ?.title || id}
            : {t(`managed.lifecycle.${state.status}`)}
          </span>
          {state.action === 'close_archive' &&
            state.kind === 'archive' &&
            ['failed', 'unconfirmed'].includes(state.status) && (
              <span>{t('managed.lifecycle.archiveIncomplete')}</span>
            )}
          {state.code && (
            <span>
              {state.code === 'turn_active'
                ? t('managed.lifecycle.stopFirst')
                : state.code === 'storage_unavailable'
                  ? t('managed.lifecycle.storageUnavailable')
                  : state.code}
            </span>
          )}
          {state.code === 'turn_active' && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                if (selection.current === id) void cancel();
                else
                  openSession(
                    id,
                    lifecycleSummaries.find(
                      (session) => session.sessionId === id,
                    )?.workspace?.workspaceId,
                  );
              }}
            >
              {t(
                selection.current === id
                  ? 'managed.cancel'
                  : 'managed.lifecycle.openTask',
              )}
            </Button>
          )}
          {state.canConfirm &&
            !state.busy &&
            (state.status !== 'failed' ||
              lifecycleSummaries.some(
                (session) =>
                  session.sessionId === id &&
                  (session.capabilities.sessionClose ||
                    session.capabilities.sessionDelete ||
                    session.capabilities.sessionArchive ||
                    session.capabilities.sessionUnarchive),
              )) && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => lifecycle.confirm(id)}
              >
                {t(
                  state.status === 'failed'
                    ? 'managed.lifecycle.retry'
                    : 'managed.lifecycle.confirm',
                )}
              </Button>
            )}
        </div>
      ))}
      {!home && provider.lifecycle && (
        <div className="flex gap-1" aria-label={t('managed.historyFilter')}>
          {(['unarchived', 'archived'] as const).map((state) => (
            <Button
              key={state}
              size="sm"
              variant={archiveState === state ? 'secondary' : 'ghost'}
              aria-pressed={archiveState === state}
              onClick={() => setArchiveState(state)}
            >
              {t(`managed.history.${state}`)}
            </Button>
          ))}
        </div>
      )}
      {!home && provider.titleSearch && (
        <label className="px-2 py-1">
          <span className="sr-only">{t('managed.titleSearch')}</span>
          <Input
            type="search"
            value={titleQuery}
            maxLength={512}
            placeholder={t('managed.titleSearchPlaceholder')}
            aria-label={t('managed.titleSearch')}
            onChange={(event) => setTitleQuery(event.target.value)}
          />
        </label>
      )}
      {listError && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 p-2 text-sm text-destructive"
        >
          <span className="min-w-0">
            <span className="block">{t('managed.listLoadFailed')}</span>
            {listError.httpError && (
              <span className="block break-words text-xs">
                {t('managed.errorDetails', {
                  status: listError.httpError.status,
                  code: listError.httpError.code,
                  requestId: listError.httpError.requestId ?? '',
                })}
              </span>
            )}
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={listLoading}
            onClick={() => {
              if (listLoaded) void loadMore();
              else setListRevision((current) => current + 1);
            }}
          >
            {t('managed.listRetry')}
          </Button>
        </div>
      )}
      {home && provider.workspaceBinding ? (
        <ManagedWorkspaceNavigation
          provider={provider}
          clientId={clientId}
          sessions={navigationSessions.filter(
            (session) =>
              !provider.lifecycle ||
              (archiveState === 'archived'
                ? session.lifecycleStatus === 'archived'
                : session.lifecycleStatus !== 'archived'),
          )}
          renderSessionActions={(session) => sessionActions(session, true)}
          sessionId={sessionId}
          workspaceId={workspaceId}
          active={navigationActive}
          search={navigationSearch}
          revision={workspaceRevision}
          onSelectWorkspace={onSelectWorkspace}
          onSelectSession={openSession}
          onWorkspacesChange={onWorkspacesChange}
          onOpenArtifactLibrary={
            interactive
              ? (workspaceId, label) =>
                  setArtifactLibraryWorkspace({ workspaceId, label })
              : undefined
          }
        />
      ) : (
        sessions
          .filter((session) =>
            `${summary?.sessionId === session.sessionId ? summary.title : session.title} ${session.sessionId}`
              .toLocaleLowerCase()
              .includes(navigationSearch.trim().toLocaleLowerCase()),
          )
          .map((session) => {
            const current =
              summary?.sessionId === session.sessionId ? summary : session;
            if (home) {
              return (
                <ManagedSessionNavigationRow
                  key={session.sessionId}
                  session={current}
                  active={navigationActive && sessionId === session.sessionId}
                  onSelect={() =>
                    openSession(
                      session.sessionId,
                      session.workspace?.workspaceId,
                    )
                  }
                  actions={sessionActions(current, true)}
                />
              );
            }
            return (
              <div
                key={session.sessionId}
                className="flex min-w-0 items-center"
              >
                <Button
                  variant={
                    navigationActive && sessionId === session.sessionId
                      ? 'secondary'
                      : 'ghost'
                  }
                  className="h-auto min-w-0 flex-1 shrink justify-start py-2 text-left"
                  aria-current={
                    navigationActive && sessionId === session.sessionId
                      ? 'page'
                      : undefined
                  }
                  onClick={() =>
                    openSession(
                      session.sessionId,
                      session.workspace?.workspaceId,
                    )
                  }
                >
                  <span className="min-w-0">
                    <span className="block truncate">
                      {current.title || session.sessionId}
                    </span>
                    <span className="block text-xs text-muted-foreground">
                      {t(
                        current.lifecycleStatus &&
                          current.lifecycleStatus !== 'active'
                          ? `managed.sessionState.${current.lifecycleStatus}`
                          : `managed.phase.${current.phase}`,
                      )}
                    </span>
                  </span>
                </Button>
                {sessionActions(current)}
              </div>
            );
          })
      )}
      {listLoaded &&
        !listError &&
        !sessions.length &&
        !listLoading &&
        !(home && provider.workspaceBinding) && (
          <p className="p-2 text-sm text-muted-foreground">
            {t('managed.empty')}
          </p>
        )}
      {listLoading && (
        <p role="status" className="p-2 text-sm">
          {t('managed.loading')}
        </p>
      )}
      {nextCursor && (
        <Button
          variant="ghost"
          aria-label={`${t('managed.more')} ${t('managed.sessions')}`}
          disabled={listLoading}
          onClick={() => void loadMore()}
        >
          {t('managed.more')}
        </Button>
      )}
    </nav>
  );
  // 【補足】ホストモードでセッション未指定の間は、空の待機セクションだけを描画する（ref なし）。
  if (hostSessionOnly && !sessionId) {
    return (
      <section
        aria-label={t('managed.conversation')}
        data-managed-host-waiting
      />
    );
  }
  // The host composer footer must not disagree with the composer it sits under,
  // so both read this single predicate (ChatPane passes one expression too).
  // ホストの入力欄フッターが、その上の入力欄と食い違ってはならないので、両者はこの単一の判定を読む
  // （ChatPane も同様に 1 つの式を渡している）。
  const composerDisabled =
    !interactive ||
    busy ||
    restoreBusy ||
    pendingRestoreFailed ||
    Boolean(pendingHere) ||
    lifecycle.blocked(sessionId) ||
    modelChange.blocked ||
    compression.blocked ||
    approvalChange.blocked ||
    sendsBlocked;
  // 【補足】入力欄を表示する条件: ホストモードならセッション指定済み、ワークスペース所属セッションなら
  // workspaceTurns 機能が有効、ワークスペース紐付け対応 provider ならセッションと summary が揃っていること
  // （新規作成はワークスペース紐付け作成 UI 側で行うため）。
  const composerVisible = Boolean(
    (!hostSessionOnly || !!sessionId) &&
      (hostSessionOnly ||
        !summary?.workspace ||
        summary.capabilities.workspaceTurns) &&
      (!provider.workspaceBinding || (sessionId && summary)),
  );
  // 【補足】別セッションに未確定送信があることを知らせるバナー（再試行 / 破棄 / 所有セッションを開く）。
  // 中の JSX コメントの訳: 「狭い入力欄では縦に積む。通知文と 3 つの操作を 1 行に並べると、
  // 通知文が数文字分まで押し潰されてしまうため。」
  const pendingElsewhereBanner =
    pendingElsewhere && !busy ? (
      <div
        role="status"
        className="mx-auto mt-auto mb-2 flex w-full max-w-[var(--chat-shell-width)] flex-col gap-2 text-sm text-muted-foreground sm:flex-row sm:items-center"
      >
        {/* Stacked on a narrow composer: three actions cannot share a
            row with the notice without squeezing it to a few chars. */}
        <p className="min-w-0 sm:flex-1">{t('managed.pendingElsewhere')}</p>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" onClick={() => runPendingElsewhereAction('retry')}>
            {t('managed.retry')}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => runPendingElsewhereAction('discard')}
          >
            {t('managed.discard')}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => openPendingOwner(pending)}
          >
            {t('managed.openPendingOwner')}
          </Button>
        </div>
      </div>
    ) : null;
  // 【補足】メイン描画の構成（JSX 内の既存コメントの訳もここに記す）:
  //   - 先頭の sr-only の status 段落: 「不確定リクエストの操作ボタンは Discard クリック自体でアンマウントされるので、
  //     フォーカスがどこに移っても結果を読み上げられるよう、常設の領域で通知する。」
  //   - ページエラー、アーカイブ済み一覧（ポータル）、ライフサイクル確認ダイアログ、名前変更ダイアログ
  //   - ヘッダー（Managed 機能説明ダイアログ、新規作成、再読み込み）、未確定送信の復元失敗表示と破棄ボタン
  //   - グリッド: ナビゲーション（home ではホストのスロットへポータル）、会話セクション、タスクパネル（wide 時は 3 列目）
  //   - 会話セクション内: ヘッダー（タイトル・操作・各種パネルボタン）、ChatSurface（メッセージ一覧と入力欄）、
  //     承認/質問カード、各種パネル（成果物、診断、ターミナル、子セッション、サイドクエリ等）
  // createPortal(要素, DOM ノード) は React ツリー上の位置を保ったまま別の DOM ノードへ描画する仕組み。
  // 後半にある JSX コメントの訳:
  //   - panels 内（`answerError` の注記）: 「`answerError` は画面上のアクションに対してのみ公開されるので、
  //     このガードはラッチの範囲を限定するだけ。理由の文言はカードを説明するものであり、セッションに
  //     カードが 1 つも無くなれば説明すべきことは残っていない。」
  //   - ターミナルパネル直前: 「ユーザーが開いている間は、一時的な揺らぎに関係なくパネルをマウントしたままにする。
  //     サイドパネルが開くと `interactive` が false になり、再読込中は summary が一瞬存在しなくなる。
  //     ここでアンマウントすると解放フレームが送られ、動作中の PTY に SIGTERM が送られてしまう。喪失の判断は
  //     リレー側が行い（再試行不可のクローズで「ターミナル喪失」通知を表示）、本当の終了は onClose と
  //     セッション切替によってアンマウントされる。」
  return (
    <div
      ref={pageRef}
      tabIndex={-1}
      // A non-interactive focus parking spot (discard/task-panel fallback):
      // the composer's global keydown gate treats focus here like body focus
      // so "type anywhere" keeps working after a click inside the pane.
      // 操作対象ではないフォーカスの一時置き場（破棄時・タスクパネル閉鎖時のフォールバック）。
      // 入力欄のグローバル keydown 判定はここへのフォーカスを body へのフォーカスと同様に扱うので、
      // ペイン内をクリックした後も「どこで入力しても入力欄に入る」挙動が保たれる。
      data-web-shell-focus-region
      className={`flex h-full min-h-0 flex-col ${home ? '' : 'gap-3'}`}
    >
      {/* The uncertain-request action unmounts on the Discard click itself, so
          a persistent region announces the outcome wherever focus lands. */}
      <p role="status" className="sr-only">
        {discarded ? t('managed.discarded') : ''}
      </p>
      {pageError && (
        <p role="alert" className="text-sm text-destructive">
          {pageError}
        </p>
      )}
      {!hostSessionOnly &&
        home &&
        provider.lifecycle &&
        archivedNavigationTarget &&
        (() => {
          const archived = (
            <ManagedArchivedSessions
              key={listRevision}
              provider={provider}
              clientId={clientId}
              sessionId={sessionId}
              active={navigationActive}
              onSelectSession={openSession}
              renderSessionActions={sessionActions}
              onSessionsChange={setArchivedSummaries}
              onStatusChange={onArchivedSessionsStatusChange}
            />
          );
          return renderArchivedNavigation
            ? renderArchivedNavigation(archived)
            : createPortal(archived, archivedNavigationTarget);
        })()}
      {confirmation && (
        <ManagedLifecycleConfirmation
          {...confirmation}
          onClose={() => setConfirmation(undefined)}
          onConfirm={() => {
            lifecycle.start(confirmation.session, confirmation.action);
            setConfirmation(undefined);
          }}
        />
      )}
      {rename.editor && (
        <SessionRenameDialog
          value={rename.editor.value}
          busy={rename.editor.busy}
          error={rename.editor.error}
          onChange={rename.setValue}
          onSubmit={(displayName) => void rename.submit(displayName)}
          onClose={rename.close}
        />
      )}
      {home && (
        <div className="flex justify-end">
          <ManagedSurfaceDecisionsDialog />
        </div>
      )}
      {!home && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button
            variant="outline"
            onClick={() => {
              onSelectSession(undefined);
              setText('');
              setError(undefined);
            }}
            disabled={busy}
          >
            {t('managed.new')}
          </Button>
          <div className="flex flex-wrap items-center gap-2">
            <ManagedSurfaceDecisionsDialog />
            <Button variant="ghost" onClick={refresh}>
              {t('managed.refresh')}
            </Button>
          </div>
        </div>
      )}
      {pendingRestoreFailed && (
        <div>
          <p role="alert" className="text-sm text-destructive">
            {t('managed.pendingRestoreFailed')}
          </p>
          <Button
            variant="outline"
            onClick={async () => {
              const abort = lifetime.current;
              if (!abort || abort.signal.aborted) return;
              const discarded = await persistPending(pendingKey, undefined);
              if (abort.signal.aborted) return;
              if (!discarded) {
                setError(t('managed.pendingDiscardFailed'), true);
                return;
              }
              pendingRef.current = undefined;
              setPending(undefined);
              setPendingRestoreFailed(false);
              setRestoreBusy(false);
              setError(undefined);
            }}
          >
            {t('managed.discard')}
          </Button>
        </div>
      )}
      <div
        className={`grid min-h-0 flex-1 gap-4 ${home ? 'grid-cols-1' : 'grid-cols-1 md:grid-cols-[minmax(180px,240px)_minmax(0,1fr)]'}`}
        style={
          taskPanelOpen && wideTasks
            ? {
                gridTemplateColumns: home
                  ? 'minmax(0,1fr) 360px'
                  : 'minmax(180px,240px) minmax(0,1fr) 360px',
              }
            : undefined
        }
      >
        {hostSessionOnly
          ? null
          : home
            ? navigationTarget
              ? renderNavigation
                ? renderNavigation(navigation)
                : createPortal(navigation, navigationTarget)
              : null
            : navigation}
        <section
          className={`${shellStyles.chatPane} ${home ? '' : 'gap-3'}`}
          data-managed-home={home || undefined}
          data-managed-empty={
            home &&
            messages.length === 0 &&
            !detail.loading &&
            // The restore window (`restoreBusy`) is not empty-state yet; a
            // failed restore keeps the marker because the pane stays empty
            // until the user discards the pending record.
            // 復元処理中（`restoreBusy`）はまだ空状態とはみなさない。復元に失敗した場合は、
            // ユーザーが未確定記録を破棄するまでペインが空のままなので、空状態マーカーを残す。
            ((!busy && !restoreBusy) || pendingRestoreFailed) &&
            !summary?.failure
              ? true
              : undefined
          }
          aria-label={t('managed.conversation')}
        >
          {summary && home && (
            <div className="shrink-0">
              <ChatContextHeader
                content={
                  <span className="flex min-w-0 items-center gap-2">
                    {showManagedSessionHeader && (
                      <span
                        className="truncate"
                        onDoubleClick={() => rename.open()}
                      >
                        {summary.title === summary.sessionId
                          ? summary.sessionId.slice(0, 8)
                          : summary.title}
                      </span>
                    )}
                    {sessionActions(summary)}
                    {diagnosticsButton}
                    {terminalButton}
                    {sideQueryButtons}
                    {localFilesButton}
                  </span>
                }
                hideWorkspaceIcon={!showManagedSessionHeader}
                workspaceName={summary.workspace?.workspaceId}
                location={
                  showManagedSessionHeader ? (
                    <Badge variant="secondary">
                      {t(`managed.phase.${summary.phase}`)}
                      {summary.lifecycleStatus &&
                        summary.lifecycleStatus !== 'active' &&
                        ` · ${t(`managed.sessionState.${summary.lifecycleStatus}`)}`}
                    </Badge>
                  ) : undefined
                }
                environmentOpen={taskPanelOpen}
                environmentAvailable={Boolean(
                  provider.tasks &&
                    (summary.capabilities.tasks ||
                      taskCancel.pendingTaskIds.length),
                )}
                onToggleEnvironment={() =>
                  setTaskPanelSession(taskPanelOpen ? undefined : sessionId)
                }
                rightPanelOpen={Boolean(outputTarget)}
                rightPanelAvailable={Boolean(
                  summary.capabilities.artifacts && provider.toolResults,
                )}
                onToggleRightPanel={() =>
                  setOutputTarget(
                    outputTarget ? undefined : { sessionId: summary.sessionId },
                  )
                }
              />
            </div>
          )}
          {summary && !home && (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span
                className="max-w-full break-words font-medium"
                onDoubleClick={() => rename.open()}
              >
                {summary.title}
              </span>
              {rename.supported && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => rename.open()}
                >
                  {t('sidebar.rename')}
                </Button>
              )}
              {diagnosticsButton}
              {terminalButton}
              {sideQueryButtons}
              {localFilesButton}
              {provider.tasks &&
                (summary.capabilities.tasks === true ||
                  taskCancel.pendingTaskIds.length > 0) && (
                  <Button
                    ref={taskTriggerRef}
                    variant="outline"
                    size="sm"
                    aria-expanded={taskPanelOpen}
                    onClick={() =>
                      setTaskPanelSession(taskPanelOpen ? undefined : sessionId)
                    }
                  >
                    {t(
                      summary.capabilities.tasks === true
                        ? 'managed.tasks.title'
                        : 'managed.tasks.recovery',
                    )}
                  </Button>
                )}
              {Object.entries(taskCancel.states).map(([taskId, state]) => (
                <span key={taskId} role="status">
                  {t(taskCancelMessage(state))}
                </span>
              ))}
              <Badge variant="secondary">
                {t(`managed.phase.${summary.phase}`)}
              </Badge>
              {summary.phase !== 'created' && (
                <span className="text-muted-foreground">
                  {t('managed.runtime')}:{' '}
                  {t(`managed.runtime.${summary.runtimeState}`)}
                </span>
              )}
              {displayedModel && (
                <span className="text-muted-foreground" data-managed-model>
                  {t('managed.modelPreset')}: {displayedModel}
                </span>
              )}
              {summary.capabilities.artifacts && provider.toolResults && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    setOutputTarget({ sessionId: summary.sessionId })
                  }
                >
                  {t('managed.result.outputs')}
                </Button>
              )}
            </div>
          )}
          {home &&
            Object.entries(taskCancel.states).map(([taskId, state]) => (
              <span key={taskId} role="status">
                {t(taskCancelMessage(state))}
              </span>
            ))}
          {summary?.workspace && !home && (
            <div
              className="rounded-md border px-3 py-2 text-sm"
              data-managed-workspace-binding
            >
              <p>
                {t('managed.workspaceBound')}: {summary.workspace.workspaceId}
              </p>
              <p>
                {t('managed.workspaceDirectory')}:{' '}
                {summary.workspace.cwdRelative}
              </p>
              {!summary.capabilities.workspaceTurns && (
                <p className="text-muted-foreground">
                  {t('managed.workspaceExecutionUnavailable')}
                </p>
              )}
            </div>
          )}
          {summary?.worktree &&
            (!home || summary.worktree.state !== 'ready') && (
              <ManagedWorktreeStatus
                worktree={summary.worktree}
                compact={home}
              />
            )}

          {turnCancel.status && (
            <div role="status" className="flex items-center gap-2 text-sm">
              <span>
                {recoveryText(`managed.recovery.cancel.${turnCancel.status}`)}
              </span>
              {turnCancel.pending && turnCancel.status === 'unconfirmed' && (
                <Button
                  variant="outline"
                  disabled={!interactive || turnCancel.busy}
                  onClick={() => void turnCancel.retry()}
                >
                  {recoveryText('managed.recovery.recheck')}
                </Button>
              )}
            </div>
          )}
          {provider.workspaceBinding &&
            (!sessionId || workspaceCreationOpen) && (
              <WorkspaceBindingCreator
                key={!sessionId ? 'new' : 'workspace'}
                provider={provider}
                workspaceCreationOpen={workspaceCreationOpen}
                onWorkspaceCreationOpenChange={onWorkspaceCreationOpenChange}
                onOpenLocalWorkspace={onOpenLocalWorkspace}
                daemonWorkspaces={daemonWorkspaces}
                onSelectDaemonWorkspace={onSelectDaemonWorkspace}
                creationOnly={Boolean(sessionId)}
                clientId={clientId}
                workspaceId={workspaceId}
                onSelectWorkspace={
                  !sessionId
                    ? (onSessionWorkspaceChange ?? onSelectWorkspace)
                    : undefined
                }
                interactive={interactive}
                creationSkills={creationSkills}
                onWorkspaceCreated={(id) => {
                  setWorkspaceRevision((current) => current + 1);
                  onWorkspaceCreated?.(id);
                }}
                onCreated={(createdId, createdWorkspaceId) => {
                  setListRevision((current) => current + 1);
                  onSelectSession(createdId, createdWorkspaceId);
                }}
                onAbandoned={() => setListRevision((current) => current + 1)}
                unconfirmed={
                  discardPendingHere
                    ? { text: pendingHere.text, input: pendingHere.input }
                    : undefined
                }
                onUnconfirmedRetry={
                  discardPendingHere ? retryMessage : undefined
                }
                onUnconfirmedDiscard={
                  discardPendingHere ? discardMessage : undefined
                }
                renderWelcomeHeader={renderWelcomeHeader}
                renderWelcomeFooter={renderWelcomeFooter}
                renderComposerFooter={CustomComposerFooter}
                alignManagedChatWithHost={alignManagedChatWithHost}
              />
            )}
          {latestSuccessfulTodos !== undefined &&
            latestSuccessfulTodos.length > 0 && (
              <section
                className="max-h-[35vh] shrink-0 overflow-y-auto rounded-md border px-3 py-2"
                aria-label={t('todo.title')}
                data-managed-todo-list
              >
                <div className="mb-2 text-sm font-medium">
                  {t('todo.title')}
                </div>
                <TodoFullList todos={latestSuccessfulTodos} numbered />
              </section>
            )}
          {sessionId && detail.olderCursor && (
            <p className="text-xs text-muted-foreground">
              {t('managed.todo.loadedWindow')}
            </p>
          )}
          {!sessionId && provider.workspaceBinding && pendingElsewhereBanner}
          {!(!sessionId && provider.workspaceBinding) && (
            <ToolDetailsContext.Provider value={loadToolDetails}>
              <ChatSurface
                controller={chatController}
                className="flex-1 min-h-0"
                transcriptClassName={shellStyles.content}
                transcriptProps={{
                  showRetryHint:
                    Boolean(pendingHere) && !busy && !compression.blocked,
                  onRetryClick: retryMessage,
                  tailContent: discardAction,
                  tailKey: 'managed-pending-discard',
                  onToolResultOpen:
                    summary?.capabilities.artifacts && provider.toolResults
                      ? openResult
                      : undefined,
                  activeTurnStartedAt: active ? summary?.admittedAt : undefined,
                  hideSessionTimeline: true,
                  welcomeHeader:
                    messages.length === 0 &&
                    !detail.loading &&
                    !summary?.failure
                      ? (() => {
                          // Best-effort mirror of App's welcomeHeaderProps:
                          // real workspace values, not literal placeholders.
                          // Managed surfaces have no absolute cwd, no daemon
                          // version and no hideTips flag — see
                          // WelcomeHeaderProps for the documented shape.
                          // App の welcomeHeaderProps をできる範囲で再現する。
                          // 固定のプレースホルダーではなく実際のワークスペースの値を使う。
                          // Managed には絶対パスの cwd、daemon のバージョン、hideTips
                          // フラグが無い。形は WelcomeHeaderProps の定義を参照。
                          // 【補足】下の JSX コメントの訳: 「通常経路で App が保っているのと同じ
                          // 組み合わせ。両方のスロットを提供するホストには両方が表示される。」
                          const welcomeProps = {
                            version: '',
                            cwd: summary?.workspace?.cwdRelative ?? '',
                            currentModel: displayedModel,
                            currentMode: summary?.approvalMode ?? '',
                          };
                          return (
                            <>
                              {renderWelcomeHeader ? (
                                renderWelcomeHeader(welcomeProps)
                              ) : (
                                <WelcomeHeader {...welcomeProps} />
                              )}
                              {/* Same pairing App keeps on the ordinary path:
                                  a host that supplies both slots gets both. */}
                              {renderWelcomeFooter?.(welcomeProps)}
                            </>
                          );
                        })()
                      : undefined,
                }}
                decisionClassName={home ? shellStyles.footer : 'shrink-0'}
                decisionTestId="managed-approval"
                // 【補足】承認/質問カードの上部: 応答待ちアクションの一覧（親セッション分と子エージェント分）を
                // ボタンで並べ、選択したものをカードに表示する。期限切れかどうかもここで示す。
                decisionHeader={
                  <>
                    <section
                      aria-label={t('managed.actions.title')}
                      className="mb-3 space-y-2"
                    >
                      <p className="text-sm font-medium">
                        {t('managed.actions.title')} ({approvals.actions.length}
                        )
                      </p>
                      <div className="flex max-h-48 flex-wrap gap-2 overflow-y-auto">
                        {approvals.actions.map((action) => {
                          const selected =
                            approvals.action !== undefined &&
                            managedActionKey(action) ===
                              managedActionKey(approvals.action);
                          return (
                            <Button
                              key={managedActionKey(action)}
                              type="button"
                              variant={selected ? 'secondary' : 'outline'}
                              aria-pressed={selected}
                              className="h-auto max-w-full flex-col items-start whitespace-normal text-left"
                              onClick={() => approvals.select(action)}
                            >
                              <span className="text-xs text-muted-foreground">
                                {action.sessionId === sessionId
                                  ? t('managed.actions.root')
                                  : t('managed.actions.child', {
                                      session: action.sessionId,
                                    })}{' '}
                                ·{' '}
                                {t(
                                  action.kind === 'question'
                                    ? 'managed.actions.question'
                                    : 'managed.actions.permission',
                                )}
                              </span>
                              <span>
                                {action.kind === 'question'
                                  ? action.questions[0]?.prompt
                                  : action.toolName}
                              </span>
                              <span className="text-xs text-muted-foreground">
                                {Date.now() >= action.expiresAt
                                  ? t('managed.actions.expired')
                                  : t('managed.actions.expires', {
                                      time: new Date(
                                        action.expiresAt,
                                      ).toLocaleString(),
                                    })}
                              </span>
                            </Button>
                          );
                        })}
                      </div>
                    </section>
                    {approvals.action?.sessionId !== sessionId && (
                      <p className="mb-2 text-sm font-medium">
                        {t('managed.actions.childSource')} ·{' '}
                        {approvals.action?.sessionId}
                      </p>
                    )}
                  </>
                }
                // 【補足】カードの下部: 期限切れ・回答サイズ超過・ツール引数を表示できない理由（プレビューの切り詰め等）を示す。
                decisionFooter={
                  <>
                    {actionExpired && (
                      <p
                        role="status"
                        className="mt-2 text-sm text-muted-foreground"
                      >
                        {t(
                          approvals.action?.kind === 'question'
                            ? 'managed.question.expired'
                            : 'managed.actions.expired',
                        )}
                      </p>
                    )}
                    {approvals.action?.kind === 'question' &&
                      questionTooLarge && (
                        <p
                          role="alert"
                          className="mt-2 text-sm text-destructive"
                        >
                          {t('managed.question.tooLarge')}
                        </p>
                      )}
                    {approvals.action?.kind !== 'question' &&
                      pendingApproval?.rawInput === undefined && (
                        <p
                          id={argumentsCaveatId}
                          role="status"
                          className="text-sm text-muted-foreground"
                        >
                          {approvals.action?.inputPreview
                            ? t(
                                approvals.action.inputPreview.truncated
                                  ? 'managed.approval.previewTruncated'
                                  : 'managed.approval.previewComplete',
                                {
                                  bytes:
                                    approvals.action.inputPreview.byteLength,
                                },
                              )
                            : t('managed.approval.argumentsUnavailable')}
                        </p>
                      )}
                  </>
                }
                approvalKey={
                  approvals.action && managedActionKey(approvals.action)
                }
                questionKey={
                  approvals.action && managedActionKey(approvals.action)
                }
                // 【補足】Plan モード終了（exit_plan_mode）の承認が現在のターンのものなら、承認後に使う承認モードを
                // カードへ渡す（計画を実行するモードをユーザーに見せるため）。
                planExecutionMode={
                  approvals.action?.sessionId === sessionId &&
                  approvals.action?.toolName === 'exit_plan_mode' &&
                  approvals.action.turnId === detail.summary?.activeTurnId
                    ? detail.summary?.approvalMode
                    : undefined
                }
                approvalDisabled={
                  approvals.respondForbidden ||
                  approvals.submitting ||
                  compression.blocked ||
                  actionExpired
                }
                approvalKeyboardActive={false}
                // 【補足】aria-describedby 用に、引数の注意書きと応答エラー通知の要素 ID を空白区切りで連結する
                // （該当なしなら undefined）。上で定義した argumentsCaveatId / answerNoticeId を参照。
                approvalExtraDescriptionId={
                  [
                    pendingApproval?.rawInput === undefined
                      ? argumentsCaveatId
                      : null,
                    answerNoticeShown ? answerNoticeId : null,
                  ]
                    .filter(Boolean)
                    .join(' ') || undefined
                }
                askUserFreeTextLabel={t('managed.question.other')}
                askUserInitialDraft={approvals.questionDraft}
                askUserOnDraftChange={(draft) => {
                  if (approvals.action?.kind === 'question') {
                    approvals.setQuestionDraft(approvals.action, draft);
                  }
                }}
                askUserSubmitDisabled={questionTooLarge}
                hideComposerWhenCardActive={false}
                onError={() => {
                  /* Managed surfaces render action and cancel errors in dedicated status lines. */
                  // Managed 画面では、アクションとキャンセルのエラーは専用のステータス行に表示する
                  // （そのため ChatSurface 側のエラー通知は何もしない）。
                }}
                // 【補足】入力欄の上に出すパネル群: 別セッションの未確定送信バナー、承認一覧の読込エラー、
                // 応答拒否/失敗の通知（再試行ボタン付き）、セッション進捗表示。
                panels={
                  <>
                    {pendingElsewhereBanner}
                    {approvals.loadError !== undefined && (
                      <div
                        role="alert"
                        className="flex items-center gap-2 text-sm text-destructive"
                      >
                        <span>
                          {t(
                            approvals.loaded
                              ? 'managed.approval.refreshFailed'
                              : 'managed.approval.loadFailed',
                          )}
                        </span>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={approvals.retry}
                        >
                          {t('managed.approval.retry')}
                        </Button>
                      </div>
                    )}
                    {/* `answerError` is only exposed for the Action on screen, so this
                        guard only bounds the latch: the reason describes a card, and
                        once the Session has none there is nothing left to explain. */}
                    {pendingApproval !== null && answerNoticeShown && (
                      <div className="flex items-center gap-2">
                        <p
                          id={answerNoticeId}
                          // The first refusal is news; the latch that keeps every
                          // later approval of this Session disabled only restates it,
                          // so it is a status line rather than a second alert.
                          // 最初の拒否は新しい情報なので alert。以降このセッションの承認を
                          // すべて無効に保つラッチはそれを繰り返すだけなので、2 度目の alert ではなく
                          // status 行にする（スクリーンリーダーが何度も割り込まないように）。
                          role={
                            approvals.answerError !== undefined
                              ? 'alert'
                              : 'status'
                          }
                          className="text-sm text-destructive"
                        >
                          {t(
                            approvals.respondForbidden
                              ? approvals.action?.kind === 'question'
                                ? 'managed.question.forbidden'
                                : 'managed.approval.forbidden'
                              : approvals.action?.kind === 'question'
                                ? 'managed.question.failed'
                                : 'managed.approval.failed',
                          )}
                        </p>
                        {approvals.respondForbidden && (
                          // The refusal came from the viewer's role row, which an
                          // operator can raise while the page stays open — unlike the
                          // load-error retry this renders without a `loadError`.
                          // この拒否は閲覧者のロール（権限）設定に由来し、ページを開いたまま
                          // 運用者が権限を引き上げられる。読み込みエラー時の再試行と違い、
                          // `loadError` が無くてもこのボタンを表示する。
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={approvals.retry}
                          >
                            {t('managed.approval.retry')}
                          </Button>
                        )}
                      </div>
                    )}
                    <div className={home ? shellStyles.footer : undefined}>
                      <ManagedSessionProgress
                        summary={summary}
                        submitting={
                          busy &&
                          Boolean(pending) &&
                          pending?.sessionId === sessionId
                        }
                        loading={detail.loading}
                      />
                    </div>
                  </>
                }
                composerVisible={composerVisible}
                composerContainerRef={composerContainerRef}
                composerClassName={`${shellStyles.footer} flex flex-col gap-2`}
                composerKey={`${provider.storageKey}:${sessionId ?? 'new'}`}
                composerRef={composerRef}
                composerScopeKey={`managed:${provider.storageKey}:${sessionId ?? 'new'}`}
                composerStatus={
                  fileReferences.error ? (
                    <p role="alert">{fileReferences.error}</p>
                  ) : undefined
                }
                // 【補足】スラッシュコマンド候補: スキル由来のコマンドに、利用可能なら /btw と /recap を追加する。
                commands={[
                  ...skills.commands,
                  ...(sideQueries.available('btw')
                    ? [
                        {
                          name: 'btw',
                          description:
                            language === 'zh-TW'
                              ? '私下繼續追問當前會話'
                              : language === 'zh-CN'
                                ? '私下继续追问当前会话'
                                : language === 'ru'
                                  ? 'Задать частный уточняющий вопрос'
                                  : 'Ask a private follow-up',
                          source: 'builtin-command',
                          displayCategory: 'system' as const,
                        },
                      ]
                    : []),
                  ...(sideQueries.available('recap')
                    ? [
                        {
                          name: 'recap',
                          description:
                            language === 'zh-TW'
                              ? '回顧已完成的對話'
                              : language === 'zh-CN'
                                ? '回顾已完成的对话'
                                : language === 'ru'
                                  ? 'Обзор завершённого разговора'
                                  : 'Recap the completed conversation',
                          source: 'builtin-command',
                          displayCategory: 'system' as const,
                        },
                      ]
                    : []),
                ]}
                workspaceFeaturesEnabled={false}
                visibleToolbarActions={
                  interactive
                    ? [
                        ...(summary?.capabilities.inputAttachments ||
                        referenceActions ||
                        summary?.planModeSupported ||
                        skills.supported
                          ? ['addMenu' as const]
                          : []),
                        ...(summary?.planModeSupported || summary?.planMode
                          ? ['plan' as const]
                          : []),
                        ...(summary?.approvalMode
                          ? ['approvalMode' as const]
                          : []),
                        ...(displayedModel ? ['model' as const] : []),
                        ...(sessionId ? ['contextUsage' as const] : []),
                      ]
                    : []
                }
                composerSubmitBlocked={pendingElsewhere}
                composerCancelEnabled={
                  home &&
                  cancellationEnabled &&
                  !busy &&
                  Boolean(
                    summary?.capabilities.canCancel && summary?.activeTurnId,
                  )
                }
                // 【補足】入力欄の送信は submit() に委譲する。false を返して入力欄側の即時クリアを止め、
                // 受理確定後に commit() でクリアさせる（未確定のまま入力が消えないようにするため）。
                onComposerSubmit={(value, images, files, commit, metadata) => {
                  void submit(value, commit, images, files, metadata);
                  return false;
                }}
                // 【補足】入力欄（Composer）への詳細 props。モデル選択・承認モード・Plan モードの各操作は、
                // 送信中・ターン実行中・未確定送信あり・他の変更処理中・圧縮中などでは無効化される
                // （サーバー側状態との競合を避けるため）。approvalRevision の不一致も、選択肢が古いとみなして無効化する。
                composerProps={{
                  sessionId: undefined,
                  isRunning:
                    home &&
                    Boolean(active || summary?.capabilities.canCancel) &&
                    (!hostSessionOnly ||
                      Boolean(
                        cancellationEnabled &&
                          summary?.capabilities.canCancel &&
                          summary.activeTurnId,
                      )),
                  disableLegacyHistoryFallback: true,
                  shellModeEnabled: false,
                  composerInput:
                    pending && pending.sessionId === sessionId
                      ? { text: pending.text }
                      : undefined,
                  composerInputVersion: 0,
                  onInputTextChange: setText,
                  btwEnabled: sideQueries.available('btw'),
                  skills: skills.skills,
                  onSkillsOpenChange: skills.supported
                    ? skills.onOpenChange
                    : undefined,
                  skillsLoading: skills.loading,
                  skillsLoadError: skills.error,
                  skillsLoaded: skills.loaded,
                  fileReferenceActions: referenceActions,
                  fileUploadTarget: fileReferences.uploadTarget,
                  persistFileReferences: true,
                  attachmentsEnabled:
                    attachmentCapability.current.enabled && !active,
                  currentModel: displayedModel,
                  modelPickerScope: {
                    sessionId,
                    workspaceId: sessionId
                      ? (sessionWorkspaceId ?? undefined)
                      : workspaceId,
                  },
                  availableModels: modelChange.options?.supported
                    ? modelChange.options.models.map((model) => ({
                        id: model.modelId,
                        label: model.label,
                      }))
                    : displayedModel
                      ? [{ id: displayedModel, label: displayedModel }]
                      : [],
                  modelControlsDisabled:
                    !interactive ||
                    !modelChange.supported ||
                    !modelChange.options?.supported ||
                    modelChange.busy ||
                    approvalChange.busy ||
                    modelChange.blocked ||
                    approvalChange.blocked ||
                    compression.blocked,
                  onSelectModel: modelChange.supported
                    ? (modelId) => {
                        if (
                          !interactive ||
                          approvalChange.isBlocked() ||
                          compression.isBlocked()
                        )
                          return;
                        void modelChange.submit(modelId);
                      }
                    : undefined,
                  tokenCount: contextUsageKnown ? modelContext!.inputTokens : 0,
                  contextWindow: contextUsageKnown
                    ? modelContext!.contextWindowSize
                    : 0,
                  contextUsageKnown,
                  contextUsageAlwaysVisible: Boolean(sessionId),
                  contextUsageControls: interactive
                    ? compression.controls
                    : undefined,
                  onOpenContextUsage: diagnosticsAvailable
                    ? () => openDiagnostics('context')
                    : undefined,
                  currentMode: summary?.approvalMode ?? '',
                  planMode: summary?.planMode === true,
                  planControlsDisabled:
                    !interactive ||
                    !approvalChange.supported ||
                    !approvalChange.options?.supported ||
                    approvalChange.optionsLoading ||
                    approvalChange.isBlocked() ||
                    compression.isBlocked() ||
                    busy ||
                    Boolean(active) ||
                    Boolean(pendingApproval) ||
                    Boolean(pending) ||
                    modelChange.isBlocked() ||
                    approvalChange.options.approvalRevision !==
                      (summary?.approvalRevision ?? 0),
                  onTogglePlan:
                    summary?.planModeSupported && summary.approvalMode
                      ? () => {
                          if (
                            !busy &&
                            !encoding.current &&
                            !active &&
                            !pendingApproval &&
                            !pendingRef.current &&
                            !modelChange.isBlocked() &&
                            !compression.isBlocked()
                          )
                            void approvalChange.submit(
                              summary.approvalMode!,
                              !summary.planMode,
                            );
                        }
                      : undefined,
                  // 【補足】承認モード選択肢。サーバーから一覧が取れなければ現在のモードだけを出す。
                  // liveSupported でない限り、ターン実行中や承認待ちの間はモード変更を受け付けない。
                  availableModes:
                    approvalChange.options?.availableApprovalModes ??
                    (summary?.approvalMode ? [summary.approvalMode] : []),
                  modeControlsDisabled:
                    !interactive ||
                    !approvalChange.supported ||
                    !approvalChange.options?.supported ||
                    approvalChange.optionsLoading ||
                    approvalChange.busy ||
                    approvalChange.blocked ||
                    compression.blocked ||
                    busy ||
                    ((Boolean(active) || Boolean(pendingApproval)) &&
                      !approvalChange.options.liveSupported) ||
                    summary?.phase === 'cancelling' ||
                    Boolean(pending) ||
                    modelChange.blocked ||
                    modelChange.busy ||
                    approvalChange.options.approvalRevision !==
                      (summary?.approvalRevision ?? 0),
                  onSelectMode: approvalChange.supported
                    ? (mode) => {
                        if (
                          !interactive ||
                          busy ||
                          encoding.current ||
                          pendingRef.current ||
                          ((active || pendingApproval) &&
                            !approvalChange.options?.liveSupported) ||
                          summary?.phase === 'cancelling' ||
                          modelChange.isBlocked() ||
                          compression.isBlocked()
                        )
                          return;
                        if (
                          mode === 'default' ||
                          mode === 'auto-edit' ||
                          mode === 'auto' ||
                          mode === 'yolo'
                        )
                          void approvalChange.submit(mode);
                      }
                    : undefined,
                  showChatWidthToggle: false,
                  isPreparing:
                    busy ||
                    fileReferences.busy ||
                    compression.blocked ||
                    modelChange.busy ||
                    approvalChange.busy,
                  dialogOpen: !interactive,
                  disabled: composerDisabled,
                  placeholderText: t(
                    alignManagedChatWithHost
                      ? (() => {
                          // Resolve exactly like the ordinary composer in App:
                          // the host override map wins per state, otherwise the
                          // localized default for that state. The default keeps
                          // the queue-support gate: without the user-messages
                          // API a running turn submits a fresh prompt, so it
                          // must not promise queueing.
                          // App の通常の入力欄とまったく同じ方法で決める。状態ごとにホストの
                          // 上書きマップを優先し、無ければその状態の多言語既定文言を使う。
                          // 既定文言ではキュー対応の判定を維持する。ユーザーメッセージ API が無いと
                          // 実行中ターンでの送信は新しいプロンプトになるため、「キューに入る」と
                          // 約束する文言を出してはならない。
                          const input = {
                            isPreparingPrompt: busy || restoreBusy,
                            isStreaming: Boolean(active),
                          };
                          const custom =
                            composerPlaceholders?.[
                              getComposerPlaceholderState(input)
                            ];
                          return custom?.trim()
                            ? custom
                            : active && !userMessages.supported
                              ? t('managed.prompt')
                              : t(getComposerPlaceholderKey(input));
                        })()
                      : active && userMessages.supported
                        ? 'managed.queue.placeholder'
                        : 'managed.prompt',
                  ),
                }}
                // 【補足】入力欄の下に出すフッター: ユーザーメッセージのキュー、コンテキスト圧縮・モデル変更・
                // 承認モード変更の進行状況とエラー、権限ルール編集ダイアログ、ホスト提供のカスタムフッター、キャンセルボタン。
                // 各エラーコードは i18n キーに変換して表示する（三項演算子の連鎖は if/else if と同じ意味）。
                composerFooter={
                  <>
                    {userMessages.snapshot && (
                      <ManagedUserMessageQueue
                        key={sessionId}
                        snapshot={userMessages.snapshot}
                        command={userMessages.command}
                      />
                    )}
                    {interactive && compression.blocked && (
                      <div
                        className="flex items-center gap-2 text-xs text-muted-foreground"
                        role="status"
                      >
                        <span>
                          {t(
                            compression.errorCode === 'recovery_blocked'
                              ? 'managed.compression.recoveryBlocked'
                              : compression.busy
                                ? 'contextUsage.compressing'
                                : 'managed.compression.unconfirmed',
                          )}
                        </span>
                        {!compression.busy && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={!provider.contextCompression}
                            onClick={() => void compression.confirm()}
                          >
                            {t('managed.compression.confirm')}
                          </Button>
                        )}
                      </div>
                    )}
                    {interactive &&
                      compression.errorCode &&
                      !compression.blocked && (
                        <p className="text-xs text-destructive" role="alert">
                          {t(
                            compression.errorCode === 'storage_unavailable'
                              ? 'managed.compression.storage'
                              : compression.errorCode ===
                                  'storage_update_failed'
                                ? 'managed.compression.storageUpdate'
                                : compression.errorCode ===
                                    'compaction_revision_conflict'
                                  ? 'managed.compression.conflict'
                                  : compression.errorCode ===
                                      'session_context_busy'
                                    ? 'managed.compression.busy'
                                    : 'contextUsage.compressFailed',
                          )}
                        </p>
                      )}
                    {interactive &&
                      (modelChange.busy ||
                        modelChange.optionsLoading ||
                        modelChange.optionsError) && (
                        <div
                          className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
                          role="status"
                        >
                          <span>
                            {t(
                              modelChange.busy
                                ? 'managed.model.changing'
                                : modelChange.optionsLoading
                                  ? 'managed.model.loading'
                                  : 'managed.model.optionsError',
                            )}
                          </span>
                          {modelChange.optionsError && !modelChange.blocked && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={modelChange.reloadOptions}
                            >
                              {t('managed.model.reload')}
                            </Button>
                          )}
                        </div>
                      )}
                    {interactive && modelChange.errorCode && (
                      <p className="text-xs text-destructive" role="alert">
                        {t(
                          modelChange.errorCode === 'model_selection_conflict'
                            ? 'managed.model.conflict'
                            : ['turn_active', 'session_context_busy'].includes(
                                  modelChange.errorCode,
                                )
                              ? 'managed.model.busy'
                              : 'managed.model.failed',
                        )}
                      </p>
                    )}
                    {interactive &&
                      approvalChange.options?.permissionRulesSupported && (
                        <ManagedPermissionRulesDialog
                          key={`permission-rules:${provider.storageKey}:${sessionId}`}
                          rules={approvalChange.options.permissionRules}
                          revision={approvalChange.options.approvalRevision}
                          busy={approvalChange.busy}
                          errorCode={approvalChange.errorCode}
                          disabled={
                            !approvalChange.options.supported ||
                            approvalChange.optionsLoading ||
                            approvalChange.isBlocked() ||
                            compression.isBlocked() ||
                            modelChange.isBlocked() ||
                            busy ||
                            Boolean(active) ||
                            Boolean(pendingApproval) ||
                            Boolean(pending) ||
                            approvalChange.options.approvalRevision !==
                              (summary?.approvalRevision ?? 0)
                          }
                          onSave={(rules) =>
                            summary?.approvalMode
                              ? approvalChange.submit(
                                  summary.approvalMode,
                                  undefined,
                                  rules,
                                )
                              : Promise.resolve(undefined)
                          }
                        />
                      )}
                    {interactive &&
                      (approvalChange.busy ||
                        approvalChange.blocked ||
                        approvalChange.optionsLoading ||
                        approvalChange.optionsError) && (
                        <div
                          className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
                          role="status"
                        >
                          <span>
                            {t(
                              approvalChange.busy
                                ? 'managed.approvalChange.changing'
                                : approvalChange.blocked
                                  ? 'managed.approvalChange.unconfirmed'
                                  : approvalChange.optionsLoading
                                    ? 'managed.approvalChange.loading'
                                    : 'managed.approvalChange.optionsError',
                            )}
                          </span>
                          {approvalChange.pending && (
                            <span>{approvalChange.pending.approvalMode}</span>
                          )}
                          {approvalChange.blocked && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={
                                approvalChange.busy || !provider.approvalChange
                              }
                              onClick={() => void approvalChange.confirm()}
                            >
                              {t('managed.approvalChange.confirm')}
                            </Button>
                          )}
                          {approvalChange.optionsError &&
                            !approvalChange.blocked && (
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={approvalChange.reloadOptions}
                              >
                                {t('managed.approvalChange.reload')}
                              </Button>
                            )}
                        </div>
                      )}
                    {interactive &&
                      approvalChange.errorCode &&
                      approvalChange.errorCode !== 'unconfirmed' && (
                        <p className="text-xs text-destructive" role="alert">
                          {t(
                            approvalChange.errorCode === 'storage_unavailable'
                              ? 'managed.approvalChange.storage'
                              : approvalChange.errorCode ===
                                  'approval_selection_conflict'
                                ? 'managed.approvalChange.conflict'
                                : [
                                      'turn_active',
                                      'session_context_busy',
                                    ].includes(approvalChange.errorCode)
                                  ? 'managed.approvalChange.busy'
                                  : 'managed.approvalChange.failed',
                          )}
                        </p>
                      )}
                    {CustomComposerFooter && (
                      <CustomComposerFooter
                        disabled={composerDisabled}
                        isRunning={Boolean(active)}
                        currentMode={summary?.approvalMode ?? 'default'}
                        currentModel={displayedModel ?? ''}
                        sessionName={summary?.title}
                      />
                    )}
                    {!CustomComposerFooter &&
                      !alignManagedChatWithHost &&
                      displayedModel &&
                      !modelChange.supported && (
                        <p className="text-xs text-muted-foreground">
                          {t('managed.modelFixed')}
                        </p>
                      )}
                    {!CustomComposerFooter &&
                      !alignManagedChatWithHost &&
                      summary?.approvalMode &&
                      !approvalChange.supported && (
                        <p className="text-xs text-muted-foreground">
                          {t('managed.approvalFixed')}
                        </p>
                      )}
                    {((!home && cancelButton) || Boolean(text.trim())) && (
                      <div className="flex items-center justify-end gap-2">
                        {(!home || Boolean(text.trim())) && cancelButton}
                      </div>
                    )}
                  </>
                }
                // 【補足】フッター右端のトークン使用量表示。refreshSignal（圧縮リビジョン・観測時刻・ターン ID・フェーズの連結）
                // が変わるたびに統計を取り直す。クリックで診断パネルの統計タブを開く。
                footerTrailing={
                  diagnosticsAvailable && currentSummary ? (
                    <ComposerUsageStats
                      key={`${provider.storageKey}:${clientId}`}
                      sessionId={currentSummary.sessionId}
                      loadStats={loadManagedUsageStats}
                      refreshSignal={`${currentSummary.compactionRevision}:${modelContext?.observedAt ?? ''}:${currentSummary.activeTurnId ?? ''}:${currentSummary.phase}`}
                      running={isManagedSessionRunning(currentSummary.phase)}
                      onOpen={() => openDiagnostics('statistics')}
                    />
                  ) : undefined
                }
              />
            </ToolDetailsContext.Provider>
          )}
          {!composerVisible && cancelButton && (
            <div className="flex shrink-0 justify-end">{cancelButton}</div>
          )}
          {interactive &&
            outputTarget &&
            outputTarget.sessionId === sessionId &&
            sessionId &&
            (!summary || summary.capabilities.artifacts) &&
            provider.toolResults && (
              <ManagedToolResultPanel
                key={`${sessionId}:${outputTarget.itemId ?? 'all'}`}
                reader={provider.toolResults}
                sessionId={sessionId}
                clientId={clientId}
                itemId={outputTarget.itemId}
                onClose={() => setOutputTarget(undefined)}
              />
            )}
          {interactive &&
            artifactLibraryWorkspace &&
            provider.workspaceArtifacts &&
            provider.toolResults && (
              <ManagedArtifactLibraryPage
                key={`${provider.storageKey}:${artifactLibraryWorkspace.workspaceId}`}
                library={provider.workspaceArtifacts}
                reader={provider.toolResults}
                workspaceId={artifactLibraryWorkspace.workspaceId}
                workspaceLabel={artifactLibraryWorkspace.label}
                clientId={clientId}
                sessions={lifecycleSummaries}
                onClose={() => setArtifactLibraryWorkspace(undefined)}
              />
            )}
        </section>
        {interactive && taskPanelOpen && sessionId && provider.tasks && (
          <ManagedTaskPanel
            key={`${provider.storageKey}:${sessionId}`}
            wide={wideTasks}
            tasks={tasks}
            waitingSessions={childApprovalSessions}
            onOpenChild={(child) =>
              setChildView({
                provider,
                clientId,
                root: sessionId,
                child,
                trigger: getShadowAwareActiveElement(pageRef.current),
              })
            }
            cancel={taskCancel}
            canCancel={
              summary?.capabilities.tasks === true && !!provider.tasks.cancel
            }
            reader={
              summary?.capabilities.artifacts === true
                ? provider.toolResults
                : undefined
            }
            clientId={clientId}
            sessionId={sessionId}
            onClose={() => setTaskPanelSession(undefined)}
            restoreFocus={() => {
              if (taskTriggerRef.current?.isConnected)
                taskTriggerRef.current.focus();
              else (sessionsNavRef.current ?? pageRef.current)?.focus();
            }}
          />
        )}
        {/* Keep the panel mounted while the user has it open, independent of
            transient dips: `interactive` goes false when a side panel opens and
            the summary is briefly absent during a reload. Unmounting here would
            send the release frame and SIGTERM the live PTY. The relay is the
            authority on loss (a non-retryable close renders the terminal-lost
            notice); genuine close unmounts via onClose and session change. */}
        {terminalOpen && sessionId && terminalId && provider.terminal && (
          <ManagedTerminalPanel
            key={`${provider.storageKey}:${sessionId}:${terminalId}`}
            terminal={provider.terminal}
            sessionId={sessionId}
            terminalId={terminalId}
            clientId={clientId}
            onClose={() => setTerminalSession(undefined)}
            restoreFocus={() => {
              if (terminalTriggerRef.current?.isConnected)
                terminalTriggerRef.current.focus();
              else (sessionsNavRef.current ?? pageRef.current)?.focus();
            }}
          />
        )}
        {provider.sideQueries && (
          <ManagedSideQueryPanel
            sideQueries={sideQueries}
            interactive={interactive}
          />
        )}
        {diagnosticsAvailable &&
          provider.diagnostics &&
          currentSummary &&
          diagnosticsOwner?.provider === provider &&
          diagnosticsOwner.clientId === clientId &&
          diagnosticsOwner.sessionId === sessionId && (
            <ManagedDiagnosticsPanel
              key={`${provider.storageKey}:${clientId}:${sessionId}`}
              provider={provider.diagnostics}
              sessionId={diagnosticsOwner.sessionId}
              clientId={clientId}
              running={isManagedSessionRunning(currentSummary.phase)}
              revision={`${currentSummary.compactionRevision}:${currentSummary.modelSelection?.revision}:${currentSummary.workspace?.contextRevision}:${currentSummary.phase}:${currentSummary.activeTurnId}`}
              initialTab={diagnosticsOwner.initialTab}
              onClose={() => setDiagnosticsOwner(undefined)}
              restoreFocus={() =>
                (diagnosticsOwner.trigger?.isConnected
                  ? diagnosticsOwner.trigger
                  : diagnosticsTriggerRef.current
                )?.focus()
              }
              onOpenChild={(child) => {
                setDiagnosticsOwner(undefined);
                setChildView({
                  provider,
                  clientId,
                  root: diagnosticsOwner.sessionId,
                  child,
                  trigger: diagnosticsOwner.trigger?.isConnected
                    ? diagnosticsOwner.trigger
                    : diagnosticsTriggerRef.current,
                });
              }}
            />
          )}
        {childView &&
          childView.provider === provider &&
          childView.clientId === clientId &&
          childView.root === sessionId && (
            <ManagedChildSessionView
              key={`${provider.storageKey}:${sessionId}:${childView.child}`}
              provider={provider}
              clientId={clientId}
              sessionId={childView.child}
              onClose={() => setChildView(undefined)}
              restoreFocus={() => {
                if (
                  childView.trigger instanceof HTMLElement &&
                  childView.trigger.isConnected
                )
                  childView.trigger.focus();
                else taskTriggerRef.current?.focus();
              }}
            />
          )}
      </div>
    </div>
  );
}
