import { Laptop, Server } from 'lucide-react';
import { getDaemonBaseUrl } from '../../config/daemon';
import { useWorkspaceHosts } from '../../config/workspace-hosts';
import { useI18n } from '../../i18n';

/**
 * Compact label naming the host a chat runs on, with the working directory in
 * its tooltip. Hidden until a project can live on more than one host.
 * `hostOrigin` names the ACTIVE session's host on multi-daemon pages; without
 * it the page daemon (the behavior before fan-out) decides.
 *
 * 日本語
 * チャットが動いているホストを示すコンパクトなラベル。作業ディレクトリ（cwd）はツールチップ
 * （title 属性）に出す。プロジェクトが複数ホストに存在し得る状況になるまでは非表示。
 * 複数 daemon を扱うページでは `hostOrigin` がアクティブなセッションのホストを示し、
 * 指定が無ければページの daemon（ファンアウト導入前の挙動）で判定する。
 *
 * 【補足】このファイルの役割: 現在のチャットがローカル／リモートどちらのホストで実行中かを示す。
 * 呼び出し元: client/App.tsx、components/dialogs/AddWorkspaceDialog.tsx など。
 * ホスト一覧は config/workspace-hosts.ts の useWorkspaceHosts()、既定の接続先は
 * config/daemon.ts の getDaemonBaseUrl() から得る。
 */
export function WorkspaceLocation({
  cwd,
  hostOrigin,
}: {
  cwd?: string;
  hostOrigin?: string;
}) {
  const { t } = useI18n();
  const hosts = useWorkspaceHosts();
  const origin = hostOrigin ?? getDaemonBaseUrl();
  const remote = Boolean(origin) && origin !== window.location.origin;
  // 【補足】表示条件: 現在のホストがリモート、または登録済みホストにページ以外のオリジンが
  // 1 つでもある場合のみ表示する。ローカル単独構成では情報量が無いので null（何も描画しない）を返す。
  if (
    !remote &&
    !hosts.some((host) => host.origin !== window.location.origin)
  ) {
    return null;
  }
  const Icon = remote ? Server : Laptop;
  const host = remote ? new URL(origin).host : t('workspaceHost.local');
  const label = remote ? `${t('workspaceHost.remote')} · ${host}` : host;
  return (
    <span
      className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-md border border-border px-2 py-0.5 text-xs text-muted-foreground"
      title={cwd ? `${remote ? origin : host} — ${cwd}` : label}
      data-testid="workspace-location"
    >
      <Icon className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="truncate">{label}</span>
    </span>
  );
}
