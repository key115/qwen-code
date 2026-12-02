/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Web Shell の「チャネル設定」画面（ページ全体）。チャネル＝ DingTalk / Feishu /
// WeCom / WeChat / GitHub / GitLab / Email / Webhook など外部サービスとエージェントをつなぐ連携設定。
// - 親: ../../App.tsx（サイドバーのチャネル設定から表示される）。
// - データ取得・更新は daemon-react-sdk の useChannels（カタログ・インスタンス一覧・作成/更新/削除・起動/停止・
//   ペアリング・QR ログイン）を使う。操作対象のワークスペースを切り替えられる。
// - 画面構成: ワークスペース選択と更新ボタン → 状態アラート（未対応・読み取り専用・読み込み中・エラー）→
//   設定済みチャネルのカード一覧（起動/停止/再起動/編集/削除、サーブ時の自動起動スイッチ）→
//   追加可能なプラットフォーム一覧 → 接続方式の選択ダイアログ → 編集ダイアログ（./ChannelEditorDialog.tsx）→
//   削除確認ダイアログ。
// - WeChat ログイン API（./weixin-auth-api.ts）はここで束ねて編集ダイアログへ渡す。
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Ref,
} from 'react';
import {
  AlertCircleIcon,
  ArrowLeftIcon,
  EllipsisVerticalIcon,
  PencilIcon,
  PlusIcon,
  RadioTowerIcon,
  RefreshCwIcon,
  RotateCwIcon,
  Trash2Icon,
} from 'lucide-react';
import type {
  DaemonChannelInstanceSnapshot,
  DaemonChannelRuntimeState,
  DaemonChannelTypeDescriptor,
  DaemonChannelUpsertRequest,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import {
  useChannels,
  useStatusReport,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { extractErrorDetail } from '../../utils/errorDetail';
import { Alert, AlertDescription, AlertTitle } from '../ui/alert';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '../ui/alert-dialog';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '../ui/card';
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
import { Spinner } from '../ui/spinner';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import { Switch } from '../ui/switch';
import { workspaceLabel } from '../../utils/workspace';
import { ChannelEditorDialog } from './ChannelEditorDialog';
import type { WeixinLoginApi } from './WeixinLoginPanel';
import {
  cancelWeixinLoginFlow,
  getWeixinAccountStatus,
  getWeixinLoginFlow,
  revokeWeixinLogin,
  startWeixinLogin,
} from './weixin-auth-api';
import styles from './ChannelsManagerPage.module.css';
import {
  CHANNEL_METHOD_PLATFORMS,
  isChannelPlatformAvailable,
  isSupportedChannelType,
  PLATFORM_MARKS,
} from './channel-platform';

// 【補足】props:
// - onClose: 戻るボタン押下時（未指定なら戻るボタンを出さない）
// - initialFocusRef: 表示時にフォーカスを当てる見出し要素の ref（アクセシビリティ用）
// - initialWorkspaceCwd / navigationRequest: 外部から特定ワークスペースを開かせる指示。navigationRequest の値が
//   変わるたびに（カウンター的に）選択ワークスペースを切り替え、開いているダイアログを閉じる
interface ChannelsManagerPageProps {
  onClose?: () => void;
  initialFocusRef?: Ref<HTMLHeadingElement>;
  /** This tab's daemon-registered client id, for QR-login attribution. （このタブがデーモンに登録したクライアント ID。QR ログインの帰属（誰が開始したか）に使う） */
  clientId?: string;
  /**
   * The workspace this tab's session belongs to. The client id is registered
   * with that workspace's bridge only, and the daemon validates the header
   * against the *target* workspace's bridge — so sending it while managing a
   * different workspace is a hard `400 invalid_client_id`.
   *
   * 日本語
   * このタブのセッションが属するワークスペース。クライアント ID はそのワークスペースのブリッジにだけ登録されており、
   * デーモンはヘッダーを *対象* ワークスペースのブリッジに照らして検証する — したがって別のワークスペースを管理中に
   * 送ると、確実に `400 invalid_client_id` になる。
   */
  sessionWorkspaceCwd?: string;
  initialWorkspaceCwd?: string;
  navigationRequest?: number;
}

// 【補足】チャネルカード上の操作種別（startup は「サーブ時に自動起動」スイッチの切り替え）。
type ChannelAction = 'start' | 'stop' | 'restart' | 'startup';

// 【補足】操作エラーの保存キー。ワークスペース + チャネル名を NUL 文字（\0）で連結し、名前の衝突を避けている。
function actionErrorKey(workspaceCwd: string | undefined, name: string) {
  return `${workspaceCwd ?? ''}\0${name}`;
}

// 【補足】チャネルの実行状態 → 表示ラベル / 説明文の i18n キー。Record 型なので状態が増えたら型エラーで気付ける。
const STATUS_KEYS: Record<DaemonChannelRuntimeState['state'], string> = {
  stopped: 'channels.status.stopped',
  starting: 'channels.status.starting',
  connected: 'channels.status.connected',
  partial: 'channels.status.partial',
  error: 'channels.status.error',
};

const STATUS_DESCRIPTION_KEYS: Record<
  DaemonChannelRuntimeState['state'],
  string
> = {
  stopped: 'channels.statusDescription.stopped',
  starting: 'channels.statusDescription.starting',
  connected: 'channels.statusDescription.connected',
  partial: 'channels.statusDescription.partial',
  error: 'channels.statusDescription.error',
};

// 【補足】状態バッジの見た目: エラーは赤（destructive）、接続中は secondary、その他は枠線のみ。
function badgeVariant(
  state: DaemonChannelRuntimeState['state'],
): 'secondary' | 'outline' | 'destructive' {
  if (state === 'error') return 'destructive';
  if (state === 'connected') return 'secondary';
  return 'outline';
}

export function ChannelsManagerPage({
  onClose,
  initialFocusRef,
  clientId,
  sessionWorkspaceCwd,
  initialWorkspaceCwd,
  navigationRequest,
}: ChannelsManagerPageProps) {
  const { t } = useI18n();
  const workspace = useWorkspace();
  // WeChat login is process-global, so it uses the root client rather than the
  // workspace-scoped one the channel management calls go through.
  // WeChat ログインはプロセス全体で 1 つなので、チャネル管理の呼び出しが通るワークスペース単位のクライアントではなく、
  // ルートのクライアントを使う。
  // 【補足】useMemo で接続先が変わったときだけ API オブジェクトを作り直す（WeixinLoginPanel 側は ref で最新を参照する）。
  const weixinLogin = useMemo<WeixinLoginApi>(() => {
    const target = {
      baseUrl: workspace.baseUrl,
      token: workspace.token,
      client: workspace.client,
    };
    return {
      status: () => getWeixinAccountStatus(target),
      start: () => startWeixinLogin(target),
      poll: (id) => getWeixinLoginFlow(target, id),
      cancel: (id) => cancelWeixinLoginFlow(target, id),
      revoke: () => revokeWeixinLogin(target),
    };
  }, [workspace.baseUrl, workspace.token, workspace.client]);
  // 【補足】権限まわりの判定:
  // - supportsManagement: デーモンが 'channel_management' 機能を公開しているか（古いデーモンでは false）
  // - hasOperatorAuthority: 管理操作をしてよい立場か。Bearer トークンを持っているか、またはデーモンが
  //   ループバック（127.0.0.1 等）にのみバインドされ、トークン未設定かつ認証不要の場合（＝ローカル利用）に true。
  //   トークンが無い場合だけ状態レポート（useStatusReport）を取得してセキュリティ設定を確認する。
  const supportsManagement =
    workspace.capabilities?.features.includes('channel_management') === true;
  const bearerConfigured = Boolean(workspace.token);
  const { report: statusReport, loading: statusLoading } = useStatusReport({
    autoLoad: supportsManagement && !bearerConfigured,
    enabled: supportsManagement && !bearerConfigured,
  });
  const hasOperatorAuthority =
    bearerConfigured ||
    (statusReport?.security.loopbackBind === true &&
      statusReport.security.tokenConfigured === false &&
      statusReport.security.requireAuth === false);
  // 【補足】管理対象として選べるワークスペースの一覧（kind が 'live' のものは除外）。デーモンが一覧を返さない
  // （古いデーモン等）場合は、現在のワークスペースを primary として 1 件だけ扱うフォールバック。
  // 既定の選択は primary → trusted → 先頭の順。
  const registeredWorkspaces = useMemo<DaemonWorkspaceCapability[]>(() => {
    const listed = (workspace.capabilities?.workspaces ?? []).filter(
      (entry) => entry.kind !== 'live',
    );
    if (listed.length > 0) return listed;
    if (!workspace.workspaceCwd) return [];
    return [
      {
        id: 'primary',
        cwd: workspace.workspaceCwd,
        primary: true,
        trusted: true,
      },
    ];
  }, [workspace.capabilities?.workspaces, workspace.workspaceCwd]);
  const defaultWorkspace =
    registeredWorkspaces.find((entry) => entry.primary) ??
    registeredWorkspaces.find((entry) => entry.trusted) ??
    registeredWorkspaces[0];
  const [managementWorkspaceCwd, setManagementWorkspaceCwd] = useState<
    string | undefined
  >(() => initialWorkspaceCwd);
  const selectedManagementWorkspace =
    registeredWorkspaces.find(
      (entry) => entry.cwd === managementWorkspaceCwd,
    ) ?? defaultWorkspace;
  // 【補足】編集ダイアログの状態（undefined なら閉じている）。instance が無ければ新規作成。
  // methodChoices は接続方式が複数あるプラットフォームで方式選択ダイアログを開くための状態。
  const [editor, setEditor] = useState<{
    workspaceCwd: string;
    descriptor: DaemonChannelTypeDescriptor;
    instance?: DaemonChannelInstanceSnapshot;
  }>();
  const [methodChoices, setMethodChoices] = useState<{
    type: string;
    displayName: string;
    methods: DaemonChannelTypeDescriptor[];
  }>();
  // 【補足】プラットフォーム名の翻訳。t() は訳が無いとキー文字列をそのまま返すので、その場合はデーモンの displayName を使う。
  const getPlatformName = (platform: { type: string; displayName: string }) => {
    const key = `channels.platform.name.${platform.type}`;
    const name = t(key);
    return name === key ? platform.displayName : name;
  };
  const methodPlatformVariables = methodChoices && {
    platform: getPlatformName(methodChoices),
  };
  // 【補足】非同期の保存完了時点で「まだ同じエディターが開いているか」を確認するための最新値の ref（saveChannel で使用）。
  const editorRef = useRef(editor);
  useEffect(() => {
    editorRef.current = editor;
  }, [editor]);
  // 【補足】実際に操作対象とするワークスペース。編集ダイアログが開いていればそのワークスペース
  // （ダイアログ内で切り替え可能）、そうでなければページ上部で選択中のワークスペース。
  const activeWorkspaceCwd =
    editor?.workspaceCwd ?? selectedManagementWorkspace?.cwd;
  const activeWorkspace = registeredWorkspaces.find(
    (entry) => entry.cwd === activeWorkspaceCwd,
  );
  const {
    catalog,
    snapshot,
    channels,
    loading,
    error,
    reload,
    createOrUpdate,
    remove,
    setStartup,
    start,
    stop,
    restart,
    pairing,
    qrLogin,
  } = useChannels({
    autoLoad: supportsManagement,
    enabled: supportsManagement,
    workspaceCwd: activeWorkspaceCwd,
    // Attribute only when managing the workspace this tab's session lives on.
    // Every managed workspace owns its own bridge, and the daemon checks the
    // header against the target's — a foreign id is a hard 400, which would
    // break a flow that worked while no header was sent at all.
    // このタブのセッションがいるワークスペースを管理しているときだけ帰属情報（クライアント ID）を付ける。管理対象の
    // ワークスペースはそれぞれ独自のブリッジを持ち、デーモンはヘッダーを対象側のブリッジで検証する — 他所の ID は
    // 確実に 400 となり、ヘッダーを一切送らなければ動いていたフローを壊してしまう。
    clientId:
      activeWorkspaceCwd !== undefined &&
      activeWorkspaceCwd === sessionWorkspaceCwd
        ? clientId
        : undefined,
  });
  // 【補足】編集操作を許可する条件: 機能対応 + 操作権限 + ワークスペース選択済み + そのワークスペースが信頼済み（trusted）。
  // busyByWorkspace はワークスペースごとの「実行中の操作」（同一ワークスペースでは同時に 1 操作まで）。
  const canManage =
    supportsManagement &&
    hasOperatorAuthority &&
    Boolean(activeWorkspaceCwd) &&
    activeWorkspace?.trusted === true;
  const [busyByWorkspace, setBusyByWorkspace] = useState<
    Record<
      string,
      {
        workspaceCwd: string;
        name: string;
        action: ChannelAction;
      }
    >
  >({});
  const busy = activeWorkspaceCwd
    ? (busyByWorkspace[activeWorkspaceCwd] ?? null)
    : null;
  const [actionErrors, setActionErrors] = useState<Record<string, string>>({});
  const [deleteTarget, setDeleteTarget] = useState<{
    workspaceCwd?: string;
    instance: DaemonChannelInstanceSnapshot;
  }>();
  const [deleteError, setDeleteError] = useState<string>();
  const [deleting, setDeleting] = useState(false);

  // 【補足】操作対象ワークスペースが変わったら、前のワークスペース向けの方式選択・削除確認を閉じる。
  useEffect(() => {
    setMethodChoices(undefined);
    setDeleteTarget(undefined);
    setDeleteError(undefined);
    setDeleting(false);
  }, [activeWorkspaceCwd]);

  // 【補足】外部からのナビゲーション要求（App.tsx 側で `(n ?? 0) + 1` とカウンターを増やす）を受けたら、指定ワークスペースに
  // 切り替えて編集・削除ダイアログを閉じる。
  useEffect(() => {
    if (navigationRequest === undefined) return;
    if (initialWorkspaceCwd !== undefined) {
      setManagementWorkspaceCwd(initialWorkspaceCwd);
    }
    setEditor(undefined);
    setDeleteTarget(undefined);
    setDeleteError(undefined);
  }, [initialWorkspaceCwd, navigationRequest]);

  // 【補足】選択中／編集中のワークスペースが一覧から消えた（登録解除された）ら、選択を解除しダイアログを閉じる。
  useEffect(() => {
    if (
      managementWorkspaceCwd &&
      !registeredWorkspaces.some(
        (entry) => entry.cwd === managementWorkspaceCwd,
      )
    ) {
      setManagementWorkspaceCwd(undefined);
    }
    if (
      editor &&
      !registeredWorkspaces.some((entry) => entry.cwd === editor.workspaceCwd)
    ) {
      setEditor(undefined);
    }
  }, [editor, managementWorkspaceCwd, registeredWorkspaces]);

  const availablePlatforms = useMemo(
    () => catalog.filter(isChannelPlatformAvailable),
    [catalog],
  );
  // 【補足】カタログ（デーモンが提供するチャネル種別の一覧）を、CHANNEL_METHOD_PLATFORMS に従ってプラットフォーム単位に
  // まとめる。例: dingtalk と dingtalk-webhook → DingTalk カード 1 枚（methods に 2 つの接続方式）。
  // Map は挿入順を保つので、カードの並びはカタログの順序になる。
  const platformGroups = useMemo(() => {
    const groups = new Map<
      string,
      {
        type: string;
        displayName: string;
        methods: DaemonChannelTypeDescriptor[];
      }
    >();
    for (const descriptor of availablePlatforms) {
      const { type, displayName } =
        CHANNEL_METHOD_PLATFORMS[descriptor.type] ?? descriptor;
      const group = groups.get(type);
      if (group) {
        group.methods.push(descriptor);
      } else {
        groups.set(type, {
          type,
          displayName,
          methods: [descriptor],
        });
      }
    }
    return [...groups.values()];
  }, [availablePlatforms]);
  // 【補足】設定済みチャネル（この UI が扱える種別のみ）を名前順に並べたもの。
  const instances = useMemo(
    () =>
      Object.values(channels)
        .filter((channel) => isSupportedChannelType(channel.config.type))
        .sort((left, right) => left.name.localeCompare(right.name)),
    [channels],
  );
  const channelTypeLabel = useCallback(
    (channel: DaemonChannelInstanceSnapshot) => {
      const type = String(channel.config.type);
      if (type === 'generic-webhook') {
        return t('channels.platform.name.generic-webhook');
      }
      return catalog.find((item) => item.type === type)?.displayName ?? type;
    },
    [catalog, t],
  );

  const descriptorFor = useCallback(
    (channel: DaemonChannelInstanceSnapshot) =>
      availablePlatforms.find(
        (descriptor) => descriptor.type === channel.config.type,
      ),
    [availablePlatforms],
  );

  // 【補足】編集ダイアログの保存（onSave）。作成/更新後、保存したワークスペースのエディターがまだ開いていれば、
  // ページの選択ワークスペースもそこに合わせる（ダイアログ内でワークスペースを切り替えて保存した場合に一覧が追従する）。
  const saveChannel = useCallback(
    async (name: string, request: DaemonChannelUpsertRequest) => {
      const workspaceCwd = editor?.workspaceCwd;
      const result = await createOrUpdate(name, request);
      if (workspaceCwd && editorRef.current?.workspaceCwd === workspaceCwd) {
        setManagementWorkspaceCwd(workspaceCwd);
      }
      return result;
    },
    [createOrUpdate, editor?.workspaceCwd],
  );

  // 【補足】削除確認ダイアログでの削除実行。snapshot.revision を expectedRevision として渡す楽観ロックで、
  // 他所で設定が更新されていればデーモンが拒否し、エラーと「最新を再読込」ボタンを表示する。
  const deleteChannel = useCallback(async () => {
    if (
      !deleteTarget ||
      deleteTarget.workspaceCwd !== activeWorkspaceCwd ||
      !snapshot ||
      deleting
    ) {
      return;
    }
    setDeleting(true);
    setDeleteError(undefined);
    try {
      await remove(deleteTarget.instance.name, {
        expectedRevision: snapshot.revision,
      });
      setActionErrors((current) => {
        const next = { ...current };
        delete next[
          actionErrorKey(deleteTarget.workspaceCwd, deleteTarget.instance.name)
        ];
        return next;
      });
      setDeleteTarget(undefined);
    } catch (removeError) {
      setDeleteError(extractErrorDetail(removeError));
    } finally {
      setDeleting(false);
    }
  }, [activeWorkspaceCwd, deleteTarget, deleting, remove, snapshot]);

  // 【補足】起動・停止・再起動・自動起動切り替えの共通ラッパー。
  // 1. 実行中フラグをワークスペース単位で立て、そのチャネルの前回エラーを消す
  // 2. operation（useChannels の start/stop 等）を await
  // 3. 失敗したらエラーをチャネルごとに記録（カード上に表示）
  // 4. finally で、自分が立てたフラグのままなら解除（別の操作に置き換わっていれば触らない）
  // setState に関数を渡す形（current => next）は、非同期中に他の更新があっても最新状態を基に更新するため。
  const runAction = useCallback(
    async (
      channel: DaemonChannelInstanceSnapshot,
      action: ChannelAction,
      operation: () => Promise<unknown>,
    ) => {
      if (!canManage || busy || !activeWorkspaceCwd) return;
      const workspaceCwd = activeWorkspaceCwd;
      const errorKey = actionErrorKey(workspaceCwd, channel.name);
      setBusyByWorkspace((current) => ({
        ...current,
        [workspaceCwd]: { workspaceCwd, name: channel.name, action },
      }));
      setActionErrors((current) => {
        const next = { ...current };
        delete next[errorKey];
        return next;
      });
      try {
        await operation();
      } catch (actionError) {
        setActionErrors((current) => ({
          ...current,
          [errorKey]: extractErrorDetail(actionError),
        }));
      } finally {
        setBusyByWorkspace((current) => {
          const workspaceBusy = current[workspaceCwd];
          if (
            workspaceBusy?.name !== channel.name ||
            workspaceBusy.action !== action
          ) {
            return current;
          }
          const next = { ...current };
          delete next[workspaceCwd];
          return next;
        });
      }
    },
    [activeWorkspaceCwd, busy, canManage],
  );

  // 【補足】カードの主ボタン: 停止中 → 「起動」、エラー → 「再試行」（restart）、それ以外 → 「停止」。
  const renderPrimaryAction = (channel: DaemonChannelInstanceSnapshot) => {
    const disabled = !canManage || busy !== null;
    if (channel.runtime.state === 'stopped') {
      return (
        <Button
          size="sm"
          disabled={disabled}
          onClick={() =>
            void runAction(channel, 'start', () => start(channel.name))
          }
        >
          {busy?.workspaceCwd === activeWorkspaceCwd &&
          busy.name === channel.name &&
          busy.action === 'start' ? (
            <Spinner />
          ) : null}
          {t('channels.action.start')}
        </Button>
      );
    }
    if (channel.runtime.state === 'error') {
      return (
        <Button
          size="sm"
          disabled={disabled}
          onClick={() =>
            void runAction(channel, 'restart', () => restart(channel.name))
          }
        >
          {busy?.workspaceCwd === activeWorkspaceCwd &&
          busy.name === channel.name &&
          busy.action === 'restart' ? (
            <Spinner />
          ) : null}
          {t('channels.action.retry')}
        </Button>
      );
    }
    return (
      <Button
        size="sm"
        variant="outline"
        disabled={disabled}
        onClick={() =>
          void runAction(channel, 'stop', () => stop(channel.name))
        }
      >
        {busy?.workspaceCwd === activeWorkspaceCwd &&
        busy.name === channel.name &&
        busy.action === 'stop' ? (
          <Spinner />
        ) : null}
        {t('channels.action.stop')}
      </Button>
    );
  };

  // 【補足】以下の JSX: ヘッダー → 本体（ワークスペース選択・各種アラート・設定済みチャネル・追加可能プラットフォーム）→
  // 接続方式選択ダイアログ（Dialog）→ 編集ダイアログ（ChannelEditorDialog）→ 削除確認（AlertDialog）。
  // プラットフォームカードは接続方式が 1 つなら直接エディターを開き、複数なら方式選択ダイアログを開く。
  // `activeWorkspaceCwd!` の `!` は非 null アサーション（undefined でないとコンパイラに伝える。canManage が真なら確定）。
  return (
    <div className={styles.page}>
      <header className={styles.pageHeader}>
        {onClose && (
          <Button
            variant="ghost"
            size="icon"
            className={styles.backButton}
            onClick={onClose}
            aria-label={t('channels.action.back')}
          >
            <ArrowLeftIcon />
          </Button>
        )}
        <h1 ref={initialFocusRef} tabIndex={-1} className={styles.title}>
          {t('sidebar.channelSettings')}
        </h1>
      </header>

      <div className={styles.pageBody}>
        <div className={styles.toolbar}>
          {registeredWorkspaces.length > 0 ? (
            <div className={styles.workspacePicker}>
              <Select
                value={selectedManagementWorkspace?.cwd ?? ''}
                disabled={
                  !supportsManagement || Boolean(editor) || loading || deleting
                }
                onValueChange={(cwd) => setManagementWorkspaceCwd(cwd)}
              >
                <SelectTrigger
                  className={styles.workspacePickerTrigger}
                  aria-label={t('channels.workspace.label')}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {registeredWorkspaces.map((entry) => (
                    <SelectItem
                      key={entry.id}
                      value={entry.cwd}
                      disabled={!entry.trusted}
                    >
                      {workspaceLabel(entry)}
                      {entry.primary
                        ? ` · ${t('channels.workspace.primary')}`
                        : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {snapshot && (
                <Badge
                  variant="secondary"
                  aria-label={t('channels.configuredCount', {
                    count: instances.length,
                  })}
                >
                  {t('channels.configuredCount', { count: instances.length })}
                </Badge>
              )}
            </div>
          ) : null}
          <Button
            variant="outline"
            className={styles.refreshButton}
            disabled={
              !supportsManagement ||
              loading ||
              Boolean(editor) ||
              busy !== null ||
              deleting
            }
            onClick={() => void reload()}
          >
            {loading ? <Spinner /> : <RefreshCwIcon />}
            {t('channels.action.refresh')}
          </Button>
        </div>

        {!supportsManagement ? (
          <Alert>
            <AlertCircleIcon />
            <AlertTitle>{t('channels.unsupported.title')}</AlertTitle>
            <AlertDescription>
              {t('channels.unsupported.description')}
            </AlertDescription>
          </Alert>
        ) : null}

        {supportsManagement && !hasOperatorAuthority && !statusLoading ? (
          <Alert>
            <AlertCircleIcon />
            <AlertTitle>{t('channels.readOnly.title')}</AlertTitle>
            <AlertDescription>
              {t('channels.readOnly.description')}
            </AlertDescription>
          </Alert>
        ) : null}

        {loading && instances.length === 0 ? (
          <div
            className={styles.loadingState}
            role="status"
            aria-label={t('channels.loading')}
          >
            <Spinner />
            {t('channels.loading')}
          </div>
        ) : null}

        {error ? (
          <Alert variant="destructive">
            <AlertCircleIcon />
            <AlertTitle>{t('channels.loadError.title')}</AlertTitle>
            <AlertDescription>{extractErrorDetail(error)}</AlertDescription>
            <Button
              className="mt-2 w-fit"
              size="sm"
              variant="outline"
              onClick={() => void reload()}
            >
              {t('channels.action.retry')}
            </Button>
          </Alert>
        ) : null}

        <section
          className={styles.section}
          aria-labelledby="configured-channels"
        >
          <div className={styles.sectionHeader}>
            <h2 id="configured-channels" className={styles.sectionTitle}>
              {t('channels.configured')}
            </h2>
            <p className={styles.sectionDescription}>
              {t('channels.configured.description')}
            </p>
          </div>
          {!loading && !error && instances.length === 0 ? (
            <Empty className={styles.emptyState}>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <RadioTowerIcon />
                </EmptyMedia>
                <EmptyTitle>{t('channels.empty.title')}</EmptyTitle>
                <EmptyDescription>
                  {t('channels.empty.description')}
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : null}
          {instances.length > 0 ? (
            <div className={styles.channelGrid}>
              {instances.map((channel) => {
                const descriptor = descriptorFor(channel);
                const runtimeError =
                  actionErrors[
                    actionErrorKey(activeWorkspaceCwd, channel.name)
                  ] ?? channel.runtime.lastError;
                const canRestart =
                  channel.runtime.state !== 'stopped' &&
                  channel.runtime.state !== 'error';
                return (
                  <Card
                    key={channel.name}
                    size="sm"
                    className={styles.channelCard}
                  >
                    <CardHeader className={styles.channelHeader}>
                      <div className={styles.channelIdentity}>
                        <span
                          className={styles.platformMark}
                          aria-hidden="true"
                        >
                          {PLATFORM_MARKS[String(channel.config.type)] ??
                            channelTypeLabel(channel)[0]?.toUpperCase() ??
                            '?'}
                        </span>
                        <div className={styles.channelIdentityCopy}>
                          <CardTitle className={styles.channelNameRow}>
                            <span className={styles.channelName}>
                              {channel.name}
                            </span>
                            <Badge
                              variant={badgeVariant(channel.runtime.state)}
                              className={styles.runtimeBadge}
                              data-runtime-state={channel.runtime.state}
                            >
                              {t(
                                descriptor?.outboundOnly &&
                                  channel.runtime.state === 'connected'
                                  ? 'channels.status.readyToSend'
                                  : STATUS_KEYS[channel.runtime.state],
                              )}
                            </Badge>
                          </CardTitle>
                          <CardDescription className={styles.channelMeta}>
                            <span>{channelTypeLabel(channel)}</span>
                            <span aria-hidden="true">·</span>
                            <span>
                              {t(
                                descriptor?.outboundOnly
                                  ? channel.runtime.state === 'connected'
                                    ? 'channels.statusDescription.readyToSend'
                                    : 'channels.statusDescription.notReadyToSend'
                                  : STATUS_DESCRIPTION_KEYS[
                                      channel.runtime.state
                                    ],
                              )}
                            </span>
                          </CardDescription>
                        </div>
                      </div>
                      <CardAction className={styles.cardActionGroup}>
                        {renderPrimaryAction(channel)}
                        {descriptor ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={!canManage || busy !== null || !snapshot}
                            aria-label={t('channels.action.editNamed', {
                              name: channel.name,
                            })}
                            onClick={() =>
                              setEditor({
                                workspaceCwd: activeWorkspaceCwd!,
                                descriptor,
                                instance: channel,
                              })
                            }
                          >
                            <PencilIcon />
                            {t('channels.action.edit')}
                          </Button>
                        ) : null}
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              size="icon-sm"
                              variant="ghost"
                              disabled={
                                !canManage || busy !== null || !snapshot
                              }
                              aria-label={t('channels.action.moreNamed', {
                                name: channel.name,
                              })}
                            >
                              {busy?.workspaceCwd === activeWorkspaceCwd &&
                              busy.name === channel.name &&
                              busy.action === 'restart' ? (
                                <Spinner />
                              ) : (
                                <EllipsisVerticalIcon />
                              )}
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="min-w-40">
                            <DropdownMenuGroup>
                              {canRestart ? (
                                <DropdownMenuItem
                                  onSelect={() =>
                                    void runAction(channel, 'restart', () =>
                                      restart(channel.name),
                                    )
                                  }
                                >
                                  <RotateCwIcon data-icon="inline-start" />
                                  {t('channels.action.restart')}
                                </DropdownMenuItem>
                              ) : null}
                              {canRestart ? <DropdownMenuSeparator /> : null}
                              <DropdownMenuItem
                                variant="destructive"
                                aria-label={t('channels.action.deleteNamed', {
                                  name: channel.name,
                                })}
                                onSelect={() => {
                                  setDeleteError(undefined);
                                  setDeleteTarget({
                                    workspaceCwd: activeWorkspaceCwd,
                                    instance: channel,
                                  });
                                }}
                              >
                                <Trash2Icon data-icon="inline-start" />
                                {t('channels.action.delete')}
                              </DropdownMenuItem>
                            </DropdownMenuGroup>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </CardAction>
                    </CardHeader>
                    {runtimeError ? (
                      <CardContent>
                        <Alert
                          variant="destructive"
                          className={styles.errorAlert}
                        >
                          <AlertCircleIcon />
                          <AlertTitle>{t('channels.runtimeError')}</AlertTitle>
                          <AlertDescription>{runtimeError}</AlertDescription>
                        </Alert>
                      </CardContent>
                    ) : null}
                    <CardFooter className={styles.channelFooter}>
                      <label className={styles.startupControl}>
                        <span className={styles.startupCopy}>
                          <span className={styles.startupLabel}>
                            {t('channels.startsWithServe')}
                          </span>
                          <span className={styles.startupDescription}>
                            {t('channels.startsWithServe.description')}
                          </span>
                        </span>
                        <Switch
                          size="sm"
                          checked={channel.startsWithServe}
                          disabled={!canManage || busy !== null || !snapshot}
                          aria-label={t('channels.action.startWithServeNamed', {
                            name: channel.name,
                          })}
                          onCheckedChange={(enabled) =>
                            void runAction(channel, 'startup', () =>
                              setStartup(channel.name, {
                                expectedRevision: snapshot?.revision ?? '',
                                enabled,
                              }),
                            )
                          }
                        />
                      </label>
                    </CardFooter>
                  </Card>
                );
              })}
            </div>
          ) : null}
        </section>

        {availablePlatforms.length > 0 ? (
          <section
            className={`${styles.section} ${styles.platformSection}`}
            aria-labelledby="channel-platforms"
          >
            <div className={styles.sectionHeader}>
              <h2 id="channel-platforms" className={styles.sectionTitle}>
                {t('channels.availablePlatforms')}
              </h2>
              <p className={styles.sectionDescription}>
                {t('channels.availablePlatforms.description')}
              </p>
            </div>
            <div className={styles.platformGrid}>
              {platformGroups.map((platform) => (
                <button
                  key={platform.type}
                  type="button"
                  className={styles.platformCard}
                  data-testid={`channel-platform-${platform.type}`}
                  disabled={!canManage || !snapshot}
                  aria-label={t('channels.platform.configureNamed', {
                    platform: getPlatformName(platform),
                  })}
                  onClick={() => {
                    if (platform.methods.length > 1) {
                      setMethodChoices(platform);
                    } else {
                      setEditor({
                        workspaceCwd: activeWorkspaceCwd!,
                        descriptor: platform.methods[0],
                      });
                    }
                  }}
                >
                  <span className={styles.platformMark} aria-hidden="true">
                    {PLATFORM_MARKS[platform.type] ??
                      platform.displayName[0]?.toUpperCase() ??
                      '?'}
                  </span>
                  <span className={styles.platformCopy}>
                    <span className={styles.platformName}>
                      {getPlatformName(platform)}
                    </span>
                    <span className={styles.platformHint}>
                      {t('channels.platform.add')}
                    </span>
                  </span>
                  <span className={styles.platformAction} aria-hidden="true">
                    <PlusIcon />
                  </span>
                </button>
              ))}
            </div>
          </section>
        ) : null}
      </div>

      <Dialog
        open={Boolean(methodChoices)}
        onOpenChange={(open) => {
          if (!open) setMethodChoices(undefined);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {t('channels.method.title', methodPlatformVariables)}
            </DialogTitle>
            <DialogDescription>
              {t('channels.method.description', methodPlatformVariables)}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-3">
            {methodChoices?.methods.map((descriptor) => (
              <Button
                key={descriptor.type}
                variant="outline"
                className="h-auto flex-col items-start gap-1 whitespace-normal py-3 text-left"
                onClick={() => {
                  setEditor({ workspaceCwd: activeWorkspaceCwd!, descriptor });
                  setMethodChoices(undefined);
                }}
              >
                <span>
                  {t(
                    descriptor.outboundOnly
                      ? 'channels.method.webhook'
                      : descriptor.type === 'wecom'
                        ? 'channels.method.intelligentBot'
                        : 'channels.method.applicationBot',
                  )}
                </span>
                <span className="text-xs font-normal text-muted-foreground">
                  {t(
                    descriptor.outboundOnly
                      ? 'channels.method.webhook.description'
                      : descriptor.type === 'wecom'
                        ? 'channels.method.intelligentBot.description'
                        : 'channels.method.applicationBot.description',
                  )}
                </span>
              </Button>
            ))}
          </div>
        </DialogContent>
      </Dialog>

      {editor ? (
        <ChannelEditorDialog
          open
          descriptor={editor.descriptor}
          instance={editor.instance}
          expectedRevision={snapshot?.revision ?? ''}
          existingNames={instances
            .filter((channel) => channel.name !== editor.instance?.name)
            .map((channel) => channel.name)}
          workspaces={registeredWorkspaces}
          workspaceCwd={editor.workspaceCwd}
          workspaceLoading={loading}
          onWorkspaceChange={(workspaceCwd) =>
            setEditor((current) =>
              current ? { ...current, workspaceCwd } : current,
            )
          }
          onOpenChange={(open) => {
            if (!open) setEditor(undefined);
          }}
          onSave={saveChannel}
          onReload={reload}
          qrLoginActions={qrLogin}
          listPairingRequests={pairing.list}
          approvePairingRequest={pairing.approve}
          listPairingApprovals={pairing.approvals}
          revokePairingApproval={pairing.revoke}
          weixinLogin={weixinLogin}
        />
      ) : null}

      <AlertDialog
        open={Boolean(
          deleteTarget && deleteTarget.workspaceCwd === activeWorkspaceCwd,
        )}
        onOpenChange={(open) => {
          if (!open && !deleting) {
            setDeleteTarget(undefined);
            setDeleteError(undefined);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('channels.delete.title', {
                name: deleteTarget?.instance.name ?? '',
              })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('channels.delete.description')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {deleteError ? (
            <Alert variant="destructive">
              <AlertCircleIcon />
              <AlertTitle>{t('channels.delete.error')}</AlertTitle>
              <AlertDescription>{deleteError}</AlertDescription>
              <Button
                className="mt-2 w-fit"
                size="sm"
                variant="outline"
                onClick={() => {
                  void reload().then(
                    () => {
                      setDeleteTarget(undefined);
                      setDeleteError(undefined);
                    },
                    (reloadError: unknown) => {
                      setDeleteError(extractErrorDetail(reloadError));
                    },
                  );
                }}
              >
                {t('channels.editor.reloadLatest')}
              </Button>
            </Alert>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>
              {t('channels.editor.cancel')}
            </AlertDialogCancel>
            <Button
              variant="destructive"
              disabled={deleting}
              onClick={() => void deleteChannel()}
            >
              {deleting ? <Spinner /> : null}
              {t('channels.action.delete')}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
