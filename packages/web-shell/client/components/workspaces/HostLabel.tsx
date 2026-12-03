import { Laptop, Server } from 'lucide-react';
import { useI18n } from '../../i18n';

/**
 * Icon + short name for one daemon host: the page origin reads as "Local",
 * anything else shows its URL host. Shared by the sidebar host groups and
 * the composer workspace picker so every surface names hosts identically.
 *
 * 日本語
 * 1 つの daemon ホストを表すアイコンと短い名前。ページ自身のオリジン（origin）なら
 * 「ローカル（Local）」、それ以外は URL のホスト部を表示する。サイドバーのホストグループと
 * コンポーザーのワークスペース選択で共有し、どの画面でも同じ呼び方でホストを示す。
 *
 * 【補足】このファイルの役割: ホスト表示用の小さなプレゼンテーション部品。
 * 呼び出し元: components/workspaces/WorkspaceHostProjects.tsx、components/WorkspaceSelector.tsx、
 * components/managed/WorkspaceBindingCreator.tsx。
 * `<>...</>` は React のフラグメント（余分な DOM 要素を作らずに複数要素を返す書き方）。
 */
export function HostLabel({ origin }: { origin: string }) {
  const { t } = useI18n();
  const local = origin === window.location.origin;
  const Icon = local ? Laptop : Server;
  return (
    <>
      <Icon className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="truncate">
        {local ? t('workspaceHost.local') : new URL(origin).host}
      </span>
    </>
  );
}
