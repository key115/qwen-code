// 【補足】このファイルの役割: マネージドセッション 1 件に対する操作メニュー（「…」ボタンの
// ドロップダウン）と、ライフサイクル操作（close / archive / delete など）の確認ダイアログを提供する。
// - 呼び出し元: ManagedSessionsPage.tsx（セッション一覧・サイドバーの各行、確認ダイアログ）。
// - 実際の操作実行と進行状態（ManagedLifecycleState）は use-managed-session-lifecycle.ts が管理し、
//   このファイルは表示とコールバック呼び出しだけを担当する。
import { EllipsisVerticalIcon, MoreHorizontalIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import { DialogShell } from '../dialogs/DialogShell';
import sidebarStyles from '../sidebar/WebShellSidebar.module.css';
import type {
  ManagedAgentSessionSummary,
  ManagedLifecycleAction,
} from './managed-agent-provider';
import type { ManagedLifecycleState } from './use-managed-session-lifecycle';

// 【補足】managedSessionActions: セッションのライフサイクル状態とサーバーが申告する能力
// （capabilities）から、実行可能な操作の一覧を返す。
// - active: 閉じる / 閉じてアーカイブ / 削除
// - closed: アーカイブ / 削除
// - archived: アーカイブ解除 / 削除
// `'close' as const` はリテラル型を保つための記法で、戻り値を ManagedLifecycleAction[] に合わせる。
// 条件付き要素はスプレッド構文 ...(cond ? [x] : []) で「条件が真のときだけ配列に入れる」イディオム。
export function managedSessionActions(
  session: ManagedAgentSessionSummary,
): ManagedLifecycleAction[] {
  const caps = session.capabilities;
  switch (session.lifecycleStatus) {
    case 'active':
      return [
        ...(caps.sessionClose ? ['close' as const] : []),
        ...(caps.sessionClose ? ['close_archive' as const] : []),
        ...(caps.sessionDelete ? ['delete' as const] : []),
      ];
    case 'closed':
      return [
        ...(caps.sessionArchive ? ['archive' as const] : []),
        ...(caps.sessionDelete ? ['delete' as const] : []),
      ];
    case 'archived':
      return [
        ...(caps.sessionUnarchive ? ['unarchive' as const] : []),
        ...(caps.sessionDelete ? ['delete' as const] : []),
      ];
    default:
      return [];
  }
}

export function ManagedSessionActions({
  session,
  sidebar = false,
  lifecycle,
  exporting,
  state,
  onAction,
  onExport,
  onConfirm,
  onRename,
}: {
  session: ManagedAgentSessionSummary;
  sidebar?: boolean;
  lifecycle: boolean;
  exporting?: boolean;
  state?: ManagedLifecycleState;
  onAction: (
    session: ManagedAgentSessionSummary,
    action: ManagedLifecycleAction,
  ) => void;
  onExport?: (sessionId: string, format: 'html' | 'md') => void;
  onConfirm: (sessionId: string) => void;
  onRename?: () => void;
}) {
  const { t } = useI18n();
  // 【補足】lifecycle=false ならライフサイクル操作は出さない。canManage は session* 系の能力を
  // 1 つでも持つか（失敗した操作の「再試行」を出してよいかの判定に使う）。
  // 表示すべき項目が 1 つも無ければメニュー自体を描画しない。
  // sidebar=true ではサイドバー用 CSS Modules のボタン、それ以外は共通 Button を使う。
  const actions = lifecycle ? managedSessionActions(session) : [];
  const canManage = Object.entries(session.capabilities).some(
    ([key, value]) => key.startsWith('session') && value === true,
  );
  if (!actions.length && !onExport && !state && !onRename) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        {sidebar ? (
          <button
            type="button"
            className={sidebarStyles.sessionActionButton}
            aria-label={`${t('managed.sessionActions')}: ${session.title}`}
            title={t('sidebar.moreActions')}
          >
            <EllipsisVerticalIcon aria-hidden="true" />
          </button>
        ) : (
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={`${t('managed.sessionActions')}: ${session.title}`}
          >
            <MoreHorizontalIcon aria-hidden="true" />
          </Button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className={onExport ? 'w-72 max-w-[calc(100vw-1rem)]' : undefined}
      >
        {onRename && (
          <DropdownMenuItem
            disabled={Boolean(state?.canConfirm || state?.busy)}
            onSelect={onRename}
          >
            {t('sidebar.rename')}
          </DropdownMenuItem>
        )}
        {exporting && (
          <DropdownMenuItem disabled>{t('managed.exporting')}</DropdownMenuItem>
        )}
        {state && (
          <DropdownMenuItem disabled>
            {t(`managed.lifecycle.${state.status}`)}
          </DropdownMenuItem>
        )}
        {state?.canConfirm &&
          !state.busy &&
          (canManage || state.status !== 'failed') && (
            <DropdownMenuItem onSelect={() => onConfirm(session.sessionId)}>
              {t(
                state.status === 'failed'
                  ? 'managed.lifecycle.retry'
                  : 'managed.lifecycle.confirm',
              )}
            </DropdownMenuItem>
          )}
        {actions.map((action) => (
          <DropdownMenuItem
            key={action}
            disabled={Boolean(state?.canConfirm || state?.busy)}
            onSelect={() => onAction(session, action)}
          >
            {t(`managed.lifecycle.${action}`)}
          </DropdownMenuItem>
        ))}
        {onExport && (
          <>
            <DropdownMenuItem
              className="flex-col items-start gap-0.5 whitespace-normal"
              disabled={exporting}
              onSelect={() => onExport(session.sessionId, 'html')}
            >
              <span>{t('managed.exportHtml')}</span>
              <span className="text-xs leading-snug text-muted-foreground">
                {t('managed.exportHtmlDescription')}
              </span>
            </DropdownMenuItem>
            <DropdownMenuItem
              className="flex-col items-start gap-0.5 whitespace-normal"
              disabled={exporting}
              onSelect={() => onExport(session.sessionId, 'md')}
            >
              <span>{t('managed.exportMarkdown')}</span>
              <span className="text-xs leading-snug text-muted-foreground">
                {t('managed.exportMarkdownDescription')}
              </span>
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// 【補足】ManagedLifecycleConfirmation: 選んだ操作を実行する前の確認ダイアログ。
// delete は破壊的操作として destructive スタイルと専用の説明文を使う。
export function ManagedLifecycleConfirmation({
  session,
  action,
  onConfirm,
  onClose,
}: {
  session: ManagedAgentSessionSummary;
  action: ManagedLifecycleAction;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  return (
    <DialogShell
      title={t(`managed.lifecycle.${action}`)}
      size="sm"
      onClose={onClose}
    >
      <div className="flex flex-col gap-4">
        <p className="break-words font-medium">{session.title}</p>
        <p>
          {t(
            action === 'delete'
              ? 'managed.lifecycle.deleteDescription'
              : 'managed.lifecycle.closeDescription',
          )}
        </p>
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            variant={action === 'delete' ? 'destructive' : 'default'}
            onClick={onConfirm}
          >
            {t(`managed.lifecycle.${action}`)}
          </Button>
        </div>
      </div>
    </DialogShell>
  );
}
