/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Feishu（飛書）グループの「カスタムボット Webhook」へ一方向に
// メッセージを送るだけの送信専用チャネル（channelType 'feishu-webhook'）。受信（ユーザーの発言の
// 取り込み）は行わず、ChannelBase の能動送信（proactive delivery、例: スケジュールタスクの結果通知）
// だけを担う。
// - webhook-plugin.ts の webhookPlugin.createChannel() から生成され、設定検証にも
//   parseFeishuWebhookConfig() が使われる。
// - 送信は packages/channels/base/src/ChannelBase.ts の能動送信処理から、
//   supportsProactiveDeliveryTarget() で宛先を確認したうえで sendMessage() が呼ばれる。
// - 本文は webhook-card.ts の buildFeishuWebhookCard() でインタラクティブカードに変換して送る。
// - 失敗は ChannelProactiveDeliveryError の 'transient'（再試行可）/ 'permanent'（再試行不可）で
//   分類して投げ、呼び出し側の再試行判断に使わせる。
// 同じ構造の DingTalk 版は packages/channels/dingtalk/src/DingtalkWebhookChannel.ts。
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
import { buildFeishuWebhookCard } from './webhook-card.js';

// 【補足】Webhook の送信先は設定された 1 つのグループだけなので、宛先 ID は固定値 'default'。
// webhook-plugin.ts の defaultDeliveryTarget にも同じ値が使われる。
export const FEISHU_WEBHOOK_DELIVERY_TARGET_ID = 'default';

// 【補足】1 リクエストのタイムアウト（15 秒）、送信本文の上限（20,000 バイト）、
// 読み込む応答本文の上限（16 KiB）。応答の上限は想定外に巨大な応答でメモリを消費しないため。
const REQUEST_TIMEOUT_MS = 15_000;
// A conservative local budget; Feishu documents 20 KB without an exact byte value.
// 控えめに見積もったローカルの上限。Feishu のドキュメントは「20 KB」としか書いておらず、正確なバイト数は不明。
const MAX_REQUEST_BYTES = 20_000;
const MAX_RESPONSE_BYTES = 16_384;

// 【補足】parseFeishuWebhookConfig: 設定値の webhookUrl / signingSecret を厳格に検証して返す。
// webhookUrl の条件:
// - 文字列で、前後に空白がなく、`%` `\` `?` `#` 空白文字を含まない（エンコードによる偽装や
//   クエリ・フラグメントの混入を防ぐ）
// - https・ホストは open.feishu.cn 固定・ポート/ユーザー情報/クエリ/ハッシュなし
// - パスは `/open-apis/bot/v2/hook/<URL 安全な 1 セグメントのトークン>` だけ
// ホストを固定するのは、任意の URL に POST させる SSRF（サーバーサイドリクエストフォージェリ）を防ぐため。
// 検証失敗の詳細（どの条件か）は外に出さず、1 つの汎用メッセージにまとめて投げる（catch で包み直す）。
// signingSecret は任意。指定するなら空でなく前後に空白のない文字列であること。
// 戻り値の `...(cond ? { signingSecret } : {})` はスプレッド構文で、条件付きでプロパティを含める書き方。
// 呼び出し元: connect()（このファイル）と webhook-plugin.ts の validateConfig。
export function parseFeishuWebhookConfig(
  config: Readonly<Record<string, unknown>>,
): { webhookUrl: URL; signingSecret?: string } {
  let webhookUrl: URL;
  try {
    const value = config['webhookUrl'];
    if (
      typeof value !== 'string' ||
      value !== value.trim() ||
      /[%\\?#\s]/.test(value)
    ) {
      throw new Error();
    }
    webhookUrl = new URL(value);
    if (
      webhookUrl.protocol !== 'https:' ||
      webhookUrl.hostname !== 'open.feishu.cn' ||
      webhookUrl.port ||
      webhookUrl.username ||
      webhookUrl.password ||
      webhookUrl.hash ||
      webhookUrl.search ||
      !/^\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9._~-]+$/.test(
        webhookUrl.pathname,
      )
    ) {
      throw new Error();
    }
  } catch {
    throw new Error(
      'Feishu webhook URL must be https://open.feishu.cn/open-apis/bot/v2/hook/ with one URL-safe token path segment.',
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
      'Feishu signing secret must be a non-empty string without surrounding whitespace.',
    );
  }
  return {
    webhookUrl,
    ...(typeof signingSecret === 'string' ? { signingSecret } : {}),
  };
}

// 【補足】FeishuWebhookChannel: ChannelBase を継承した送信専用チャネル。
// フィールドの役割:
// - connection: 検証済みの接続情報。connect() で設定され、disconnect() で消える（未接続なら undefined）。
//   `ReturnType<typeof fn>` は関数の戻り値型を取り出す TypeScript のユーティリティ型。
// - lifecycle: connect/disconnect のたびに増える世代番号。古い connect が後から完了しても
//   状態を上書きしないための判定に使う。
// - requests: 実行中の送信リクエスト（中断用 AbortController → その Promise）。
//   disconnect() で一斉に中断し、完了を待つために保持する。
// - disconnectDrain: 直近の disconnect() で中断したリクエストがすべて終わると解決する Promise。
// コンストラクター引数の `private readonly webhookConfig` は TypeScript の「パラメータプロパティ」で、
// 引数宣言と同時にフィールドを定義・代入する省略記法（Java ならフィールド宣言 + this.x = x に相当）。
export class FeishuWebhookChannel extends ChannelBase {
  private connection?: ReturnType<typeof parseFeishuWebhookConfig>;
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
        'Feishu webhook connection was cancelled.',
      );
    }
    this.connection = parseFeishuWebhookConfig(this.webhookConfig);
  }

  // 【補足】以下 4 つは ChannelBase の能動送信の宛先判定フックのオーバーライド。
  // - supportsProactiveSend: 能動送信そのものには対応する（true）。
  // - supportsProactiveTarget / supportsProactiveWebhookTarget: 通常の会話相手やチャネル Webhook
  //   設定への送信は受け付けない（false）。
  // - supportsProactiveDeliveryTarget: 自チャネル宛て・グループ・宛先 ID が 'default'・スレッドなし、
  //   という固定の配信先だけを受け付ける。
  // 引数名の先頭 `_` は「未使用の引数」を示す慣習（noUnusedParameters の警告を避ける）。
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
      target.chatId === FEISHU_WEBHOOK_DELIVERY_TARGET_ID &&
      target.senderId === FEISHU_WEBHOOK_DELIVERY_TARGET_ID &&
      target.threadId === undefined
    );
  }

  // 【補足】sendMessage: 固定宛先にカードメッセージを 1 通送る。
  // 1. 宛先と本文を検証（不正なら permanent）。
  // 2. 未接続なら permanent。
  // 3. AbortController を作って requests に登録し、post() の完了を待つ。
  //    finally で必ず登録を外すので、disconnect() は実行中のものだけを中断できる。
  async sendMessage(chatId: string, text: string): Promise<void> {
    if (
      chatId !== FEISHU_WEBHOOK_DELIVERY_TARGET_ID ||
      typeof text !== 'string' ||
      !text.trim()
    ) {
      throw new ChannelProactiveDeliveryError(
        'permanent',
        'Feishu webhook requires its configured destination and non-empty text.',
      );
    }
    if (!this.connection) {
      throw new ChannelProactiveDeliveryError(
        'permanent',
        'Feishu webhook Channel is not ready.',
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
  // 2. 本文は msg_type: 'interactive'（カード）。signingSecret があれば Feishu の署名検証方式で署名する:
  //    sign = Base64(HMAC-SHA256(key="timestamp\nsecret", data=空)) を timestamp と共に本文 JSON に入れる
  //    （DingTalk と違いクエリではなくボディに入れ、キー側に timestamp を含める点に注意）。
  // 3. JSON が 20,000 バイトを超えたら送らずに permanent（何度送っても同じ結果になるため）。
  // 4. redirect: 'error' でリダイレクト追従を禁止（別ホストへ誘導されるのを防ぐ）。
  //    プロキシ設定（this.proxy）があれば undici の EnvHttpProxyAgent 経由、なければ Node 組み込み fetch。
  //    `import('undici')` は動的 import（プロキシ使用時だけ読み込む）。型位置の `import('undici').Dispatcher`
  //    は型だけを参照する書き方で、実行時の読み込みは発生しない。
  // 5. HTTP エラー: 408/425/429/5xx は transient（一時的）、それ以外は permanent。本文は cancel して接続を解放する。
  // 6. 応答本文をストリームで最大 16 KiB まで読み、JSON の `code` を確認する。
  //    0 なら成功。11232（【推測】Feishu の送信頻度制限）は transient、それ以外の非 0 は permanent。
  //    JSON として不正・code が整数でない場合は transient（Feishu 側の一時的な異常とみなす）。
  // 7. 例外処理: 中断（timeout/shutdown）は「実は配信されたかもしれない」旨の transient に変換する。
  //    既に分類済みの ChannelProactiveDeliveryError はそのまま再送出し、それ以外も transient に包む。
  // 8. finally でタイマー解除と、プロキシ用 dispatcher の破棄（コネクションプールの解放）を行う。
  private async post(
    connection: NonNullable<FeishuWebhookChannel['connection']>,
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
      const payload: Record<string, unknown> = {
        msg_type: 'interactive',
        card: buildFeishuWebhookCard(text),
      };
      if (connection.signingSecret) {
        const timestamp = String(Math.floor(Date.now() / 1000));
        payload['timestamp'] = timestamp;
        payload['sign'] = createHmac(
          'sha256',
          `${timestamp}\n${connection.signingSecret}`,
        ).digest('base64');
      }
      const body = JSON.stringify(payload);
      if (Buffer.byteLength(body, 'utf8') > MAX_REQUEST_BYTES) {
        throw new ChannelProactiveDeliveryError(
          'permanent',
          'Feishu webhook request exceeds the local 20,000-byte limit.',
        );
      }
      const request = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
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
          `Feishu webhook request failed (HTTP ${response.status}).`,
        );
      }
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
          'Feishu webhook returned an invalid response.',
        );
      }
      const code =
        responsePayload &&
        typeof responsePayload === 'object' &&
        !Array.isArray(responsePayload)
          ? (responsePayload as Record<string, unknown>)['code']
          : undefined;
      if (typeof code !== 'number' || !Number.isSafeInteger(code)) {
        throw new ChannelProactiveDeliveryError(
          'transient',
          'Feishu webhook returned an invalid response.',
        );
      }
      if (code !== 0) {
        throw new ChannelProactiveDeliveryError(
          code === 11232 ? 'transient' : 'permanent',
          `Feishu webhook rejected the message (code ${code}).`,
        );
      }
    } catch (error) {
      if (controller.signal.aborted) {
        throw new ChannelProactiveDeliveryError(
          'transient',
          controller.signal.reason === 'timeout'
            ? 'Feishu webhook request timed out; delivery may have been accepted.'
            : 'Feishu webhook request cancelled; delivery may have been accepted.',
        );
      }
      if (isChannelProactiveDeliveryError(error)) throw error;
      throw new ChannelProactiveDeliveryError(
        'transient',
        'Feishu webhook request failed or returned an invalid response; delivery may have been accepted.',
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
