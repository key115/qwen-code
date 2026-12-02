// 【補足】このファイルの役割: マネージドセッション用の git worktree（セッションごとに切り出した
// 作業ツリー）の状態表示と、ワークスペース内に残った worktree の一覧・確認・削除（cleanup）ダイアログ。
// - ManagedWorktreeStatus: 状態バッジ・ブランチ・ベースコミット・エラー理由の表示。
//   ManagedSessionsPage.tsx と ManagedSessionNavigationRow.tsx（ツールチップ）から使われる。
// - ManagedSessionWorktrees: 管理ダイアログ。WorkspaceBindingCreator.tsx から開かれる。
// - 通信は provider.sessionWorktrees（list / inspect / cleanup）経由。
import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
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
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { Spinner } from '../ui/spinner';
import type {
  ManagedAgentProvider,
  ManagedSessionWorktree,
} from './managed-agent-provider';
import { managedRequestId } from './managed-session-storage';
import {
  useManagedWorktreeReason,
  useManagedWorktreeText,
} from './managed-worktree-messages';

// 【補足】preparing（作成中）/ removing（削除中）の間はスピナーを出す。compact=true では
// ブランチとベースコミット（先頭 12 文字）を省略する。'blocked' だけ文言キーが 'blockedState' になる
// のは、同名キー 'blocked'（削除不可理由の見出し）と区別するため【推測】。
export function ManagedWorktreeStatus({
  worktree,
  compact = false,
}: {
  worktree: ManagedSessionWorktree;
  compact?: boolean;
}) {
  const text = useManagedWorktreeText();
  const reason = useManagedWorktreeReason();
  const progressing = ['preparing', 'removing'].includes(worktree.state);
  return (
    <div className="space-y-1 text-sm" data-managed-worktree={worktree.state}>
      <div className="flex items-center gap-2" role="status">
        {progressing && <Spinner className="size-3" aria-hidden="true" />}
        <Badge variant="secondary">
          {text(worktree.state === 'blocked' ? 'blockedState' : worktree.state)}
        </Badge>
      </div>
      {!compact && (
        <>
          <p className="break-all">
            {text('branch')}: {worktree.branch}
          </p>
          <p className="text-muted-foreground">
            {text('baseCommit')}: {worktree.baseCommit.slice(0, 12)}
          </p>
        </>
      )}
      {worktree.errorCode && (
        <p className="text-destructive">{reason(worktree.errorCode)}</p>
      )}
    </div>
  );
}

// 【補足】Inspection は provider.sessionWorktrees.inspect() の戻り値（Promise の中身）の型。
// NonNullable で undefined を除き、ReturnType で戻り値型を、Awaited で Promise を剥がしている。
// Java のように型名を直接書かず、既存の関数シグネチャから型を導出する TypeScript の型演算。
type Inspection = Awaited<
  ReturnType<NonNullable<ManagedAgentProvider['sessionWorktrees']>['inspect']>
>;

export function ManagedSessionWorktrees({
  provider,
  clientId,
  workspaceId,
  open,
  onOpenChange,
}: {
  provider: Pick<ManagedAgentProvider, 'storageKey' | 'sessionWorktrees'>;
  clientId: string;
  workspaceId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useI18n();
  const text = useManagedWorktreeText();
  const reason = useManagedWorktreeReason();
  const api = provider.sessionWorktrees;
  const [items, setItems] = useState<ManagedSessionWorktree[]>();
  const [selected, setSelected] = useState<string>();
  const [inspection, setInspection] = useState<Inspection>();
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [confirm, setConfirm] = useState(false);
  // 【補足】command: 削除（cleanup）コマンドの冪等キー。同じ worktree の再試行では同じキーを使い、
  // サーバー側で二重実行されないようにする。lifetime: ダイアログの「寿命」に紐づく AbortController で、
  // 対象が変わる/閉じると中断され、実行中の cleanup の結果を捨てる。
  // revision: 再読み込みのトリガー用カウンタ（増やすと一覧/詳細の useEffect が再実行される）。
  const command = useRef<{ id: string; key: string } | undefined>(undefined);
  const lifetime = useRef<AbortController | undefined>(undefined);
  const selectedRevision = items?.find(
    (item) => item.id === selected,
  )?.revision;

  // 【補足】provider・クライアント・ワークスペース・開閉が変わるたびに状態をリセットする。
  useEffect(() => {
    const abort = new AbortController();
    lifetime.current = abort;
    setItems(undefined);
    setSelected(undefined);
    setInspection(undefined);
    setError(undefined);
    setBusy(false);
    setConfirm(false);
    command.current = undefined;
    return () => abort.abort();
  }, [provider.storageKey, clientId, workspaceId, open]);

  // 【補足】ダイアログが開いている間、worktree 一覧を取得する。作成中/削除中の項目があれば
  // 2 秒後に再取得する（完了までの簡易ポーリング）。クリーンアップでタイマーと通信を止める。
  useEffect(() => {
    if (!open || !api) return;
    const abort = new AbortController();
    setError(undefined);
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      setLoading(true);
      try {
        const result = await api!.list(workspaceId, {
          clientId,
          signal: abort.signal,
        });
        if (abort.signal.aborted) return;
        setItems(result.data);
        if (
          result.data.some((item) =>
            ['preparing', 'removing'].includes(item.state),
          )
        )
          timer = setTimeout(() => void load(), 2000);
      } catch (failure) {
        if (!abort.signal.aborted)
          setError(
            failure instanceof Error ? failure.message : String(failure),
          );
      } finally {
        if (!abort.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [api, clientId, workspaceId, open, revision]);

  // 【補足】選択された worktree の詳細（削除可否 canCleanup・不可理由 cleanupBlocker）を取得する。
  // 一覧上のリビジョンが変わったときも取り直す。
  useEffect(() => {
    setInspection(undefined);
    if (!open || !api || !selected) return;
    const abort = new AbortController();
    void api
      .inspect(workspaceId, selected, { clientId, signal: abort.signal })
      .then(
        (value) => {
          if (!abort.signal.aborted) setInspection(value);
        },
        (failure: unknown) => {
          if (!abort.signal.aborted)
            setError(
              failure instanceof Error ? failure.message : String(failure),
            );
        },
      );
    return () => abort.abort();
  }, [api, clientId, workspaceId, open, selected, selectedRevision, revision]);

  // 【補足】cleanup: 確認ダイアログから呼ばれ、worktree を削除する。削除可能と確認済みで、
  // ダイアログが生きていて、処理中でない場合のみ実行。成功したら revision を進めて一覧を再取得する。
  async function cleanup() {
    const abort = lifetime.current;
    if (
      !api ||
      !inspection?.canCleanup ||
      !abort ||
      abort.signal.aborted ||
      busy
    )
      return;
    const id = inspection.worktree.id;
    if (command.current?.id !== id)
      command.current = { id, key: managedRequestId() };
    setBusy(true);
    setError(undefined);
    try {
      await api.cleanup(workspaceId, id, {
        clientId,
        idempotencyKey: command.current.key,
        signal: abort.signal,
      });
      if (abort.signal.aborted) return;
      command.current = undefined;
      setInspection(undefined);
      setConfirm(false);
      setRevision((value) => value + 1);
    } catch (failure) {
      if (!abort.signal.aborted)
        setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (!abort.signal.aborted) setBusy(false);
    }
  }

  // 【補足】処理中（busy）は両方のダイアログを閉じられないようにしている（onOpenChange で無視）。
  // 確認ダイアログの実行ボタンは preventDefault で自動で閉じる既定動作を止め、成功時に自分で閉じる。
  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(value) => {
          if (!busy) onOpenChange(value);
        }}
      >
        <DialogContent className="max-h-[calc(80vh_-_var(--web-shell-visual-viewport-inset-bottom,0px))] overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{text('manage')}</DialogTitle>
            <DialogDescription>{text('retained')}</DialogDescription>
          </DialogHeader>
          <p className="break-all">{workspaceId}</p>
          {error && (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          )}
          {loading && !items && <p role="status">{t('managed.loading')}</p>}
          {items?.length === 0 && <p>{text('empty')}</p>}
          <div className="space-y-3">
            {items?.map((item) => (
              <div key={item.id} className="space-y-2 rounded-md border p-3">
                <p className="break-all">
                  {text('session')}: {item.sessionId}
                </p>
                <p className="break-all">{item.cwdRelative}</p>
                <ManagedWorktreeStatus
                  worktree={
                    inspection?.worktree.id === item.id
                      ? inspection.worktree
                      : item
                  }
                />
                {item.state !== 'removed' && (
                  <Button
                    variant="outline"
                    disabled={busy || (selected === item.id && !inspection)}
                    onClick={() => {
                      setSelected(item.id);
                      setRevision((value) => value + 1);
                    }}
                  >
                    {text('inspect')}
                  </Button>
                )}
                {inspection?.worktree.id === item.id &&
                  (inspection.canCleanup ? (
                    <Button
                      variant="destructive"
                      disabled={busy}
                      onClick={() => setConfirm(true)}
                    >
                      {text('cleanup')}
                    </Button>
                  ) : inspection.cleanupBlocker ? (
                    <p role="status" className="text-muted-foreground">
                      {text('blocked')}: {reason(inspection.cleanupBlocker)}
                    </p>
                  ) : null)}
              </div>
            ))}
          </div>
          <Button
            variant="outline"
            disabled={loading || busy}
            onClick={() => setRevision((value) => value + 1)}
          >
            {t('managed.refresh')}
          </Button>
        </DialogContent>
      </Dialog>
      <AlertDialog
        open={confirm}
        onOpenChange={(value) => {
          if (!busy) setConfirm(value);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{text('confirm')}</AlertDialogTitle>
            <AlertDialogDescription>
              {text('confirmDescription')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <p className="break-all text-sm">
            {inspection?.worktree.cwdRelative}
          </p>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>
              {t('common.cancel')}
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={busy || !inspection?.canCleanup}
              onClick={(event) => {
                event.preventDefault();
                void cleanup();
              }}
            >
              {text('cleanup')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
