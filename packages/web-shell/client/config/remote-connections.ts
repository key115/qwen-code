import { useEffect, useState } from 'react';
import {
  confirmDaemonTarget,
  getAllowedDaemonOrigin,
  getDaemonBaseUrl,
  navigateToDaemon,
  persistDaemonToken,
} from './daemon';
import { forgetWorkspaceHost } from './workspace-hosts';

// 【補足】このファイルの役割: スタンドアロン Web Shell が接続する「リモート接続」（別マシンで動く
// daemon のオリジン）の一覧を localStorage に保存・読み出しし、React から購読するためのフックを提供する。
// また「リモート接続を追加」フロー（リモート daemon のページへ遷移してトークンを確認し、元のページの
// 設定画面＞接続に戻る）の開始・完了・離脱を URL パラメーターと sessionStorage で管理する。
// 呼び出し元: components/StandaloneAuth.tsx、components/dialogs/DaemonStatusDialog.tsx、
// config/host-fanout.ts（ファンアウト対象ホストの算出）、config/daemon-target.tsx。
// 【補足】変更通知: 同一タブ内はカスタムイベント（REMOTE_CONNECTIONS_CHANGE_EVENT）、
// 他タブからの変更はブラウザ標準の 'storage' イベントで受け取る。
const STORAGE_KEY = 'qwen-remote-connections';
const ADD_FLOW_PARAM = 'addRemoteConnection';
const ADD_RETURN_URL_KEY = 'qwen-remote-connection-return';
const SETTINGS_PARAM = 'settings';
const CONNECTIONS_SETTINGS = 'Connections';
export const REMOTE_CONNECTIONS_CHANGE_EVENT = STORAGE_KEY;

export function formatOriginHost(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

function storeRemoteConnections(origins: string[]): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(origins));
    window.dispatchEvent(new Event(REMOTE_CONNECTIONS_CHANGE_EVENT));
  } catch {
    // A connection remains usable in the current tab when persistence fails.
    // 日本語: 永続化に失敗しても（プライベートモード、容量超過など）、現在のタブでは接続を使い続けられる。
  }
}

// 【補足】保存値を検証して読み出す。文字列であること、許可されたオリジン（getAllowedDaemonOrigin で
// 正規化しても同じ値）であること、ページ自身のオリジンでないことを満たすものだけを重複除去して返す。
// `(origin): origin is string =>` は型ガード（type guard）で、filter 後の配列を string[] に絞り込む。
export function readRemoteConnections(): string[] {
  try {
    const value: unknown = JSON.parse(
      window.localStorage.getItem(STORAGE_KEY) || '[]',
    );
    if (!Array.isArray(value)) return [];
    return Array.from(
      new Set(
        value.filter(
          (origin): origin is string =>
            typeof origin === 'string' &&
            getAllowedDaemonOrigin(origin) === origin &&
            origin !== window.location.origin,
        ),
      ),
    );
  } catch {
    return [];
  }
}

export function rememberRemoteConnection(origin: string): void {
  const normalized = getAllowedDaemonOrigin(origin);
  if (!normalized || normalized === window.location.origin) return;
  const connections = readRemoteConnections();
  if (connections.includes(normalized)) return;
  storeRemoteConnections([...connections, normalized]);
}

export function forgetRemoteConnection(origin: string): string[] {
  const connections = readRemoteConnections().filter(
    (connection) => connection !== origin,
  );
  storeRemoteConnections(connections);
  persistDaemonToken('', origin);
  // Its saved workspace identities must go too: fan-out groups union both
  // catalogs, so clearing only this one keeps the host listed.
  // 日本語: そのホストの保存済みワークスペース情報も消す必要がある。ファンアウトのグループは両方の
  // カタログの和集合なので、こちらだけ消してもホストが一覧に残ってしまう。
  // 【補足】直前の persistDaemonToken('', origin) はそのオリジンの保存済みトークンを消去する。
  forgetWorkspaceHost(origin);
  return connections;
}

/** Saved connection origins, kept in sync with catalog updates. （保存済みの接続先オリジン一覧。カタログの更新に追従する） */
export function useRemoteConnections(): string[] {
  const [connections, setConnections] = useState(readRemoteConnections);
  useEffect(() => {
    const update = () => setConnections(readRemoteConnections());
    window.addEventListener(REMOTE_CONNECTIONS_CHANGE_EVENT, update);
    window.addEventListener('storage', update);
    return () => {
      window.removeEventListener(REMOTE_CONNECTIONS_CHANGE_EVENT, update);
      window.removeEventListener('storage', update);
    };
  }, []);
  return connections;
}

export function isRemoteConnectionKnown(origin: string): boolean {
  return readRemoteConnections().includes(origin);
}

/**
 * Remote computers offered as a workspace location: the persisted catalog plus
 * the daemon this tab is pointed at, which is reachable now even if the catalog
 * write was refused. Callers use the count to decide whether a location step is
 * worth showing at all, so both sites must agree on the list.
 *
 * 日本語
 * ワークスペースの場所として提示するリモートコンピューター: 永続化されたカタログに加え、
 * このタブが現在向いている daemon（カタログへの書き込みが拒否されていても今は到達可能）を含める。
 * 呼び出し側はこの件数で「場所の選択」ステップを表示するかどうかを決めるので、両方の箇所で
 * 同じ一覧を使う必要がある。
 */
export function listRemoteComputers(): string[] {
  const current = getDaemonBaseUrl();
  return Array.from(
    new Set([
      ...readRemoteConnections(),
      ...(current && current !== window.location.origin ? [current] : []),
    ]),
  );
}

export function isRemoteConnectionAddActive(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    new URLSearchParams(window.location.search).get(ADD_FLOW_PARAM) === 'verify'
  );
}

function clearRemoteConnectionAddStep(): void {
  const url = new URL(window.location.href);
  if (!url.searchParams.has(ADD_FLOW_PARAM)) return;
  url.searchParams.delete(ADD_FLOW_PARAM);
  window.history.replaceState(window.history.state, '', url);
}

// 【補足】「リモート接続を追加」フローの開始:
// 1. 戻り先 URL（追加フロー用パラメーター・設定・token・ハッシュを除去）を sessionStorage に保存
// 2. navigateToDaemon() でリモート daemon のページへ遷移（continueFlow: 'connection'）
// 3. 遷移できなければ保存した戻り先を消して false を返す
// リモート側でトークン確認後、completeRemoteConnectionAdd() が接続を記録して元のページへ戻す。
export function startRemoteConnectionAdd(
  daemonOrigin: string,
  token?: string,
): boolean {
  const returnUrl = new URL(window.location.href);
  returnUrl.searchParams.delete(ADD_FLOW_PARAM);
  returnUrl.searchParams.delete(SETTINGS_PARAM);
  returnUrl.searchParams.delete('token');
  returnUrl.hash = '';

  try {
    window.sessionStorage.setItem(ADD_RETURN_URL_KEY, returnUrl.toString());
  } catch {
    return false;
  }

  const started = navigateToDaemon(daemonOrigin, token, {
    continueFlow: 'connection',
  });
  if (started) return true;

  try {
    window.sessionStorage.removeItem(ADD_RETURN_URL_KEY);
  } catch {
    // The write above succeeded; cleanup is best-effort after a failed switch.
    // 日本語: 上の書き込みは成功している。切り替え失敗後の後片付けはベストエフォートでよい。
  }
  return false;
}

// 【補足】保存しておいた戻り先 URL へ戻る。戻り先は同一オリジンに限り（オープンリダイレクト防止）、
// 設定画面の「接続」カテゴリを開くパラメーターを付け、戻り先が指していた daemon を
// confirmDaemonTarget() で接続先として確定してからページ遷移する。
function returnFromRemoteConnectionAdd(): boolean {
  let saved: string | null = null;
  try {
    saved = window.sessionStorage.getItem(ADD_RETURN_URL_KEY);
    window.sessionStorage.removeItem(ADD_RETURN_URL_KEY);
  } catch {
    return false;
  }
  if (!saved) return false;

  try {
    const url = new URL(saved);
    if (url.origin !== window.location.origin) return false;
    url.searchParams.delete(ADD_FLOW_PARAM);
    url.searchParams.delete('token');
    url.searchParams.set(SETTINGS_PARAM, CONNECTIONS_SETTINGS);
    url.hash = '';
    const savedDaemon = url.searchParams.get('daemon');
    const savedDaemonOrigin = savedDaemon
      ? getAllowedDaemonOrigin(savedDaemon)
      : url.origin;
    if (!savedDaemonOrigin) return false;
    confirmDaemonTarget(savedDaemonOrigin);
    window.location.assign(url.toString());
    return true;
  } catch {
    return false;
  }
}

export function completeRemoteConnectionAdd(origin: string): boolean {
  if (!isRemoteConnectionAddActive()) return false;
  rememberRemoteConnection(origin);
  if (returnFromRemoteConnectionAdd()) return true;
  clearRemoteConnectionAddStep();
  return false;
}

export function leaveRemoteConnectionAdd(): boolean {
  if (!isRemoteConnectionAddActive()) return false;
  if (returnFromRemoteConnectionAdd()) return true;
  clearRemoteConnectionAddStep();
  return false;
}

export function getInitialConnectionsSettingsCategory(): string | undefined {
  if (typeof window === 'undefined') return undefined;
  return new URLSearchParams(window.location.search).get(SETTINGS_PARAM) ===
    CONNECTIONS_SETTINGS
    ? CONNECTIONS_SETTINGS
    : undefined;
}

export function clearInitialConnectionsSettingsCategory(): void {
  const url = new URL(window.location.href);
  if (url.searchParams.get(SETTINGS_PARAM) !== CONNECTIONS_SETTINGS) return;
  url.searchParams.delete(SETTINGS_PARAM);
  window.history.replaceState(window.history.state, '', url);
}
