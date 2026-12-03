/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createDaemonRestRequest } from '../daemon/rest-request.js';
import { persistDaemonToken } from './daemon';

// 【補足】このファイルの役割: URL フラグメントの `#pairing=<コード>`（ペアリングコード、一時的な
// 引き換え券）を daemon の `/web-shell/pairing/exchange` に POST し、正式な daemon トークンに
// 交換して client/config/daemon.ts の persistDaemonToken() で保存する。
// 呼び出し元: client/main.tsx の起動処理（トークン取得の手段の 1 つ）。
// 戻り値の意味:
// - undefined: `#pairing=` が無い（ペアリング処理の対象外）
// - { failed: true }: 交換に失敗（別オリジンの daemon、HTTP エラー、タイムアウト、不正な応答など）
// - { token }: 交換成功
// 【補足】コードは使い回しされないよう、成否に関係なく交換前に URL から除去する。
// また、ページ自身のオリジンの daemon 以外にはコードを送らない（他ホストへの漏洩防止）。
export async function exchangePairingCode(
  baseUrl: string,
): Promise<{ token?: string; failed?: boolean } | undefined> {
  const url = new URL(window.location.href);
  const fragment = new URLSearchParams(url.hash.slice(1));
  const code = fragment.get('pairing');
  // An empty `#pairing=` can never match the server's bearer shape, so it is
  // left in the hash and unexchanged rather than POSTed into a certain 401.
  // 日本語: 空の `#pairing=` はサーバー側の Bearer トークンの形式に一致し得ないので、確実に 401 に
  // なる POST を送るのではなく、ハッシュに残したまま交換しない。
  if (!code) return undefined;
  fragment.delete('pairing');
  url.hash = fragment.toString();
  window.history.replaceState(window.history.state, '', url);
  if (baseUrl !== window.location.origin) return { failed: true };
  // 【補足】`redirect: 'error'` でリダイレクト先にコードが流れるのを防ぎ、
  // `AbortSignal.timeout(10_000)` で 10 秒以内に応答が無ければ中断する（catch で failed 扱い）。
  try {
    const response = await createDaemonRestRequest(
      baseUrl,
      code,
      undefined,
      true,
    )('/web-shell/pairing/exchange', {
      method: 'POST',
      headers: { Authorization: `Bearer ${code}` },
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return { failed: true };
    const payload = (await response.json()) as { token?: unknown };
    if (typeof payload.token !== 'string' || !payload.token)
      return { failed: true };
    persistDaemonToken(payload.token, baseUrl);
    return { token: payload.token };
  } catch {
    return { failed: true };
  }
}
