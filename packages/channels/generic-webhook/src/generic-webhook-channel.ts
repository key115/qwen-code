/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 送信専用の汎用 Webhook チャネル GenericWebhookChannel の実装。
// エージェントからの能動送信（proactive delivery。スケジュールタスクの結果通知など）を受けて、
// 設定済み URL へ `{"version":1,"text":"..."}` の JSON を HTTP POST する。
// - 生成元: ./index.ts の plugin.createChannel()（CLI のチャネルレジストリ経由）。
// - 呼び出しの流れ: ChannelBase.deliverProactive() → pushProactiveDelivery() → pushProactive()
//   → sendThreadMessage() → 本クラスの sendMessage() → post()（packages/channels/base/src/ChannelBase.ts）。
// - 失敗は ChannelProactiveDeliveryError（'permanent' / 'transient'）で投げ、呼び出し側
//   （packages/cli/src/commands/channel/daemon-worker.ts など）が再試行の可否を判断する。
// - SSRF（サーバーサイドリクエストフォージェリ）対策として、DNS 解決結果を検査・固定（pinning）してから接続する。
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
import {
  NetworkPolicyError,
  resolveNetworkTarget,
} from '@qwen-code/network-policy';
import undici from 'undici';
import type { Dispatcher } from 'undici';
import { parseGenericWebhookConfig } from './config.js';
import type { GenericWebhookConfig } from './config.js';

// 【補足】このチャネルの唯一の送信先を表す論理 ID。宛先は設定の URL で決まるので chatId/senderId は
// 常にこの固定値になる（index.ts の defaultDeliveryTarget.id でも使用）。
export const GENERIC_WEBHOOK_DELIVERY_TARGET_ID = 'default';

// 【補足】1 リクエストのタイムアウト（15 秒。`15_000` の `_` は数値区切りで Java と同じ）と、
// リクエスト本文の上限（640 KiB = 655,360 バイト）。
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_REQUEST_BYTES = 640 * 1024;

// 【補足】後始末処理 cleanup を実行し、「完了するか signal が中断されるか」の早い方で resolve する Promise を返す。
// レスポンス本文の破棄や接続プールの破棄がハングしても、中断（タイムアウト・切断）時には待ち続けないための仕組み。
// cleanup の失敗は無視する（then(finish, finish) で成功・失敗とも finish）。
// `Promise.resolve().then(cleanup)` とすることで、cleanup が同期的に例外を投げても reject 扱いになり外に漏れない。
// 最後の `if (signal.aborted)` は既に中断済みの場合に即座に resolve するため
// （中断済みの signal に addEventListener しても 'abort' イベントは発火しない）。

function boundedCleanup(
  cleanup: () => Promise<unknown>,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      signal.removeEventListener('abort', finish);
      resolve();
    };
    signal.addEventListener('abort', finish, { once: true });
    void Promise.resolve().then(cleanup).then(finish, finish);
    if (signal.aborted) finish();
  });
}

// 【補足】ChannelBase（全チャネル共通の基底クラス）を継承した送信専用チャネル。
// 状態を表すフィールド:
// - connection: connect() で検証済みの設定。undefined なら未接続（送信不可）。
// - lifecycle: connect()/disconnect() のたびに増える世代番号。古い connect() の完了を検出して無効化する。
// - requests: 送信中リクエストの AbortController → 完了 Promise。disconnect() で一斉中断・完了待ちに使う。
// - disconnectDrain: 直近の disconnect() で中断したリクエストがすべて終わるのを待つ Promise。
export class GenericWebhookChannel extends ChannelBase {
  private connection?: GenericWebhookConfig;
  private lifecycle = 0;
  private readonly requests = new Map<AbortController, Promise<void>>();
  private disconnectDrain = Promise.resolve();

  // 【補足】`private readonly webhookConfig` はパラメータプロパティ（宣言と代入を同時に行う TS 構文）。
  // 型 `ChannelConfig & Record<string, unknown>` は交差型で、共通設定に加えて任意のキーを持てることを表す。
  constructor(
    name: string,
    private readonly webhookConfig: ChannelConfig & Record<string, unknown>,
    bridge: ChannelAgentBridge,
    options?: ChannelBaseOptions,
  ) {
    super(name, webhookConfig, bridge, options);
  }

  // 【補足】「接続」といっても常時接続は持たず、設定を検証して connection に保存するだけ。
  // 手順: 1. 世代番号を進めて旧 connection を破棄 → 2. 直前の disconnect() による送信中リクエストの終了を待つ
  // → 3. 待っている間に別の connect()/disconnect() が走って世代が変わっていたら取り消し扱いでエラー
  // → 4. 設定を検証（不正なら parseGenericWebhookConfig が例外を投げる）して保存。
  async connect(): Promise<void> {
    const lifecycle = ++this.lifecycle;
    this.connection = undefined;
    await this.disconnectDrain;
    if (lifecycle !== this.lifecycle) {
      throw new ChannelProactiveDeliveryError(
        'permanent',
        'Generic webhook connection was cancelled.',
      );
    }
    this.connection = parseGenericWebhookConfig(this.webhookConfig);
  }

  // 【補足】能動送信の対応可否。基底クラスは既定で false なので true を返して有効化する。
  // 下の 3 つの supports* は送信経路ごとの宛先判定:
  // - supportsProactiveTarget（/loop などのループ送信）と supportsProactiveWebhookTarget（Webhook タスク）
  //   は常に false にして、それらの経路からの送信を拒否する。
  // - supportsProactiveDeliveryTarget（deliverProactive() 経由の配送）だけ、固定 ID 'default' の
  //   chat（isGroup=true）宛て・スレッドなしの場合に許可する。
  // `override` は基底クラスのメソッドを上書きすることの明示（Java の @Override に相当し、TS ではコンパイラが検査する）。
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
      target.chatId === GENERIC_WEBHOOK_DELIVERY_TARGET_ID &&
      target.senderId === GENERIC_WEBHOOK_DELIVERY_TARGET_ID &&
      target.threadId === undefined
    );
  }

  // 【補足】全送信の最終的な入口（ChannelBase の抽象メソッドの実装）。
  // 1. 宛先 ID と本文を検査 → 2. 未接続なら拒否 → 3. JSON 本文を作りサイズ上限を検査
  // → 4. AbortController を作って post() を開始し、requests に登録（disconnect() から中断できるように）
  // → 5. 完了を待ち、成功・失敗にかかわらず finally で登録を外す。
  // 入力不正・未接続・サイズ超過は再試行しても無駄なので 'permanent'。
  async sendMessage(chatId: string, text: string): Promise<void> {
    if (
      chatId !== GENERIC_WEBHOOK_DELIVERY_TARGET_ID ||
      typeof text !== 'string' ||
      !text.trim()
    ) {
      throw new ChannelProactiveDeliveryError(
        'permanent',
        'Generic webhook requires its configured destination and non-empty text.',
      );
    }
    if (!this.connection) {
      throw new ChannelProactiveDeliveryError(
        'permanent',
        'Generic webhook Channel is not ready.',
      );
    }
    const body = JSON.stringify({ version: 1, text });
    if (Buffer.byteLength(body, 'utf8') > MAX_REQUEST_BYTES) {
      throw new ChannelProactiveDeliveryError(
        'permanent',
        'Generic webhook request exceeds the 655,360-byte limit.',
      );
    }
    const controller = new AbortController();
    const pending = this.post(this.connection, body, controller);
    this.requests.set(controller, pending);
    try {
      await pending;
    } finally {
      this.requests.delete(controller);
    }
  }

  // 【補足】実際の HTTP POST。connection は呼び出し時点の設定のスナップショット（途中で disconnect されても変わらない）。
  // 処理の流れ:
  //   1. タイムアウトタイマーを設定（期限で controller.abort('timeout')）。unref() で、このタイマーだけが
  //      残っていても Node.js プロセスの終了を妨げないようにする。
  //   2. resolveNetworkTarget() で DNS 解決し、解決先 IP がネットワークポリシーに違反しないか検査する。
  //      戻り値の target.lookup は「検査済みの IP だけを返す」固定 DNS 関数（DNS リバインディング対策）。
  //   3. HTTP クライアント（undici の Dispatcher）を用意する。プロキシ設定の有無で分岐。
  //   4. undici.fetch() で POST。redirect: 'manual' でリダイレクトを追従しない（検査していない宛先へ飛ばないため）。
  //   5. ステータスコードで失敗を分類。例外は catch で ChannelProactiveDeliveryError に正規化する。
  //   6. finally でレスポンス本文と Dispatcher を破棄し、タイマーを解除する。
  private async post(
    connection: GenericWebhookConfig,
    body: string,
    controller: AbortController,
  ): Promise<void> {
    const timeout = setTimeout(
      () => controller.abort('timeout'),
      REQUEST_TIMEOUT_MS,
    );
    timeout.unref();
    // 【補足】`Awaited<ReturnType<typeof undici.fetch>>` は「undici.fetch の戻り値（Promise）を await した型」、
    // つまり Response 型を関数シグネチャから導出する型演算。finally で参照するため try の外で宣言している。
    let dispatcher: Dispatcher | undefined;
    let response: Awaited<ReturnType<typeof undici.fetch>> | undefined;
    try {
      const target = await resolveNetworkTarget(
        connection.webhookUrl,
        connection.networkPolicy,
        controller.signal,
      );
      controller.signal.throwIfAborted();
      // 【補足】プロキシ経由の場合（this.proxy は ChannelBaseOptions.proxy 由来）。
      // HTTPS をプロキシ経由で送ると、undici はプロキシへ `CONNECT host:port` を送ってトンネルを張る。
      // このままだとプロキシ側が改めて DNS 解決するため、検査済み IP と違う宛先に繋がる恐れがある。
      // そこで clientFactory で Pool に dispatch のインターセプター（compose）を挟み、
      //   - CONNECT 以外、または想定外の宛先（authority 不一致）のリクエストは例外で拒否し、
      //   - CONNECT の宛先とホストヘッダーを検査済み IP（pinnedAuthority。IPv6 は [] で囲む）に書き換える。
      // TLS はトンネル内で元のホスト名に対して行われるため、証明書検証（rejectUnauthorized: true）は維持される【推測】。
      if (this.proxy) {
        const port =
          target.url.port || (target.url.protocol === 'https:' ? '443' : '80');
        const authority = `${target.url.hostname}:${port}`;
        const pinnedAuthority = `${target.family === 6 ? `[${target.address}]` : target.address}:${port}`;
        dispatcher = new undici.EnvHttpProxyAgent({
          httpProxy: this.proxy,
          httpsProxy: this.proxy,
          connect: { lookup: target.lookup, rejectUnauthorized: true },
          requestTls: { rejectUnauthorized: true },
          proxyTls: { rejectUnauthorized: true },
          clientFactory: (origin, options) =>
            new undici.Pool(origin, options).compose(
              (dispatch) => (options, handler) => {
                if (
                  options.method !== 'CONNECT' ||
                  options.path !== authority
                ) {
                  throw new Error('Unexpected generic webhook proxy tunnel.');
                }
                return dispatch(
                  {
                    ...options,
                    path: pinnedAuthority,
                    headers: { ...options.headers, host: pinnedAuthority },
                  },
                  handler,
                );
              },
            ),
        });
      } else {
        // 【補足】直接接続。connect.lookup に固定 DNS 関数を渡し、検査済み IP にだけ接続させる。
        dispatcher = new undici.Agent({
          connect: { lookup: target.lookup, rejectUnauthorized: true },
        });
      }
      response = await undici.fetch(target.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(connection.bearerToken
            ? { Authorization: `Bearer ${connection.bearerToken}` }
            : {}),
        },
        body,
        redirect: 'manual',
        signal: controller.signal,
        dispatcher,
      });
      // 【補足】2xx 以外は失敗。408（タイムアウト）/425（Too Early）/429（レート制限）/5xx は
      // 再試行で成功しうるので 'transient'、それ以外（4xx など）は 'permanent'。
      // 3xx もリダイレクト非追従のためここで 'permanent' 扱いになる。
      if (!response.ok) {
        throw new ChannelProactiveDeliveryError(
          response.status === 408 ||
          response.status === 425 ||
          response.status === 429 ||
          response.status >= 500
            ? 'transient'
            : 'permanent',
          `Generic webhook request failed (HTTP ${response.status}).`,
        );
      }
    } catch (error) {
      // 【補足】例外の分類（上から優先）:
      //   - 中断済み（タイムアウト or disconnect による 'shutdown'）: 'transient'。リクエストが既に相手に
      //     届いた可能性があるため「受理されたかもしれない」旨をメッセージに含める。
      //   - 既に ChannelProactiveDeliveryError（上の HTTP ステータス判定など）: そのまま再送出。
      //   - NetworkPolicyError（宛先 IP がポリシー違反）: 設定の問題なので 'permanent'。
      //   - それ以外（接続エラーなど）: 'transient'。
      // 元の例外の詳細はメッセージに含めない（URL やトークンの漏えいを避けるため【推測】）。
      if (controller.signal.aborted) {
        throw new ChannelProactiveDeliveryError(
          'transient',
          controller.signal.reason === 'timeout'
            ? 'Generic webhook request timed out; delivery may have been accepted.'
            : 'Generic webhook request cancelled; delivery may have been accepted.',
        );
      }
      if (isChannelProactiveDeliveryError(error)) throw error;
      if (error instanceof NetworkPolicyError) {
        throw new ChannelProactiveDeliveryError(
          'permanent',
          'Generic webhook destination is not permitted by its network policy.',
        );
      }
      throw new ChannelProactiveDeliveryError(
        'transient',
        'Generic webhook request failed; delivery may have been accepted.',
      );
    } finally {
      // 【補足】レスポンス本文のストリームを読まずに破棄し、接続を確実に閉じる。
      // `?.` はオプショナルチェーンで、response/dispatcher が未作成（途中で失敗）なら何もしない。
      // boundedCleanup により、中断済みなら後始末の完了を待たずに抜ける。
      await Promise.all([
        boundedCleanup(async () => response?.body?.cancel(), controller.signal),
        boundedCleanup(async () => dispatcher?.destroy(), controller.signal),
      ]);
      clearTimeout(timeout);
    }
  }

  // 【補足】切断。世代番号を進めて connection を破棄し（以後の sendMessage は 'not ready' で拒否）、
  // 送信中のリクエストをすべて 'shutdown' 理由で中断する。中断したリクエストの終了を待つ Promise を
  // disconnectDrain に保存し、waitForDisconnect() と次回の connect() がそれを待つ。
  // allSettled は成功・失敗を問わず全件の完了を待ち、失敗があっても reject しない（Java の CompletableFuture.allOf と違い例外完了にならない）。
  // 呼び出し元: packages/cli/src/commands/channel/disconnect-channels.ts（disconnect() の後に waitForDisconnect() を待つ）。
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
