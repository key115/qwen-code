/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: WeCom（企業微信）グループの「グループボット Webhook」へ一方向に
// メッセージを送るだけの送信専用チャネル（channelType 'wecom-webhook'）。受信は行わず、
// ChannelBase の能動送信（proactive delivery、例: スケジュールタスクの結果通知）だけを担う。
// - webhook-plugin.ts の webhookPlugin.createChannel() から生成され、設定検証にも
//   parseWeComWebhookConfig() が使われる。
// - 送信は packages/channels/base/src/ChannelBase.ts の deliverProactive() から、
//   supportsProactiveDeliveryTarget() で宛先を確認したうえで sendMessage() が呼ばれる。
// - 失敗は ChannelProactiveDeliveryError の 'transient'（再試行可）/ 'permanent'（再試行不可）で
//   分類して投げ、呼び出し側の再試行判断に使わせる。
// 同じ構造の Feishu 版は packages/channels/feishu/src/FeishuWebhookChannel.ts。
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

// 【補足】送信先は設定された 1 グループだけなので宛先 ID は固定値 'default'。
// webhook-plugin.ts の defaultDeliveryTarget にも同じ値が使われる。
export const WECOM_WEBHOOK_DELIVERY_TARGET_ID = 'default';

// 【補足】1 リクエストのタイムアウト（15 秒）、送信本文の上限（WeCom の markdown_v2 の上限
// 4096 バイト）、読み込む応答本文の上限（16 KiB。巨大な応答でメモリを消費しないため）。
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_CONTENT_BYTES = 4_096;
const MAX_RESPONSE_BYTES = 16_384;

// 【補足】設定の webhookUrl を検証して URL オブジェクトに変換する。
// 公式エンドポイント（https://qyapi.weixin.qq.com/cgi-bin/webhook/send）に URL セーフな key
// パラメータが 1 つだけ付いた形以外は拒否する。任意の URL を許すと、設定経由で任意ホストへ
// 送信させられる（SSRF 的な悪用）ため、ホストを固定している【推測】。
// connect() と webhook-plugin.ts の validateConfig() から呼ばれる。
// 【補足】`Readonly<Record<string, unknown>>` は「キーが文字列・値の型は不明の読み取り専用オブジェクト」。
// Java の Map<String, Object> に近いが、unknown は使う前に型チェック（typeof など）が必須。
export function parseWeComWebhookConfig(
  config: Readonly<Record<string, unknown>>,
): { webhookUrl: URL } {
  const value = config['webhookUrl'];
  if (
    typeof value !== 'string' ||
    value !== value.trim() ||
    !/^https:\/\/qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send\?key=[A-Za-z0-9._~-]+$/.test(
      value,
    )
  ) {
    throw new Error(
      'WeCom webhook URL must be https://qyapi.weixin.qq.com/cgi-bin/webhook/send with one URL-safe key parameter.',
    );
  }
  return { webhookUrl: new URL(value) };
}

// 【補足】ChannelBase（packages/channels/base/src/ChannelBase.ts）を継承した送信専用チャネル。
// 状態管理のフィールド:
// - connection: connect() で検証済みの設定。undefined の間は送信不可（未接続・切断後）。
// - lifecycle: connect()/disconnect() のたびに増える世代番号。古い connect() の完了を無効化する。
// - requests: 送信中リクエストの中断用 AbortController と、その完了 Promise の対応表。
// - disconnectDrain: disconnect() 後、送信中リクエストがすべて終わるのを待つための Promise。
// 【補足】`ReturnType<typeof f>` は関数 f の戻り値の型を取り出す TypeScript のユーティリティ型。
export class WeComWebhookChannel extends ChannelBase {
  private connection?: ReturnType<typeof parseWeComWebhookConfig>;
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

  // 【補足】接続処理。手順:
  //   1. 世代番号を進め、いったん connection を無効化する
  //   2. 直前の disconnect() で中断したリクエストの後始末（disconnectDrain）を待つ
  //   3. 待っている間に別の connect()/disconnect() が走っていたら（世代が変わっていたら）中止する
  //   4. 設定を検証して connection に保存する（不正なら例外で起動失敗）
  // 外部サービスへの常時接続は無く、実際の通信は sendMessage() のたびに行う。
  async connect(): Promise<void> {
    const lifecycle = ++this.lifecycle;
    this.connection = undefined;
    await this.disconnectDrain;
    if (lifecycle !== this.lifecycle) {
      throw new ChannelProactiveDeliveryError(
        'permanent',
        'WeCom webhook connection was cancelled.',
      );
    }
    this.connection = parseWeComWebhookConfig(this.webhookConfig);
  }

  // 【補足】以下 4 メソッドは ChannelBase の能動送信の可否判定のオーバーライド。
  // 能動送信自体には対応する（true）が、ループ（supportsProactiveTarget）や Webhook タスク
  // （supportsProactiveWebhookTarget）の宛先としては使えず、deliverProactive() 経由で
  // 固定宛先 'default' のグループへ送る場合だけを許可する。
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
      target.chatId === WECOM_WEBHOOK_DELIVERY_TARGET_ID &&
      target.senderId === WECOM_WEBHOOK_DELIVERY_TARGET_ID &&
      target.threadId === undefined
    );
  }

  // 【補足】1 件のメッセージを Webhook へ送る。宛先・本文・接続状態・サイズを検証してから
  // post() を呼び、送信中は requests に登録しておく（disconnect() で中断できるようにするため）。
  async sendMessage(chatId: string, text: string): Promise<void> {
    if (
      chatId !== WECOM_WEBHOOK_DELIVERY_TARGET_ID ||
      typeof text !== 'string' ||
      !text.trim()
    ) {
      throw new ChannelProactiveDeliveryError(
        'permanent',
        'WeCom webhook requires its configured destination and non-empty text.',
      );
    }
    if (!this.connection) {
      throw new ChannelProactiveDeliveryError(
        'permanent',
        'WeCom webhook Channel is not ready.',
      );
    }
    if (Buffer.byteLength(text, 'utf8') > MAX_CONTENT_BYTES) {
      throw new ChannelProactiveDeliveryError(
        'permanent',
        'WeCom webhook content exceeds the 4096-byte limit.',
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

  // 【補足】実際の HTTP POST。処理の流れ:
  //   1. 15 秒のタイムアウトを AbortController で仕掛ける（unref() でプロセス終了を妨げない）
  //   2. プロキシ設定（this.proxy）があれば undici の EnvHttpProxyAgent 経由、無ければ組み込み fetch
  //   3. HTTP エラーは 408/425/429/5xx を 'transient'、それ以外を 'permanent' に分類
  //   4. 応答本文を最大 16 KiB までストリームで読み、JSON の errcode を確認
  //      （-1: システム繁忙、45009/45033: 呼び出し頻度・同時実行の上限 → 'transient'）
  //   5. 中断・想定外の例外は「受理された可能性がある」旨の 'transient' エラーに変換
  //      （送れたかどうか分からないため、重複の可能性を呼び出し側に伝える）
  //   6. finally でタイマー解除とプロキシ用 dispatcher の破棄
  // 【補足】`NonNullable<T>` は T から null/undefined を除いた型。
  // `WeComWebhookChannel['connection']` はクラスのプロパティ型を参照するインデックスアクセス型。
  private async post(
    connection: NonNullable<WeComWebhookChannel['connection']>,
    text: string,
    controller: AbortController,
  ): Promise<void> {
    const timeout = setTimeout(
      () => controller.abort('timeout'),
      REQUEST_TIMEOUT_MS,
    );
    timeout.unref();
    // 【補足】`import('undici').Dispatcher` は型だけを参照する書き方（インポート型）。
    // undici 本体はプロキシ使用時にのみ動的 import する。
    let dispatcher: import('undici').Dispatcher | undefined;
    try {
      const body = JSON.stringify({
        msgtype: 'markdown_v2',
        markdown_v2: { content: text },
      });
      const request = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        // 【補足】リダイレクトは追従せずエラーにする（検証済みホスト以外へ送らないため）。
        // `as const` はリテラル型 'error' として扱わせ、string に広がるのを防ぐ。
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
        response = await undici.fetch(connection.webhookUrl, {
          ...request,
          dispatcher,
        });
      } else {
        response = await fetch(connection.webhookUrl, request);
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new ChannelProactiveDeliveryError(
          response.status === 408 ||
          response.status === 425 ||
          response.status === 429 ||
          response.status >= 500
            ? 'transient'
            : 'permanent',
          `WeCom webhook request failed (HTTP ${response.status}).`,
        );
      }
      // 【補足】本文が無い場合や上限超過時の `throw new Error()` は下の catch で
      // 'transient' の ChannelProactiveDeliveryError に変換される。
      const reader = response.body?.getReader();
      if (!reader) throw new Error();
      let responseBody = '';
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
          responseBody += decoder.decode(value, { stream: true });
        }
        responseBody += decoder.decode();
      } finally {
        reader.releaseLock();
      }
      let responsePayload: unknown;
      try {
        responsePayload = JSON.parse(responseBody);
      } catch {
        throw new ChannelProactiveDeliveryError(
          'transient',
          'WeCom webhook returned an invalid response.',
        );
      }
      const code =
        responsePayload &&
        typeof responsePayload === 'object' &&
        !Array.isArray(responsePayload)
          ? (responsePayload as Record<string, unknown>)['errcode']
          : undefined;
      if (typeof code !== 'number' || !Number.isSafeInteger(code)) {
        throw new ChannelProactiveDeliveryError(
          'transient',
          'WeCom webhook returned an invalid response.',
        );
      }
      if (code !== 0) {
        throw new ChannelProactiveDeliveryError(
          code === -1 || code === 45009 || code === 45033
            ? 'transient'
            : 'permanent',
          `WeCom webhook rejected the message (code ${code}).`,
        );
      }
    } catch (error) {
      if (controller.signal.aborted) {
        throw new ChannelProactiveDeliveryError(
          'transient',
          controller.signal.reason === 'timeout'
            ? 'WeCom webhook request timed out; delivery may have been accepted.'
            : 'WeCom webhook request cancelled; delivery may have been accepted.',
        );
      }
      if (isChannelProactiveDeliveryError(error)) throw error;
      throw new ChannelProactiveDeliveryError(
        'transient',
        'WeCom webhook request failed or returned an invalid response; delivery may have been accepted.',
      );
    } finally {
      clearTimeout(timeout);
      await dispatcher?.destroy().catch(() => {});
    }
  }

  // 【補足】切断。世代を進めて connection を消し、送信中リクエストをすべて 'shutdown' で中断する。
  // 中断したリクエストの完了は disconnectDrain で追跡し、waitForDisconnect() や次の connect() が待つ。
  // Promise.allSettled は成功・失敗に関わらず全 Promise の決着を待つ（Promise.all と違い、
  // 1 つ失敗しても即座に reject しない）。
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
