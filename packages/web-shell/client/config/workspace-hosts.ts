import { createContext, useEffect, useState } from 'react';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import {
  buildDaemonConnectionUrl,
  confirmDaemonTarget,
  getAllowedDaemonOrigin,
} from './daemon';

// 【補足】このファイルの役割: 「ワークスペースホスト」（ワークスペースを持つ各 daemon のオリジンと、
// そのワークスペースの id / cwd / 表示名）を localStorage に保存するカタログ。ホストがオフラインのときに
// サイドバーで最後に分かっていたプロジェクトを表示するスナップショットとしても使う。
// 呼び出し元: components/workspaces/WorkspaceHostProjects.tsx（rememberWorkspaceHost で更新、
// openHostedWorkspace で移動）、components/workspaces/WorkspaceLocation.tsx、config/host-fanout.ts、
// config/remote-connections.ts（forgetWorkspaceHost）、components/StandaloneAuth.tsx。
// 【補足】WorkspaceHostsEnabled: 複数ホスト機能を有効にするかを配る React コンテキスト（既定は無効）。
export const WorkspaceHostsEnabled = createContext(false);
const STORAGE_KEY = 'qwen-workspace-hosts';
export const WORKSPACE_HOSTS_CHANGE_EVENT = 'qwen-workspace-hosts';
const CHANGE_EVENT = WORKSPACE_HOSTS_CHANGE_EVENT;
export interface WorkspaceHost {
  origin: string;
  workspaces: Pick<DaemonWorkspaceCapability, 'id' | 'cwd' | 'displayName'>[];
}

// 【補足】localStorage の値は外部入力とみなし、形（origin が許可オリジン、workspaces の各要素が
// id/cwd 文字列を持つ等）を検証してから WorkspaceHost[] として返す。壊れていれば空配列。
export function readWorkspaceHosts(): WorkspaceHost[] {
  try {
    const value: unknown = JSON.parse(
      localStorage.getItem(STORAGE_KEY) || '[]',
    );
    if (!Array.isArray(value)) return [];
    return value.filter(
      (host): host is WorkspaceHost =>
        host &&
        typeof host.origin === 'string' &&
        getAllowedDaemonOrigin(host.origin) === host.origin &&
        Array.isArray(host.workspaces) &&
        host.workspaces.every(
          (ws: Record<string, unknown>) =>
            ws &&
            typeof ws.id === 'string' &&
            typeof ws.cwd === 'string' &&
            (ws.displayName === undefined ||
              typeof ws.displayName === 'string'),
        ),
    );
  } catch {
    return [];
  }
}

// 【補足】ホストのワークスペース一覧を保存（上書き／追加）する。内容が同じなら書き込みもイベント発火も
// しない（ポーリングのたびに購読者が再レンダーされるのを防ぐ）。
export function rememberWorkspaceHost(
  origin: string,
  workspaces: WorkspaceHost['workspaces'],
): void {
  const hosts = readWorkspaceHosts();
  const index = hosts.findIndex((host) => host.origin === origin);
  const host = {
    origin,
    workspaces: workspaces.map(({ id, cwd, displayName }) => ({
      id,
      cwd,
      displayName,
    })),
  };
  if (index >= 0) {
    if (JSON.stringify(hosts[index]) === JSON.stringify(host)) return;
    hosts[index] = host;
  } else {
    hosts.push(host);
  }
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(hosts));
    window.dispatchEvent(new Event(CHANGE_EVENT));
  } catch {
    // Connections remain usable when browser persistence is unavailable.
    // 日本語: ブラウザの永続化が使えなくても接続自体は使い続けられる。
  }
}

/**
 * Drop a host from the saved workspace catalog, e.g. when its connection is
 * removed from Settings: the fan-out group must disappear in the same tab,
 * not just on the next load.
 *
 * 日本語
 * 保存済みのワークスペースカタログからホストを削除する（例: 設定画面でその接続が削除されたとき）。
 * 次回読み込み時だけでなく、同じタブ内でファンアウトのグループが消える必要がある。
 */
export function forgetWorkspaceHost(origin: string): void {
  const hosts = readWorkspaceHosts().filter((host) => host.origin !== origin);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(hosts));
    window.dispatchEvent(new Event(CHANGE_EVENT));
  } catch {
    // Connections remain usable when browser persistence is unavailable.
    // 日本語: ブラウザの永続化が使えなくても接続自体は使い続けられる。
  }
}

/** Saved hosts, kept in sync with catalog updates from this and other tabs. （保存済みホスト一覧。このタブや他タブからのカタログ更新に追従する） */
export function useWorkspaceHosts(): WorkspaceHost[] {
  const [hosts, setHosts] = useState(readWorkspaceHosts);
  useEffect(() => {
    const update = () => setHosts(readWorkspaceHosts());
    window.addEventListener(CHANGE_EVENT, update);
    window.addEventListener('storage', update);
    return () => {
      window.removeEventListener(CHANGE_EVENT, update);
      window.removeEventListener('storage', update);
    };
  }, []);
  return hosts;
}

// 【補足】指定ホストへページ全体を遷移させる（旧来の方式）。必要ならワークスペース ID を
// `?workspace=` で事前選択させ、遷移前に接続先 daemon を確定（confirmDaemonTarget）しておく。
export function openHostedWorkspace(
  origin: string,
  workspaceId?: string,
): void {
  const href = buildDaemonConnectionUrl(origin, window.location.href);
  if (!href) return;
  const url = new URL(href);
  if (workspaceId) url.searchParams.set('workspace', workspaceId);
  confirmDaemonTarget(getAllowedDaemonOrigin(origin));
  window.location.assign(url.toString());
}
