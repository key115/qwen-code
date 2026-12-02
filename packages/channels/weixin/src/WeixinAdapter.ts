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
    // 【補足】設定ファイルの baseUrl を優先し、無ければ既定の iLink エンドポイントを使う。
    // ただし connect() でログイン時に保存された baseUrl があればそちらで上書きされる（index.ts のコメント参照）。
    this.baseUrl =
      (config as ChannelConfig & { baseUrl?: string }).baseUrl ||
      DEFAULT_BASE_URL;
  }

  // 【補足】チャネル起動処理。手順:
  //   1. エージェントへのチャネル用指示（instructions: システムプロンプトに追加される文面）を整える
  //   2. accounts.ts からログイン済みアカウント（トークン）を読み込む。未設定ならエラー
  //   3. startPollLoop() を「await せずに」起動し、バックグラウンドで受信し続ける
  async connect(): Promise<void> {
    // Default channel instructions — always include image capability info
    // （既定のチャネル指示。画像送信機能の説明は常に含める）
    // 【補足】LLM が [IMAGE: /絶対パス] と書けば画像として送られる、というルールをプロンプトで教えている。
    // 存在しないパスを書かせないよう、例示パスやプレースホルダーの使用を明示的に禁じている。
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
      // 再接続時に this.config.instructions を書き換えないよう、ローカルコピーを使う。
      // 【注意: 実装との差異】実際にはローカルコピーを使わず this.config.instructions に直接追記している。
      // ただし '[IMAGE:' を含むかどうかを先に確認しているので、再接続しても二重に追記はされない。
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

    // 【補足】startPollLoop() は abort されるまで終わらない Promise を返す。ここでは await せず、
    // .catch() だけ付けて「投げっぱなし」にする（connect() 自体はすぐ戻る）。
    startPollLoop({
      baseUrl: this.baseUrl,
      token: this.token,
      onMessage: async (msg) => {
        // 【補足】WeChat の受信メッセージを、全チャネル共通の Envelope 形式に変換する。
        // iLink Bot は 1 対 1 チャットのみなので chatId = 送信者 ID、isGroup は常に false。
        // `...(cond ? {...} : {})` は条件付きでプロパティを追加するスプレッド構文のイディオム。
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

        // 【補足】ここも await しない。1 件の処理（エージェント応答待ち）でポーリングループを止めないため。
        // そのため monitor.ts はこのコールバックが戻った時点でカーソルを保存する（処理完了は待たない）。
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
      // 【補足】disconnect() による意図的な停止ではエラーを出さない。
      if (!this.abortController?.signal.aborted) {
        process.stderr.write(`[Weixin:${this.name}] Poll loop error: ${err}\n`);
      }
    });

    process.stderr.write(
      `[Weixin:${this.name}] Connected to WeChat (${this.baseUrl})\n`,
    );
  }

  // 【補足】以下 3 つは ChannelBase のフック。プロンプト（ターン）の開始・終了や、バックグラウンドタスクの
  // 開始・終了（isTerminalTaskLifecycleType で完了/失敗/中止などの終端状態を判定）に合わせて
  // 入力中表示を開始・停止する。`override` は親メソッドの上書きを明示する TypeScript のキーワード（Java の @Override 相当）。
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

  // 【補足】受信メッセージに画像・ファイルが付いていれば、CDN からダウンロード・復号してから
  // エージェントに渡す。ChannelBase.prepareThenHandleInbound() は、事前チェック（許可ユーザーか等）を
  // 通過した後にだけ prepare コールバック（このダウンロード処理）を実行する。
  // ダウンロード失敗時は例外にせず、本文に「失敗した」旨を書き足してエージェントに伝える。
  private async handleInboundWithMedia(
    envelope: Envelope,
    image?: CdnRef,
    file?: FileCdnRef,
  ): Promise<void> {
    await this.prepareThenHandleInbound(envelope, async () => {
      // Download image from CDN
      // CDN から画像をダウンロードする
      // 【補足】画像は Base64 にして Envelope に載せ、マルチモーダル入力として LLM に渡される。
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
          // 【補足】本文が monitor.ts で合成した "(image)" の場合は置き換え、ユーザーが書いた本文なら後ろに追記する。
          envelope.text = envelope.syntheticText
            ? failureText
            : `${envelope.text}\n\n${failureText}`;
        }
      }

      // Download file from CDN, save to temp dir
      // CDN からファイルをダウンロードし、一時ディレクトリに保存する
      // 【補足】ファイルは本文に埋め込めないので、OS の一時ディレクトリ配下にランダムな UUID のディレクトリを
      // 作って保存し、そのパスを attachments としてエージェントに渡す（エージェントはツールで読める）。
      // basename() でファイル名からディレクトリ部分を除き、"../" 等によるパストラバーサルを防いでいる。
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

  // 【補足】ChannelBase が応答をユーザーへ送るときに呼ぶ送信口。WeChat にはスレッドがないため、
  // sendThreadMessage() も threadId を無視して同じ sendProjectedMessage() に流す。
  // sourceLabel は「どのセッション/タスクからの応答か」を示すラベルで、本文の先頭に付与される。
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
    // 【補足】context_token は、そのユーザーから最後に受信したメッセージに付いていたトークン（monitor.ts でキャッシュ）。
    // 返信時に添える必要がある。プロセス再起動直後などで未受信なら空文字で送る。
    const contextToken = getContextToken(chatId) || '';

    // Parse [IMAGE: /path/to/file.png] markers from text.
    // Strip code blocks first to avoid matching example syntax inside them.
    //
    // 日本語
    // テキストから [IMAGE: /path/to/file.png] マーカーを解析する。
    // コードブロック内の例示用の記法に一致しないよう、先にコードブロックを取り除く。
    const textWithoutCode = text
      .replace(/```[\s\S]*?```/g, '')
      .replace(/`[^`]*`/g, '');

    // Extract image paths from code-free text.
    // コードを除いたテキストから画像パスを抽出する。
    const imageRegex = /\[IMAGE:\s*([^\]]+)\]/gi;
    const parsedImages: string[] = [];
    for (const m of textWithoutCode.matchAll(imageRegex)) {
      const trimmed = m[1]?.trim();
      if (trimmed) parsedImages.push(trimmed);
    }

    // Only strip markers that were actually parsed (avoids silently
    // removing [IMAGE:] inside code blocks from the displayed text).
    //
    // 日本語
    // 実際に解析できたマーカーだけを取り除く（コードブロック内の [IMAGE:] が表示テキストから
    // 黙って消えてしまうのを避けるため）。
    let cleanedText = text;
    for (const path of parsedImages) {
      cleanedText = cleanedText.replace(
        new RegExp(`\\[IMAGE:\\s*${escapeRegex(path)}\\]`, 'gi'),
        '',
      );
    }

    // Clean up double blank lines left by removed markers
    // マーカー除去で残った連続空行を整理する
    cleanedText = cleanedText.replace(/\n{3,}/g, '\n\n').trim();

    // 【補足】WeChat は Markdown を表示できないのでプレーンテキストに変換する。
    // 本文が空で画像だけの場合でも、sourceLabel があればラベルだけをテキストとして送る（どこからの画像か分かるように）。

    const plainText = cleanedText ? markdownToPlainText(cleanedText) : '';
    const visibleText = plainText
      ? this.formatAttributedText(plainText, sourceLabel)
      : parsedImages.length > 0
        ? sourceLabel
        : undefined;

    // Send text first if non-empty
    // 空でなければ先にテキストを送る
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
    // 画像を送る
    // 【補足】画像は 1 枚ずつ順番に送る。読み取りを許可するのは一時ディレクトリとチャネルの作業ディレクトリ（cwd）
    // のみ（send.ts の validateImagePath() で検証）。失敗したら中国語の「画像送信に失敗しました。後でもう一度
    // お試しください」をテキストで送り、それも失敗したらログだけ残して次の画像に進む。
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

  // 【補足】停止処理。ポーリングループを abort し、入力中表示関連のタイマーと状態をすべて破棄する。
  // typingGenerations もここでだけクリアする（上のフィールドの JSDoc 参照）。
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

  // 【補足】入力中表示を開始する。手順:
  //   1. chatId のアクティブセッション集合に sessionId を登録（登録済みなら何もしない）
  //   2. そのチャットで最初のセッションのときだけ、世代番号を進めて TYPING を 1 回送る
  //   3. 送信結果（非同期）が返った時点で状況が変わっていないか確認し、問題なければ keepalive を開始する
  // `void promise.then(...)` は「Promise を意図的に待たない」ことを lint に示す書き方。
  private startTyping(chatId: string, sessionId: string): void {
    const sessions =
      this.activeTypingSessions.get(chatId) ?? new Map<string, number>();
    if (sessions.has(sessionId)) return;
    const firstSession = sessions.size === 0;
    sessions.set(sessionId, Date.now());
    this.activeTypingSessions.set(chatId, sessions);
    if (!firstSession) return;

    // 【補足】送信時点の AbortController と世代番号を控えておき、結果が返ったときに比較する（競合検出）。
    const controller = this.abortController;
    const generation = (this.typingGenerations.get(chatId) ?? 0) + 1;
    this.typingGenerations.set(chatId, generation);
    void this.setTyping(chatId, true).then((started) => {
      // Disconnect (or reconnect) raced the request — don't fire a
      // post-disconnect setTyping(false).
      // 切断（または再接続）がリクエストと競合した。切断後に setTyping(false) を送らない。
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
      //
      // 日本語
      // 後続のターン（または stopTyping）がすでに先へ進んでいる。古い結果は現在のターンの入力中状態に
      // 触れてはならない。ただし遅れて成功した場合は、こちらの CANCEL の後にサーバー側の表示を再び
      // 点けてしまっているので打ち消す必要がある。それもチャットが待機中の場合に限る。後続ターンが
      // 動いている（activeTypingSessions に再登録されている）ときに無条件で CANCEL すると、後続ターンの
      // 表示をターンの途中で消してしまう。遅れて失敗した場合は無害なので、現在の状態を消してはならない。
      if (generation !== this.typingGenerations.get(chatId)) {
        if (started && !this.activeTypingSessions.has(chatId)) {
          void this.setTyping(chatId, false);
        }
        return;
      }
      // 【補足】世代は同じだが、TYPING 送信中にターンが終わって（stopTyping が世代を進める前に）
      // セッションが消えたケース。表示が残らないよう CANCEL する。
      if (started && !this.activeTypingSessions.has(chatId)) {
        void this.setTyping(chatId, false);
        return;
      }
      if (this.activeTypingSessions.has(chatId)) {
        this.startTypingKeepalive(chatId);
      }
    });
  }

  // 【補足】セッション 1 つ分の入力中表示を終える。同じチャットに他のセッションが残っていれば表示は維持し、
  // 最後の 1 つが終わったときだけ stopTypingChat() で実際に CANCEL を送る。
  // `sessions?.delete(...)` はオプショナルチェーン: sessions が undefined なら undefined（falsy）になる。
  private stopTyping(chatId: string, sessionId: string): void {
    const sessions = this.activeTypingSessions.get(chatId);
    if (!sessions?.delete(sessionId)) return;
    if (sessions.size > 0) return;
    this.activeTypingSessions.delete(chatId);
    this.stopTypingChat(chatId);
  }

  private stopTypingChat(chatId: string): void {
    // Invalidate any in-flight initial TYPING of a previous turn.
    // 前のターンで送信中の最初の TYPING があれば無効化する（世代番号を進める）。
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
   *
   * 日本語
   * チャットにアクティブなセッションが残っている間、TYPING を定期的に送り直し、長いターンでも
   * 表示が消えないようにする。各ティックでは安全装置の上限時間を超えたセッションだけを期限切れにし、
   * 同じチャットのより新しいセッションは引き続き表示を保持する。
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
        // 同じチャットへの keepalive リクエストを重複させない。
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
    //
    // 日本語
    // 終わりかけのターンから送信中のリフレッシュがあると、それが完了する（最大で post() のタイムアウト）
    // までフラグが立ったままになり、後続ターンの keepalive ティックがすべて重複チェックで早期 return して、
    // ターンの境目をまたいで新しい表示が更新されなくなる。ここで消しておけば、古いリクエスト自身の
    // `.finally` での削除は害のない空振りになる。
    this.typingKeepaliveInFlight.delete(chatId);
  }

  // 【補足】エージェントのセッションが異常終了したとき（ChannelBase から呼ばれる）、そのセッションが
  // 保持していた入力中表示を全チャットから外してから、親クラスの後始末を呼ぶ。
  override onSessionDied(sessionId: string): void {
    for (const [chatId, sessions] of this.activeTypingSessions) {
      if (sessions.has(sessionId)) {
        this.stopTyping(chatId, sessionId);
      }
    }
    super.onSessionDied(sessionId);
  }

  // 【補足】入力中表示の ON/OFF を iLink API に送る。typing_ticket が未取得なら getConfig で取得してキャッシュする。
  // 戻り値: 送信できたら true、チケットが無い・エラーなら false（呼び出し元の競合判定に使う）。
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
      // 入力中表示はベストエフォート。メッセージ処理全体を失敗させない
      return false;
    }
  }
}
