/**
 * Long-polling loop: getUpdates -> callback.
 * Platform-agnostic: the onMessage callback handles delivery.
 *
 * 日本語
 * ロングポーリング（long-polling）ループ: getUpdates → コールバック。
 * プラットフォーム非依存: 配信処理は onMessage コールバックが担う。
 */

// 【補足】このファイルの役割: WeChat からの受信を担当する。
// - startPollLoop(): WeixinAdapter.ts の connect() から起動され、abort されるまで getUpdates を繰り返す。
//   サーバーは新着が来るか時間切れになるまで応答を保留する（ロングポーリング）ので、ビジーループにはならない。
// - processMessage(): 生の WeixinMessage からテキスト・画像/ファイルの CDN 参照・引用元テキストを取り出し、
//   ParsedMessage に変換して onMessage に渡す。
// - 受信位置（カーソル）を状態ディレクトリの cursor.txt に保存し、再起動後も続きから受信する。
// - 返信に必要な context_token をユーザーごとにメモリ上へキャッシュし、getContextToken() で提供する。

import { getUpdates } from './api.js';
import { MessageType, MessageItemType } from './types.js';
import type { WeixinMessage } from './types.js';
import { getStateDir } from './accounts.js';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** In-memory context token cache: userId -> contextToken （メモリ上の context token キャッシュ: userId → contextToken） */
// 【補足】永続化していないので、プロセス再起動後はそのユーザーから新たにメッセージが届くまで空になる。
const contextTokens = new Map<string, string>();

// 【補足】WeixinAdapter.ts の sendProjectedMessage()（返信時）と setTyping()（getConfig 時）から呼ばれる。
export function getContextToken(userId: string): string | undefined {
  return contextTokens.get(userId);
}

// 【補足】ポーリングカーソル（get_updates_buf）の読み書き。サーバー発行の不透明な文字列で、
// 次回の getUpdates に渡すと「その続き」から受信できる。初回は空文字。
function cursorPath(): string {
  return join(getStateDir(), 'cursor.txt');
}

function loadCursor(): string {
  const p = cursorPath();
  if (existsSync(p)) return readFileSync(p, 'utf-8').trim();
  return '';
}

function saveCursor(cursor: string): void {
  writeFileSync(cursorPath(), cursor, 'utf-8');
}

// 【補足】CDN 上の暗号化メディアを後でダウンロードするための参照情報（URL パラメータと AES 鍵）。
// 受信時点ではダウンロードせず、WeixinAdapter.ts の handleInboundWithMedia() で必要になってから取得する。
export interface CdnRef {
  encryptQueryParam: string;
  aesKey: string;
}

export interface FileCdnRef extends CdnRef {
  fileName: string;
}

// 【補足】WeixinAdapter に渡す、プラットフォーム固有の形式を取り除いた受信メッセージ。
export interface ParsedMessage {
  fromUserId: string;
  messageId: string;
  text: string;
  /** CDN reference for deferred image download. （遅延ダウンロード用の画像の CDN 参照） */
  image?: CdnRef;
  /** CDN reference for deferred file download. （遅延ダウンロード用のファイルの CDN 参照） */
  file?: FileCdnRef;
  /** Text of the referenced (replied-to) message. （引用（返信先）メッセージのテキスト） */
  refText?: string;
  /**
   * `text` is the placeholder this module synthesized for a caption-less
   * image or file, not something the user typed.
   *
   * 日本語
   * `text` が、説明文のない画像やファイルのためにこのモジュールが合成したプレースホルダーであり、
   * ユーザーが入力したものではないことを示す。
   * 【補足】型が `true` のみ（リテラル型）なので、値は true か未定義のどちらか。
   */
  syntheticText?: true;
}

export type OnMessageCallback = (msg: ParsedMessage) => Promise<void>;

// 【補足】受信ループ本体。終了条件は abortSignal の中断のみ（WeixinAdapter.disconnect() で発生）。
// エラー処理:
//   - errcode -14（セッション期限切れ）: 30 秒待って再試行（再ログインされるまで繰り返す）
//   - その他のエラー: 2 秒待って再試行。3 回連続で失敗したら 30 秒待機してカウンタをリセット
// 【注意】これらの待機（setTimeout）は abortSignal を見ていないので、待機中に disconnect() されると
// 最大 30 秒後にループ先頭の判定で終了する。
export async function startPollLoop(params: {
  baseUrl: string;
  token: string;
  onMessage: OnMessageCallback;
  abortSignal: AbortSignal;
}): Promise<void> {
  const { baseUrl, token, onMessage, abortSignal } = params;

  let cursor = loadCursor();
  let consecutiveErrors = 0;
  let pollTimeoutMs = 40000;

  process.stderr.write('[weixin] Starting message poll loop...\n');

  while (!abortSignal.aborted) {
    try {
      const resp = await getUpdates(
        baseUrl,
        token,
        cursor,
        pollTimeoutMs,
        abortSignal,
      );

      if (resp.errcode === -14) {
        process.stderr.write(
          '[weixin] Session expired (errcode -14). Pausing 30s...\n',
        );
        await new Promise((r) => setTimeout(r, 30000));
        continue;
      }

      if (resp.ret !== 0 && resp.ret !== undefined) {
        throw new Error(
          `getUpdates error: ret=${resp.ret} errcode=${resp.errcode} ${resp.errmsg}`,
        );
      }

      consecutiveErrors = 0;

      // Respect server-suggested poll timeout
      // サーバーが提案するポーリングのタイムアウトに従う
      // 【補足】サーバー側の保留時間より先にクライアント側で切断しないよう、5 秒の余裕を足す。
      if (resp.longpolling_timeout_ms && resp.longpolling_timeout_ms > 0) {
        pollTimeoutMs = resp.longpolling_timeout_ms + 5000; // add buffer for network （ネットワーク分の余裕を足す）
      }

      if (resp.msgs && resp.msgs.length > 0) {
        for (const msg of resp.msgs) {
          await processMessage(msg, onMessage);
        }
      }

      // Persist cursor after messages are processed to avoid losing messages on crash
      // クラッシュ時にメッセージを失わないよう、メッセージ処理の後でカーソルを保存する
      // 【注意: 実装との差異】WeixinAdapter.ts の onMessage は handleInboundWithMedia() を await せずに戻るので、
      // ここでの「処理後」は「アダプターへ引き渡した後」の意味になる。エージェントの処理途中でクラッシュした
      // メッセージは、カーソルが進んでいるため再受信されない。
      if (resp.get_updates_buf) {
        cursor = resp.get_updates_buf;
        saveCursor(cursor);
      }
    } catch (err: unknown) {
      // 【補足】停止要求による失敗はエラーとして数えず、ループを抜ける。
      if (abortSignal.aborted) break;

      consecutiveErrors++;
      process.stderr.write(
        `[weixin] Poll error (${consecutiveErrors}): ${err instanceof Error ? err.message : err}\n`,
      );

      if (consecutiveErrors >= 3) {
        process.stderr.write(
          '[weixin] Too many consecutive errors, backing off 30s...\n',
        );
        await new Promise((r) => setTimeout(r, 30000));
        consecutiveErrors = 0;
      } else {
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  }

  process.stderr.write('[weixin] Poll loop stopped.\n');
}

// 【補足】受信メッセージ 1 件の変換。ユーザー発のメッセージ（Bot 自身の発言を除く）だけを対象とする。
// item_list は 1 メッセージ内の複数の要素（テキスト・画像・ファイル・引用など）の配列。
// テキストは改行で連結し、画像・ファイルは最後に見つかったもの 1 つだけを採用する。
// 音声（VOICE）や動画（VIDEO）は現状扱わない。
async function processMessage(
  msg: WeixinMessage,
  onMessage: OnMessageCallback,
): Promise<void> {
  if (msg.message_type !== MessageType.USER) return;

  const fromUserId = msg.from_user_id;
  if (!fromUserId) return;

  // Cache context token (required for replies)
  // context token をキャッシュする（返信に必要）
  if (msg.context_token) {
    contextTokens.set(fromUserId, msg.context_token);
  }

  // Extract text, image, file CDN references, and referenced message
  // テキスト、画像・ファイルの CDN 参照、引用メッセージを抽出する
  let textContent = '';
  let image: CdnRef | undefined;
  let file: FileCdnRef | undefined;
  let refText: string | undefined;

  if (msg.item_list) {
    for (const item of msg.item_list) {
      if (item.type === MessageItemType.TEXT && item.text_item?.text) {
        textContent += (textContent ? '\n' : '') + item.text_item.text;
      }

      // Extract referenced message text
      // 引用メッセージのテキストを抽出する（テキストが無ければタイトルで代用）
      if (item.ref_msg) {
        const refItem = item.ref_msg.message_item;
        if (refItem?.text_item?.text) {
          refText = refItem.text_item.text;
        } else if (item.ref_msg.title) {
          refText = item.ref_msg.title;
        }
      }

      if (item.type === MessageItemType.IMAGE && item.image_item) {
        const media = item.image_item.media;
        if (media?.encrypt_query_param && media.aes_key) {
          image = {
            encryptQueryParam: media.encrypt_query_param,
            aesKey: media.aes_key,
          };
        }
      } else if (item.type === MessageItemType.FILE && item.file_item) {
        const media = item.file_item.media;
        if (media?.encrypt_query_param && media.aes_key) {
          file = {
            encryptQueryParam: media.encrypt_query_param,
            aesKey: media.aes_key,
            fileName: item.file_item.file_name || `file_${Date.now()}`,
          };
        }
      }
    }
  }

  // Need either text, image, or file to proceed
  // 処理を続けるにはテキスト・画像・ファイルのいずれかが必要
  if (!textContent && !image && !file) return;

  // 【補足】本文が無い場合は "(file: 名前)" や "(image)" を合成し、syntheticText: true を付けて渡す。

  await onMessage({
    fromUserId,
    messageId: String(msg.message_id || ''),
    text: textContent || (file ? `(file: ${file.fileName})` : '(image)'),
    ...(textContent ? {} : { syntheticText: true as const }),
    image,
    file,
    refText,
  });
}
