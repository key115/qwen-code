// 【補足】このファイルの役割: 「ワークスペースを追加」ダイアログのうち、まだフォルダ一覧を
// 表示できない段階（読み込み中・エラー・非対応）を表す簡易ダイアログ。
// 呼び出し元は packages/web-shell/client/App.tsx（showAddWorkspaceDialog 表示時）で、
// デーモン（daemon）の機能情報が未取得なら「読み込み中 / 接続エラー」、
// 接続済みだが動的なワークスペース登録に非対応なら「非対応」のメッセージを渡す。
// 表示可能になると App.tsx 側で AddWorkspaceDialog に切り替わる。
import { useI18n } from '../../i18n';
import { DialogShell } from './DialogShell';
import { Button } from '../ui/button';
import type { ReactNode } from 'react';

/**
 * The folder step before it can show folders: the daemon's capabilities are
 * still loading, the lookup failed, or the daemon cannot register workspaces at
 * all. One shell for all three, so the states cannot overlap or leave a gap.
 *
 * 日本語
 * フォルダを表示できるようになる前のフォルダ選択ステップ。デーモンの機能情報（capabilities）が
 * まだ読み込み中、取得に失敗した、またはデーモンがそもそもワークスペースを登録できない、
 * のいずれかの状態を表す。3 つの状態で 1 つのダイアログ枠（shell）を共有するため、
 * 状態同士が重なったり、どの状態にも当てはまらない隙間が生じたりしない。
 *
 * 【補足】props の意味:
 * - message: 本文に表示する状態メッセージ（i18n 済み文字列）。
 * - tone: 'status'（読み込み中など穏当な通知）か 'alert'（エラー・非対応）。そのまま
 *   `<p>` の ARIA role になり、スクリーンリーダーの読み上げの緊急度が変わる。
 * - subtitle: 追加先（ローカル / 接続先ホストなど）を示す副題。
 * - children: App.tsx から渡される実行場所の選択欄（workspaceExecutionField）など。
 */
export function WorkspaceAddStatusDialog({
  message,
  tone,
  subtitle,
  onClose,
  children,
}: {
  message: string;
  tone: 'status' | 'alert';
  subtitle?: string;
  onClose: () => void;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <DialogShell
      title={t('sidebar.addWorkspaceTitle')}
      subtitle={subtitle}
      size="md"
      onClose={onClose}
    >
      <div className="flex flex-col gap-5">
        {children}
        <p role={tone}>{message}</p>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose}>
            {t('sidebar.addWorkspaceCancel')}
          </Button>
        </div>
      </div>
    </DialogShell>
  );
}
