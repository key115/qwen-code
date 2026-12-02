// 【補足】このファイルの役割: Microsoft Teams 用チャネルアダプター（TeamsChannel）の本体。
// ChannelBase（packages/channels/base/src/ChannelBase.ts）を継承し、次の 2 モードで動く:
//   - スタンドアロン: connect() で 127.0.0.1 に HTTP サーバーを立て、Azure Bot Service からの Webhook を受ける。
//     受信イベントはメモリ上で重複排除し、返信先をファイル（reference-store.ts）に保存してすぐ実行する。
//   - ホスト: options.host（TeamsHost, types.ts）を渡すとポートを開かず、受付・実行直前・実行完了・送信直前・
//     送信結果の各段階でホストのフックを await する。永続化・認可再確認・重複排除はホストの責務。
// 受信の認証・正規化は ingress.ts / activity.ts、送信は Microsoft SDK の continueConversation() を使う。
// 生成元: index.ts の plugin.createChannel()。単体テストは TeamsChannel.test.ts。
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { join } from 'node:path';
import type { CloudAdapter } from '@microsoft/agents-hosting';
import { Activity } from '@microsoft/agents-activity';
import { ChannelBase, getGlobalQwenDir } from '@qwen-code/channel-base';
import type {
  ChannelAgentBridge,
  ChannelOutputSegmentContext,
  ChannelTaskLifecycleEvent,
  Envelope,
} from '@qwen-code/channel-base';
import { freeze, referenceKey, validateTarget } from './activity.js';
import {
  createTeamsAdapter,
  handleTeamsWebhook,
  MAX_BODY_BYTES,
} from './ingress.js';
import { FileTeamsReferenceStore } from './reference-store.js';
import type {
  TeamsChannelOptions,
  TeamsConfig,
  TeamsInboundEvent,
  TeamsHost,
  TeamsReferenceStore,
  TeamsSendContext,
  TeamsTarget,
  TeamsWebhookRequest,
  TeamsWebhookResponse,
} from './types.js';

// 【補足】1 回の応答全体の上限（64 KiB）と、Teams に 1 メッセージとして送るチャンクの上限（12 KiB）。
const MAX_REPLY_BYTES = 64 * 1024;
const CHUNK_BYTES = 12 * 1024;

// 【補足】配信失敗を表すエラー。state で「確実に未送信（known_failed）」か「送ったか不明（unknown）」かを区別し、
// ホストが再送してよいかを判断できるようにする。`readonly state` はパラメータプロパティ（引数と同時にフィールド定義）。
// ErrorOptions（{ cause }）で元の例外を連結できる。
export class TeamsDeliveryError extends Error {
  constructor(
    readonly state: 'known_failed' | 'unknown',
    options?: ErrorOptions,
  ) {
    super(`Teams delivery ${state}.`, options);
  }
}

// 【補足】送信テキストを UTF-8 のバイト数基準で CHUNK_BYTES 以下のチャンクに分割する。
//   - 全体が MAX_REPLY_BYTES を超えると送信せず known_failed
//   - `for (const point of text)` は文字列をコードポイント単位で反復する（サロゲートペアの絵文字等を途中で切らない）
//   - sourceLabel があれば各チャンクの先頭に付け、その分を上限から差し引く
// 例: 30 KiB の本文 → 12 KiB・12 KiB・6 KiB の 3 チャンク。
export function splitTeamsText(text: string, sourceLabel?: string): string[] {
  if (Buffer.byteLength(text, 'utf8') > MAX_REPLY_BYTES) {
    throw new TeamsDeliveryError('known_failed');
  }
  const prefix = sourceLabel ? `${sourceLabel} ` : '';
  const limit = CHUNK_BYTES - Buffer.byteLength(prefix, 'utf8');
  const chunks: string[] = [];
  let current = '';
  let size = 0;
  for (const point of text) {
    const bytes = Buffer.byteLength(point, 'utf8');
    if (size + bytes > limit) {
      chunks.push(current);
      current = '';
      size = 0;
    }
    current += point;
    size += bytes;
  }
  if (current) chunks.push(current);
  return prefix ? chunks.map((chunk) => `${prefix}${chunk}`) : chunks;
}

// 【補足】エージェントブリッジ（ChannelAgentBridge）の prompt() だけを差し替えたラッパーを返す。
// ホストモードでは、実行の直前に host.beforePrompt()（認可再確認・送信意図の永続化）を、
// 実行後に host.onPromptSettled()（成功/失敗の永続化）を必ず呼ぶ。
//   - lookup(sessionId) で、そのセッションの実行のきっかけとなった受信イベントを特定する。
//     見つからない（キャンセル済み・切断済み等）なら実行しない。
//   - beforePrompt の await 中にイベントが無効化されていないか再確認してから bridge.prompt を呼ぶ。
// Proxy（JavaScript の動的プロキシ。Java の java.lang.reflect.Proxy に近い）で 'prompt' 以外のプロパティは
// 元のブリッジに委譲し、メソッドは元オブジェクトに bind して this がずれないようにしている。
function wrapPromptBridge(
  bridge: ChannelAgentBridge,
  lookup: (sessionId: string) => TeamsInboundEvent | undefined,
  host?: TeamsHost,
): ChannelAgentBridge {
  const prompt: ChannelAgentBridge['prompt'] = async (
    sessionId,
    text,
    options,
  ) => {
    if (!host) {
      return normalizePromptResult(
        await bridge.prompt(sessionId, text, options),
      );
    }
    const event = lookup(sessionId);
    if (!event)
      throw new Error('Teams prompt has no accepted originating event.');
    await host.beforePrompt(event, sessionId);
    let result: string;
    try {
      if (lookup(sessionId) !== event) {
        throw new Error('Teams prompt was invalidated before submission.');
      }
      result = await bridge.prompt(sessionId, text, options);
    } catch (error) {
      await host.onPromptSettled(event, sessionId, { status: 'failed', error });
      throw error;
    }
    await host.onPromptSettled(event, sessionId, {
      status: 'completed',
      resultText: result,
    });
    return normalizePromptResult(result);
  };
  return new Proxy(bridge, {
    get(target, property) {
      if (property === 'prompt') return prompt;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

// 【補足】エージェントの最終応答を Teams に送れる形にそろえる。空なら定型文、大きすぎれば
// 「大きすぎて送れない」旨の定型文に置き換える（splitTeamsText で known_failed にならないように）。
function normalizePromptResult(text: string): string {
  if (!text.trim()) return 'The task completed without a text response.';
  if (Buffer.byteLength(text, 'utf8') > MAX_REPLY_BYTES) {
    return 'The task completed, but its response is too large to send in Teams.';
  }
  return text;
}

// 【補足】Teams チャネル本体。主なフィールド:
//   - adapter: Microsoft SDK の CloudAdapter（受信の認証と送信を担う）
//   - references: 返信先ストア（既定はファイル、ホストは独自実装を渡せる）
//   - inbound: AsyncLocalStorage。dispatchPersisted() で処理中のイベントを非同期コンテキストに紐付け、
//     その処理中に呼ばれた sendMessage/sendThreadMessage が「どのイベントへの返信か」を引数なしで知れるようにする
//     （Java の ThreadLocal に相当するが、async/await をまたいで引き継がれる）
//   - activeEvents: 実行中イベント（messageId=eventId → イベント）。応答の宛先決定と二重実行防止に使う
//   - cancelledEvents: キャンセルされたイベント ID。wrapPromptBridge がそのイベントで実行を始めないようにする
//   - accepting: 受付処理中のイベント ID → Promise。同時に届いた重複 Webhook を同じ処理に合流させる
//   - recent: 最近受け付けたイベント ID → 有効期限（ミリ秒）。10 分間・最大 1000 件のメモリ内重複排除
//   - connected: 接続中フラグ。切断後に新しいターンの開始や送信をしないためのガード
export class TeamsChannel extends ChannelBase {
  private readonly adapter: CloudAdapter;
  private readonly teamsConfig: TeamsConfig;
  private readonly teamsOptions: TeamsChannelOptions;
  private readonly references: TeamsReferenceStore;
  private readonly inbound = new AsyncLocalStorage<TeamsInboundEvent>();
  private readonly activeEvents = new Map<string, TeamsInboundEvent>();
  private readonly cancelledEvents = new Set<string>();
  private readonly accepting = new Map<string, Promise<void>>();
  private readonly recent = new Map<string, number>();
  private server?: Server;
  private connected = false;

  constructor(
    name: string,
    config: TeamsConfig & Record<string, unknown>,
    bridge: ChannelAgentBridge,
    options: TeamsChannelOptions = {},
  ) {
    // 【補足】コンストラクタでの事前検証:
    //   1. 認証情報 3 点と approvalMode（ツール実行の承認方式）は必須
    //   2. outputMode は最終テキストのターン単位送信（per_turn）のみ対応（ストリーミング表示は非対応）
    //   3. ホストなし（スタンドアロン）なら、基底クラスに canStartInboundTurn() がある新しい channel-base が必要
    //      （古い 0.23.0 には切断後にキュー待ちターンを止める仕組みがないため）。Reflect.get でメソッドの有無を実行時に確認している。
    if (!config.appId || !config.appPassword || !config.tenantId) {
      throw new Error('Teams requires appId, appPassword, and tenantId.');
    }
    if (!config.approvalMode)
      throw new Error('Teams requires an explicit approvalMode.');
    if (config.outputMode && config.outputMode !== 'per_turn') {
      throw new Error('Teams currently supports final per-turn text only.');
    }
    if (
      !options.host &&
      typeof Reflect.get(ChannelBase.prototype, 'canStartInboundTurn') !==
        'function'
    ) {
      throw new Error(
        'Teams standalone mode requires channel-base 0.26.1; channel-base 0.23.0 requires a host.',
      );
    }
    // 【補足】super() の呼び出し前は this を使えないため、ラップしたブリッジから後で自分自身を参照できるよう
    // 「入れ物」オブジェクトを用意し、super() の後で channel.current = this を設定する（遅延参照のテクニック）。
    // 設定は全体・グループごとに dispatchMode を 'followup'（実行中に来たメッセージは後続ターンとして順番待ち。
    // 他人の実行中ターンを暗黙にキャンセルしない）に、groupHistoryLimit を 0（グループの過去発言を文脈に含めない）に強制する。
    const channel: { current?: TeamsChannel } = {};
    super(
      name,
      {
        ...config,
        dispatchMode: 'followup',
        groupHistoryLimit: 0,
        groups: Object.fromEntries(
          Object.entries(config.groups).map(([id, group]) => [
            id,
            {
              ...group,
              dispatchMode: 'followup' as const,
              groupHistoryLimit: 0,
            },
          ]),
        ),
      },
      wrapPromptBridge(
        bridge,
        (sessionId) => channel.current?.eventForSession(sessionId),
        options.host,
      ),
      options,
    );
    channel.current = this;
    this.teamsConfig = { ...config };
    this.teamsOptions = options;
    this.registerCancelCommand();
    this.references =
      options.referenceStore ??
      new FileTeamsReferenceStore(
        join(
          options.stateDir ??
            join(
              getGlobalQwenDir(),
              'channels',
              createHash('sha256').update(name).digest('hex'),
            ),
          'teams-references',
        ),
      );
    this.adapter = createTeamsAdapter(this.teamsConfig);
  }

  // 【補足】セッションで現在実行中のターンの元イベントを返す。接続中で、キャンセルされていない場合のみ。
  // wrapPromptBridge の lookup として使われる。
  private eventForSession(sessionId: string): TeamsInboundEvent | undefined {
    const messageId = this.getResponseMessageId(sessionId);
    return this.connected && messageId && !this.cancelledEvents.has(messageId)
      ? this.activeEvents.get(messageId)
      : undefined;
  }

  // 【補足】ChannelBase のタスクライフサイクル通知。キャンセルされたメッセージを記録し、
  // 以後そのイベントで prompt を始めないようにする（dispatchPersisted の finally で記録を消す）。
  protected override onTaskLifecycle(event: ChannelTaskLifecycleEvent): void {
    if (event.type === 'cancelled' && event.messageId)
      this.cancelledEvents.add(event.messageId);
  }

  // 【補足】ブリッジが差し替えられた（例: 再接続・ブリッジ復旧）ときも、必ずホストフック付きのラッパーで包む。
  override setBridge(bridge: ChannelAgentBridge): void {
    super.setBridge(
      wrapPromptBridge(
        bridge,
        (sessionId) => this.eventForSession(sessionId),
        this.teamsOptions.host,
      ),
    );
  }

  /**
   * Host authorization must precede this exact-event cancellation.
   *
   * 日本語
   * この「特定イベント限定のキャンセル」を呼ぶ前に、ホストが認可を済ませておくこと。
   * 【補足】セッションの実行中ターンが expectedEventId のときだけキャンセルする（別のターンを誤って止めない）。
   * 実際のキャンセルは ChannelBase.requestActivePromptCancellation() の状態機械に任せる。
   */
  async cancelEvent(
    sessionId: string,
    expectedEventId: string,
  ): Promise<boolean> {
    if (
      !this.connected ||
      this.getResponseMessageId(sessionId) !== expectedEventId
    )
      return false;
    return this.requestActivePromptCancellation(sessionId, 'cancel_command');
  }

  // 【補足】接続処理。ホストモードではフラグを立てるだけ。スタンドアロンでは内蔵 HTTP サーバーを起動する:
  //   1. POST かつ設定パス（既定 /api/messages）以外は 404
  //   2. 本文をストリームで読み、MAX_BODY_BYTES を超えたら 413 で打ち切る（`for await` で非同期に chunk を受け取る）
  //   3. JSON として解析し、オブジェクトでなければ 400
  //   4. handleWebhook() で認証・受付し、結果のステータス/ヘッダー/本文をそのまま返す
  //   5. 想定外の例外は 503
  // listen は 127.0.0.1（ループバック）限定。外部公開は前段のリバースプロキシ等で HTTPS 終端する前提（README 参照）。
  // listen 失敗（ポート使用中など）は 'error' イベントで reject され、状態を元に戻して例外を投げる。
  async connect(): Promise<void> {
    if (this.connected) return;
    this.connected = true;
    if (this.teamsOptions.host) return;
    const path = this.teamsConfig.webhookPath ?? '/api/messages';
    this.server = createServer(async (request, response) => {
      if (request.method !== 'POST' || request.url?.split('?')[0] !== path) {
        response.writeHead(404).end();
        return;
      }
      try {
        let length = 0;
        const chunks: Buffer[] = [];
        for await (const chunk of request) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          length += buffer.length;
          if (length > MAX_BODY_BYTES) {
            response.writeHead(413).end();
            return;
          }
          chunks.push(buffer);
        }
        let body: unknown;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          response.writeHead(400).end();
          return;
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          response.writeHead(400).end();
          return;
        }
        const result = await this.handleWebhook({
          headers: request.headers,
          body: body as Record<string, unknown>,
        });
        response.writeHead(result.status, result.headers);
        response.end(
          result.body === undefined ? undefined : JSON.stringify(result.body),
        );
      } catch {
        if (!response.headersSent) response.writeHead(503);
        response.end();
      }
    });
    try {
      await new Promise<void>((resolve, reject) => {
        this.server!.once('error', reject);
        this.server!.listen(
          this.teamsConfig.webhookPort ?? 3978,
          '127.0.0.1',
          () => {
            this.server!.off('error', reject);
            resolve();
          },
        );
      });
    } catch (error) {
      this.server = undefined;
      this.connected = false;
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    const server = this.server;
    this.server = undefined;
    if (server)
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
  }

  // 【補足】キュー待ちのターンを開始してよいか（ChannelBase が開始直前に確認）。切断後は開始しない。
  protected override canStartInboundTurn(): boolean {
    return this.connected;
  }

  /** Public HTTP entrypoint. An incoming `user` object is never trusted. （公開 HTTP の入口。リクエストに含まれる `user` オブジェクトは決して信用しない） */
  async handleWebhook(
    input: TeamsWebhookRequest,
  ): Promise<TeamsWebhookResponse> {
    if (!this.connected) return { status: 503, headers: {} };
    return handleTeamsWebhook(
      this.adapter,
      this.name,
      this.teamsConfig,
      (event) => this.accept(event),
      input,
    );
  }

  // 【補足】認証・正規化済みイベントの受付（handleTeamsWebhook から呼ばれ、ここが完了してから HTTP 応答が返る）。
  //   - ホストモード: host.acceptInbound() に委ねるだけ（永続化して後で dispatchPersisted を呼ぶのはホスト）
  //   - スタンドアロン:
  //     1. 同じイベントの受付が進行中なら、その Promise に合流（同時重複 Webhook 対策）
  //     2. 10 分以内に受け付けた ID なら無視（Bot Service の再送対策）
  //     3. 返信先を保存し、重複排除記録を追加（1000 件超なら最古を削除。Map は挿入順を保つので先頭が最古）
  //     4. dispatchPersisted() を待たずに開始（エージェント実行は長いので HTTP 応答を遅らせない）
  //   失敗しても自動再実行はされない旨をログに出す（スタンドアロンは永続的な実行保証をしない設計）。
  private async accept(event: TeamsInboundEvent): Promise<void> {
    if (this.teamsOptions.host) {
      await this.teamsOptions.host.acceptInbound(event);
      return;
    }
    const pending = this.accepting.get(event.eventId);
    if (pending) return pending;
    if ((this.recent.get(event.eventId) ?? 0) > Date.now()) return;
    const acceptance = (async () => {
      await this.references.set(referenceKey(event.target), event.target);
      this.recent.set(event.eventId, Date.now() + 10 * 60_000);
      if (this.recent.size > 1000)
        this.recent.delete(this.recent.keys().next().value!);
      void this.dispatchPersisted(event).catch(() => {
        process.stderr.write(
          `[Teams] Inbound processing failed; the event will not be replayed automatically.\n`,
        );
      });
    })();
    this.accepting.set(event.eventId, acceptance);
    try {
      await acceptance;
    } finally {
      this.accepting.delete(event.eventId);
    }
  }

  /**
   * Trusted in-process replay only. Hosts must load and authorize their own accepted records.
   *
   * 日本語
   * 信頼されたプロセス内からの再実行専用。ホストは自分で受け付けた記録を自ら読み込み、認可してから呼ぶこと。
   * 【補足】HTTP から直接呼べる API ではない（JWT 認証の迂回口にしないこと）。処理手順:
   *   1. イベントを複製して凍結（呼び出し元が後から書き換えても影響しない）
   *   2. 返信先の正当性と、イベントの各フィールドがこのチャネル・テナントと整合するかを検証
   *   3. 同じイベントが実行中なら拒否し、activeEvents に登録
   *   4. 返信先を保存し、AsyncLocalStorage にイベントを紐付けた状態で基底の handleInbound() を実行
   *   5. finally で実行中・キャンセル記録を消す
   */
  async dispatchPersisted(event: TeamsInboundEvent): Promise<void> {
    if (!this.connected) throw new Error('Teams channel is stopped.');
    const snapshot = freeze(structuredClone(event));
    validateTarget(this.teamsConfig, snapshot.target);
    if (
      snapshot.version !== 1 ||
      snapshot.tenantId !== this.teamsConfig.tenantId.toLowerCase() ||
      snapshot.envelope.channelName !== this.name ||
      snapshot.envelope.messageId !== snapshot.eventId ||
      snapshot.envelope.senderId !==
        `msteams:${snapshot.tenantId}:${snapshot.actorId}` ||
      snapshot.envelope.chatId !== snapshot.target.chatId ||
      snapshot.envelope.threadId !== snapshot.target.threadId
    )
      throw new Error('Teams persisted event does not match this channel.');
    if (this.activeEvents.has(snapshot.eventId))
      throw new Error('Teams event is already being dispatched.');
    this.activeEvents.set(snapshot.eventId, snapshot);
    try {
      await this.references.set(referenceKey(snapshot.target), snapshot.target);
      await this.inbound.run(snapshot, () =>
        super.handleInbound({ ...snapshot.envelope }),
      );
    } finally {
      this.activeEvents.delete(snapshot.eventId);
      this.cancelledEvents.delete(snapshot.eventId);
    }
  }

  /**
   * Normalized envelopes alone lack authenticated Teams routing; use handleWebhook or trusted replay.
   *
   * 日本語
   * 正規化済みの Envelope だけでは認証された Teams の返信経路を持たない。handleWebhook か信頼された再実行を使うこと。
   * 【補足】外部から Envelope を直接注入されて、検証されていない宛先に送信させられるのを防ぐため、常に例外を投げる。
   * 内部の dispatchPersisted() は super.handleInbound() を直接呼ぶのでこのオーバーライドを通らない。
   */
  override async handleInbound(_envelope: Envelope): Promise<void> {
    throw new Error(
      'Teams requires an authenticated Activity or a trusted persisted event.',
    );
  }

  // 【補足】ChannelBase の汎用送信。処理中イベントのスレッドがあればそこへ送る。
  async sendMessage(chatId: string, text: string): Promise<void> {
    await this.sendThreadMessage(
      chatId,
      this.inbound.getStore()?.target.threadId,
      text,
    );
  }

  // 【補足】スレッド指定の送信（コマンド応答やエラー通知など、kind は 'system'）。
  // 処理中イベントの文脈内なら、そのイベントと異なる chat/thread への送信を拒否する（宛先すり替え防止）。
  // 文脈外なら返信先ストアから保存済みの参照を引く。見つからなければ送信できないので known_failed。
  protected override async sendThreadMessage(
    chatId: string,
    threadId: string | undefined,
    text: string,
    sourceLabel?: string,
  ): Promise<void> {
    const event = this.inbound.getStore();
    if (
      event &&
      (event.target.chatId !== chatId || event.target.threadId !== threadId)
    ) {
      throw new TeamsDeliveryError('known_failed');
    }
    const target =
      event?.target ??
      (await this.references.get(referenceKey({ chatId, threadId })));
    if (!target) throw new TeamsDeliveryError('known_failed');
    await this.deliver(target, text, 'system', event, 0, sourceLabel);
  }

  // 【補足】エージェントの最終応答（ターン単位）の送信。ChannelBase から呼ばれる。
  // 宛先は必ず元の受信イベントの返信先にする（後から来た別投稿へ応答がずれないように）。
  protected override async onResponseComplete(
    chatId: string,
    text: string,
    sessionId: string,
    segment?: ChannelOutputSegmentContext,
  ): Promise<void> {
    const messageId =
      segment?.messageId ?? this.getResponseMessageId(sessionId);
    const event = messageId ? this.activeEvents.get(messageId) : undefined;
    if (!event || event.target.chatId !== chatId)
      throw new TeamsDeliveryError('known_failed');
    await this.sendEventText(event, text, 'response', {
      sourceLabel: segment?.sourceLabel,
    });
  }

  /**
   * System guidance and recovered final text use the original accepted event's target.
   *
   * 日本語
   * システムからの案内や、復旧した最終テキストは、元の受け付け済みイベントの返信先を使って送る。
   * 【補足】ホストがクラッシュ復旧時などに呼ぶ公開 API。startChunkIndex で途中のチャンクから再開できる。
   */
  async sendEventText(
    event: TeamsInboundEvent,
    text: string,
    kind: 'response' | 'system' = 'system',
    options: { startChunkIndex?: number; sourceLabel?: string } = {},
  ): Promise<void> {
    const snapshot = freeze(structuredClone(event));
    await this.deliver(
      snapshot.target,
      text,
      kind,
      snapshot,
      options.startChunkIndex,
      options.sourceLabel,
    );
  }

  // 【補足】実際の送信処理。手順:
  //   1. 返信先を検証し、テキストをチャンクに分割。startChunkIndex の範囲を検証
  //   2. 各チャンクについて凍結した TeamsSendContext を作り、SDK の continueConversation() で会話を再開して送信
  //      （保存しておいた ConversationReference を使い、受信リクエストの外から能動的に送る仕組み）
  //   3. 送信直前に host.beforeSend()（認可再確認。例外で送信中止）と接続状態を確認し、attempted = true にする
  //   4. 受領 ID（platformMessageId）が返れば host.onSendReceipt() に 'sent' を通知
  //   5. 失敗時: 送信を試みる前なら 'known_failed'、試みた後なら届いたか不明なので 'unknown' として通知し、
  //      TeamsDeliveryError を投げる。onSendReceipt 自体が失敗しても同じ状態のエラーを投げる。再送はしない。
  // replyToId を threadId にすることでチャネルのスレッド返信になる。textFormat 'plain' で Markdown 解釈を避ける。
  private async deliver(
    target: TeamsTarget,
    text: string,
    kind: 'response' | 'system',
    event?: TeamsInboundEvent,
    startChunkIndex = 0,
    sourceLabel?: string,
  ): Promise<void> {
    validateTarget(this.teamsConfig, target);
    const chunks = splitTeamsText(text, sourceLabel);
    if (
      !Number.isInteger(startChunkIndex) ||
      startChunkIndex < 0 ||
      (startChunkIndex !== 0 && startChunkIndex >= chunks.length)
    ) {
      throw new TeamsDeliveryError('known_failed');
    }
    for (const [chunkIndex, chunk] of chunks.entries()) {
      if (chunkIndex < startChunkIndex) continue;
      const context: TeamsSendContext = freeze({
        event,
        target,
        kind,
        text: chunk,
        fullText: text,
        chunkIndex,
        chunkCount: chunks.length,
      });
      let attempted = false;
      try {
        if (!this.connected) throw new Error('Teams channel is stopped.');
        let platformMessageId: string | undefined;
        await this.adapter.continueConversation(
          this.teamsConfig.appId,
          structuredClone(target.reference),
          async (turn) => {
            await this.teamsOptions.host?.beforeSend(context);
            if (!this.connected) throw new Error('Teams channel is stopped.');
            attempted = true;
            const receipt = await turn.sendActivity(
              Activity.fromObject({
                type: 'message',
                text: chunk,
                textFormat: 'plain',
                replyToId: target.threadId,
              }),
            );
            platformMessageId = receipt?.id;
          },
        );
        if (!platformMessageId)
          throw new Error('Teams did not return a message receipt.');
        await this.teamsOptions.host?.onSendReceipt({
          ...context,
          state: 'sent',
          platformMessageId,
        });
      } catch (cause) {
        const state = attempted ? 'unknown' : 'known_failed';
        try {
          await this.teamsOptions.host?.onSendReceipt({ ...context, state });
        } catch {
          throw new TeamsDeliveryError(state, { cause });
        }
        throw new TeamsDeliveryError(state, { cause });
      }
    }
  }
}
