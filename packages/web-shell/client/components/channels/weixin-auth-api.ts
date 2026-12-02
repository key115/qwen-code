/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: WeChat（微信 / Weixin）ログイン用のデーモン REST API を呼ぶ薄いクライアント。
// - デーモン側の実装は packages/cli/src/serve/routes/weixin-auth.ts（/auth/weixin 以下のルート）。
// - 呼び出し元は ./ChannelsManagerPage.tsx で、ここの関数群を WeixinLoginApi（./WeixinLoginPanel.tsx の props 型）
//   に詰めて WeixinLoginPanel に渡す。
// - 流れ: status 取得 → start（QR 発行）→ poll（スキャン状態の確認を繰り返す）→ 完了 / cancel / revoke（ログアウト）。
// - 404 は「古いデーモンでこの機能が無い」とみなして undefined を返す（UI は「未対応」と表示する）。
import type {
  DaemonClient,
  DaemonWeixinAccountStatus,
  DaemonWeixinLoginFlow,
} from '@qwen-code/sdk/daemon';
import { createDaemonRestRequest } from '../../daemon/rest-request.js';

/**
 * The WeChat credential is process-global, so these routes have no workspace
 * segment and are called on the root client — the same shape as
 * `local-control-api.ts`, not the workspace-scoped channel management client.
 *
 * 日本語
 * WeChat の資格情報はプロセス全体で 1 つ（process-global）なので、これらのルートにはワークスペースの
 * パスセグメントが無く、ルートのクライアントに対して呼ぶ — `local-control-api.ts` と同じ形であり、
 * ワークスペース単位のチャネル管理クライアントとは異なる。
 * 【補足】baseUrl はデーモンの URL、token は Bearer 認証トークン、client は既存の DaemonClient を
 * 使い回す場合に渡す（省略時は createDaemonRestRequest 内で生成される）。
 */
export interface WeixinAuthTarget {
  baseUrl: string;
  token?: string;
  client?: DaemonClient;
}

/**
 * Budget for the synchronous reads and for polling — not for starting a flow,
 * which has its own below. The daemon's abandonment bound has to exceed it: the
 * panel schedules its next poll only after this one settles, so a stalled
 * request delays the next poll the daemon can see by this much. Pinned against
 * that bound by `weixin-auth.test.ts` in the CLI package.
 *
 * 日本語
 * 同期的な読み取りとポーリング用の時間予算（タイムアウト）— フロー開始用ではない（そちらは下に別にある）。
 * デーモン側の「放棄（abandonment）」判定の上限はこの値より大きくなければならない: パネルは今回のポーリングが
 * 決着してから次のポーリングを予約するので、詰まったリクエストがあると、デーモンから見える次のポーリングが
 * 最大でこの時間だけ遅れるからである。CLI パッケージの `weixin-auth.test.ts` でその上限との大小関係を固定している。
 * 【補足】`15_000` の `_` は数値リテラルの区切り（Java の `15_000` と同じ）。
 */
const WEIXIN_REQUEST_TIMEOUT_MS = 15_000;

/**
 * Starting a flow is not a synchronous read: the handler awaits the upstream
 * QR mint, which the daemon bounds at 30 s (`QR_MINT_TIMEOUT_MS`). Sharing the
 * poll budget aborted any mint taking 16–30 s in the browser, and the daemon
 * then cancelled the flow it was about to return — a failure on a request it
 * was designed to allow. Only the poll budget feeds the abandonment contract,
 * so this one can be longer without moving that bound.
 *
 * The mint bound plus headroom, not the bound itself: after the mint resolves
 * the handler still renders the QR before it answers, so matching the bound
 * exactly lets the client abort a mint the daemon was about to complete — the
 * same race, moved from 15 s to 30 s. Same rule as the SDK's
 * `MCP_RESTART_DEFAULT_TIMEOUT_MS`. Pinned against the daemon's own bound by
 * `weixin-auth.test.ts` in the CLI package.
 *
 * 日本語
 * フローの開始は同期的な読み取りではない: ハンドラーは上流（WeChat 側）での QR 発行（mint）を待ち、デーモンは
 * それを 30 秒（`QR_MINT_TIMEOUT_MS`）で打ち切る。ポーリング用の予算を共用していた頃は、16〜30 秒かかる発行を
 * ブラウザ側が中断してしまい、デーモンは返そうとしていたフローをキャンセルしていた — 本来許容するよう設計された
 * リクエストでの失敗である。放棄の契約に関わるのはポーリング用の予算だけなので、こちらは上限を動かさずに長くできる。
 *
 * 値は発行の上限そのものではなく「上限 + 余裕」: 発行が終わった後もハンドラーは QR を描画してから応答するので、
 * 上限とぴったり同じにすると、デーモンが完了させる直前の発行をクライアントが中断しうる — 同じ競合が 15 秒から
 * 30 秒に移っただけになる。SDK の `MCP_RESTART_DEFAULT_TIMEOUT_MS` と同じ考え方。CLI パッケージの
 * `weixin-auth.test.ts` でデーモン自身の上限に対して固定している。
 */
const WEIXIN_START_TIMEOUT_MS = 35_000;

// 【補足】WeChat ログイン API の失敗を表す例外。code はデーモンが返すエラーコード、status は HTTP ステータス。
// コンストラクタ引数の `readonly code?: string` は「パラメータプロパティ」という TS 固有の省略記法で、
// 同名の読み取り専用フィールドの宣言と代入を兼ねる（Java の record のコンポーネントに近い）。
export class WeixinAuthError extends Error {
  constructor(
    message: string,
    readonly code?: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'WeixinAuthError';
  }
}

// 【補足】全 API 共通の送信ヘルパー。
// 1. createDaemonRestRequest()（../../daemon/rest-request.ts）でデーモンへの fetch 相当の関数を作り、呼び出す。
// 2. AbortSignal.timeout(timeoutMs) でタイムアウト時に自動中断（AbortSignal）させる。
// 3. 404 → undefined（未対応）、本文は JSON として解析。成功なのに JSON が壊れていれば例外。
// 4. 失敗ステータスなら error → code → statusText → 汎用文言の順でメッセージを選び WeixinAuthError を投げる。
// ジェネリクス <T> は戻り値 JSON の型で、実行時には検証されない（型アサーション `as` で付けているだけ）。
async function send<T>(
  target: WeixinAuthTarget,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  timeoutMs: number = WEIXIN_REQUEST_TIMEOUT_MS,
): Promise<T | undefined> {
  const response = await createDaemonRestRequest(
    target.baseUrl,
    target.token,
    target.client,
  )(path, {
    method,
    headers: new Headers(
      target.token ? { Authorization: `Bearer ${target.token}` } : undefined,
    ),
    signal: AbortSignal.timeout(timeoutMs),
  });
  // A daemon that predates these routes answers 404; callers render that as
  // "unsupported" rather than as a failure.
  // これらのルートより古いデーモンは 404 を返す。呼び出し側はそれを失敗ではなく「未対応」として表示する。
  if (response.status === 404) return undefined;
  const text = await response.text();
  let payload: (T & { code?: string; error?: string }) | undefined;
  try {
    payload = (text ? JSON.parse(text) : undefined) as
      | (T & { code?: string; error?: string })
      | undefined;
  } catch {
    if (response.ok) throw new WeixinAuthError('Invalid WeChat login response');
  }
  if (!response.ok) {
    throw new WeixinAuthError(
      payload?.error?.trim() ||
        payload?.code ||
        response.statusText ||
        `WeChat login request failed (${response.status})`,
      payload?.code,
      response.status,
    );
  }
  return payload;
}

// 【補足】以下 5 つが公開 API。それぞれデーモンの 1 ルートに対応する:
// - GET    /auth/weixin              … ログイン済みアカウントの状態
// - POST   /auth/weixin/flows        … QR ログインフローの開始（長めのタイムアウト）
// - GET    /auth/weixin/flows/:id    … フローの進捗ポーリング
// - DELETE /auth/weixin/flows/:id    … フローの破棄
// - POST   /auth/weixin/revoke       … 保存済み資格情報の取り消し（ログアウト）
// id は encodeURIComponent でエスケープし、パスの注入を防ぐ。
export async function getWeixinAccountStatus(
  target: WeixinAuthTarget,
): Promise<DaemonWeixinAccountStatus | undefined> {
  return send<DaemonWeixinAccountStatus>(target, 'GET', '/auth/weixin');
}

export async function startWeixinLogin(
  target: WeixinAuthTarget,
): Promise<DaemonWeixinLoginFlow | undefined> {
  return send<DaemonWeixinLoginFlow>(
    target,
    'POST',
    '/auth/weixin/flows',
    WEIXIN_START_TIMEOUT_MS,
  );
}

export async function getWeixinLoginFlow(
  target: WeixinAuthTarget,
  id: string,
): Promise<DaemonWeixinLoginFlow | undefined> {
  return send<DaemonWeixinLoginFlow>(
    target,
    'GET',
    `/auth/weixin/flows/${encodeURIComponent(id)}`,
  );
}

/**
 * Drop one flow. The daemon's flow lives in its own map and keeps polling the
 * upstream whether or not a browser is watching, so a closing panel must say
 * so explicitly; otherwise four abandoned attempts exhaust the flow cap and
 * legitimate logins are refused until they time out.
 *
 * 日本語
 * フローを 1 つ破棄する。デーモン側のフローは独自のマップに保持され、ブラウザが見ているかどうかに関係なく
 * 上流へのポーリングを続けるので、閉じられるパネルは明示的にそう伝えなければならない。さもないと、放棄された
 * 試行 4 回分でフロー数の上限（cap）に達し、それらがタイムアウトするまで正当なログインが拒否されてしまう。
 * 【補足】上限はデーモン側 packages/cli/src/serve/routes/weixin-auth.ts の MAX_FLOWS（= 4）。
 */
export async function cancelWeixinLoginFlow(
  target: WeixinAuthTarget,
  id: string,
): Promise<void> {
  await send<unknown>(
    target,
    'DELETE',
    `/auth/weixin/flows/${encodeURIComponent(id)}`,
  );
}

export async function revokeWeixinLogin(
  target: WeixinAuthTarget,
): Promise<void> {
  await send<unknown>(target, 'POST', '/auth/weixin/revoke');
}
