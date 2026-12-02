// 【補足】このファイルの役割: Web Shell の「拡張機能（extensions）管理」画面。
// - App.tsx（単独ページ）と plugins/PluginManagerPage.tsx（埋め込みタブ）から使われる。
// - props.managed があればマネージドエージェント版（../managed/ManagedExtensionsManagerPage）に委譲し、
//   無ければ NativeExtensionsManagerPage がデーモン（qwen serve）の拡張機能 API を直接使う。
// - 機能: 一覧/検索、詳細（コマンド・スキル・エージェント・MCP サーバー・コンテキストファイル）、
//   インストール（ソース指定 or アーカイブアップロード）、有効化/無効化（ユーザー既定とワークスペース別）、
//   更新確認・更新・アンインストール。
// - インストール等はデーモン側で非同期「操作（operation）」として実行され、画面は operationId を
//   ポーリングして完了・失敗・入力待ち（waiting_for_input → ExtensionInteractionDialog）を処理する。
// テストは同ディレクトリの ExtensionsManagerPage.test.tsx。
import { ManagedExtensionsManagerPage } from '../managed/ManagedExtensionsManagerPage';
import type { ManagedAgentProvider } from '../managed/managed-agent-provider';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from 'react';
import {
  AlertCircleIcon,
  ArrowLeftIcon,
  BotIcon,
  BoxIcon,
  CommandIcon,
  EllipsisVerticalIcon,
  FileTextIcon,
  PackageIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  ServerIcon,
  SparklesIcon,
} from 'lucide-react';
import {
  DaemonHttpError,
  type DaemonExtensionEntry,
  type DaemonExtensionSummary,
  type DaemonExtensionUpdateState,
  type ExtensionActivationState,
  type ExtensionInteractionResponse,
  type ExtensionPendingInteraction,
} from '@qwen-code/sdk/daemon';
import {
  useConnection,
  useWorkspace,
  useWorkspaceActions,
  useWorkspaceEventSignals,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { trimDialogLabel } from '../../utils/dialogLabels';
import styles from './ExtensionsManagerPage.module.css';
import {
  filterExtensions,
  preserveSelectedExtensionName,
} from './extensions-manager-logic';
import { Alert, AlertDescription } from '../ui/alert';
import {
  ManagementNotice,
  type ManagementNoticeTone,
} from '../ui/management-notice';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '../ui/alert-dialog';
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
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '../ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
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
import { RadioGroup, RadioGroupItem } from '../ui/radio-group';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import { Separator } from '../ui/separator';
import { Spinner } from '../ui/spinner';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '../ui/tooltip';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs';
import type { EmbeddedManagerPage } from '../plugins/manager-page';
// 【補足】有効化の適用範囲: user = ユーザー全体の既定、workspace = 現在のワークスペースだけの上書き。
type Scope = 'user' | 'workspace';
// 【補足】インストール方法: source = Git URL やパス等の文字列指定、archive = zip/tar.gz のアップロード。
type InstallMethod = 'source' | 'archive';
// 【補足】アップロードできるアーカイブの上限（10 MiB）。送信前にクライアント側で弾く。
const MAX_EXTENSION_ARCHIVE_BYTES = 10 * 1024 * 1024;

// 【補足】アップロードするアーカイブのファイル名検証: 拡張子が .zip/.tar.gz、UTF-8 で 255 バイト以下、
// パス区切り文字（/ や \）や制御文字を含まないこと。サーバー側でのパストラバーサル等を防ぐための事前チェック。
function isValidExtensionArchiveFilename(filename: string): boolean {
  if (!/\.(?:zip|tar\.gz)$/i.test(filename)) return false;
  if (new TextEncoder().encode(filename).length > 255) return false;
  return !Array.from(filename).some((character) => {
    const code = character.charCodeAt(0);
    return character === '/' || character === '\\' || code < 32 || code === 127;
  });
}

// 【補足】一覧の 1 件。デーモンの概要（DaemonExtensionSummary）に、ワークスペース別の有効化情報
// （defaultActivation = ユーザー既定、workspaceActivation = ワークスペース上書き or 'inherit'）を
// 交差型（intersection type, `&`）で足したもの。Java ならサブクラスでフィールドを追加するイメージ。
type ManagedExtensionEntry = DaemonExtensionSummary & {
  details?: DaemonExtensionEntry['details'];
  defaultActivation?: ExtensionActivationState;
  workspaceActivation?: 'inherit' | ExtensionActivationState;
};
// 【補足】useI18n() が返す t 関数の型を取り出す（ReturnType とインデックスアクセス型の組み合わせ）。
type T = ReturnType<typeof useI18n>['t'];
// 【補足】デーモンの操作が「入力待ち」になったときのダイアログ状態。owner はその操作が
// インストール（install）由来か、更新などの変更操作（mutation）由来か。応答後にどちらのポーリングを
// 再開するかの判定に使う。
type PendingInteractionState = {
  operationId: string;
  interaction: ExtensionPendingInteraction;
  owner: 'install' | 'mutation';
};

const UPDATE_AVAILABLE: DaemonExtensionUpdateState = 'update available';

interface ExtensionsManagerPageProps {
  managed?: {
    provider: ManagedAgentProvider;
    workspaceId?: string;
    sessionId?: string;
  };
  onClose: () => void;
  initialFocusRef?: Ref<HTMLHeadingElement>;
  embedded?: EmbeddedManagerPage;
  workspaceCwd?: string;
  workspaceControl?: ReactNode;
}

function extensionTitle(extension: DaemonExtensionSummary): string {
  return extension.displayName || extension.name;
}

// 【補足】実効的な有効/無効の判定。優先順位: ワークスペースの明示設定 → ユーザー既定 →
// デーモンが返した isActive（有効化情報を取得できなかった場合のフォールバック）。
function extensionIsActive(extension: ManagedExtensionEntry): boolean {
  if (
    extension.workspaceActivation &&
    extension.workspaceActivation !== 'inherit'
  ) {
    return extension.workspaceActivation === 'enabled';
  }
  return extension.defaultActivation
    ? extension.defaultActivation === 'enabled'
    : extension.isActive;
}

function statusLabel(extension: ManagedExtensionEntry, t: T): string {
  return extensionIsActive(extension)
    ? t('extensions.manage.status.enabled')
    : t('extensions.manage.status.disabled');
}

// 【補足】デーモンの更新状態（DaemonExtensionUpdateState の文字列ユニオン）を表示文言に変換する。
// switch がユニオンの全ケースを網羅しているため、TypeScript は戻り値が必ずあると判断できる。
function updateLabel(
  state: DaemonExtensionUpdateState | undefined,
  t: T,
): string {
  switch (state) {
    case 'update available':
      return t('extensions.manage.updateAvailable');
    case 'up to date':
      return t('extensions.manage.upToDate');
    case 'not updatable':
      return t('extensions.manage.notUpdatable');
    case 'checking for updates':
      return t('extensions.manage.checkingUpdates');
    case 'updating':
      return t('extensions.manage.updating');
    case 'updated':
      return t('extensions.manage.updateComplete');
    case 'updated with warnings':
      return t('extensions.manage.updatedWithWarnings');
    case 'updated, needs restart':
      return t('extensions.manage.restartRequired');
    case 'error':
      return t('extensions.manage.updateError');
    case 'unknown':
    case undefined:
      return t('extensions.manage.unknownUpdate');
  }
}

// 【補足】変更操作の進行中メッセージ（「有効化中…」など）。下の mutationSuccessMessage は完了時の文言。
function mutationMessage(operation: string, name: string, t: T): string {
  switch (operation) {
    case 'enable':
      return t('extensions.manage.enabling', { name });
    case 'disable':
      return t('extensions.manage.disabling', { name });
    case 'uninstall':
      return t('extensions.manage.uninstalling', { name });
    case 'update':
      return t('extensions.manage.updatingExtension', { name });
    default:
      return t('extensions.manage.queued', { name });
  }
}

function mutationSuccessMessage(operation: string, name: string, t: T): string {
  switch (operation) {
    case 'enable':
      return t('extensions.manage.enabled', { name });
    case 'disable':
      return t('extensions.manage.disabled', { name });
    case 'uninstall':
      return t('extensions.manage.uninstalled', { name });
    case 'update':
      return t('extensions.manage.updated', { name });
    default:
      return t('extensions.manage.queued', { name });
  }
}

function DetailField({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="text-sm font-medium">{trimDialogLabel(label)}</div>
      <div className="break-words text-sm text-muted-foreground">{value}</div>
    </div>
  );
}

// 【補足】詳細画面の各タブ（コマンド・スキル等）で使う一覧表示。空なら Empty 表示にする。
function CapabilityList({
  items,
  empty,
  icon: Icon,
}: {
  items: string[];
  empty: string;
  icon: typeof CommandIcon;
}) {
  if (!items.length) {
    return (
      <Empty className="border">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <Icon />
          </EmptyMedia>
          <EmptyTitle>{empty}</EmptyTitle>
        </EmptyHeader>
      </Empty>
    );
  }
  return (
    <Card>
      <CardContent className="flex flex-col">
        {items.map((item, index) => (
          <div key={item}>
            {index > 0 ? <Separator /> : null}
            <div className="flex min-w-0 items-center gap-3 py-3 [contain-intrinsic-size:auto_44px] [content-visibility:auto]">
              <Icon className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 break-words">{item}</span>
            </div>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

// 【補足】インストール/更新の途中でデーモンがユーザー入力を求めたときのダイアログ。
// interaction.kind により 2 種類:
//   - 'marketplace_plugin': マーケットプレイス内の複数プラグインから 1 つを選ぶ（ラジオボタン）。
//   - 'setting': 拡張機能の設定値（API キー等）を入力する。sensitive なら password 入力にする。
// ダイアログを閉じる操作は { cancelled: true } を送ってキャンセル扱いにする。
function ExtensionInteractionDialog({
  pendingInteraction,
  submitting,
  selectedPlugin,
  interactionValue,
  setSelectedPlugin,
  setInteractionValue,
  submit,
  t,
}: {
  pendingInteraction: PendingInteractionState | null;
  submitting: boolean;
  selectedPlugin: string;
  interactionValue: string;
  setSelectedPlugin: (value: string) => void;
  setInteractionValue: (value: string) => void;
  submit: (response: ExtensionInteractionResponse) => void;
  t: T;
}) {
  return (
    <Dialog
      open={Boolean(pendingInteraction)}
      onOpenChange={(open) => {
        if (!open && pendingInteraction && !submitting) {
          submit({ cancelled: true });
        }
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="max-h-[calc(100vh_-_2rem_-_var(--web-shell-visual-viewport-inset-bottom,0px))] overflow-y-auto sm:max-w-3xl"
      >
        <DialogHeader className="items-start px-3 text-left">
          <DialogTitle>
            {pendingInteraction?.interaction.kind === 'setting'
              ? pendingInteraction.interaction.setting.name
              : t('extensions.manage.selectExtension')}
          </DialogTitle>
          <DialogDescription>
            {pendingInteraction?.interaction.kind === 'marketplace_plugin'
              ? t('extensions.manage.installSelectPluginDescription', {
                  marketplace: pendingInteraction.interaction.marketplace.name,
                })
              : pendingInteraction?.interaction.setting.description}
          </DialogDescription>
        </DialogHeader>
        {pendingInteraction?.interaction.kind === 'marketplace_plugin' ? (
          <RadioGroup
            aria-label={t('extensions.manage.selectExtension')}
            value={selectedPlugin}
            onValueChange={setSelectedPlugin}
            className="flex flex-col gap-2 px-3"
          >
            {pendingInteraction.interaction.plugins.map((plugin) => {
              const id = `marketplace-plugin-${plugin.name}`;
              return (
                <div
                  key={plugin.name}
                  className="flex items-start gap-3 rounded-md border border-border p-3 has-data-[state=checked]:bg-accent/50"
                >
                  <RadioGroupItem
                    id={id}
                    value={plugin.name}
                    disabled={submitting}
                    className="mt-0.5"
                  />
                  <label
                    htmlFor={id}
                    className="flex min-w-0 flex-1 cursor-pointer flex-col gap-1"
                  >
                    <span className="font-medium">{plugin.name}</span>
                    <span className="text-sm text-muted-foreground">
                      {plugin.description ??
                        plugin.category ??
                        (plugin.source === '.' || plugin.source === './'
                          ? t('extensions.manage.marketplaceRoot')
                          : plugin.source) ??
                        t('extensions.manage.noDescription')}
                    </span>
                    {plugin.tags?.length ? (
                      <span className="text-xs text-muted-foreground">
                        {plugin.tags.join(' · ')}
                      </span>
                    ) : null}
                  </label>
                </div>
              );
            })}
          </RadioGroup>
        ) : null}
        {pendingInteraction?.interaction.kind === 'marketplace_plugin' ? (
          <DialogFooter>
            <Button
              variant="outline"
              disabled={submitting}
              onClick={() => submit({ cancelled: true })}
            >
              {t('common.cancel')}
            </Button>
            <Button
              disabled={submitting || !selectedPlugin}
              onClick={() => submit({ pluginName: selectedPlugin })}
            >
              {submitting ? <Spinner /> : null}
              {pendingInteraction.owner === 'mutation'
                ? t('extensions.manage.update')
                : t('extensions.manage.install')}
            </Button>
          </DialogFooter>
        ) : pendingInteraction?.interaction.kind === 'setting' ? (
          <>
            <Input
              autoComplete="off"
              aria-label={pendingInteraction.interaction.setting.name}
              type={
                pendingInteraction.interaction.setting.sensitive
                  ? 'password'
                  : 'text'
              }
              value={interactionValue}
              onChange={(event) => setInteractionValue(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !submitting) {
                  event.preventDefault();
                  submit({ value: interactionValue });
                }
              }}
            />
            <DialogFooter>
              <Button
                variant="outline"
                disabled={submitting}
                onClick={() => submit({ cancelled: true })}
              >
                {t('common.cancel')}
              </Button>
              <Button
                disabled={submitting}
                onClick={() => submit({ value: interactionValue })}
              >
                {submitting ? <Spinner /> : null}
                {pendingInteraction.owner === 'mutation'
                  ? t('extensions.manage.update')
                  : t('extensions.manage.install')}
              </Button>
            </DialogFooter>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

// 【補足】公開コンポーネント。managed 指定があればマネージドエージェント版、無ければネイティブ版を描画する。
export function ExtensionsManagerPage(props: ExtensionsManagerPageProps) {
  return props.managed ? (
    <ManagedExtensionsManagerPage {...props.managed} onClose={props.onClose} />
  ) : (
    <NativeExtensionsManagerPage {...props} />
  );
}

function NativeExtensionsManagerPage({
  onClose,
  initialFocusRef,
  embedded,
  workspaceCwd: requestedWorkspaceCwd,
  workspaceControl,
}: ExtensionsManagerPageProps) {
  const { t } = useI18n();
  const connection = useConnection();
  const workspace = useWorkspace();
  const actions = useWorkspaceActions();
  const signals = useWorkspaceEventSignals();
  const targetWorkspaceCwd = requestedWorkspaceCwd ?? workspace.workspaceCwd;
  // 【補足】デーモンの機能フラグ（capabilities.features）で挙動を切り替える:
  // - extension_activation_explicit_refresh: 有効化変更後、クライアントが明示的にランタイム再読み込みを要求する必要がある。
  // - extension_list_details: 一覧は概要のみ返し、詳細は選択時に別 API で取得する（古いデーモンは一覧に詳細を含む）。
  const activationRequiresExplicitRefresh =
    workspace.capabilities?.features.includes(
      'extension_activation_explicit_refresh',
    ) === true;
  const splitExtensionDetails =
    workspace.capabilities?.features.includes('extension_list_details') ===
    true;
  const [extensions, setExtensions] = useState<ManagedExtensionEntry[]>([]);
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [detailResult, setDetailResult] = useState<{
    summary: ManagedExtensionEntry;
    entry?: DaemonExtensionEntry;
    error?: string;
  } | null>(null);
  const [detailRetry, setDetailRetry] = useState(0);
  const [query, setQuery] = useState('');
  const [updateStates, setUpdateStates] = useState<
    Record<string, DaemonExtensionUpdateState>
  >({});
  const [loading, setLoading] = useState(false);
  const [checkingName, setCheckingName] = useState<string | null>(null);
  const [busyName, setBusyName] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [messageTone, setMessageTone] = useState<ManagementNoticeTone>('info');
  const [messageOwner, setMessageOwner] = useState<string | null>(null);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const [workspaceTrusted, setWorkspaceTrusted] = useState(true);
  const [refreshError, setRefreshError] = useState<{
    name: string;
    text: string;
  } | null>(null);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [uninstallName, setUninstallName] = useState<string | null>(null);
  const [installOpen, setInstallOpen] = useState(false);
  const [installMethod, setInstallMethod] = useState<InstallMethod>('source');
  const [installSource, setInstallSource] = useState('');
  const [installArchive, setInstallArchive] = useState<File | null>(null);
  const [installing, setInstalling] = useState(false);
  const [pendingInstall, setPendingInstall] = useState<{
    operationId: string;
    source: string;
  } | null>(null);
  const [pendingInteraction, setPendingInteraction] =
    useState<PendingInteractionState | null>(null);
  const interactionIdRef = useRef<string | null>(null);
  const [interactionValue, setInteractionValue] = useState('');
  const [selectedPlugin, setSelectedPlugin] = useState('');
  const [submittingInteraction, setSubmittingInteraction] = useState(false);
  const [operationsRecovered, setOperationsRecovered] = useState(false);
  // 【補足】useRef は再描画を起こさない可変の箱。非同期コールバックから「最新の値」を参照するために使う
  // （useState の値はクロージャに閉じ込められた描画時点のスナップショットなので古くなりうる）。
  // mutationInFlightRef: 変更操作の多重実行防止フラグ。refreshTokenRef: 最新のランタイム再読み込みの番号。
  // uninstallInFlightNameRef: アンインストール中の拡張機能名（再読込で一覧から消えても画面に残すため）。
  const mutationInFlightRef = useRef(false);
  const refreshTokenRef = useRef(0);
  const uninstallInFlightNameRef = useRef<string | null>(null);
  const interactionOperationIdRef = useRef<string | null>(null);
  const cardRefs = useRef(new Map<string, HTMLDivElement>());
  const archiveInputRef = useRef<HTMLInputElement>(null);
  const returnFocusNameRef = useRef<string | null>(null);
  const [pendingMutation, setPendingMutation] = useState<{
    operationId: string;
    name: string;
    operation?: string;
  } | null>(null);

  // 【補足】入力待ちダイアログを閉じて状態をリセットする。operationId を指定した場合は、
  // 現在のダイアログがその操作のものであるときだけ閉じる（別操作のダイアログを誤って消さないため）。
  const clearInteraction = useCallback((operationId?: string) => {
    if (operationId && interactionOperationIdRef.current !== operationId) {
      return;
    }
    interactionOperationIdRef.current = null;
    interactionIdRef.current = null;
    setPendingInteraction(null);
    setInteractionValue('');
    setSelectedPlugin('');
  }, []);

  // 【補足】入力待ちダイアログを表示する。ポーリングで同じ interaction が繰り返し届くため、
  // interaction.id が変わったときだけ入力欄をクリアし、ユーザーの入力途中の値を消さないようにしている。
  const showInteraction = useCallback(
    (
      operationId: string,
      interaction: ExtensionPendingInteraction,
      owner: 'install' | 'mutation',
    ) => {
      if (interactionIdRef.current !== interaction.id) {
        setInteractionValue('');
        setSelectedPlugin('');
        interactionIdRef.current = interaction.id;
      }
      interactionOperationIdRef.current = operationId;
      setPendingInteraction({ operationId, interaction, owner });
    },
    [],
  );

  // 【補足】一覧の読み込み。2 つの API を Promise.all で並行に呼ぶ:
  //   1. 拡張機能の概要（または詳細込みの状態）一覧
  //   2. ワークスペースごとの有効化情報（projection）。失敗しても null として一覧表示は続行する。
  // 結果をマージして extensions に設定し、ワークスペースの信頼状態（trusted）を返す。
  // preserveMessage=true のときは画面上の通知メッセージを上書きしない（操作完了後の再読込で使う）。
  const load = useCallback(
    (preserveMessage = false) => {
      setLoading(true);
      const projection = targetWorkspaceCwd
        ? workspace.client
            .workspaceByCwd(targetWorkspaceCwd)
            .workspaceExtensions()
            .catch(() => null)
        : Promise.resolve(null);
      return Promise.all([
        splitExtensionDetails
          ? actions.loadExtensionSummaries()
          : actions.loadExtensionsStatus(),
        projection,
      ])
        .then(([status, activation]) => {
          // Keep the last known trust when the projection fails: defaulting
          // to trusted would re-arm a refresh the runtime must reject.
          // 有効化情報の取得に失敗したときは、最後に分かっている信頼状態を維持する:
          // 「信頼済み」を既定にすると、ランタイムが拒否するはずの再読み込みを再び有効にしてしまう。
          if (activation) {
            setWorkspaceTrusted(activation.trusted);
          }
          const activations = new Map(
            (activation?.extensions ?? []).map((entry) => [
              entry.extensionId,
              entry,
            ]),
          );
          const nextExtensions = (status.extensions ?? []).map(
            (extension): ManagedExtensionEntry => {
              const entry = activations.get(extension.id);
              return entry
                ? {
                    ...extension,
                    defaultActivation: entry.defaultActivation,
                    workspaceActivation: entry.workspaceActivation ?? 'inherit',
                  }
                : extension;
            },
          );
          // 【補足】アンインストール処理中の拡張機能が新しい一覧から消えていても、完了するまでは
          // 現在の項目を残しておく（詳細画面が途中で閉じてしまうのを防ぐ）。
          setExtensions((current) => {
            const uninstallName = uninstallInFlightNameRef.current;
            if (
              !uninstallName ||
              nextExtensions.some(
                (extension) => extension.name === uninstallName,
              )
            ) {
              return nextExtensions;
            }
            const uninstallingExtension = current.find(
              (extension) => extension.name === uninstallName,
            );
            return uninstallingExtension
              ? [...nextExtensions, uninstallingExtension]
              : nextExtensions;
          });
          if (!preserveMessage) {
            setMessageOwner(null);
            setMessageTone(status.errors?.[0] ? 'error' : 'info');
            setMessage(status.errors?.[0]?.error ?? null);
          }
          setSelectedName((name) =>
            name && uninstallInFlightNameRef.current === name
              ? name
              : preserveSelectedExtensionName(name, nextExtensions),
          );
          // Resolve the trust this load observed so awaiting callers decide
          // on the fresh value, not the render-time state snapshot.
          // この読み込みで観測した信頼状態を Promise の結果として返し、await している呼び出し側が
          // 描画時点の state のスナップショットではなく最新の値で判断できるようにする。
          return activation ? activation.trusted : null;
        })
        .catch((error: unknown) => {
          if (!preserveMessage) {
            setMessageOwner(null);
            setMessageTone('error');
            setMessage(error instanceof Error ? error.message : String(error));
          }
        })
        .finally(() => setLoading(false));
    },
    [actions, workspace.client, targetWorkspaceCwd, splitExtensionDetails],
  );

  useEffect(() => {
    void load();
  }, [load]);

  // 【補足】画面を開いた時点でデーモン上で実行中の操作を復元する（ページ再読み込みや別タブで開始された
  // 操作に追従するため）。進行中のインストール/変更操作があれば pendingInstall/pendingMutation に採用し、
  // 下のポーリング effect が動き出す。失敗時は 2 秒から最大 30 秒まで倍々で待って再試行
  // （指数バックオフ, exponential backoff）。復元が終わるまで（operationsRecovered=false）操作ボタンは無効。
  // cleanup 関数で cancelled を立て、アンマウント後に state を更新しないようにしている。
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retryDelay = 2000;
    const recover = async () => {
      try {
        const { operations } = await actions.activeExtensionOperations();
        if (cancelled) return;
        const activeInstall = operations
          .filter((operation) => operation.operation === 'install')
          .sort((left, right) => right.createdAt - left.createdAt)[0];
        if (activeInstall) {
          setPendingInstall(
            (current) =>
              current ?? {
                operationId: activeInstall.operationId,
                source:
                  activeInstall.source ?? activeInstall.name ?? 'extension',
              },
          );
        }
        // `refresh` reconciles the runtime; adopting it would lock the page
        // behind an action the user never started.
        // `refresh` はランタイムの整合処理であり、これを採用するとユーザーが始めていない操作のせいで
        // ページがロックされてしまう。そのため install と refresh 以外の操作だけを採用する。
        const activeMutation = operations.find(
          (operation) =>
            operation.operation !== 'install' &&
            operation.operation !== 'refresh',
        );
        if (activeMutation) {
          mutationInFlightRef.current = true;
          if (activeMutation.operation === 'uninstall') {
            uninstallInFlightNameRef.current =
              activeMutation.name ?? 'extension';
          }
          setPendingMutation(
            (current) =>
              current ?? {
                operationId: activeMutation.operationId,
                name: activeMutation.name ?? 'extension',
                operation: activeMutation.operation,
              },
          );
          setBusyName((current) => current ?? activeMutation.name ?? null);
        }
        setRecoveryError(null);
        setOperationsRecovered(true);
      } catch (error) {
        if (!cancelled) {
          setRecoveryError(
            error instanceof Error ? error.message : String(error),
          );
          timer = setTimeout(() => void recover(), retryDelay);
          retryDelay = Math.min(retryDelay * 2, 30_000);
        }
      }
    };
    void recover();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [actions]);

  // 【補足】ワークスペースのイベント（SSE 等）で拡張機能の変更が通知されるとバージョン番号が増える。
  // 変化を検知したら更新状態のキャッシュを捨てて、メッセージを保持したまま一覧を再読み込みする。
  const extensionsVersionRef = useRef(signals?.extensionsVersion ?? 0);
  useEffect(() => {
    const version = signals?.extensionsVersion ?? 0;
    if (version !== extensionsVersionRef.current) {
      extensionsVersionRef.current = version;
      setUpdateStates({});
      void load(true);
    }
  }, [load, signals?.extensionsVersion]);

  // 【補足】インストール操作のポーリング。operationId の状態を 1 秒ごとに取得し、
  //   - waiting_for_input: 入力待ちダイアログを表示し、5 秒間隔で状態確認を続ける
  //   - failed: エラー表示して終了
  //   - succeeded / succeeded_with_refresh_error: 完了表示（後者はランタイム再読込失敗の警告）して一覧再読込
  //   - それ以外（実行中）: 進行中メッセージを出して継続
  // 通信エラー時は 1 秒から最大 30 秒までの指数バックオフで再試行し、404（操作が存在しない）なら諦める。
  useEffect(() => {
    if (!pendingInstall) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retryDelay = 1000;
    const poll = async () => {
      try {
        const operation = await actions.extensionOperationStatus(
          pendingInstall.operationId,
        );
        if (cancelled) return;
        retryDelay = 1000;
        if (operation.status === 'waiting_for_input') {
          if (operation.interaction) {
            showInteraction(
              operation.operationId,
              operation.interaction,
              'install',
            );
            timer = setTimeout(() => void poll(), 5000);
          } else {
            setMessageTone('error');
            setMessage(t('extensions.manage.operationFailed'));
            clearInteraction(pendingInstall.operationId);
            setPendingInstall(null);
          }
          return;
        }
        if (operation.status === 'failed') {
          setMessageTone('error');
          setMessage(
            t('extensions.install.failed', {
              source: pendingInstall.source,
              error: operation.error ?? '',
            }),
          );
          clearInteraction(pendingInstall.operationId);
          setPendingInstall(null);
          return;
        }
        if (
          operation.status === 'succeeded' ||
          operation.status === 'succeeded_with_refresh_error'
        ) {
          setMessageTone(
            operation.status === 'succeeded_with_refresh_error'
              ? 'error'
              : 'success',
          );
          setMessage(
            operation.status === 'succeeded_with_refresh_error'
              ? t('extensions.manage.refreshFailed', {
                  error: operation.result?.error ?? '',
                })
              : t('extensions.install.installed', {
                  name: operation.result?.name ?? pendingInstall.source,
                }),
          );
          clearInteraction(pendingInstall.operationId);
          setPendingInstall(null);
          void load(true);
          return;
        }
        setMessageTone('progress');
        setMessage(
          t('extensions.install.started', {
            source: pendingInstall.source,
          }),
        );
        timer = setTimeout(() => void poll(), 1000);
      } catch (error) {
        if (cancelled) return;
        setMessageTone('error');
        setMessage(error instanceof Error ? error.message : String(error));
        if (error instanceof DaemonHttpError && error.status === 404) {
          clearInteraction(pendingInstall.operationId);
          setPendingInstall(null);
          return;
        }
        timer = setTimeout(() => void poll(), retryDelay);
        retryDelay = Math.min(retryDelay * 2, 30_000);
      }
    };

    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [actions, clearInteraction, load, pendingInstall, showInteraction, t]);

  // 【補足】入力待ちダイアログでの回答をデーモンへ送る。成功・失敗どちらでもダイアログを閉じ、
  // pendingInstall/pendingMutation を同じ内容の新しいオブジェクトで置き換えることで、
  // 依存配列の変化によりポーリング effect を再起動させる（すぐに次の状態を取りに行くため）。
  const submitInteraction = useCallback(
    (response: ExtensionInteractionResponse) => {
      if (!pendingInteraction) return;
      const owner = pendingInteraction.owner;
      const restartPolling = () => {
        if (owner === 'install') {
          setPendingInstall((current) => (current ? { ...current } : current));
        } else {
          setPendingMutation((current) => (current ? { ...current } : current));
        }
      };
      setSubmittingInteraction(true);
      actions
        .respondToExtensionInteraction(
          pendingInteraction.operationId,
          pendingInteraction.interaction.id,
          response,
          connection.clientId,
        )
        .then(() => {
          clearInteraction(pendingInteraction.operationId);
          restartPolling();
        })
        .catch((error: unknown) => {
          setMessageTone('error');
          setMessage(error instanceof Error ? error.message : String(error));
          clearInteraction(pendingInteraction.operationId);
          restartPolling();
        })
        .finally(() => setSubmittingInteraction(false));
    },
    [actions, clearInteraction, connection.clientId, pendingInteraction],
  );

  // 【補足】変更操作（有効化・無効化・更新・アンインストール）のポーリング。流れはインストール用と同じだが、
  // 終了時に busyName・mutationInFlightRef・uninstallInFlightNameRef を解除し、
  // アンインストール成功なら選択を解除して一覧に戻り、更新成功ならその拡張機能の更新状態キャッシュを消す。
  useEffect(() => {
    if (!pendingMutation) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retryDelay = 1000;
    const poll = async () => {
      try {
        const operation = await actions.extensionOperationStatus(
          pendingMutation.operationId,
        );
        if (cancelled) return;
        retryDelay = 1000;
        if (operation.status === 'waiting_for_input') {
          if (operation.interaction) {
            showInteraction(
              operation.operationId,
              operation.interaction,
              'mutation',
            );
            timer = setTimeout(() => void poll(), 5000);
          } else {
            setMessageTone('error');
            setMessage(t('extensions.manage.operationFailed'));
            clearInteraction(pendingMutation.operationId);
            setPendingMutation(null);
            setBusyName(null);
            mutationInFlightRef.current = false;
            if (pendingMutation.operation === 'uninstall') {
              uninstallInFlightNameRef.current = null;
              void load(true);
            }
          }
          return;
        }
        if (operation.status === 'failed') {
          setMessageTone('error');
          setMessage(operation.error ?? t('extensions.manage.operationFailed'));
          clearInteraction(pendingMutation.operationId);
          setPendingMutation(null);
          setBusyName(null);
          mutationInFlightRef.current = false;
          if (operation.operation === 'uninstall') {
            uninstallInFlightNameRef.current = null;
            void load(true);
          }
          return;
        }
        if (
          operation.status === 'succeeded' ||
          operation.status === 'succeeded_with_refresh_error'
        ) {
          if (operation.status === 'succeeded_with_refresh_error') {
            setMessageTone('error');
            setMessage(
              t('extensions.manage.refreshFailed', {
                error: operation.result?.error ?? '',
              }),
            );
          } else if (operation.operation === 'uninstall') {
            setMessage(null);
          } else {
            setMessageTone('success');
            setMessage(
              mutationSuccessMessage(
                operation.operation,
                pendingMutation.name,
                t,
              ),
            );
          }
          clearInteraction(pendingMutation.operationId);
          setPendingMutation(null);
          setBusyName(null);
          mutationInFlightRef.current = false;
          if (operation.operation === 'uninstall') {
            uninstallInFlightNameRef.current = null;
            setMessageOwner(null);
            setSelectedName(null);
          }
          if (operation.operation === 'update') {
            setUpdateStates((current) => {
              const next = { ...current };
              delete next[pendingMutation.name];
              return next;
            });
          }
          void load(true);
          return;
        }
        setMessageTone('progress');
        setMessage(
          mutationMessage(operation.operation, pendingMutation.name, t),
        );
        timer = setTimeout(() => void poll(), 1000);
      } catch (error) {
        if (cancelled) return;
        setMessageTone('error');
        setMessage(error instanceof Error ? error.message : String(error));
        if (error instanceof DaemonHttpError && error.status === 404) {
          clearInteraction(pendingMutation.operationId);
          setPendingMutation(null);
          setBusyName(null);
          mutationInFlightRef.current = false;
          if (pendingMutation.operation === 'uninstall') {
            uninstallInFlightNameRef.current = null;
            void load(true);
          }
          return;
        }
        timer = setTimeout(() => void poll(), retryDelay);
        retryDelay = Math.min(retryDelay * 2, 30_000);
      }
    };

    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [actions, clearInteraction, load, pendingMutation, showInteraction, t]);

  const refreshList = useCallback(() => {
    setRefreshError(null);
    setMessageOwner(null);
    setMessageTone('info');
    setMessage(null);
    void load();
  }, [load]);

  // 【補足】更新確認。デーモンは全拡張機能の更新状態をまとめて返すので、それで updateStates を置き換え、
  // 指定した拡張機能の状態をメッセージに表示する。
  const checkUpdates = useCallback(
    (name: string) => {
      setCheckingName(name);
      setRefreshError(null);
      setMessageOwner(selectedName === name ? name : null);
      setMessageTone('info');
      setMessage(null);
      setUpdateStates((current) => ({
        ...current,
        [name]: 'checking for updates',
      }));
      actions
        .checkExtensionUpdates(connection.clientId)
        .then((result) => {
          setUpdateStates(result.states);
          setMessage(updateLabel(result.states[name], t));
        })
        .catch((error: unknown) => {
          setUpdateStates((current) => ({ ...current, [name]: 'error' }));
          setMessageTone('error');
          setMessage(error instanceof Error ? error.message : String(error));
        })
        .finally(() => setCheckingName(null));
    },
    [actions, connection.clientId, selectedName, t],
  );

  // 【補足】インストール開始。アーカイブなら "upload:<ファイル名>" を表示用 source とする。
  // 入力不正、操作の復元前、他の操作が進行中のいずれかなら何もしない（多重実行防止）。
  // consent: true はユーザーがインストールに同意したことをデーモンに伝えるフラグ【推測】。
  // 開始に成功すると operationId を pendingInstall に入れ、ポーリング effect が後続を引き継ぐ。
  const installExtension = useCallback(() => {
    const source =
      installMethod === 'archive'
        ? installArchive
          ? `upload:${installArchive.name}`
          : ''
        : installSource.trim();
    const clientId = connection.clientId;
    if (
      !source ||
      (installMethod === 'archive' &&
        (!installArchive ||
          installArchive.size === 0 ||
          installArchive.size > MAX_EXTENSION_ARCHIVE_BYTES ||
          !isValidExtensionArchiveFilename(installArchive.name))) ||
      !operationsRecovered ||
      pendingInstall ||
      pendingMutation ||
      mutationInFlightRef.current
    )
      return;
    setInstalling(true);
    setRefreshError(null);
    setMessageOwner(null);
    setMessageTone('progress');
    setMessage(null);
    const installingOperation =
      installMethod === 'archive'
        ? actions.installExtensionArchive(
            {
              archive: installArchive!,
              filename: installArchive!.name,
              consent: true,
            },
            clientId,
          )
        : actions.installExtension({ source, consent: true }, clientId);
    installingOperation
      .then((result) => {
        setPendingInstall({ operationId: result.operationId, source });
        setInstallSource('');
        setInstallArchive(null);
        if (archiveInputRef.current) archiveInputRef.current.value = '';
        setInstallMethod('source');
        setInstallOpen(false);
      })
      .catch((error: unknown) => {
        setMessageTone('error');
        setMessage(error instanceof Error ? error.message : String(error));
      })
      .finally(() => setInstalling(false));
  }, [
    actions,
    connection.clientId,
    installArchive,
    installMethod,
    installSource,
    operationsRecovered,
    pendingInstall,
    pendingMutation,
  ]);

  // 【補足】変更操作の共通実行関数。run() はデーモン API 呼び出し（clientId を受け取る）。
  // 戻り値に operationId があれば pendingMutation に入れて非同期操作としてポーリングに引き継ぎ、
  // 無ければ（同期的に完了する古い API など）その場で後始末して一覧を再読み込みする。
  // 他の操作が進行中なら false を返して何もしない（呼び出し側はそれでダイアログを閉じるか判断する）。
  const runMutation = useCallback(
    (
      name: string,
      run: (clientId?: string) => Promise<unknown>,
      options: { operation?: string; startMessage?: string } = {},
    ): boolean => {
      const clientId = connection.clientId;
      if (
        !operationsRecovered ||
        pendingInstall ||
        pendingMutation ||
        checkingName ||
        mutationInFlightRef.current
      ) {
        return false;
      }
      mutationInFlightRef.current = true;
      if (options.operation === 'uninstall') {
        uninstallInFlightNameRef.current = name;
      }
      setBusyName(name);
      setRefreshError(null);
      setMessageOwner(selectedName === name ? name : null);
      setMessageTone('progress');
      setMessage(options.startMessage ?? null);
      let startedPolling = false;
      run(clientId)
        .then((result) => {
          const operationId =
            result &&
            typeof result === 'object' &&
            'operationId' in result &&
            typeof result.operationId === 'string'
              ? result.operationId
              : undefined;
          if (operationId) {
            startedPolling = true;
            setPendingMutation({
              operationId,
              name,
              operation: options.operation,
            });
            return;
          }
          setMessage(t('extensions.manage.queued', { name }));
        })
        .catch((error: unknown) => {
          setMessageTone('error');
          setMessage(error instanceof Error ? error.message : String(error));
        })
        .finally(() => {
          if (!startedPolling) {
            mutationInFlightRef.current = false;
            setBusyName(null);
            if (options.operation === 'uninstall') {
              uninstallInFlightNameRef.current = null;
            }
            void load(true);
          }
        });
      return true;
    },
    [
      connection.clientId,
      checkingName,
      load,
      operationsRecovered,
      pendingInstall,
      pendingMutation,
      selectedName,
      t,
    ],
  );

  // 【補足】ユーザー既定（scope='user'）またはワークスペース別（scope='workspace'）の有効化状態を変更する。
  // 'inherit' はワークスペースの上書きを解除してユーザー既定に従わせる。
  // 手順: 1) API 呼び出し → 2) waitForExtensionOperation() で完了待ち → 3) 一覧再読み込みで最新の信頼状態を得る
  //       → 4) 必要ならランタイムの明示的な再読み込みを発火（結果は待たない）。
  const setScopeActivation = useCallback(
    async (
      extension: ManagedExtensionEntry,
      scope: Scope,
      activation: 'inherit' | ExtensionActivationState,
    ) => {
      if (
        busyName ||
        pendingInstall ||
        pendingMutation ||
        checkingName ||
        !targetWorkspaceCwd
      ) {
        return;
      }
      const operation =
        activation === 'enabled'
          ? 'enable'
          : activation === 'disabled'
            ? 'disable'
            : 'inherit';
      setRefreshError(null);
      setBusyName(extension.name);
      setMessageOwner(extension.name);
      setMessageTone('progress');
      setMessage(
        operation === 'inherit'
          ? t('extensions.manage.inheriting', { name: extension.name })
          : mutationMessage(operation, extension.name, t),
      );
      try {
        const result =
          scope === 'user'
            ? await workspace.client.setExtensionDefaultActivation(
                extension.id,
                activation as ExtensionActivationState,
              )
            : activation === 'inherit'
              ? await workspace.client
                  .workspaceByCwd(targetWorkspaceCwd)
                  .clearExtensionActivation(extension.id)
              : await workspace.client
                  .workspaceByCwd(targetWorkspaceCwd)
                  .setExtensionActivation(extension.id, activation);
        const completed =
          await workspace.client.waitForExtensionOperation(result);
        if (completed.status === 'failed') {
          throw new Error(
            completed.error ?? t('extensions.manage.operationFailed'),
          );
        }
        const observedTrust = (await load(true)) ?? workspaceTrusted;
        setMessageTone('success');
        setMessage(
          operation === 'inherit'
            ? t('extensions.manage.inherited', { name: extension.name })
            : mutationSuccessMessage(operation, extension.name, t),
        );
        // An untrusted runtime rejects this refresh; the reconciler is the
        // only path that can serve it.
        // 信頼されていないランタイムはこの再読み込みを拒否する。その場合はデーモンの整合処理
        // （reconciler）だけが反映できる。
        if (activationRequiresExplicitRefresh && observedTrust) {
          // A rejection from a superseded refresh must not evict the banner
          // of the refresh that is still current.
          // 古くなった（後続に置き換えられた）再読み込みの失敗で、まだ最新である再読み込みの
          // バナーを消してはならない。
          // 【補足】そのため連番トークンを発行し、失敗時に最新トークンと一致するときだけエラーを表示する。
          const refreshToken = ++refreshTokenRef.current;
          void workspace.client
            .workspaceByCwd(targetWorkspaceCwd)
            .refreshExtensionRuntime()
            .catch((error: unknown) => {
              if (refreshToken !== refreshTokenRef.current) {
                return;
              }
              setRefreshError({
                name: extension.name,
                text: t('extensions.manage.refreshFailed', {
                  error: error instanceof Error ? error.message : String(error),
                }),
              });
            });
        }
      } catch (error) {
        setMessageTone('error');
        setMessage(error instanceof Error ? error.message : String(error));
      } finally {
        setBusyName(null);
      }
    },
    [
      activationRequiresExplicitRefresh,
      busyName,
      checkingName,
      load,
      pendingInstall,
      pendingMutation,
      t,
      workspace.client,
      targetWorkspaceCwd,
      workspaceTrusted,
    ],
  );

  const selectedExtension = useMemo(
    () => extensions.find((extension) => extension.name === selectedName),
    [extensions, selectedName],
  );

  // 【補足】詳細を別 API で取得するデーモンの場合、選択が変わるたびに詳細を読み込む。
  // detailRetry を依存に含めているので、再試行ボタンでこの値を増やすと再取得される。
  useEffect(() => {
    if (!splitExtensionDetails || !selectedExtension) return;
    let cancelled = false;
    setDetailResult(null);
    void actions.loadExtensionDetails(selectedExtension.name).then(
      (entry) => {
        if (!cancelled) setDetailResult({ summary: selectedExtension, entry });
      },
      (error: unknown) => {
        if (!cancelled) {
          setDetailResult({
            summary: selectedExtension,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [actions, selectedExtension, splitExtensionDetails, detailRetry]);

  useEffect(() => {
    embedded?.onDetailChange(Boolean(selectedExtension));
  }, [embedded, selectedExtension]);

  const filteredExtensions = useMemo(
    () => filterExtensions(extensions, query),
    [extensions, query],
  );

  const archiveTooLarge =
    installArchive !== null &&
    installArchive.size > MAX_EXTENSION_ARCHIVE_BYTES;
  const archiveEmpty = installArchive !== null && installArchive.size === 0;
  const archiveInvalid =
    installArchive !== null &&
    !isValidExtensionArchiveFilename(installArchive.name);
  const installInputReady =
    installMethod === 'archive'
      ? installArchive !== null &&
        !archiveTooLarge &&
        !archiveEmpty &&
        !archiveInvalid
      : Boolean(installSource.trim());

  // 【補足】詳細から一覧へ戻る。戻った後、直前に見ていた拡張機能のカードにフォーカスを戻す
  // （キーボード操作やスクリーンリーダーの利用者が位置を見失わないためのアクセシビリティ配慮）。
  const returnToList = useCallback(() => {
    returnFocusNameRef.current = selectedName;
    setSelectedName(null);
  }, [selectedName]);

  useEffect(() => {
    if (selectedName || !returnFocusNameRef.current) return;
    cardRefs.current.get(returnFocusNameRef.current)?.focus();
    returnFocusNameRef.current = null;
  }, [selectedName]);

  const standaloneNavigation = (
    <Breadcrumb className="sticky -top-4 z-10 -mx-5 -mt-4 border-b bg-background px-5 py-3">
      <BreadcrumbList className="text-base">
        <BreadcrumbItem>
          <Button
            variant="ghost"
            size="icon"
            onClick={onClose}
            aria-label={t('common.back')}
          >
            <ArrowLeftIcon />
          </Button>
        </BreadcrumbItem>
        <BreadcrumbItem>
          {selectedExtension ? (
            <BreadcrumbLink asChild>
              <button type="button" onClick={returnToList}>
                {t('extensions.manage.title')}
              </button>
            </BreadcrumbLink>
          ) : (
            <BreadcrumbPage>{t('extensions.manage.title')}</BreadcrumbPage>
          )}
        </BreadcrumbItem>
        {selectedExtension ? <BreadcrumbSeparator /> : null}
        {selectedExtension ? (
          <BreadcrumbItem>
            <BreadcrumbPage>{extensionTitle(selectedExtension)}</BreadcrumbPage>
          </BreadcrumbItem>
        ) : null}
      </BreadcrumbList>
    </Breadcrumb>
  );
  const navigation = embedded ? (
    selectedExtension ? (
      <div className="sticky -top-4 z-10 -mx-5 -mt-4 flex flex-wrap items-center justify-between gap-3 border-b bg-background px-5 py-3">
        <Breadcrumb>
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
                <button type="button" onClick={embedded.onRoot}>
                  {t('extensions.manage.title')}
                </button>
              </BreadcrumbLink>
            </BreadcrumbItem>
            <BreadcrumbSeparator />
            <BreadcrumbItem>
              <BreadcrumbPage>
                {extensionTitle(selectedExtension)}
              </BreadcrumbPage>
            </BreadcrumbItem>
          </BreadcrumbList>
        </Breadcrumb>
        {workspaceControl}
      </div>
    ) : null
  ) : (
    standaloneNavigation
  );

  // Hoisted so both views show it beside the activation success it qualifies.
  // 一覧・詳細の両方の画面で、対応する有効化成功メッセージの横に表示できるよう、ここで先に作っておく。
  const refreshNotice = refreshError ? (
    <ManagementNotice
      tone="error"
      noticeKey={refreshError.text}
      closeLabel={t('common.close')}
      onDismiss={() => setRefreshError(null)}
      className="break-words"
    >
      {refreshError.text}
    </ManagementNotice>
  ) : null;

  // 【補足】ここから描画。拡張機能が選択されていれば詳細画面、そうでなければ一覧画面を返す。
  // currentDetail は「今選択中の拡張機能について取得した詳細」かどうかを参照の同一性で確認している。
  if (selectedExtension) {
    const currentDetail =
      detailResult?.summary === selectedExtension ? detailResult : null;
    const details = splitExtensionDetails
      ? currentDetail?.entry?.details
      : selectedExtension.details;
    const detailsLoading = splitExtensionDetails && !currentDetail;
    const detailsError = splitExtensionDetails
      ? currentDetail?.error
      : undefined;
    const updateState =
      updateStates[selectedExtension.name] ?? selectedExtension.updateState;
    const busy =
      !operationsRecovered ||
      pendingInstall !== null ||
      busyName !== null ||
      pendingMutation !== null;
    const checking = checkingName === selectedExtension.name;
    const userActivation = selectedExtension.defaultActivation;
    const workspaceActivation = selectedExtension.workspaceActivation;
    const activationUnavailable =
      userActivation === undefined || workspaceActivation === undefined;
    const commands = details?.commands ?? [];
    const skills = details?.skills ?? [];
    const agents = details?.agents ?? [];
    const mcpServers = details?.mcpServers ?? [];
    const contextFiles = details?.contextFiles ?? [];

    return (
      <div className="flex w-full flex-col gap-6 pb-8">
        {navigation}
        <div className="flex w-full flex-col gap-6">
          <div className="flex items-center gap-4">
            <div className="flex size-12 shrink-0 items-center justify-center rounded-xl bg-muted">
              <PackageIcon />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="break-words text-xl font-semibold">
                  {extensionTitle(selectedExtension)}
                </h1>
                <Badge variant="outline">v{selectedExtension.version}</Badge>
                <Badge
                  variant="secondary"
                  className={
                    extensionIsActive(selectedExtension)
                      ? 'bg-[var(--success-bg)] text-[var(--success-color)]'
                      : undefined
                  }
                >
                  {statusLabel(selectedExtension, t)}
                </Badge>
              </div>
            </div>
            <DropdownMenu open={actionsOpen} onOpenChange={setActionsOpen}>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  disabled={busy || checking}
                  aria-label={t('extensions.manage.actions')}
                >
                  {busy || checking ? <Spinner /> : <EllipsisVerticalIcon />}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuGroup>
                  <DropdownMenuItem
                    disabled={busy || checkingName !== null}
                    onSelect={() => checkUpdates(selectedExtension.name)}
                  >
                    {t('extensions.manage.checkUpdates')}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={
                      busy || checking || updateState !== UPDATE_AVAILABLE
                    }
                    onSelect={() =>
                      runMutation(
                        selectedExtension.name,
                        (clientId) =>
                          actions.updateExtension(
                            selectedExtension.name,
                            clientId,
                          ),
                        {
                          operation: 'update',
                          startMessage: mutationMessage(
                            'update',
                            selectedExtension.name,
                            t,
                          ),
                        },
                      )
                    }
                  >
                    {t('extensions.manage.update')}
                  </DropdownMenuItem>
                </DropdownMenuGroup>
                <DropdownMenuSeparator />
                <DropdownMenuGroup>
                  <DropdownMenuItem
                    variant="destructive"
                    disabled={busy || checking}
                    onSelect={(event) => {
                      event.preventDefault();
                      setActionsOpen(false);
                      setUninstallName(selectedExtension.name);
                    }}
                  >
                    {t('extensions.manage.uninstallAction')}
                  </DropdownMenuItem>
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>

          {messageOwner === selectedExtension.name && message ? (
            <ManagementNotice
              tone={messageTone}
              noticeKey={message}
              closeLabel={t('common.close')}
              onDismiss={() => setMessage(null)}
              className="break-words"
            >
              {message}
            </ManagementNotice>
          ) : null}

          {refreshError?.name === selectedExtension.name ? refreshNotice : null}

          {activationUnavailable ? (
            <Alert variant="destructive">
              <AlertCircleIcon />
              <AlertDescription>
                {t('extensions.manage.setting.unavailableDescription')}
              </AlertDescription>
            </Alert>
          ) : null}

          <Card className="gap-0 py-1">
            <CardContent className="flex flex-col p-0">
              <div className="flex items-center justify-between gap-4 px-4 py-3">
                <div className="min-w-0">
                  <p className="font-medium">
                    {t('extensions.manage.userSetting')}
                  </p>
                  <p className="text-sm text-muted-foreground">
                    {t('extensions.manage.userSettingDescription')}
                  </p>
                </div>
                <Select
                  value={userActivation}
                  disabled={busy || checking || activationUnavailable}
                  onValueChange={(value) =>
                    void setScopeActivation(
                      selectedExtension,
                      'user',
                      value as ExtensionActivationState,
                    )
                  }
                >
                  <SelectTrigger className="w-28 shrink-0">
                    <SelectValue
                      placeholder={t('extensions.manage.setting.unknown')}
                    />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="enabled">
                      {t('extensions.manage.setting.enabled')}
                    </SelectItem>
                    <SelectItem value="disabled">
                      {t('extensions.manage.setting.disabled')}
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <Separator />
              <div className="flex items-center justify-between gap-4 px-4 py-3">
                <div className="min-w-0">
                  <p className="font-medium">
                    {t('extensions.manage.workspaceSetting')}
                  </p>
                  <p className="text-sm text-muted-foreground">
                    {t('extensions.manage.workspaceSettingDescription')}
                  </p>
                </div>
                <Select
                  value={workspaceActivation}
                  disabled={busy || checking || activationUnavailable}
                  onValueChange={(value) =>
                    void setScopeActivation(
                      selectedExtension,
                      'workspace',
                      value as 'inherit' | ExtensionActivationState,
                    )
                  }
                >
                  <SelectTrigger className="w-28 shrink-0">
                    <SelectValue
                      placeholder={t('extensions.manage.setting.unknown')}
                    />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="inherit">
                      {t('extensions.manage.setting.default')}
                    </SelectItem>
                    <SelectItem value="enabled">
                      {t('extensions.manage.setting.enabled')}
                    </SelectItem>
                    <SelectItem value="disabled">
                      {t('extensions.manage.setting.disabled')}
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </CardContent>
          </Card>

          {detailsLoading ? (
            <div role="status" className="flex items-center gap-2">
              <Spinner /> {t('common.loading')}
            </div>
          ) : detailsError ? (
            <Alert variant="destructive">
              <AlertDescription>
                {detailsError}
                <Button
                  variant="outline"
                  onClick={() => setDetailRetry((value) => value + 1)}
                >
                  {t('common.retry')}
                </Button>
              </AlertDescription>
            </Alert>
          ) : (
            <Tabs defaultValue="overview">
              <TabsList className="max-w-full overflow-x-auto">
                <TabsTrigger value="overview">
                  {t('extensions.manage.overview')}
                </TabsTrigger>
                <TabsTrigger value="commands">
                  {trimDialogLabel(t('extensions.manage.commands'))}{' '}
                  {commands.length}
                </TabsTrigger>
                <TabsTrigger value="skills">
                  {trimDialogLabel(t('extensions.manage.skills'))}{' '}
                  {skills.length}
                </TabsTrigger>
                <TabsTrigger value="agents">
                  {trimDialogLabel(t('extensions.manage.agents'))}{' '}
                  {agents.length}
                </TabsTrigger>
                <TabsTrigger value="mcp">
                  {trimDialogLabel(t('extensions.manage.mcpServers'))}{' '}
                  {mcpServers.length}
                </TabsTrigger>
                <TabsTrigger value="context">
                  {trimDialogLabel(t('extensions.manage.contextFiles'))}{' '}
                  {contextFiles.length}
                </TabsTrigger>
              </TabsList>
              <TabsContent value="overview" className="pt-4">
                <Card>
                  <CardHeader>
                    <CardTitle>{t('extensions.manage.overview')}</CardTitle>
                    {selectedExtension.description ? (
                      <CardDescription>
                        {selectedExtension.description}
                      </CardDescription>
                    ) : null}
                  </CardHeader>
                  <CardContent className="grid gap-6 sm:grid-cols-2">
                    <DetailField
                      label={t('extensions.manage.name')}
                      value={selectedExtension.name}
                    />
                    <DetailField
                      label={t('extensions.manage.version')}
                      value={selectedExtension.version}
                    />
                    <DetailField
                      label={t('extensions.manage.status')}
                      value={statusLabel(selectedExtension, t)}
                    />
                    <DetailField
                      label={t('extensions.manage.source')}
                      value={selectedExtension.source ?? '-'}
                    />
                    <DetailField
                      label={t('extensions.manage.path')}
                      value={selectedExtension.path}
                    />
                    <DetailField
                      label={t('extensions.manage.updateStatus')}
                      value={updateLabel(updateState, t)}
                    />
                    <DetailField
                      label={t('extensions.manage.installType')}
                      value={selectedExtension.installType ?? '-'}
                    />
                    <DetailField
                      label={t('extensions.manage.origin')}
                      value={selectedExtension.originSource ?? '-'}
                    />
                    <DetailField
                      label={t('extensions.manage.settings')}
                      value={(details?.settings ?? []).join(', ') || '-'}
                    />
                  </CardContent>
                </Card>
              </TabsContent>
              <TabsContent value="commands" className="pt-4">
                <CapabilityList
                  items={commands}
                  empty={t('extensions.manage.emptyCommands')}
                  icon={CommandIcon}
                />
              </TabsContent>
              <TabsContent value="skills" className="pt-4">
                <CapabilityList
                  items={skills}
                  empty={t('extensions.manage.emptySkills')}
                  icon={SparklesIcon}
                />
              </TabsContent>
              <TabsContent value="agents" className="pt-4">
                <CapabilityList
                  items={agents}
                  empty={t('extensions.manage.emptyAgents')}
                  icon={BotIcon}
                />
              </TabsContent>
              <TabsContent value="mcp" className="pt-4">
                <CapabilityList
                  items={mcpServers}
                  empty={t('extensions.manage.emptyMcpServers')}
                  icon={ServerIcon}
                />
              </TabsContent>
              <TabsContent value="context" className="pt-4">
                <CapabilityList
                  items={contextFiles}
                  empty={t('extensions.manage.emptyContextFiles')}
                  icon={FileTextIcon}
                />
              </TabsContent>
            </Tabs>
          )}
        </div>

        <AlertDialog
          open={uninstallName === selectedExtension.name}
          onOpenChange={(open) => {
            if (!open) setUninstallName(null);
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader className="place-items-start text-left">
              <AlertDialogTitle>
                {t('extensions.manage.uninstallAction')}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {t('extensions.manage.uninstallConfirm', {
                  name: selectedExtension.name,
                })}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                onClick={() => {
                  if (!uninstallName) return;
                  if (
                    runMutation(
                      uninstallName,
                      (clientId) =>
                        actions.uninstallExtension(uninstallName, clientId),
                      {
                        operation: 'uninstall',
                        startMessage: mutationMessage(
                          'uninstall',
                          uninstallName,
                          t,
                        ),
                      },
                    )
                  ) {
                    setUninstallName(null);
                  }
                }}
              >
                {t('extensions.manage.uninstallAction')}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
        <ExtensionInteractionDialog
          pendingInteraction={pendingInteraction}
          submitting={submittingInteraction}
          selectedPlugin={selectedPlugin}
          interactionValue={interactionValue}
          setSelectedPlugin={setSelectedPlugin}
          setInteractionValue={setInteractionValue}
          submit={submitInteraction}
          t={t}
        />
      </div>
    );
  }

  return (
    <div className="flex w-full flex-col gap-6 pb-8">
      {navigation}
      <div className="flex w-full flex-col gap-6">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h1
              ref={initialFocusRef}
              tabIndex={-1}
              className="text-xl font-semibold outline-none"
            >
              {t('extensions.manage.title')}
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              {t('extensions.manage.count', { count: extensions.length })}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button variant="outline" disabled={loading} onClick={refreshList}>
              {loading ? (
                <Spinner />
              ) : (
                <RefreshCwIcon data-icon="inline-start" />
              )}
              {t('common.refresh')}
            </Button>
            <Button
              disabled={
                !operationsRecovered ||
                Boolean(pendingInstall || pendingMutation || busyName)
              }
              onClick={() => setInstallOpen(true)}
            >
              <PlusIcon data-icon="inline-start" />
              {t('extensions.manage.add')}
            </Button>
          </div>
        </div>

        {(messageOwner === null && message) || recoveryError ? (
          <ManagementNotice
            tone={recoveryError ? 'error' : messageTone}
            noticeKey={
              (messageOwner === null ? message : null) ?? recoveryError ?? ''
            }
            closeLabel={t('common.close')}
            onDismiss={() => {
              setMessage(null);
              setRecoveryError(null);
            }}
            className="break-words"
          >
            {(messageOwner === null ? message : null) ?? recoveryError}
          </ManagementNotice>
        ) : null}

        {refreshNotice}

        <div className="relative">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            name="extension-search"
            aria-label={t('extensions.manage.search')}
            autoComplete="off"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('extensions.manage.search')}
            className="pl-9"
          />
        </div>

        {filteredExtensions.length ? (
          <div
            className={styles.extensionGrid}
            data-column-count={Math.min(filteredExtensions.length, 4)}
          >
            {filteredExtensions.map((extension) => {
              const state =
                updateStates[extension.name] ?? extension.updateState;
              return (
                <Card
                  key={extension.id || extension.name}
                  ref={(node) => {
                    if (node) cardRefs.current.set(extension.name, node);
                    else cardRefs.current.delete(extension.name);
                  }}
                  size="sm"
                  role="button"
                  tabIndex={0}
                  aria-label={extensionTitle(extension)}
                  className="cursor-pointer transition-colors hover:bg-accent/30 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
                  onClick={() => setSelectedName(extension.name)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      setSelectedName(extension.name);
                    }
                  }}
                >
                  <CardHeader className="block">
                    <div className="flex items-start gap-3">
                      <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-muted">
                        <PackageIcon className="size-5" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex min-w-0 items-start justify-between gap-2">
                          <CardTitle className="min-w-0 truncate">
                            {extensionTitle(extension)}
                          </CardTitle>
                          <div className="flex shrink-0 justify-end">
                            <Badge
                              variant="secondary"
                              className={
                                extensionIsActive(extension)
                                  ? 'bg-[var(--success-bg)] text-[10px] text-[var(--success-color)]'
                                  : 'text-[10px]'
                              }
                            >
                              {statusLabel(extension, t)}
                            </Badge>
                          </div>
                        </div>
                        {state === UPDATE_AVAILABLE ? (
                          <div className="mt-1">
                            <Badge className="text-[10px]">
                              {updateLabel(state, t)}
                            </Badge>
                          </div>
                        ) : null}
                        <CardDescription className="mt-1 min-w-0 text-xs">
                          <TooltipProvider delayDuration={300}>
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <span className="block truncate">
                                  {extension.description ||
                                    t('extensions.manage.noDescription')}
                                </span>
                              </TooltipTrigger>
                              <TooltipContent>
                                {extension.description ||
                                  t('extensions.manage.noDescription')}
                              </TooltipContent>
                            </Tooltip>
                          </TooltipProvider>
                        </CardDescription>
                      </div>
                    </div>
                  </CardHeader>
                </Card>
              );
            })}
          </div>
        ) : (
          <Empty className="border">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                {query ? <SearchIcon /> : <BoxIcon />}
              </EmptyMedia>
              <EmptyTitle>
                {query
                  ? t('extensions.manage.noMatches')
                  : t('extensions.manage.empty')}
              </EmptyTitle>
              {!query ? (
                <EmptyDescription>
                  {t('extensions.manage.emptyDescription')}
                </EmptyDescription>
              ) : null}
            </EmptyHeader>
          </Empty>
        )}
      </div>

      <AlertDialog
        open={installOpen}
        onOpenChange={(open) => {
          if (open || !installing) {
            setInstallOpen(open);
            if (!open) {
              setInstallMethod('source');
              setInstallArchive(null);
              if (archiveInputRef.current) archiveInputRef.current.value = '';
            }
          }
        }}
      >
        <AlertDialogContent size="middle">
          <AlertDialogHeader className="place-items-start text-left">
            <AlertDialogTitle>
              {t('extensions.manage.installTitle')}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('extensions.manage.installDescription')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <Tabs
            value={installMethod}
            onValueChange={(value) => setInstallMethod(value as InstallMethod)}
          >
            <TabsList className="grid w-full grid-cols-2">
              <TabsTrigger value="source" disabled={installing}>
                {t('extensions.manage.sourceTab')}
              </TabsTrigger>
              <TabsTrigger value="archive" disabled={installing}>
                {t('extensions.manage.archiveTab')}
              </TabsTrigger>
            </TabsList>
            <TabsContent value="source" className="pt-3">
              <Input
                id="extension-source"
                name="extension-source"
                aria-label={t('extensions.manage.sourceTab')}
                autoComplete="off"
                value={installSource}
                onChange={(event) => setInstallSource(event.target.value)}
                placeholder={t('extensions.manage.sourcePlaceholder')}
              />
            </TabsContent>
            <TabsContent value="archive" className="pt-3">
              <div className="grid gap-2">
                <Input
                  ref={archiveInputRef}
                  id="extension-archive"
                  name="extension-archive"
                  aria-label={t('extensions.manage.archiveSelect')}
                  type="file"
                  accept=".zip,.tar.gz,application/zip,application/gzip"
                  disabled={installing}
                  onChange={(event) =>
                    setInstallArchive(event.target.files?.[0] ?? null)
                  }
                />
                {installArchive ? (
                  <div className="text-xs text-muted-foreground">
                    {t('extensions.manage.archiveSelected', {
                      name: installArchive.name,
                    })}
                  </div>
                ) : null}
                {archiveTooLarge ? (
                  <Alert variant="destructive">
                    <AlertCircleIcon />
                    <AlertDescription>
                      {t('extensions.manage.archiveTooLarge')}
                    </AlertDescription>
                  </Alert>
                ) : null}
                {archiveEmpty ? (
                  <Alert variant="destructive">
                    <AlertCircleIcon />
                    <AlertDescription>
                      {t('extensions.manage.archiveEmpty')}
                    </AlertDescription>
                  </Alert>
                ) : null}
                {archiveInvalid ? (
                  <Alert variant="destructive">
                    <AlertCircleIcon />
                    <AlertDescription>
                      {t('extensions.manage.archiveInvalid')}
                    </AlertDescription>
                  </Alert>
                ) : null}
              </div>
            </TabsContent>
          </Tabs>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={installing}>
              {t('common.cancel')}
            </AlertDialogCancel>
            <Button
              disabled={
                installing ||
                !operationsRecovered ||
                Boolean(pendingInstall || pendingMutation || busyName) ||
                !installInputReady
              }
              onClick={installExtension}
            >
              {installing ? <Spinner /> : null}
              {t('extensions.manage.install')}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <ExtensionInteractionDialog
        pendingInteraction={pendingInteraction}
        submitting={submittingInteraction}
        selectedPlugin={selectedPlugin}
        interactionValue={interactionValue}
        setSelectedPlugin={setSelectedPlugin}
        setInteractionValue={setInteractionValue}
        submit={submitInteraction}
        t={t}
      />
    </div>
  );
}
