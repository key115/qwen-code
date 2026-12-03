/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Process-wide routing for the MCP OAuth "open the browser" hook.
 *
 * Core keeps a **single** opener slot (`setMcpOAuthBrowserOpener`): installing
 * one replaces the previous, clearing it drops it. A daemon runs many
 * sessions plus its own daemon-level authorizations in one process, so each
 * of them registers here instead of taking the slot:
 *
 * - the first registration installs the dispatcher, later ones only join the
 *   table; the slot is cleared once the table is empty again (restoring core's
 *   default browser launcher);
 * - the dispatcher asks each registered opener in registration order. An
 *   opener that has no flow for the server throws, and the next one is asked;
 *   when nobody claims the request the last error is rethrown, which makes
 *   core fall back to its default launcher.
 *
 * Host-driven flows carry a flowId. Owners must match it before claiming the
 * request; the provider never falls back to a browser for an unclaimed flowId.
 *
 * 日本語
 * MCP OAuth の「ブラウザを開く」フックを、プロセス全体で振り分ける仕組み。
 *
 * core はブラウザを開く処理（opener）の枠を **1 つだけ** 持つ（`setMcpOAuthBrowserOpener`）。
 * 設定すると前の opener は置き換えられ、クリアすると消える。デーモンは 1 プロセス内で多数のセッションと
 * デーモン自身の認可処理を動かすため、それぞれが枠を奪い合うのではなく、ここに登録する。
 *
 * - 最初の登録で振り分け関数（dispatcher）を枠に設定し、以降の登録は表に追加するだけ。
 *   表が空に戻ったら枠をクリアする（core 既定のブラウザ起動処理に戻る）。
 * - dispatcher は登録順に各 opener に問い合わせる。そのサーバーの認可フローを持たない opener は
 *   例外を投げ、次の opener に回る。誰も引き受けなければ最後のエラーを再送出し、
 *   core は既定のブラウザ起動処理にフォールバックする。
 *
 * ホスト主導のフローは flowId を持つ。所有者は flowId が一致することを確認してから引き受けること。
 * 引き受け手のいない flowId に対して、provider がブラウザへフォールバックすることはない。
 *
 * 【補足】このファイルの役割: 上記の登録表と dispatcher。主な呼び出し元は harness/cli の daemon-host.ts、
 * thread-manager/mcp/admin/authorization.ts、core の sessionMcpManager/sessionMcpManager.ts。
 * 枠の実体は connector/oauth/provider.ts にある。
 */

import {
  setMcpOAuthBrowserOpener,
  type McpOAuthBrowserOpenMeta,
  type McpOAuthBrowserOpenResult,
  type McpOAuthBrowserOpener,
} from './connector/oauth/provider.js';

// 【補足】登録表。キーに Symbol（毎回必ず一意になる値）を使うことで、登録者ごとの解除用ハンドルにしている。
// JavaScript の Map は挿入順を保持するので、values() の反復順 = 登録順になる。
const registrations = new Map<symbol, McpOAuthBrowserOpener>();

// 【補足】opener を登録し、解除に使うキー（Symbol）を返す。表が 0→1 件になったときだけ
// dispatcher を core の枠に設定する。
export function registerMcpOAuthOpener(opener: McpOAuthBrowserOpener): symbol {
  const key = Symbol('mcp-oauth-opener');
  registrations.set(key, opener);
  if (registrations.size === 1) {
    setMcpOAuthBrowserOpener(dispatchOAuthOpen);
  }
  return key;
}

// 【補足】登録解除。未登録のキーや undefined は何もしない（二重解除しても安全）。
// 表が空になったら枠を null に戻し、core 既定のブラウザ起動に戻す。
export function unregisterMcpOAuthOpener(key: symbol | undefined): void {
  if (key === undefined || !registrations.delete(key)) return;
  if (registrations.size === 0) {
    setMcpOAuthBrowserOpener(null);
  }
}

// 【補足】core の枠に設定される振り分け関数。登録順に opener を試し、最初に成功したものの結果を返す。
// `return await` にしているのは、opener の Promise が reject したとき try/catch で捕まえて
// 次の opener に進むため（`await` なしで return すると catch を素通りしてしまう）。
async function dispatchOAuthOpen(
  authUrl: string,
  meta: McpOAuthBrowserOpenMeta,
): Promise<void | McpOAuthBrowserOpenResult> {
  let lastError: unknown;
  for (const opener of registrations.values()) {
    try {
      return await opener(authUrl, meta);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error('no MCP OAuth flow is in progress');
}
