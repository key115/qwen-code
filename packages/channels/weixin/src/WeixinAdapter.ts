/**
 * WeChat channel adapter for Qwen Code.
 * Extends ChannelBase with WeChat iLink Bot API integration.
 *
 * 日本語
 * Qwen Code 用の WeChat（微信）チャネルアダプター。
 * ChannelBase を拡張し、WeChat iLink Bot API との連携を追加する。
 */

// 【補足】このファイルの役割: WeChat の個人チャットとエージェント（Qwen Code）を橋渡しするチャネル実装。
// - 受信: monitor.ts の startPollLoop() がロングポーリングで取得したメッセージを Envelope に変換し、
//   ChannelBase.prepareThenHandleInbound() に渡す（画像・ファイルは CDN からダウンロード・復号してから渡す）。
// - 送信: エージェントの応答テキストから [IMAGE: パス] マーカーを抜き出し、テキストは send.ts の sendText()、
//   画像は sendImage()（CDN アップロード経由）で送る。
// - 「入力中…」表示（typing indicator）を、ターン（1 回の応答生成）の間だけ定期的に送り直して維持する。
// 生成元: index.ts の plugin.createChannel()。plugin は packages/cli/src/commands/channel/channel-registry.ts
// から動的 import で読み込まれる。共通処理は packages/channels/base/src/ChannelBase.ts。

import { mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  ChannelBase,
  isTerminalTaskLifecycleType,
} from '@qwen-code/channel-base';
import type {
  ChannelConfig,
  ChannelBaseOptions,
  Envelope,
  ChannelAgentBridge,
  ChannelTaskLifecycleEvent,
} from '@qwen-code/channel-base';
import { loadAccount, DEFAULT_BASE_URL } from './accounts.js';
import { startPollLoop, getContextToken } from './monitor.js';
import type { CdnRef, FileCdnRef } from './monitor.js';
import {
  sendText,
  sendImage,
  detectImageMime,
  markdownToPlainText,
} from './send.js';
import { downloadAndDecrypt } from './media.js';
import { getConfig, sendTyping, WeixinApiError } from './api.js';
import { TypingStatus } from './types.js';

/** In-memory typing ticket cache: userId -> typingTicket （メモリ上の typing チケットキャッシュ: userId → typingTicket） */
// 【補足】typing_ticket は getConfig API で取得する「入力中表示を送るための許可証」。ユーザーごとに一度取れば
// 再利用できるため、モジュールスコープ（プロセス内で全インスタンス共有）の Map にキャッシュしている。
const typingTickets = new Map<string, string>();

/**
 * The iLink typing state expires shortly after it is set, so a long turn's
 * one-shot TYPING indicator dies mid-turn. Re-send TYPING on this cadence
 * while the turn is active — a sub-expiry refresh, mirroring the Telegram
 * adapter's 4s repeat against its ~5s expiry.
 *
 * 日本語
 * iLink の「入力中」状態は設定後すぐに失効するため、長いターンでは 1 回だけ送った TYPING 表示が
 * ターンの途中で消えてしまう。ターンが続いている間はこの間隔で TYPING を送り直す。失効前に更新する
 * 方式で、Telegram アダプターが約 5 秒の失効に対して 4 秒ごとに繰り返しているのと同じ考え方。
 */
const TYPING_KEEPALIVE_INTERVAL_MS = 4000;

/**
 * Backstop for a turn that never emits a terminal event (ChannelBase
 * documents turns whose finally "may settle long after — or never"). After
 * this long, the keepalive reaps itself and sends CANCEL, so a wedged chat
 * cannot be refreshed indefinitely.
 *
 * 日本語
 * 終了イベントを一切出さないターンに対する安全装置（backstop）。ChannelBase には、ターンの finally が
 * 「ずっと後で、あるいは永遠に完了しないこともある」と記載されている。この時間が経過すると keepalive は
 * 自ら停止して CANCEL を送るので、固まったチャットで入力中表示が無限に更新され続けることはない。
 */
export const TYPING_KEEPALIVE_MAX_MS = 10 * 60 * 1000;

/** Escape special regex characters in a string. （文字列中の正規表現の特殊文字をエスケープする） */
// 【補足】画像パスをそのまま RegExp に埋め込むと "." などがメタ文字として解釈されるため、
// sendProjectedMessage() でマーカーを除去する前にエスケープする。
function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 【補足】WeChat チャネル本体。ChannelBase（共通のセッション管理・コマンド処理・エージェント連携）を継承し、
// connect()/disconnect()/sendMessage() と各種フック（onPromptStart 等）を WeChat 向けに実装する。
// Java でいえば抽象クラスを extends して Template Method の穴を埋める構造。
export class WeixinChannel extends ChannelBase {
  // 【補足】ポーリングループ停止用の中断コントローラー（AbortController）。connect() で作り、disconnect() で abort する。
  private abortController: AbortController | null = null;
  // 【補足】chatId → (sessionId → ターン開始時刻ms)。同じチャットで複数セッションが同時に動く場合も、
  // 最後のセッションが終わるまで入力中表示を維持するための参照カウント的な管理。
  private activeTypingSessions = new Map<string, Map<string, number>>();
  // 【補足】chatId → keepalive 用 setInterval のハンドル。ReturnType<typeof setInterval> は
  // 「setInterval の戻り値の型」を取り出す TypeScript の型演算（Node とブラウザで型が違うため）。
  private typingKeepaliveIntervals = new Map<
    string,
    ReturnType<typeof setInterval>
  >();
  // 【補足】keepalive の TYPING 送信が通信中のチャット。同じチャットへのリクエストを重ねないために使う。
  private typingKeepaliveInFlight = new Set<string>();
  /**
   * Per-chat generation token; stale setTyping continuations bail out.
   * Entries are reclaimed only by `disconnect()` — deleting them in
   * `stopTyping` would restart the numbering and let a stale continuation
   * carrying the same generation match again.
   *
   * 日本語
   * チャットごとの世代番号（generation token）。古い setTyping の後続処理はこれを見て中断する。
   * エントリーは `disconnect()` でのみ回収する。`stopTyping` で削除すると番号が振り直しになり、
   * 同じ世代番号を持った古い後続処理が再び一致してしまうため。
   */
  private typingGenerations = new Map<string, number>();
  private baseUrl: string;
  private token: string = '';

  constructor(
    name: string,
    config: ChannelConfig,
    bridge: ChannelAgentBridge,
    options?: ChannelBaseOptions,
  ) {
    super(name, config, bridge, options);
    this.baseUrl =
      (config as ChannelConfig & { baseUrl?: string }).baseUrl ||
      DEFAULT_BASE_URL;
  }

  async connect(): Promise<void> {
    // Default channel instructions — always include image capability info
    const imageInstructions = [
      '',
      'If you created an image file (screenshot, chart, etc.), you can send it to the user by writing:',
      '[IMAGE: /absolute/path/to/file.png]',
      '',
      'The marker is stripped from text and the image is uploaded automatically.',
      '',
      'CRITICAL: Only use real file paths. Do NOT write [IMAGE: ...] with:',
      '- Example paths like /path/to/file or /tmp/cat.png',
      '- Placeholder symbols like ...',
      "- Paths that don't exist on disk",
    ].join('\n');

    if (!this.config.instructions) {
      this.config.instructions = [
        '## WeChat Channel',
        '',
        'You are a concise coding assistant responding via WeChat.',
        'Keep responses under 500 characters. Use plain text only.',
        '',
        'Users can also send you images.',
        imageInstructions,
      ].join('\n');
    } else if (!this.config.instructions.includes('[IMAGE:')) {
      // Use a local copy to avoid mutating this.config.instructions on reconnect.
      this.config.instructions =
        this.config.instructions + '\n' + imageInstructions;
    }
    const account = loadAccount();
    if (!account) {
      throw new Error(
        'WeChat account not configured. Run "qwen channel configure-weixin" first.',
      );
    }
    this.token = account.token;
    if (account.baseUrl) {
      this.baseUrl = account.baseUrl;
    }

    this.abortController = new AbortController();

    startPollLoop({
      baseUrl: this.baseUrl,
      token: this.token,
      onMessage: async (msg) => {
        const envelope: Envelope = {
          channelName: this.name,
          senderId: msg.fromUserId,
          senderName: msg.fromUserId,
          chatId: msg.fromUserId,
          text: msg.text,
          ...(msg.syntheticText ? { syntheticText: true as const } : {}),
          isGroup: false,
          isMentioned: false,
          isReplyToBot: false,
          referencedText: msg.refText,
        };

        this.handleInboundWithMedia(envelope, msg.image, msg.file).catch(
          (err) => {
            const errMsg =
              err instanceof Error ? err.message : JSON.stringify(err, null, 2);
            process.stderr.write(
              `[Weixin:${this.name}] Error handling message: ${errMsg}\n`,
            );
          },
        );
      },
      abortSignal: this.abortController.signal,
    }).catch((err) => {
      if (!this.abortController?.signal.aborted) {
        process.stderr.write(`[Weixin:${this.name}] Poll loop error: ${err}\n`);
      }
    });

    process.stderr.write(
      `[Weixin:${this.name}] Connected to WeChat (${this.baseUrl})\n`,
    );
  }

  protected override onPromptStart(chatId: string, sessionId: string): void {
    this.startTyping(chatId, sessionId);
  }

  protected override onPromptEnd(chatId: string, sessionId: string): void {
    this.stopTyping(chatId, sessionId);
  }

  protected override onTaskLifecycle(event: ChannelTaskLifecycleEvent): void {
    if (event.type === 'started') {
      this.startTyping(event.chatId, event.sessionId);
      return;
    }
    if (isTerminalTaskLifecycleType(event.type)) {
      this.stopTyping(event.chatId, event.sessionId);
    }
  }

  private async handleInboundWithMedia(
    envelope: Envelope,
    image?: CdnRef,
    file?: FileCdnRef,
  ): Promise<void> {
    await this.prepareThenHandleInbound(envelope, async () => {
      // Download image from CDN
      if (image) {
        try {
          const imageData = await downloadAndDecrypt(
            image.encryptQueryParam,
            image.aesKey,
          );
          envelope.imageBase64 = imageData.toString('base64');
          envelope.imageMimeType = detectImageMime(imageData);
        } catch (err) {
          process.stderr.write(
            `[Weixin:${this.name}] Failed to download image: ${err instanceof Error ? err.message : err}\n`,
          );
          const failureText = '(User sent an image but download failed)';
          envelope.text = envelope.syntheticText
            ? failureText
            : `${envelope.text}\n\n${failureText}`;
        }
      }

      // Download file from CDN, save to temp dir
      if (file) {
        try {
          const fileData = await downloadAndDecrypt(
            file.encryptQueryParam,
            file.aesKey,
          );
          const dir = join(tmpdir(), 'channel-files', randomUUID());
          mkdirSync(dir, { recursive: true });
          const filePath = join(
            dir,
            basename(file.fileName) || `file_${Date.now()}`,
          );
          writeFileSync(filePath, fileData);
          envelope.attachments = [
            {
              type: 'file',
              filePath,
              mimeType: 'application/octet-stream',
              fileName: file.fileName,
            },
          ];
        } catch (err) {
          process.stderr.write(
            `[Weixin:${this.name}] Failed to download file: ${err instanceof Error ? err.message : err}\n`,
          );
          envelope.text = `(User sent a file "${file.fileName}" but download failed)`;
        }
      }
    });
  }

  async sendMessage(chatId: string, text: string): Promise<void> {
    await this.sendProjectedMessage(chatId, text);
  }

  protected override async sendThreadMessage(
    chatId: string,
    _threadId: string | undefined,
    text: string,
    sourceLabel?: string,
  ): Promise<void> {
    await this.sendProjectedMessage(chatId, text, sourceLabel);
  }

  private async sendProjectedMessage(
    chatId: string,
    text: string,
    sourceLabel?: string,
  ): Promise<void> {
    const contextToken = getContextToken(chatId) || '';

    // Parse [IMAGE: /path/to/file.png] markers from text.
    // Strip code blocks first to avoid matching example syntax inside them.
    const textWithoutCode = text
      .replace(/```[\s\S]*?```/g, '')
      .replace(/`[^`]*`/g, '');

    // Extract image paths from code-free text.
    const imageRegex = /\[IMAGE:\s*([^\]]+)\]/gi;
    const parsedImages: string[] = [];
    for (const m of textWithoutCode.matchAll(imageRegex)) {
      const trimmed = m[1]?.trim();
      if (trimmed) parsedImages.push(trimmed);
    }

    // Only strip markers that were actually parsed (avoids silently
    // removing [IMAGE:] inside code blocks from the displayed text).
    let cleanedText = text;
    for (const path of parsedImages) {
      cleanedText = cleanedText.replace(
        new RegExp(`\\[IMAGE:\\s*${escapeRegex(path)}\\]`, 'gi'),
        '',
      );
    }

    // Clean up double blank lines left by removed markers
    cleanedText = cleanedText.replace(/\n{3,}/g, '\n\n').trim();

    const plainText = cleanedText ? markdownToPlainText(cleanedText) : '';
    const visibleText = plainText
      ? this.formatAttributedText(plainText, sourceLabel)
      : parsedImages.length > 0
        ? sourceLabel
        : undefined;

    // Send text first if non-empty
    if (visibleText) {
      await sendText({
        to: chatId,
        text: visibleText,
        baseUrl: this.baseUrl,
        token: this.token,
        contextToken,
      });
    }

    // Send images
    if (parsedImages.length) {
      const workspaceDirs = [this.config.cwd];

      for (const imagePath of parsedImages) {
        try {
          await sendImage({
            to: chatId,
            imagePath,
            baseUrl: this.baseUrl,
            token: this.token,
            contextToken,
            workspaceDirs,
          });
        } catch (err) {
          const status = err instanceof WeixinApiError ? err.status : 0;
          const ret = err instanceof WeixinApiError ? err.ret : undefined;
          const errcode =
            err instanceof WeixinApiError ? err.errcode : undefined;
          const msg = err instanceof Error ? err.message : String(err);
          process.stderr.write(
            `[Weixin:${this.name}] Failed to send image (status=${status} ret=${ret} errcode=${errcode}): ${msg}\n`,
          );
          try {
            await sendText({
              to: chatId,
              text: this.formatAttributedText(
                '图片发送失败，请稍后重试',
                sourceLabel,
              ),
              baseUrl: this.baseUrl,
              token: this.token,
              contextToken,
            });
          } catch (fallbackErr) {
            process.stderr.write(
              `[Weixin:${this.name}] Fallback text also failed: ${fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)}\n`,
            );
          }
        }
      }
    }
  }

  disconnect(): void {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    for (const interval of this.typingKeepaliveIntervals.values()) {
      clearInterval(interval);
    }
    this.typingKeepaliveIntervals.clear();
    this.typingKeepaliveInFlight.clear();
    this.typingGenerations.clear();
    this.activeTypingSessions.clear();
  }

  private startTyping(chatId: string, sessionId: string): void {
    const sessions =
      this.activeTypingSessions.get(chatId) ?? new Map<string, number>();
    if (sessions.has(sessionId)) return;
    const firstSession = sessions.size === 0;
    sessions.set(sessionId, Date.now());
    this.activeTypingSessions.set(chatId, sessions);
    if (!firstSession) return;

    const controller = this.abortController;
    const generation = (this.typingGenerations.get(chatId) ?? 0) + 1;
    this.typingGenerations.set(chatId, generation);
    void this.setTyping(chatId, true).then((started) => {
      // Disconnect (or reconnect) raced the request — don't fire a
      // post-disconnect setTyping(false).
      if (controller !== this.abortController || controller?.signal.aborted) {
        return;
      }
      // A successor turn (or stopTyping) already moved on — a stale result
      // must not touch the live turn's typing state. A late success still
      // re-set the server-side indicator after our CANCEL, so compensate —
      // but only while the chat is idle; if a successor turn is live
      // (activeTypingSessions re-added), an unconditional CANCEL here would
      // blank the successor's indicator mid-turn. A late failure is
      // harmless and must not delete live state.
      if (generation !== this.typingGenerations.get(chatId)) {
        if (started && !this.activeTypingSessions.has(chatId)) {
          void this.setTyping(chatId, false);
        }
        return;
      }
      if (started && !this.activeTypingSessions.has(chatId)) {
        void this.setTyping(chatId, false);
        return;
      }
      if (this.activeTypingSessions.has(chatId)) {
        this.startTypingKeepalive(chatId);
      }
    });
  }

  private stopTyping(chatId: string, sessionId: string): void {
    const sessions = this.activeTypingSessions.get(chatId);
    if (!sessions?.delete(sessionId)) return;
    if (sessions.size > 0) return;
    this.activeTypingSessions.delete(chatId);
    this.stopTypingChat(chatId);
  }

  private stopTypingChat(chatId: string): void {
    // Invalidate any in-flight initial TYPING of a previous turn.
    this.typingGenerations.set(
      chatId,
      (this.typingGenerations.get(chatId) ?? 0) + 1,
    );
    this.stopTypingKeepalive(chatId);
    void this.setTyping(chatId, false);
  }

  /**
   * Refreshes TYPING periodically while the chat stays in
   * active sessions, so the indicator survives long turns. Each tick expires
   * only sessions that exceeded the backstop; newer sessions in the same chat
   * keep ownership.
   */
  private startTypingKeepalive(chatId: string): void {
    if (this.typingKeepaliveIntervals.has(chatId)) return;
    this.typingKeepaliveIntervals.set(
      chatId,
      setInterval(() => {
        const sessions = this.activeTypingSessions.get(chatId);
        if (!sessions) {
          this.stopTypingKeepalive(chatId);
          return;
        }
        const now = Date.now();
        let expiredSessions = 0;
        for (const [sessionId, startedAt] of sessions) {
          if (now - startedAt >= TYPING_KEEPALIVE_MAX_MS) {
            sessions.delete(sessionId);
            expiredSessions++;
          }
        }
        if (expiredSessions > 0) {
          process.stderr.write(
            `[Weixin:${this.name}] Typing keepalive backstop (${TYPING_KEEPALIVE_MAX_MS}ms) elapsed for ${expiredSessions} session(s) in chat ${chatId}\n`,
          );
        }
        if (sessions.size === 0) {
          this.activeTypingSessions.delete(chatId);
          this.stopTypingChat(chatId);
          return;
        }
        // Don't overlap keepalive requests for the same chat.
        if (this.typingKeepaliveInFlight.has(chatId)) return;
        this.typingKeepaliveInFlight.add(chatId);
        void this.setTyping(chatId, true).finally(() => {
          this.typingKeepaliveInFlight.delete(chatId);
        });
      }, TYPING_KEEPALIVE_INTERVAL_MS),
    );
  }

  private stopTypingKeepalive(chatId: string): void {
    const interval = this.typingKeepaliveIntervals.get(chatId);
    if (interval === undefined) return;
    clearInterval(interval);
    this.typingKeepaliveIntervals.delete(chatId);
    // A refresh in flight from the ending turn would otherwise keep the flag
    // set until it settles (up to the post() timeout), and every keepalive
    // tick of the successor turn would early-return on the dedup check —
    // leaving the new indicator unrefreshed across the turn boundary. The
    // stale request's own `.finally` delete is then a harmless no-op.
    this.typingKeepaliveInFlight.delete(chatId);
  }

  override onSessionDied(sessionId: string): void {
    for (const [chatId, sessions] of this.activeTypingSessions) {
      if (sessions.has(sessionId)) {
        this.stopTyping(chatId, sessionId);
      }
    }
    super.onSessionDied(sessionId);
  }

  private async setTyping(userId: string, typing: boolean): Promise<boolean> {
    try {
      let ticket = typingTickets.get(userId);
      if (!ticket) {
        const contextToken = getContextToken(userId);
        const config = await getConfig(
          this.baseUrl,
          this.token,
          userId,
          contextToken,
        );
        if (config.typing_ticket) {
          ticket = config.typing_ticket;
          typingTickets.set(userId, ticket);
        }
      }
      if (!ticket) return false;

      await sendTyping(this.baseUrl, this.token, {
        ilink_user_id: userId,
        typing_ticket: ticket,
        status: typing ? TypingStatus.TYPING : TypingStatus.CANCEL,
      });
      return true;
    } catch {
      // Typing is best-effort — don't fail the message flow
      return false;
    }
  }
}
