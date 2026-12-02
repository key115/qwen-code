// 【補足】このファイルの役割: マネージドセッションに接続された MCP（Model Context Protocol）
// サーバーを管理する Web Shell 画面。
// - 呼び出し元: App.tsx と components/plugins/PluginManagerPage.tsx（managedMcp props 経由）。
// - サーバー一覧・状態・操作（追加/編集/有効化/無効化/再読み込み/再起動/削除）は
//   use-managed-mcp-management.ts の useManagedMcpManagement() フックが担当
//   （provider.mcpManagement への送信、冪等な再試行、操作完了のポーリング）。
// - 追加/編集は「ワークスペースで公開済みのサーバー定義（availableServers）」から選ぶ方式で、
//   任意の定義を直接入力することはできない（PublishedServerDialog）。
// - 拡張パッケージ経由の MCP 作成・編集は ManagedExtensionInstaller に委譲する
//   （provider.extensions の各種メソッドが揃い、自己サービス権限がある場合のみ）。
// - サーバー詳細では、カタログ（ツール/リソース/プロンプト）を ../mcp/McpDetails の部品で表示する。
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowLeftIcon, PlusIcon, RefreshCwIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Badge } from '../ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '../ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import { Spinner } from '../ui/spinner';
import { Alert, AlertDescription } from '../ui/alert';
import {
  McpResourceDetail,
  McpServerCard,
  McpToolDetail,
} from '../mcp/McpDetails';
import type { ManagedAgentProvider } from './managed-agent-provider';
import type {
  ManagedMcpManagementAction,
  ManagedMcpManagementSnapshot,
  ManagedMcpServerPin,
} from './managed-mcp-management-types';
import {
  getManagedClientId,
  managedRequestId,
} from './managed-session-storage';
import { useManagedMcpManagement } from './use-managed-mcp-management';
import { ManagedExtensionInstaller } from './ManagedExtensionInstaller';
import type {
  ManagedExtensionCatalog,
  ManagedExtensionInspection,
  ManagedExtensionSnapshot,
} from './managed-extension-types';

export interface ManagedMcpManagerPageProps {
  provider: ManagedAgentProvider;
  sessionId?: string;
  workspaceId?: string;
  onClose?: () => void;
  onOpenExtensions?: () => void;
}

// 【補足】サーバーのピン（serverId・リビジョン・定義ダイジェスト）を 1 つの文字列キーにする。
// Select の value や React の key に使う。
function pinKey(pin: ManagedMcpServerPin) {
  return JSON.stringify([
    pin.serverId,
    pin.serverRevision,
    pin.definitionDigest,
  ]);
}

// 【補足】PublishedServerDialog: 公開済みサーバー定義を選んで追加/編集するダイアログ。
// - action='edit': 同じ serverId の別リビジョンだけを候補にする。
// - action='add': まだセッションに（削除済み以外の状態で）入っていないサーバーだけを候補にする。
// 「適用」で選んだピンを onSave に渡し、親側で management.submit() が呼ばれる。
function PublishedServerDialog({
  action,
  serverId,
  snapshot,
  onClose,
  onSave,
}: {
  action: 'add' | 'edit';
  serverId?: string;
  snapshot: ManagedMcpManagementSnapshot;
  onClose: () => void;
  onSave: (pin: ManagedMcpServerPin) => void;
}) {
  const { t } = useI18n();
  const available = snapshot.availableServers.filter((pin) =>
    action === 'edit'
      ? pin.serverId === serverId
      : !snapshot.servers.some(
          (server) =>
            server.serverId === pin.serverId && server.state !== 'removed',
        ),
  );
  const [selected, setSelected] = useState(() =>
    available[0] ? pinKey(available[0]) : '',
  );
  const pin = available.find((entry) => pinKey(entry) === selected);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t(`managed.mcp.action.${action}`)}</DialogTitle>
          <DialogDescription>
            {t('managed.mcp.publishedOnly')}
          </DialogDescription>
        </DialogHeader>
        {available.length ? (
          <div className="grid min-w-0 gap-3">
            <label
              className="text-sm font-medium"
              htmlFor="managed-mcp-definition"
            >
              {t('managed.mcp.definition')}
            </label>
            <Select value={selected} onValueChange={setSelected}>
              <SelectTrigger
                id="managed-mcp-definition"
                className="w-full min-w-0"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {available.map((entry) => (
                  <SelectItem key={pinKey(entry)} value={pinKey(entry)}>
                    {entry.serverId} · v{entry.serverRevision} ·{' '}
                    {entry.transport}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {pin && (
              <code className="break-all text-xs text-muted-foreground">
                {pin.definitionDigest}
              </code>
            )}
          </div>
        ) : (
          <p role="status">{t('managed.mcp.noPublished')}</p>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            disabled={!pin}
            onClick={() => {
              if (pin)
                onSave({
                  serverId: pin.serverId,
                  serverRevision: pin.serverRevision,
                  definitionDigest: pin.definitionDigest,
                });
            }}
          >
            {t('managed.mcp.apply')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// 【補足】公開コンポーネント。provider / workspaceId / sessionId が変わるたびに新しい scope 文字列を
// 作り、それを React の key にして中身（ManagedMcpManagerContent）を作り直す。
// managedRequestId() を混ぜているため、依存値が同じでも useMemo が再計算されれば必ず別キーになる。
// key を変えるとコンポーネントの state がすべて破棄されるので、前のセッションの状態が残らない。
export function ManagedMcpManagerPage(props: ManagedMcpManagerPageProps) {
  const clientId = useMemo(
    () => getManagedClientId(props.provider.storageKey),
    [props.provider],
  );
  const scope = useMemo(
    () =>
      JSON.stringify([
        props.provider.storageKey,
        clientId,
        props.workspaceId,
        props.sessionId,
        managedRequestId(),
      ]),
    [props.provider, clientId, props.workspaceId, props.sessionId],
  );
  return (
    <ManagedMcpManagerContent key={scope} {...props} clientId={clientId} />
  );
}

function ManagedMcpManagerContent({
  provider,
  clientId,
  sessionId,
  workspaceId,
  onClose,
  onOpenExtensions,
}: ManagedMcpManagerPageProps & { clientId: string }) {
  const { t } = useI18n();
  const management = useManagedMcpManagement(
    provider,
    clientId,
    workspaceId,
    sessionId,
  );
  const [selectedServer, setSelectedServer] = useState<string>();
  const [editor, setEditor] = useState<{
    action: 'add' | 'edit';
    serverId?: string;
  }>();
  const [packages, setPackages] = useState<{
    catalog: ManagedExtensionCatalog;
    snapshot: ManagedExtensionSnapshot;
  }>();
  const [showInstaller, setShowInstaller] = useState(false);
  const [packageEditor, setPackageEditor] = useState<{
    extensionId: string;
    inspection: ManagedExtensionInspection;
  }>();
  const [packageError, setPackageError] = useState(false);
  const [unopenableExtensionIds, setUnopenableExtensionIds] = useState<
    string[]
  >([]);
  // 【補足】loadPackages: 拡張パッケージのカタログとセッションの適用状態を並列取得する。
  // MCP を含む拡張パッケージの一覧表示と、サーバーがどの拡張に属するかの判定（owned）に使う。
  const loadPackages = useCallback(
    async (signal?: AbortSignal) => {
      if (!provider.extensions || !workspaceId || !sessionId) return;
      const [catalog, snapshot] = await Promise.all([
        provider.extensions.list(workspaceId, { clientId, signal }),
        provider.extensions.query(sessionId, { clientId, signal }),
      ]);
      if (!signal?.aborted) setPackages({ catalog, snapshot });
    },
    [provider, workspaceId, sessionId, clientId],
  );
  useEffect(() => {
    const abort = new AbortController();
    setUnopenableExtensionIds([]);
    void loadPackages(abort.signal).catch(() => {
      if (!abort.signal.aborted) setPackageError(true);
    });
    return () => abort.abort();
  }, [loadPackages]);
  const snapshot = management.snapshot;
  const server = snapshot?.servers.find(
    (entry) => entry.serverId === selectedServer,
  );
  const catalog = management.catalog?.servers.find(
    (entry) => entry.server_id === selectedServer,
  );
  // 【補足】owned: 選択中サーバーの serverId が「<extensionId>:」で始まれば、その拡張パッケージが
  // 提供するサーバーとみなす。その場合は個別の編集/有効化ボタンではなく、パッケージ編集に誘導する。
  const owned =
    server &&
    packages?.snapshot.extensions.find((pin) =>
      server.serverId.startsWith(`${pin.extensionId}:`),
    );
  // 【補足】openPackage: 拡張パッケージを MCP 編集モードで開く。
  // inspect で中身を確認し、「MCP サーバーがちょうど 1 つ」かつ「mcp/settings 以外の構成要素が無い」
  // 場合だけインストーラーの編集モードで開く。それ以外は拡張管理画面（onOpenExtensions）へ誘導し、
  // それも無ければ開けない拡張として記録してエラー表示する。
  const openPackage = async (extensionId: string) => {
    const reject = () => {
      setUnopenableExtensionIds((current) =>
        current.includes(extensionId) ? current : [...current, extensionId],
      );
      setPackageError(true);
    };
    if (!provider.extensions?.inspect || !workspaceId) {
      reject();
      return;
    }
    const pin =
      packages?.snapshot.extensions.find(
        (entry) => entry.extensionId === extensionId,
      ) ??
      packages?.catalog.extensions.find(
        (entry) => entry.pin.extensionId === extensionId,
      )?.pin;
    if (!pin) {
      reject();
      return;
    }
    setPackageError(false);
    try {
      const inspection = await provider.extensions.inspect(workspaceId, pin, {
        clientId,
      });
      if (
        inspection.mcpServers.length !== 1 ||
        inspection.manifest.components.some(
          (component) => !['mcp', 'settings'].includes(component),
        )
      ) {
        if (onOpenExtensions) onOpenExtensions();
        else reject();
        return;
      }
      setUnopenableExtensionIds((current) =>
        current.filter((candidate) => candidate !== extensionId),
      );
      setPackageEditor({ extensionId, inspection });
      setShowInstaller(true);
    } catch {
      reject();
    }
  };
  const disabled =
    management.busy || management.needsRetry || !snapshot?.supported;
  const operation = snapshot?.operation;
  const run = (action: ManagedMcpManagementAction, serverId: string) => {
    void management.submit(action, serverId);
  };
  // 【補足】serverState: サーバーの状態ラベルを決める。現在の操作（operation）がこのサーバー・
  // このリビジョンに対するもので、保留中/要復旧なら操作状態を優先表示する。無効化/削除が完了
  // （settled）していれば「drained（処理済み）」と表示する。
  // NonNullable<typeof server> は「server 変数の型から undefined を除いた型」という型演算。
  const serverState = (entry: NonNullable<typeof server>) => {
    if (
      operation?.serverId === entry.serverId &&
      operation.revision === snapshot?.revision
    ) {
      if (
        operation.state === 'pending' ||
        operation.state === 'recovery_required'
      )
        return t(`managed.mcp.operation.${operation.state}`);
      if (
        operation.state === 'settled' &&
        (operation.action === 'disable' || operation.action === 'remove')
      )
        return t('managed.mcp.drained');
    }
    return t(`managed.mcp.state.${entry.state}`);
  };
  // 【補足】パッケージ経由の MCP インストールには、公開権限・適用権限と、provider が必要な
  // 任意メソッド（importPackage など。インターフェース上は ? 付きのオプショナルメソッド）を
  // すべて実装していることが必要。
  const canInstallPackages = Boolean(
    packages?.catalog.selfService?.canPublish &&
      packages.snapshot.selfService?.canApply &&
      provider.extensions?.importPackage &&
      provider.extensions.previewPackage &&
      provider.extensions.lookupPackageOperation &&
      provider.extensions.lookupApplyOperation &&
      workspaceId &&
      sessionId,
  );
  const canEditPackage = canInstallPackages && !!provider.extensions?.inspect;
  const canOpenOwnedPackage =
    owned &&
    canEditPackage &&
    !unopenableExtensionIds.includes(owned.extensionId);

  // 【補足】画面構成: ヘッダー（戻る/再読み込み/追加）→ パッケージ経由の MCP 作成・編集 →
  // セッション情報 → エラー/操作状態/再試行（needsRetry は結果未確認のコマンドがある状態）→
  // サーバー詳細（選択時）またはサーバーカード一覧 → 追加/編集ダイアログ。
  return (
    <div className="flex min-w-0 flex-col gap-5 pb-6" data-managed-mcp-manager>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          {(onClose || server) && (
            <Button
              variant="ghost"
              size="icon"
              aria-label={t('common.back')}
              onClick={() =>
                server ? setSelectedServer(undefined) : onClose?.()
              }
            >
              <ArrowLeftIcon />
            </Button>
          )}
          <h2 className="text-lg font-semibold">{t('managed.mcp.manage')}</h2>
        </div>
        {sessionId && workspaceId && provider.mcpManagement && (
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              disabled={management.busy}
              onClick={() => void management.refresh()}
            >
              {management.busy ? <Spinner /> : <RefreshCwIcon />}
              {t('common.refresh')}
            </Button>
            {snapshot?.supported && (
              <Button
                disabled={disabled}
                onClick={() => setEditor({ action: 'add' })}
              >
                <PlusIcon />
                {t('managed.mcp.action.add')}
              </Button>
            )}
          </div>
        )}
      </div>
      {canInstallPackages && packages && workspaceId && sessionId && (
        <div className="grid gap-3">
          <Button
            variant="outline"
            onClick={() => {
              setPackageEditor(undefined);
              setShowInstaller((old) => !old);
            }}
          >
            {t('managed.install.createMcp')}
          </Button>
          {showInstaller && (
            <ManagedExtensionInstaller
              key={packageEditor?.extensionId ?? 'new'}
              provider={provider}
              workspaceId={workspaceId}
              sessionId={sessionId}
              catalog={packages.catalog}
              snapshot={packages.snapshot}
              initialKind="mcp"
              editing={packageEditor}
              onExitEdit={() => setPackageEditor(undefined)}
              onChanged={() => {
                void loadPackages().catch(() => setPackageError(true));
                void management.refresh();
              }}
            />
          )}
          {packages.catalog.extensions
            .filter((entry) => entry.manifest.components.includes('mcp'))
            .map((entry) => (
              <div
                key={entry.pin.extensionId}
                className="flex flex-wrap items-center gap-2 rounded-md border p-3 text-sm"
              >
                <span>{entry.manifest.name}</span>
                <Badge variant="outline">
                  {t('managed.install.packageSource')}
                </Badge>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void openPackage(entry.pin.extensionId)}
                >
                  {t('managed.install.editMcp')}
                </Button>
              </div>
            ))}
        </div>
      )}
      {packageError && (
        <Alert variant="destructive">
          <AlertDescription>
            {t('managed.install.packageEditUnavailable')}
            {onOpenExtensions && (
              <Button variant="outline" onClick={onOpenExtensions}>
                {t('managed.extensions.title')}
              </Button>
            )}
          </AlertDescription>
        </Alert>
      )}

      {!sessionId ? (
        <p role="status">{t('managed.mcp.selectSession')}</p>
      ) : !workspaceId ? (
        <p role="status">{t('managed.mcp.workspaceUnavailable')}</p>
      ) : !provider.mcpManagement || snapshot?.supported === false ? (
        <p role="status">{t('managed.mcp.unsupported')}</p>
      ) : (
        <>
          <p className="break-all text-sm text-muted-foreground">
            {t('managed.mcp.sessionRevision', {
              sessionId,
              revision: snapshot?.revision ?? '…',
            })}
          </p>
          <p className="text-sm text-muted-foreground">
            {t('managed.mcp.sessionSettings')}
          </p>
        </>
      )}
      {management.error && (
        <Alert variant="destructive">
          <AlertDescription>{management.error}</AlertDescription>
        </Alert>
      )}
      {operation && (
        <Alert
          variant={
            operation.state === 'failed' ||
            operation.state === 'recovery_required'
              ? 'destructive'
              : operation.state === 'settled' && !management.needsRetry
                ? 'success'
                : 'default'
          }
        >
          <AlertDescription>
            <p>
              {operation.serverId}:{' '}
              {t(`managed.mcp.action.${operation.action}`)} ·{' '}
              {t(`managed.mcp.operation.${operation.state}`)}
            </p>
            {operation.error && <p>{operation.error.code}</p>}
          </AlertDescription>
        </Alert>
      )}
      {management.needsRetry && (
        <Alert>
          <AlertDescription>
            <p>{t('managed.mcp.unconfirmed')}</p>
            <Button
              variant="outline"
              className="mt-2"
              disabled={management.busy}
              onClick={() => void management.retry()}
            >
              {t(
                management.canResume
                  ? 'managed.mcp.retryCommand'
                  : 'managed.mcp.checkOperation',
              )}
            </Button>
          </AlertDescription>
        </Alert>
      )}
      {snapshot?.supported &&
        (server ? (
          <>
            <Card>
              <CardHeader>
                <CardTitle className="break-all">{server.serverId}</CardTitle>
              </CardHeader>
              <CardContent className="grid min-w-0 gap-4">
                <div className="flex flex-wrap gap-2">
                  <Badge variant="secondary">{serverState(server)}</Badge>
                  <Badge variant="outline">v{server.serverRevision}</Badge>
                </div>
                <code className="break-all text-xs text-muted-foreground">
                  {server.definitionDigest}
                </code>
                {canOpenOwnedPackage && (
                  <div className="grid gap-2">
                    <p className="text-sm text-muted-foreground">
                      {t('managed.install.ownedMcp')}
                    </p>
                    <Button
                      variant="outline"
                      onClick={() => void openPackage(owned.extensionId)}
                    >
                      {t('managed.install.editMcp')}
                    </Button>
                  </div>
                )}
                {server.state !== 'removed' && !canOpenOwnedPackage && (
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="outline"
                      disabled={disabled}
                      onClick={() =>
                        setEditor({ action: 'edit', serverId: server.serverId })
                      }
                    >
                      {t('managed.mcp.action.edit')}
                    </Button>
                    <Button
                      variant="outline"
                      disabled={disabled}
                      onClick={() =>
                        run(
                          server.state === 'enabled' ? 'disable' : 'enable',
                          server.serverId,
                        )
                      }
                    >
                      {t(
                        `managed.mcp.action.${server.state === 'enabled' ? 'disable' : 'enable'}`,
                      )}
                    </Button>
                    {server.state === 'enabled' && (
                      <>
                        <Button
                          variant="outline"
                          disabled={disabled}
                          onClick={() => run('reload', server.serverId)}
                        >
                          {t('managed.mcp.action.reload')}
                        </Button>
                        <Button
                          variant="outline"
                          disabled={disabled}
                          onClick={() => run('restart', server.serverId)}
                        >
                          {t('managed.mcp.action.restart')}
                        </Button>
                      </>
                    )}
                    <Button
                      variant="destructive"
                      disabled={disabled}
                      onClick={() => run('remove', server.serverId)}
                    >
                      {t('managed.mcp.action.remove')}
                    </Button>
                  </div>
                )}
              </CardContent>
            </Card>
            <p className="text-sm text-muted-foreground">
              {t('managed.mcp.metadataOnly')}
            </p>
            {management.catalogError && (
              <p role="alert">{management.catalogError}</p>
            )}
            {!catalog ? (
              <p role="status">{t('managed.mcp.noCatalog')}</p>
            ) : (
              <>
                <p className="text-sm text-muted-foreground">
                  {t('managed.mcp.catalog', {
                    tools: catalog.tools.length,
                    toolsState: t(
                      `managed.mcp.discovery.${catalog.discovery.tools}`,
                    ),
                    resources: catalog.resources.length,
                    resourcesState: t(
                      `managed.mcp.discovery.${catalog.discovery.resources}`,
                    ),
                    prompts: catalog.prompts.length,
                    promptsState: t(
                      `managed.mcp.discovery.${catalog.discovery.prompts}`,
                    ),
                  })}
                </p>
                <div className="grid min-w-0 gap-3 lg:grid-cols-2">
                  {catalog.tools.map((tool) => (
                    <Card key={tool.name} className="min-w-0">
                      <CardHeader>
                        <CardTitle className="break-all">{tool.name}</CardTitle>
                      </CardHeader>
                      <CardContent>
                        <McpToolDetail
                          tool={{
                            description: tool.description,
                            schema: tool.input_schema,
                          }}
                        />
                      </CardContent>
                    </Card>
                  ))}
                  {catalog.resources.map((resource) => (
                    <Card key={resource.uri} className="min-w-0">
                      <CardHeader>
                        <CardTitle className="break-all">
                          {resource.name}
                        </CardTitle>
                      </CardHeader>
                      <CardContent>
                        <McpResourceDetail
                          resource={{
                            ...resource,
                            mimeType: resource.mime_type,
                          }}
                        />
                      </CardContent>
                    </Card>
                  ))}
                  {catalog.prompts.map((prompt) => (
                    <Card key={prompt.name} className="min-w-0">
                      <CardHeader>
                        <CardTitle className="break-all">
                          /{prompt.name}
                        </CardTitle>
                      </CardHeader>
                      <CardContent className="grid gap-2">
                        <p className="break-words text-sm">
                          {prompt.description || t('mcp.noDescription')}
                        </p>
                        {prompt.arguments?.map((argument) => (
                          <p
                            key={argument.name}
                            className="break-words text-sm"
                          >
                            {argument.name}
                            {argument.required ? ' *' : ''}:{' '}
                            {argument.description}
                          </p>
                        ))}
                      </CardContent>
                    </Card>
                  ))}
                </div>
              </>
            )}
          </>
        ) : snapshot.servers.length ? (
          <div className="grid min-w-0 gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {snapshot.servers.map((entry) => (
              <McpServerCard
                key={entry.serverId}
                name={entry.serverId}
                description={`v${entry.serverRevision}`}
                status={<Badge variant="secondary">{serverState(entry)}</Badge>}
                onOpen={() => setSelectedServer(entry.serverId)}
              />
            ))}
          </div>
        ) : (
          <p role="status">{t('managed.mcp.empty')}</p>
        ))}
      {editor && snapshot && (
        <PublishedServerDialog
          action={editor.action}
          serverId={editor.serverId}
          snapshot={snapshot}
          onClose={() => setEditor(undefined)}
          onSave={(pin) => {
            setEditor(undefined);
            void management.submit(editor.action, pin.serverId, pin);
          }}
        />
      )}
    </div>
  );
}
