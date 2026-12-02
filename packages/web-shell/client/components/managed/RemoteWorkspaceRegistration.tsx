import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { Input } from '../ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import type {
  ManagedAgentProvider,
  ManagedAgentWorkspace,
  ManagedRuntimeNode,
  ManagedWorkspaceDirectory,
} from './managed-agent-provider';
import { managedRequestId } from './managed-session-storage';

// 【補足】このファイルの役割: リモートのランタイムノード（SSH 接続先マシン等）上のディレクトリを
// Managed エージェントの Workspace として登録するダイアログ。
// - 呼び出し元: WorkspaceBindingCreator.tsx（「リモート Workspace を追加」操作。provider.storageKey を key にして描画）。
// - 手順: ① ノードを選ぶ → ② ディレクトリを checkDirectory で検証（正規化パスを取得）→ ③ 表示名を付けて
//   registration.create() で登録操作（非同期オペレーション）を開始 → ④ 完了まで 1 秒間隔でポーリング。
// - 登録の意図（RegistrationIntent）は sessionStorage に保存するので、ページを再読み込みしても
//   同じ冪等性キー（idempotencyKey）／operationId で状態確認を再開でき、二重登録を防げる。

// 【補足】登録の「意図」。idempotencyKey は同じ要求の再送を 1 回分として扱わせるための冪等性キー、
// operationId はサーバーが登録操作を受け付けた後に付与する ID（受付前は undefined）。
interface RegistrationIntent {
  nodeId: string;
  path: string;
  displayName: string;
  idempotencyKey: string;
  operationId?: string;
}

// 【補足】sessionStorage から保存済みの意図を読み出し、形が正しいか（必須項目が空でない文字列か）を検証する。
// 壊れた値・ストレージ利用不可（例外）の場合は undefined を返して「保存なし」とみなす。
function readIntent(key: string): RegistrationIntent | undefined {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (!value || typeof value !== 'object') return undefined;
    const item = value as Record<string, unknown>;
    if (
      ['nodeId', 'path', 'displayName', 'idempotencyKey'].some(
        (name) => typeof item[name] !== 'string' || !item[name],
      ) ||
      (item['operationId'] !== undefined &&
        (typeof item['operationId'] !== 'string' || !item['operationId']))
    )
      return undefined;
    return value as RegistrationIntent;
  } catch {
    return undefined;
  }
}

// 【補足】意図を保存（intent が undefined なら削除）する。プライベートブラウズ等でストレージが使えず
// 失敗した場合は false を返し、呼び出し側はエラー表示して登録を始めない（再開不能な登録を作らないため）。
function persist(key: string, intent?: RegistrationIntent): boolean {
  try {
    if (intent) sessionStorage.setItem(key, JSON.stringify(intent));
    else sessionStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

// 【補足】ポーリング間隔用の 1 秒待機。中断シグナル（AbortSignal）が発火したら即座に解決する
// （reject ではなく resolve するので、呼び出し側が throwIfAborted() で中断を検出する）。
function pause(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, 1_000);
    signal.addEventListener('abort', done, { once: true });
    if (signal.aborted) done();
  });
}

export function RemoteWorkspaceRegistration({
  provider,
  clientId,
  open,
  onOpenChange,
  onAvailable,
  onRegistered,
}: {
  provider: ManagedAgentProvider;
  clientId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAvailable: (available: boolean) => void;
  onRegistered: (workspace: ManagedAgentWorkspace) => void;
}) {
  const { t } = useI18n();
  // 【補足】保存キーはプロバイダー（テナント／アクター）ごとに分ける。
  // pending は確認待ちの登録意図（state は描画用、pendingRef は非同期処理内で最新値を読むため）。
  const key = `qwen-managed-ssh-workspace-registration:${provider.storageKey}`;
  const [pending, setPending] = useState(() => readIntent(key));
  const pendingRef = useRef(pending);
  const [nodes, setNodes] = useState<ManagedRuntimeNode[]>([]);
  const [nodeId, setNodeId] = useState(pending?.nodeId ?? '');
  const [path, setPath] = useState(pending?.path ?? '');
  const [displayName, setDisplayName] = useState(pending?.displayName ?? '');
  const [checked, setChecked] = useState<ManagedWorkspaceDirectory>();
  const [busy, setBusy] = useState(false);
  // 【補足】blocked: サーバー側で登録が recovery_blocked（ノード再確認待ち）になっている状態。
  // running: 確認・検証の二重実行防止。lifetime: このマウントの寿命を表す AbortController。
  // current: 最新の props（コールバック）を非同期処理から参照するための ref。
  const [blocked, setBlocked] = useState(false);
  const [error, setError] = useState<string>();
  const running = useRef(false);
  const lifetime = useRef<AbortController | undefined>(undefined);
  const current = useRef({ provider, onOpenChange, onAvailable, onRegistered });
  current.current = { provider, onOpenChange, onAvailable, onRegistered };
  const registration = provider.workspaceBinding?.registration;

  function updatePending(intent?: RegistrationIntent) {
    pendingRef.current = intent;
    setPending(intent);
    if (!persist(key, intent))
      setError(t('managed.workspaceStorageUnavailable'));
  }

  // 【補足】登録操作を開始（または再開）し、完了まで追跡する中心処理。
  // 1. operationId が無ければ create()（冪等性キー付き）、あれば query() で現在の状態を取得。
  // 2. 返ってきた操作が想定どおり（workspace_create で同じ ID）か検証し、初回なら operationId を保存。
  // 3. status 別: completed → Workspace を取得して権限・状態を確認し onRegistered／
  //    failed・cancelled → 意図を破棄してエラー／recovery_blocked → blocked 表示で止める／
  //    pending・running → 1 秒待って再 query。
  // 全体に 30 秒のタイムアウトがあり、超えたら中断して「未確認」として意図を残す（後で再確認できる）。
  async function confirm(intent: RegistrationIntent) {
    const owner = lifetime.current;
    const binding = current.current.provider.workspaceBinding;
    const api = binding?.registration;
    if (!owner || owner.signal.aborted || running.current || !api) return;
    running.current = true;
    setBusy(true);
    setError(undefined);
    const abort = new AbortController();
    const stop = () => abort.abort();
    owner.signal.addEventListener('abort', stop, { once: true });
    const timer = setTimeout(stop, 30_000);
    try {
      const options = { clientId, signal: abort.signal };
      let operation = intent.operationId
        ? await api.query(intent.operationId, options)
        : await api.create(
            {
              nodeId: intent.nodeId,
              path: intent.path,
              displayName: intent.displayName,
            },
            { ...options, idempotencyKey: intent.idempotencyKey },
          );
      while (true) {
        if (owner.signal.aborted) return;
        abort.signal.throwIfAborted();
        if (
          operation.type !== 'workspace_create' ||
          !operation.operationId ||
          (intent.operationId && operation.operationId !== intent.operationId)
        )
          throw new Error('Workspace operation identity mismatch');
        if (!intent.operationId) {
          intent = { ...intent, operationId: operation.operationId };
          updatePending(intent);
        }
        if (operation.status === 'completed') {
          if (!operation.workspaceId)
            throw new Error('Workspace operation is missing its Workspace');
          const workspace = await binding!.get(operation.workspaceId, options);
          if (owner.signal.aborted) return;
          abort.signal.throwIfAborted();
          if (
            workspace.workspaceId !== operation.workspaceId ||
            !workspace.canCreateSession ||
            workspace.state !== 'active'
          ) {
            setError(t('managed.remoteWorkspacePermission'));
            return;
          }
          updatePending();
          setBlocked(false);
          current.current.onRegistered(workspace);
          current.current.onOpenChange(false);
          return;
        }
        if (operation.status === 'failed' || operation.status === 'cancelled') {
          updatePending();
          setBlocked(false);
          setChecked(undefined);
          setError(t('managed.remoteWorkspaceFailed'));
          return;
        }
        if (operation.status === 'recovery_blocked') {
          setChecked(undefined);
          setBlocked(true);
          setError(t('managed.remoteWorkspaceBlocked'));
          return;
        }
        if (operation.status !== 'pending' && operation.status !== 'running')
          throw new Error(t('managed.remoteWorkspaceUnconfirmed'));
        await pause(abort.signal);
        abort.signal.throwIfAborted();
        operation = await api.query(intent.operationId!, options);
      }
    } catch (failure) {
      // 【補足】タイムアウト・通信失敗などでは意図を残す（登録がサーバーで進んでいる可能性があるため）。
      // 401/403 は権限エラー、それ以外は「確認できなかった」として表示する。
      if (!owner.signal.aborted) {
        updatePending(intent);
        setError(
          failure instanceof JavaManagedAgentHttpError &&
            (failure.status === 401 || failure.status === 403)
            ? t('managed.remoteWorkspacePermission')
            : t('managed.remoteWorkspaceUnconfirmed'),
        );
      }
    } finally {
      clearTimeout(timer);
      owner.signal.removeEventListener('abort', stop);
      abort.abort();
      if (!owner.signal.aborted) {
        running.current = false;
        setBusy(false);
      }
    }
  }

  // 【補足】マウント時: 保存済みの意図があればダイアログを自動で開き、operationId まで進んでいれば
  // 状態確認（confirm）を再開する。
  useEffect(() => {
    const abort = new AbortController();
    lifetime.current = abort;
    running.current = false;
    if (pendingRef.current) {
      current.current.onOpenChange(true);
      if (pendingRef.current.operationId) void confirm(pendingRef.current);
    }
    return () => abort.abort();
    // The parent keys this component by the provider's tenant/actor storage scope.
    // 親コンポーネントがこのコンポーネントをプロバイダーのテナント／アクター保存スコープで key 指定している
    // （スコープが変われば再マウントされるので、依存配列は key だけで足りる）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  // The server settles a blocked registration on its own once it reads the
  // machine again, so a saved registration is queried each time the dialog
  // opens; a confirmation already running absorbs the mount's own opening.
  //
  // 日本語
  // サーバーはマシンを再度読み取れた時点で blocked な登録を自分で決着させるので、保存済みの登録は
  // ダイアログを開くたびに問い合わせる。マウント時の自動オープンによる呼び出しは、既に実行中の確認
  // （running ガード）に吸収される。
  useEffect(() => {
    if (open && pendingRef.current?.operationId)
      void confirm(pendingRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // 【補足】登録先として選べるランタイムノード一覧を取得する。非対応・失敗時は空にする。
  useEffect(() => {
    const abort = new AbortController();
    setNodes([]);
    if (registration) {
      void registration
        .listNodes({ clientId, signal: abort.signal })
        .then((page) => {
          if (abort.signal.aborted) return;
          const available = page.supported ? page.data : [];
          setNodes(available);
        })
        .catch(() => {
          if (!abort.signal.aborted) setNodes([]);
        });
    }
    return () => abort.abort();
  }, [registration, clientId]);

  // 【補足】親に「この機能を使えるか」を通知する（選べるノードがある、または確認待ちの登録がある場合）。
  // 親（WorkspaceBindingCreator）はこれで「リモート Workspace を追加」メニューの表示を切り替える。
  useEffect(() => {
    current.current.onAvailable(nodes.length > 0 || Boolean(pending));
  }, [nodes, pending]);

  // 【補足】選択ノード上のパスが Workspace として使えるか検証し、正規化されたパス（canonicalPath）を得る。
  // 応答のノード ID が違う・パスが空なら不整合としてエラーにする。
  async function checkDirectory() {
    const abort = lifetime.current;
    const api = current.current.provider.workspaceBinding?.registration;
    if (!abort || !api || running.current || pendingRef.current) return;
    running.current = true;
    setBusy(true);
    setChecked(undefined);
    setError(undefined);
    try {
      const result = await api.checkDirectory(
        { nodeId, path },
        { clientId, signal: abort.signal },
      );
      if (abort.signal.aborted) return;
      if (result.nodeId !== nodeId || !result.canonicalPath)
        throw new Error('Workspace directory identity mismatch');
      setChecked(result);
    } catch (failure) {
      if (!abort.signal.aborted)
        setError(
          failure instanceof JavaManagedAgentHttpError &&
            (failure.status === 401 || failure.status === 403)
            ? t('managed.remoteWorkspacePermission')
            : t('managed.remoteWorkspaceInvalidDirectory'),
        );
    } finally {
      if (!abort.signal.aborted) {
        running.current = false;
        setBusy(false);
      }
    }
  }

  // 【補足】「登録」ボタン。検証済みのパスと選択ノードが一致していることを確認し、新しい冪等性キーで
  // 意図を作って先に保存してから confirm() を始める（保存に失敗したら登録しない）。
  function create() {
    if (
      running.current ||
      pendingRef.current ||
      !checked ||
      checked.nodeId !== nodeId ||
      !displayName.trim() ||
      !nodes.some((node) => node.nodeId === nodeId)
    )
      return;
    const intent = {
      nodeId,
      path: checked.canonicalPath,
      displayName: displayName.trim(),
      idempotencyKey: managedRequestId(),
    };
    if (!persist(key, intent)) {
      setError(t('managed.workspaceStorageUnavailable'));
      return;
    }
    updatePending(intent);
    void confirm(intent);
  }

  // 【補足】blocked 状態の登録をクライアント側で忘れて、別の登録を始められるようにする
  // （サーバー側の操作自体は取り消さない）。
  function discardBlocked() {
    if (!blocked || running.current) return;
    if (!persist(key)) {
      setError(t('managed.workspaceStorageUnavailable'));
      return;
    }
    pendingRef.current = undefined;
    setPending(undefined);
    setBlocked(false);
    setChecked(undefined);
    setError(undefined);
  }

  // 【補足】処理中または確認待ちの登録がある間は入力欄を凍結する。フッターのボタンは状態で 3 通り:
  // blocked なら「別の登録を始める」「確認」、確認待ちなら「確認」、それ以外は「検証」「登録」。
  const frozen = busy || Boolean(pending);
  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (!busy) onOpenChange(value);
      }}
    >
      <DialogContent showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>{t('managed.remoteWorkspaceAdd')}</DialogTitle>
          <DialogDescription>
            {t('managed.remoteWorkspaceDescription')}
          </DialogDescription>
        </DialogHeader>
        <label htmlFor="managed-runtime-node">
          {t('managed.remoteWorkspaceMachine')}
        </label>
        <Select
          value={nodeId}
          disabled={frozen}
          onValueChange={(value) => {
            setNodeId(value);
            setChecked(undefined);
            setError(undefined);
          }}
        >
          <SelectTrigger id="managed-runtime-node" className="w-full">
            <SelectValue
              placeholder={t('managed.remoteWorkspaceChooseMachine')}
            />
          </SelectTrigger>
          <SelectContent>
            {nodes.map((node) => (
              <SelectItem key={node.nodeId} value={node.nodeId}>
                {node.displayName}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <label htmlFor="managed-runtime-directory">
          {t('managed.remoteWorkspaceDirectory')}
        </label>
        <Input
          id="managed-runtime-directory"
          value={path}
          disabled={frozen}
          onChange={(event) => {
            setPath(event.target.value);
            setChecked(undefined);
            setError(undefined);
          }}
        />
        <label htmlFor="managed-runtime-name">
          {t('managed.remoteWorkspaceName')}
        </label>
        <Input
          id="managed-runtime-name"
          value={displayName}
          disabled={frozen}
          onChange={(event) => setDisplayName(event.target.value)}
        />
        {checked && <p role="status">{checked.canonicalPath}</p>}
        {busy && <p role="status">{t('managed.remoteWorkspaceWorking')}</p>}
        {pending && !blocked && (
          <p>{t('managed.remoteWorkspaceUnconfirmed')}</p>
        )}
        {error && <p role="alert">{error}</p>}
        <DialogFooter>
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => onOpenChange(false)}
          >
            {t('managed.remoteWorkspaceClose')}
          </Button>
          {blocked && pending ? (
            <>
              <Button
                variant="outline"
                disabled={busy}
                onClick={discardBlocked}
              >
                {t('managed.remoteWorkspaceStartAnother')}
              </Button>
              <Button disabled={busy} onClick={() => void confirm(pending)}>
                {t('managed.remoteWorkspaceConfirm')}
              </Button>
            </>
          ) : pending ? (
            <Button disabled={busy} onClick={() => void confirm(pending)}>
              {t('managed.remoteWorkspaceConfirm')}
            </Button>
          ) : (
            <>
              <Button
                variant="outline"
                disabled={
                  busy ||
                  !path.trim() ||
                  !nodes.some((node) => node.nodeId === nodeId)
                }
                onClick={() => void checkDirectory()}
              >
                {t('managed.remoteWorkspaceCheck')}
              </Button>
              <Button
                disabled={busy || !checked || !displayName.trim()}
                onClick={create}
              >
                {t('managed.remoteWorkspaceRegister')}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
