// 【補足】このファイルの役割: レガシー（単独起動・デーモンワーカー）版の Email チャンネル本体。
// IMAP で指定フォルダを定期ポーリングして新着メールを取り込み、許可された送信者のメールを
// エージェントへのタスク（Envelope）として ChannelBase.handleInbound() に渡し、
// エージェントの応答を SMTP でスレッド返信として送り返す。
// 安全性の方針: 「状態を先に永続化してから副作用（エージェント実行・SMTP 送信）を行う」。
// 結果が不確実になった場合（保存失敗・SMTP 失敗など）は自動再試行せず、チャンネルを停止（poisoned）し、
// 管理者に state.json の pending / outboundPending の確認を求める（二重実行・二重送信の防止を優先）。
// 呼び出し元: index.ts の plugin.createChannel()。関連: config.ts / message.ts / state.ts、
// 共通基底クラス @qwen-code/channel-base の ChannelBase。
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ImapFlow } from 'imapflow';
import type { ParsedMail, simpleParser } from 'mailparser';
import type { Transporter } from 'nodemailer';
import {
  ChannelBase,
  ChannelProactiveDeliveryError,
} from '@qwen-code/channel-base';
import type {
  Attachment,
  ChannelAgentBridge,
  ChannelBaseOptions,
  ChannelConfig,
  Envelope,
  SessionTarget,
} from '@qwen-code/channel-base';
import { addressList, emailSettings, normalizeAddress } from './config.js';
import type { EmailSettings } from './config.js';
import {
  acceptedHeaderSender,
  boundedText,
  noReplyAddress,
  replyRoute,
} from './message.js';
import { digest, EmailStateStore } from './state.js';
import type { EmailState, ReplyRoute } from './state.js';

// 【補足】主なフィールド:
// - state: 永続状態（state.ts の EmailState）。running: 稼働中フラグ。poisoned: 回復不能な異常で停止済み。
// - abort: ポーリング待機を即座に打ち切るための AbortController。loop: runLoop() の Promise。
// - activeRoutes: 処理中メールの messageId → 返信ルート（応答送信時に参照）。
// - replyContext: AsyncLocalStorage（非同期処理の呼び出し連鎖に値を紐付ける仕組み。Java の ThreadLocal に近い）。
//   handleInbound() の内部から呼ばれる sendThreadMessage() が、現在処理中のメールの返信ルートを取り出すのに使う。
export class EmailChannel extends ChannelBase {
  private readonly settings: EmailSettings;
  private readonly store: EmailStateStore;
  private state?: EmailState;
  private imap?: ImapFlow;
  private smtp?: Transporter;
  private parse?: typeof simpleParser;
  private releaseLock?: () => Promise<void>;
  private running = false;
  private poisoned = false;
  private abort = new AbortController();
  private loop?: Promise<void>;
  private readonly activeRoutes = new Map<string, ReplyRoute>();
  private readonly replyContext = new AsyncLocalStorage<ReplyRoute>();

  constructor(
    name: string,
    config: ChannelConfig & Record<string, unknown>,
    bridge: ChannelAgentBridge,
    options?: ChannelBaseOptions,
  ) {
    // 【補足】設定を検証してから基底クラスに渡す。allowedUsers / operators は正規化済みアドレスに置き換え、
    // dispatchMode 未指定時は followup（メール 1 通ごとに独立したターン）を既定にする。
    // TS では super() より前に this を使わない処理なら書ける（ここでは this を使っていない）。
    const settings = emailSettings(config);
    super(
      name,
      {
        ...config,
        allowedUsers: addressList(config.allowedUsers, 'allowedUsers'),
        operators: addressList(config.operators, 'operators'),
        dispatchMode: config.dispatchMode ?? 'followup',
      },
      bridge,
      options,
    );
    this.settings = settings;
    this.store = new EmailStateStore(name, config.cwd, settings);
  }

  // 【補足】チャンネルの起動。手順:
  // 1. 二重接続を拒否し、依存ライブラリを動的 import（Promise.all で並列読み込み）。
  // 2. 状態ディレクトリに排他ロック（proper-lockfile）を取得。他プロセスが保持中なら起動しない。
  //    ロック喪失（onCompromised）時は fail() で停止。
  // 3. state.json を読み込み、前回の処理途中（pending / outboundPending）が残っていれば起動を拒否
  //    （副作用が起きたか不明なため、人が確認して消すまで再開しない）。
  // 4. 前回の一時添付ファイルを削除し、SMTP トランスポートを生成（TLS 必須・ファイル/URL アクセス禁止）。
  // 5. IMAP 接続（openMailbox）を行い、成功したらポーリングループ runLoop() を開始（await しない）。
  // 途中で失敗したら stop() と release() で後始末して例外を再送出する。
  async connect(): Promise<void> {
    if (this.running || this.releaseLock)
      throw new Error('Email channel is already connected.');
    const [
      { default: lockfile },
      { default: nodemailer },
      { default: parser },
    ] = await Promise.all([
      import('proper-lockfile'),
      import('nodemailer'),
      import('mailparser'),
    ]);
    mkdirSync(this.store.directory, { recursive: true, mode: 0o700 });
    try {
      this.releaseLock = await lockfile.lock(this.store.directory, {
        retries: 0,
        onCompromised: () =>
          this.fail('Email state ownership was lost; channel stopped.'),
      });
    } catch {
      throw new Error(
        'Email state is owned by another process; channel not started.',
      );
    }
    try {
      this.state = this.store.load();
      if (
        this.state &&
        (this.state.pending.length || this.state.outboundPending.length)
      ) {
        throw new Error(
          `Email has uncertain in-flight UIDs (${this.state.pending.join(', ')}) or outbound messages (${this.state.outboundPending.join(', ')}). Inspect task/mail side effects, then acknowledge pending / outboundPending entries in ${this.store.file} before restarting.`,
        );
      }
      rmSync(join(this.store.directory, 'attachments'), {
        recursive: true,
        force: true,
      });
      this.parse = parser.simpleParser;
      this.smtp = nodemailer.createTransport({
        host: this.settings.smtpHost,
        port: this.settings.smtpPort,
        secure: this.settings.smtpSecure,
        requireTLS: true,
        tls: { rejectUnauthorized: true },
        auth: {
          user: this.settings.smtpUser,
          pass: this.settings.smtpPassword,
        },
        logger: false,
        debug: false,
        connectionTimeout: 30_000,
        greetingTimeout: 30_000,
        socketTimeout: 60_000,
        disableFileAccess: true,
        disableUrlAccess: true,
      });
      this.poisoned = false;
      this.abort = new AbortController();
      this.running = true;
      try {
        await this.openMailbox();
      } catch {
        if (this.poisoned)
          throw new Error(
            'Email state could not be saved; channel not started.',
          );
        throw new Error(
          'Email IMAP connection failed; check server, TLS and credentials.',
        );
      }
      if (!this.running)
        throw new Error('Email channel stopped during connection.');
      this.loop = this.runLoop();
    } catch (error) {
      this.stop();
      await this.release();
      throw error;
    }
  }

  // 【補足】IMAP に接続し、フォルダを読み取り専用（readOnly）で開く（既読フラグ等を変更しない）。
  // UIDVALIDITY が保存値と異なる（初回 or サーバー側で UID が振り直された）場合は状態を初期化し、
  // lastUid = uidNext - 1 として「現在より後に届いたメールだけ」を処理対象にする（過去メールは処理しない）。
  // ただし処理中のメールがある状態で UIDVALIDITY が変わった場合は整合性が取れないので fail() で停止。
  private async openMailbox(): Promise<void> {
    const { default: imapflow } = await import('imapflow');
    const { ImapFlow: Client } = imapflow;
    const client = new Client({
      host: this.settings.imapHost,
      port: this.settings.imapPort,
      secure: this.settings.imapSecure,
      ...(this.settings.imapSecure ? {} : { doSTARTTLS: true }),
      tls: { rejectUnauthorized: true },
      auth: { user: this.settings.imapUser, pass: this.settings.imapPassword },
      logger: false,
      disableAutoIdle: true,
      connectionTimeout: 30_000,
      greetingTimeout: 30_000,
      socketTimeout: 60_000,
    });
    this.imap = client;
    client.on('error', () => client.close());
    await client.connect();
    const mailbox = await client.mailboxOpen(this.settings.folder, {
      readOnly: true,
    });
    if (!this.running) {
      client.close();
      return;
    }
    const uidValidity = String(mailbox.uidValidity);
    if (!this.state || this.state.uidValidity !== uidValidity) {
      if (
        this.state &&
        (this.state.pending.length || this.state.outboundPending.length)
      ) {
        this.fail(
          'Email mailbox epoch changed while tasks were running; reconcile pending UIDs before restart.',
        );
        return;
      }
      this.state = {
        version: 1,
        uidValidity,
        lastUid: mailbox.uidNext - 1,
        pending: [],
        outboundPending: [],
        recent: [],
        routes: [],
      };
      this.persist();
    }
  }

  // 【補足】状態を保存する。保存に失敗したら以後の受け付けを止めるため fail() し、呼び出し元にも例外を投げる。
  private persist(): void {
    if (!this.state) throw new Error('Email state is unavailable.');
    try {
      this.store.save(this.state);
    } catch {
      this.fail('Email state could not be saved; admission stopped.');
      throw new Error('Email state persistence failed.');
    }
  }

  // 【補足】ポーリングループ。running の間、接続が使えなければ再接続し poll() を実行、
  // pollInterval だけ待つ（abort.signal で待機を中断可能。中断時の reject は catch で無視）。
  // poll の失敗は lastUid を進めずに接続を閉じ、次周で再接続して同じメールから再試行する。
  // ループ終了時は必ず release() でロックを解放する。
  private async runLoop(): Promise<void> {
    try {
      while (this.running) {
        try {
          if (!this.imap?.usable) await this.openMailbox();
          if (this.running) await this.poll();
        } catch {
          if (this.running) {
            process.stderr.write(
              'Email IMAP polling failed; reconnecting without advancing unhandled mail.\n',
            );
            this.imap?.close();
          }
        }
        if (this.running)
          await delay(this.settings.pollInterval, undefined, {
            signal: this.abort.signal,
          }).catch(() => {});
      }
    } finally {
      await this.release();
    }
  }

  // 【補足】1 回分のポーリング。手順:
  // 1. STATUS コマンドで最新の UIDNEXT / UIDVALIDITY を取得（UIDVALIDITY が変わったら開き直す）。
  // 2. 新着が無い、または処理中が 33 件以上（上限）なら何もしない。
  // 3. lastUid+1〜upper の UID を SEARCH し、昇順に最大 100 件だけ取り出して size を取得。
  // 4. 各メールを admit() で受け付け判定。最後に lastUid をバッチ末尾まで進めて保存する。
  //    100 件で打ち切った場合は最後の UID までしか進めず、残りは次回のポーリングで処理する。
  private async poll(): Promise<void> {
    const client = this.imap;
    const state = this.state;
    if (!client || !state) return;
    // NOOP/EXISTS does not guarantee a refreshed UIDNEXT. STATUS asks for it.
    // NOOP/EXISTS では UIDNEXT が更新される保証がない。STATUS で明示的に問い合わせる。
    const mailbox = await client.status(this.settings.folder, {
      uidNext: true,
      uidValidity: true,
      messages: true,
    });
    if (
      !mailbox ||
      !Number.isSafeInteger(mailbox.uidNext) ||
      !mailbox.uidNext ||
      !mailbox.uidValidity
    )
      throw new Error('Email mailbox status is unavailable.');
    if (String(mailbox.uidValidity) !== state.uidValidity) {
      client.close();
      await this.openMailbox();
      return;
    }
    const upper = mailbox.uidNext - 1;
    if (upper <= state.lastUid || state.pending.length >= 33) return;
    // UID gaps can be arbitrarily large (expunges or shared server allocation).
    // Bound fetched messages rather than walking empty numeric UID windows.
    //
    // 日本語
    // UID の欠番はいくらでも大きくなり得る（削除（expunge）や、サーバー側での共有の採番のため）。
    // 空の UID 範囲を数値で順に歩くのではなく、取得するメッセージ数に上限を設ける。
    const found = await client.search(
      { uid: `${state.lastUid + 1}:${upper}` },
      { uid: true },
    );
    if (!found) throw new Error('Email UID search failed.');
    const uids = found
      .filter((uid) => uid > state.lastUid && uid <= upper)
      .sort((a, b) => a - b)
      .slice(0, 100);
    const batchEnd = uids.length === 100 ? uids[uids.length - 1] : upper;
    const messages = uids.length
      ? await client.fetchAll(uids, { uid: true, size: true }, { uid: true })
      : [];
    for (const message of messages.sort((a, b) => a.uid - b.uid)) {
      if (!this.running || state.pending.length >= 33) return;
      if (message.uid <= state.lastUid || message.uid > upper) continue;
      await this.admit(message.uid, message.size);
    }
    if (this.running) {
      state.lastUid = batchEnd;
      this.persist();
    }
  }

  // 【補足】mailparser でメールを解析する。HTML → テキスト変換は行い、テキスト → HTML 変換や画像リンクは省略。
  // テキスト版が無い HTML メールは html-to-text で変換する（入力長・DOM の深さ・子要素数に上限を設けて
  // 悪意あるメールによる CPU/メモリ消費を防ぐ）。`this.parse!` の `!` は connect() で設定済みである前提。
  private async parsed(source: Buffer): Promise<ParsedMail> {
    // MailParser supports keepDeliveryStatus; @types/mailparser omits it.
    // MailParser は keepDeliveryStatus をサポートしているが、@types/mailparser の型定義には含まれていない。
    // 【補足】そのためオプションをいったん変数に入れてから渡し、余分なプロパティの型エラーを避けている。
    const options = {
      skipHtmlToText: false,
      skipTextToHtml: true,
      skipImageLinks: true,
      maxHtmlLengthToParse: this.settings.maxMessageBytes,
      keepDeliveryStatus: true,
    };
    const mail = await this.parse!(source, options);
    // Multipart HTML with only file attachments can omit MailParser's text fallback.
    // ファイル添付だけを伴うマルチパート HTML では、MailParser のテキスト代替が省略されることがある。
    if (!mail.text && mail.html) {
      const { convert } = await import('html-to-text');
      mail.text = convert(mail.html.slice(0, this.settings.maxMessageBytes), {
        wordwrap: false,
        limits: {
          maxInputLength: this.settings.maxMessageBytes,
          maxDepth: 64,
          maxChildNodes: 10000,
        },
      });
    }
    return mail;
  }

  // 【補足】1 通のメールを受け付けるかどうか判定し、受け付けたらエージェント処理を開始する。手順:
  // 1. サイズ超過 → skip（lastUid を進めるだけで処理しない）。
  // 2. まずヘッダーだけ取得して送信者を判定（acceptedHeaderSender + 許可リスト gate）。本文を取得する前に
  //    不要なメールを弾くことで、巨大メールや攻撃メールのダウンロードを避ける。
  // 3. 送信者+Message-ID のダイジェストで重複（recent）を排除し、返信ルートを決定。
  // 4. 本文全体を取得・解析し、送信者を再確認。message/* や text/calendar の添付（転送メール・会議招待）は拒否。
  // 5. 本文を boundedText で整形し、件名は「信頼できない（untrusted）」と明示してメタデータに入れる
  //    （プロンプトインジェクション対策: 件名を指示として扱わせない）。preflightInbound で事前チェック。
  // 6. 添付を保存し、routes / recent / pending / lastUid を更新して永続化（＝処理の占有 durable claim）。
  // 7. replyContext.run() 内で handleInbound() を非同期に実行（void で待たない）。処理中が 32 件を超えると
  //    通常タスクは「満杯」と返信し、制御コマンド（/help, /cancel 等）用に 1 枠を残す。
  // 8. 完了したら pending から外して保存、一時添付ファイルを削除。失敗時は fail() で停止。
  private async admit(uid: number, size: number | undefined): Promise<void> {
    const state = this.state!;
    const skip = () => {
      if (this.running) {
        state.lastUid = uid;
        this.persist();
      }
    };
    if (!size || size > this.settings.maxMessageBytes) {
      skip();
      return;
    }
    const header = await this.imap!.fetchOne(
      uid,
      { headers: true },
      { uid: true },
    );
    if (!this.running) return;
    if (
      !header ||
      !header.headers ||
      header.uid !== uid ||
      header.headers.length > 64 * 1024
    ) {
      skip();
      return;
    }
    let mail: ParsedMail;
    try {
      mail = await this.parsed(header.headers);
    } catch {
      skip();
      return;
    }
    const sender = acceptedHeaderSender(mail, this.settings.address);
    if (!sender || !this.gate.isAllowed(sender)) {
      skip();
      return;
    }
    const identity = mail.messageId
      ? digest(`${sender}\0${mail.messageId}`)
      : undefined;
    if (identity && state.recent.includes(identity)) {
      skip();
      return;
    }
    const route = replyRoute(
      mail,
      sender,
      `${state.uidValidity}:${uid}`,
      state.routes,
      this.store.directory,
    );
    const envelope: Envelope = {
      channelName: this.name,
      senderId: sender,
      senderName: sender,
      chatId: sender,
      threadId: route.threadId,
      messageId: `${state.uidValidity}:${uid}`,
      text: '',
      isGroup: false,
      isMentioned: false,
      isReplyToBot: false,
    };
    const source = await this.imap!.fetchOne(
      uid,
      { source: { start: 0, maxLength: this.settings.maxMessageBytes + 1 } },
      { uid: true },
    );
    if (!this.running) return;
    if (
      !source ||
      source.uid !== uid ||
      !source.source ||
      source.source.length > this.settings.maxMessageBytes
    ) {
      skip();
      return;
    }
    try {
      mail = await this.parsed(source.source);
    } catch {
      skip();
      return;
    }
    // Recheck the source headers as well as the preflight header fetch.
    // 事前のヘッダー取得に加えて、本文ソース側のヘッダーも再確認する。
    // 【補足】2 回の取得の間にメールが差し替わる（同じ UID で中身が変わる）ことへの防御。
    if (
      acceptedHeaderSender(mail, this.settings.address) !== sender ||
      mail.attachments.some((attachment) =>
        /^(message\/|text\/calendar)/i.test(attachment.contentType),
      )
    ) {
      skip();
      return;
    }
    envelope.text = boundedText(mail.text ?? '', this.settings.maxTextLength);
    envelope.metadata = `Email subject (untrusted): ${route.subject}`;
    if (!(await this.preflightInbound(envelope)) || !this.running) {
      skip();
      return;
    }
    const directory = join(
      this.store.directory,
      'attachments',
      `${state.uidValidity}-${uid}`,
    );
    try {
      envelope.attachments = this.attachments(mail, directory);
      if (!envelope.text && !envelope.attachments.length) {
        skip();
        return;
      }
      state.routes = [
        ...state.routes.filter(
          (entry) =>
            entry.threadId !== route.threadId || entry.sender !== sender,
        ),
        route,
      ].slice(-256);
      if (identity) state.recent = [...state.recent, identity].slice(-1024);
      state.pending.push(uid);
      state.lastUid = uid;
      this.persist(); // The durable claim precedes any agent or SMTP side effect. （永続的な占有の記録を、エージェントや SMTP のあらゆる副作用より先に行う）
      this.activeRoutes.set(envelope.messageId!, route);
      void this.replyContext.run(route, async () => {
        try {
          // Reserve one slot for control replies even when 32 ordinary turns wait.
          // 通常のターンが 32 件待っていても、制御コマンドへの返信用に 1 枠を確保しておく。
          const control =
            /^\/(help|status|approve|deny|cancel|clear|who)(?:\s|$)/i.test(
              envelope.text,
            );
          if (state.pending.length > 32 && !control) {
            await this.sendThreadMessage(
              sender,
              route.threadId,
              'Email channel is at capacity. Please resend this task after an active task finishes.',
            );
          } else {
            await this.handleInbound(envelope);
          }
          if (this.running && !this.poisoned) {
            state.pending = state.pending.filter((entry) => entry !== uid);
            this.persist();
          }
        } catch {
          this.fail(
            'Email task could not finish; reconcile pending UIDs before restarting.',
          );
        } finally {
          this.activeRoutes.delete(envelope.messageId!);
          try {
            rmSync(directory, { recursive: true, force: true });
          } catch {
            process.stderr.write(
              'Email temporary attachment cleanup failed.\n',
            );
          }
        }
      });
    } catch {
      rmSync(directory, { recursive: true, force: true });
      this.fail(
        'Email admission failed; check state storage before restarting.',
      );
    }
  }

  // 【補足】添付ファイルを Attachment に変換する（最大 16 件、サイズ上限超過は無視）。
  // 画像（png/jpeg/gif/webp）は base64 でメモリ上に保持してモデルへ直接渡し、それ以外は
  // 一時ディレクトリに連番ファイル名で保存してパスを渡す。元のファイル名をパスに使わないのは
  // パストラバーサル（../ 等）を防ぐため。拡張子も英数字 1〜16 文字のみ許可、'wx' で上書き禁止、権限 0600。
  private attachments(mail: ParsedMail, directory: string): Attachment[] {
    const attachments: Attachment[] = [];
    for (const part of mail.attachments.slice(0, 16)) {
      if (part.size > this.settings.maxAttachmentBytes) continue;
      const fileName = (part.filename ?? 'attachment')
        .replace(/[\r\n\0]/g, '')
        .slice(0, 128);
      if (/^image\/(png|jpeg|gif|webp)$/.test(part.contentType)) {
        attachments.push({
          type: 'image',
          data: part.content.toString('base64'),
          mimeType: part.contentType,
          fileName,
        });
      } else {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        const extension =
          part.contentType === 'application/pdf'
            ? '.pdf'
            : extname(fileName).toLowerCase();
        const suffix = /^\.[a-z0-9]{1,16}$/.test(extension)
          ? extension
          : '.attachment';
        const filePath = join(directory, `${attachments.length}${suffix}`);
        writeFileSync(filePath, part.content, { mode: 0o600, flag: 'wx' });
        attachments.push({
          type: 'file',
          filePath,
          mimeType: part.contentType,
          fileName,
        });
      }
    }
    return attachments;
  }

  // 【補足】返信ルートを探す。まず AsyncLocalStorage（現在処理中のメールの文脈）を見て、
  // 一致しなければ保存済み routes から送信者+threadId で探す。
  private route(
    chatId: string,
    threadId: string | undefined,
  ): ReplyRoute | undefined {
    if (!threadId) return undefined;
    const contextual = this.replyContext.getStore();
    if (contextual?.sender === chatId && contextual.threadId === threadId)
      return contextual;
    return this.state?.routes.find(
      (entry) => entry.sender === chatId && entry.threadId === threadId,
    );
  }

  // 【補足】ChannelBase の抽象メソッドの実装。スレッド指定なしの送信はプロアクティブ送信として扱う。
  async sendMessage(chatId: string, text: string): Promise<void> {
    await this.pushProactive(
      { channelName: this.name, chatId, senderId: chatId },
      text,
    );
  }

  // 【補足】以下の override 群は ChannelBase（packages/channels/base）のフックを上書きしている。
  // `override` キーワードは TS 4.3+ の機能で、Java の @Override と同様に基底側に同名メソッドがあることを保証する。
  // sendThreadMessage: スレッドへの返信。ルートが不明、または送信者が許可されなくなっていれば拒否。
  protected override async sendThreadMessage(
    chatId: string,
    threadId: string | undefined,
    text: string,
    sourceLabel?: string,
  ): Promise<void> {
    const route = this.route(chatId, threadId);
    if (!route || !this.gate.isAllowed(route.sender))
      throw new Error('Email reply target is unknown or no longer allowed.');
    await this.deliver(
      route.sender,
      this.formatAttributedText(text, sourceLabel),
      route,
    );
  }

  // 【補足】エージェントの最終応答を、元のメール（activeRoutes に登録された処理中メール）へ返信する。
  protected override async sendResponseMessage(
    chatId: string,
    text: string,
    sessionId: string,
    sourceLabel?: string,
  ): Promise<void> {
    const messageId = this.getResponseMessageId(sessionId);
    const route = messageId ? this.activeRoutes.get(messageId) : undefined;
    if (!route || route.sender !== chatId || !this.gate.isAllowed(route.sender))
      throw new Error('Email response has no accepted message context.');
    await this.deliver(
      route.sender,
      this.formatAttributedText(
        text,
        sourceLabel ?? this.getResponseSourceLabel(sessionId),
      ),
      route,
    );
  }

  // 【補足】バックグラウンドで完了したタスクの応答を、ルーター（router）に記録されたスレッドへ返信する。
  protected override async deliverBackgroundReply(
    chatId: string,
    text: string,
    sessionId: string,
    sourceLabel?: string,
  ): Promise<void> {
    const target = this.router.getTarget(sessionId);
    if (!target || target.channelName !== this.name || target.chatId !== chatId)
      throw new Error('Email background response has no accepted thread.');
    await this.sendThreadMessage(chatId, target.threadId, text, sourceLabel);
  }

  // 【補足】新しい受信ターンを開始してよいか（稼働中かつ異常停止していないこと）。
  protected override canStartInboundTurn(): boolean {
    return this.running && !this.poisoned;
  }

  // 【補足】プロアクティブ送信（ユーザーからのメールが無くてもエージェント側から送るメール。
  // スケジュールタスクの結果通知など）は proactiveRecipients が設定されている場合だけ有効。
  override supportsProactiveSend(): boolean {
    return this.settings.proactiveRecipients.length > 0;
  }

  // 【補足】プロアクティブ送信先として許可するか: 自チャンネル宛て・非グループ・正規化済みアドレス・
  // proactiveRecipients に明示されている・no-reply でない、かつスレッド指定時は既知のスレッドであること。
  // `!!x` は値を真偽値に変換するイディオム。
  protected override supportsProactiveTarget(target: SessionTarget): boolean {
    return (
      target.channelName === this.name &&
      !target.isGroup &&
      normalizeAddress(target.chatId) === target.chatId &&
      this.settings.proactiveRecipients.includes(target.chatId) &&
      !noReplyAddress(target.chatId) &&
      (!target.threadId ||
        (this.gate.isAllowed(target.chatId) &&
          !!this.route(target.chatId, target.threadId)))
    );
  }

  protected override async pushProactive(
    target: SessionTarget,
    text: string,
    sourceLabel?: string,
  ): Promise<void> {
    if (!this.supportsProactiveTarget(target))
      throw new Error(
        'Email proactive target is not configured or its thread is unknown.',
      );
    await this.deliver(
      target.chatId,
      this.formatAttributedText(text, sourceLabel),
      this.route(target.chatId, target.threadId),
    );
  }

  protected override async pushProactiveDelivery(
    target: SessionTarget,
    text: string,
  ): Promise<void> {
    try {
      await this.pushProactive(target, text);
    } catch {
      // A lost SMTP acknowledgment must not become a scheduler retry.
      // SMTP の受領応答が失われた場合に、スケジューラーによる再試行を引き起こしてはならない。
      // 【補足】'permanent' として返すことで、スケジューラー側が再送して二重送信するのを防ぐ。
      throw new ChannelProactiveDeliveryError(
        'permanent',
        'Email delivery failed or is uncertain; inspect channel state before retrying.',
      );
    }
  }

  // 【補足】SMTP で 1 通送信する中核処理。手順:
  // 1. 稼働中でなければ拒否、no-reply 宛ては黙って送らない、送信待ちが 64 件以上なら拒否。
  // 2. 新しい Message-ID を生成し、スレッドの ids に追加（相手がこのメールに返信したとき同じスレッドと判定するため）。
  //    route と保存済みの同一スレッドのルートが別オブジェクトなら両方を更新する（Set で同一なら 1 回）。
  // 3. outboundPending に記録して保存してから送信（送信中にクラッシュしたら再起動時に人が確認できる）。
  // 4. 送信: From 表示名に Qwen Code Agent、件名は "Re: " を重複させない、In-Reply-To / References でスレッド化。
  //    Auto-Submitted / X-Auto-Response-Suppress ヘッダーで相手側の自動応答（不在通知等）によるループを抑止し、
  //    X-Qwen-Code-Agent で自分の送ったメールを識別できるようにする（message.ts の acceptedHeaderSender が無視する）。
  // 5. 成功したら outboundPending から外して保存。失敗・不確実なら自動再試行せず fail() で停止。
  private async deliver(
    recipient: string,
    text: string,
    route?: ReplyRoute,
  ): Promise<void> {
    if (!this.running || this.poisoned || !this.smtp)
      throw new Error('Email channel is not available for delivery.');
    if (noReplyAddress(recipient)) return;
    if (!this.state || this.state.outboundPending.length >= 64)
      throw new Error('Email outbound capacity reached.');
    const messageId = `<${randomUUID()}@${this.settings.address.split('@')[1]}>`;
    if (route) {
      const saved = this.state?.routes.find(
        (entry) =>
          entry.sender === route.sender && entry.threadId === route.threadId,
      );
      for (const target of new Set([route, ...(saved ? [saved] : [])])) {
        target.ids = [
          target.ids[0],
          ...[...target.ids.slice(1), messageId].slice(-63),
        ];
      }
    }
    this.state.outboundPending.push(messageId);
    this.persist();
    try {
      await this.smtp.sendMail({
        from: {
          name: `Qwen Code Agent (${this.identity.displayName})`,
          address: this.settings.address,
        },
        to: recipient,
        envelope: { from: this.settings.address, to: [recipient] },
        subject: route
          ? `Re: ${route.subject.replace(/^Re:\s*/i, '')}`
          : 'Qwen Code Agent update',
        text,
        messageId,
        ...(route
          ? { inReplyTo: route.parent, references: route.references }
          : {}),
        headers: {
          'Auto-Submitted': 'auto-replied',
          'X-Qwen-Code-Agent': 'email-channel',
          'X-Auto-Response-Suppress': 'All',
        },
        disableFileAccess: true,
        disableUrlAccess: true,
      });
      if (this.running && !this.poisoned) {
        this.state.outboundPending = this.state.outboundPending.filter(
          (id) => id !== messageId,
        );
        this.persist();
      }
    } catch {
      this.fail(
        'Email SMTP delivery failed or is uncertain; no automatic retry. Inspect pending / outboundPending state before restarting.',
      );
      throw new Error('Email SMTP delivery failed or is uncertain.');
    }
  }

  // 【補足】回復不能な異常。poisoned にして理由を stderr に出し、チャンネルを停止する。
  private fail(message: string): void {
    this.poisoned = true;
    process.stderr.write(`${message}\n`);
    this.stop();
  }
  // 【補足】停止: running を落とし、ポーリング待機を中断し、IMAP/SMTP 接続を閉じる（ロックは解放しない）。
  private stop(): void {
    this.running = false;
    this.abort.abort();
    this.imap?.close();
    this.smtp?.close();
  }
  // 【補足】停止したうえでファイルロックを解放する（二重解放しないよう先に undefined にする）。
  private async release(): Promise<void> {
    this.stop();
    const release = this.releaseLock;
    this.releaseLock = undefined;
    await release?.();
  }
  // 【補足】外部からの切断要求。ループの終了を待ってからロックを解放する。
  async disconnect(): Promise<void> {
    this.stop();
    await this.loop;
    await this.release();
  }
  // 【補足】チャンネルが（エラー停止を含め）終了するまで待つ。packages/cli/src/commands/channel/disconnect-channels.ts が
  // disconnect() 後にこれで終了（ドレイン）を待つ。基底クラスの既定実装は即座に解決する。
  override async waitForDisconnect(): Promise<void> {
    await this.loop;
  }
}
