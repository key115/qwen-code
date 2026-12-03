import { createDaemonRestRequest } from '../daemon/rest-request.js';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import {
  confirmDaemonTarget,
  getAllowedDaemonOrigin,
  getDaemonToken,
  navigateToDaemon,
  persistDaemonToken,
} from './daemon';

// 【補足】このファイルの役割: 「リモートの daemon にワークスペースを追加する」ための処理群。
// 1. ページ遷移なしで、ページ自身の daemon のプロキシルート（/remote-workspace-path-suggestions、
//    /remote-workspaces）経由でリモート daemon のフォルダ候補を取得・ワークスペースを登録する
//    （ブラウザの CSP によりページから直接リモートへ fetch できないため）
// 2. 旧来の「リモート daemon のページへ遷移してフォルダを選び、元のページに戻る」フローの
//    開始・継続・離脱・完了を URL パラメーター（?addRemoteWorkspace=browse）と sessionStorage の
//    戻り先 URL で管理する
// 呼び出し元: client/App.tsx（追加ダイアログの候補取得・登録、起動時の後片付け）、
// components/StandaloneAuth.tsx、config/daemon.ts。
const FLOW_PARAM = 'addRemoteWorkspace';
const RETURN_URL_KEY = 'qwen-remote-workspace-return';

export interface RemotePathSuggestions {
  dir: string;
  sep: string;
  suggestions: { name: string; path: string }[];
  truncated: boolean;
}

/**
 * Headers for a call to this page's own daemon through one of its
 * remote-workspace proxy routes.
 *
 * Two different credentials travel together, and they are not interchangeable:
 * `Authorization` authenticates to the daemon that *serves* the proxy route —
 * the routes are registered behind that daemon's global bearer gate, so
 * omitting it 401s on any daemon started with `--token` — while
 * `X-Daemon-Token` carries the *target* daemon's credential for the proxy to
 * forward upstream.
 *
 * The serving daemon is the page origin, never `getDaemonBaseUrl()`: the proxy
 * URLs are relative, and a `?daemon=` override names the target of the proxy,
 * not the host answering it. Reading the token with no argument would hand the
 * target's credential to the serving daemon's gate whenever the shell is
 * pointed at another computer, which is exactly the case these routes exist
 * for.
 *
 * 日本語
 * ページ自身の daemon の、リモートワークスペース用プロキシルートを呼ぶ際のヘッダー。
 *
 * 2 種類の異なる認証情報を一緒に送り、両者は交換できない: `Authorization` はプロキシルートを
 * *提供する* daemon に対する認証で（ルートはその daemon のグローバルな Bearer 認証ゲートの後ろに
 * 登録されているので、`--token` 付きで起動した daemon では省略すると 401 になる）、
 * `X-Daemon-Token` はプロキシが上流へ転送する *ターゲット* daemon の認証情報を運ぶ。
 *
 * 提供側の daemon は常にページのオリジンであり、`getDaemonBaseUrl()` ではない。プロキシの URL は
 * 相対パスで、`?daemon=` による上書きはプロキシの転送先を示すものであって応答するホストではない。
 * 引数無しでトークンを読むと、シェルが別のコンピューターを向いているとき（まさにこれらのルートが
 * 存在する理由のケース）にターゲットの認証情報を提供側 daemon のゲートへ渡してしまう。
 */
function remoteProxyHeaders(
  targetOrigin: string,
  extra?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  const servingToken = getDaemonToken(window.location.origin);
  if (servingToken) headers['Authorization'] = `Bearer ${servingToken}`;
  const targetToken = getDaemonToken(targetOrigin);
  if (targetToken) headers['X-Daemon-Token'] = targetToken;
  return headers;
}

// 【補足】ターゲット daemon が 401 を返したとき: 保存済みトークンを消去し、そのリモートの場所を
// 選び直させる（ページ遷移してトークンを再取得するフローへ進む）。
function recoverRejectedTargetCredential(daemonOrigin: string): void {
  persistDaemonToken('', daemonOrigin);
  selectRemoteWorkspaceLocation(daemonOrigin);
}

/**
 * Fetches directory suggestions from an arbitrary daemon origin without
 * navigating the page. Used by the Add-workspace dialog's location switcher
 * so the user can browse a remote daemon's folders in place.
 *
 * Goes through the current daemon's proxy route to avoid CSP issues.
 *
 * 日本語
 * ページを遷移せずに、任意の daemon オリジンからディレクトリ候補を取得する。ワークスペース追加
 * ダイアログの場所切り替えで使い、ユーザーがその場でリモート daemon のフォルダを参照できるようにする。
 *
 * CSP の問題を避けるため、現在の daemon のプロキシルートを経由する。
 */
export async function fetchRemotePathSuggestions(
  daemonOrigin: string,
  prefix: string,
): Promise<RemotePathSuggestions> {
  const query = new URLSearchParams({ daemon: daemonOrigin, prefix });
  // The proxy answers for a remote target, so its failures must not be
  // attributed to the local daemon's availability.
  // 日本語: プロキシはリモートのターゲットの代わりに応答するので、その失敗をローカル daemon の
  // 可用性（availability）の問題として扱ってはならない（第 4 引数 true がその指定）。
  const res = await createDaemonRestRequest(
    '',
    getDaemonToken(window.location.origin),
    undefined,
    true,
  )(`/remote-workspace-path-suggestions?${query.toString()}`, {
    headers: remoteProxyHeaders(daemonOrigin),
  });
  if (!res.ok) {
    if (res.status === 401) recoverRejectedTargetCredential(daemonOrigin);
    throw new DaemonHttpError(
      res.status,
      undefined,
      `Failed to fetch directory suggestions from ${daemonOrigin}: ${res.status}`,
    );
  }
  return (await res.json()) as RemotePathSuggestions;
}

/**
 * Registers a workspace on an arbitrary daemon origin without navigating the
 * page. Used by the Add-workspace dialog when the user browsed a remote
 * daemon's folders in place and then confirms the add.
 *
 * Goes through the current daemon's proxy route to avoid CSP issues.
 *
 * 日本語
 * ページを遷移せずに、任意の daemon オリジンにワークスペースを登録する。ワークスペース追加
 * ダイアログで、ユーザーがその場でリモート daemon のフォルダを参照して追加を確定したときに使う。
 *
 * CSP の問題を避けるため、現在の daemon のプロキシルートを経由する。
 * 【補足】persist: true ならワークスペースを daemon 側の設定に永続化する。displayName は任意。
 */
export async function addWorkspaceToDaemon(
  daemonOrigin: string,
  cwd: string,
  persist: boolean,
  displayName?: string,
): Promise<void> {
  const res = await createDaemonRestRequest(
    '',
    getDaemonToken(window.location.origin),
    undefined,
    true,
  )('/remote-workspaces', {
    method: 'POST',
    headers: remoteProxyHeaders(daemonOrigin, {
      'Content-Type': 'application/json',
    }),
    body: JSON.stringify({
      daemon: daemonOrigin,
      cwd,
      ...(persist ? { persist: true } : {}),
      ...(displayName !== undefined ? { displayName } : {}),
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    if (res.status === 401) recoverRejectedTargetCredential(daemonOrigin);
    throw new DaemonHttpError(
      res.status,
      body,
      `Failed to add workspace on ${daemonOrigin}: ${res.status} ${body}`,
    );
  }
}

export function isRemoteWorkspaceAddActive(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    new URLSearchParams(window.location.search).get(FLOW_PARAM) === 'browse'
  );
}

export function clearRemoteWorkspaceAddStep(): void {
  const url = new URL(window.location.href);
  if (!url.searchParams.has(FLOW_PARAM)) return;
  url.searchParams.delete(FLOW_PARAM);
  window.history.replaceState(window.history.state, '', url);
}

// 【補足】遷移型フローの開始: 戻り先 URL を sessionStorage に保存してからリモート daemon のページへ
// 遷移する（continueFlow: 'workspace'）。遷移できなければ URL と保存内容を元に戻して false を返す。
export function startRemoteWorkspaceAdd(
  daemonOrigin: string,
  token?: string,
): boolean {
  const returnUrl = new URL(window.location.href);
  returnUrl.searchParams.delete(FLOW_PARAM);
  returnUrl.searchParams.delete('token');
  returnUrl.hash = '';

  try {
    window.sessionStorage.setItem(RETURN_URL_KEY, returnUrl.toString());
  } catch {
    return false;
  }

  const started = navigateToDaemon(daemonOrigin, token, {
    continueFlow: 'workspace',
  });
  if (started) return true;

  window.history.replaceState(window.history.state, '', returnUrl);
  try {
    window.sessionStorage.removeItem(RETURN_URL_KEY);
  } catch {
    // The write above succeeded; removal is best-effort after a failed switch.
    // 日本語: 上の書き込みは成功している。切り替え失敗後の削除はベストエフォートでよい。
  }
  return false;
}

// 【補足】既にフロー中（戻り先が保存済み）なら戻り先を上書きせずにそのまま別の daemon へ遷移し、
// そうでなければ新たにフローを開始する。
export function selectRemoteWorkspaceLocation(
  daemonOrigin: string,
  token?: string,
): boolean {
  try {
    if (window.sessionStorage.getItem(RETURN_URL_KEY)) {
      return navigateToDaemon(daemonOrigin, token, {
        continueFlow: 'workspace',
      });
    }
  } catch {
    return false;
  }
  return startRemoteWorkspaceAdd(daemonOrigin, token);
}

// 【補足】フローを中断して元のページへ戻る。戻り先は同一オリジンのみ許可し（オープンリダイレクト防止）、
// 戻り先が向いていた daemon を接続先として確定してから遷移する。戻れなければ false。
export function leaveRemoteWorkspaceAdd(): boolean {
  clearRemoteWorkspaceAddStep();
  let saved: string | null = null;
  try {
    saved = window.sessionStorage.getItem(RETURN_URL_KEY);
    window.sessionStorage.removeItem(RETURN_URL_KEY);
  } catch {
    return false;
  }
  if (!saved) return false;

  try {
    const url = new URL(saved);
    if (url.origin !== window.location.origin) return false;
    url.searchParams.delete('token');
    url.hash = '';
    url.searchParams.delete(FLOW_PARAM);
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

export function completeRemoteWorkspaceAdd(): void {
  clearRemoteWorkspaceAddStep();
  try {
    window.sessionStorage.removeItem(RETURN_URL_KEY);
  } catch {
    // The completed add does not depend on cleaning up its return location.
    // 日本語: 追加の完了は、戻り先の後片付けの成否に依存しない。
  }
}

/**
 * Drops a return location whose flow was abandoned rather than finished.
 *
 * The key is only ever written immediately before a navigation that carries
 * `FLOW_PARAM` (see startRemoteWorkspaceAdd and navigateToDaemon), so booting
 * without that marker means the hand-over was abandoned — a reload or the
 * browser's Back button strips the dialog but leaves this key behind, and the
 * next Cancel in any Add-workspace dialog would consume the stale location and
 * navigate the whole shell back to it.
 *
 * 日本語
 * 完了ではなく放棄されたフローの戻り先を破棄する。
 *
 * このキーは `FLOW_PARAM` を伴う遷移の直前にしか書き込まれない（startRemoteWorkspaceAdd と
 * navigateToDaemon を参照）ので、そのマーカー無しで起動したということは引き継ぎが放棄されたことを
 * 意味する。再読み込みやブラウザの戻るボタンはダイアログを消すがこのキーを残してしまい、次に
 * いずれかのワークスペース追加ダイアログでキャンセルしたとき、古い戻り先が消費されてシェル全体が
 * そこへ遷移してしまう。
 * 【補足】マーカーの有無の判定は呼び出し側（client/App.tsx の起動処理）が行い、本関数は無条件に削除する。
 */
export function discardAbandonedRemoteWorkspaceAdd(): void {
  try {
    window.sessionStorage.removeItem(RETURN_URL_KEY);
  } catch {
    // Nothing to discard when storage is unavailable.
    // 日本語: ストレージが使えないなら破棄すべきものも無い。
  }
}
