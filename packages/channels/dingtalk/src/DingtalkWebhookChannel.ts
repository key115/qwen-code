/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: DingTalk の「カスタムロボット Webhook」へ一方向にメッセージを
// 送るだけの送信専用チャネル（channelType 'dingtalk-webhook'）。受信（ユーザーの発言の取り込み）は
// 行わず、ChannelBase の能動送信（proactive delivery、例: スケジュールタスクの結果通知）だけを担う。
// - webhook-plugin.ts の webhookPlugin.createChannel() から生成され、設定検証にも
//   parseDingtalkWebhookConfig() が使われる。
// - 送信は packages/channels/base/src/ChannelBase.ts の deliverProactive() などから
//   supportsProactiveDeliveryTarget() で宛先を確認したうえで sendMessage() が呼ばれる。
// - 失敗は ChannelProactiveDeliveryError の 'transient'（再試行可）/ 'permanent'（再試行不可）で
//   分類して投げ、呼び出し側の再試行判断に使わせる。
import { createHmac } from 'node:crypto';
import {
  ChannelBase,
  ChannelProactiveDeliveryError,
  isChannelProactiveDeliveryError,
} from '@qwen-code/channel-base';
import type {
  ChannelAgentBridge,
  ChannelBaseOptions,
  ChannelConfig,
  SessionTarget,
} from '@qwen-code/channel-base';
import { extractTitle } from './markdown.js';
import { isRetryableDingtalkStatus } from './interactive-card-client.js';

// 【補足】Webhook の送信先は設定された 1 つのグループだけなので、宛先 ID は固定値 'default'。
// webhook-plugin.ts の defaultDeliveryTarget にも同じ値が使われる。
export const DINGTALK_WEBHOOK_DELIVERY_TARGET_ID = 'default';

// 【補足】1 リクエストのタイムアウト（15 秒）と、読み込む応答本文の上限（16 KiB）。
// 上限を設けるのは、想定外に巨大な応答でメモリを消費しないようにするため。
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 16_384;

// 【補足】parseDingtalkWebhookConfig: 設定値の webhookUrl / signingSecret を厳格に検証して返す。
// URL は https://oapi.dingtalk.com/robot/send で、クエリが access_token の 1 つだけ、
// ポート・認証情報・フラグメント（#）なし、前後の空白なし、であることを要求する。
// これにより、設定ミスや悪意ある URL で別ホストへ本文（とトークン）を送ってしまうことを防ぐ。
// 内部の throw new Error() は catch で一律のメッセージに置き換えるための目印で、
// エラーメッセージに URL（秘密のトークンを含む）を出さない意図もある【推測】。
// 戻り値の `...(cond ? { signingSecret } : {})` は、値があるときだけプロパティを足す
// スプレッド構文の定番パターン（Java でいう条件付き builder 呼び出しに相当）。
export function parseDingtalkWebhookConfig(
  config: Readonly<Record<string, unknown>>,
): { webhookUrl: URL; signingSecret?: string } {
  let webhookUrl: URL;
  try {
    const value = config['webhookUrl'];
    if (typeof value !== 'string' || value !== value.trim()) throw new Error();
    webhookUrl = new URL(value);
    const token = webhookUrl.searchParams.get('access_token');
    if (
      webhookUrl.protocol !== 'https:' ||
      webhookUrl.hostname !== 'oapi.dingtalk.com' ||
      webhookUrl.port ||
      webhookUrl.username ||
      webhookUrl.password ||
      webhookUrl.hash ||
      webhookUrl.pathname !== '/robot/send' ||
      webhookUrl.searchParams.size !== 1 ||
      !token?.trim()
    ) {
      throw new Error();
    }
  } catch {
    throw new Error(
      'DingTalk webhook URL must be https://oapi.dingtalk.com/robot/send with one access_token parameter.',
    );
  }
  const signingSecret = config['signingSecret'];
  if (
    signingSecret !== undefined &&
    (typeof signingSecret !== 'string' ||
      !signingSecret.trim() ||
      signingSecret !== signingSecret.trim())
  ) {
    throw new Error(
      'DingTalk signing secret must be a non-empty string without surrounding whitespace.',
    );
  }
  return {
    webhookUrl,
    ...(typeof signingSecret === 'string' ? { signingSecret } : {}),
  };
}

// 【補足】DingtalkWebhookChannel: ChannelBase を継承した送信専用チャネル。
// フィールドの役割:
// - connection: 検証済みの接続情報。connect() で設定され、disconnect() で消える（未接続なら undefined）。
//   `ReturnType<typeof fn>` は関数の戻り値型を取り出す TypeScript のユーティリティ型。
// - lifecycle: connect/disconnect のたびに増える世代番号。古い connect が後から完了しても
//   状態を上書きしないための判定に使う。
// - requests: 実行中の送信リクエスト（中断用 AbortController → その Promise）。
//   disconnect() で一斉に中断し、完了を待つために保持する。
// - disconnectDrain: 直近の disconnect() で中断したリクエストがすべて終わると解決する Promise。
export class DingtalkWebhookChannel extends ChannelBase {
  private connection?: ReturnType<typeof parseDingtalkWebhookConfig>;
  private lifecycle = 0;
  private readonly requests = new Map<AbortController, Promise<void>>();
  private disconnectDrain = Promise.resolve();

  constructor(
    name: string,
    private readonly webhookConfig: ChannelConfig & Record<string, unknown>,
    bridge: ChannelAgentBridge,
    options?: ChannelBaseOptions,
  ) {
    super(name, webhookConfig, bridge, options);
  }

  // 【補足】connect: 前回の disconnect で中断したリクエストの後始末（disconnectDrain）を待ってから
  // 設定を検証して接続済み状態にする。待っている間に再度 connect/disconnect されて世代番号が
  // 変わっていたら、この connect は取り消されたものとして permanent エラーにする。
  // ネットワーク接続は張らない（送信のたびに HTTP リクエストを出す）。
  async connect(): Promise<void> {
    const lifecycle = ++this.lifecycle;
    this.connection = undefined;
    await this.disconnectDrain;
    if (lifecycle !== this.lifecycle) {
      throw new ChannelProactiveDeliveryError(
        'permanent',
        'DingTalk webhook connection was cancelled.',
      );
    }
    this.connection = parseDingtalkWebhookConfig(this.webhookConfig);
  }

  // 【補足】以下 3 つは ChannelBase の能動送信の宛先判定フックのオーバーライド。
  // - supportsProactiveSend: 能動送信そのものには対応する（true）。
  // - supportsProactiveTarget / supportsProactiveWebhookTarget: 通常の会話相手やチャネル Webhook
  //   設定への送信は受け付けない（false）。
  // - supportsProactiveDeliveryTarget: 自チャネル宛て・グループ・宛先 ID が 'default'・スレッドなし、
  //   という固定の配信先だけを受け付ける。
  override supportsProactiveSend(): boolean {
    return true;
  }

  protected override supportsProactiveTarget(_target: SessionTarget): boolean {
    return false;
  }

  protected override supportsProactiveWebhookTarget(
    _target: SessionTarget,
  ): boolean {
    return false;
  }

  protected override supportsProactiveDeliveryTarget(
    target: SessionTarget,
  ): boolean {
    return (
      target.channelName === this.name &&
      target.isGroup === true &&
      target.chatId === DINGTALK_WEBHOOK_DELIVERY_TARGET_ID &&
      target.senderId === DINGTALK_WEBHOOK_DELIVERY_TARGET_ID &&
      target.threadId === undefined
    );
  }

  // 【補足】sendMessage: 固定宛先に Markdown メッセージを 1 通送る。
  // 1. 宛先と本文を検証（不正なら permanent）。
  // 2. 未接続なら permanent。
  // 3. AbortController を作って requests に登録し、post() の完了を待つ。
  //    finally で必ず登録を外すので、disconnect() は実行中のものだけを中断できる。
  async sendMessage(chatId: string, text: string): Promise<void> {
    if (
      chatId !== DINGTALK_WEBHOOK_DELIVERY_TARGET_ID ||
      typeof text !== 'string' ||
      !text.trim()
    ) {
      throw new ChannelProactiveDeliveryError(
        'permanent',
        'DingTalk webhook requires its configured destination and non-empty text.',
      );
    }
    if (!this.connection) {
      throw new ChannelProactiveDeliveryError(
        'permanent',
        'DingTalk webhook Channel is not ready.',
      );
    }
    const controller = new AbortController();
    const pending = this.post(this.connection, text, controller);
    this.requests.set(controller, pending);
    try {
      await pending;
    } finally {
      this.requests.delete(controller);
    }
  }

  // 【補足】post: Webhook への実際の HTTP POST。処理の流れ:
  // 1. 15 秒のタイマーで controller.abort('timeout') を予約（unref() でプロセス終了を妨げない）。
  // 2. signingSecret があれば DingTalk の「加签」方式で署名する:
  //    sign = Base64(HMAC-SHA256(key=secret, data="timestamp\nsecret")) を timestamp と共にクエリに付ける。
  // 3. msgtype: 'markdown' の JSON を送る。redirect: 'error' でリダイレクトを拒否し、
  //    トークン付き URL が別ホストに転送されるのを防ぐ。
  // 4. プロキシ設定（this.proxy）があれば undici の EnvHttpProxyAgent 経由、なければグローバル fetch。
  //    undici は動的 import（await import()）で必要なときだけ読み込む。
  // 5. HTTP エラーは 408/425/429/5xx を transient、それ以外を permanent に分類。
  // 6. 応答本文はストリームで読み、16 KiB を超えたら打ち切る。
  // 7. JSON の errcode を数値（または数値文字列）として解釈し、0 以外なら拒否。
  //    -1（システム繁忙）と 410100（送信頻度制限）は transient、その他は permanent【推測: コードの意味は DingTalk の仕様に基づく】。
  // 8. 中断（timeout / shutdown）時は「実は相手側で受理済みかもしれない」旨の transient エラー。
  //    想定外の例外も同様に transient に丸める。finally でタイマーとプロキシ用 dispatcher を破棄する。
  // `import('undici').Dispatcher` は型だけを参照する import 型（実行時の読み込みは発生しない）。
  private async post(
    connection: NonNullable<DingtalkWebhookChannel['connection']>,
    text: string,
    controller: AbortController,
  ): Promise<void> {
    const timeout = setTimeout(
      () => controller.abort('timeout'),
      REQUEST_TIMEOUT_MS,
    );
    timeout.unref();
    let dispatcher: import('undici').Dispatcher | undefined;
    try {
      const url = new URL(connection.webhookUrl);
      if (connection.signingSecret) {
        const timestamp = String(Date.now());
        const sign = createHmac('sha256', connection.signingSecret)
          .update(`${timestamp}\n${connection.signingSecret}`)
          .digest('base64');
        url.searchParams.set('timestamp', timestamp);
        url.searchParams.set('sign', sign);
      }
      const request = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          msgtype: 'markdown',
          markdown: { title: extractTitle(text), text },
        }),
        redirect: 'error' as const,
        signal: controller.signal,
      };
      let response: Response | import('undici').Response;
      if (this.proxy) {
        const { default: undici } = await import('undici');
        dispatcher = new undici.EnvHttpProxyAgent({
          httpProxy: this.proxy,
          httpsProxy: this.proxy,
        });
        response = await undici.fetch(url, { ...request, dispatcher });
      } else {
        response = await fetch(url, request);
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new ChannelProactiveDeliveryError(
          isRetryableDingtalkStatus(response.status)
            ? 'transient'
            : 'permanent',
          `DingTalk webhook request failed (HTTP ${response.status}).`,
        );
      }
      const reader = response.body?.getReader();
      if (!reader) throw new Error();
      let body = '';
      let bytes = 0;
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > MAX_RESPONSE_BYTES) {
            await reader.cancel();
            throw new Error();
          }
          body += decoder.decode(value, { stream: true });
        }
        body += decoder.decode();
      } finally {
        reader.releaseLock();
      }
      let payload: unknown;
      try {
        payload = JSON.parse(body);
      } catch {
        throw new ChannelProactiveDeliveryError(
          'transient',
          'DingTalk webhook returned an invalid response.',
        );
      }
      const rawCode =
        payload && typeof payload === 'object' && !Array.isArray(payload)
          ? (payload as Record<string, unknown>)['errcode']
          : undefined;
      const code =
        typeof rawCode === 'number'
          ? rawCode
          : typeof rawCode === 'string' && /^-?\d{1,10}$/.test(rawCode)
            ? Number(rawCode)
            : undefined;
      if (code === undefined || !Number.isSafeInteger(code)) {
        throw new ChannelProactiveDeliveryError(
          'transient',
          'DingTalk webhook returned an invalid response.',
        );
      }
      if (code !== 0) {
        throw new ChannelProactiveDeliveryError(
          code === -1 || code === 410100 ? 'transient' : 'permanent',
          `DingTalk webhook rejected the message (code ${code}).`,
        );
      }
    } catch (error) {
      if (controller.signal.aborted) {
        throw new ChannelProactiveDeliveryError(
          'transient',
          controller.signal.reason === 'timeout'
            ? 'DingTalk webhook request timed out; delivery may have been accepted.'
            : 'DingTalk webhook request cancelled; delivery may have been accepted.',
        );
      }
      if (isChannelProactiveDeliveryError(error)) throw error;
      throw new ChannelProactiveDeliveryError(
        'transient',
        'DingTalk webhook request failed or returned an invalid response; delivery may have been accepted.',
      );
    } finally {
      clearTimeout(timeout);
      await dispatcher?.destroy().catch(() => {});
    }
  }

  // 【補足】disconnect: 世代番号を進めて接続状態を消し、実行中の全リクエストを 'shutdown' 理由で中断する。
  // Promise.allSettled で、成功・失敗に関わらず全リクエストの終了を待つ Promise を disconnectDrain に保存し、
  // waitForDisconnect()（ChannelBase のシャットダウン処理が待つ）と次回の connect() が利用する。
  disconnect(): void {
    this.lifecycle++;
    this.connection = undefined;
    for (const controller of this.requests.keys()) controller.abort('shutdown');
    this.disconnectDrain = Promise.allSettled(this.requests.values()).then(
      () => undefined,
    );
  }

  override waitForDisconnect(): Promise<void> {
    return this.disconnectDrain;
  }
}
