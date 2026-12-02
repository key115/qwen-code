// 【補足】このファイルの役割: Telegram Bot API と Qwen Code のエージェントをつなぐチャネルアダプター。
// grammY ライブラリ（Bot クラス）のロングポーリングでメッセージを受信し、テキスト・写真・文書・音声を
// Envelope（チャネル共通の受信メッセージ形式）に変換して ChannelBase.handleInbound() に渡す。
// 応答は Markdown を Telegram 用 HTML に変換し、4096 文字の上限に収まるよう分割して送信する。
// 生成元: index.ts の plugin.createChannel()（packages/cli/src/commands/channel/ のチャネル起動処理から呼ばれる）。
// 基底クラス: packages/channels/base/src/ChannelBase.ts（コマンド処理・セッション管理・配信の共通ロジック）。
// フォーラムのトピック（message_thread_id）への返信先を正しく保つため、AsyncLocalStorage で受信ごとの
// スレッド ID を非同期処理の文脈に保持している点が特徴。
import { mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { Bot } from 'grammy';
import { HttpsProxyAgent } from 'https-proxy-agent';
import {
  telegramFormat,
  splitHtmlForTelegram,
} from 'telegram-markdown-formatter';
import {
  ChannelBase,
  isTerminalTaskLifecycleType,
} from '@qwen-code/channel-base';
import type {
  ChannelAgentBridge,
  ChannelBaseOptions,
  ChannelConfig,
  ChannelTaskLifecycleEvent,
  Envelope,
  SessionTarget,
} from '@qwen-code/channel-base';

// 【補足】Telegram クライアントの「/」メニューに表示するコマンド一覧（connect 時に setMyCommands で登録）。
// /start 以外の処理は ChannelBase の共通コマンドや registerCancelCommand() が担う。
// TELEGRAM_MESSAGE_LIMIT は Telegram の 1 メッセージあたりの最大文字数。
const TELEGRAM_BOT_COMMANDS = [
  { command: 'start', description: 'Show quick-start help' },
  { command: 'help', description: 'Show available commands' },
  { command: 'new', description: 'Start a fresh conversation' },
  { command: 'cancel', description: 'Cancel the running request' },
  { command: 'status', description: 'Show session info' },
] as const;
const TELEGRAM_MESSAGE_LIMIT = 4096;

// 【補足】Telegram 用のチャネル実装。ChannelBase を継承し、接続（connect）・送信（sendMessage 等）・
// 入力中表示（typing）などのフックを override する（`override` は基底メソッドの上書きを明示する
// TypeScript のキーワードで、Java の @Override に相当するがコンパイラが存在を検査する）。
export class TelegramChannel extends ChannelBase {
  private bot: Bot;
  private botId: number = 0;
  private botUsername: string = '';
  private hasConnectedOnce = false;
  private signalHandlersRegistered = false;
  // 【補足】AsyncLocalStorage は Node.js の「非同期処理を跨いで値を引き継ぐ」仕組み
  // （Java の ThreadLocal に近いが、スレッドではなく async 呼び出しの連鎖に紐付く）。
  // handleInbound() 内で run() した値は、その中から呼ばれる sendMessage() で getStore() により取り出せる。
  // これにより、受信したフォーラムトピック（threadId）に返信を送り返せる。
  private readonly inboundRoute = new AsyncLocalStorage<{
    threadId?: string;
  }>();

  constructor(
    name: string,
    config: ChannelConfig,
    bridge: ChannelAgentBridge,
    options?: ChannelBaseOptions,
  ) {
    super(name, config, bridge, options);
    this.bot = this.createBot();
    this.registerCommand('start', async (envelope) => {
      await this.sendMessage(envelope.chatId, this.startMessage());
      return true;
    });
    this.registerCancelCommand();
  }

  // 【補足】能動送信（ユーザーからの受信に対する返信ではない送信。cron やループのタスク結果など）に対応する。
  // supportsProactiveTarget() は、スレッド ID が無いか数値（Telegram の message_thread_id）である
  // ターゲットにのみ能動送信できることを示す。

  override supportsProactiveSend(): boolean {
    return true;
  }

  protected override supportsProactiveTarget(target: SessionTarget): boolean {
    return target.threadId === undefined || /^\d+$/u.test(target.threadId);
  }

  // 【補足】grammY の Bot インスタンスを作る。プロキシ設定（this.proxy）があれば HttpsProxyAgent 経由で通信する。
  private createBot(): Bot {
    const botConfig = this.proxy
      ? {
          client: {
            baseFetchConfig: { agent: new HttpsProxyAgent(this.proxy) },
          },
        }
      : undefined;
    return new Bot(this.config.token, botConfig);
  }

  // 【補足】getFile() で得た file_path からダウンロード URL を組み立てる。URL に Bot トークンが含まれるので
  // ログ等に出さないよう注意が必要。
  private getFileUrl(filePath: string): string {
    return `https://api.telegram.org/file/bot${this.bot.token}/${filePath}`;
  }

  // 【補足】受信処理の失敗をログに出し、ユーザーにエラーを通知する。送信元ラベル（sourceLabel。
  // 複数エージェント・タスクからの発言を区別する表示名）がある場合はスレッド送信、無ければ ctx.reply() を使う。
  // 通知自体の失敗は握りつぶす（エラー処理の中でさらに例外を出さないため）。
  private reportInboundError(
    envelope: Envelope,
    error: unknown,
    reply: () => Promise<unknown>,
  ): void {
    process.stderr.write(
      `[Telegram:${this.name}] Error handling message: ${error}\n`,
    );
    const sourceLabel = this.getInboundErrorSourceLabel(envelope);
    const delivery = sourceLabel
      ? this.sendThreadMessage(
          envelope.chatId,
          envelope.threadId,
          'Sorry, something went wrong processing your message.',
          sourceLabel,
        )
      : reply();
    delivery.catch(() => {});
  }

  // 【補足】Telegram への接続処理。手順:
  //  1. 再接続時は Bot を作り直す（停止済みの Bot は再開できないため【推測】）
  //  2. getMe() で Bot 自身の ID とユーザー名を取得（メンション判定・返信判定に使う）
  //  3. コマンドメニューを登録し、メッセージ種別ごとのハンドラーを登録
  //  4. bot.start() でロングポーリングを開始（await しない。start() はポーリング終了まで resolve しないため）
  //  5. SIGINT/SIGTERM で Bot を停止するハンドラーを一度だけ登録
  async connect(): Promise<void> {
    if (this.hasConnectedOnce) {
      this.bot = this.createBot();
    }
    this.hasConnectedOnce = true;
    const botInfo = await this.bot.api.getMe();
    this.botId = botInfo.id;
    this.botUsername = botInfo.username ?? '';
    await this.registerBotCommands();
    // All messages (including slash commands) go through handleInbound
    // where ChannelBase dispatches shared commands (/help, /clear, /status, etc.)
    // 日本語: すべてのメッセージ（スラッシュコマンドを含む）は handleInbound を通り、そこで ChannelBase が
    // 共通コマンド（/help、/clear、/status など）を振り分ける。
    this.bot.on('message:text', async (ctx) => {
      const msg = ctx.message;
      const text = msg.text;

      const envelope = this.buildEnvelope(msg, text, msg.entities);

      // Don't await — long prompts would block the update loop
      // 日本語: await しない — 長いプロンプト処理が更新（update）ループを塞いでしまうため。
      // 【補足】そのため Promise の失敗は .catch() で拾ってエラー通知する（未処理の reject を防ぐ）。
      this.handleInbound(envelope).catch((err) => {
        this.reportInboundError(envelope, err, () =>
          ctx.reply('Sorry, something went wrong processing your message.'),
        );
      });
    });

    // Photo messages
    // 日本語: 写真メッセージ
    // 【補足】キャプションが無い場合は '(image)' というプレースホルダー文字列を使い、syntheticText（アダプター
    // 生成の本文）として印を付ける。画像のダウンロードは prepareThenHandleInbound() の準備処理で行い、
    // 終わってからエージェントに渡す。
    this.bot.on('message:photo', async (ctx) => {
      const msg = ctx.message;
      const envelope = this.buildEnvelope(
        msg,
        msg.caption || '(image)',
        msg.caption_entities,
        !msg.caption,
      );

      // Pick the largest photo size (last in array)
      // 日本語: 最も大きいサイズの写真を選ぶ（配列の最後）。
      const photo = msg.photo[msg.photo.length - 1];
      if (!photo) return;

      this.prepareThenHandleInbound(envelope, async () => {
        try {
          const file = await ctx.api.getFile(photo.file_id);
          const fileUrl = this.getFileUrl(file.file_path!);
          const resp = await fetch(fileUrl);
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const buf = Buffer.from(await resp.arrayBuffer());
          envelope.imageBase64 = buf.toString('base64');
          envelope.imageMimeType = 'image/jpeg'; // Telegram always converts photos to JPEG （Telegram は写真を常に JPEG に変換する）
        } catch (err) {
          process.stderr.write(
            `[Telegram:${this.name}] Failed to download photo: ${err instanceof Error ? err.message : err}\n`,
          );
          const promptText = msg.caption ? envelope.text : '';
          envelope.text = `${promptText}\n\n(User sent an image but download failed)`;
        }
      }).catch((err) => {
        this.reportInboundError(envelope, err, () =>
          ctx.reply('Sorry, something went wrong processing your message.'),
        );
      });
    });

    // Document/file messages
    // 日本語: 文書／ファイルのメッセージ
    // 【補足】ファイルは一時ディレクトリ（tmpdir/channel-files/<UUID>/）に保存し、そのパスを
    // attachments としてエージェントに渡す。basename() でパス要素を除去し、ディレクトリ外への
    // 書き込み（パストラバーサル）を防いでいる。
    this.bot.on('message:document', async (ctx) => {
      const msg = ctx.message;
      const doc = msg.document;
      const fileName = doc.file_name || `file_${Date.now()}`;

      const envelope = this.buildEnvelope(
        msg,
        msg.caption || `(file: ${fileName})`,
        msg.caption_entities,
        !msg.caption,
      );

      this.prepareThenHandleInbound(envelope, async () => {
        try {
          const file = await ctx.api.getFile(doc.file_id);
          const fileUrl = this.getFileUrl(file.file_path!);
          const resp = await fetch(fileUrl);
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const buf = Buffer.from(await resp.arrayBuffer());

          // Save to temp dir so the agent can read it via read-file tool
          // 日本語: エージェントが read-file ツールで読めるよう、一時ディレクトリに保存する。
          const dir = join(tmpdir(), 'channel-files', randomUUID());
          mkdirSync(dir, { recursive: true });
          const filePath = join(
            dir,
            basename(fileName) || `file_${Date.now()}`,
          );
          writeFileSync(filePath, buf);

          envelope.text = msg.caption ? envelope.text : '';
          envelope.attachments = [
            {
              type: 'file',
              filePath,
              mimeType: doc.mime_type || 'application/octet-stream',
              fileName,
            },
          ];
        } catch (err) {
          process.stderr.write(
            `[Telegram:${this.name}] Failed to download document: ${err instanceof Error ? err.message : err}\n`,
          );
          // Mirrors the success branch: the placeholder is adapter text, so
          // only a real caption may survive into the prompt.
          // 日本語: 成功時の分岐と同じ扱い: プレースホルダーはアダプターが生成した文字列なので、
          // 本物のキャプションだけがプロンプトに残るようにする。
          const promptText = msg.caption ? envelope.text : '';
          envelope.text = `${promptText}\n\n(User sent a file "${fileName}" but download failed)`;
        }
      }).catch((err) => {
        this.reportInboundError(envelope, err, () =>
          ctx.reply('Sorry, something went wrong processing your message.'),
        );
      });
    });

    // Voice messages
    // 日本語: 音声メッセージ（OGG 形式で保存し、audio 添付としてエージェントに渡す）
    this.bot.on('message:voice', async (ctx) => {
      const msg = ctx.message;
      const voice = msg.voice;
      const fileName = `voice_${Date.now()}.ogg`;

      const envelope = this.buildEnvelope(
        msg,
        msg.caption || '(voice message)',
        msg.caption_entities,
        // Standard Telegram clients cannot caption a voice message, so
        // this is effectively always synthetic.
        // 日本語: 標準の Telegram クライアントでは音声メッセージにキャプションを付けられないので、
        // これは事実上常に合成テキスト（synthetic）になる。
        !msg.caption,
      );

      this.prepareThenHandleInbound(envelope, async () => {
        try {
          const file = await ctx.api.getFile(voice.file_id);
          const fileUrl = this.getFileUrl(file.file_path!);
          const resp = await fetch(fileUrl);
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const buf = Buffer.from(await resp.arrayBuffer());

          // Save to temp dir so the agent can read it via read-file tool
          // 日本語: エージェントが read-file ツールで読めるよう、一時ディレクトリに保存する。
          const dir = join(tmpdir(), 'channel-files', randomUUID());
          mkdirSync(dir, { recursive: true });
          const filePath = join(dir, fileName);
          writeFileSync(filePath, buf);

          envelope.text = msg.caption ? envelope.text : '';
          envelope.attachments = [
            {
              type: 'audio',
              filePath,
              mimeType: voice.mime_type || 'audio/ogg',
              fileName,
            },
          ];
        } catch (err) {
          process.stderr.write(
            `[Telegram:${this.name}] Failed to download voice message: ${err instanceof Error ? err.message : err}\n`,
          );
          // Mirrors the success branch: the placeholder is adapter text, so
          // only a real caption may survive into the prompt.
          // 日本語: 成功時の分岐と同じ扱い: プレースホルダーはアダプターが生成した文字列なので、
          // 本物のキャプションだけがプロンプトに残るようにする。
          const promptText = msg.caption ? envelope.text : '';
          envelope.text = `${promptText}\n\n(User sent a voice message but download failed)`;
        }
      }).catch((err) => {
        this.reportInboundError(envelope, err, () =>
          ctx.reply('Sorry, something went wrong processing your message.'),
        );
      });
    });

    // 【補足】drop_pending_updates: true で、Bot が停止していた間に溜まった未処理メッセージを捨ててから
    // ポーリングを始める（再起動時に古いメッセージへ一斉に応答しないため）。
    this.bot.start({ drop_pending_updates: true }).catch((err) => {
      process.stderr.write(
        `[Telegram:${this.name}] Bot launch error: ${err}\n`,
      );
    });

    // 【補足】process.once はシグナルを 1 回だけ受け取るリスナー登録。再接続のたびに登録が増えないよう
    // フラグで一度きりにしている。アロー関数内で this.bot を参照するので、再接続後の新しい Bot が停止される。
    if (!this.signalHandlersRegistered) {
      process.once('SIGINT', () => this.bot.stop());
      process.once('SIGTERM', () => this.bot.stop());
      this.signalHandlersRegistered = true;
    }
  }

  // 【補足】コマンドメニューの登録。失敗しても Bot の動作には致命的でないので、ログだけ出して続行する。
  private async registerBotCommands(): Promise<void> {
    try {
      await this.bot.api.setMyCommands(TELEGRAM_BOT_COMMANDS);
    } catch (err) {
      process.stderr.write(
        `[Telegram:${this.name}] Failed to register bot commands: ${err instanceof Error ? err.message : err}\n`,
      );
    }
  }

  private startMessage(): string {
    return [
      'Qwen Code Telegram bot',
      '',
      'Send any message to chat with Qwen Code.',
      'Use /new to start a fresh conversation.',
      'Use /cancel to stop a running request.',
      'Use /help to see available commands.',
    ].join('\n');
  }

  /** Per-chat typing interval — repeats every 4s since Telegram expires it after 5s. （チャットごとの「入力中」表示のタイマー — Telegram は 5 秒で表示を消すので 4 秒ごとに送り直す） */
  // 【補足】activeTypingSessions はチャットごとに「処理中のセッション ID の集合」を持つ。1 つのチャットで
  // 複数セッション（タスク）が並行して動く場合でも、最後のセッションが終わるまで表示を止めないため。
  private typingIntervals = new Map<string, ReturnType<typeof setInterval>>();
  private activeTypingSessions = new Map<string, Set<string>>();

  private sendTyping(chatId: string): void {
    try {
      void this.bot.api.sendChatAction(chatId, 'typing').catch(() => {});
    } catch {
      // Best-effort typing indicator.
      // 日本語: 入力中表示はベストエフォート（失敗しても無視する）。
    }
  }

  private startTyping(chatId: string, sessionId = chatId): void {
    const sessions = this.activeTypingSessions.get(chatId) ?? new Set();
    sessions.add(sessionId);
    this.activeTypingSessions.set(chatId, sessions);
    if (this.typingIntervals.has(chatId)) return;
    this.sendTyping(chatId);
    this.typingIntervals.set(
      chatId,
      setInterval(() => this.sendTyping(chatId), 4000),
    );
  }

  private stopTyping(chatId: string, sessionId = chatId): void {
    const sessions = this.activeTypingSessions.get(chatId);
    if (sessions) {
      sessions.delete(sessionId);
      if (sessions.size > 0) return;
      this.activeTypingSessions.delete(chatId);
    }
    const interval = this.typingIntervals.get(chatId);
    if (!interval) return;
    clearInterval(interval);
    this.typingIntervals.delete(chatId);
  }

  // 【補足】タスクのライフサイクル（開始／終了）と、プロンプトの開始／終了の両方のフックで入力中表示を制御する。
  // onPromptStart/onPromptEnd は後方互換のためのフック（ChannelBase.ts の onTaskLifecycle のコメント参照）。
  protected override onTaskLifecycle(event: ChannelTaskLifecycleEvent): void {
    if (event.type === 'started') {
      this.startTyping(event.chatId, event.sessionId);
      return;
    }
    if (isTerminalTaskLifecycleType(event.type)) {
      this.stopTyping(event.chatId, event.sessionId);
    }
  }

  protected override onPromptStart(chatId: string, sessionId?: string): void {
    this.startTyping(chatId, sessionId);
  }

  protected override onPromptEnd(chatId: string, sessionId?: string): void {
    this.stopTyping(chatId, sessionId);
  }

  // 【補足】セッションが異常終了したときに、そのセッションが残した入力中表示を確実に止める。
  override onSessionDied(sessionId: string): void {
    for (const [chatId, sessions] of this.activeTypingSessions) {
      if (sessions.has(sessionId)) {
        this.stopTyping(chatId, sessionId);
      }
    }
    super.onSessionDied(sessionId);
  }

  // 【補足】受信処理を AsyncLocalStorage の文脈（受信メッセージのスレッド ID）の中で実行する。
  // これにより、この処理中に呼ばれた sendMessage() が同じフォーラムトピックに返信できる。
  override async handleInbound(envelope: Envelope): Promise<void> {
    const route =
      envelope.threadId === undefined ? {} : { threadId: envelope.threadId };
    await this.inboundRoute.run(route, () => super.handleInbound(envelope));
  }

  protected override async prepareThenHandleInbound(
    envelope: Envelope,
    prepare: () => Promise<boolean | void>,
  ): Promise<void> {
    const route =
      envelope.threadId === undefined ? {} : { threadId: envelope.threadId };
    await this.inboundRoute.run(route, () =>
      super.prepareThenHandleInbound(envelope, prepare),
    );
  }

  // 【補足】ChannelBase から呼ばれる基本の送信。スレッド ID は現在の受信文脈（getStore()）から取得する。
  async sendMessage(chatId: string, text: string): Promise<void> {
    await this.sendTelegramMessage(
      chatId,
      text,
      this.inboundRoute.getStore()?.threadId,
    );
  }

  protected override async sendThreadMessage(
    chatId: string,
    threadId: string | undefined,
    text: string,
    sourceLabel?: string,
  ): Promise<void> {
    await this.sendTelegramMessage(chatId, text, threadId, sourceLabel);
  }

  // 【補足】エージェントの応答を送信する。スレッド ID の決定順:
  //  1. 受信処理の文脈内なら、その受信メッセージのスレッド
  //  2. 文脈外（非同期に後から届いた応答等）なら、セッションのルーティング先が同じチャネル・同じチャットのときに
  //     そのスレッド
  //  3. それ以外はスレッド指定なし
  protected override async sendResponseMessage(
    chatId: string,
    text: string,
    sessionId: string,
    sourceLabel?: string,
  ): Promise<void> {
    const inboundRoute = this.inboundRoute.getStore();
    const target = this.router.getTarget(sessionId);
    const threadId =
      inboundRoute !== undefined
        ? inboundRoute.threadId
        : target?.channelName === this.name && target.chatId === chatId
          ? target.threadId
          : undefined;
    await this.sendTelegramMessage(
      chatId,
      text,
      threadId,
      sourceLabel ?? this.getResponseSourceLabel(sessionId),
    );
  }

  protected override async pushProactive(
    target: SessionTarget,
    text: string,
    sourceLabel?: string,
  ): Promise<void> {
    await this.sendTelegramMessage(
      target.chatId,
      text,
      target.threadId,
      sourceLabel,
    );
  }

  // 【補足】実際の送信処理。Markdown → Telegram HTML に変換し、送信元ラベルを接頭辞として付けつつ
  // 4096 文字以内のチャンクに分割して順に送る。HTML として送ったチャンクがパースエラー等で失敗したら、
  // そのチャンクだけタグを除去したプレーンテキストで再送する（HTML 化できなかったチャンクは最初から
  // プレーンテキストとして送り、失敗時は例外をそのまま呼び出し元に伝える）。
  private async sendTelegramMessage(
    chatId: string,
    text: string,
    threadId?: string,
    sourceLabel?: string,
  ): Promise<void> {
    const html = telegramFormat(text);
    const prefix =
      sourceLabel && text.trim().length > 0
        ? `${escapeTelegramHtml(sourceLabel)} `
        : undefined;
    const chunks = splitAttributedTelegramHtml(html, prefix, sourceLabel);
    for (const chunk of chunks) {
      const options = chunk.isHtml
        ? threadId === undefined
          ? { parse_mode: 'HTML' as const }
          : {
              parse_mode: 'HTML' as const,
              message_thread_id: Number(threadId),
            }
        : threadId === undefined
          ? undefined
          : { message_thread_id: Number(threadId) };
      if (!chunk.isHtml) {
        await this.bot.api.sendMessage(chatId, chunk.text, options);
        continue;
      }
      try {
        await this.bot.api.sendMessage(chatId, chunk.text, options);
      } catch {
        // Fallback to plain text for the failed chunk only
        // 日本語: 失敗したチャンクだけをプレーンテキストにフォールバックする。
        // 【補足】接頭辞はエスケープ済み HTML なので、タグ除去後にエスケープ前の sourceLabel に戻している。
        const withoutTags = chunk.text.replace(/<[^>]*>/g, '');
        const plainText =
          prefix && sourceLabel && withoutTags.startsWith(prefix)
            ? `${sourceLabel} ${withoutTags.slice(prefix.length)}`
            : withoutTags;
        await this.bot.api.sendMessage(
          chatId,
          plainText,
          threadId === undefined
            ? undefined
            : { message_thread_id: Number(threadId) },
        );
      }
    }
  }

  // 【補足】切断処理。入力中表示のタイマーをすべて止め、ロングポーリングを停止する。
  disconnect(): void {
    for (const interval of this.typingIntervals.values()) {
      clearInterval(interval);
    }
    this.typingIntervals.clear();
    this.activeTypingSessions.clear();
    this.bot.stop();
  }

  // 【補足】grammY のメッセージから Envelope（チャネル共通の受信メッセージ形式）を作る。
  //  - isGroup: group / supergroup ならグループ
  //  - isMentioned: エンティティ（mention または /cmd@botname 形式の bot_command）に Bot のユーザー名があるか
  //  - isReplyToBot: Bot のメッセージへの返信か
  //  - メンション文字列（@botname）は本文から除去する
  // これらはグループでの応答要否の判定（ChannelBase の GroupGate 等）に使われる。
  private buildEnvelope(
    msg: {
      from: { id: number; first_name: string; last_name?: string };
      chat: { id: number; type: string; title?: string };
      message_thread_id?: number;
      reply_to_message?: { from?: { id: number }; text?: string };
    },
    text: string,
    entities?: Array<{ type: string; offset: number; length: number }>,
    /** Whether the text is an adapter-generated media placeholder. （本文がアダプター生成のメディア用プレースホルダーかどうか） */
    syntheticText = false,
  ): Envelope {
    const isGroup = msg.chat.type === 'group' || msg.chat.type === 'supergroup';

    const isMentioned =
      entities?.some((e) => {
        if (!this.botUsername) return false;
        const value = text.slice(e.offset, e.offset + e.length).toLowerCase();
        const username = this.botUsername.toLowerCase();
        if (e.type === 'mention') {
          return value === `@${username}`;
        }
        if (e.type === 'bot_command') {
          const mentionIndex = value.indexOf('@');
          return (
            mentionIndex !== -1 && value.slice(mentionIndex + 1) === username
          );
        }
        return false;
      }) ?? false;

    const isReplyToBot = msg.reply_to_message?.from?.id === this.botId;

    let cleanText = text;
    if (isMentioned && this.botUsername) {
      cleanText = text
        .replace(new RegExp(`@${this.botUsername}`, 'gi'), '')
        .trim();
    }

    // Extract referenced message text (when user replies to a message)
    // 日本語: 参照されたメッセージの本文を取り出す（ユーザーがメッセージに返信した場合）。
    const referencedText = msg.reply_to_message?.text || undefined;

    return {
      channelName: this.name,
      senderId: String(msg.from.id),
      senderName:
        msg.from.first_name +
        (msg.from.last_name ? ` ${msg.from.last_name}` : ''),
      chatId: String(msg.chat.id),
      ...(isGroup && msg.chat.title ? { chatName: msg.chat.title } : {}),
      threadId:
        typeof msg.message_thread_id === 'number'
          ? String(msg.message_thread_id)
          : undefined,
      text: cleanText,
      // 【補足】条件付きスプレッドで、該当する場合だけプロパティを追加する（undefined のキーを作らない）。
      ...(syntheticText ? { syntheticText: true as const } : {}),
      isGroup,
      isMentioned,
      isReplyToBot,
      referencedText,
    };
  }
}

// 【補足】HTML を Telegram の文字数上限に収まるチャンクに分割する。
//  1. ライブラリの splitHtmlForTelegram() で大まかに分割する
//  2. 各チャンクを「上限 − 接頭辞の長さ」に収まるよう splitTelegramHtmlAtLimit() でさらに分割する
//  3. タグ構造上どうしても収まらない場合（undefined）は、タグを除去したプレーンテキストとして分割する
// 戻り値の isHtml で、送信時に parse_mode: 'HTML' を付けるかが決まる。
function splitAttributedTelegramHtml(
  html: string,
  prefix: string | undefined,
  sourceLabel: string | undefined,
): Array<{ text: string; isHtml: boolean }> {
  const chunks = splitHtmlForTelegram(html);
  const contentLimit = TELEGRAM_MESSAGE_LIMIT - (prefix?.length ?? 0);
  if (contentLimit <= 0) {
    throw new Error('Telegram source label exceeds the message limit.');
  }

  const attributed: Array<{ text: string; isHtml: boolean }> = [];
  for (const chunk of chunks) {
    const split = splitTelegramHtmlAtLimit(chunk, contentLimit);
    if (split) {
      attributed.push(
        ...split.map((part) => ({
          text: `${prefix ?? ''}${part}`,
          isHtml: true,
        })),
      );
      continue;
    }
    attributed.push(
      ...splitAttributedTelegramText(
        chunk.replace(/<[^>]*>/g, ''),
        sourceLabel,
      ).map((text) => ({ text, isHtml: false })),
    );
  }
  return attributed;
}

// 【補足】HTML をタグの入れ子を壊さずに limit 文字以内へ分割する。
// トークン（タグ・文字参照 &amp; 等・1 文字）単位で走査し、開いているタグのスタック（openTags）を管理する。
// チャンクを区切るとき（flush）は、開いているタグを逆順で閉じ、次のチャンクの先頭で同じタグを開き直す。
// 例: "<b>長い太字…</b>" を分割すると "<b>前半</b>" と "<b>後半</b>" になる。
// 1 トークンすら収まらない場合は undefined を返し、呼び出し側がプレーンテキストにフォールバックする。
// <br> や "/>" で終わる自己終了タグは開きタグとして扱わない。
function splitTelegramHtmlAtLimit(
  html: string,
  limit: number,
): string[] | undefined {
  const tokens = html.match(
    /<[^>]+>|&(?:#\d+|#x[\da-f]+|[a-z][\da-z]+);|[\s\S]/giu,
  );
  if (!tokens) return [];

  const chunks: string[] = [];
  const openTags: Array<{ name: string; html: string }> = [];
  let current = '';
  let hasContent = false;
  const closingTags = () =>
    [...openTags]
      .reverse()
      .map(({ name }) => `</${name}>`)
      .join('');
  const reopenedTags = () => openTags.map(({ html }) => html).join('');
  const flush = () => {
    if (!hasContent) return false;
    chunks.push(`${current}${closingTags()}`);
    current = reopenedTags();
    hasContent = false;
    return true;
  };

  for (const token of tokens) {
    const closingMatch = token.match(/^<\/([a-z\d]+)/iu);
    if (closingMatch) {
      current += token;
      const index = openTags.findLastIndex(
        ({ name }) => name === closingMatch[1]?.toLowerCase(),
      );
      if (index !== -1) openTags.splice(index, 1);
      continue;
    }

    const openingMatch = token.match(/^<([a-z\d]+)/iu);
    const isSelfClosing = /^<br\b|\/>$/iu.test(token);
    if (openingMatch && !isSelfClosing) {
      const tag = { name: openingMatch[1].toLowerCase(), html: token };
      const required = `${current}${token}</${tag.name}>${closingTags()}`;
      if (required.length > limit && !flush()) return undefined;
      if (`${current}${token}</${tag.name}>${closingTags()}`.length > limit) {
        return undefined;
      }
      current += token;
      openTags.push(tag);
      continue;
    }

    if (`${current}${token}${closingTags()}`.length > limit && !flush()) {
      return undefined;
    }
    if (`${current}${token}${closingTags()}`.length > limit) return undefined;
    current += token;
    hasContent = true;
  }

  if (hasContent) chunks.push(`${current}${closingTags()}`);
  return chunks;
}

// 【補足】プレーンテキストを「上限 − 接頭辞」の長さごとに分割し、各チャンクに送信元ラベルを付ける。
// 分割位置がサロゲートペア（絵文字など UTF-16 で 2 単位になる文字）の途中に来る場合は 1 つ手前で切る。
function splitAttributedTelegramText(
  text: string,
  sourceLabel: string | undefined,
): string[] {
  if (text.length === 0) return [];
  const prefix = sourceLabel ? `${sourceLabel} ` : '';
  const contentLimit = TELEGRAM_MESSAGE_LIMIT - prefix.length;
  if (contentLimit <= 0) {
    throw new Error('Telegram source label exceeds the message limit.');
  }

  const chunks: string[] = [];
  for (let offset = 0; offset < text.length; ) {
    let end = Math.min(offset + contentLimit, text.length);
    if (
      end < text.length &&
      /[\uD800-\uDBFF]/u.test(text[end - 1] ?? '') &&
      /[\uDC00-\uDFFF]/u.test(text[end] ?? '')
    ) {
      end--;
    }
    chunks.push(`${prefix}${text.slice(offset, end)}`);
    offset = end;
  }
  return chunks;
}

// 【補足】Telegram の HTML モードで特別な意味を持つ & < > をエスケープする（送信元ラベル用）。
// & を最初に置換しないと、後で生成した &lt; の & が二重にエスケープされてしまう。
function escapeTelegramHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}
