/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Web Shell（ブラウザ側クライアント）が daemon セッションに接続（attach）する際の
// 「クライアント ID（clientId）」のライフサイクルを扱う小さなユーティリティ群。
// - getStableClientId / getPersistedClientId / persistStableClientId: タブ単位の sessionStorage に
//   セッションごとの clientId を保存・再利用し、リロード後も同じ clientId で再接続できるようにする。
// - detachDaemonClient: daemon の `POST /session/:id/detach` を呼び、サーバー側からこのクライアントを切り離す。
// 主な呼び出し元: packages/web-shell/client/daemon/session/DaemonSessionProvider.tsx（初期化・タブ終了時の detach）、
// packages/web-shell/client/daemon/session/actions.ts（セッション切り替え・fork・復元時の clientId 永続化）。
import { randomUUID } from '../../utils/random-uuid.js';
import { createDaemonRestRequest } from '../rest-request.js';

// Keep the persisted key stable across the WebUI-to-Web-Shell migration.
// 旧 WebUI から Web Shell への移行をまたいでも、永続化キーを変えずに維持する。
// 【補足】キー名に旧名称 "webui" が残っているのは意図的。変えると既存タブの保存済み clientId が読めなくなる。
const SESSION_CLIENT_ID_STORAGE_PREFIX = 'qwen-code-webui-client-id:session:';

// 【補足】clientId を決定する。優先順位は
//   1. 引数で明示された clientId
//   2. sessionId があれば sessionStorage に保存済みの clientId
//   3. 上記がなければ新規生成（`webui_<UUID>`）
// SSR（`window` が無い環境）や sessionStorage が例外を投げる環境（プライベートモード等）では常に新規生成する。
// Java と違い TypeScript の `sessionId?: string` は「省略可能な引数」で、省略時は undefined になる。
export function getStableClientId(
  clientId: string | undefined,
  sessionId?: string,
): string {
  if (clientId) return clientId;
  if (typeof window === 'undefined') return createWebShellClientId();
  try {
    if (sessionId) {
      const existingSessionClientId = window.sessionStorage.getItem(
        sessionClientIdKey(sessionId),
      );
      if (existingSessionClientId) return existingSessionClientId;
    }
    return createWebShellClientId();
  } catch {
    return createWebShellClientId();
  }
}

/**
 * Read the client id persisted for `sessionId` without generating one. Returns
 * `undefined` when nothing is stored (SSR, private-mode quota failure, or a
 * session this client never attached). Callers use this to act on behalf of a
 * NON-current session, where `getStableClientId`'s generate-on-miss would mint
 * an unrelated id that is not attached to the target session.
 *
 * 日本語
 * `sessionId` に対して永続化された clientId を、新規生成せずに読み取る。何も保存されていなければ
 * （SSR、プライベートモードのクォータ失敗、またはこのクライアントが一度も attach していないセッション）
 * `undefined` を返す。呼び出し側は「現在表示中ではない（NON-current）」セッションに代わって操作する際に
 * これを使う。`getStableClientId` の「見つからなければ生成する」動作では、対象セッションに attach されていない
 * 無関係な ID を作ってしまうため。
 * 【補足】actions.ts の非カレントセッション向け操作（removeAttachment / removeMidTurnMessage /
 * sendMidTurnMessagesNow）で
 * `getPersistedClientId(sessionId) ?? session.clientId` の形で使われる。
 */
export function getPersistedClientId(sessionId: string): string | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    return (
      window.sessionStorage.getItem(sessionClientIdKey(sessionId)) ?? undefined
    );
  } catch {
    return undefined;
  }
}

// 【補足】attach に成功した clientId を sessionStorage に保存する。clientId / sessionId のどちらかが無い場合や
// SSR では何もしない。sessionStorage はタブ単位なので、別タブは別の clientId を持つ（daemon 側で別クライアント扱い）。
export function persistStableClientId(
  clientId: string | undefined,
  sessionId?: string,
): void {
  if (!clientId || !sessionId || typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(sessionClientIdKey(sessionId), clientId);
  } catch {
    // Best-effort persistence only. Private-mode or quota failures should not
    // break an already attached daemon session.
    // 永続化はベストエフォート（できれば行う）に留める。プライベートモードやクォータ超過で失敗しても、
    // 既に attach 済みの daemon セッションを壊してはならない。
  }
}

// 【補足】daemon に `POST /session/{sessionId}/detach` を送り、このクライアントをセッションから切り離す。
// - `X-Qwen-Client-Id` ヘッダーで切り離すクライアントを指定し、token があれば Bearer 認証を付ける。
// - `keepalive: true` はページ離脱（タブを閉じる・リロード）中でもブラウザにリクエストを送り切らせるための fetch オプション。
// - 204（成功）と 404（セッション／クライアントが既に存在しない）はどちらも「切り離し済み」とみなして正常終了。
//   それ以外のステータスは例外を投げる。clientId が無ければ何もしない。
export async function detachDaemonClient(opts: {
  baseUrl: string;
  token?: string;
  sessionId: string;
  clientId?: string;
}): Promise<void> {
  if (!opts.clientId) return;
  const headers: Record<string, string> = {
    'X-Qwen-Client-Id': opts.clientId,
  };
  if (opts.token) headers['Authorization'] = `Bearer ${opts.token}`;
  const path = `/session/${encodeURIComponent(opts.sessionId)}/detach`;
  const res = await createDaemonRestRequest(opts.baseUrl, opts.token)(path, {
    method: 'POST',
    headers,
    keepalive: true,
  });
  if (res.status === 204 || res.status === 404) return;
  throw new Error(`Detach client failed (${res.status})`);
}

// 【補足】`webui_` プレフィックス付きのランダムな clientId を生成する（プレフィックスも移行互換のため旧名のまま）。
function createWebShellClientId(): string {
  return `webui_${randomUUID()}`;
}

function sessionClientIdKey(sessionId: string): string {
  return `${SESSION_CLIENT_ID_STORAGE_PREFIX}${encodeURIComponent(sessionId)}`;
}
