// 【補足】このファイルの役割: Web Shell の「MCP サーバー管理」画面（McpManagerPage）。
// MCP（Model Context Protocol: LLM に外部ツール/リソースを提供する仕組み）サーバーについて、
// 一覧表示・検索/絞り込み・詳細（ツール/リソース）表示・追加/編集/削除・有効化/無効化・再接続・
// OAuth 認証などを、デーモン（qwen serve）の API を通して行う。
// - データ取得/操作は daemon-react-sdk の useMcp()（実体は client/daemon/workspace/hooks/useDaemonMcp.ts）経由。
// - 呼び出し元: client/App.tsx（単独ページ表示）と components/plugins/PluginManagerPage.tsx（埋め込み表示: embedded）。
// - 表示部品は ./McpDetails.tsx。マネージド環境向けの別実装は ../managed/ManagedMcpManagerPage.tsx。
// 画面は「サーバー一覧 → サーバー詳細（概要/ツール/リソースのタブ）→ ツール/リソース詳細」の 3 階層。
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  AlertCircleIcon,
  ArrowLeftIcon,
  DatabaseIcon,
  EllipsisVerticalIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  ServerIcon,
  Trash2Icon,
  WrenchIcon,
} from 'lucide-react';
import type {
  DaemonWorkspaceActions,
  DaemonWorkspaceMcpResourcesStatus,
  DaemonWorkspaceMcpServerStatus,
  DaemonWorkspaceMcpToolsStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useMcp } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { extractErrorDetail } from '../../utils/errorDetail';
import { isAcpChildCapacityError } from '../../daemon/session/httpErrors.js';
import styles from './McpManagerPage.module.css';
import type { SerializedMcpStatusMessage } from '../messages/McpStatusMessage';
import { Alert, AlertDescription, AlertTitle } from '../ui/alert';
import {
  ManagementNotice,
  type ManagementNoticeTone,
} from '../ui/management-notice';
import { Badge } from '../ui/badge';
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '../ui/breadcrumb';
import { Button } from '../ui/button';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '../ui/card';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '../ui/empty';
import { Input } from '../ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { Spinner } from '../ui/spinner';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs';
import { ToggleGroup, ToggleGroupItem } from '../ui/toggle-group';
import { Textarea } from '../ui/textarea';
import type { EmbeddedManagerPage } from '../plugins/manager-page';
import {
  McpDetailField as DetailField,
  McpToolDetail,
  McpResourceDetail,
  McpServerCard,
} from './McpDetails';

// 【補足】型エイリアス群。
// - McpStatus: loadMcpStatus() が返す Promise の中身の型。Awaited<ReturnType<...>> で
//   「関数の戻り値型の Promise を剥がした型」を取り出している（Java には無い型レベル演算）。
// - T: i18n の翻訳関数 t の型。ヘルパー関数に t を渡すために使う。
// - SourceFilter / McpSettingsScope: 文字列リテラルのユニオン型（Java の enum に近い役割）。
// - DEFAULT_MCP_SERVER_CONFIG: 追加ダイアログの初期 JSON（stdio 型サーバーの雛形）。
// - McpServerAction: サーバーに対して実行できる操作（メニュー項目）の ID と表示ラベル。
type McpStatus = Awaited<ReturnType<DaemonWorkspaceActions['loadMcpStatus']>>;
type T = ReturnType<typeof useI18n>['t'];
type SourceFilter = 'all' | 'user' | 'workspace' | 'extension';
type McpSettingsScope = 'user' | 'workspace';
const DEFAULT_MCP_SERVER_CONFIG = '{\n  "command": "",\n  "args": []\n}';
type McpServerAction = {
  id:
    | 'edit'
    | 'approve'
    | 'reconnect'
    | 'enable'
    | 'disable'
    | 'authenticate'
    | 'clear-auth'
    | 'remove';
  label: string;
};

// 【補足】props の意味:
// - message: チャット内の MCP ステータスメッセージ（../messages/McpStatusMessage）から開いた場合の初期データ。
// - onClose: 単独表示時の「戻る」。embedded: プラグイン管理画面に埋め込まれた場合のナビゲーション連携。
// - workspaceCwd: 対象ワークスペースのディレクトリ。未指定なら現在のワークスペース。
// - workspaceControl: 埋め込み時にパンくずの右側へ表示する任意の UI（ワークスペース切替など）。
interface McpManagerPageProps {
  message?: SerializedMcpStatusMessage;
  onClose: () => void;
  embedded?: EmbeddedManagerPage;
  workspaceCwd?: string;
  workspaceControl?: ReactNode;
}

// 【補足】サーバー設定がどこ由来か（ユーザー設定 / ワークスペース設定 / 拡張機能 / プロジェクトの .mcp.json）を判定する。
// 新しいデーモンは configOrigin を返すが、古いデーモンは source / removable しか返さないため、
// それらから推定するフォールバック（後方互換）になっている。
// `(server as { source?: string })` は、型定義上は狭い source 型を、古い値（'project' 等）も見られるよう緩めて読むためのキャスト。
function configOriginValue(
  server: DaemonWorkspaceMcpServerStatus,
): DaemonWorkspaceMcpServerStatus['configOrigin'] {
  if (server.configOrigin) return server.configOrigin;
  if (server.extensionName || server.source === 'extension') return 'extension';
  const legacySource = (server as { source?: string }).source;
  if (legacySource === 'project' && server.removable === false) {
    return 'project_mcp_json';
  }
  if (legacySource === 'workspace' || legacySource === 'project') {
    return 'workspace_settings';
  }
  return server.removable ? 'user_settings' : undefined;
}

// 【補足】一覧の「ソース」絞り込み（ユーザー/ワークスペース/拡張機能）用の分類。
function sourceValue(server: DaemonWorkspaceMcpServerStatus): SourceFilter {
  const origin = configOriginValue(server);
  if (origin === 'workspace_settings') return 'workspace';
  if (origin === 'extension') return 'extension';
  return 'user';
}

// 【補足】設定の書き込み/削除先スコープ。ユーザー設定由来なら 'user'、それ以外は 'workspace'。
function configScopeForServer(
  server: DaemonWorkspaceMcpServerStatus,
): McpSettingsScope {
  return configOriginValue(server) === 'user_settings' ? 'user' : 'workspace';
}

// 【補足】この画面で扱う（表示する）サーバーかどうか。拡張機能・ワークスペース設定・ユーザー設定由来のみ表示し、
// プロジェクトの .mcp.json 由来などの由来不明なものは対象外にする。
function isManagedServerVisible(
  server: DaemonWorkspaceMcpServerStatus,
): boolean {
  const origin = configOriginValue(server);
  return (
    origin === 'extension' ||
    origin === 'workspace_settings' ||
    origin === 'user_settings'
  );
}

function sourceLabel(server: DaemonWorkspaceMcpServerStatus, t: T): string {
  const source = sourceValue(server);
  return source === 'workspace'
    ? t('mcp.source.workspace')
    : source === 'extension'
      ? t('mcp.source.extension')
      : t('mcp.source.user');
}

// 【補足】サーバーの状態表示ラベル。上から順に優先度が高い:
// 無効化 → 承認待ち → 承認拒否 → 認証中 → 認証失敗 → 要認証 → 接続済み → 接続中 → 切断。
function statusLabel(server: DaemonWorkspaceMcpServerStatus, t: T): string {
  if (server.disabled) return t('mcp.status.disabled');
  if (server.approvalState === 'pending') {
    return t('mcp.status.needsApproval');
  }
  if (server.approvalState === 'rejected') {
    return t('mcp.status.rejected');
  }
  if (server.authenticationState === 'pending') {
    return t('mcp.status.authenticating');
  }
  if (server.authenticationState === 'failed') {
    return t('mcp.status.authenticationFailed');
  }
  if (server.requiresAuth && server.authenticationState !== 'succeeded') {
    return t('mcp.status.needsAuthentication');
  }
  if (server.mcpStatus === 'connected') return t('mcp.status.connected');
  if (server.mcpStatus === 'connecting') return t('mcp.status.connecting');
  return t('mcp.status.disconnectedTitle');
}

// 【補足】完全に正常（有効・承認不要・認証 OK・接続済み）な場合だけ「接続済み」用の CSS クラスを付ける。
function statusBadgeClass(server: DaemonWorkspaceMcpServerStatus): string {
  return !server.disabled &&
    !server.approvalState &&
    server.authenticationState !== 'pending' &&
    server.authenticationState !== 'failed' &&
    (!server.requiresAuth || server.authenticationState === 'succeeded') &&
    server.mcpStatus === 'connected'
    ? styles.connectedBadge
    : '';
}

// 【補足】サーバーの接続先を 1 行の文字列にする。トランスポート別:
// httpUrl → Streamable HTTP、url → SSE、command → 標準入出力（stdio）で子プロセス起動。
function formatServerCommand(
  server: DaemonWorkspaceMcpServerStatus,
  t: T,
): string {
  const config = server.config;
  if (config?.httpUrl) return `${config.httpUrl} (http)`;
  if (config?.url) return `${config.url} (sse)`;
  if (config?.command) {
    return `${config.command} ${config.args?.join(' ') ?? ''} (stdio)`.trim();
  }
  return server.transport ? `(${server.transport})` : t('mcp.status.unknown');
}

// 【補足】サーバー状態から、操作メニューに出すアクション一覧を組み立てる。
// - edit: ユーザー/ワークスペース設定由来のみ（拡張機能由来は設定を直接編集できない）。
// - reconnect: 有効・承認済み・認証不要で、切断中のとき。
// - approve: 承認待ちのとき（ワークスペースの MCP サーバーは信頼確認が要る）。
// - enable/disable: 拡張機能由来は「無効化済みを有効化」のみ可能。
// - authenticate / clear-auth: OAuth 認証が関係する状態のとき。トークン保持済みなら再認証・認証解除を出す。
// - remove: removable なサーバーのみ。
function serverActions(
  server: DaemonWorkspaceMcpServerStatus,
  t: T,
): McpServerAction[] {
  const actions: McpServerAction[] = [];
  const awaitingApproval = Boolean(server.approvalState);
  const origin = configOriginValue(server);
  if (origin === 'user_settings' || origin === 'workspace_settings') {
    actions.push({ id: 'edit', label: t('mcp.action.edit') });
  }
  if (
    !server.disabled &&
    !awaitingApproval &&
    !server.requiresAuth &&
    server.mcpStatus === 'disconnected'
  ) {
    actions.push({ id: 'reconnect', label: t('mcp.action.reconnect') });
  }
  if (!server.disabled && awaitingApproval) {
    actions.push({ id: 'approve', label: t('mcp.action.approve') });
  }
  if (origin !== 'extension' || server.disabled) {
    actions.push({
      id: server.disabled ? 'enable' : 'disable',
      label: server.disabled ? t('mcp.action.enable') : t('mcp.action.disable'),
    });
  }
  if (
    !server.disabled &&
    !awaitingApproval &&
    (server.mcpStatus !== 'disconnected' || server.requiresAuth)
  ) {
    actions.push({
      id: 'authenticate',
      label: server.hasOAuthTokens
        ? t('mcp.action.reauth')
        : t('mcp.action.auth'),
    });
    if (server.hasOAuthTokens) {
      actions.push({ id: 'clear-auth', label: t('mcp.action.clearAuth') });
    }
  }
  if ((server as { removable?: boolean }).removable) {
    actions.push({ id: 'remove', label: t('mcp.action.remove') });
  }
  return actions;
}

// 【補足】OAuth 認証の進行状況表示用の複数行テキストを作る（空の detail は filter(Boolean) で除外）。
function oauthMessage(serverName: string, t: T, detail?: string): string {
  return [
    `${t('mcp.oauth.server')}: ${serverName}`,
    t('mcp.oauth.starting', { name: serverName }),
    detail,
  ]
    .filter(Boolean)
    .join('\n');
}

// 【補足】文字列が http/https の URL かを判定する。不正な URL では new URL() が例外を投げるので false を返す。
function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

// 【補足】画面本体。React の関数コンポーネントで、状態は useState、副作用は useEffect、
// 安定した関数参照は useCallback、派生値は useMemo で管理する（Java の Swing 等とは異なり、
// 状態が変わるたびに関数全体が再実行されて画面を作り直す宣言的 UI）。
export function McpManagerPage({
  message,
  onClose,
  embedded,
  workspaceCwd,
  workspaceControl,
}: McpManagerPageProps) {
  const { t } = useI18n();
  const openExternalLink = useExternalLinkOpener();
  // 【補足】autoLoad: false なので自動取得はせず、下の初期化 useEffect でランタイム起動と探索完了待ちを明示的に行う。
  const mcp = useMcp({ autoLoad: false, workspaceCwd });
  // 【補足】チャットメッセージ由来の初期データは、対象ワークスペースが一致する場合だけ使う（別ワークスペースのデータを誤表示しないため）。
  const initialMessage =
    message && (!workspaceCwd || message.status.workspaceCwd === workspaceCwd)
      ? message
      : undefined;
  const [status, setStatus] = useState<McpStatus>(() =>
    initialMessage
      ? initialMessage.status
      : {
          v: 1,
          workspaceCwd: workspaceCwd ?? '',
          initialized: false,
          discoveryState: 'not_started',
          servers: [],
        },
  );
  // 【補足】サーバー名 → ツール一覧 / リソース一覧 のキャッシュ。詳細画面を開いたときに loadServerData で埋める。
  const [toolsByServer, setToolsByServer] = useState<
    Record<string, DaemonWorkspaceMcpToolsStatus>
  >(initialMessage?.toolsByServer ?? {});
  const [resourcesByServer, setResourcesByServer] = useState<
    Record<string, DaemonWorkspaceMcpResourcesStatus>
  >(initialMessage?.resourcesByServer ?? {});
  const [selectedServerName, setSelectedServerName] = useState<string | null>(
    null,
  );
  const [selectedToolName, setSelectedToolName] = useState<string | null>(null);
  const [selectedResourceUri, setSelectedResourceUri] = useState<string | null>(
    null,
  );
  const [selectedServerTab, setSelectedServerTab] = useState('overview');
  const [query, setQuery] = useState('');
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
  // 【補足】busyServer: 何らかの操作を実行中のサーバー名。非 null の間は他の操作やページ移動を禁止する（二重実行防止）。
  const [busyServer, setBusyServer] = useState<string | null>(null);
  const [initializing, setInitializing] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [addDialogOpen, setAddDialogOpen] = useState(false);
  const [editingServer, setEditingServer] =
    useState<DaemonWorkspaceMcpServerStatus | null>(null);
  const [serverName, setServerName] = useState('');
  const [serverDescription, setServerDescription] = useState('');
  const [serverScope, setServerScope] = useState<McpSettingsScope>('workspace');
  const [serverConfig, setServerConfig] = useState(DEFAULT_MCP_SERVER_CONFIG);
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const [serverToRemove, setServerToRemove] =
    useState<DaemonWorkspaceMcpServerStatus | null>(null);
  // 【補足】notice: 画面上部に出す通知（エラー/成功/進行中/情報）。serverName があれば詳細画面側にだけ出す。
  // authUrl は OAuth 認証用にブラウザで開く URL。
  const [notice, setNotice] = useState<{
    serverName?: string;
    text: string;
    error?: boolean;
    success?: boolean;
    progress?: boolean;
    authUrl?: string;
  } | null>(null);
  const noticeTone: ManagementNoticeTone = notice?.error
    ? 'error'
    : notice?.success
      ? 'success'
      : notice?.progress
        ? 'progress'
        : 'info';
  const [loadErrorsByServer, setLoadErrorsByServer] = useState<
    Record<string, { tools?: string; resources?: string }>
  >({});
  // 【補足】useRef は再描画をまたいで値を保持する入れ物（変更しても再描画されない）。
  // hasInitializedDiscovery: 初期化処理を 1 回だけにするフラグ（React の StrictMode で effect が 2 回走っても重複しない）。
  // mountedRef: アンマウント後に非同期処理が state を更新しないためのフラグ。
  const hasInitializedDiscovery = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 【補足】ポーリング間隔（1.5 秒）だけ待ち、その時点でまだマウントされているかを返す。
  // false が返ったら呼び出し側はポーリングを打ち切る。
  const waitForPoll = useCallback(async () => {
    await new Promise((resolve) => window.setTimeout(resolve, 1_500));
    return mountedRef.current;
  }, []);

  // 【補足】ワークスペースのランタイム（エージェント実行プロセス）が稼働中で、MCP 機能が ready かを確認する。
  // runtimeEpoch はランタイムの世代番号（再起動ごとに増える）。MCP 機能の世代が現在のランタイムと一致するときだけ
  // 状態を返し、そうでなければ undefined（まだ準備中）を返す。MCP 機能が error なら例外を投げる。
  const loadReadyRuntime = useCallback(async () => {
    const runtimeStatus = await mcp.runtimeStatus();
    const capability = runtimeStatus.capabilities?.mcp;
    if (capability?.state === 'error') {
      throw new Error(capability.error?.message ?? t('mcp.discovery.timeout'));
    }
    return runtimeStatus.runtimeLive &&
      capability?.state === 'ready' &&
      capability.runtimeEpoch === runtimeStatus.runtimeEpoch
      ? runtimeStatus
      : undefined;
  }, [mcp, t]);

  // 【補足】準備済みランタイムから MCP 状態を再取得する。キャッシュ（source: 'cache'）や古い世代の結果は捨てて
  // undefined を返す（古いランタイムの情報を表示しないため）。
  const loadCurrentStatus = useCallback(async (): Promise<
    McpStatus | undefined
  > => {
    const runtimeStatus = await loadReadyRuntime();
    if (!runtimeStatus) return undefined;
    const nextStatus = await mcp.reload();
    return nextStatus?.source === 'live' &&
      nextStatus.runtimeEpoch === runtimeStatus.runtimeEpoch
      ? nextStatus
      : undefined;
  }, [loadReadyRuntime, mcp]);

  // 【補足】MCP サーバー探索（discovery: 各サーバーへ接続してツール一覧を取得する処理）の完了をポーリングで待つ。
  // 最大 81 回 × 1.5 秒 ≒ 約 2 分。戻り値: 完了（またはサーバー 0 件）なら true、エラー/タイムアウト/アンマウントなら false。
  // - showProgress: 途中経過やエラーを notice に表示するか。
  // - deferStatus: true なら探索完了まで status を更新しない（削除直後などに中途半端な一覧を見せないため）。
  // 【補足】探索中にサーバー一覧が一時的に空で返ってきた場合は、直前の一覧を保持してちらつきを防いでいる。
  const observeDiscovery = useCallback(
    async (showProgress = true, deferStatus = false): Promise<boolean> => {
      for (let attempt = 0; attempt < 81; attempt += 1) {
        const nextStatus = await loadCurrentStatus();
        if (!mountedRef.current) return false;
        if (!nextStatus) {
          if (!(await waitForPoll())) return false;
          continue;
        }
        if (!deferStatus || nextStatus.discoveryState === 'completed') {
          setStatus((current) =>
            showProgress &&
            nextStatus.servers.length === 0 &&
            current.servers.length > 0
              ? { ...nextStatus, servers: current.servers }
              : nextStatus,
          );
        }
        if (nextStatus.errors?.length) {
          if (showProgress) {
            setNotice({
              text: nextStatus.errors
                .map((error) => error.error || error.hint || error.kind)
                .join('\n'),
              error: true,
            });
          }
          return false;
        }
        if (nextStatus.discoveryState === 'completed') {
          if (showProgress) setNotice(null);
          return true;
        }
        if (
          nextStatus.initialized &&
          nextStatus.discoveryState === 'not_started' &&
          nextStatus.servers.length === 0
        ) {
          if (deferStatus) setStatus(nextStatus);
          if (showProgress) setNotice({ text: t('mcp.discovery.empty') });
          return true;
        }
        if (!(await waitForPoll())) return false;
      }
      if (showProgress) {
        setNotice({ text: t('mcp.discovery.timeout'), error: true });
      }
      return false;
    },
    [loadCurrentStatus, t, waitForPoll],
  );

  // 【補足】初回マウント時の初期化:
  // 1. チャット由来の初期データが live・探索完了で、現在のランタイム世代と一致するなら、それをそのまま使って終了。
  // 2. そうでなければ ensureRuntime() でランタイムを起動（または起動済みを確認）し、observeDiscovery で探索完了を待つ。
  // エラー時は、子プロセス数の上限超過（ACP child capacity）なら専用メッセージ、それ以外はエラー詳細を表示する。
  // `void (async () => {...})()` は、useEffect の中で async 処理を「投げっぱなし」で起動する定型句。
  useEffect(() => {
    if (hasInitializedDiscovery.current) return;
    hasInitializedDiscovery.current = true;
    setInitializing(true);
    void (async () => {
      if (
        initialMessage?.status.source === 'live' &&
        initialMessage.status.runtimeEpoch !== undefined &&
        initialMessage.status.discoveryState === 'completed'
      ) {
        const runtimeStatus = await loadReadyRuntime();
        if (
          runtimeStatus?.runtimeEpoch === initialMessage.status.runtimeEpoch
        ) {
          return;
        }
      }
      await mcp.ensureRuntime();
      if (mountedRef.current) await observeDiscovery();
    })()
      .catch((error: unknown) => {
        if (mountedRef.current) {
          setNotice({
            text: isAcpChildCapacityError(error)
              ? t('daemon.capacity.exhausted')
              : extractErrorDetail(error),
            error: true,
          });
        }
      })
      .finally(() => {
        if (mountedRef.current) setInitializing(false);
      });
  }, [initialMessage, loadReadyRuntime, mcp, observeDiscovery, t]);

  // 【補足】ここから派生値: 表示対象サーバー、選択中のサーバー/ツール/リソース。
  // `?? null` / `?? []` で「見つからない」場合の既定値をそろえている。
  const servers = useMemo(
    () => (status.servers ?? []).filter(isManagedServerVisible),
    [status.servers],
  );
  const selectedServer =
    servers.find((server) => server.name === selectedServerName) ?? null;
  const selectedTools = selectedServer
    ? (toolsByServer[selectedServer.name]?.tools ?? [])
    : [];
  const selectedResources = selectedServer
    ? (resourcesByServer[selectedServer.name]?.resources ?? [])
    : [];
  const selectedTool =
    selectedTools.find((tool) => tool.name === selectedToolName) ?? null;
  const selectedResource =
    selectedResources.find(
      (resource) => resource.uri === selectedResourceUri,
    ) ?? null;

  // 【補足】埋め込み表示時、詳細画面を開いているかを親（PluginManagerPage）へ通知する。
  useEffect(() => {
    embedded?.onDetailChange(Boolean(selectedServer));
  }, [embedded, selectedServer]);

  // 【補足】検索語（名前・説明・拡張機能名の部分一致、大文字小文字無視）とソース絞り込みを適用した一覧。
  const filteredServers = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    return servers.filter((server) => {
      const matchesSource =
        sourceFilter === 'all' || sourceValue(server) === sourceFilter;
      const matchesQuery =
        !normalized ||
        server.name.toLowerCase().includes(normalized) ||
        server.description?.toLowerCase().includes(normalized) ||
        server.extensionName?.toLowerCase().includes(normalized);
      return matchesSource && Boolean(matchesQuery);
    });
  }, [query, servers, sourceFilter]);

  // 【補足】選択したサーバーのツール一覧とリソース一覧を並行取得する。
  // Promise.allSettled は全 Promise の成否をまとめて待つ（1 つ失敗しても他の結果を使える）。
  // - 成功: キャッシュに保存し、そのサーバーのエラーをクリア。
  // - 失敗: エラー文言を loadErrorsByServer に記録（詳細画面のタブ内に表示される）。
  // - リソース数 0 のサーバーはリソース取得を省略し、古いキャッシュを削除する。
  // - ランタイム世代が途中で変わっていたら（再起動された等）例外にして古いデータを採用しない。
  // 最後に失敗が 1 件でもあれば AggregateError（複数エラーを束ねる標準の例外）を投げる。
  const loadServerData = useCallback(
    async (server: DaemonWorkspaceMcpServerStatus) => {
      const runtimeStatus = await loadReadyRuntime();
      if (!runtimeStatus) throw new Error(t('mcp.discovery.timeout'));
      const failures: unknown[] = [];
      const [toolsResult, resourcesResult] = await Promise.allSettled([
        mcp.loadTools(server.name),
        server.resourceCount
          ? mcp.loadResources(server.name)
          : Promise.resolve(null),
      ]);
      if (toolsResult.status === 'fulfilled') {
        if (toolsResult.value.runtimeEpoch !== runtimeStatus.runtimeEpoch) {
          throw new Error(t('mcp.discovery.timeout'));
        }
        setToolsByServer((current) => ({
          ...current,
          [server.name]: toolsResult.value,
        }));
        setLoadErrorsByServer((current) => ({
          ...current,
          [server.name]: { ...current[server.name], tools: undefined },
        }));
      } else {
        failures.push(toolsResult.reason);
        const error = extractErrorDetail(toolsResult.reason);
        setLoadErrorsByServer((current) => ({
          ...current,
          [server.name]: { ...current[server.name], tools: error },
        }));
      }
      if (
        resourcesResult.status === 'fulfilled' &&
        resourcesResult.value !== null
      ) {
        const resources = resourcesResult.value;
        if (resources.runtimeEpoch !== runtimeStatus.runtimeEpoch) {
          throw new Error(t('mcp.discovery.timeout'));
        }
        setResourcesByServer((current) => ({
          ...current,
          [server.name]: resources,
        }));
        setLoadErrorsByServer((current) => ({
          ...current,
          [server.name]: { ...current[server.name], resources: undefined },
        }));
      } else if (resourcesResult.status === 'rejected') {
        failures.push(resourcesResult.reason);
        const error = extractErrorDetail(resourcesResult.reason);
        setLoadErrorsByServer((current) => ({
          ...current,
          [server.name]: { ...current[server.name], resources: error },
        }));
      } else {
        setResourcesByServer((current) => {
          if (!(server.name in current)) return current;
          const next = { ...current };
          delete next[server.name];
          return next;
        });
        setLoadErrorsByServer((current) => ({
          ...current,
          [server.name]: { ...current[server.name], resources: undefined },
        }));
      }
      if (failures.length > 0) {
        throw new AggregateError(
          failures,
          `${server.name}: ${failures.map(extractErrorDetail).join('; ')}`,
        );
      }
    },
    [loadReadyRuntime, mcp, t],
  );

  // 【補足】一覧の「更新」ボタン。ランタイムを確保し、探索完了を待ち直す。多重実行は refreshing で防ぐ。
  const refreshAll = useCallback(async () => {
    if (refreshing) return;
    setRefreshing(true);
    setNotice(null);
    try {
      await mcp.ensureRuntime();
      if (!(await observeDiscovery(false))) {
        throw new Error(t('mcp.discovery.timeout'));
      }
    } catch (error) {
      setNotice({
        text: isAcpChildCapacityError(error)
          ? t('daemon.capacity.exhausted')
          : extractErrorDetail(error),
        error: true,
      });
    } finally {
      setRefreshing(false);
    }
  }, [mcp, observeDiscovery, refreshing, t]);

  // 【補足】追加/編集ダイアログの保存処理:
  // 1. 名前必須チェック、設定 JSON をパースしてオブジェクトであることを確認（配列や null は不可）。
  // 2. 説明欄が入力されていれば config.description として合成する。
  // 3. mcp.setConfigServer(名前, スコープ, 設定) で設定ファイルへ書き込む。
  // 4. activation が 'deferred'（反映が後回し）でなければ探索完了を待ち、ランタイムに反映されたかで成功/警告を出し分ける。
  // `...(cond ? { x } : {})` は条件付きでプロパティを足すスプレッド構文の定型句。
  const addServer = useCallback(async () => {
    const name = serverName.trim();
    const editing = editingServer !== null;
    if (!name) {
      setAddError(t('mcp.add.nameRequired'));
      return;
    }
    let config: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(serverConfig);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(t('mcp.add.configInvalid'));
      }
      const description = serverDescription.trim();
      config = {
        ...(parsed as Record<string, unknown>),
        ...(description ? { description } : {}),
      };
    } catch (error) {
      setAddError(
        isAcpChildCapacityError(error)
          ? t('daemon.capacity.exhausted')
          : extractErrorDetail(error),
      );
      return;
    }
    setAddError(null);
    setAdding(true);
    try {
      const result = await mcp.setConfigServer(name, serverScope, config);
      setNotice(null);
      const runtimeUpdated =
        result.activation !== 'deferred' &&
        (await observeDiscovery(false).catch(() => false));
      setNotice({
        ...(editing ? { serverName: name } : {}),
        text: runtimeUpdated
          ? t(editing ? 'mcp.edit.done' : 'mcp.add.done', { name })
          : t('mcp.runtime.notUpdated'),
        error: !runtimeUpdated,
        success: runtimeUpdated,
      });
      setAddDialogOpen(false);
      setEditingServer(null);
      setServerName('');
      setServerDescription('');
      setServerConfig(DEFAULT_MCP_SERVER_CONFIG);
    } catch (error) {
      setAddError(
        isAcpChildCapacityError(error)
          ? t('daemon.capacity.exhausted')
          : extractErrorDetail(error),
      );
    } finally {
      setAdding(false);
    }
  }, [
    mcp,
    editingServer,
    serverConfig,
    serverDescription,
    serverName,
    serverScope,
    observeDiscovery,
    t,
  ]);

  // 【補足】削除確認ダイアログで確定したサーバーを設定から削除する。
  // 削除後は deferStatus=true で探索完了まで一覧を更新せず、反映できたら一覧画面へ戻る。
  const removeServer = useCallback(async () => {
    if (!serverToRemove) return;
    setBusyServer(serverToRemove.name);
    try {
      const scope: McpSettingsScope = configScopeForServer(serverToRemove);
      const result = await mcp.removeConfigServer(serverToRemove.name, scope);
      setServerToRemove(null);
      setNotice({
        serverName: serverToRemove.name,
        text: t('mcp.action.running', { action: t('mcp.action.remove') }),
        progress: true,
      });
      const runtimeUpdated =
        result.activation !== 'deferred' &&
        (await observeDiscovery(false, true).catch(() => false));
      if (runtimeUpdated) {
        setSelectedServerName(null);
        setSelectedToolName(null);
        setSelectedResourceUri(null);
        setNotice(null);
      } else {
        setNotice({
          serverName: serverToRemove.name,
          text: t('mcp.runtime.removeNotUpdated'),
          error: true,
        });
      }
    } catch (error) {
      setNotice({
        serverName: serverToRemove.name,
        text: t('mcp.action.failed', {
          error: isAcpChildCapacityError(error)
            ? t('daemon.capacity.exhausted')
            : extractErrorDetail(error),
        }),
        error: true,
      });
    } finally {
      setBusyServer(null);
    }
  }, [mcp, observeDiscovery, serverToRemove, t]);

  // 【補足】編集ダイアログを開く。保存済み設定（user または workspace スコープ）を読み込み、
  // description は専用入力欄へ分離し、残りを整形 JSON としてテキスト欄に入れる。
  const openEditServer = useCallback(
    async (server: DaemonWorkspaceMcpServerStatus) => {
      if (busyServer) return;
      const origin = configOriginValue(server);
      if (origin !== 'user_settings' && origin !== 'workspace_settings') {
        return;
      }
      const scope: McpSettingsScope =
        origin === 'workspace_settings' ? 'workspace' : 'user';
      setBusyServer(server.name);
      setNotice(null);
      try {
        const configStatus = await mcp.loadConfig();
        const storedConfig = configStatus[scope][server.name];
        if (
          !storedConfig ||
          typeof storedConfig !== 'object' ||
          Array.isArray(storedConfig)
        ) {
          throw new Error(t('mcp.edit.notFound'));
        }
        const editableConfig = {
          ...(storedConfig as Record<string, unknown>),
        };
        const description = editableConfig['description'];
        delete editableConfig['description'];
        setEditingServer(server);
        setServerName(server.name);
        setServerScope(scope);
        setServerDescription(
          typeof description === 'string' ? description : '',
        );
        setServerConfig(JSON.stringify(editableConfig, null, 2));
        setAddError(null);
        setAddDialogOpen(true);
      } catch (error) {
        setNotice({
          serverName: server.name,
          text: t('mcp.action.failed', {
            error: isAcpChildCapacityError(error)
              ? t('daemon.capacity.exhausted')
              : extractErrorDetail(error),
          }),
          error: true,
        });
      } finally {
        setBusyServer(null);
      }
    },
    [busyServer, mcp, t],
  );

  // 【補足】操作メニューで選ばれたアクションを実行する中心処理:
  // - remove: 確認ダイアログを開くだけ。edit: openEditServer へ委譲。
  // - reconnect: restartServer。再起動されなかった（要認証/未接続など）ら理由付きで例外。
  // - enable/disable: 設定の enabled を書き換える。有効化は user/workspace 両スコープに書く（どちらで無効化されていても解除するため）。
  // - その他（approve / authenticate / clear-auth）: manageServer。authenticate で pending が返ったら
  //   OAuth がブラウザ側で進行中なので、最大 400 回（約 10 分）状態をポーリングして成功/失敗を待つ。
  // - 最後に最新状態を取得し、探索完了ならツール/リソースも再読込して、成功通知を出す。
  // 各 await の後で mountedRef を確認し、画面が閉じられていたら何もせず抜ける。
  const runAction = useCallback(
    async (server: DaemonWorkspaceMcpServerStatus, action: McpServerAction) => {
      if (busyServer) return;
      if (action.id === 'remove') {
        setServerToRemove(server);
        return;
      }
      if (action.id === 'edit') {
        await openEditServer(server);
        return;
      }
      setBusyServer(server.name);
      setNotice({
        serverName: server.name,
        text:
          action.id === 'authenticate'
            ? oauthMessage(server.name, t)
            : t('mcp.action.running', { action: action.label }),
        progress: true,
      });
      try {
        let detail = '';
        let authUrl: string | undefined;
        let pendingAuthentication = false;
        if (action.id === 'reconnect') {
          const result = await mcp.restartServer(server.name);
          if (!mountedRef.current) return;
          if ('restarted' in result && !result.restarted) {
            if (result.reason === 'authentication_required') {
              throw new Error(t('mcp.reconnect.authenticationRequired'));
            }
            throw new Error(
              t('mcp.reconnect.skipped', { reason: result.reason }),
            );
          }
          if (
            'entries' in result &&
            (result.entries.length === 0 ||
              result.entries.every((entry) => !entry.restarted))
          ) {
            throw new Error(
              t('mcp.reconnect.skipped', {
                reason:
                  result.entries
                    .map((entry) => entry.reason)
                    .filter(Boolean)
                    .join(', ') || 'not connected',
              }),
            );
          }
        } else if (action.id === 'enable' || action.id === 'disable') {
          const scopes: McpSettingsScope[] =
            action.id === 'enable'
              ? ['user', 'workspace']
              : [configScopeForServer(server)];
          let activation: 'applied' | 'deferred' | 'reconciling' = 'deferred';
          for (const scope of scopes) {
            const result = await mcp.setConfigServerEnabled(
              server.name,
              scope,
              action.id === 'enable',
            );
            if (result.activation !== 'deferred') {
              activation = result.activation;
            }
          }
          if (!mountedRef.current) return;
          if (activation === 'deferred') {
            setNotice({
              serverName: server.name,
              text: t('mcp.runtime.notUpdated'),
              error: true,
            });
            return;
          }
          const runtimeUpdated = await observeDiscovery(false);
          if (!mountedRef.current) return;
          if (!runtimeUpdated) {
            setNotice({
              serverName: server.name,
              text: t('mcp.runtime.notUpdated'),
              error: true,
            });
            return;
          }
        } else {
          const result = await mcp.manageServer(server.name, action.id);
          if (!mountedRef.current) return;
          authUrl = result.authUrl;
          detail = [...(result.messages ?? [])].join('\n');
          pendingAuthentication =
            action.id === 'authenticate' && result.pending === true;
          if (pendingAuthentication) {
            setNotice({
              serverName: server.name,
              text: oauthMessage(server.name, t, detail),
              progress: true,
              ...(authUrl ? { authUrl } : {}),
            });
          }
        }
        let nextStatus: McpStatus | undefined;
        if (pendingAuthentication) {
          for (let attempt = 0; attempt < 400; attempt += 1) {
            if (!(await waitForPoll())) return;
            const candidate = await loadCurrentStatus();
            if (!mountedRef.current) return;
            if (!candidate) continue;
            setStatus(candidate);
            const statusError = candidate.errors?.[0];
            if (statusError) {
              throw new Error(
                statusError.error ||
                  statusError.hint ||
                  t('mcp.oauth.statusFailed'),
              );
            }
            const candidateServer = candidate.servers?.find(
              (item) => item.name === server.name,
            );
            if (!candidateServer) {
              throw new Error(t('mcp.oauth.serverRemoved'));
            }
            if (candidateServer.authenticationState === 'failed') {
              throw new Error(
                candidateServer.authenticationError ||
                  t('mcp.oauth.authenticationFailed'),
              );
            }
            if (
              candidateServer.authenticationState === 'succeeded' ||
              (candidateServer.authenticationState === undefined &&
                candidateServer.mcpStatus === 'connected')
            ) {
              nextStatus = candidate;
              break;
            }
          }
          if (!nextStatus) throw new Error(t('mcp.oauth.timeout'));
        } else {
          nextStatus = await loadCurrentStatus();
          if (!mountedRef.current) return;
          for (
            let attempt = 0;
            nextStatus?.discoveryState !== undefined &&
            nextStatus.discoveryState !== 'completed' &&
            !nextStatus.errors?.length &&
            attempt < 40;
            attempt += 1
          ) {
            if (!(await waitForPoll())) return;
            const candidate = await loadCurrentStatus();
            if (!mountedRef.current) return;
            if (!candidate) continue;
            nextStatus = candidate;
            setStatus(candidate);
          }
        }
        if (nextStatus) {
          setStatus(nextStatus);
          const nextServer = nextStatus.servers?.find(
            (candidate) => candidate.name === server.name,
          );
          if (
            nextServer &&
            (nextStatus.discoveryState === undefined ||
              nextStatus.discoveryState === 'completed')
          ) {
            try {
              await loadServerData(nextServer);
            } catch {
              // Tool and resource refresh errors are recorded by loadServerData.
              // ツール/リソース再読込のエラーは loadServerData 側で記録済み（画面に表示される）なので、ここでは握りつぶす。
            }
            if (!mountedRef.current) return;
          }
        }
        setNotice({
          serverName: server.name,
          text: pendingAuthentication
            ? t('mcp.action.done', { action: action.label })
            : action.id === 'authenticate' && detail
              ? oauthMessage(server.name, t, detail)
              : detail || t('mcp.action.done', { action: action.label }),
          success: true,
          ...(!pendingAuthentication && authUrl ? { authUrl } : {}),
        });
      } catch (error) {
        if (mountedRef.current) {
          setNotice({
            serverName: server.name,
            text: t('mcp.action.failed', {
              error: isAcpChildCapacityError(error)
                ? t('daemon.capacity.exhausted')
                : extractErrorDetail(error),
            }),
            error: true,
          });
        }
      } finally {
        if (mountedRef.current) setBusyServer(null);
      }
    },
    [
      busyServer,
      loadCurrentStatus,
      loadServerData,
      mcp,
      openEditServer,
      observeDiscovery,
      t,
      waitForPoll,
    ],
  );

  // 【補足】一覧のカードクリックで詳細画面を開く。承認待ちのサーバーは接続できないのでツール/リソースを読まない。
  const openServer = (server: DaemonWorkspaceMcpServerStatus) => {
    setSelectedServerName(server.name);
    setSelectedServerTab('overview');
    setSelectedToolName(null);
    setSelectedResourceUri(null);
    setNotice(null);
    if (server.approvalState) return;
    void loadServerData(server).catch((error: unknown) => {
      setNotice({
        serverName: server.name,
        text: t('mcp.action.failed', {
          error: isAcpChildCapacityError(error)
            ? t('daemon.capacity.exhausted')
            : extractErrorDetail(error),
        }),
        error: true,
      });
    });
  };

  // 【補足】詳細から一覧へ戻る。戻るついでに一覧を更新する。操作実行中は戻れない。
  const showServerList = () => {
    if (busyServer !== null) return;
    setSelectedServerName(null);
    setSelectedToolName(null);
    setSelectedResourceUri(null);
    void refreshAll();
  };

  const showSelectedServer = () => {
    setSelectedToolName(null);
    setSelectedResourceUri(null);
  };

  // 【補足】単独表示時のパンくずナビゲーション（戻る ← MCP > サーバー名 > ツール/リソース名）。
  const standaloneNavigation = (
    <Breadcrumb className="sticky -top-4 z-10 -mx-5 -mt-4 border-b bg-background px-5 py-3">
      <BreadcrumbList className="text-base">
        <BreadcrumbItem>
          <Button
            variant="ghost"
            size="icon"
            disabled={busyServer !== null}
            onClick={onClose}
            aria-label={t('common.back')}
          >
            <ArrowLeftIcon />
          </Button>
        </BreadcrumbItem>
        <BreadcrumbItem>
          {selectedServer ? (
            <BreadcrumbLink asChild>
              <button
                type="button"
                disabled={busyServer !== null}
                onClick={showServerList}
              >
                {t('mcp.title')}
              </button>
            </BreadcrumbLink>
          ) : (
            <BreadcrumbPage>{t('mcp.title')}</BreadcrumbPage>
          )}
        </BreadcrumbItem>
        {selectedServer ? <BreadcrumbSeparator /> : null}
        {selectedServer ? (
          <BreadcrumbItem>
            {selectedTool || selectedResource ? (
              <BreadcrumbLink asChild>
                <button type="button" onClick={showSelectedServer}>
                  {selectedServer.name}
                </button>
              </BreadcrumbLink>
            ) : (
              <BreadcrumbPage>{selectedServer.name}</BreadcrumbPage>
            )}
          </BreadcrumbItem>
        ) : null}
        {selectedTool || selectedResource ? <BreadcrumbSeparator /> : null}
        {selectedTool ? (
          <BreadcrumbItem>
            <BreadcrumbPage>{selectedTool.name}</BreadcrumbPage>
          </BreadcrumbItem>
        ) : null}
        {selectedResource ? (
          <BreadcrumbItem>
            <BreadcrumbPage>
              {selectedResource.title ||
                selectedResource.name ||
                selectedResource.uri}
            </BreadcrumbPage>
          </BreadcrumbItem>
        ) : null}
      </BreadcrumbList>
    </Breadcrumb>
  );
  const detailLabel = selectedTool
    ? selectedTool.name
    : selectedResource
      ? selectedResource.title || selectedResource.name || selectedResource.uri
      : selectedServer?.name;
  // 【補足】埋め込み表示時は、詳細画面を開いている間だけ専用のパンくずを出す（一覧では親画面側のナビゲーションを使う）。
  const navigation = embedded ? (
    selectedServer ? (
      <div className="sticky -top-4 z-10 -mx-5 -mt-4 flex items-center gap-3 border-b bg-background px-5 py-3">
        <Breadcrumb className="min-w-0 flex-1">
          <BreadcrumbList className="h-8 text-sm">
            {embedded.onBack ? (
              <BreadcrumbItem>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={embedded.onBack}
                  aria-label={t('common.back')}
                >
                  <ArrowLeftIcon />
                </Button>
              </BreadcrumbItem>
            ) : null}
            <BreadcrumbItem>
              <BreadcrumbLink asChild>
                <button
                  type="button"
                  disabled={busyServer !== null}
                  onClick={showServerList}
                >
                  {t('mcp.title')}
                </button>
              </BreadcrumbLink>
            </BreadcrumbItem>
            <BreadcrumbSeparator />
            <BreadcrumbItem>
              {selectedTool || selectedResource ? (
                <BreadcrumbLink asChild>
                  <button type="button" onClick={showSelectedServer}>
                    {selectedServer.name}
                  </button>
                </BreadcrumbLink>
              ) : (
                <BreadcrumbPage>{selectedServer.name}</BreadcrumbPage>
              )}
            </BreadcrumbItem>
            {selectedTool || selectedResource ? <BreadcrumbSeparator /> : null}
            {selectedTool || selectedResource ? (
              <BreadcrumbItem>
                <BreadcrumbPage>{detailLabel}</BreadcrumbPage>
              </BreadcrumbItem>
            ) : null}
          </BreadcrumbList>
        </Breadcrumb>
        {workspaceControl}
      </div>
    ) : null
  ) : (
    standaloneNavigation
  );
  // 【補足】削除確認ダイアログ。ワークスペース設定由来かどうかで説明文（影響範囲）を変える。
  const removeDialog = (
    <Dialog
      open={serverToRemove !== null}
      onOpenChange={(open) => !open && setServerToRemove(null)}
    >
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{t('mcp.remove.title')}</DialogTitle>
          <DialogDescription>
            {t(
              serverToRemove && sourceValue(serverToRemove) === 'workspace'
                ? 'mcp.remove.description'
                : 'mcp.remove.description.global',
              {
                name: serverToRemove?.name ?? '',
              },
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => setServerToRemove(null)}
            disabled={busyServer !== null}
          >
            {t('common.cancel')}
          </Button>
          <Button
            variant="destructive"
            onClick={() => void removeServer()}
            disabled={busyServer !== null}
          >
            {busyServer ? (
              <Spinner data-icon="inline-start" />
            ) : (
              <Trash2Icon data-icon="inline-start" />
            )}
            {t('mcp.action.remove')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
  // 【補足】追加/編集ダイアログ。保存中（adding）は閉じられない。閉じたら編集対象をクリアする。
  const editorDialog = (
    <Dialog
      open={addDialogOpen}
      onOpenChange={(open) => {
        if (!adding) {
          setAddDialogOpen(open);
          if (!open) setEditingServer(null);
        }
      }}
    >
      <DialogContent className="sm:max-w-lg" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>
            {t(editingServer ? 'mcp.edit.title' : 'mcp.add.title')}
          </DialogTitle>
          <DialogDescription>
            {t(editingServer ? 'mcp.edit.description' : 'mcp.add.description')}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-4">
          {addError ? (
            <Alert variant="destructive">
              <AlertCircleIcon />
              <AlertDescription>{addError}</AlertDescription>
            </Alert>
          ) : null}
          <label className="grid gap-2 text-sm font-medium">
            {t('mcp.add.name')}
            <Input
              value={serverName}
              onChange={(event) => setServerName(event.target.value)}
              placeholder="my-mcp-server"
              disabled={adding || editingServer !== null}
            />
          </label>
          <label className="grid gap-2 text-sm font-medium">
            {t('mcp.add.serverDescription')}
            <Input
              value={serverDescription}
              onChange={(event) => setServerDescription(event.target.value)}
              placeholder={t('mcp.add.serverDescriptionPlaceholder')}
              disabled={adding}
            />
          </label>
          <label className="grid gap-2 text-sm font-medium">
            {t('mcp.add.scope')}
            <Select
              value={serverScope}
              onValueChange={(value) =>
                setServerScope(value as McpSettingsScope)
              }
              disabled={adding || editingServer !== null}
            >
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="workspace">
                  {t('settings.scope.workspace')}
                </SelectItem>
                <SelectItem value="user">
                  {t('mcp.add.scope.global')}
                </SelectItem>
              </SelectContent>
            </Select>
          </label>
          <label className="grid gap-2 text-sm font-medium">
            {t('mcp.add.config')}
            <Textarea
              className="min-h-44 font-mono text-xs"
              value={serverConfig}
              onChange={(event) => setServerConfig(event.target.value)}
              disabled={adding}
            />
          </label>
        </div>
        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => {
              setAddDialogOpen(false);
              setEditingServer(null);
            }}
            disabled={adding}
          >
            {t('common.cancel')}
          </Button>
          <Button onClick={() => void addServer()} disabled={adding}>
            {adding ? <Spinner data-icon="inline-start" /> : null}
            {adding
              ? t(editingServer ? 'mcp.edit.saving' : 'mcp.add.adding')
              : t(editingServer ? 'mcp.edit.save' : 'mcp.add.button')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );

  // 【補足】ここから描画の分岐: ツール詳細 → リソース詳細 → サーバー詳細 → 一覧、の順に早期 return する。
  if (selectedTool && selectedServer) {
    return (
      <>
        <div className="flex w-full flex-col gap-6 pb-8">
          {navigation}
          <div className="flex w-full flex-col gap-6">
            <div className="flex items-center gap-4">
              <div className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-muted">
                <WrenchIcon />
              </div>
              <div className="min-w-0">
                <h1 className="break-words text-xl font-semibold">
                  {selectedTool.name}
                </h1>
                <p className="text-sm text-muted-foreground">
                  {selectedTool.serverToolName || selectedServer.name}
                </p>
              </div>
            </div>
            <Card>
              <CardContent>
                <McpToolDetail tool={selectedTool} />
              </CardContent>
            </Card>
          </div>
        </div>
        {editorDialog}
      </>
    );
  }

  if (selectedResource && selectedServer) {
    return (
      <>
        <div className="flex w-full flex-col gap-6 pb-8">
          {navigation}
          <div className="flex w-full flex-col gap-6">
            <div className="flex items-center gap-4">
              <div className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-muted">
                <DatabaseIcon />
              </div>
              <h1 className="min-w-0 break-words text-xl font-semibold">
                {selectedResource.title ||
                  selectedResource.name ||
                  selectedResource.uri}
              </h1>
            </div>
            <Card>
              <CardContent>
                <McpResourceDetail resource={selectedResource} />
              </CardContent>
            </Card>
          </div>
        </div>
        {editorDialog}
      </>
    );
  }

  // 【補足】サーバー詳細画面（概要/ツール/リソースのタブ、操作メニュー、通知、OAuth の URL を開くボタン等）。
  if (selectedServer) {
    const tools = selectedTools;
    const resources = selectedResources;
    const loadErrors = loadErrorsByServer[selectedServer.name];
    const actions = serverActions(selectedServer, t);
    return (
      <>
        <div className="flex w-full flex-col gap-6 pb-8">
          {navigation}
          <div className="flex w-full flex-col gap-6">
            <div className="flex items-center gap-4">
              <div className="flex size-12 shrink-0 items-center justify-center rounded-xl bg-muted">
                <ServerIcon />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="break-words text-xl font-semibold">
                    {selectedServer.name}
                  </h1>
                  <Badge
                    variant="secondary"
                    className={statusBadgeClass(selectedServer)}
                  >
                    {statusLabel(selectedServer, t)}
                  </Badge>
                  <Badge variant="outline">
                    {sourceLabel(selectedServer, t)}
                  </Badge>
                </div>
              </div>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    disabled={busyServer !== null}
                    aria-label={t('mcp.actions')}
                    data-testid="mcp-server-actions"
                  >
                    {busyServer === selectedServer.name ? (
                      <Spinner />
                    ) : (
                      <EllipsisVerticalIcon />
                    )}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  onCloseAutoFocus={(event) => event.preventDefault()}
                >
                  <DropdownMenuGroup>
                    {actions.map((action) => (
                      <DropdownMenuItem
                        key={action.id}
                        data-testid={`mcp-server-action-${action.id}`}
                        variant={
                          action.id === 'remove' ? 'destructive' : 'default'
                        }
                        disabled={busyServer !== null}
                        onSelect={() => void runAction(selectedServer, action)}
                      >
                        {action.label}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>

            {notice?.serverName === selectedServer.name ? (
              <ManagementNotice
                tone={noticeTone}
                noticeKey={notice.text}
                closeLabel={t('common.close')}
                onDismiss={() => setNotice(null)}
                className="whitespace-pre-wrap break-words"
              >
                <p>{notice.text}</p>
                {notice.authUrl && isHttpUrl(notice.authUrl) ? (
                  <a
                    className="mt-2 inline-block underline underline-offset-3"
                    href={notice.authUrl}
                    target="_blank"
                    rel="noreferrer"
                    onClick={(event) => openExternalLink(event, notice.authUrl)}
                  >
                    {t('mcp.oauth.open')}
                  </a>
                ) : null}
              </ManagementNotice>
            ) : null}

            <Tabs
              value={selectedServerTab}
              onValueChange={setSelectedServerTab}
            >
              <TabsList>
                <TabsTrigger value="overview">{t('mcp.basicInfo')}</TabsTrigger>
                <TabsTrigger value="tools">
                  {t('mcp.tools')} {tools.length}
                </TabsTrigger>
                <TabsTrigger value="resources">
                  {t('mcp.resources')}{' '}
                  {selectedServer.resourceCount ?? resources.length}
                </TabsTrigger>
              </TabsList>
              <TabsContent value="overview" className="pt-4">
                <Card>
                  <CardHeader>
                    <CardTitle className="text-sm">
                      {t('mcp.descriptionTitle')}
                    </CardTitle>
                    <CardDescription>
                      {selectedServer.description?.trim() || '-'}
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="grid gap-6 sm:grid-cols-2">
                    <DetailField
                      label={t('mcp.source')}
                      value={sourceLabel(selectedServer, t)}
                    />
                    <DetailField
                      label={t('mcp.transport')}
                      value={selectedServer.transport}
                    />
                    <DetailField
                      label={t('mcp.command')}
                      value={formatServerCommand(selectedServer, t)}
                    />
                    <DetailField
                      label={t('mcp.workingDirectory')}
                      value={selectedServer.config?.cwd || status.workspaceCwd}
                    />
                    {selectedServer.error ? (
                      <DetailField
                        label={t('mcp.invalidReasonLabel')}
                        value={selectedServer.error}
                      />
                    ) : null}
                    {selectedServer.hint ? (
                      <DetailField
                        label={t('mcp.description')}
                        value={selectedServer.hint}
                      />
                    ) : null}
                  </CardContent>
                </Card>
              </TabsContent>
              <TabsContent value="tools" className="pt-4">
                {loadErrors?.tools ? (
                  <Alert variant="destructive">
                    <AlertCircleIcon />
                    <AlertTitle>{t('mcp.loadingTools')}</AlertTitle>
                    <AlertDescription>{loadErrors.tools}</AlertDescription>
                  </Alert>
                ) : tools.length ? (
                  <div className="grid gap-3 md:grid-cols-2">
                    {tools.map((tool) => (
                      <Card
                        key={tool.name}
                        size="sm"
                        role="button"
                        tabIndex={0}
                        className="cursor-pointer transition-colors hover:bg-accent/50"
                        onClick={() => setSelectedToolName(tool.name)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            setSelectedToolName(tool.name);
                          }
                        }}
                      >
                        <CardHeader>
                          <CardTitle className="break-words">
                            {tool.name}
                          </CardTitle>
                          <CardDescription className="line-clamp-2 text-xs">
                            {tool.description || t('mcp.noDescription')}
                          </CardDescription>
                          {!tool.isValid ? (
                            <CardAction>
                              <Badge variant="destructive">
                                {t('mcp.status.blocked')}
                              </Badge>
                            </CardAction>
                          ) : null}
                        </CardHeader>
                      </Card>
                    ))}
                  </div>
                ) : (
                  <Empty className="rounded-xl border border-dashed">
                    <EmptyHeader>
                      <EmptyMedia variant="icon">
                        <WrenchIcon />
                      </EmptyMedia>
                      <EmptyTitle>{t('mcp.emptyTools')}</EmptyTitle>
                    </EmptyHeader>
                  </Empty>
                )}
              </TabsContent>
              <TabsContent value="resources" className="pt-4">
                {loadErrors?.resources ? (
                  <Alert variant="destructive">
                    <AlertCircleIcon />
                    <AlertTitle>{t('mcp.resourcesUnavailable')}</AlertTitle>
                    <AlertDescription>{loadErrors.resources}</AlertDescription>
                  </Alert>
                ) : resources.length ? (
                  <div className="grid gap-3 md:grid-cols-2">
                    {resources.map((resource) => (
                      <Card
                        key={resource.uri}
                        size="sm"
                        role="button"
                        tabIndex={0}
                        className="cursor-pointer transition-colors hover:bg-accent/50"
                        onClick={() => setSelectedResourceUri(resource.uri)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            setSelectedResourceUri(resource.uri);
                          }
                        }}
                      >
                        <CardHeader>
                          <CardTitle className="break-words">
                            {resource.title || resource.name || resource.uri}
                          </CardTitle>
                          <CardDescription className="break-all">
                            {resource.uri}
                          </CardDescription>
                        </CardHeader>
                      </Card>
                    ))}
                  </div>
                ) : (
                  <Empty className="rounded-xl border border-dashed">
                    <EmptyHeader>
                      <EmptyMedia variant="icon">
                        <DatabaseIcon />
                      </EmptyMedia>
                      <EmptyTitle>{t('mcp.noResources')}</EmptyTitle>
                    </EmptyHeader>
                  </Empty>
                )}
              </TabsContent>
            </Tabs>
          </div>
        </div>
        {removeDialog}
        {editorDialog}
      </>
    );
  }

  // 【補足】ここから一覧画面。connectingCount は接続中サーバー数（進行中表示に使う）。
  const connectingCount = servers.filter(
    (server) => !server.disabled && server.mcpStatus === 'connecting',
  ).length;
  const sourceOptions: Array<{ value: SourceFilter; label: string }> = [
    { value: 'all', label: t('mcp.source.all') },
    { value: 'user', label: t('mcp.source.user') },
    { value: 'workspace', label: t('mcp.source.workspace') },
    { value: 'extension', label: t('mcp.source.extension') },
  ];

  return (
    <div className="flex w-full flex-col gap-6 pb-8">
      {navigation}
      <div className="flex w-full flex-col gap-6">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h1 className="text-xl font-semibold text-balance">
              {t('mcp.title')}
            </h1>
            <p className="mt-1 text-sm text-muted-foreground tabular-nums">
              {t('mcp.servers', { count: servers.length })}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              onClick={() => void refreshAll()}
              disabled={refreshing}
            >
              {refreshing ? (
                <Spinner data-icon="inline-start" />
              ) : (
                <RefreshCwIcon data-icon="inline-start" />
              )}
              {t('common.refresh')}
            </Button>
            <Button
              onClick={() => {
                setEditingServer(null);
                setServerName('');
                setServerDescription('');
                setServerScope('workspace');
                setServerConfig(DEFAULT_MCP_SERVER_CONFIG);
                setAddError(null);
                setAddDialogOpen(true);
              }}
              disabled={adding}
            >
              <PlusIcon data-icon="inline-start" />
              {t('mcp.add.button')}
            </Button>
          </div>
        </div>

        {connectingCount > 0 ? (
          <ManagementNotice
            tone="progress"
            noticeKey={`mcp-connecting-${connectingCount}`}
            closeLabel={t('common.close')}
            onDismiss={() => undefined}
          >
            <span className="grid gap-1">
              <span className="font-medium">
                {t('mcp.starting', { count: connectingCount })}
              </span>
              <span>{t('mcp.startingNote')}</span>
            </span>
          </ManagementNotice>
        ) : null}
        {notice && !notice.serverName ? (
          <ManagementNotice
            tone={noticeTone}
            noticeKey={notice.text}
            closeLabel={t('common.close')}
            onDismiss={() => setNotice(null)}
          >
            {notice.text}
          </ManagementNotice>
        ) : null}
        {(status.errors ?? []).map((error, index) => (
          <Alert key={`${error.kind}-${index}`} variant="destructive">
            <AlertCircleIcon />
            <AlertTitle>{error.kind}</AlertTitle>
            <AlertDescription>
              {error.error || error.hint || t('mcp.status.unknown')}
            </AlertDescription>
          </Alert>
        ))}
        {status.budgetMode && status.budgetMode !== 'off' ? (
          <Alert>
            <AlertCircleIcon />
            <AlertDescription>
              {t('mcp.clientBudget', {
                count: status.clientCount ?? 0,
                budget: status.clientBudget ?? '∞',
              })}
            </AlertDescription>
          </Alert>
        ) : null}

        <div className="relative">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            className="pl-9"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={`${t('common.search')} MCP…`}
          />
        </div>
        <ToggleGroup
          type="single"
          value={sourceFilter}
          onValueChange={(value) => {
            if (value) setSourceFilter(value as SourceFilter);
          }}
          variant="outline"
          size="sm"
          aria-label={t('mcp.source')}
        >
          {sourceOptions.map((option) => (
            <ToggleGroupItem key={option.value} value={option.value}>
              {option.label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>

        {initializing && connectingCount === 0 ? (
          <div className="flex flex-col items-center gap-2 py-6 text-muted-foreground">
            <Spinner className="size-6" />
            <span className="text-sm">{t('mcp.loadingStatus')}</span>
          </div>
        ) : filteredServers.length ? (
          <div
            className={styles.serverGrid}
            data-column-count={Math.min(filteredServers.length, 4)}
          >
            {filteredServers.map((server) => (
              <McpServerCard
                key={server.name}
                name={server.name}
                description={server.description}
                status={
                  <Badge
                    variant="secondary"
                    className={`${statusBadgeClass(server)} shrink-0 text-[10px]`}
                  >
                    {statusLabel(server, t)}
                  </Badge>
                }
                onOpen={() => openServer(server)}
              />
            ))}
          </div>
        ) : (
          <Empty className="border">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                {query || sourceFilter !== 'all' ? (
                  <SearchIcon />
                ) : (
                  <ServerIcon />
                )}
              </EmptyMedia>
              <EmptyTitle>
                {query || sourceFilter !== 'all'
                  ? t('mcp.noMatches')
                  : t('mcp.empty')}
              </EmptyTitle>
              {!query && sourceFilter === 'all' ? (
                <EmptyDescription>{t('mcp.emptyDescription')}</EmptyDescription>
              ) : null}
            </EmptyHeader>
          </Empty>
        )}
      </div>
      {editorDialog}
    </div>
  );
}
