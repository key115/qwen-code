/**
 * QQ Bot channel adapter for Qwen Code.
 *
 * Connects QQ Bot via official QQ Bot WebSocket API.
 * Extends ChannelBase for streaming, access control, and session routing.
 * Supports QR code login, credential persistence, C2C and group chat.
 *
 * Cross-server context continuation: persists SessionRouter mappings and
 * QQ-specific routing state (chatTypeMap, replyMsgId, msgSeqMap) to disk,
 * restoring them on reconnect so conversations survive daemon restarts.
 *
 * 日本語
 * Qwen Code 用の QQ Bot チャネルアダプター。
 *
 * QQ Bot 公式の WebSocket API 経由で QQ Bot に接続する。
 * ChannelBase を継承し、ストリーミング・アクセス制御・セッションルーティングを利用する。
 * QR コードログイン、認証情報の永続化、C2C（1 対 1 チャット）とグループチャットに対応する。
 *
 * サーバーをまたいだ文脈の継続: SessionRouter のマッピングと QQ 固有のルーティング状態
 * （chatTypeMap, replyMsgId, msgSeqMap）をディスクに永続化し、再接続時に復元する。
 * これによりデーモン（常駐プロセス）が再起動しても会話が途切れない。
 *
 * @see https://bot.q.qq.com/wiki/develop/api-v2/
 */
// 【補足】このファイルの役割: QQ（中国のメッセンジャー）の公式 Bot API と Qwen Code の
// エージェントをつなぐチャネル実装（QQChannel クラス）。主な仕事は次の 4 つ。
//   1. WebSocket ゲートウェイへの接続・ハートビート・再接続（resume）とイベント受信
//   2. 受信メッセージ（C2C / グループ / 添付ファイル）を Envelope に変換して ChannelBase に渡す
//   3. エージェントの応答をストリーミングで分割送信し、QQ の受動返信（msg_id 付き）と
//      能動送信（msg_id なし）、msg_seq、レート制限、リトライを扱う
//   4. ルーティング状態のディスク永続化（デーモン再起動後も会話を継続するため）
// 公開エントリは packages/channels/qqbot/src/index.ts の plugin（channelType: 'qq'）で、
// その plugin.createChannel() が new QQChannel(...) し、packages/cli/src/commands/channel/runtime.ts の
// createChannel() 経由で起動側が connect() を呼ぶ。
// HTTP API 呼び出しは ./api.ts、添付処理は ./media.ts、ログインは ./login.ts、
// モデルに公開するツールは ./moderation-tools.ts / ./file-tools.ts にある。
// テストは同ディレクトリの stream.test.ts / send.test.ts / cron.test.ts / persistence.test.ts 等。

import {
  ChannelBase,
  ChannelProactiveDeliveryError,
  SessionRouter,
  getGlobalQwenDir,
  sanitizeSenderName,
  sanitizePromptText,
  sanitizeLogText,
  singleScopeRoutingKey,
  truncateCodePoints,
  truncateUtf16Units,
  unwrapMessageRoutingKey,
} from '@qwen-code/channel-base';
import type {
  Attachment,
  ChannelConfig,
  ChannelBaseOptions,
  ChannelAgentBridge,
  ChannelOutputSegmentContext,
  Envelope,
  ToolCallEvent,
  SessionTarget,
} from '@qwen-code/channel-base';
import WebSocket from 'ws';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  unlinkSync,
} from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpCode, Intent } from './types.js';
import type {
  QQChannelConfig,
  QQMessageAttachment,
  QQMessageEvent,
  QQGroupMessageEvent,
  GroupAddRobotEvent,
  GroupDelRobotEvent,
  GroupMsgToggleEvent,
} from './types.js';
import {
  QQ_FILE_MAX_BYTES,
  QQ_IMAGE_MAX_BYTES,
  QQ_MAX_ATTACHMENTS,
  QQ_VIDEO_MAX_BYTES,
  QQ_VOICE_MAX_BYTES,
  classifyQQAttachment,
  downloadQQAttachment,
} from './media.js';
import {
  getCredsFilePath,
  loadCredentials,
  saveCredentials,
} from './accounts.js';
import { qrCodeLogin } from './login.js';
import {
  QQ_FILE_TYPE,
  QQRichMediaError,
  fetchAccessToken,
  fetchGatewayUrl,
  getApiBase,
  parseQQErrorCode,
  requestQQApi,
  sendQQMessage,
  uploadQQRichMedia,
} from './api.js';
import type { QQApiMethod, QQRichMediaScope } from './api.js';
import {
  buildModerationTools,
  type ModerationApiResult,
} from './moderation-tools.js';
import {
  QQ_MEDIA_TOOL_NAMES,
  buildFileTools,
  type QQMediaKind,
} from './file-tools.js';

/** QQ Bot OPENID format: exactly 32 uppercase hex chars (bot and sender OPENIDs). */
// QQ Bot の OPENID 形式: ちょうど 32 文字の大文字 16 進数（Bot と送信者の OPENID の両方）。
// 【補足】正規表現には i フラグが付いているので、実際には小文字も受け付ける。
const QQ_OPENID_RE = /^[A-F0-9]{32}$/i;

/**
 * Marks a forwarded bot's message as machine-authored: `[bot] ` goes into the
 * self-prefixed sender line, and the same word rides on the envelope
 * (`senderTag`) so ChannelBase renders it on the paths where it owns the
 * prefix (message routes, DM without a prefix). One definition, both carriers.
 *
 * 日本語
 * 転送された Bot のメッセージを「機械が書いたもの」として印付けする。`[bot] ` は
 * 送信者名を自前で付けた行の先頭に入り、同じ語がエンベロープ（`senderTag`）にも載るので、
 * ChannelBase が接頭辞を自分で付ける経路（メッセージルート、接頭辞なしの DM）でも表示される。
 * 定義は 1 つで、2 つの運び手（行の接頭辞と senderTag）が共有する。
 */
const QQ_BOT_SENDER_TAG = 'bot';
const QQ_BOT_TAG = `[${QQ_BOT_SENDER_TAG}] `;

/**
 * The two prompt lines that tell the model what `[bot]` means and how to stop
 * replying. One definition: the default prompt embeds them, and an operator's
 * own `instructions` gets them appended (connect() re-runs, so the append is
 * idempotent per line).
 *
 * 日本語
 * `[bot]` の意味と、返信をやめる方法をモデルに伝える 2 行のプロンプト文。定義は 1 か所:
 * 既定のプロンプトはこれを埋め込み、運用者が独自の `instructions` を設定した場合は
 * 末尾に追記される（connect() は再実行されるので、追記は 1 行ずつ冪等に行う）。
 * 【補足】文字列は中国語で、それぞれ「接頭辞 [bot] は別の Bot からのメッセージ（人間ではない）。
 * 返信するかは自分で判断せよ」「返信したくなければ <noreply> とだけ出力すれば送信されない」の意。
 */
const FORWARD_BOT_INSTRUCTION =
  '消息前缀 [bot] 表示该消息来自另一个机器人（不是人类成员）；是否回复由你自主判断。';
const NOREPLY_INSTRUCTION = '不想回复时只输出 <noreply> 即可，消息不会发出。';

// 【補足】配信失敗の分類コード。TypeScript の文字列リテラルのユニオン型（union type）で、
// Java の enum に近いが実体はただの文字列。
//   RATE_LIMITED: レート制限 / RETRY_EXHAUSTED: リトライ上限到達 /
//   FALLBACK_FAILED: 代替経路（能動送信など）も失敗 / ACTIVE_MSG_DISABLED: 能動送信が無効化されている
export type DeliveryErrorCode =
  | 'RATE_LIMITED'
  | 'RETRY_EXHAUSTED'
  | 'FALLBACK_FAILED'
  | 'ACTIVE_MSG_DISABLED';

// 【補足】配信失敗を表す例外。constructor の `readonly code` はパラメータプロパティで、
// 引数宣言と同時にフィールドを定義・代入する TypeScript の省略記法。
export class DeliveryError extends Error {
  constructor(
    readonly code: DeliveryErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'DeliveryError';
  }
}

/**
 * Delivery failures no retry can fix. The single definition of the permanent
 * set: every send/flush site and the proactive arm classify with it, so a code
 * added or renamed here changes all of them together.
 *
 * 日本語
 * どのリトライでも直らない配信失敗。「恒久的（permanent）」集合の唯一の定義:
 * すべての送信/フラッシュ箇所と能動送信（proactive）側がこれで分類するので、
 * ここでコードを追加・改名すると全箇所が一緒に変わる。
 */
const PERMANENT_DELIVERY_CODES = new Set<DeliveryErrorCode>([
  'RETRY_EXHAUSTED',
  'ACTIVE_MSG_DISABLED',
  'FALLBACK_FAILED',
]);

// 【補足】戻り値型 `err is DeliveryError` は型ガード（type guard）。true を返した後の分岐では
// err が DeliveryError 型として扱われる（Java の instanceof 後のキャストを自動でやるイメージ）。
function isPermanentDeliveryError(err: unknown): err is DeliveryError {
  return err instanceof DeliveryError && PERMANENT_DELIVERY_CODES.has(err.code);
}

// 【補足】受動返信（passive reply）に必要な文脈。QQ は受信メッセージの msg_id を付けて返信すると
// 「返信」扱いになり、能動送信の回数制限を消費しない。timestamp は msg_id の有効期限判定に使う。
interface QQReplyContext {
  chatId: string;
  msgId: string;
  timestamp: number;
}

/** Accumulation buffer entry for cron/non-prompt textChunk events. （cron やプロンプト外の textChunk イベント用の蓄積バッファのエントリ。） */
interface CronBufferEntry {
  buffer: string;
  timer: ReturnType<typeof setTimeout> | null;
  pendingRetry?: string;
  retryCount?: number;
}

/**
 * Why a send did not put its text on the wire. `transient` can resolve on a
 * later attempt (token refresh failure, empty token); `permanent` cannot
 * (channel disposed, unusable chatId, no chat type for the chat). Reported by
 * sendMessageWithReplyContext, which returns undefined when the text did reach
 * the wire (including a deliberate `<noreply>` suppression). Callers that
 * cannot treat "no exception" as delivered act on it; the streaming and cron
 * flush paths route a block through their delivery-failure arms, so a
 * route-blocked send is never recorded as delivered.
 *
 * 日本語
 * 送信がテキストを回線（wire）に載せなかった理由。`transient`（一時的）は後の試行で
 * 解消し得る（トークン更新失敗、空トークン）。`permanent`（恒久的）は解消しない
 * （チャネル破棄済み、使えない chatId、チャットの種類が不明）。
 * sendMessageWithReplyContext が報告し、テキストが実際に送れた場合（意図的な `<noreply>` 抑止を含む）
 * は undefined を返す。「例外が出なかった = 配信済み」とみなせない呼び出し元はこれを見て動く。
 * ストリーミングと cron のフラッシュ経路は、ブロックされた送信を配信失敗側の分岐に回すので、
 * ルートでブロックされた送信が配信済みとして記録されることはない。
 */
type SendBlock = 'transient' | 'permanent';

/**
 * A persisted route as the session router reports it. `target` stays optional
 * because the purge scans whatever router object it was given: `getAll()` is
 * duck-typed and a route without one is still purgeable when its key matches
 * (ownership falls back to the key, see `ownsEntry`), never a reason to abort
 * the scan.
 *
 * 日本語
 * セッションルーターが報告する、永続化済みのルート。`target` を省略可能のままにしているのは、
 * パージ（削除）処理が渡されたどんなルーターオブジェクトでも走査するため: `getAll()` は
 * ダックタイピングで扱われ、target のないルートもキーが一致すればパージ対象になる
 * （所有判定はキーにフォールバックする。`ownsEntry` 参照）。走査を中断する理由にはしない。
 */
interface RouterRoute {
  key: string;
  sessionId: string;
  target?: SessionTarget;
}

// 【補足】1 セッション（1 ターン）分のストリーミング送信状態。エージェントの応答チャンクを
// buffer に貯め、timer でまとめて QQ に送る（フラッシュ）。下記の多数のフィールドは、
// 再接続・並行メッセージ・送信失敗時の再バッファなど、競合状態を正しく扱うためのもの。
interface QQStreamState {
  chatId: string;
  buffer: string;
  timer: ReturnType<typeof setTimeout> | null;
  /**
   * Reconnect generation the current timer handle was armed under. A handle
   * from an older generation still exists but its callback discards itself,
   * so the self-heal must not treat it as live; an unset value is not live.
   *
   * 日本語
   * 現在のタイマーハンドルを設定したときの再接続世代。古い世代のハンドルは存在はしているが、
   * コールバックが自分で処理を捨てるので、自己修復（self-heal）処理はそれを有効とみなしてはならない。
   * 値が未設定の場合も有効ではない。
   */
  timerReconnectId?: number;
  retryCount: number;
  replyContext?: QQReplyContext;
  sourceLabel?: string;
  /**
   * Per-session reply msgId captured for THIS stream entry. Anchors every
   * subsequent chunk/final segment of this session to the msgId of the
   * message that triggered it, so a concurrent message in the same chat
   * overwriting the chat-level replyMsgId entry cannot re-parent this
   * session's streaming chunks onto the other message (PR #8241).
   *
   * 日本語
   * このストリームエントリ用に取得した、セッション単位の返信先 msgId。このセッションの以降の
   * すべてのチャンク/最終セグメントを、それを引き起こしたメッセージの msgId に結び付ける。
   * これにより、同じチャットへの並行メッセージがチャット単位の replyMsgId を上書きしても、
   * このセッションのストリーミングチャンクが別メッセージへの返信に付け替えられない（PR #8241）。
   */
  msgId?: string;
  /**
   * Capture time of the anchor in `msgId` (the sessionReplyMsgId entry's
   * timestamp, written with it by createStreamState). Carried alongside
   * because an entry can outlive the 300s REPLY_MSG_ID_TTL_MS on the
   * deferred/parked paths; the flush and sealed-head read sites TTL-check
   * the override through this value so a stale anchor expires to an
   * unanchored active send instead of going out on an expired msg_id.
   *
   * 日本語
   * `msgId` のアンカーを取得した時刻（sessionReplyMsgId エントリのタイムスタンプで、
   * createStreamState が一緒に書き込む）。一緒に持ち回るのは、延期/保留（deferred/parked）経路では
   * エントリが 300 秒の REPLY_MSG_ID_TTL_MS より長生きし得るため。フラッシュと sealed-head の読み出し箇所は
   * この値で上書き値の TTL を確認し、期限切れのアンカーは失効した msg_id で送る代わりに
   * アンカーなしの能動送信になる。
   */
  msgIdTimestamp?: number;
  /**
   * Turn generation this entry belongs to (see turnCounter). A leftover
   * entry from a previous turn (e.g. a deferred send parked the session
   * in pendingStreamDelete and a new turn started before it settled)
   * must never receive the new turn's chunks — onResponseChunk compares
   * its turn against the current counter and drops stale entries.
   *
   * 日本語
   * このエントリが属するターン世代（turnCounter 参照）。前のターンの残りエントリ
   * （例: 延期送信でセッションが pendingStreamDelete に保留され、それが片付く前に新ターンが始まった）
   * が新ターンのチャンクを受け取ってはならない。onResponseChunk はターンを現在のカウンターと比較し、
   * 古いエントリを捨てる。
   */
  turn: number;
  /**
   * Sealed pre-boundary head carried across the onResponseChunk stash drain.
   * The drain folds the stash into `buffer`; if that drained send fails
   * permanently the buffer is dropped, and the bridge's cleared collection
   * means this sealed portion has no other copy. The permanent-failure branch
   * re-stashes it so onResponseComplete can still prepend it.
   *
   * 日本語
   * onResponseChunk のスタッシュ（退避分）の吸い出しをまたいで持ち越す、封印済み（sealed）の境界前ヘッド。
   * 吸い出しはスタッシュを `buffer` に畳み込む。その送信が恒久的に失敗するとバッファは破棄され、
   * ブリッジ側のチャンク収集もクリア済みなので、この封印済み部分は他に複製がない。
   * 恒久失敗の分岐はこれを再スタッシュし、onResponseComplete が先頭に付け直せるようにする。
   */
  sealedPre?: string;
  /**
   * What a boundary that cleared the bridge's chunk collection while a flush for
   * this entry was in flight implies for a re-buffer: 'residual' when the
   * boundary stripped residual text from the live turn's own buffer — the text
   * itself is captured into `sealedPre` in the same call, so appending it can
   * never reuse the stale seal the payload carried — or 'payload' when there
   * was no such residual and only the in-flight payload is re-sealed.
   * `undefined` means no boundary cleared the collection during this flight, so
   * a re-buffer keeps the carried seal. Cleared when a flush chain starts.
   *
   * 日本語
   * このエントリのフラッシュ送信中に、ブリッジのチャンク収集をクリアする境界（boundary）が来た場合、
   * 再バッファ時にそれが何を意味するか:
   * - 'residual': 境界が実行中ターン自身のバッファから残余テキストを剥がした場合。そのテキストは
   *   同じ呼び出しで `sealedPre` に取り込まれるので、追記時にペイロードが持っていた古い封印を
   *   再利用することはない。
   * - 'payload': そのような残余がなく、送信中ペイロードだけを再封印する場合。
   * `undefined` は送信中に収集をクリアした境界がなかったことを意味し、再バッファは持ち越した封印を保つ。
   * フラッシュチェーン開始時にクリアされる。
   */
  boundaryClearedInFlight?: 'payload' | 'residual';
  /**
   * Whether a non-boundary writer widened `sealedPre` while this entry's send
   * was in flight: onPromptEnd's stash merge prepends the stashed `pre` in
   * front of whatever the entry already carries (the stash head is the OLDER
   * text — see handOffSealedPre, "the older first"), so the result already
   * *contains* the `carriedSeal` that send captured, as its suffix. The
   * carried-seal backstop in resealOnRebuffer must then stay out of the way —
   * prepending again would seal the carried head twice — and the success arm
   * must strip exactly the delivered suffix, since only the prepended stash
   * head is still undelivered. A flag, not a string test: the
   * widened seal's text may coincide with the carried seal, and
   * sealClearedPayload's contract forbids comparing seal text. Cleared when a
   * flush chain starts, next to boundaryClearedInFlight.
   *
   * 日本語
   * このエントリの送信中に、境界以外の書き手が `sealedPre` を広げたかどうか。onPromptEnd の
   * スタッシュ統合は、エントリが既に持つものの前にスタッシュの `pre` を付け足す（スタッシュのヘッドの方が
   * 古いテキスト。handOffSealedPre の「古い方が先」参照）ので、結果はその送信が取得した `carriedSeal` を
   * 接尾辞として既に*含んでいる*。そのため resealOnRebuffer の持ち越し封印バックストップは手を出しては
   * ならず（もう一度前置すると二重に封印される）、成功分岐は配信済みの接尾辞だけを正確に剥がす必要がある
   * （未配信なのは前置されたスタッシュヘッドだけだから）。文字列比較ではなくフラグにしているのは、
   * 広げた封印のテキストが持ち越し封印と偶然一致し得るうえ、sealClearedPayload の契約が封印テキストの
   * 比較を禁じているため。フラッシュチェーン開始時に boundaryClearedInFlight と一緒にクリアされる。
   */
  sealWidenedInFlight?: boolean;
  /**
   * Length, in UTF-16 units, of the `stashed.text` prefix that onPromptEnd's
   * in-flight stash merge prepended to `buffer`, or undefined when no such
   * merge happened during this flight. A transiently-failed payload re-buffers
   * *between* the two portions: the stashed head is the OLDER text (it was
   * already sealed, and the seal's reading order puts it first), the
   * in-flight payload is newer than that head, and any chunk that arrived
   * after the merge is newer still. `buffer.slice(0, staleStashPrefix)` is
   * therefore the stashed head and the remainder is the newer text, so the
   * reconstruction is `head + payload + newer` (see rebufferAfterStashMerge).
   * Only an explicit length can express that: the failed payload's text may
   * contain either portion, so no comparison against the buffer can locate the
   * boundary, and a blanket prepend or append expresses neither case. Consumed
   * and cleared with the flight (flushAndTrack resets it, the re-buffer arms
   * use it), exactly like sealWidenedInFlight.
   *
   * 日本語
   * この送信中に onPromptEnd のスタッシュ統合が `buffer` の先頭に付けた `stashed.text` 接頭辞の長さ
   * （UTF-16 単位）。統合がなければ undefined。一時的に失敗したペイロードは 2 つの部分の*間*に
   * 再バッファされる: スタッシュされたヘッドが最も古い（既に封印済みで、封印の読み順では先頭）、
   * 送信中ペイロードはそれより新しく、統合後に届いたチャンクはさらに新しい。よって
   * `buffer.slice(0, staleStashPrefix)` がスタッシュヘッド、残りが新しいテキストで、
   * 再構成は `head + payload + newer` となる（rebufferAfterStashMerge 参照）。
   * これを表せるのは明示的な長さだけ: 失敗したペイロードのテキストはどちらの部分も含み得るので、
   * バッファとの比較では境界を特定できず、一律の前置・後置ではどちらのケースも表せない。
   * 送信の終了とともに消費・クリアされる（flushAndTrack がリセットし、再バッファ分岐が使う）。
   * sealWidenedInFlight と全く同じ扱い。
   */
  staleStashPrefix?: number;
}

/**
 * A diverted turn's stashed head (see streamOrphanBuffer). `capDropped` and
 * `capLogged` bound the cap log: the first overflow writes one line, later
 * overflows only accumulate, and the cumulative total is reported once when
 * the stash leaves the buffer. Without them a permanently parked predecessor
 * (the divert window can last the process's life) writes one near-identical
 * line per chunk.
 *
 * 日本語
 * 迂回（divert）されたターンの、スタッシュされたヘッド（streamOrphanBuffer 参照）。
 * `capDropped` と `capLogged` は上限超過ログの量を抑える: 最初の超過で 1 行書き、以降の超過は
 * 累積するだけで、累計はスタッシュがバッファを離れるときに 1 回だけ報告する。これらがないと、
 * 恒久的に保留された先行ターン（迂回期間はプロセスの寿命いっぱい続き得る）がチャンクごとに
 * ほぼ同じログ行を書き続けてしまう。
 */
interface QQOrphanStash {
  turn: number;
  text: string;
  pre?: string;
  sourceLabel?: string;
  capDropped?: number;
  capLogged?: number;
}

/** Validate chatId to prevent SSRF when constructing URLs. （URL 組み立て時の SSRF を防ぐため chatId を検証する。） */
// 【補足】SSRF（Server-Side Request Forgery）対策: chatId は API の URL パスに埋め込まれるので、
// 英数字・`_`・`-` のみ・128 文字以下に限定し、`../` や `?` 等によるパス改変を防ぐ。
export function isValidChatId(id: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(id) && id.length <= 128;
}

interface QQInboundMedia {
  attachment: QQMessageAttachment;
  kind: 'image' | 'video' | 'file' | 'voice';
}

/** Attachments actually handled: the per-message cap applies everywhere. （実際に処理する添付ファイル: 1 メッセージあたりの上限はどこでも適用される。） */
function cappedMedia(media: QQInboundMedia[]): QQInboundMedia[] {
  return media.slice(0, QQ_MAX_ATTACHMENTS);
}

/**
 * Placeholder for a media-only message: images win, then videos, then files,
 * then voice.
 *
 * 日本語
 * メディアだけのメッセージの代替テキスト: 画像が最優先、次に動画、ファイル、音声の順。
 */
function mediaPlaceholder(media: QQInboundMedia[]): string {
  const selected = cappedMedia(media);
  if (selected.some((entry) => entry.kind === 'image')) return '(image)';
  if (selected.some((entry) => entry.kind === 'video')) return '(video)';
  if (selected.some((entry) => entry.kind === 'file')) return '(file)';
  return '(voice)';
}

/** Truncate to a byte budget without splitting a code point. （コードポイントを途中で分割せずにバイト数の上限まで切り詰める。） */
// 【補足】`for (const char of text)` は文字列をコードポイント単位で反復する（サロゲートペアを
// 分割しない）。Buffer.byteLength は UTF-8 でのバイト数。
function truncateToBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  let result = '';
  let bytes = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char);
    if (bytes + size > maxBytes) break;
    result += char;
    bytes += size;
  }
  return result;
}

function canonicalExtension(
  kind: 'image' | 'video' | 'file' | 'voice',
  mimeType: string,
  senderName: string,
): string {
  if (kind === 'file') {
    // QQ reports `content_type: file`, not a MIME type, so there is nothing to
    // map from. The read tool classifies by extension, so the sender's own
    // extension is kept — restricted to a safe alphabet, else `.bin`.
    // 日本語訳: QQ は MIME タイプではなく `content_type: file` を報告するので、対応付けの元がない。
    // read ツールは拡張子で分類するので、送信者自身の拡張子を残す — ただし安全な文字種に限り、
    // それ以外は `.bin` にする。
    const extension = senderName.match(/\.([A-Za-z0-9]{1,10})$/)?.[1];
    return extension ? `.${extension}` : '.bin';
  }
  if (kind === 'voice') {
    // QQ sends no filename for a voice message; the extension comes from the
    // URL that was downloaded (the converted WAV, else the SILK original).
    // 日本語訳: QQ は音声メッセージにファイル名を付けないので、拡張子はダウンロードした URL から決まる
    // （変換済みの WAV、なければ SILK 形式の原本）。
    return mimeType === 'audio/silk' ? '.silk' : '.wav';
  }
  switch (mimeType) {
    case 'image/jpeg':
      return '.jpg';
    case 'image/png':
      return '.png';
    case 'image/gif':
      return '.gif';
    case 'video/mp4':
      return '.mp4';
    default:
      return kind === 'image' ? '.jpg' : '.mp4';
  }
}

/**
 * Build the on-disk name from the resolved MIME: the read tool classifies
 * media by extension, so a sender-supplied extension must never win — except
 * for `file`, whose extension is the only classifier available. The stem is
 * capped by bytes, not code points, to stay under the 255-byte limit.
 *
 * 日本語
 * 解決済みの MIME からディスク上のファイル名を組み立てる: read ツールは拡張子でメディアを分類するので、
 * 送信者が付けた拡張子が勝ってはならない — ただし `file` は例外で、拡張子が唯一の分類手段。
 * 語幹（stem）はコードポイントではなくバイト数で上限を設け、255 バイト制限に収める。
 * 【補足】パス区切り（/ \）を除去し先頭のドットを置換しているのは、パストラバーサルや
 * 隠しファイル化を防ぐため。
 */
function attachmentFileName(
  name: string | undefined,
  kind: 'image' | 'video' | 'file' | 'voice',
  mimeType: string,
): string {
  const base = (name ?? '').split(/[\\/]/).pop() ?? '';
  const stem = base.replace(/\.[^.]*$/, '');
  const cleaned = stem.replace(/[^\p{L}\p{N}._-]/gu, '_').replace(/^\.+/, '_');
  const safeStem = truncateToBytes(cleaned, 200) || `qq_${kind}`;
  return `${safeStem}${canonicalExtension(kind, mimeType, base)}`;
}

/** Upload failures the model can act on, keyed by the platform's own codes. （モデルが対処できるアップロード失敗の説明。プラットフォーム固有のエラーコードで分岐する。） */
function describeUploadFailure(error: unknown, toolName: string): string {
  if (!(error instanceof QQRichMediaError)) {
    return `${toolName}: the upload failed (${sanitizeLogText(error instanceof Error ? error.message : String(error), 120)}).`;
  }
  const detail = sanitizeLogText(error.message, 120);
  switch (error.code) {
    case 850031:
      return `${toolName}: the platform rejected the file as too large (850031).`;
    case 40093002:
      return `${toolName}: the platform refused (40093002) — this chat has hit its daily file-sending limit, so retrying today will not help.`;
    case 850019:
      return `${toolName}: the platform does not support this file format (850019).`;
    case 40093001:
      return `${toolName}: the platform failed to store the file (40093001); it is safe to retry.`;
    default: {
      // Structural failures (missing upload_id, short part coverage, no
      // file_info) are thrown with a synthetic status 200 and no platform
      // code; printing "HTTP 200" would read like a success and bury the
      // actual cause, so the status is only named when it is a real error.
      // 日本語訳: 構造的な失敗（upload_id がない、分割アップロードのパート網羅不足、file_info がない）は
      // 合成した status 200 とプラットフォームコードなしで投げられる。"HTTP 200" と表示すると成功のように
      // 読めて本当の原因が埋もれるので、status は実際のエラーのときだけ表示する。
      const labels = [
        ...(error.status >= 400 ? [`HTTP ${error.status}`] : []),
        ...(error.code === undefined ? [] : [`code ${error.code}`]),
      ];
      const prefix = labels.length > 0 ? `${labels.join(', ')}: ` : '';
      return `${toolName}: the upload failed (${prefix}${detail}).`;
    }
  }
}

/** Send failures for media that uploaded fine, keyed by platform code. （アップロードは成功したメディアの送信失敗の説明。プラットフォームのコードで分岐する。） */
function describeMediaSendFailure(
  status: number,
  body: string,
  toolName: string,
): string {
  // Rate limiting is a deliberate no-retry refusal: the anchored send bails
  // instead of falling back to an active one, so the model has to be told to
  // back off rather than read it as a generic rejection.
  // 日本語訳: レート制限は意図的な「リトライしない」拒否: msg_id 付き（アンカー付き）送信は
  // 能動送信にフォールバックせず諦めるので、汎用的な拒否と読まれないよう、
  // 間を置くべきことをモデルに伝える必要がある。
  if (status === 429) {
    return `${toolName}: the platform is rate-limiting this chat (429), so the media was not sent; do not retry immediately.`;
  }
  const code = parseQQErrorCode(body);
  switch (code) {
    case 304080:
      return `${toolName}: the uploaded file handle expired (304080) before it could be sent; retrying re-uploads it.`;
    case 40034004:
      return `${toolName}: the platform failed to transfer the uploaded file (40034004); it is safe to retry.`;
    default:
      return `${toolName}: the platform rejected the file message (HTTP ${status}${code === undefined ? '' : `, code ${code}`}: ${sanitizeLogText(body, 120)}).`;
  }
}

// 【補足】QQ チャネル本体。ChannelBase（@qwen-code/channel-base）を継承し、抽象フック
// （connect / disconnect / sendMessage / onPromptStart / onResponseChunk / onResponseComplete 等）
// を QQ Bot API 向けに実装する。フィールドが非常に多いが、大きく分けて
//   - WebSocket 接続管理（ws, seq, sessionId, heartbeat, reconnect 系）
//   - 返信先 msg_id と msg_seq の管理（replyMsgId, sessionReplyMsgId, msgSeqMap 等）
//   - ストリーミング送信の状態機械（streamState, flushingSessions, streamOrphanBuffer 等）
//   - cron（定期実行）経由のメッセージ用バッファ（cronBuffer 等）
//   - 状態の永続化パス（qqStatePath, sessionsBackupPath 等）
// の 5 グループ。`private x: T = v` はフィールド宣言と初期化（Java のフィールド初期化子と同じ）。
export class QQChannel extends ChannelBase {
  private ws: WebSocket | null = null;
  private accessToken: string = '';
  private tokenExpiresAt: number = 0;
  private tokenRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatInterval: number = 45000;
  private seq: number = 0;
  private reconnectAttempts: number = 0;
  private maxReconnectAttempts: number;
  /** QQ Bot session_id from READY, used for RESUME on reconnect. （READY で受け取る QQ Bot の session_id。再接続時の RESUME に使う。） */
  private sessionId: string = '';
  /** Whether this connection attempt should try RESUME first. （今回の接続試行で最初に RESUME を試すかどうか。） */
  private tryResume: boolean = false;
  private readonly qqConfig: QQChannelConfig;
  /** Set when server sends RECONNECT opcode — close handler uses this to force reconnect. （サーバーが RECONNECT オペコードを送ったときに立つ。close ハンドラーはこれを見て再接続を強制する。） */
  private serverRequestedReconnect: boolean = false;
  /** Pending connect promise reject — called when WebSocket closes before READY. （保留中の connect Promise の reject 関数。READY 前に WebSocket が閉じたときに呼ばれる。） */
  private connectReject: ((err: Error) => void) | null = null;
  /** Set to true when channel is disconnected — prevents orphaned connections. （チャネルが切断されたら true。孤立した接続が残るのを防ぐ。） */
  private disposed: boolean = false;
  /** Deduplicate inbound messages on reconnect replay (messageId → timestamp). （再接続時のリプレイで届く重複受信メッセージを除外する（messageId → タイムスタンプ）。） */
  private seenMessages: Map<string, number> = new Map();
  /** Cleanup timer for seenMessages TTL eviction. （seenMessages の TTL 期限切れエントリを掃除するタイマー。） */
  private seenCleanupTimer: ReturnType<typeof setInterval> | null = null;
  /** Timestamp of last received HEARTBEAT_ACK, for zombie-connection detection. （最後に受け取った HEARTBEAT_ACK の時刻。ゾンビ接続（応答しないのに開いたままの接続）の検出用。） */
  private lastHeartbeatAck: number = 0;
  /** Debounce timer for saveQQState to avoid blocking event loop. （saveQQState のデバウンス用タイマー。イベントループをブロックしないため。） */
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  /** beforeExit hook to flush state when the event loop drains naturally. Does NOT fire for SIGKILL, OOM kills, or uncaughtException. （イベントループが自然に空になったときに状態をフラッシュする beforeExit フック。SIGKILL・OOM キル・uncaughtException では発火しない。） */
  private beforeExitHook: (() => void) | null = null;
  /** Timer for reconnectWithRetry fallback (unref'd so it doesn't block exit). （reconnectWithRetry のフォールバック用タイマー（unref 済みなのでプロセス終了を妨げない）。） */
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /** 30s READY timeout to prevent hanging on gateway without response. （応答のないゲートウェイで固まらないための 30 秒の READY タイムアウト。） */
  private readyTimeout: ReturnType<typeof setTimeout> | null = null;
  /** Guard against parallel reconnectWithRetry chains from stale close events. （古い close イベントから reconnectWithRetry のチェーンが並行して走るのを防ぐガード。） */
  private isReconnecting: boolean = false;

  /** Track whether a chatId is a group or C2C for correct API routing. （chatId がグループか C2C かを記録し、正しい API（エンドポイント）に振り分ける。） */
  private chatTypeMap: Map<string, 'c2c' | 'group'> = new Map();
  /** Track the latest user messageId per chatId for proper reply (msg_id). （chatId ごとに最新のユーザー messageId を記録し、正しく返信（msg_id 指定）できるようにする。） */
  private replyMsgId: Map<string, { msgId: string; timestamp: number }> =
    new Map();
  // 【補足】受信メッセージ ID → 返信文脈。ツール（ファイル送信等）がどのメッセージへの返信として
  // 送るかを引き当てるのに使う。
  private replyContextByMessageId = new Map<string, QQReplyContext>();
  /**
   * Recent inbound messages per chat, newest last, used by the moderation
   * tools to resolve "that member's last message" into a message id the
   * platform can recall. The ring is bounded by the per-chat count cap and,
   * when `moderationRecallWindowMs` is positive, by that age.
   *
   * 日本語
   * チャットごとの最近の受信メッセージ（末尾が最新）。モデレーションツールが「そのメンバーの
   * 直近のメッセージ」をプラットフォームが撤回（recall）できるメッセージ ID に解決するのに使う。
   * リング（循環バッファ）はチャットごとの件数上限で制限され、`moderationRecallWindowMs` が
   * 正の値ならその経過時間でも制限される。
   */
  private recentInbound = new Map<
    string,
    Array<{ messageId: string; senderId: string; at: number }>
  >();
  // 【補足】AsyncLocalStorage は Node.js の非同期コンテキスト変数（Java の ThreadLocal に相当するが、
  // await をまたいで引き継がれる）。受信メッセージ処理中に呼ばれたツールが「今どのメッセージに
  // 対する処理中か」を引数なしで参照できるようにする。
  private inboundReplyContext = new AsyncLocalStorage<QQReplyContext>();
  /** msg_seq counter per user messageId, for multi-block streaming. （ユーザー messageId ごとの msg_seq カウンター。複数ブロックのストリーミング送信用。） */
  private msgSeqMap: Map<string, number> = new Map();
  // 【補足】QQ の受動返信は同じ msg_id に対して msg_seq を変えないと重複扱いで拒否されるため、
  // msg_id ごとに連番を払い出す必要がある。
  /**
   * Anchored sends currently in flight, keyed by the msgId whose msg_seq
   * counter they hold (refcounted: two sessions may send under one msgId).
   * Covers sends that own no streamState entry — the terminal send in
   * onResponseComplete and the stale-entry branch — which flushingSessions
   * (session-keyed) cannot see.
   *
   * 日本語
   * 現在送信中のアンカー付き送信。その msg_seq カウンターを保持している msgId をキーとする
   * （参照カウント方式: 2 つのセッションが 1 つの msgId で送ることがある）。streamState エントリを
   * 持たない送信 — onResponseComplete の最終送信や古いエントリの分岐 — もカバーする。
   * これらはセッションをキーとする flushingSessions からは見えない。
   */
  private inFlightMsgSeqSends: Map<string, number> = new Map();
  /** Periodic cleanup timer for expired replyMsgId entries. （期限切れの replyMsgId エントリを定期的に掃除するタイマー。） */
  private replyMsgIdCleanupTimer: ReturnType<typeof setInterval> | null = null;
  /** 5-minute TTL for replyMsgId entries and seenMessages dedup. （replyMsgId エントリと seenMessages の重複除外に使う 5 分の TTL。） */
  private static readonly REPLY_MSG_ID_TTL_MS = 300_000;
  // 【補足】QQ の受動返信に使える msg_id は受信から 5 分程度で失効するため、それに合わせた値。
  // `300_000` の `_` は数値リテラルの区切り（Java と同じ）。
  /**
   * How long the ring keeps an entry, from `moderationRecallWindowMs`: a
   * positive value is an age in ms, -1 keeps entries until the count cap
   * evicts them, and 0 disables the ring (and member-targeted recall).
   *
   * 日本語
   * リングがエントリを保持する期間（`moderationRecallWindowMs` 由来）: 正の値はミリ秒単位の経過時間、
   * -1 は件数上限で押し出されるまで保持、0 はリング（とメンバー指定の撤回）を無効にする。
   */
  private moderationRecallWindowMs: number;
  /** Per-chat cap for the recent-inbound ring. （最近受信リングのチャットごとの上限件数。） */
  private static readonly MAX_RECENT_INBOUND = 50;
  /** Sweep idle chats out of the ring once it holds this many. （リングがこのチャット数に達したら、アイドルなチャットを掃除する。） */
  private static readonly MAX_RECENT_INBOUND_CHATS = 256;
  /** Idle-flush timeout: buffer is sent after this many ms of silence. （アイドルフラッシュのタイムアウト: この時間（ms）無音が続いたらバッファを送信する。） */
  private static readonly IDLE_FLUSH_MS = 2000;
  /** Max consecutive send failures before the stream is abandoned. （ストリームを放棄するまでの連続送信失敗の最大回数。） */
  private maxFlushRetries: number;
  /** Retry delay for subsequent attempts (backoff beyond first retry). （2 回目以降のリトライ待ち時間（最初のリトライより後のバックオフ）。） */
  private static readonly IDLE_FLUSH_BACKOFF_MS = 4000;
  /**
   * Foreground ceiling for the completion-path final segment when
   * maxFlushRetries is the documented "unlimited" (<= 0). The fire-and-forget
   * flush paths may retry forever because no caller awaits them, but a
   * completion send is awaited inside the turn's try, so its readiness to give
   * up decides when that turn's finally runs and the session lock is released.
   *
   * 日本語
   * maxFlushRetries がドキュメント上の「無制限」（<= 0）のときの、完了経路の最終セグメントに対する
   * フォアグラウンドでの試行上限。投げっぱなし（fire-and-forget）のフラッシュ経路は誰も await しないので
   * 永遠にリトライしてもよいが、完了時の送信はそのターンの try 内で await されるので、諦めるタイミングが
   * そのターンの finally の実行とセッションロックの解放時期を決めてしまう。
   */
  private static readonly FINAL_SEGMENT_ROUTE_ATTEMPTS = 3;
  /** Max buffer length before forcing an immediate flush. （即時フラッシュを強制するまでのバッファ最大長。） */
  private static readonly MAX_BUFFER_LENGTH = 4096;
  /** Purge records kept in the rescue file, oldest dropped first. （救済ファイルに保持するパージ記録の件数。古いものから捨てる。） */
  private static readonly MAX_PURGE_RECORDS = 20;

  // ── Group / cron fields ────────────────────────────────────────
  // ── グループ / cron 関連フィールド ──

  /** Per-group bot OPENID map for multi-group support. （複数グループ対応のための、グループごとの Bot OPENID マップ。） */
  private botOpenIdByGroup: Map<string, string> = new Map();
  /** Dedup set for unexpected senderOpenId format warnings (key: `${chatId}:${senderOpenId}`). （想定外の senderOpenId 形式に対する警告の重複除外セット（キー: `${chatId}:${senderOpenId}`）。） */
  private warnedSenderOpenIds: Set<string> = new Set();
  /** Guard: set to true after first READY + session restore completes. （ガード: 最初の READY とセッション復元が完了したら true。） */
  private _ready: boolean = false;
  /** Whether this process has never received READY (cold start). （このプロセスがまだ一度も READY を受け取っていないか（コールドスタート）。） */
  private coldStart: boolean = true;
  /** Track per-group active message permission. （グループごとの能動メッセージ送信可否を記録する。） */
  private groupActiveMsgEnabled: Map<string, boolean> = new Map();
  /** Lazy cache for compiled keyword trigger RegExp patterns.
   * Built lazily on first access; never invalidated — keywordTriggers is not modified at runtime. （キーワードトリガーをコンパイルした RegExp の遅延キャッシュ。初回アクセス時に作り、無効化しない — keywordTriggers は実行中に変更されないため。） */
  private _keywordTriggerCache: RegExp[] | null = null;
  /** Rate-limit timestamps for keyword non-match log entries (chatId → last log ms). （キーワード不一致ログの出力間隔制御用タイムスタンプ（chatId → 最終ログ時刻 ms）。） */
  private _lastKeywordNoMatchLog: Map<string, number> = new Map();
  /** Rate-limit timestamps for forwarded-bot notices (chatId → last log ms). （転送 Bot 通知ログの出力間隔制御用タイムスタンプ（chatId → 最終ログ時刻 ms）。） */
  private _lastForwardedBotLog: Map<string, number> = new Map();

  /** Accumulation buffer for cron/non-prompt textChunk events. （cron / プロンプト外の textChunk イベント用の蓄積バッファ。） */
  private cronBuffer: Map<string, CronBufferEntry> = new Map();

  /** Named handler for permanent textChunk listener (cron/non-prompt). （常駐の textChunk リスナー（cron / プロンプト外用）の名前付きハンドラー。） */
  private _cronTextHandler: ((sessionId: string, text: string) => void) | null =
    null;
  /** Gate: depth counter for cron-scheduled message flows. >0 means in-flow.
      Prevents phantom cronBuffer entries when textChunk fires during normal
      bridge.prompt() calls (ChannelBase has its own listener there).
      Using a counter instead of a boolean supports concurrent cron flows. （ゲート: cron で予約されたメッセージフローの深さカウンター。>0 ならフロー中。通常の bridge.prompt() 中に textChunk が発火したときに幽霊の cronBuffer エントリができるのを防ぐ（その間は ChannelBase が自前のリスナーを持つ）。boolean ではなくカウンターにすることで、cron フローの同時実行に対応する。） */
  private _inCronFlow: number = 0;
  private cronTextHandlerAttached: boolean = false;
  /** Path to persisted QQ routing state: chatTypeMap, replyMsgId, msgSeqMap. （永続化する QQ ルーティング状態（chatTypeMap, replyMsgId, msgSeqMap）のパス。【注意: 実装との差異】このコメントの直後に対応するフィールドはなく、実体は下の qqStatePath フィールド。） */

  /**
   * Streaming state machine with per-session buffers.
   *
   * Three states for each session:
   *   active   — accumulating chunks in buffer (onResponseChunk extends timer)
   *   flushing — sendMessage() is in-flight (prevents parallel sends)
   *   idle     — waiting for next chunk (timer counting down to idleFlush)
   *
   * Transitions:
   *   active → flushing: idleFlush timer fires, or onToolCall cancels timer
   *   flushing → idle: send settles, idle timer restarts on retry
   *   any → done: onResponseComplete sends remaining content
   *
   * Guards:
   *   - flushingSessions prevents concurrent sends per session
   *   - pendingStreamDelete defers cleanup until in-flight send resolves
   *   - flushedSessions tracks already-sent sessions to skip final fullText
   *
   * 日本語
   * セッションごとのバッファを持つストリーミング状態機械（state machine）。
   *
   * 各セッションには 3 つの状態がある:
   *   active   — バッファにチャンクを蓄積中（onResponseChunk がタイマーを延長する）
   *   flushing — sendMessage() を送信中（並行送信を防ぐ）
   *   idle     — 次のチャンク待ち（タイマーが idleFlush に向けてカウントダウン中）
   *
   * 遷移:
   *   active → flushing: idleFlush タイマーが発火、または onToolCall がタイマーを取り消したとき
   *   flushing → idle: 送信が決着し、リトライ時はアイドルタイマーが再始動
   *   任意 → done: onResponseComplete が残りの内容を送信
   *
   * ガード:
   *   - flushingSessions がセッションごとの同時送信を防ぐ
   *   - pendingStreamDelete が送信中の送信が決着するまで後始末を延期する
   *   - flushedSessions は送信済みのセッションを記録し、最後の fullText 送信を省く
   */
  // ── Streaming state ───────────────────────────────────────────
  // ── ストリーミング状態 ──
  private streamState = new Map<string, QQStreamState>();
  /**
   * Per-session reply msgId anchor, kept across idle-flush buffer windows.
   * Set deterministically in onPromptStart from the triggering message's
   * id (the same event.id setReplyMsgId stores) and released when the
   * response completes, fails permanently, or the session dies. Entries
   * carry a timestamp so readers (onResponseChunk / onResponseComplete)
   * can drop anchors past the 5-minute TTL and fall back to the active
   * send path — a slow turn must never keep sending chunks with an
   * expired msg_id. Because it outlives individual streamState entries, a
   * concurrent message in the same chat that overwrites the chat-level
   * replyMsgId entry mid-stream cannot re-parent this session's later
   * chunks onto its own msg_id (see PR #6457 review).
   *
   * 日本語
   * セッションごとの返信先 msgId アンカー。アイドルフラッシュのバッファ区切りをまたいで保持される。
   * onPromptStart でトリガーとなったメッセージの id（setReplyMsgId が保存するのと同じ event.id）から
   * 決定的に設定され、応答完了・恒久失敗・セッション消滅時に解放される。エントリはタイムスタンプを
   * 持ち、読み手（onResponseChunk / onResponseComplete）は 5 分の TTL を過ぎたアンカーを捨てて
   * 能動送信経路にフォールバックできる — 遅いターンが失効した msg_id でチャンクを送り続けては
   * ならない。個々の streamState エントリより長生きするので、同じチャットへの並行メッセージが
   * ストリーム途中でチャット単位の replyMsgId を上書きしても、このセッションの後続チャンクが
   * そちらの msg_id に付け替えられることはない（PR #6457 のレビュー参照）。
   */
  private sessionReplyMsgId: Map<string, { msgId: string; timestamp: number }> =
    new Map();
  /**
   * Chat the turn in progress is about, per session, recorded by
   * onPromptStart. Under a shared `sessionScope` a session serves many chats,
   * so the router target frozen at session creation is whichever chat created
   * it — not the chat a tool call belongs to. The moderation tools resolve
   * their chat from here instead. Cleared on prompt end and session teardown.
   *
   * 日本語
   * 進行中のターンがどのチャットに関するものか（セッションごと、onPromptStart が記録）。
   * 共有の `sessionScope` では 1 セッションが多数のチャットを担当するので、セッション作成時に固定された
   * ルーターのターゲットは「そのセッションを作ったチャット」であり、ツール呼び出しが属するチャットではない。
   * そのためモデレーションツールはここからチャットを解決する。プロンプト終了時とセッション破棄時にクリアされる。
   */
  private sessionTurnChat: Map<string, { chatId: string; isGroup: boolean }> =
    new Map();
  /**
   * Monotonic turn counter per session, bumped on every onPromptStart.
   * streamState entries carry the turn they were created in; when a new
   * prompt starts on a session whose previous turn left a streamState entry
   * behind (deferred send still settling), onResponseChunk uses this counter
   * to detect and drop the stale entry so the new turn's chunks cannot be
   * appended to the old turn's buffer or delivered under its msgId.
   *
   * 日本語
   * セッションごとの単調増加ターンカウンター。onPromptStart のたびに増える。
   * streamState エントリは作成時のターンを持つ。前のターンが streamState エントリを残したまま
   * （延期送信がまだ決着中）新しいプロンプトが始まった場合、onResponseChunk はこのカウンターで
   * 古いエントリを検出して捨て、新ターンのチャンクが古いターンのバッファに追記されたり、
   * その msgId で配信されたりしないようにする。
   */
  private turnCounter: Map<string, number> = new Map();
  private flushingSessions: Map<string, QQStreamState> = new Map();
  private pendingStreamDelete: Set<string> = new Set();
  private _reconnectId: number = 0;
  private flushedSessions: Set<string> = new Set();
  // 【補足】flushingSessions: 送信中のセッション → その送信に使っている状態オブジェクト。
  // pendingStreamDelete: 送信中なので削除を延期しているセッション。_reconnectId: 再接続の世代番号
  // （古い世代のタイマーコールバックを無効化するのに使う）。flushedSessions: 途中で一度でも送信済みの
  // セッション（完了時に fullText 全体を重複送信しないため）。
  /**
   * Sessions with a prompt turn currently in flight, tracked via
   * onPromptStart/onPromptEnd.
   *
   * This is the discriminator the cron textChunk handler uses to tell
   * "prompt-response chunk" from "cron/non-prompt chunk". streamState
   * cannot serve that role (#6094): a residual entry from a finished
   * turn's unsettled flush silently blocks cron delivery. This set is
   * reliable because ChannelBase always brackets a prompt turn with
   * onPromptStart and onPromptEnd (onPromptEnd runs in the prompt path's
   * finally, even on error/cancel), independent of streaming config.
   *
   * 日本語
   * プロンプトのターンが現在進行中のセッション。onPromptStart/onPromptEnd で追跡する。
   *
   * cron の textChunk ハンドラーが「プロンプト応答のチャンク」と「cron / プロンプト外のチャンク」を
   * 見分けるための判別子。streamState はこの役割を担えない（#6094）: 終わったターンの未決着フラッシュの
   * 残りエントリが cron の配信を黙ってブロックしてしまう。このセットは信頼できる。ChannelBase は
   * ストリーミング設定に関係なく、必ずプロンプトのターンを onPromptStart と onPromptEnd で挟む
   * （onPromptEnd はエラー/キャンセル時もプロンプト経路の finally で実行される）ため。
   */
  private activePromptSessions: Set<string> = new Set();
  /**
   * Side buffer for chunks arriving while a previous turn's deferred flush
   * chain still owns the session's streamState entry (the stale parked
   * early-return in onResponseChunk). Each entry records the turn that owns
   * its text, so a teardown can tell a live turn's stashed HEAD — which must
   * still be delivered — from a superseded turn's leftovers, which are
   * discarded with a log. The chunks are prepended to the owning turn's next
   * state entry once the chain settles and frees the entry, so the HEAD of a
   * reply is never silently dropped during the chain's settle window (up to
   * ~10s under rate-limit backoff). A teardown may only drop an entry whose
   * turn is not the live turn. The consumption sites are onResponseChunk
   * (the next turn's first chunk folds the stash in), onResponseComplete (the
   * owning turn's completion prepends the sealed `pre`), and onPromptEnd's two
   * branches: a cancelled turn merges the stash into its residual buffer, or —
   * when a parked chain can still deliver it — hands it to
   * deliverCancelledStash instead.
   * `pre` seals the portion accumulated before the most recent
   * responseBoundary: the bridge accumulates every textChunk and only a
   * boundary clears that collection, so at completion only that sealed
   * portion is missing from fullText — the post-boundary remainder is already
   * there and must not be prepended a second time. It is absent until a
   * boundary fires for the entry. Entries are cleared when the session dies
   * or the channel disconnects.
   *
   * 日本語
   * 前のターンの延期フラッシュチェーンがまだセッションの streamState エントリを所有している間に
   * 届いたチャンク用のサイドバッファ（onResponseChunk の「古い保留エントリ」の早期 return 経路）。
   * 各エントリはそのテキストを所有するターンを記録するので、破棄処理は「まだ配信が必要な実行中ターンの
   * スタッシュ済みヘッド」と「捨ててよい（ログは残す）置き換え済みターンの残り物」を区別できる。
   * チャンクはチェーンが決着してエントリが空いたあと、所有ターンの次の状態エントリの先頭に付けられるので、
   * チェーンの決着待ち（レート制限のバックオフ下で最大約 10 秒）の間に返信の先頭が黙って失われることはない。
   * 破棄処理が捨ててよいのは、ターンが実行中ターンでないエントリだけ。消費箇所は
   * onResponseChunk（次ターンの最初のチャンクがスタッシュを取り込む）、onResponseComplete（所有ターンの
   * 完了時に封印済みの `pre` を前置）、onPromptEnd の 2 分岐: キャンセルされたターンはスタッシュを残余
   * バッファに統合するか、保留中のチェーンがまだ配信できる場合は deliverCancelledStash に渡す。
   * `pre` は直近の responseBoundary より前に蓄積された部分を封印したもの: ブリッジはすべての textChunk を
   * 蓄積し、その収集をクリアするのは境界だけなので、完了時に fullText から欠けているのはこの封印部分だけ —
   * 境界後の残りは既に fullText に含まれ、二重に前置してはならない。エントリに境界が来るまでは存在しない。
   * エントリはセッション消滅時またはチャネル切断時にクリアされる。
   */
  private streamOrphanBuffer: Map<string, QQOrphanStash> = new Map();
  /**
   * The turn whose onResponseComplete has already run, per session. The
   * completion that prepends a turn's stash cannot run a second time, so a
   * stash tagged with that turn has no guaranteed consumer, and
   * handOffSealedPre delivers its text directly instead of writing it. Dropped
   * when a new turn starts, on session death, and on disconnect; onPromptEnd's
   * terminal teardown drops it unless a chain still holds the session's flush
   * marker, and a flush chain's terminal settle drops it when it still owns the
   * generation (deleteTurnGenerationIfOwned). A teardown that finds a live
   * marker keeps the record so that chain's handOffSealedPre can still read it;
   * because that teardown also clears the marker, the chain's own .finally
   * returns on its ownership check and the record is instead dropped by the
   * next onPromptStart, onSessionDied, or disconnect.
   *
   * 日本語
   * セッションごとの、onResponseComplete が既に実行されたターン。ターンのスタッシュを前置する完了処理は
   * 2 回目は実行されないので、そのターンのタグが付いたスタッシュには確実な消費者がおらず、
   * handOffSealedPre はそのテキストを書き込む代わりに直接配信する。新ターン開始時・セッション消滅時・
   * 切断時に削除される。onPromptEnd の最終破棄処理は、チェーンがまだセッションのフラッシュマーカーを
   * 保持していない限りこれを削除し、フラッシュチェーンの最終決着は世代をまだ所有していれば削除する
   * （deleteTurnGenerationIfOwned）。生きたマーカーを見つけた破棄処理は、そのチェーンの handOffSealedPre が
   * 読めるよう記録を残す。その破棄処理はマーカーもクリアするので、チェーン自身の .finally は所有権確認で
   * return し、記録は次の onPromptStart / onSessionDied / 切断で削除される。
   */
  private completedTurns: Map<string, number> = new Map();
  /**
   * Bridge-side `responseBoundary` observer. ChannelBase's own listener returns
   * early while a cancel is pending, so onResponseBoundary can miss a boundary
   * even though the bridge still cleared its chunk collection — the stash's
   * `pre` would then never be sealed and the diverted head would be absent from
   * both state.buffer and fullText. Observing the bridge event directly (the
   * same emit the bridge's clearChunks listens to) is ungated.
   *
   * 日本語
   * ブリッジ側の `responseBoundary` の監視者。ChannelBase 自身のリスナーはキャンセル保留中は早期 return
   * するので、ブリッジがチャンク収集をクリアしていても onResponseBoundary が境界を取りこぼし得る —
   * するとスタッシュの `pre` が封印されず、迂回されたヘッドが state.buffer にも fullText にも存在しなくなる。
   * ブリッジのイベントを直接監視する（ブリッジの clearChunks が聞いているのと同じ emit）ことでゲートを回避する。
   * 【補足】アロー関数をフィールドに代入しているので this が束縛され、そのまま bridge.on/off に渡せる。
   */
  private _bridgeBoundarySeal = (sessionId: string): void => {
    this.sealOrphanStash(sessionId);
    // Ungated: ChannelBase suppresses the adapter hook while a cancel is
    // pending, but the bridge still clears its collection, so this path must
    // reach the same seal the hook would.
    // 日本語訳: ゲートなし: ChannelBase はキャンセル保留中はアダプターのフックを抑止するが、
    // ブリッジは収集をクリアするので、この経路もフックと同じ封印処理に到達しなければならない。
    this.captureBoundaryClear(sessionId);
  };
  private bridgeBoundarySealAttached = false;
  private readonly qqStatePath: string;
  /**
   * Path to the global sessions.json managed by start.ts.
   * start.ts deletes it on shutdown, so we back it up.
   *
   * 日本語
   * start.ts が管理するグローバルな sessions.json のパス。
   * start.ts は終了時にこれを削除するので、バックアップを取っておく。
   */
  private readonly globalSessionsPath: string;
  /** Backup of sessions.json so conversations survive daemon restarts. （デーモン再起動後も会話を継続できるようにする sessions.json のバックアップ。） */
  private readonly sessionsBackupPath: string;
  /**
   * Append-only rescue log of the routes the orphan purge deletes, written
   * immediately before the first deletion when `purgeLegacySessions` is on, so
   * an operator can restore a legacy conversation by hand.
   *
   * 日本語
   * 孤立ルートのパージで削除したルートを記録する追記専用の救済ログ。`purgeLegacySessions` が有効なとき、
   * 最初の削除の直前に書かれるので、運用者が旧来の会話を手で復元できる。
   */
  private readonly sessionsPurgedPath: string;

  // 【補足】コンストラクター。設定値の検証と警告、状態ファイルのパス決定、SessionRouter の生成を行う。
  // 呼び出し元は index.ts の plugin.createChannel()（packages/cli/src/commands/channel/runtime.ts の createChannel() から呼ばれる）。
  // super() より前に処理を書けるのは、TypeScript では this を使わない限り許されるため（Java と異なる）。
  constructor(
    name: string,
    config: ChannelConfig & Record<string, unknown>,
    bridge: ChannelAgentBridge,
    options?: ChannelBaseOptions,
  ) {
    const safeName = name.replace(/[^A-Za-z0-9_-]/g, '_');
    const stateDir = join(getGlobalQwenDir(), 'channels');
    mkdirSync(stateDir, { recursive: true });
    const sessionsPath = join(stateDir, `${safeName}-sessions.json`);

    // groupAllPolicy 'keyword' or 'all' requires per-group shared context.
    // 'thread' is the only scope that gives it without collateral: it shares
    // each group's session (routing key = channel:chatId) while keeping every
    // direct message per-user. 'chat_thread' routes groups identically but
    // ChannelBase treats it as unconditionally shared, so every DM becomes a
    // shared session too (no operator can /clear it, and a DM tool call has no
    // answerer). 'single' is shared as well but collapses every group and every
    // DM into one `channel:__single__` context — the cross-group leakage issue
    // #8238 describes. 'user' fragments group messages per sender. We warn but
    // do NOT force the scope: forcibly flattening the user's multi-level
    // session isolation into a global single session was incorrect (see
    // PR #6457 review). The user's sessionScope choice wins.
    // 日本語訳: groupAllPolicy が 'keyword' か 'all' の場合、グループ単位で共有されるコンテキストが必要。
    // 副作用なくそれを実現するスコープは 'thread' だけ: 各グループのセッションを共有しつつ
    // （ルーティングキー = channel:chatId）、ダイレクトメッセージはユーザーごとに保つ。'chat_thread' も
    // グループのルーティングは同じだが、ChannelBase はこれを無条件に共有扱いするので、すべての DM まで
    // 共有セッションになる（誰も /clear できず、DM のツール呼び出しには応答者がいない）。'single' も共有だが、
    // すべてのグループと DM を 1 つの `channel:__single__` コンテキストにまとめてしまう — #8238 が述べる
    // グループ間の情報漏れ問題。'user' はグループメッセージを送信者ごとに分断する。警告はするがスコープは
    // 強制しない: ユーザーの多段階のセッション分離をグローバルな単一セッションへ強制的に潰すのは誤りだった
    // （PR #6457 のレビュー参照）。ユーザーの sessionScope の選択を優先する。
    const qqCfg = config as unknown as QQChannelConfig;
    if (
      (qqCfg.groupAllPolicy === 'keyword' || qqCfg.groupAllPolicy === 'all') &&
      config.sessionScope !== 'thread'
    ) {
      // multiSession pins sessionScope to 'user' (enforced by the channel
      // parser), so the scope advice below would tell the operator to set a
      // combination the parser rejects on the next start. Name the conflict
      // instead and leave the scope alone.
      // 日本語訳: multiSession は sessionScope を 'user' に固定する（チャネルのパーサーが強制）ので、
      // 下のスコープの助言は次回起動時にパーサーが拒否する組み合わせを勧めることになる。
      // そこで矛盾を明示し、スコープには手を付けない。
      process.stderr.write(
        config.multiSession
          ? `[QQ:${name}] WARNING: groupAllPolicy is '${qqCfg.groupAllPolicy}' but sessionScope is '${config.sessionScope}'. multiSession requires sessionScope 'user', so groupAllPolicy keyword/all and multiSession are mutually exclusive — groupAllPolicy keyword/all is not supported with multiSession enabled; change groupAllPolicy or turn multiSession off.\n`
          : `[QQ:${name}] WARNING: groupAllPolicy is '${qqCfg.groupAllPolicy}' but sessionScope is '${config.sessionScope}' (not 'thread'). groupAllPolicy keyword/all needs sessionScope: 'thread' for per-group shared context with each direct message kept private; 'chat_thread' routes groups the same but makes every direct message a shared session, and 'single' merges every group and direct message into one context. With 'user', group messages fragment per sender.\n`,
      );
    }

    // A shared-scope session is operated only by config.operators (see
    // ChannelBase.isSharedSessionOperator) — membership grants no
    // session-control rights. Warn whenever such a session exists and no
    // operator is configured: permission requests, the session-control
    // commands (/clear, /cancel, /who, /status, /loop, /btw, /approve*, /deny)
    // and steering an in-flight turn are then unreachable, with no other
    // signal. Group access is not required for the lockout: 'single' and
    // 'chat_thread' share direct-message sessions too, so a DM-only channel on
    // those scopes has the same dead end ('thread' shares only group sessions,
    // because a direct message is one chat with one sender).
    // 日本語訳: 共有スコープのセッションを操作できるのは config.operators だけ
    // （ChannelBase.isSharedSessionOperator 参照）— メンバーであることはセッション制御の権限を与えない。
    // そのようなセッションが存在し、オペレーターが設定されていない場合は常に警告する: さもないと
    // 権限リクエスト、セッション制御コマンド（/clear, /cancel, /who, /status, /loop, /btw, /approve*, /deny）、
    // 実行中ターンの操舵（steering）が、何の兆候もなく到達不能になる。締め出しにはグループアクセスは不要:
    // 'single' と 'chat_thread' はダイレクトメッセージのセッションも共有するので、それらのスコープの
    // DM 専用チャネルも同じ行き止まりになる（'thread' が共有するのはグループセッションだけ。
    // ダイレクトメッセージは送信者が 1 人のチャットだから）。
    const sharedScope =
      config.sessionScope === 'thread' ||
      config.sessionScope === 'chat_thread' ||
      config.sessionScope === 'single';
    const dmSharedScope =
      config.sessionScope === 'single' || config.sessionScope === 'chat_thread';
    const groupAccess =
      config.groupPolicy !== undefined && config.groupPolicy !== 'disabled';
    if (
      sharedScope &&
      (groupAccess || dmSharedScope) &&
      (config.operators ?? []).length === 0
    ) {
      const where = groupAccess
        ? `group access is enabled with shared sessionScope '${config.sessionScope}'`
        : `sessionScope '${config.sessionScope}' makes every session shared, direct messages included`;
      process.stderr.write(
        `[QQ:${name}] WARNING: ${where}, but no operators are configured — no one can answer permission requests, run session-control commands, or steer an in-flight turn until 'operators' is set.\n`,
      );
    }

    // 【補足】外部からルーターが渡されなければ（単体動作モード）自前の SessionRouter を作る。
    // `??` は null/undefined のときだけ右辺を使う演算子、`?.` はオプショナルチェーン（null なら undefined）。
    const router =
      options?.router ??
      new SessionRouter(bridge, config.cwd, config.sessionScope, sessionsPath);

    super(name, config, bridge, {
      ...options,
      router,
      registerBridgeEvents: options?.registerBridgeEvents ?? !options?.router,
    });
    // 【補足】`as unknown as QQChannelConfig` は二段階の型アサーション（キャスト）。直接変換できない型同士を
    // 強制的に変換する TypeScript の書き方で、実行時の検証は行われない。
    this.qqConfig = config as unknown as QQChannelConfig;
    this.maxReconnectAttempts = this.qqConfig.maxReconnectAttempts ?? 20;
    this.maxFlushRetries = this.qqConfig.maxFlushRetries ?? 3;
    const raw = this.qqConfig.bufferFlushLength;
    if (
      raw !== undefined &&
      (!Number.isInteger(raw) || raw <= 0 || raw > QQChannel.MAX_BUFFER_LENGTH)
    ) {
      process.stderr.write(
        `[QQ:${this.name}] WARNING: invalid bufferFlushLength=${raw}, using default ${QQChannel.MAX_BUFFER_LENGTH}\n`,
      );
      this.qqConfig.bufferFlushLength = QQChannel.MAX_BUFFER_LENGTH;
    }
    const recallWindow = this.qqConfig.moderationRecallWindowMs;
    if (
      recallWindow !== undefined &&
      (!Number.isInteger(recallWindow) || recallWindow < -1)
    ) {
      process.stderr.write(
        `[QQ:${this.name}] WARNING: invalid moderationRecallWindowMs=${recallWindow}, using -1 (no time limit)\n`,
      );
      this.moderationRecallWindowMs = -1;
    } else {
      this.moderationRecallWindowMs = recallWindow ?? -1;
    }
    this.qqStatePath = join(stateDir, `${safeName}-state.json`);
    // In standalone mode (no external router), use the per-channel
    // sessions path so the channel owns its own session file.
    // 日本語訳: 単体動作モード（外部ルーターなし）では、チャネルごとの sessions パスを使い、
    // チャネルが自分専用のセッションファイルを所有する。
    this.globalSessionsPath = options?.router
      ? join(stateDir, 'sessions.json')
      : sessionsPath;
    this.sessionsBackupPath = join(
      stateDir,
      `${safeName}-sessions-backup.json`,
    );
    this.sessionsPurgedPath = join(
      stateDir,
      `${safeName}-sessions-purged.json`,
    );

    // Permanent textChunk listener for cron/non-prompt messages.
    // ChannelBase's prompt-path textChunk listener is only alive during
    // bridge.prompt(). Cron messages bypass prompt() so their textChunk
    // events arrive without a listener. This permanent listener catches them.
    // 日本語訳: cron / プロンプト外メッセージ用の常駐 textChunk リスナー。
    // ChannelBase のプロンプト経路の textChunk リスナーは bridge.prompt() の間しか生きていない。
    // cron のメッセージは prompt() を通らないので、その textChunk イベントはリスナーなしで届く。
    // この常駐リスナーがそれを受け止める。
    if (this.qqConfig['cron-msg-experimental']) {
      this._cronTextHandler = (sid, t) => this.handleCronTextChunk(sid, t);
      this.attachCronHandler();
    }
    this.registerModerationTools();
    this.registerFileTools();
    // Seal a stashed head on every bridge boundary, including the ones
    // ChannelBase suppresses while a cancel is pending.
    // 日本語訳: ブリッジの境界ごとにスタッシュ済みヘッドを封印する。キャンセル保留中に
    // ChannelBase が抑止する境界も含む。
    this.attachBridgeBoundarySeal();
  }

  // 【補足】cron（定期実行）経由で発生した textChunk を受け取るハンドラー（constructor で登録）。
  // setImmediate で現在のイベント処理が終わった後に回し、蓄積して 2 秒の無音（またはバッファ上限）で
  // flushCronEntry に送る。wasInCronFlow は発火時点の値を先に取っておき、遅延実行時の状態変化に左右されないようにする。
  private handleCronTextChunk(sessionId: string, text: string): void {
    const wasInCronFlow = this._inCronFlow > 0;
    setImmediate(() => {
      if (!this._ready) {
        process.stderr.write(
          `[QQ:${this.name}] Cron text chunk dropped (not ready): ${sanitizeLogText(text, 64)} for session ${sanitizeLogText(sessionId, 32)}\n`,
        );
        return;
      }
      if (!wasInCronFlow) return;
      // Sessions with an active prompt turn belong to the prompt path
      // (which delivers the response itself) — never capture their chunks
      // into the cron buffer. Keyed on activePromptSessions rather than
      // streamState (#6094): streamState can linger after a turn ends,
      // which would silently drop cron chunks.
      // 日本語訳: プロンプトのターンが進行中のセッションはプロンプト経路（応答を自分で配信する）に属するので、
      // そのチャンクを cron バッファに取り込んではならない。streamState ではなく activePromptSessions で
      // 判定する（#6094）: streamState はターン終了後も残ることがあり、cron のチャンクを黙って捨ててしまうため。
      if (this.activePromptSessions.has(sessionId)) return;
      let entry = this.cronBuffer.get(sessionId);
      if (!entry) {
        entry = { buffer: '', timer: null };
        this.cronBuffer.set(sessionId, entry);
      }
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
        if (entry.pendingRetry) {
          entry.buffer = entry.pendingRetry + entry.buffer;
          entry.pendingRetry = '';
        }
      }
      entry.buffer += text;
      const limit =
        this.qqConfig.bufferFlushLength ?? QQChannel.MAX_BUFFER_LENGTH;
      const delay = entry.buffer.length >= limit ? 0 : 2000;
      entry.timer = setTimeout(() => {
        // 【補足】`entry!` の `!` は非 null アサーション（「ここでは null/undefined ではない」とコンパイラに伝える）。
        // クロージャ内では let 変数の型の絞り込みが効かないために必要。
        entry!.timer = null;
        this.flushCronEntry(sessionId, entry!);
      }, delay).unref();
    });
  }

  /**
   * Flush `entry`'s accumulated cron text through the delivery ladder: one
   * send plus its two bounded retries. A successful attempt deletes the
   * entry when its buffer is empty, or re-arms the normal flush when a chunk
   * arrived while the send was in flight.
   *
   * 日本語
   * `entry` に蓄積された cron テキストを配信の段階（ラダー）に流す: 1 回の送信と、上限付きの 2 回のリトライ。
   * 試行が成功すると、バッファが空ならエントリを削除し、送信中に新しいチャンクが届いていれば
   * 通常のフラッシュを再設定する。
   * 【補足】リトライ間隔は 5 秒、その次は 5 秒または 10 秒（retryCount === 2 なら 10 秒）。
   * 恒久的なエラー（isPermanentDeliveryError）ならリトライせずに打ち切る。
   */
  private flushCronEntry(sessionId: string, entry: CronBufferEntry): void {
    const toFlush = entry.buffer;
    entry.buffer = '';
    if (toFlush) {
      const target = this.router.getTarget(sessionId);
      if (target) {
        this.sendMessageWithReplyContext(target.chatId, toFlush)
          .then((blocked) => {
            // A route-blocked send resolves without reaching the wire (see
            // resolveRoute), so the success body below would delete the
            // entry and silently lose toFlush. Route the block into the
            // .catch() below, which already retries a transient block and
            // drops a permanent one with a log.
            // 日本語訳: ルートでブロックされた送信は回線に届かないまま resolve する（resolveRoute 参照）ので、
            // 下の成功処理を実行するとエントリを削除して toFlush を黙って失ってしまう。そこでブロックを下の
            // .catch() に回す。.catch() は一時的なブロックはリトライし、恒久的なものはログを出して捨てる。
            if (blocked !== undefined) {
              throw blocked === 'permanent'
                ? new DeliveryError(
                    'FALLBACK_FAILED',
                    `outgoing route permanently blocked for ${target.chatId}`,
                  )
                : new Error('outgoing route unresolved');
            }
            this.settleCronFlushSuccess(sessionId, entry);
          })
          .catch((err) => {
            const code = err instanceof DeliveryError ? err.code : null;
            const codeStr = code ? ` (${code})` : '';
            process.stderr.write(
              `[QQ:${this.name}] Cron flush send error${codeStr}: ${sanitizeLogText(err instanceof Error ? err.message : String(err), 200)}\n`,
            );
            if (isPermanentDeliveryError(err)) {
              this.dropCronEntryOrRearm(sessionId, entry);
              return;
            }
            entry.pendingRetry = toFlush;
            entry.retryCount = 1;
            if (entry.timer) {
              clearTimeout(entry.timer);
            }
            entry.timer = setTimeout(() => {
              entry.timer = null;
              entry.pendingRetry = '';
              // Guard: if cronBuffer entry was removed (e.g., group deleted),
              // bail out instead of sending to a deleted group.
              // 日本語訳: ガード: cronBuffer のエントリが削除されていたら（例: グループが削除された）、
              // 削除されたグループに送らずに中断する。
              if (this.cronBuffer.get(sessionId) !== entry) {
                return;
              }
              const retryTarget = this.router.getTarget(sessionId);
              if (!retryTarget) {
                process.stderr.write(
                  `[QQ:${this.name}] Cron flush dropped after retry: no target for session ${sanitizeLogText(sessionId, 32)}` +
                    (entry.buffer
                      ? `, kept ${entry.buffer.length} chars that arrived during the retries for a later flush\n`
                      : '\n'),
                );
                this.dropCronEntryOrRearm(sessionId, entry);
                return;
              }
              this.sendMessageWithReplyContext(retryTarget.chatId, toFlush)
                .then((blocked) => {
                  // A route-blocked send resolves without reaching the wire,
                  // so throw it into the .catch() below instead of running
                  // the success body and dropping toFlush.
                  // 日本語訳: ルートでブロックされた送信は回線に届かずに resolve するので、成功処理を実行して
                  // toFlush を捨てる代わりに、下の .catch() に投げる。
                  if (blocked !== undefined) {
                    throw blocked === 'permanent'
                      ? new DeliveryError(
                          'FALLBACK_FAILED',
                          `outgoing route permanently blocked for ${retryTarget.chatId}`,
                        )
                      : new Error('outgoing route unresolved');
                  }
                  entry.pendingRetry = '';
                  this.settleCronFlushSuccess(sessionId, entry);
                })
                .catch((retryErr) => {
                  const retryCode =
                    retryErr instanceof DeliveryError ? retryErr.code : null;
                  const retryCodeStr = retryCode ? ` (${retryCode})` : '';
                  process.stderr.write(
                    `[QQ:${this.name}] Cron flush retry failed${retryCodeStr}: ${sanitizeLogText(retryErr instanceof Error ? retryErr.message : String(retryErr), 200)}\n`,
                  );
                  entry.pendingRetry = '';
                  if (isPermanentDeliveryError(retryErr)) {
                    this.dropCronEntryOrRearm(sessionId, entry);
                    return;
                  }
                  // Transient error on retry (RATE_LIMITED, etc.) — re-schedule with backoff
                  // 日本語訳: リトライ時の一時的エラー（RATE_LIMITED など）— バックオフを付けて再スケジュールする。
                  entry.retryCount = (entry.retryCount ?? 1) + 1;
                  if (entry.timer) {
                    clearTimeout(entry.timer);
                  }
                  entry.pendingRetry = toFlush;
                  entry.timer = setTimeout(
                    () => {
                      entry.timer = null;
                      entry.pendingRetry = '';
                      if (this.cronBuffer.get(sessionId) !== entry) {
                        return;
                      }
                      const retryTarget2 = this.router.getTarget(sessionId);
                      if (!retryTarget2) {
                        process.stderr.write(
                          `[QQ:${this.name}] Cron flush dropped after retry: no target for session ${sanitizeLogText(sessionId, 32)}` +
                            (entry.buffer
                              ? `, kept ${entry.buffer.length} chars that arrived during the retries for a later flush\n`
                              : '\n'),
                        );
                        this.dropCronEntryOrRearm(sessionId, entry);
                        return;
                      }
                      this.sendMessageWithReplyContext(
                        retryTarget2.chatId,
                        toFlush,
                      )
                        .then((blocked) => {
                          // Same as the first retry: a route-blocked send
                          // resolves without reaching the wire, so throw it
                          // into the .catch() below rather than running the
                          // success body and dropping toFlush.
                          // 日本語訳: 1 回目のリトライと同じ: ルートでブロックされた送信は回線に届かずに resolve するので、
                          // 成功処理を実行して toFlush を捨てるのではなく、下の .catch() に投げる。
                          if (blocked !== undefined) {
                            throw blocked === 'permanent'
                              ? new DeliveryError(
                                  'FALLBACK_FAILED',
                                  `outgoing route permanently blocked for ${retryTarget2.chatId}`,
                                )
                              : new Error('outgoing route unresolved');
                          }
                          entry.pendingRetry = '';
                          this.settleCronFlushSuccess(sessionId, entry);
                        })
                        .catch((err2) => {
                          const code2 =
                            err2 instanceof DeliveryError ? err2.code : null;
                          const code2Str = code2 ? ` (${code2})` : '';
                          process.stderr.write(
                            `[QQ:${this.name}] Cron flush re-retry failed${code2Str}: ${sanitizeLogText(err2 instanceof Error ? err2.message : String(err2), 200)}, toFlush=${toFlush.length}, session=${sanitizeLogText(sessionId, 32)}\n`,
                          );
                          entry.pendingRetry = '';
                          if (isPermanentDeliveryError(err2)) {
                            this.dropCronEntryOrRearm(sessionId, entry);
                            return;
                          }
                          // Transient error: retries exhausted after 3 total
                          // attempts. Text that arrived while the failed sends
                          // were in flight was never attempted, so report it as
                          // kept for the re-armed flush rather than dropped.
                          // 日本語訳: 一時的エラー: 計 3 回の試行でリトライを使い果たした。失敗した送信の最中に届いたテキストは
                          // 一度も送信を試みていないので、捨てたのではなく再設定したフラッシュのために保持したと報告する。
                          const residual =
                            this.cronBuffer.get(sessionId) === entry
                              ? entry.buffer.length
                              : 0;
                          process.stderr.write(
                            `[QQ:${this.name}] Cron flush retries exhausted, dropped ${toFlush.length} chars for session ${sanitizeLogText(sessionId, 32)}` +
                              (residual > 0
                                ? `, kept ${residual} chars that arrived during the retries for a later flush\n`
                                : '\n'),
                          );
                          this.dropCronEntryOrRearm(sessionId, entry);
                        });
                    },
                    entry.retryCount === 2 ? 10000 : 5000,
                  );
                  entry.timer.unref();
                });
            }, 5000);
            entry.timer.unref();
          });
        return;
      }
    }
    process.stderr.write(
      `[QQ:${this.name}] Cron flush dropped: no target for session ${sanitizeLogText(sessionId, 32)}, lost ${toFlush.length} chars\n`,
    );
    this.cronBuffer.delete(sessionId);
  }

  /**
   * Terminal failure of a cron flush. Text that arrived while the failed send
   * was in flight was never attempted, so it must not be dropped with the
   * entry: re-arm the normal flush for that residual, exactly like the success
   * tail. An entry that no longer owns the session was already replaced, so its
   * successor's text is left alone, and an entry with an empty residual has
   * nothing left to deliver — both go.
   *
   * 日本語
   * cron フラッシュの最終的な失敗。失敗した送信の最中に届いたテキストは一度も送られていないので、
   * エントリと一緒に捨ててはならない: 成功時の後処理と全く同じく、その残余に対して通常のフラッシュを
   * 再設定する。セッションをもう所有していないエントリは既に置き換えられているので後継のテキストには
   * 手を付けず、残余が空のエントリは配信するものがない — どちらも削除する。
   */
  private dropCronEntryOrRearm(
    sessionId: string,
    entry: CronBufferEntry,
  ): void {
    if (this.cronBuffer.get(sessionId) !== entry) return;
    if (entry.buffer) {
      this.armCronFlush(sessionId, entry);
      return;
    }
    this.cronBuffer.delete(sessionId);
  }

  /**
   * Tail of a successful cron send. If the entry still owns the session and
   * a chunk arrived while the send was in flight, arm the normal flush for
   * that residual; otherwise drop the entry once its buffer is empty.
   *
   * 日本語
   * cron 送信成功時の後処理。エントリがまだセッションを所有していて、送信中にチャンクが届いていれば
   * その残余に対して通常のフラッシュを設定する。そうでなければバッファが空になった時点でエントリを捨てる。
   */
  private settleCronFlushSuccess(
    sessionId: string,
    entry: CronBufferEntry,
  ): void {
    if (this.cronBuffer.get(sessionId) !== entry) return;
    if (entry.buffer) {
      this.armCronFlush(sessionId, entry);
      return;
    }
    this.cronBuffer.delete(sessionId);
  }

  /**
   * Arm the normal 2s idle flush (immediate at the buffer length limit) for
   * `entry`, unless one is already armed. The callback re-checks that the
   * entry still owns the session before flushing.
   *
   * 日本語
   * `entry` に対して通常の 2 秒アイドルフラッシュ（バッファ長が上限に達していれば即時）を設定する。
   * 既に設定済みなら何もしない。コールバックはフラッシュ前に、エントリがまだセッションを所有しているか
   * 再確認する。
   * 【補足】`.unref()` はこのタイマーがプロセス終了を妨げないようにする Node.js の機能。
   */
  private armCronFlush(sessionId: string, entry: CronBufferEntry): void {
    if (entry.timer) return;
    const limit =
      this.qqConfig.bufferFlushLength ?? QQChannel.MAX_BUFFER_LENGTH;
    const delay = entry.buffer.length >= limit ? 0 : 2000;
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (this.cronBuffer.get(sessionId) !== entry) return;
      this.flushCronEntry(sessionId, entry);
    }, delay).unref();
  }

  /**
   * Public gate for external cron/scheduler integration.
   * Wraps a cron message flow to activate `_inCronFlow` so that
   * `textChunk` events are captured into the cron accumulation buffer.
   * Uses a depth counter (not boolean) so concurrent cron flows
   * don't stomp each other's `_inCronFlow` state.
   * Always decrements `_inCronFlow` in a `finally` block.
   *
   * 日本語
   * 外部の cron / スケジューラー連携用の公開ゲート。
   * cron のメッセージフローを包んで `_inCronFlow` を有効にし、`textChunk` イベントが
   * cron の蓄積バッファに取り込まれるようにする。
   * boolean ではなく深さカウンターを使うので、同時実行される cron フロー同士が
   * `_inCronFlow` の状態を踏みつぶし合わない。
   * `finally` ブロックで必ず `_inCronFlow` を減らす。
   */
  async runCronFlow(fn: () => Promise<void>): Promise<void> {
    this._inCronFlow++;
    try {
      await fn();
    } finally {
      if (this._inCronFlow > 0) this._inCronFlow--;
    }
  }
  /**
   * Override setBridge to re-attach the permanent `_cronTextHandler`
   * after bridge crash-recovery, and to re-register the moderation tools and
   * the file tool: they live on the bridge instance, so a fresh bridge starts
   * without them.
   *
   * 日本語
   * setBridge をオーバーライドし、ブリッジのクラッシュ復旧後に常駐の `_cronTextHandler` を付け直し、
   * モデレーションツールとファイルツールを再登録する: これらはブリッジのインスタンス上にあるので、
   * 新しいブリッジはそれらを持たない状態で始まる。
   * 【補足】`override` 修飾子は親クラスのメソッドを上書きしていることを明示する（Java の @Override 相当だが、
   * tsconfig の noImplicitOverride 等でコンパイル時に検査される）。
   */
  override setBridge(bridge: ChannelAgentBridge): void {
    this.detachCronHandler();
    this.detachBridgeBoundarySeal();
    super.setBridge(bridge);
    this.attachCronHandler();
    this.registerModerationTools();
    this.registerFileTools();
    this.attachBridgeBoundarySeal();
  }

  // ── ChannelBase interface ──────────────────────────────────────
  // ── ChannelBase インターフェースの実装 ──

  // 【補足】接続処理。ChannelBase の利用側（チャネル起動処理）から呼ばれ、再接続時にも再実行される。
  // 流れ: (1) 状態リセット → (2) instructions（システムプロンプト追記）が未設定なら既定の中国語プロンプトを設定
  // → (3) 最大 3 回、アクセストークン取得とゲートウェイ（WebSocket）接続を試み READY を待つ。
  async connect(): Promise<void> {
    // Clear any pending reconnect timer from a previous disconnect/reconnect
    // chain — connect() is an explicit call and should not race with stale
    // reconnectWithRetry timeouts.
    // 日本語訳: 前回の切断/再接続チェーンで保留中の再接続タイマーがあればクリアする —
    // connect() は明示的な呼び出しなので、古い reconnectWithRetry のタイムアウトと競合してはならない。
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this._reconnectId++;
    this.disposed = false;
    this.reconnectAttempts = 0;
    this.serverRequestedReconnect = false;
    this.tryResume = false;
    if (!this.config.instructions) {
      // 【補足】既定のシステム指示（中国語）。要旨: 「QQ Bot 経由で会話する AI アシスタントである。
      // Markdown 可。接頭辞 [atMention=true/false] は @ されたかどうかを示す。以下の規則はグループチャットのみ
      // （C2C の私信では常に普通に返信）。@ されていなければ雑談なら口を挟んでよいが、真面目な議論や
      // 不確かなときは沈黙。@ されていても、単なる言及・引用・間接的な呼びかけ・からかいには沈黙する。
      // 起こされたら『ここにいます』のような空返事をせず直接作業し、終わったら静かに戻る。」
      // `...(条件 ? [X] : [])` は条件付きで配列要素を追加するスプレッド構文の定番パターン。
      const parts: string[] = [
        '## QQ Bot Channel',
        '',
        '你是通过 QQ Bot 与用户对话的 AI 助手。',
        '支持 Markdown 格式，回复自然流畅即可。',
        '消息前缀 [atMention=true] 表示该消息 @了你，[atMention=false] 表示未 @你。',
        ...(this.qqConfig.forwardBotMessages === true
          ? [FORWARD_BOT_INSTRUCTION]
          : []),
        NOREPLY_INSTRUCTION,
        '',
        '以下规则仅适用于群聊消息。C2C 私聊中请始终正常回复。',
        '## 群聊唤醒与静默规则',
        '',
        '### 当 [atMention=false] — 未 @你',
        '由你自主判断当前聊天氛围是否适合插嘴：',
        '- 闲聊/调侃/玩梗 → 可以接茬，风趣即可',
        '- 严肃讨论/事务协商 → 保持沉默',
        '- 不确定 → 沉默',
        '',
        '### 当 [atMention=true] — @了你',
        '先去掉 @标签和你的名字，剩下的内容是对你的提问或指令吗？',
        '',
        '以下场景即使 @了你也必须沉默：',
        '1. 纯提及/陈述 — "QwenCode 好像变聪明了"',
        '2. 转述/引用 — "刚才 QwenCode 给的方案可以"',
        '3. 间接呼叫 — "@李四 你让 QwenCode 查下"',
        '4. 调侃/试探 — "这事 QwenCode 肯定不知道"',
        '',
        '### 回复准则',
        '- 被唤醒后直接做事，禁止"我在"等占位回复',
        '- 一条消息 @多人时，只有明确指派给你才接',
        '- 不确认时先沉默',
        '- 完成对话后立刻回归静默',
      ];
      // Only inject @mention format instructions when the operator has
      // opted in (default: enabled). When disabled, the model receives
      // no <@OPENID> tags and has no way to @mention, so the instructions
      // are unnecessary and would confuse the model.
      // 日本語訳: 運用者がオプトインしている場合（既定: 有効）だけ @メンション形式の指示を注入する。
      // 無効時はモデルに <@OPENID> タグが渡されず @メンションする手段もないので、指示は不要でモデルを混乱させるだけ。
      // 【補足】追加される指示の要旨: 「<@OPENID> タグはメンバーの QQ 識別子。送信者行 [ニックネーム(OPENID)] の
      // ] 直前の括弧内が 32 桁 16 進の OPENID で、返信で <@OPENID> と書けばその人を @ できる。ニックネーム中の
      // 括弧は OPENID ではない。」
      if (this.qqConfig.allowMention !== false) {
        parts.push(
          '',
          '## @提及格式',
          '',
          '消息内容中的 <@OPENID> 标签代表群成员的 QQ 标识。',
          '消息前缀 [昵称(OPENID)] 中紧邻 ] 之前的括号内是该发送者的 32 位十六进制 OPENID，可用 <@OPENID> 回复时 @他。',
          '注意：群成员昵称可能本身包含括号或特殊字符，昵称中的括号内容不是 OPENID，请勿使用。',
          '当其他群成员 @你（机器人）时，消息内容中会出现 <@你的BotOPENID> 标签，这代表该消息是 @给你的。机器人自己的 OPENID 将在连接建立后告知。',
          '你可以在回复中使用 <@OPENID> 格式来 @提及特定的群成员。',
          '例如：回复 "<@ABC123DEF456> 你好" 会在群里 @该成员。',
        );
      }
      this.config.instructions = parts.join('\n');
    } else if (this.qqConfig.forwardBotMessages === true) {
      // Operator-supplied instructions replace the default prompt wholesale,
      // which would drop the feature's own brake (what `[bot]` means and how to
      // stay silent). Attach it to the operator text. Per-line `includes` guard
      // makes the append idempotent: connect() re-runs on every reconnect.
      // 日本語訳: 運用者が指定した instructions は既定のプロンプトを丸ごと置き換えるので、この機能自身の
      // ブレーキ（`[bot]` の意味と黙る方法）が失われてしまう。そこで運用者のテキストに付け足す。
      // 行ごとの `includes` チェックで追記を冪等にしている: connect() は再接続のたびに再実行されるため。
      const supplements = [FORWARD_BOT_INSTRUCTION, NOREPLY_INSTRUCTION];
      const existing = this.config.instructions;
      const missing = supplements.filter((line) => !existing.includes(line));
      if (missing.length > 0) {
        this.config.instructions = [existing, ...missing].join('\n');
      }
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await this.fetchToken();
        await this.connectGateway();
        // Register beforeExit hook so the unref'd debounce timer's unflushed
        // state is persisted when the event loop drains naturally. Does NOT
        // fire for SIGKILL, OOM kills, or uncaughtException.
        // 日本語訳: beforeExit フックを登録し、unref 済みデバウンスタイマーの未フラッシュ状態を、
        // イベントループが自然に空になったときに永続化する。SIGKILL・OOM キル・uncaughtException では発火しない。
        if (this.beforeExitHook) {
          process.off('beforeExit', this.beforeExitHook);
        }
        this.beforeExitHook = () => this.flushQQState();
        process.on('beforeExit', this.beforeExitHook);
        this.startReplyMsgIdCleanup();
        return;
      } catch (e: unknown) {
        if (attempt < 2) {
          const msg = e instanceof Error ? e.message : String(e);
          process.stderr.write(
            `[QQ:${this.name}] Connect attempt ${attempt + 1} failed: ${sanitizeLogText(msg, 200)}, retrying...\n`,
          );
          await this.sleep(2000);
        } else {
          // Final attempt: wrap the connection error with sanitized text.
          // The sanitizeLogText path is exercised by the existing connect gateway
          // retry tests in send.test.ts (gateway reconnect timer block).
          // 日本語訳: 最終試行: 接続エラーを無害化したテキストで包み直す。
          // sanitizeLogText の経路は send.test.ts の既存のゲートウェイ接続リトライテスト
          // （ゲートウェイ再接続タイマーのブロック）で検証されている。
          // 【補足】`{ cause: e }` は ES2022 の Error cause。元の例外を連鎖として保持する（Java の new Exception(msg, cause) 相当）。
          throw new Error(
            sanitizeLogText(e instanceof Error ? e.message : String(e), 200),
            { cause: e },
          );
        }
      }
    }
  }

  // 【補足】受信エンベロープの処理（ChannelBase.handleInbound の上書き）。受信メッセージに対応する返信文脈が
  // あれば AsyncLocalStorage.run() でそれを「現在の文脈」として設定してから親の処理を呼ぶ。
  // これでエージェント処理中の sendMessage やツールが、どのメッセージへの返信か（msg_id）を参照できる。
  override async handleInbound(envelope: Envelope): Promise<void> {
    const context = envelope.messageId
      ? this.replyContextByMessageId.get(envelope.messageId)
      : undefined;
    if (!context || context.chatId !== envelope.chatId) {
      await super.handleInbound(envelope);
      return;
    }
    await this.inboundReplyContext.run(context, () =>
      super.handleInbound(envelope),
    );
  }

  // 【補足】能動送信（ユーザーの発言なしにこちらから送る: ループ/webhook/バックグラウンド結果）に対応していることを宣言する。
  override supportsProactiveSend(): boolean {
    return true;
  }

  /**
   * A group whose active-message toggle is known to be off rejects every
   * proactive send, so loops/webhooks/background results must not target it.
   * Direct messages never consult the group toggle map.
   *
   * The chat type comes from `chatTypeFor` (not `chatTypeMap`) so a group
   * declared only in the channel config is gated on the same type `resolveRoute`
   * routes on. A target explicitly marked as a group whose type has not been
   * learned yet is rejected here: the send would otherwise die on the wire
   * after a full unattended turn was spent.
   *
   * 日本語
   * 能動メッセージのトグルがオフだと分かっているグループは、すべての能動送信を拒否するので、
   * ループ/webhook/バックグラウンド結果をそこに向けてはならない。ダイレクトメッセージはグループの
   * トグルマップを参照しない。
   *
   * チャットの種類は `chatTypeMap` ではなく `chatTypeFor` から得るので、チャネル設定でのみ宣言された
   * グループも `resolveRoute` が振り分けに使うのと同じ種類で判定される。明示的にグループと指定された
   * ターゲットで、種類がまだ判明していないものはここで拒否する: さもないと無人のターン 1 回分を
   * 丸ごと消費した後に、送信が回線上で失敗することになる。
   */
  protected override supportsProactiveTarget(target: SessionTarget): boolean {
    if (!super.supportsProactiveTarget(target)) return false;
    const chatType = this.chatTypeFor(target.chatId);
    if (target.isGroup === true && chatType !== 'group') return false;
    const isGroup = target.isGroup === true || chatType === 'group';
    return !isGroup || this.groupActiveMsgEnabled.get(target.chatId) !== false;
  }

  protected override canDeliverBackgroundWorkflow(
    target: SessionTarget,
  ): boolean {
    return this.supportsProactiveTarget(target);
  }

  // 【補足】ChannelBase の抽象メソッド sendMessage の実装。返信先の決め方:
  // AsyncLocalStorage の受信文脈（同じチャット宛てなら）を最優先し、なければそのチャットの最新 replyMsgId を使う。
  // `{ chatId, ...latest }` はオブジェクトのスプレッド（プロパティのコピー）。
  async sendMessage(chatId: string, text: string): Promise<void> {
    const inboundContext = this.inboundReplyContext.getStore();
    const latest = this.replyMsgId.get(chatId);
    const replyContext =
      inboundContext?.chatId === chatId
        ? inboundContext
        : latest
          ? { chatId, ...latest }
          : undefined;
    await this.sendMessageWithReplyContext(chatId, text, replyContext);
  }

  // 【補足】スレッド宛て送信。QQ にはスレッドがないので _threadId は無視し（先頭 `_` は未使用引数の慣習）、
  // sendMessage と同じ方法で返信先を決めて送る。
  protected override async sendThreadMessage(
    chatId: string,
    _threadId: string | undefined,
    text: string,
    sourceLabel?: string,
  ): Promise<void> {
    const inboundContext = this.inboundReplyContext.getStore();
    const latest = this.replyMsgId.get(chatId);
    const replyContext =
      inboundContext?.chatId === chatId
        ? inboundContext
        : latest
          ? { chatId, ...latest }
          : undefined;
    await this.sendMessageWithReplyContext(
      chatId,
      text,
      replyContext,
      sourceLabel,
    );
  }

  /**
   * Proactive deliveries are unattended. Four callers reach this override —
   * the loop prompt, the webhook-task prompt, background/named-task response
   * delivery (deliverBackgroundResponseToTarget), and the daemon's
   * deliverProactive. All of them send as active messages with no reply
   * anchor: an unattended delivery must not inherit a chat-level reply anchor,
   * because QQ would accept it as a passive reply (msg_id/msg_seq) and the
   * active-message toggle would not apply.
   *
   * 日本語
   * 能動配信は無人で行われる。この上書きに到達する呼び出し元は 4 つ — ループのプロンプト、webhook タスクの
   * プロンプト、バックグラウンド/名前付きタスクの応答配信（deliverBackgroundResponseToTarget）、
   * デーモンの deliverProactive。いずれも返信アンカーなしの能動メッセージとして送る: 無人の配信が
   * チャット単位の返信アンカーを継承してはならない。QQ はそれを受動返信（msg_id/msg_seq）として受け付けてしまい、
   * 能動メッセージのトグルが効かなくなるため。
   */
  protected override async pushProactive(
    target: SessionTarget,
    text: string,
    sourceLabel?: string,
  ): Promise<void> {
    try {
      const blocked = await this.sendMessageWithReplyContext(
        target.chatId,
        text,
        undefined,
        sourceLabel,
      );
      // A route-blocked send resolves without throwing and never reaches the
      // wire (see resolveRoute), while runLoopPrompt has already marked the
      // delivery started — returning here would record an undelivered loop as
      // delivered. Keep the block's class: the daemon's proactive-delivery arm
      // maps `permanent` to `channel_delivery_rejected` via
      // classifyChannelDeliveryError. The loop scheduler counts any failure
      // alike.
      // 日本語訳: ルートでブロックされた送信は例外を投げずに resolve し、回線には届かない（resolveRoute 参照）。
      // 一方 runLoopPrompt は既に配信開始を記録しているので、ここで return すると未配信のループを配信済みと
      // 記録してしまう。ブロックの分類を保つ: デーモンの能動配信側は classifyChannelDeliveryError で
      // `permanent` を `channel_delivery_rejected` に対応付ける。ループのスケジューラーはどの失敗も同様に数える。
      if (blocked !== undefined) {
        throw new ChannelProactiveDeliveryError(
          blocked,
          `outgoing route unresolved (${blocked}) for ${target.chatId}`,
        );
      }
    } catch (err) {
      // A permanent delivery code keeps its class: the daemon's
      // proactive-delivery arm maps `permanent` to `channel_delivery_rejected`
      // via classifyChannelDeliveryError, and the loop scheduler counts any
      // failure alike. RATE_LIMITED and any other error stay untouched, so
      // base's pushProactiveDelivery wrapper labels them retryable.
      // 日本語訳: 恒久的な配信コードは分類を保つ: デーモンの能動配信側は classifyChannelDeliveryError で
      // `permanent` を `channel_delivery_rejected` に対応付け、ループのスケジューラーはどの失敗も同様に数える。
      // RATE_LIMITED やその他のエラーはそのままにするので、基底クラスの pushProactiveDelivery ラッパーが
      // リトライ可能とラベル付けする。
      if (isPermanentDeliveryError(err)) {
        throw new ChannelProactiveDeliveryError('permanent', err.message, {
          cause: err,
        });
      }
      throw err;
    }
  }

  /**
   * Background/named-task responses are unattended too, so they must never
   * fall back to the anchored passive reply that base's
   * `deliverBackgroundReply` would produce when the target gate fails: a
   * toggle-off group would silently receive the response as a passive reply
   * (msg_id/msg_seq), exactly what the active-message toggle is meant to
   * block. Route every target through `pushProactive`; a target that cannot
   * receive active messages then fails permanently instead of being delivered
   * anyway. Base's fallback stays for attended replies.
   *
   * 日本語
   * バックグラウンド/名前付きタスクの応答も無人なので、ターゲットのゲートが失敗したときに基底クラスの
   * `deliverBackgroundReply` が作るアンカー付き受動返信へフォールバックしてはならない: トグルがオフの
   * グループが応答を受動返信（msg_id/msg_seq）として黙って受け取ってしまい、まさに能動メッセージの
   * トグルが防ぐべきことになる。すべてのターゲットを `pushProactive` 経由にする。能動メッセージを
   * 受け取れないターゲットは、配信されてしまうのではなく恒久的に失敗する。基底クラスのフォールバックは
   * 有人の返信用に残す。
   */
  protected override async deliverBackgroundResponseToTarget(
    _sessionId: string,
    text: string,
    delivery: { target: SessionTarget; sourceLabel?: string },
  ): Promise<void> {
    await this.pushProactive(delivery.target, text, delivery.sourceLabel);
  }

  /**
   * The reply context a session's next response would carry: the inbound
   * message the turn is answering, resolved through the turn-scoped
   * activePrompts entry. Read by sendResponseMessage and captured once by
   * deliverCancelledStash, which re-attempts a delivery after that entry may
   * already belong to a successor turn.
   *
   * 日本語
   * セッションの次の応答が持つ返信文脈: そのターンが答えている受信メッセージを、ターン単位の
   * activePrompts エントリ経由で解決する。sendResponseMessage が読み、deliverCancelledStash が 1 回だけ取得する
   * （deliverCancelledStash は、そのエントリが既に後続ターンのものになっているかもしれない時点で配信を再試行するため）。
   */
  private resolveResponseReplyContext(
    sessionId: string,
  ): QQReplyContext | undefined {
    const messageId = this.getResponseMessageId(sessionId);
    return messageId ? this.replyContextByMessageId.get(messageId) : undefined;
  }

  // 【補足】エージェント応答の送信（ChannelBase から呼ばれる）。セッションの現在ターンの受信メッセージに返信する。
  protected override async sendResponseMessage(
    chatId: string,
    text: string,
    sessionId: string,
    sourceLabel?: string,
  ): Promise<void> {
    await this.sendMessageWithReplyContext(
      chatId,
      text,
      this.resolveResponseReplyContext(sessionId),
      sourceLabel ?? this.getResponseSourceLabel(sessionId),
    );
  }

  // 【補足】テキスト送信の中核。ほぼすべての送信経路（sendMessage / ストリーミングのフラッシュ / cron /
  // 能動送信）がここに集まる。手順:
  //   0. `<noreply>` だけなら送らない（モデルが「返信しない」を選んだ）
  //   1. resolveRoute でチャットの種類（c2c/group）と API パスを決める（失敗時は SendBlock を返す）
  //   2. 返信先 msg_id を決める（msgIdOverride > replyContext の順。いずれも 5 分の TTL を確認）
  //   3. msg_id なし（能動送信）でグループの能動メッセージが無効なら ACTIVE_MSG_DISABLED を投げる
  //   4. STEP 1: 受動 Markdown 送信（msg_id + msg_seq 付き）
  //   5. 失敗したら msg_seq を巻き戻し、STEP 2: 能動 Markdown → STEP 3: 能動プレーンテキストと段階的に代替
  // 戻り値: 送れたら undefined、ルート解決で止まったら 'transient' / 'permanent'。失敗は DeliveryError を投げる。
  private async sendMessageWithReplyContext(
    chatId: string,
    text: string,
    replyContext?: QQReplyContext,
    sourceLabel?: string,
    msgIdOverride?: string,
    msgIdOverrideTimestamp?: number,
  ): Promise<SendBlock | undefined> {
    // <noreply> suppression （<noreply> の抑止）
    if (text.trim() === '<noreply>') {
      process.stderr.write(
        `[QQ:${this.name}] <noreply> skipped for ${sanitizeLogText(chatId, 64)}\n`,
      );
      return undefined;
    }
    const outgoingText = this.formatMarkdownAttributedText(text, sourceLabel);
    const plainOutgoingText = this.formatAttributedText(text, sourceLabel);

    const route = await this.resolveRoute(chatId);
    // resolveRoute names the class next to the guard that produced it; the
    // caller only forwards it, so a new guard cannot silently default to a
    // retryable class here.
    // 日本語訳: resolveRoute はブロックの分類を、それを生んだガードのすぐ横で決める。呼び出し側はそれを
    // 転送するだけなので、新しいガードを足してもここで黙ってリトライ可能な分類に既定化されることはない。
    // 【補足】`'block' in route` は in 演算子による型の絞り込み（narrowing）。route は判別可能なユニオン型。
    if ('block' in route) return route.block;

    // msgIdOverride is the per-session reply anchor captured when a streaming
    // response started (PR #8241). It takes precedence over the reply context
    // so a concurrent message (same chat, other user) that overwrote the
    // chat-level entry mid-stream cannot re-parent this session's chunks onto
    // that message. When absent, use the explicit reply context — the
    // async-local inbound context, the active prompt's message, or the
    // chat-level latest entry resolved by the caller.
    //
    // The override is TTL-checked against its capture time, exactly like the
    // reply-context entry below: a streamState entry can outlive the 300s
    // window on the deferred/parked paths, and its anchor must then expire to
    // an unanchored active send (a slow turn must never keep sending chunks
    // with an expired msg_id). A supplied override always forces `entry`
    // undefined — an expired one must NOT fall back to the reply context or
    // the chat-level entry, which would re-parent the send onto the message
    // this parameter exists to avoid.
    // 日本語訳: msgIdOverride は、ストリーミング応答の開始時に取得したセッション単位の返信アンカー（PR #8241）。
    // 返信文脈より優先されるので、ストリーム途中で並行メッセージ（同じチャット、別ユーザー）がチャット単位の
    // エントリを上書きしても、このセッションのチャンクがそのメッセージに付け替えられない。
    // 無い場合は明示的な返信文脈を使う — 非同期ローカルの受信文脈、実行中プロンプトのメッセージ、
    // または呼び出し側が解決したチャット単位の最新エントリ。
    //
    // 上書き値は下の返信文脈エントリと全く同じく、取得時刻に対して TTL を確認する: 延期/保留経路では
    // streamState エントリが 300 秒の期間を超えて残り得るので、そのアンカーはアンカーなしの能動送信に
    // 失効させなければならない（遅いターンが失効した msg_id でチャンクを送り続けてはならない）。
    // 上書き値が渡されたら `entry` は常に undefined にする — 失効した上書き値が返信文脈やチャット単位の
    // エントリにフォールバックしてはならない。それはこのパラメータが避けるために存在する、
    // 別メッセージへの付け替えそのものだから。
    const overrideFresh =
      msgIdOverride !== undefined &&
      msgIdOverrideTimestamp !== undefined &&
      Date.now() - msgIdOverrideTimestamp < QQChannel.REPLY_MSG_ID_TTL_MS;
    const entry =
      msgIdOverride !== undefined || replyContext?.chatId !== chatId
        ? undefined
        : replyContext;
    const msgId = overrideFresh
      ? msgIdOverride
      : entry && Date.now() - entry.timestamp < QQChannel.REPLY_MSG_ID_TTL_MS
        ? entry.msgId
        : undefined;
    if (msgIdOverride !== undefined && !overrideFresh) {
      process.stderr.write(
        `[QQ:${this.name}] per-session reply anchor expired for ${sanitizeLogText(chatId, 64)}, sending without msg_id\n`,
      );
    }
    if (entry && !msgId) {
      process.stderr.write(
        `[QQ:${this.name}] replyMsgId entry expired for ${sanitizeLogText(chatId, 64)}, reply context expired, sending without msg_id\n`,
      );
      // A streaming reply anchored to this msgId may still be in flight
      // (per-session msgId): deleteReplyContext keeps its msg_seq counter
      // alive while a live session is still anchored to it.
      // 日本語訳: この msgId にアンカーされたストリーミング返信がまだ送信中かもしれない
      // （セッション単位の msgId）: deleteReplyContext は、生きたセッションがまだアンカーしている間は
      // その msg_seq カウンターを残す。
      this.deleteReplyContext(entry);
      this.saveQQState();
    }

    // Respect QQ Bot active-message toggle: when a group admin disables
    // active messages, drop outbound sends silently to avoid platform-policy
    // violations. Only applies to active sends (no msgId — passive replies
    // to @-bot messages must still be delivered).
    // 日本語訳: QQ Bot の能動メッセージのトグルを尊重する: グループ管理者が能動メッセージを無効にしたら、
    // プラットフォームのポリシー違反を避けるため送信を落とす。能動送信（msgId なし）にだけ適用する —
    // Bot への @ メッセージに対する受動返信は引き続き配信しなければならない。
    if (!msgId && this.groupActiveMsgEnabled.get(chatId) === false) {
      const cronCtx = this._inCronFlow ? ' (cron flow discarded)' : '';
      process.stderr.write(
        `[QQ:${this.name}] sendMessage blocked: active messages disabled for ${sanitizeLogText(chatId, 64)}${cronCtx}\n`,
      );
      throw new DeliveryError(
        'ACTIVE_MSG_DISABLED',
        `Active messages disabled for ${sanitizeLogText(chatId, 64)}`,
      );
    }

    let nextSeq = 0;
    let rollbackApplied = false;
    try {
      // ── STEP 1: Passive markdown attempt ──
      // ── STEP 1: 受動 Markdown 送信の試行 ──
      // 【補足】msg_type: 2 は Markdown、0 はプレーンテキスト。msg_seq は同じ msg_id への何通目の返信かを表す連番で、
      // 送信前に払い出しておき、失敗したら巻き戻す（rollback）。
      const passiveBody: Record<string, unknown> = {
        msg_type: 2,
        markdown: { content: outgoingText },
      };
      nextSeq = msgId ? (this.msgSeqMap.get(msgId) ?? 0) + 1 : 0;
      if (msgId) {
        this.msgSeqMap.set(msgId, nextSeq);
        passiveBody['msg_id'] = msgId;
        passiveBody['msg_seq'] = nextSeq;
      }

      const resp = await sendQQMessage(
        route.base,
        route.path,
        this.accessToken,
        passiveBody,
      );

      if (!resp.ok) {
        // Always consume response body to prevent undici resource leak （undici（Node の fetch 実装）のリソースリークを防ぐため、応答ボディは必ず読み切る）
        const errBody = sanitizeLogText(await resp.text().catch(() => ''), 200);
        // Log diagnostic info for non-429 failures （429 以外の失敗は診断情報をログに出す）
        if (resp.status !== 429) {
          process.stderr.write(
            `[QQ:${this.name}] Send failed (HTTP ${resp.status}: ${errBody})\n
`,
          );
        }
        // 429 = rate-limited — do not retry, bail immediately （429 = レート制限 — リトライせず即座に諦める）
        if (resp.status === 429) {
          process.stderr.write(
            `[QQ:${this.name}] MESSAGE DROPPED: rate-limited (429) on markdown attempt for ${sanitizeLogText(chatId, 64)}\n`,
          );
          if (msgId) {
            // Only roll back our own seq: a concurrent send under the same
            // msgId (two sessions can share one) may have advanced the counter
            // past ours, and restoring nextSeq - 1 would forget the seq that
            // send accepted, making later sends replay a pair QQ dedupes.
            // 日本語訳: 自分の seq だけを巻き戻す: 同じ msgId での並行送信（2 つのセッションが共有し得る）が
            // カウンターを自分の値より進めているかもしれず、nextSeq - 1 に戻すとその送信が受理された seq を忘れて、
            // 後続の送信が QQ に重複除外される組を再送してしまう。
            if (this.msgSeqMap.get(msgId) === nextSeq) {
              this.msgSeqMap.set(msgId, nextSeq - 1);
            }
            this.saveQQState();
          }
          throw new DeliveryError(
            'RATE_LIMITED',
            `Message blocked by rate limit for ${sanitizeLogText(chatId, 64)}`,
          );
        }

        // Passive markdown failed (non-429). If we have msgId, roll back
        // and try active retries (no msg_id/msg_seq).
        // 日本語訳: 受動 Markdown が（429 以外で）失敗した。msgId があれば巻き戻して、能動送信
        // （msg_id/msg_seq なし）でリトライする。
        if (msgId) {
          // Conditional rollback: see the 429 branch above — a concurrent
          // anchored send may already have advanced the counter past ours.
          // 日本語訳: 条件付きの巻き戻し: 上の 429 分岐を参照 — 並行するアンカー付き送信が既に
          // カウンターを自分の値より進めているかもしれない。
          if (this.msgSeqMap.get(msgId) === nextSeq) {
            this.msgSeqMap.set(msgId, nextSeq - 1);
          }
          rollbackApplied = true;

          // Check if active messages are allowed for this chat （このチャットで能動メッセージが許可されているか確認する）
          if (this.groupActiveMsgEnabled.get(chatId) === false) {
            process.stderr.write(
              `[QQ:${this.name}] MESSAGE DROPPED: active messages disabled for ${sanitizeLogText(chatId, 64)}, cannot retry\n`,
            );
            this.saveQQState();
            throw new DeliveryError(
              'ACTIVE_MSG_DISABLED',
              `Active messages disabled for ${sanitizeLogText(chatId, 64)}`,
            );
          }

          // ── STEP 2: Active markdown (msg_type: 2, NO msg_id/msg_seq) ──
          // ── STEP 2: 能動 Markdown（msg_type: 2、msg_id/msg_seq なし）──
          const activeMdBody: Record<string, unknown> = {
            msg_type: 2,
            markdown: { content: outgoingText },
          };
          const activeMdResp = await sendQQMessage(
            route.base,
            route.path,
            this.accessToken,
            activeMdBody,
          );

          if (activeMdResp.ok) {
            process.stderr.write(
              `[QQ:${this.name}] Active markdown retry succeeded for ${sanitizeLogText(chatId, 64)}\n`,
            );
            this.saveQQState();
            await activeMdResp.text().catch(() => '');
            return undefined;
          }

          const mdErrBody = sanitizeLogText(
            await activeMdResp.text().catch(() => ''),
            200,
          );
          if (activeMdResp.status === 429) {
            process.stderr.write(
              `[QQ:${this.name}] MESSAGE DROPPED: rate-limited (429) on active markdown retry for ${sanitizeLogText(chatId, 64)}\n`,
            );
            this.saveQQState();
            throw new DeliveryError(
              'RATE_LIMITED',
              `Message blocked by rate limit for ${sanitizeLogText(chatId, 64)}`,
            );
          }
          process.stderr.write(
            `[QQ:${this.name}] Active markdown retry failed (HTTP ${activeMdResp.status}: ${mdErrBody}) for ${sanitizeLogText(chatId, 64)}\n`,
          );

          // ── STEP 3: Active plain-text (msg_type: 0, NO msg_id/msg_seq) ──
          // ── STEP 3: 能動プレーンテキスト（msg_type: 0、msg_id/msg_seq なし）──
          const activeTextBody: Record<string, unknown> = {
            content: plainOutgoingText,
            msg_type: 0,
          };
          const activeTextResp = await sendQQMessage(
            route.base,
            route.path,
            this.accessToken,
            activeTextBody,
          );

          if (activeTextResp.ok) {
            process.stderr.write(
              `[QQ:${this.name}] Active text fallback succeeded for ${sanitizeLogText(chatId, 64)}\n`,
            );
            this.saveQQState();
            await activeTextResp.text().catch(() => '');
            return undefined;
          }

          const textErrBody = sanitizeLogText(
            await activeTextResp.text().catch(() => ''),
            200,
          );
          if (activeTextResp.status === 429) {
            process.stderr.write(
              `[QQ:${this.name}] MESSAGE DROPPED: rate-limited (429) on active text fallback for ${sanitizeLogText(chatId, 64)}\n`,
            );
            this.saveQQState();
            throw new DeliveryError(
              'RATE_LIMITED',
              `Message blocked by rate limit for ${sanitizeLogText(chatId, 64)}`,
            );
          }
          process.stderr.write(
            `[QQ:${this.name}] MESSAGE DROPPED: active text fallback failed (HTTP ${activeTextResp.status}: ${textErrBody}) for ${sanitizeLogText(chatId, 64)}\n`,
          );
          this.saveQQState();
          throw new DeliveryError(
            'FALLBACK_FAILED',
            `All delivery attempts exhausted for ${sanitizeLogText(chatId, 64)}`,
          );
        }

        // 【補足】ここに来るのは msgId なし（最初から能動送信）で Markdown が失敗したケース。
        // Plain-text fallback for pure active messages (no reply context) （返信文脈のない純粋な能動メッセージの場合のプレーンテキスト代替送信）
        const plainBody: Record<string, unknown> = {
          content: plainOutgoingText,
          msg_type: 0,
        };
        const fallbackRes = await sendQQMessage(
          route.base,
          route.path,
          this.accessToken,
          plainBody,
        );

        if (!fallbackRes.ok) {
          const fbErrBody = await fallbackRes.text().catch(() => '');
          if (fallbackRes.status === 429) {
            process.stderr.write(
              `[QQ:${this.name}] MESSAGE DROPPED: rate-limited (429) on plain-text fallback for ${sanitizeLogText(chatId, 64)}\n`,
            );
            throw new DeliveryError(
              'RATE_LIMITED',
              `Message blocked by rate limit for ${sanitizeLogText(chatId, 64)}`,
            );
          }
          process.stderr.write(
            `[QQ:${this.name}] MESSAGE DROPPED: plain-text fallback failed (HTTP ${fallbackRes.status}: ${sanitizeLogText(fbErrBody, 200)}) for ${sanitizeLogText(chatId, 64)}\n`,
          );
          throw new DeliveryError(
            'FALLBACK_FAILED',
            `Plain-text fallback delivery failed for ${sanitizeLogText(chatId, 64)}`,
          );
        }

        process.stderr.write(
          `[QQ:${this.name}] Plain-text fallback succeeded for ${sanitizeLogText(chatId, 64)}\n`,
        );
        await fallbackRes.text().catch(() => '');
        return undefined;
      }

      await resp.text().catch(() => '');
      if (msgId) this.saveQQState();
    } catch (e) {
      // Rollback on failure if we haven't already （まだ巻き戻していなければ、失敗時に巻き戻す）
      if (msgId && !rollbackApplied) {
        // Conditional rollback: see the 429 branch above — a concurrent
        // anchored send may already have advanced the counter past ours.
        // 日本語訳: 条件付きの巻き戻し: 上の 429 分岐を参照 — 並行するアンカー付き送信が既に
        // カウンターを自分の値より進めているかもしれない。
        if (this.msgSeqMap.get(msgId) === nextSeq) {
          this.msgSeqMap.set(msgId, nextSeq - 1);
        }
      }
      if (msgId) this.saveQQState();
      // Note: sendQQMessage only throws on network/timeout errors, never HTTP status.
      // Rate-limit (429) handling is in the resp.status checks above.
      // 日本語訳: 注意: sendQQMessage が例外を投げるのはネットワーク/タイムアウトのエラーだけで、
      // HTTP ステータスでは投げない。レート制限（429）の処理は上の resp.status の確認にある。
      if (!(e instanceof DeliveryError)) {
        process.stderr.write(
          `[QQ:${this.name}] Send error: ${sanitizeLogText(e instanceof Error ? e.message : String(e), 200)}\n`,
        );
      }
      throw e; // Re-throw for .catch() callers （.catch() で受ける呼び出し元のために再スロー）
    }
    return undefined;
  }

  /**
   * Resolve API routing: handles disposed check, token refresh, chatId validation,
   * sandbox detection, and C2C/group path selection. When a guard fails it
   * returns `{ block }` naming whether a retry could help, instead of a route.
   *
   * 日本語
   * API のルーティングを解決する: 破棄済みかの確認、トークンの更新、chatId の検証、サンドボックスの判定、
   * C2C/グループのパス選択を行う。ガードに失敗したらルートの代わりに、リトライで直り得るかを示す
   * `{ block }` を返す。
   * 【補足】戻り値型 `{ base; path } | { block }` はユニオン型。呼び出し側は `'block' in route` で判別する
   * （Java なら Result 型や例外で表すところを、値で表現している）。
   */
  private async resolveRoute(
    chatId: string,
  ): Promise<{ base: string; path: string } | { block: SendBlock }> {
    // Each failure reports its own retry class, so this function is the single
    // place that decides what a retry could fix: the caller used to re-derive
    // the class from a mirrored copy of these guards, which meant a sixth
    // guard added here would silently default to 'transient' and be retried.
    // 日本語訳: 各失敗が自分のリトライ分類を報告するので、リトライで何が直り得るかを決めるのはこの関数だけ:
    // 以前は呼び出し側がこれらのガードを写した複製から分類を導き直していたので、ここに 6 つ目のガードを
    // 追加すると黙って 'transient' に既定化され、リトライされてしまっていた。
    if (this.disposed) {
      process.stderr.write(
        `[QQ:${this.name}] resolveRoute: channel disposed, dropping message to ${sanitizeLogText(chatId, 64)}\n`,
      );
      return { block: 'permanent' };
    }
    if (Date.now() >= this.tokenExpiresAt) {
      try {
        await this.fetchToken();
      } catch (_e) {
        process.stderr.write(
          `[QQ:${this.name}] resolveRoute: token refresh failed (${sanitizeLogText(_e instanceof Error ? _e.message : String(_e), 120)}), dropping message to ${sanitizeLogText(chatId, 64)}\n`,
        );
        return { block: 'transient' };
      }
    }
    if (!this.accessToken) {
      process.stderr.write(
        `[QQ:${this.name}] resolveRoute: accessToken is empty after fetchToken\n`,
      );
      return { block: 'transient' };
    }
    if (!isValidChatId(chatId)) {
      process.stderr.write(
        `[QQ:${this.name}] resolveRoute: invalid chatId rejected (length=${chatId.length})\n`,
      );
      return { block: 'permanent' };
    }
    const base = getApiBase(Boolean(this.qqConfig.sandbox));
    const routeType = this.chatTypeFor(chatId);
    if (routeType !== 'group' && routeType !== 'c2c') {
      process.stderr.write(
        `[QQ:${this.name}] resolveRoute: no chat type for ${sanitizeLogText(chatId, 64)}, dropping message\n`,
      );
      return { block: 'permanent' };
    }
    // 【補足】QQ Bot API v2 の送信エンドポイント。グループは /v2/groups/{group_openid}/messages、
    // C2C は /v2/users/{user_openid}/messages。chatId は上の isValidChatId で検証済み（SSRF 対策）。
    const path =
      routeType === 'group'
        ? `/v2/groups/${chatId}/messages`
        : `/v2/users/${chatId}/messages`;
    return { base, path };
  }

  /** The chat type recorded for a chat, if any (see resolveRoute). （チャットに記録されたチャットの種類（あれば）。resolveRoute 参照） */
  // 【補足】実行時に学習した chatTypeMap を優先し、なければ設定ファイルの chatTypes を使う。
  private chatTypeFor(chatId: string): string | undefined {
    return this.chatTypeMap.get(chatId) || this.qqConfig.chatTypes?.[chatId];
  }

  // 【補足】切断処理（ChannelBase の抽象メソッドの実装）。タイマー類をすべて止め、状態を永続化
  // （flushQQState / backupGlobalSessions）してから WebSocket を閉じ、メモリ上のルーティング状態と
  // ストリーミング状態をすべてクリアする。_reconnectId を進めることで、古いタイマーのコールバックを無効化する。
  disconnect(): void {
    this._reconnectId++;
    this.disposed = true;
    this._ready = false;
    this.stopHeartbeat();
    this.stopTokenRefresh();
    this.stopReplyMsgIdCleanup();
    if (this.seenCleanupTimer) {
      clearInterval(this.seenCleanupTimer);
      this.seenCleanupTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (this.beforeExitHook) {
      process.off('beforeExit', this.beforeExitHook);
      this.beforeExitHook = null;
    }
    // Clean up cron buffers (always, regardless of config flag) （cron バッファを後始末する（設定フラグに関係なく常に））
    let droppedCount = 0;
    for (const [, entry] of this.cronBuffer) {
      if (entry.timer) clearTimeout(entry.timer);
      if (entry.buffer) droppedCount++;
    }
    if (droppedCount > 0) {
      process.stderr.write(
        `[QQ:${this.name}] Disconnect: discarding ${droppedCount} buffered cron message(s)\n`,
      );
    }
    this.cronBuffer.clear();
    this._lastKeywordNoMatchLog.clear();
    this._lastForwardedBotLog.clear();
    this.flushQQState();
    this.backupGlobalSessions();
    if (this.readyTimeout) {
      clearTimeout(this.readyTimeout);
      this.readyTimeout = null;
    }
    if (this.ws) {
      this.ws.close(1000);
      this.ws = null;
    }
    if (this.connectReject) {
      this.connectReject(new Error('Channel disconnected'));
      this.connectReject = null;
    }
    this.detachCronHandler();
    this.detachBridgeBoundarySeal();
    this.chatTypeMap.clear();
    this.replyMsgId.clear();
    this.replyContextByMessageId.clear();
    this.msgSeqMap.clear();
    this.botOpenIdByGroup.clear();
    this.warnedSenderOpenIds.clear();
    this.groupActiveMsgEnabled.clear();
    this.seenMessages.clear();
    this.coldStart = true;
    if (this._inCronFlow > 0) {
      process.stderr.write(
        `[QQ:${this.name}] resetRoutingState: orphaned cron flow (depth=${this._inCronFlow}) during disconnect\n`,
      );
    }
    this._inCronFlow = 0;
    for (const [sessionId, state] of this.streamState) {
      if (state.timer) clearTimeout(state.timer);
      if (state.buffer) {
        process.stderr.write(
          `[QQ:${this.name}] dropping ${state.buffer.length} chars of buffered stream text on disconnect for ${sanitizeLogText(sessionId, 64)}\n`,
        );
      }
    }
    this.streamState.clear();
    this.sessionReplyMsgId.clear();
    this.sessionTurnChat.clear();
    this.turnCounter.clear();
    this.flushingSessions.clear();
    this.pendingStreamDelete.clear();
    this.flushedSessions.clear();
    this.activePromptSessions.clear();
    // Report every divert-cap episode's cumulative total before dropping the
    // map: disconnect is the last release point for these sessions, so an
    // episode that accumulated drops after its first overflow line would
    // otherwise lose its `capDropped - capLogged` total silently. The held
    // text itself is discarded here too, so each entry's loss is logged the
    // same way the other teardown sites log theirs.
    // 日本語訳: マップを捨てる前に、迂回上限の各エピソードの累計を報告する: disconnect はこれらの
    // セッションの最後の解放地点なので、最初の超過ログの後に破棄を累積したエピソードは、さもないと
    // `capDropped - capLogged` の累計を黙って失う。保持されたテキスト自体もここで捨てられるので、
    // 各エントリの損失は他の破棄箇所と同じ方法でログに残す。
    for (const [sessionId, held] of this.streamOrphanBuffer) {
      this.reportOrphanStashCap(sessionId, held);
      if (held.text) {
        process.stderr.write(
          `[QQ:${this.name}] dropping ${held.text.length} chars of turn ${held.turn} stash on disconnect for ${sanitizeLogText(sessionId, 64)}\n`,
        );
      }
    }
    this.streamOrphanBuffer.clear();
    this.completedTurns.clear();
  }

  /**
   * QQ Bot API V2 does not provide a typing indicator endpoint, but these
   * hooks still maintain activePromptSessions — the cron textChunk
   * discriminator (see activePromptSessions). ChannelBase always pairs the
   * two calls per prompt turn (onPromptEnd runs in the prompt path's
   * finally, even on error/cancel).
   *
   * Set the per-session reply anchor deterministically from the triggering
   * message's id (ChannelBase passes envelope.messageId, which for QQ is
   * event.id — the same value setReplyMsgId stores in the chat-level entry).
   * This replaces the previous opportunistic capture on the first chunk,
   * which had a blind spot: a slow model turn could pass the chat entry's
   * 5-minute TTL before its first chunk, and the capture would then pick up
   * the msgId of a NEWER message in the same chat (another user's turn).
   * Anchoring at prompt start is immune — the anchor always refers to the
   * message that actually triggered this session's turn.
   *
   * Proactive turns (loop/webhook/cron) have no triggering message; their
   * replies must go out as active messages, so clear any stale anchor.
   *
   * 日本語
   * QQ Bot API V2 には入力中表示（typing indicator）のエンドポイントがないが、これらのフックは
   * activePromptSessions を維持する — cron の textChunk の判別子（activePromptSessions 参照）。
   * ChannelBase はプロンプトのターンごとに必ず 2 つの呼び出しを対にする（onPromptEnd はエラー/キャンセル時も
   * プロンプト経路の finally で実行される）。
   *
   * セッション単位の返信アンカーを、トリガーとなったメッセージの id から決定的に設定する
   * （ChannelBase は envelope.messageId を渡す。QQ ではこれは event.id — setReplyMsgId がチャット単位の
   * エントリに保存するのと同じ値）。これは以前の「最初のチャンクで便乗的に取得する」方式を置き換える。
   * 旧方式には死角があった: 遅いモデルのターンでは最初のチャンクの前にチャットエントリの 5 分 TTL を
   * 過ぎることがあり、その場合は同じチャットの*より新しい*メッセージ（別ユーザーのターン）の msgId を
   * 拾ってしまう。プロンプト開始時にアンカーすればこれは起きない — アンカーは常にこのセッションの
   * ターンを実際に引き起こしたメッセージを指す。
   *
   * 能動ターン（ループ/webhook/cron）にはトリガーとなるメッセージがない。その返信は能動メッセージとして
   * 送らなければならないので、古いアンカーはクリアする。
   */
  protected override onPromptStart(
    chatId: string,
    sessionId: string,
    messageId?: string,
  ): void {
    // A shared sessionScope maps many chats onto one session, so the chat a
    // tool call belongs to is this turn's, not the session's routed target.
    // 日本語訳: 共有の sessionScope では多数のチャットが 1 セッションに対応するので、ツール呼び出しが
    // 属するチャットはセッションのルーティング先ではなく、このターンのチャット。
    this.sessionTurnChat.set(sessionId, {
      chatId,
      isGroup: this.chatTypeFor(chatId) === 'group',
    });
    this.activePromptSessions.add(sessionId);
    // Bump the turn generation: streamState entries created by a previous
    // turn on this session (e.g. one left behind by a deferred send) are now
    // stale — onResponseChunk compares its turn against this counter and
    // drops them so this turn's chunks cannot leak into the old turn's state.
    // 日本語訳: ターン世代を進める: このセッションの前のターンが作った streamState エントリ
    // （例: 延期送信が残したもの）はこれで古くなる — onResponseChunk はターンをこのカウンターと比較して
    // それらを捨てるので、このターンのチャンクが古いターンの状態に漏れ込まない。
    const turn = (this.turnCounter.get(sessionId) ?? 0) + 1;
    this.turnCounter.set(sessionId, turn);
    // A new turn starts: a completion recorded for an earlier turn can never
    // match this generation again, and the counter restarts at 1 after a
    // teardown, so drop the record rather than let a reused number alias onto a
    // turn that has already finished. The number carries no generation of its
    // own, so this clear is the only guard against that alias.
    // 日本語訳: 新ターンの開始: 以前のターンについて記録した完了は、もうこの世代と一致し得ない。
    // またカウンターは破棄後に 1 から再スタートするので、再利用された番号が既に終わったターンと
    // 取り違えられないよう記録を削除する。番号自体は世代を持たないので、このクリアがその取り違えに対する唯一のガード。
    this.completedTurns.delete(sessionId);
    // A previous turn may have stashed chunks in the orphan buffer while its
    // deferred chain still owned the streamState entry; a fresh turn can
    // never own an existing entry, so anything left is dead text and must not
    // prepend to this turn's HEAD. The drop is logged so the loss is
    // observable rather than silent.
    // 日本語訳: 前のターンが、延期チェーンがまだ streamState エントリを所有している間にチャンクを
    // 孤立バッファにスタッシュしているかもしれない。新しいターンが既存エントリを所有することはないので、
    // 残っているものは死んだテキストで、このターンの先頭に前置してはならない。損失が黙って起きないよう、
    // 破棄はログに残す。
    const stashed = this.streamOrphanBuffer.get(sessionId);
    if (stashed) {
      this.dropOrphanStash(sessionId, stashed);
    }
    // Release the previous turn's reply anchor through the single release
    // path before overwriting: a raw set/delete here would skip the msgSeqMap
    // cascade and orphan the old msgId's msg_seq counter. No identity
    // expectation — this is the normal per-prompt overwrite (every prompt
    // runs onPromptStart), not a deferred chain settling, so releasing by
    // sessionId alone is safe. The release is idempotent for sessions that
    // never held an anchor (proactive turns).
    // 日本語訳: 上書きする前に、前のターンの返信アンカーを唯一の解放経路で解放する: ここで直接 set/delete
    // すると msgSeqMap の連鎖削除を飛ばして、古い msgId の msg_seq カウンターが孤立してしまう。
    // 同一性の期待値は付けない — これは通常のプロンプトごとの上書き（すべてのプロンプトが onPromptStart を通る）
    // であって延期チェーンの決着ではないので、sessionId だけで解放して安全。アンカーを持ったことのない
    // セッション（能動ターン）に対しても解放は冪等。
    this.releaseSessionReplyAnchor(sessionId);
    if (messageId) {
      this.sessionReplyMsgId.set(sessionId, {
        msgId: messageId,
        timestamp: Date.now(),
      });
    }
  }

  /**
   * ChannelBase invokes this unconditionally in a finally block — including
   * when the prompt was cancelled, in which case onResponseComplete is
   * skipped. That makes it the one reliable release point for per-session
   * streaming state: without it a cancelled turn would leave its reply
   * anchor in sessionReplyMsgId (and the next prompt on the same session
   * would overwrite it only at its own start, leaking the stale entry's
   * msg_seq orphan meanwhile).
   *
   * Deferred completions are exempt: when onResponseComplete parked the
   * session in pendingStreamDelete, a final flush is still in flight and
   * its promise chain owns the streamState lifecycle (it re-flushes the
   * residual buffer, then releases the anchor). Clearing state here would
   * trip the .then() identity guard and silently drop the residual buffer.
   *
   * 日本語
   * ChannelBase は finally ブロックでこれを無条件に呼ぶ — プロンプトがキャンセルされた場合も含む
   * （その場合 onResponseComplete は呼ばれない）。そのため、これがセッション単位のストリーミング状態を
   * 確実に解放できる唯一の地点になる: これがないと、キャンセルされたターンは返信アンカーを
   * sessionReplyMsgId に残したままになる（同じセッションの次のプロンプトは自分の開始時にしか上書きしないので、
   * その間、古いエントリの msg_seq が孤立して漏れる）。
   *
   * 延期された完了は例外: onResponseComplete がセッションを pendingStreamDelete に保留したなら、
   * 最終フラッシュがまだ送信中で、その Promise チェーンが streamState のライフサイクルを所有している
   * （残余バッファを再フラッシュしてからアンカーを解放する）。ここで状態をクリアすると .then() の
   * 同一性ガードに引っかかり、残余バッファが黙って失われる。
   */
  protected override onPromptEnd(
    chatId: string,
    sessionId: string,
    _messageId?: string,
  ): void {
    this.sessionTurnChat.delete(sessionId);
    // Always clear the prompt-in-flight marker first: the PR #8241 teardown
    // below has early returns (deferred flush chains) that must not leave
    // this session marked as an active prompt for the cron discriminator.
    // 日本語訳: 必ず最初に「プロンプト進行中」マーカーを消す: 下の PR #8241 の破棄処理には早期 return
    // （延期フラッシュチェーン）があり、このセッションが cron の判別子にとって実行中プロンプトのまま
    // 残ってはならない。
    this.activePromptSessions.delete(sessionId);
    // A cancelled turn whose chunks were diverted into the side buffer while a
    // predecessor's deferred chain parked the session must still deliver its
    // HEAD: the early return below hands the whole teardown to that chain, but
    // the chain only services its own residual — it never reads the successor's
    // stash, and the next turn would drop it as superseded. Service this turn's
    // stash first, on this turn's own anchor; the park flag and the
    // predecessor's entry/buffer stay untouched so its chain can still settle
    // and release its own anchor.
    // 日本語訳: 先行ターンの延期チェーンがセッションを保留している間にチャンクがサイドバッファへ迂回された、
    // キャンセル済みのターンも、その先頭（HEAD）は配信しなければならない: 下の早期 return は破棄処理を
    // 丸ごとそのチェーンに任せるが、チェーンは自分の残余しか扱わない — 後続ターンのスタッシュは読まず、
    // 次のターンはそれを置き換え済みとして捨ててしまう。そこでまずこのターンのスタッシュを、このターン
    // 自身のアンカーで処理する。保留フラグと先行ターンのエントリ/バッファには触れないので、そのチェーンは
    // 引き続き決着して自分のアンカーを解放できる。
    const parkedStash = this.streamOrphanBuffer.get(sessionId);
    if (
      this.pendingStreamDelete.has(sessionId) &&
      parkedStash &&
      parkedStash.turn === (this.turnCounter.get(sessionId) ?? 0)
    ) {
      this.reportOrphanStashCap(sessionId, parkedStash);
      this.streamOrphanBuffer.delete(sessionId);
      // Pass the stash's own label: by the time this delivery runs the
      // session's active prompt may already belong to a successor, and the
      // fallback lookup would then attribute this text to that turn.
      // 日本語訳: スタッシュ自身のラベルを渡す: この配信が実行される頃には、セッションの実行中プロンプトが
      // 既に後続ターンのものになっているかもしれず、フォールバックの検索ではこのテキストをそのターンに帰属させてしまう。
      // 【補足】`void promise` は「戻り値の Promise を意図的に待たない（fire-and-forget）」ことを示す書き方。
      void this.deliverCancelledStash(
        chatId,
        sessionId,
        parkedStash.text,
        undefined,
        undefined,
        parkedStash.sourceLabel,
      );
    }
    if (this.pendingStreamDelete.has(sessionId)) {
      // Deferred completion (or a cancelled turn's flush below) owns the
      // teardown: the flush chain's terminal settle releases the anchor and
      // clears the turn counter / flush records when the state is still
      // current; if a successor turn replaced the state first, onPromptStart
      // (turn bump) or onSessionDied cleans them — bounded by the number of
      // live sessions, so no unbounded growth.
      // 日本語訳: 延期された完了（または下のキャンセルされたターンのフラッシュ）が破棄処理を所有する:
      // フラッシュチェーンの最終決着が、状態がまだ最新ならアンカーを解放しターンカウンター/フラッシュ記録をクリアする。
      // 後続ターンが先に状態を置き換えた場合は onPromptStart（ターン更新）か onSessionDied が掃除する —
      // 生きたセッション数で上限があるので、無制限には増えない。
      return;
    }
    let state = this.streamState.get(sessionId);
    // A cancelled turn's stashed HEAD must still be delivered: while the
    // previous turn's deferred chain owned the entry, this turn's chunks went
    // to the side buffer, and a cancel never runs onResponseComplete. Merge
    // the stash into the residual buffer here — creating the state when the
    // chain already freed it — so the branches below park and flush it.
    //
    // Order: the stash is always the OLDER text — it is the diverted/doomed
    // head that precedes the window it is being merged into (onResponseChunk's
    // drain does `held.text + chunk`, onResponseComplete prepends `held.pre`,
    // and handOffSealedPre documents "the older first"), so both merges
    // prepend, with or without a send in flight.
    // 日本語訳: キャンセルされたターンのスタッシュ済み HEAD も配信しなければならない: 前のターンの延期チェーンが
    // エントリを所有していた間、このターンのチャンクはサイドバッファに行き、キャンセルでは onResponseComplete が
    // 実行されない。そこでスタッシュをここで残余バッファに統合する — チェーンが既にエントリを解放していれば
    // 状態を作成して — 下の分岐がそれを保留・フラッシュするようにする。
    //
    // 順序: スタッシュは常に*古い*テキスト — 統合先の区間より前にある、迂回された/破棄予定のヘッドである
    // （onResponseChunk の吸い出しは `held.text + chunk`、onResponseComplete は `held.pre` を前置し、
    // handOffSealedPre は「古い方が先」と記している）。よって送信中かどうかに関係なく、どちらの統合も前置する。
    const stashed = this.streamOrphanBuffer.get(sessionId);
    if (stashed) {
      if (stashed.turn === (this.turnCounter.get(sessionId) ?? 0)) {
        this.reportOrphanStashCap(sessionId, stashed);
        this.streamOrphanBuffer.delete(sessionId);
        if (!state) {
          state = this.createStreamState(chatId, sessionId, '', stashed.turn);
          this.streamState.set(sessionId, state);
        }
        // Only when THIS entry owns the in-flight send does the merge touch a
        // seal its chain is carrying; when another chain owns the session's
        // send, this entry's seal and buffer were untouched by it and no
        // per-flight record may be written on them.
        // 日本語訳: *この*エントリが送信中の送信を所有しているときだけ、統合はそのチェーンが運んでいる封印に触れる。
        // 別のチェーンがセッションの送信を所有している場合、このエントリの封印とバッファはそれに触れられておらず、
        // 送信単位の記録を書き込んではならない。
        const flushInFlight = this.flushingSessions.get(sessionId) === state;
        // The stash carries the diverted turn's attribution label (a
        // sub-agent/loop segment): without it the merged flush would go out
        // unattributed. An existing state's own label wins.
        // 日本語訳: スタッシュは迂回されたターンの帰属ラベル（サブエージェント/ループのセグメント）を持っている:
        // それがないと統合後のフラッシュは帰属なしで送られてしまう。既存の状態自身のラベルが優先される。
        if (
          state.sourceLabel === undefined &&
          stashed.sourceLabel !== undefined
        ) {
          state.sourceLabel = stashed.sourceLabel;
        }
        // The stash may carry a sealed pre-boundary prefix whose only other
        // copy the bridge cleared at a boundary: without it on the state, a
        // permanent failure of the flush below has nothing to hand off and the
        // opening is lost. Same merge as onResponseChunk's drain site.
        // 日本語訳: スタッシュは境界前の封印済み接頭辞を持っていることがあり、その唯一の他の複製は境界で
        // ブリッジがクリアしている: それが状態上にないと、下のフラッシュが恒久的に失敗したときに引き渡すものがなく、
        // 冒頭部分が失われる。onResponseChunk の吸い出し箇所と同じ統合。
        if (stashed.pre !== undefined) {
          state.sealedPre = stashed.pre + (state.sealedPre ?? '');
          // The merge widened the entry's seal while its send may still be in
          // flight, and that send's carriedSeal is now the widened value's
          // suffix (the prepended stash head is the older text). Record it
          // deterministically (not by comparing seal text) so the in-flight
          // chain's re-buffer backstop does not prepend the carried head a
          // second time and its success arm strips exactly the head that send
          // delivered — leaving the prepended head, which is its only copy.
          // 日本語訳: 統合は、送信がまだ進行中かもしれない間にエントリの封印を広げた。その送信の carriedSeal は
          // 今や広げた値の接尾辞になっている（前置したスタッシュヘッドの方が古いテキスト）。（封印テキストの比較ではなく）
          // 決定的にこれを記録し、送信中チェーンの再バッファのバックストップが持ち越したヘッドを二重に前置しないように、
          // また成功分岐がその送信が配信したヘッドだけを正確に剥がすようにする — 前置したヘッドは唯一の複製なので残す。
          if (flushInFlight) {
            state.sealWidenedInFlight = true;
          }
        }
        if (flushInFlight) {
          // The prepended stash head sits at the FRONT of the buffer, so the
          // failed payload's re-buffer has to be inserted after it and before
          // whatever chunks arrived since the merge. Record where the head
          // ends; a later re-buffer with no room for the payload may clear the
          // marker, and flushAndTrack clears it when the next flight starts.
          // 日本語訳: 前置されたスタッシュヘッドはバッファの*先頭*にあるので、失敗したペイロードの再バッファは
          // その後ろ、かつ統合後に届いたチャンクの前に挿入しなければならない。ヘッドの終わり位置を記録する。
          // ペイロードの入る余地がない後の再バッファはマーカーをクリアすることがあり、flushAndTrack は
          // 次の送信開始時にクリアする。
          state.staleStashPrefix = stashed.text.length;
        }
        state.buffer = stashed.text + state.buffer;
      } else {
        this.dropOrphanStash(sessionId, stashed);
      }
    }
    // A send is in flight: defer like onResponseComplete does — the in-flight
    // chain owns the teardown. Clearing the stream entry here while
    // sendMessage is suspended (resolveRoute→fetchToken) would trip the
    // chain's identity guard, and releasing the anchor would reset the tail's
    // msg_seq to 1 after the first flush's (msg-A,1) — QQ dedupes on msg_id +
    // msg_seq and silently drops the tail. The chain's settle path performs
    // the release and state teardown exactly once.
    // 日本語訳: 送信が進行中: onResponseComplete と同様に延期する — 送信中のチェーンが破棄処理を所有する。
    // sendMessage が中断中（resolveRoute→fetchToken）にここでストリームエントリを消すと、チェーンの同一性ガードに
    // 引っかかる。またアンカーを解放すると、最初のフラッシュの (msg-A,1) の後に末尾の msg_seq が 1 にリセットされる —
    // QQ は msg_id + msg_seq で重複除外するので、末尾が黙って捨てられる。チェーンの決着経路が、解放と状態の
    // 破棄をちょうど 1 回だけ行う。
    if (state && this.flushingSessions.has(sessionId)) {
      this.pendingStreamDelete.add(sessionId);
      return;
    }
    if (state?.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    if (state && state.buffer) {
      // Cancelled turn with a buffered residual tail: onResponseComplete is
      // skipped on cancel, so the idle timer was the only path that would
      // have delivered this text — on origin/main the timer fired after
      // cancel and flushed it, and dropping it here is a silent reply loss.
      // Trigger the flush now (idleFlush → flushAndTrack keeps the full
      // sendMessage + reply-anchor + msg_seq chain), parking the session in
      // pendingStreamDelete so the chain's terminal settle performs the
      // release and state teardown. Clearing streamState before the flush
      // would trip the chain's identity guards and drop the buffer. This
      // method is sync and cannot await the async chain — ownership passes
      // to it, exactly like the deferred-completion path above.
      // 日本語訳: バッファに残余の末尾があるキャンセル済みターン: キャンセル時は onResponseComplete が呼ばれないので、
      // このテキストを配信できたのはアイドルタイマーだけだった — origin/main ではキャンセル後にタイマーが発火して
      // フラッシュしていたので、ここで捨てると返信が黙って失われる。今すぐフラッシュを起動し（idleFlush →
      // flushAndTrack は sendMessage + 返信アンカー + msg_seq の一連の処理を保つ）、セッションを
      // pendingStreamDelete に保留して、チェーンの最終決着に解放と状態の破棄を任せる。フラッシュ前に streamState を
      // 消すとチェーンの同一性ガードに引っかかりバッファが失われる。このメソッドは同期的で非同期チェーンを
      // await できない — 上の延期完了経路と全く同じく、所有権はチェーンに渡る。
      this.pendingStreamDelete.add(sessionId);
      this.idleFlush(sessionId, this._reconnectId);
      return;
    }
    // Release before the deletes: the release guard scans streamState +
    // flushingSessions for a live flush, so it must still see this session's
    // entry (and marker) or it would drop the msg_seq counter under a send
    // still in flight — QQ dedupes on msg_id + msg_seq and drops the tail.
    // Read the flush marker before the delete below erases it: the completion
    // record may only go once no chain can still consult it. The guard above
    // parks whenever a live stream entry has a marker, so this teardown sees
    // flushInFlight=true only when a chain holds the marker with no streamState
    // entry of its own. The deletes below clear that marker, so by the time the
    // chain settles its handOffSealedPre fails the ownsSession gate and never
    // reaches the record; the record is kept while the marker was live rather
    // than deleted beneath a settling chain, and the next onPromptStart,
    // onSessionDied, or disconnect drops it.
    // 日本語訳: 削除の前に解放する: 解放のガードは streamState + flushingSessions を走査して生きたフラッシュを探すので、
    // このセッションのエントリ（とマーカー）がまだ見えていなければならない。さもないと送信中の送信の下で
    // msg_seq カウンターを消してしまう — QQ は msg_id + msg_seq で重複除外し、末尾を捨てる。
    // 下の削除で消える前にフラッシュマーカーを読んでおく: 完了記録は、どのチェーンももう参照し得なくなってから
    // でないと消せない。上のガードは生きたストリームエントリにマーカーがあれば必ず保留するので、この破棄処理が
    // flushInFlight=true を見るのは、チェーンが自分の streamState エントリなしにマーカーを持つときだけ。
    // 下の削除がそのマーカーを消すので、チェーンが決着する頃にはその handOffSealedPre は ownsSession ゲートで
    // 失敗し、記録には到達しない。マーカーが生きていた間は、決着中のチェーンの下で削除する代わりに記録を残し、
    // 次の onPromptStart / onSessionDied / disconnect がそれを削除する。
    const flushInFlight = this.flushingSessions.has(sessionId);
    this.releaseSessionReplyAnchor(sessionId);
    this.streamState.delete(sessionId);
    this.flushingSessions.delete(sessionId);
    this.pendingStreamDelete.delete(sessionId);
    this.flushedSessions.delete(sessionId);
    this.turnCounter.delete(sessionId);
    if (!flushInFlight) this.completedTurns.delete(sessionId);
    this.streamOrphanBuffer.delete(sessionId);
  }

  /**
   * Deliver a cancelled turn's stashed HEAD on its OWN anchor. The session is
   * parked in pendingStreamDelete while a predecessor turn's deferred chain
   * settles, so ChannelBase skips onResponseComplete and onPromptEnd's park
   * early-return would otherwise leave this turn's stash for the next turn to
   * discard as superseded. Fire-and-forget — onPromptEnd is sync — and never
   * rejects, so a failed delivery cannot become an unhandled rejection. The
   * park flag and the predecessor's streamState entry/buffer are deliberately
   * untouched: that chain still owns them and must settle and release its own
   * anchor, and this text must not go out under the predecessor's msgId.
   *
   * This is the only delivery for a stash that onPromptEnd already deleted from
   * streamOrphanBuffer (or a sealed head handOffSealedPre cleared from
   * sealedPre), so a transient failure must not drop the text. RATE_LIMITED is
   * the one code the flush path classifies as transient, and no copy survives
   * for a later turn, so the send is re-attempted here under the same
   * maxFlushRetries bound flushAndTrack uses (<= 0 means unlimited). A
   * re-attempt is not routed through streamState/idleFlush: the turn is over,
   * so a state entry for it would be dropped as stale by the next prompt, and
   * the entry-less in-flight guard below would be lost. Every attempt
   * reuses the anchor, the attribution label and the reply context captured
   * before the first one.
   *
   * A send also fails to reach the wire without throwing when its route cannot
   * be resolved; sendMessageWithReplyContext reports that as transient (token
   * refresh failure) or permanent (disposed / unusable chatId / no chat type),
   * and the second class is dropped with a log immediately rather than spun on
   * the backoff forever. Permanent DeliveryErrors and exhaustion drop with a
   * log, as the other paths do.
   *
   * 日本語
   * キャンセルされたターンのスタッシュ済み HEAD を、*そのターン自身の*アンカーで配信する。先行ターンの
   * 延期チェーンが決着する間、セッションは pendingStreamDelete に保留されているので、ChannelBase は
   * onResponseComplete を呼ばず、onPromptEnd の保留時の早期 return はさもないとこのターンのスタッシュを、
   * 次のターンが置き換え済みとして捨てるまで放置してしまう。投げっぱなし（onPromptEnd は同期的）で、決して
   * reject しないので、配信失敗が未処理の reject（unhandled rejection）になることはない。保留フラグと先行ターンの
   * streamState エントリ/バッファには意図的に触れない: そのチェーンがまだ所有しており、決着して自分の
   * アンカーを解放しなければならず、このテキストを先行ターンの msgId で送ってはならないため。
   *
   * onPromptEnd が既に streamOrphanBuffer から削除したスタッシュ（または handOffSealedPre が sealedPre から
   * クリアした封印済みヘッド）にとって、これが唯一の配信手段なので、一時的な失敗でテキストを捨ててはならない。
   * RATE_LIMITED はフラッシュ経路が一時的と分類する唯一のコードで、後のターンに残る複製もないので、
   * flushAndTrack と同じ maxFlushRetries の上限（<= 0 は無制限）でここで再試行する。再試行は
   * streamState/idleFlush を経由しない: ターンは終わっているので、そのための状態エントリは次のプロンプトで
   * 古いとして捨てられ、下のエントリなしの送信中ガードも失われるため。各試行は、最初の試行の前に取得した
   * アンカー・帰属ラベル・返信文脈を再利用する。
   *
   * ルートを解決できないとき、送信は例外を投げずに回線に届かないこともある。sendMessageWithReplyContext は
   * それを一時的（トークン更新失敗）または恒久的（破棄済み / 使えない chatId / チャット種類不明）と報告し、
   * 後者はバックオフで永遠に回さずすぐにログを出して捨てる。恒久的な DeliveryError と試行回数の枯渇は、
   * 他の経路と同様にログを出して捨てる。
   * 【補足】anchor 引数の意味: undefined = 自分でセッションのアンカーを引く / null = アンカーなしで送る
   * （呼び出し側がアンカーがないと知っている）/ 文字列 = その msg_id を使う。
   */
  private async deliverCancelledStash(
    chatId: string,
    sessionId: string,
    text: string,
    anchor?: string | null,
    anchorTimestamp?: number,
    sourceLabel?: string,
  ): Promise<void> {
    // Capture the anchor once, before the first attempt: a successor turn can
    // overwrite sessionReplyMsgId while a re-attempt is pending, and this
    // turn's text must not go out under the successor's anchor.
    // 日本語訳: 最初の試行の前にアンカーを 1 回だけ取得する: 再試行の保留中に後続ターンが sessionReplyMsgId を
    // 上書きすることがあり、このターンのテキストを後続のアンカーで送ってはならない。
    // 【補足】`const { entry: a, msgId: b } = ...` は分割代入（destructuring）で、プロパティを別名の変数に取り出す。
    const { entry: sessionAnchorEntry, msgId: sessionAnchor } =
      this.resolveSessionReplyAnchor(sessionId);
    // A caller that knows which turn this text belongs to overrides the lookup
    // above: by the time such a caller runs, a successor may already own the
    // session anchor. `null` means the caller knows there is none — deliver
    // unanchored rather than under the successor's msg_id.
    // 日本語訳: このテキストがどのターンのものか知っている呼び出し元は、上の検索結果を上書きする: そのような
    // 呼び出し元が実行される頃には、後続ターンがセッションのアンカーを既に所有しているかもしれない。
    // `null` は呼び出し元がアンカーはないと知っていることを意味する — 後続の msg_id で送るのではなくアンカーなしで配信する。
    const captured =
      anchor === undefined ? sessionAnchor : (anchor ?? undefined);
    // The capture time the read site TTL-checks the override against. An anchor
    // this method resolved itself is already TTL-checked; an explicit one
    // carries the caller's timestamp (handOffSealedPre passes the state's), and
    // an expired override then goes unanchored instead of on a stale msg_id.
    // 日本語訳: 読み出し箇所が上書き値の TTL 確認に使う取得時刻。このメソッドが自分で解決したアンカーは
    // 既に TTL 確認済み。明示的なものは呼び出し元のタイムスタンプを持ち（handOffSealedPre は状態のものを渡す）、
    // 期限切れの上書き値は古い msg_id ではなくアンカーなしで送られる。
    const capturedTimestamp =
      anchor === undefined ? sessionAnchorEntry?.timestamp : anchorTimestamp;
    // The attribution label and the reply context are read from per-turn state
    // the successor turn replaces (activePrompts, and the reply context map via
    // getResponseMessageId), so both are captured for the same reason as the
    // anchor: a re-attempt must not describe this text as the successor's turn.
    // A caller that knows the text's own label (the stash / sealed-head sites,
    // which carry it from the turn that wrote the text) passes it explicitly;
    // the lookup is only the fallback for a caller with no such record.
    // An explicit `null` forbids the reply context too — it resolves through
    // that same successor-owned state, so using it would anchor the send to the
    // successor's msg_id, the one thing `null` rules out.
    // 日本語訳: 帰属ラベルと返信文脈は、後続ターンが置き換えるターン単位の状態（activePrompts と、
    // getResponseMessageId 経由の返信文脈マップ）から読むので、アンカーと同じ理由で両方とも取得しておく:
    // 再試行がこのテキストを後続ターンのものとして記述してはならない。テキスト自身のラベルを知っている呼び出し元
    // （スタッシュ / 封印済みヘッドの箇所。テキストを書いたターンからそれを持ち回る）は明示的に渡し、
    // 検索はそのような記録のない呼び出し元のためのフォールバックにすぎない。
    // 明示的な `null` は返信文脈も禁止する — 返信文脈も同じ後続ターン所有の状態から解決されるので、
    // 使うと送信が後続の msg_id にアンカーされてしまう。それこそ `null` が排除するものだから。
    const attributionLabel =
      sourceLabel ?? this.getResponseSourceLabel(sessionId);
    const replyContext =
      anchor === null ? undefined : this.resolveResponseReplyContext(sessionId);
    // Hold the msg_seq counter for the whole delivery, backoff sleeps included:
    // between attempts this session owns no streamState entry and no flush
    // marker, so a TTL sweep would otherwise reclaim the counter and the next
    // attempt would restart at msg_seq 1 — a pair QQ dedupes on (msg_id,
    // msg_seq) and drops silently.
    // 日本語訳: バックオフの待機を含め、配信全体の間 msg_seq カウンターを保持する: 試行の合間、このセッションは
    // streamState エントリもフラッシュマーカーも持たないので、さもないと TTL の掃除がカウンターを回収し、
    // 次の試行は msg_seq 1 から再スタートしてしまう — QQ は (msg_id, msg_seq) の組で重複除外し、黙って捨てる。
    if (captured) this.beginMsgSeqSend(captured);
    let delivered = false;
    try {
      for (let attempt = 1; ; attempt++) {
        // Why the send did not reach the wire, if it did not. Read from the send
        // itself rather than probed beforehand: a probe's route can go stale
        // before the send resolves its own, which would drop the text silently,
        // and the probe would run outside the in-flight msg_seq guard below.
        // 日本語訳: 送信が回線に届かなかった場合、その理由。事前に調べるのではなく送信自体から読む:
        // 事前調査のルートは送信が自分のルートを解決する前に古くなり得て、テキストが黙って失われるうえ、
        // 調査は下の送信中 msg_seq ガードの外で走ってしまうため。
        let blocked: SendBlock | undefined = undefined;
        try {
          if (captured) {
            blocked = await this.sendMessageWithReplyContext(
              chatId,
              text,
              undefined,
              attributionLabel,
              captured,
              capturedTimestamp,
            );
          } else {
            // Same entry point sendResponseMessage uses, with the reply context
            // already captured: its own lookup would run against a successor's
            // activePrompts entry on a re-attempt.
            // 日本語訳: sendResponseMessage が使うのと同じ入口で、返信文脈は取得済みのものを使う:
            // 自前で検索すると、再試行時に後続ターンの activePrompts エントリに対して実行されてしまうため。
            blocked = await this.sendMessageWithReplyContext(
              chatId,
              text,
              replyContext,
              attributionLabel,
            );
          }
          if (blocked === 'transient') {
            // A route that may resolve on a later attempt: feed the loop's
            // transient arm, which applies the same retry bound as a thrown
            // failure.
            // 日本語訳: 後の試行で解決し得るルート: ループの一時的エラー分岐に流す。そこでは例外が投げられた失敗と
            // 同じリトライ上限が適用される。
            throw new Error('outgoing route unresolved');
          }
        } catch (e: unknown) {
          // RETRY_EXHAUSTED / ACTIVE_MSG_DISABLED / FALLBACK_FAILED are permanent
          // (see flushAndTrack); everything else — RATE_LIMITED and a plain
          // network error — is transient and re-attempted under the bound.
          // 日本語訳: RETRY_EXHAUSTED / ACTIVE_MSG_DISABLED / FALLBACK_FAILED は恒久的（flushAndTrack 参照）。
          // それ以外 — RATE_LIMITED や単純なネットワークエラー — は一時的で、上限内で再試行する。
          if (isPermanentDeliveryError(e)) {
            process.stderr.write(
              `[QQ:${this.name}] cancelled-stash delivery failed (${e.code}): ${sanitizeLogText(e.message, 200)}, dropping ${text.length} chars\n`,
            );
            return;
          }
          if (this.maxFlushRetries <= 0 || attempt < this.maxFlushRetries) {
            const delay =
              attempt > 1
                ? QQChannel.IDLE_FLUSH_BACKOFF_MS
                : QQChannel.IDLE_FLUSH_MS;
            process.stderr.write(
              `[QQ:${this.name}] cancelled-stash delivery failed (attempt ${attempt}): ${sanitizeLogText(e instanceof Error ? e.message : String(e), 200)}, retrying in ${delay}ms\n`,
            );
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, delay);
              timer.unref?.();
            });
            continue;
          }
          process.stderr.write(
            `[QQ:${this.name}] cancelled-stash delivery failed: ${sanitizeLogText(e instanceof Error ? e.message : String(e), 200)}, retries exhausted, dropping ${text.length} chars\n`,
          );
          return;
        }
        if (blocked === 'permanent') {
          // The route can never resolve (channel disposed, unusable chatId, no
          // chat type), so a retry cannot help even under `unlimited` retries:
          // drop it with a log rather than spinning the backoff forever.
          // 日本語訳: ルートは決して解決しない（チャネル破棄済み、使えない chatId、チャット種類不明）ので、
          // `unlimited` のリトライでも再試行は役に立たない: バックオフを永遠に回すのではなく、ログを出して捨てる。
          process.stderr.write(
            `[QQ:${this.name}] cancelled-stash delivery blocked (no usable route): dropping ${text.length} chars\n`,
          );
          return;
        }
        delivered = true;
        break;
      }
    } finally {
      if (captured) this.endMsgSeqSend(captured);
    }
    // Delivered. The release is synchronous and cannot throw (saveQQState
    // swallows write errors), it sits outside the retry try/catch so a throw
    // here can never be mistaken for a failed send and re-send text, and it
    // runs after the in-flight registration is gone so it can reclaim the
    // counter it owns.
    // 日本語訳: 配信済み。解放は同期的で例外を投げない（saveQQState は書き込みエラーを握りつぶす）。リトライの
    // try/catch の外に置いてあるので、ここでの例外が送信失敗と取り違えられてテキストを再送することはない。
    // また送信中の登録が消えた後に実行されるので、自分が所有するカウンターを回収できる。
    if (delivered && captured) {
      this.releaseSessionReplyAnchor(sessionId, captured);
    }
  }

  // ── Streaming (idle-flush with per-session buffers) ────────────
  // ── ストリーミング（セッションごとのバッファによるアイドルフラッシュ）──

  // 【補足】エージェントの応答テキストがチャンク（断片）単位で届くたびに ChannelBase から呼ばれる。
  // 通常はセッションの buffer に追記し、IDLE_FLUSH_MS（2 秒）の無音か、バッファ長の上限でフラッシュする。
  // 前のターンの状態が残っている場合（state.turn !== currentTurn）は、サイドバッファへの退避
  // （streamOrphanBuffer）や古いエントリの破棄など複雑な分岐に入る。
  protected override onResponseChunk(
    chatId: string,
    chunk: string,
    sessionId: string,
    segment?: ChannelOutputSegmentContext,
  ): void {
    // Unattended turns (loop/webhook task) deliver their answer once, in full,
    // through pushProactive; base never calls onResponseComplete for them, so
    // streaming the chunks here would post the same text to the group twice.
    // 日本語訳: 無人のターン（ループ/webhook タスク）は回答を pushProactive 経由で 1 回だけ丸ごと配信する。
    // 基底クラスはそれらに対して onResponseComplete を呼ばないので、ここでチャンクをストリーミングすると
    // 同じテキストをグループに 2 回投稿してしまう。
    if (this.isProactivePromptTurn(sessionId)) return;
    const currentTurn = this.turnCounter.get(sessionId) ?? 0;
    let state = this.streamState.get(sessionId);
    if (state && state.turn !== currentTurn) {
      // A previous turn's deferred flush chain may still own this entry
      // (onPromptEnd parked the session in pendingStreamDelete with a live
      // timer that delivers its residual). It must stay untouched then: the
      // chain's identity guard (s === state) needs it to tear itself down —
      // dropping it here would strand the residual forever (its .then() sees
      // `current !== state` and returns). This chunk belongs to the new turn:
      // while the parked entry still holds a residual it is stashed in the side
      // buffer below (so this turn's opening survives the settle window),
      // otherwise it is consumed (dropped). Once the chain settles and the
      // stash has been drained, the map is empty and the next chunk starts
      // fresh.
      // 日本語訳: 前のターンの延期フラッシュチェーンがまだこのエントリを所有しているかもしれない（onPromptEnd が
      // 残余を配信する生きたタイマーとともにセッションを pendingStreamDelete に保留した）。その場合は手を付けてはならない:
      // チェーンの同一性ガード（s === state）は自分を破棄するのにこれを必要とする — ここで捨てると残余が永遠に
      // 取り残される（その .then() は `current !== state` を見て return する）。このチャンクは新ターンのもの:
      // 保留中のエントリがまだ残余を持っている間は下のサイドバッファにスタッシュし（決着待ちの間もこのターンの
      // 冒頭が生き残るように）、そうでなければ消費（破棄）する。チェーンが決着しスタッシュが吸い出されれば、
      // マップは空になり次のチャンクは新規に始まる。
      if (state.buffer && this.pendingStreamDelete.has(sessionId)) {
        // Stash this turn's chunks in a side buffer so the HEAD of this
        // turn's reply is not silently dropped while the old chain settles
        // (up to ~10s under rate-limit backoff); they are prepended to the
        // first fresh entry once the chain frees the slot. The entry records
        // this turn so a later teardown can tell a live stash from a
        // superseded one.
        // 日本語訳: このターンのチャンクをサイドバッファにスタッシュし、古いチェーンの決着中（レート制限のバックオフ下で
        // 最大約 10 秒）にこのターンの返信の HEAD が黙って失われないようにする。チェーンが枠を空けたら、最初の新規
        // エントリの先頭に付けられる。エントリはこのターンを記録するので、後の破棄処理が生きたスタッシュと
        // 置き換え済みのものを区別できる。
        const held = this.streamOrphanBuffer.get(sessionId);
        // This path has no flush outlet and a parked predecessor can keep it
        // parked for the process's life (`maxFlushRetries: 0` = unlimited), so
        // bound the stash like state.buffer is bounded. Keep the head — the
        // sealed opening — and log the dropped tail.
        // 日本語訳: この経路にはフラッシュの出口がなく、保留中の先行ターンはプロセスの寿命いっぱい保留し続け得る
        // （`maxFlushRetries: 0` = 無制限）ので、state.buffer と同様にスタッシュにも上限を設ける。先頭 —
        // 封印済みの冒頭 — を残し、捨てた末尾はログに残す。
        const limit = this.streamBufferLimit(state);
        const stashed: QQOrphanStash =
          held && held.turn === currentTurn
            ? {
                turn: currentTurn,
                text: held.text + chunk,
                pre: held.pre,
                capDropped: held.capDropped,
                capLogged: held.capLogged,
                ...(segment?.sourceLabel !== undefined ||
                held.sourceLabel !== undefined
                  ? {
                      sourceLabel: segment?.sourceLabel ?? held.sourceLabel,
                    }
                  : {}),
              }
            : {
                turn: currentTurn,
                text: chunk,
                ...(segment?.sourceLabel !== undefined
                  ? { sourceLabel: segment.sourceLabel }
                  : {}),
              };
        if (stashed.text.length > limit) {
          const before = stashed.text.length;
          // Cap in UTF-16 units on code-point boundaries, so the cut cannot
          // split a surrogate pair.
          // 日本語訳: コードポイント境界で UTF-16 単位の上限を適用するので、切断でサロゲートペアが分割されることはない。
          stashed.text = truncateUtf16Units(stashed.text, limit);
          const droppedText = before - stashed.text.length;
          // `pre` is a prefix of `text` and is what onResponseComplete
          // prepends, so trimming the tail must trim it too. Those characters
          // are the ones `droppedText` already counts (the prefix trim is a
          // subset of the text trim), so the trim is reported but never added
          // to the loss again — counting both would report characters that
          // were never in the stash a second time.
          // 日本語訳: `pre` は `text` の接頭辞で、onResponseComplete が前置するものなので、末尾を削るならそれも削る必要がある。
          // それらの文字は `droppedText` が既に数えている（接頭辞の削減はテキストの削減の部分集合）ので、削減は報告するが
          // 損失に二重加算はしない — 両方数えると、スタッシュになかった文字まで 2 回報告してしまう。
          let preTrimmed = false;
          if (stashed.pre && stashed.pre.length > stashed.text.length) {
            preTrimmed = true;
            stashed.pre = stashed.text;
          }
          // One line per episode, not per chunk: the divert window can stay
          // open for the process's life, so the first overflow reports the
          // loss immediately and every later chunk only accumulates. The
          // cumulative total is reported once when the stash leaves the buffer
          // (reportOrphanStashCap).
          // 日本語訳: チャンクごとではなくエピソードごとに 1 行: 迂回期間はプロセスの寿命いっぱい続き得るので、
          // 最初の超過で損失をすぐに報告し、以降のチャンクは累積するだけ。累計はスタッシュがバッファを離れるときに
          // 1 回だけ報告する（reportOrphanStashCap）。
          stashed.capDropped = (stashed.capDropped ?? 0) + droppedText;
          if ((stashed.capLogged ?? 0) === 0) {
            stashed.capLogged = stashed.capDropped;
            process.stderr.write(
              `[QQ:${this.name}] dropping ${droppedText} chars of diverted turn ${currentTurn} stash` +
                (preTrimmed ? ` and its sealed pre` : '') +
                ` over the buffer limit for ${sanitizeLogText(sessionId, 64)}\n`,
            );
          }
        }
        this.streamOrphanBuffer.set(sessionId, stashed);
        // Self-heal: if the parked entry has no send in flight, its settle
        // chain can never run again (idleFlush discards on a reconnect
        // generation mismatch without clearing the handle), leaving
        // pendingStreamDelete armed for the rest of the process and diverting
        // every later turn out of the streaming path. Re-arm the idle flush
        // with the CURRENT generation so the residual can settle and un-park
        // the session. A handle already live under this generation must be
        // left alone: re-arming on every chunk would push the parked
        // residual's deadline out for as long as the successor streams.
        // 日本語訳: 自己修復: 保留中のエントリに送信中の送信がなければ、その決着チェーンは二度と走らない
        // （idleFlush は再接続世代が一致しないとハンドルをクリアせずに処理を捨てる）。すると pendingStreamDelete が
        // プロセスの残りの間ずっと設定されたままになり、以降のすべてのターンがストリーミング経路から迂回される。
        // *現在の*世代でアイドルフラッシュを再設定し、残余が決着してセッションの保留が解けるようにする。
        // この世代で既に生きているハンドルには手を付けない: チャンクごとに再設定すると、後続ターンがストリーミング
        // している間ずっと、保留中の残余の期限が先送りされてしまう。
        const timerLive =
          state.timer !== null && state.timerReconnectId === this._reconnectId;
        if (!this.flushingSessions.has(sessionId) && !timerLive) {
          if (state.timer) clearTimeout(state.timer);
          const reconnectId = this._reconnectId;
          state.timer = setTimeout(() => {
            this.idleFlush(sessionId, reconnectId);
          }, QQChannel.IDLE_FLUSH_MS);
          state.timerReconnectId = reconnectId;
          state.timer.unref?.();
        }
        return;
      }
      // Superseded turn (a deferred send parked the entry and the new prompt
      // started before the send settled): drop the entry so this turn's
      // chunks cannot append to the old buffer or go out under the old
      // msgId. Any chars still buffered belong to the dead turn and are
      // discarded — with a log so the loss is observable rather than silent.
      // The old chain is safe: its .then()/.catch() identity guards compare
      // the map entry against the captured state object, and the fresh entry
      // created below fails that guard, so the chain can release only its
      // own anchor (expectedMsgId) and never touch a successor's. The
      // parking/flush records must be cleared here: the old chain's guards
      // now fail against the fresh entry and would never delete them —
      // stranding the session so the new turn's onResponseComplete/
      // onPromptEnd both early-return and the buffer is never flushed
      // (silent reply loss). flushingSessions is left alone: it is
      // ownership-keyed, and clearing it here would let the new turn start a
      // second concurrent send while the old tail send is still awaited.
      // 日本語訳: 置き換え済みのターン（延期送信がエントリを保留し、送信が決着する前に新しいプロンプトが始まった）:
      // このターンのチャンクが古いバッファに追記されたり古い msgId で送られたりしないよう、エントリを捨てる。
      // まだバッファにある文字は死んだターンのもので破棄する — 損失が黙って起きないようログを出す。
      // 古いチェーンは安全: その .then()/.catch() の同一性ガードはマップのエントリを取得済みの状態オブジェクトと比較し、
      // 下で作る新規エントリはそのガードに失敗するので、チェーンは自分のアンカー（expectedMsgId）しか解放できず、
      // 後続のものには触れない。保留/フラッシュの記録はここでクリアしなければならない: 古いチェーンのガードは今や
      // 新規エントリに対して失敗するので、それらを決して削除しない — するとセッションが取り残され、新ターンの
      // onResponseComplete/onPromptEnd がどちらも早期 return し、バッファが決してフラッシュされない（返信が黙って失われる）。
      // flushingSessions は触らない: 所有権をキーとしており、ここでクリアすると古い末尾の送信がまだ await されている
      // 間に、新ターンが 2 つ目の並行送信を始められてしまう。
      if (state.buffer) {
        process.stderr.write(
          `[QQ:${this.name}] dropping ${state.buffer.length} chars of superseded turn ${state.turn} for ${sanitizeLogText(sessionId, 64)}\n`,
        );
      }
      // Disarm the entry before the release below: the release guard treats a
      // truthy timer handle or a non-empty buffer as a live flush and vetoes
      // the counter, but this block deletes the entry a few lines later, so no
      // path can ever re-drive that flush. clearTimeout leaves the handle
      // truthy, so null it explicitly. flushingSessions is deliberately left
      // set: a genuinely in-flight send must still veto the release.
      // 日本語訳: 下の解放の前にエントリを無効化する: 解放のガードは、truthy なタイマーハンドルや空でないバッファを
      // 生きたフラッシュとみなしてカウンターの回収を拒否するが、このブロックは数行後にエントリを削除するので、
      // そのフラッシュを再び動かせる経路はない。clearTimeout はハンドルを truthy のまま残すので、明示的に null にする。
      // flushingSessions は意図的に残す: 本当に送信中の送信は引き続き解放を拒否できなければならない。
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      state.buffer = '';
      // The entry carries the sealed pre-boundary head, which the boundary
      // cleared from the bridge's collection — dropping it here would truncate
      // this turn's opening with no other copy. Hand it off before the delete,
      // like every other doomed-entry site — but ONLY when this state is not
      // the session's in-flight flush owner: that chain's payload
      // already carries the head, its success path clears sealedPre, and its
      // permanent-failure arm re-stashes an undelivered head. Handing off here
      // too would deliver the head twice; the guard alone would lose it if that
      // chain gives up, so its transient arm hands off whenever no retry was
      // scheduled for this state (the retryScheduled predicate below).
      // 日本語訳: エントリは封印済みの境界前ヘッドを持っており、境界がブリッジの収集からそれをクリアしている —
      // ここで捨てると、他に複製のないこのターンの冒頭が切り詰められる。他の破棄予定エントリの箇所と同様に、
      // 削除の前に引き渡す — ただしこの状態がセッションの送信中フラッシュの所有者で*ない*場合だけ:
      // そのチェーンのペイロードは既にヘッドを運んでおり、成功経路は sealedPre をクリアし、恒久失敗の分岐は
      // 未配信のヘッドを再スタッシュする。ここでも引き渡すとヘッドを 2 回配信してしまう。一方ガードだけでは
      // そのチェーンが諦めたときにヘッドが失われるので、チェーンの一時的エラー分岐は、この状態にリトライが
      // 予約されなかった場合は必ず引き渡す（下の retryScheduled 述語）。
      if (this.flushingSessions.get(sessionId) !== state) {
        this.handOffSealedPre(state, sessionId);
      }
      // Release before the delete: the release guard scans streamState +
      // flushingSessions for a live flush, so it must still see this entry's
      // in-flight marker or it would drop the msg_seq counter under a send
      // still in flight — QQ dedupes on msg_id + msg_seq and silently drops
      // the tail. The expectedMsgId identity check keeps a successor turn's
      // anchor untouched while still cascading this turn's counter away.
      // 日本語訳: 削除の前に解放する: 解放のガードは streamState + flushingSessions を走査して生きたフラッシュを
      // 探すので、このエントリの送信中マーカーがまだ見えていなければならない。さもないと送信中の送信の下で
      // msg_seq カウンターを消してしまう — QQ は msg_id + msg_seq で重複除外し、末尾を黙って捨てる。
      // expectedMsgId による同一性確認で、このターンのカウンターは連鎖削除しつつ後続ターンのアンカーには触れない。
      if (state.msgId !== undefined) {
        this.releaseSessionReplyAnchor(sessionId, state.msgId);
      }
      this.streamState.delete(sessionId);
      this.pendingStreamDelete.delete(sessionId);
      this.flushedSessions.delete(sessionId);
      state = undefined;
    }
    if (!state) {
      // createStreamState below reuses this session's reply anchor across
      // buffer windows and drops it past its TTL — the rationale lives there.
      // 日本語訳: 下の createStreamState は、このセッションの返信アンカーをバッファ区間をまたいで再利用し、
      // TTL を過ぎたら捨てる — その理由はそちらに書いてある。
      const held = this.streamOrphanBuffer.get(sessionId);
      let sealedPre: string | undefined;
      let stashedLabel: string | undefined;
      if (held !== undefined) {
        if (held.turn === currentTurn) {
          // The previous turn's deferred chain has settled and freed the
          // streamState entry — prepend the stashed chunks so this turn's
          // reply HEAD is delivered in order.
          // 日本語訳: 前のターンの延期チェーンが決着して streamState エントリを空けた — スタッシュしたチャンクを
          // 前置し、このターンの返信の HEAD が順序どおり配信されるようにする。
          this.reportOrphanStashCap(sessionId, held);
          this.streamOrphanBuffer.delete(sessionId);
          // The sealed pre-boundary head has no other copy (the bridge cleared
          // its collection at the boundary), so carry it on the state until the
          // drained send settles: a permanent failure re-stashes it below.
          // 日本語訳: 封印済みの境界前ヘッドには他に複製がない（ブリッジは境界で収集をクリアした）ので、吸い出した
          // 送信が決着するまで状態上に持ち回る: 恒久的に失敗したら下で再スタッシュされる。
          sealedPre = held.pre;
          stashedLabel = held.sourceLabel;
          chunk = held.text + chunk;
        } else {
          this.dropOrphanStash(sessionId, held);
        }
      }
      state = this.createStreamState(
        chatId,
        sessionId,
        chunk,
        currentTurn,
        segment,
      );
      if (sealedPre !== undefined) state.sealedPre = sealedPre;
      // The stash carries the diverted turn's attribution label (a
      // sub-agent/loop segment), and createStreamState only reads one off the
      // draining segment: drop it here and the merged flush goes out
      // unattributed. A label the draining segment supplied wins — same merge
      // as onPromptEnd's stash drain — and this must land before the size-cap
      // check below, which subtracts the rendered label's length.
      // 日本語訳: スタッシュは迂回されたターンの帰属ラベル（サブエージェント/ループのセグメント）を持っており、
      // createStreamState は吸い出し中のセグメントからしかラベルを読まない: ここで落とすと統合後のフラッシュは
      // 帰属なしで送られる。吸い出し中のセグメントが与えたラベルが優先 — onPromptEnd のスタッシュ吸い出しと同じ統合 —
      // で、これは下のサイズ上限チェック（描画したラベルの長さを差し引く）より前に設定しなければならない。
      // 【補足】`a ??= b` は「a が null/undefined のときだけ b を代入する」論理代入演算子。
      state.sourceLabel ??= stashedLabel;
      this.streamState.set(sessionId, state);
    } else {
      state.sourceLabel ??= segment?.sourceLabel;
      state.buffer += chunk;
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
    }
    // Size-cap flush: reserve room for the independently rendered source
    // label and prevent concurrent sends.
    // 日本語訳: サイズ上限によるフラッシュ: 別に描画される送信元ラベルの分の余地を確保し、並行送信を防ぐ。
    if (state.buffer.length >= this.streamBufferLimit(state)) {
      const buf = state.buffer;
      state.buffer = '';
      if (this.flushingSessions.has(sessionId)) {
        // Send in-flight — re-buffer and let the in-flight send's .then() pick it up （送信中 — 再バッファし、送信中の送信の .then() に拾わせる）
        state.buffer = buf + (state.buffer || '');
        const reconnectId = this._reconnectId;
        state.timer = setTimeout(() => {
          this.idleFlush(sessionId, reconnectId);
        }, QQChannel.IDLE_FLUSH_MS);
        state.timerReconnectId = reconnectId;
        state.timer.unref?.();
        return;
      }
      this.flushAndTrack(sessionId, buf, state, 'idleFlush');
      return;
    }
    const reconnectId = this._reconnectId;
    state.timer = setTimeout(() => {
      this.idleFlush(sessionId, reconnectId);
    }, QQChannel.IDLE_FLUSH_MS);
    state.timerReconnectId = reconnectId;
    state.timer.unref?.();
  }

  // 【補足】アイドルタイマーの発火時に呼ばれる。reconnectId はタイマー設定時の再接続世代で、
  // 現在と一致しなければ（その間に再接続した）基本的に破棄する。別の送信が進行中なら再スケジュールし、
  // そうでなければバッファを取り出して flushAndTrack で送る。
  private idleFlush(sessionId: string, reconnectId: number): void {
    if (this._reconnectId !== reconnectId) {
      const parked = this.streamState.get(sessionId);
      if (this.pendingStreamDelete.has(sessionId) && parked?.buffer) {
        // The generation bumped while a residual was parked and no further
        // chunk will arrive to self-heal it, so discarding here would strand
        // the text and leave pendingStreamDelete armed forever. Re-arm under
        // the current generation; the re-armed timer carries that generation,
        // so it only re-arms again if another bump happens.
        // 日本語訳: 残余が保留されている間に世代が進み、自己修復のためのチャンクももう来ないので、ここで捨てると
        // テキストが取り残され pendingStreamDelete が永遠に設定されたままになる。現在の世代で再設定する。
        // 再設定したタイマーはその世代を持つので、再び世代が進んだときだけ再設定が繰り返される。
        if (parked.timer) clearTimeout(parked.timer);
        const currentReconnectId = this._reconnectId;
        parked.timer = setTimeout(() => {
          this.idleFlush(sessionId, currentReconnectId);
        }, QQChannel.IDLE_FLUSH_MS);
        parked.timerReconnectId = currentReconnectId;
        parked.timer.unref?.();
        process.stderr.write(
          `[QQ:${this.name}] idleFlush re-armed after reconnect session=${sanitizeLogText(sessionId, 32)}\n`,
        );
      } else {
        process.stderr.write(
          `[QQ:${this.name}] idleFlush discarded (reconnect) session=${sanitizeLogText(sessionId, 32)}\n`,
        );
      }
      return;
    }
    const state = this.streamState.get(sessionId);
    if (!state || !state.buffer) return;
    if (this.flushingSessions.has(sessionId)) {
      // Another send is in-flight — re-schedule the idle timer so we retry
      // later. The handle on state.timer may be our own expired-but-truthy
      // timer (it fired while still blocked): clear it so the re-arm below
      // is unconditional and the tail can never be stranded.
      // 日本語訳: 別の送信が進行中 — アイドルタイマーを再スケジュールして後で再試行する。state.timer のハンドルは
      // 自分自身の期限切れだが truthy なタイマー（まだブロック中に発火した）かもしれないので、クリアして下の
      // 再設定を無条件にし、末尾が取り残されないようにする。
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      const retryReconnectId = this._reconnectId;
      state.timer = setTimeout(() => {
        this.idleFlush(sessionId, retryReconnectId);
      }, QQChannel.IDLE_FLUSH_MS);
      state.timerReconnectId = retryReconnectId;
      state.timer.unref?.();
      return;
    }
    const buffer = state.buffer;
    state.buffer = '';
    state.timer = null; // Clear expired one-shot timer reference （期限切れの一回限りタイマーへの参照をクリアする）
    this.flushAndTrack(sessionId, buffer, state, 'idleFlush');
  }

  /**
   * Shared send-and-track helper used by idleFlush and onToolCall.
   * Encapsulates .then() (cleanup on success) and .catch() (retry/re-buffer
   * on failure) logic to eliminate duplication.
   *
   * 日本語
   * idleFlush と onToolCall が使う共通の「送信して追跡する」ヘルパー。
   * .then()（成功時の後始末）と .catch()（失敗時のリトライ/再バッファ）のロジックをまとめ、重複をなくす。
   * 【補足】戻り値は void で Promise を返さない（呼び出し元は await しない＝投げっぱなし）。
   * 結果は flushingSessions / pendingStreamDelete / streamState などの共有状態を通じて後続処理に伝わる。
   * 大きく 4 つの段階がある:
   *   1. 送信前: flushingSessions に登録し、この送信が運ぶ封印（carriedSeal）を記録、送信単位のフラグをリセット
   *   2. .then(): 成功（またはルートブロックを例外化）。封印のクリア、延期中の完了処理（pendingStreamDelete）の続き
   *   3. .catch(): 恒久失敗なら損失をログに出して状態を破棄、一時失敗なら再バッファしてリトライ
   *   4. .finally(): flushingSessions の所有マーカーを外し、保留していたアンカー解放を行う
   */
  private flushAndTrack(
    sessionId: string,
    buffer: string,
    state: QQStreamState,
    logLabel: string,
  ): void {
    this.flushingSessions.set(sessionId, state);
    // The seal this payload carries, if any. A boundary can seal NEW text while
    // this send is in flight (chunks keep arriving into state.buffer), and that
    // seal describes the residual, not this payload — read it once here so the
    // success path below clears only what this send actually delivered.
    // 日本語訳: このペイロードが運ぶ封印（あれば）。送信中に境界が*新しい*テキストを封印することがあり
    // （チャンクは state.buffer に届き続ける）、その封印はこのペイロードではなく残余を表す — ここで 1 回だけ
    // 読んでおき、下の成功経路がこの送信が実際に配信したものだけをクリアするようにする。
    const carriedSeal = state.sealedPre;
    // Scoped to this flight: the boundary hooks set this if a boundary clears
    // the bridge's collection before this send settles. A stale value from an
    // earlier flight would re-seal text this payload never carried.
    // 日本語訳: この送信に限定: 境界フックは、この送信が決着する前に境界がブリッジの収集をクリアしたらこれを設定する。
    // 以前の送信の古い値が残っていると、このペイロードが運んでいないテキストを再封印してしまう。
    state.boundaryClearedInFlight = undefined;
    state.sealWidenedInFlight = undefined;
    // Scoped to this flight too: a stash merged during the PREVIOUS flight is
    // already part of this payload (the re-buffer arms fold it in), so its
    // boundary marker must not reorder this flight's re-buffer.
    // 日本語訳: これもこの送信に限定: *前の*送信中に統合されたスタッシュは既にこのペイロードの一部
    // （再バッファ分岐が取り込む）なので、その境界マーカーがこの送信の再バッファの順序を変えてはならない。
    state.staleStashPrefix = undefined;
    // Terminal release owed by this chain, performed in .finally() after the
    // ownership-keyed marker is cleared: releasing while the marker is still
    // set makes releaseSessionReplyAnchor's in-flight guard return early, and
    // the state entry is dropped just below, so the msg_seq counter would
    // otherwise leak forever.
    // 日本語訳: このチェーンが負う最終的な解放。所有権をキーとするマーカーがクリアされた後に .finally() で行う:
    // マーカーが設定されたまま解放すると releaseSessionReplyAnchor の送信中ガードが早期 return し、
    // 状態エントリはすぐ下で削除されるので、さもないと msg_seq カウンターが永遠に漏れる。
    let deferredRelease: string | undefined;
    // sendMessage throws DeliveryError for delivery failures.
    // RETRY_EXHAUSTED, ACTIVE_MSG_DISABLED, and FALLBACK_FAILED are
    // permanent. RATE_LIMITED is transient and falls through to re-buffer/retry.
    // 日本語訳: sendMessage は配信失敗時に DeliveryError を投げる。RETRY_EXHAUSTED・ACTIVE_MSG_DISABLED・
    // FALLBACK_FAILED は恒久的。RATE_LIMITED は一時的で、再バッファ/リトライに進む。
    this.sendMessageWithReplyContext(
      state.chatId,
      buffer,
      state.replyContext,
      state.sourceLabel,
      state.msgId,
      state.msgIdTimestamp,
    )
      .then((blocked) => {
        // A route-blocked send resolves without throwing and never reached the
        // wire (resolveRoute classifies a failed token refresh as 'transient'),
        // so running the delivery arm below would record this payload as
        // delivered: flushedSessions would make onResponseComplete skip its
        // fullText fallback, the sealed head would be cleared, and the operator
        // would get no reply and no loss log. Route the block through the same
        // arms a thrown DeliveryError uses — 'transient' re-buffers/retries
        // under maxFlushRetries, 'permanent' takes the permanent-failure
        // teardown. Neither may mark the session flushed.
        // 日本語訳: ルートでブロックされた送信は例外を投げずに resolve し、回線には届いていない（resolveRoute は
        // トークン更新失敗を 'transient' に分類する）。下の配信分岐を実行するとこのペイロードを配信済みと記録してしまう:
        // flushedSessions により onResponseComplete は fullText のフォールバックを省き、封印済みヘッドはクリアされ、
        // 運用者には返信も損失ログも届かない。ブロックは例外の DeliveryError と同じ分岐に流す — 'transient' は
        // maxFlushRetries の範囲で再バッファ/リトライ、'permanent' は恒久失敗の破棄処理。どちらもセッションを
        // フラッシュ済みにしてはならない。
        if (blocked !== undefined) {
          throw blocked === 'permanent'
            ? new DeliveryError(
                'FALLBACK_FAILED',
                `outgoing route permanently blocked for ${state.chatId}`,
              )
            : new Error('outgoing route unresolved');
        }
        // This send carried the sealed pre-boundary head (the drain folded it
        // into this buffer), so it must not be re-stashed by a later permanent
        // failure — onResponseComplete would prepend it and deliver a second
        // standalone copy. Clear it on both success paths (state current and
        // session died) because the head is out either way. Guarded on identity
        // and on the per-flight marker: a boundary that re-sealed the live
        // turn's residual during the flight wrote a seal that was never in this
        // payload and is that residual's only copy, so clearing it here would
        // drop the text when the residual's own flush fails permanently. The
        // seal text alone cannot tell the two apart — the residual may repeat
        // the carried seal byte for byte. 'payload' is not a re-seal: the
        // boundary stripped the delivery from fullText without rewriting
        // sealedPre, so this send still carried that seal.
        // 日本語訳: この送信は封印済みの境界前ヘッドを運んだ（吸い出しがこのバッファに畳み込んだ）ので、後の恒久失敗で
        // 再スタッシュされてはならない — onResponseComplete がそれを前置して、単独の 2 つ目の複製を配信してしまう。
        // ヘッドはどちらにせよ送られたので、両方の成功経路（状態が最新 / セッションが消滅）でクリアする。
        // 同一性と送信単位マーカーでガードする: 送信中に実行中ターンの残余を境界が再封印した場合、その封印は
        // このペイロードには含まれておらず残余の唯一の複製なので、ここでクリアすると残余自身のフラッシュが恒久失敗した
        // ときにテキストを失う。封印テキストだけでは両者を区別できない — 残余は持ち越した封印とバイト単位で一致し得る。
        // 'payload' は再封印ではない: 境界は sealedPre を書き換えずに fullText から配信分を剥がしたので、
        // この送信はやはりその封印を運んでいた。
        if (
          state.sealedPre === carriedSeal &&
          state.boundaryClearedInFlight !== 'residual'
        ) {
          state.sealedPre = undefined;
        } else if (
          state.sealWidenedInFlight === true &&
          state.boundaryClearedInFlight !== 'residual' &&
          carriedSeal !== undefined &&
          (state.sealedPre?.length ?? 0) >= carriedSeal.length
        ) {
          // onPromptEnd's stash merge prepended the older stash head in front
          // of the seal this send captured, so the delivered head is the
          // widened value's suffix: strip exactly the delivered length and keep
          // the prepended head, which is the merged stash's only copy. The gate
          // is the per-flight flag, not a comparison of seal text (see
          // sealClearedPayload): the prepended head may repeat the delivered
          // head byte for byte, and a 'residual' marker still means the seal is
          // the undelivered residual's only copy, so it is never narrowed. The
          // length check keeps a seal a boundary overwrote shorter than the
          // carried one from being chopped at all.
          // Non-null: the length test above proved the seal exists and is at
          // least as long as the carried seal.
          // 日本語訳: onPromptEnd のスタッシュ統合が、この送信が取得した封印の前に古いスタッシュヘッドを前置したので、
          // 配信したヘッドは広げた値の接尾辞: 配信した長さだけを正確に剥がし、統合したスタッシュの唯一の複製である
          // 前置ヘッドは残す。ゲートは封印テキストの比較ではなく送信単位のフラグ（sealClearedPayload 参照）:
          // 前置ヘッドは配信したヘッドとバイト単位で一致し得るし、'residual' マーカーは封印が未配信の残余の唯一の
          // 複製であることを意味するので決して狭めない。長さチェックにより、境界が持ち越し封印より短く上書きした封印は
          // 一切切り詰めない。
          // 非 null: 上の長さテストで封印が存在し、持ち越し封印以上の長さであることが証明済み。
          state.sealedPre =
            state.sealedPre!.slice(
              0,
              state.sealedPre!.length - carriedSeal.length,
            ) || undefined;
        }
        // #3: Guard — if session died during in-flight send, touch nothing
        // of the entry's, but do release the anchor: no later settle can run
        // for this state, so otherwise its msg_seq counter is stranded.
        // 日本語訳: #3: ガード — 送信中にセッションが消滅していたら、エントリのものには一切触れないが、アンカーは解放する:
        // この状態に対する後の決着処理は走らないので、さもないと msg_seq カウンターが取り残される。
        const current = this.streamState.get(sessionId);
        if (current !== state) {
          if (state.msgId !== undefined) {
            this.releaseSessionReplyAnchor(sessionId, state.msgId);
          }
          return;
        }
        current.retryCount = 0;
        this.flushedSessions.add(sessionId);

        if (this.pendingStreamDelete.has(sessionId)) {
          this.pendingStreamDelete.delete(sessionId);
          // #2: Flush immediately — idle timer would add unnecessary delay
          // onResponseComplete already fired. When a residual buffer is still
          // queued, do NOT release the per-session reply anchor here: the
          // re-flush's sendMessage reads msg_seq from msgSeqMap, and dropping
          // the counter now would reset msg_seq to 1 (QQ dedupes on msg_id +
          // msg_seq and silently drops the tail). Re-arm the pending flag so
          // whichever branch settles the re-flush chain (its .then() success
          // path, or .catch() retry/exhaustion) performs the release exactly
          // once.
          // 日本語訳: #2: 即時フラッシュ — onResponseComplete は既に発火済みなので、アイドルタイマーは無駄な遅延になる。
          // 残余バッファがまだ待っている場合は、ここでセッション単位の返信アンカーを解放しない: 再フラッシュの
          // sendMessage は msgSeqMap から msg_seq を読むので、今カウンターを消すと msg_seq が 1 にリセットされる
          // （QQ は msg_id + msg_seq で重複除外し、末尾を黙って捨てる）。保留フラグを再設定し、再フラッシュチェーンを
          // 決着させる分岐（.then() の成功経路、または .catch() のリトライ/枯渇）が解放をちょうど 1 回行うようにする。
          const s = this.streamState.get(sessionId);
          if (s === state && s.buffer) {
            this.pendingStreamDelete.add(sessionId);
            // Don't clear buffer or retryCount — idleFlush will pick them up.
            // Clear any stale timer handle first so idleFlush's blocked-branch
            // re-arm is unconditional.
            // 日本語訳: バッファや retryCount はクリアしない — idleFlush が拾う。古いタイマーハンドルを先にクリアし、
            // idleFlush のブロック分岐での再設定が無条件になるようにする。
            if (s.timer) {
              clearTimeout(s.timer);
              s.timer = null;
            }
            this.idleFlush(sessionId, this._reconnectId);
            // Don't return — let .finally() clear flushingSessions
            // so deferred idleFlush can proceed.
            // 日本語訳: return しない — .finally() に flushingSessions をクリアさせ、延期した idleFlush が進めるようにする。
          } else {
            // No own anchor (proactive turn / expired TTL) — nothing to
            // release, and an unconditional release here would delete a
            // successor turn's anchor. See .catch() release points.
            // 日本語訳: 自分のアンカーがない（能動ターン / TTL 切れ）— 解放するものはなく、ここで無条件に解放すると
            // 後続ターンのアンカーを消してしまう。.catch() の解放箇所を参照。
            deferredRelease = state.msgId;
            if (s === state) {
              // Terminal settle of a deferred/cancelled turn while this state
              // is still current: the turn is fully over, so drop the flush
              // record and turn counter that onResponseComplete/onPromptEnd
              // would otherwise have cleaned. Guarded by `s === state` — a
              // successor turn that replaced the state owns its own
              // turnCounter/flushedSessions and must be left untouched.
              // 日本語訳: この状態がまだ最新のまま、延期/キャンセルされたターンが最終決着した: ターンは完全に終わったので、
              // onResponseComplete/onPromptEnd が本来掃除するはずだったフラッシュ記録とターンカウンターを削除する。
              // `s === state` でガードする — 状態を置き換えた後続ターンは自分の turnCounter/flushedSessions を所有しており、
              // 触れてはならない。
              this.flushedSessions.delete(sessionId);
              this.deleteTurnGenerationIfOwned(state, sessionId);
            }
          }
        }

        // #8: Clean up streamState only if no content arrived during send.
        // NOTE: does NOT release sessionReplyMsgId here — a mid-response
        // window gap (no onResponseComplete yet) must keep the anchor so the
        // next window's fresh state entry reuses it.
        // 日本語訳: #8: 送信中に内容が届かなかった場合だけ streamState を掃除する。
        // 注意: ここでは sessionReplyMsgId を解放しない — 応答途中の区間の切れ目（まだ onResponseComplete 前）では
        // アンカーを保持し、次の区間の新しい状態エントリがそれを再利用できるようにする必要がある。
        const s = this.streamState.get(sessionId);
        if (s === state && !s.buffer) {
          this.streamState.delete(sessionId);
        }
      })
      .catch((e: unknown) => {
        if (isPermanentDeliveryError(e)) {
          // The text that accumulated into state.buffer while this send was in
          // flight is dropped with the entry below, so the loss log must report
          // it too: the payload count alone under-reports what the operator
          // loses. Except the residual a boundary captured: captureBoundaryClear
          // copies exactly that text into sealedPre and flags the flight
          // 'residual', and the handoff seal below preserves and delivers it
          // separately, so counting it here would report the same characters
          // twice. Only the buffer beyond the captured residual is lost here.
          //
          // The same holds for the payload itself in the branch below that
          // folds it into the handoff seal (`boundaryClearedInFlight` set while
          // this entry still owns the live turn): the seal is then delivered or
          // re-stashed, so those characters are preserved, not dropped, and
          // counting them would report the payload as lost while the operator
          // still receives it. Only the in-flight text beyond the captured
          // residual is genuinely lost in that branch. Gated on ownsSession
          // like the handoff itself: an unowned entry's seal is dropped (and
          // logged) by handOffSealedPre, so its whole payload is a real loss.
          // 日本語訳: この送信中に state.buffer に蓄積したテキストは下でエントリと一緒に捨てられるので、損失ログにも
          // それを含めなければならない: ペイロードの文字数だけでは運用者が失う量を過少報告する。ただし境界が取り込んだ
          // 残余は除く: captureBoundaryClear はまさにそのテキストを sealedPre にコピーして送信に 'residual' の印を付け、
          // 下の引き渡し用封印がそれを保存して別に配信するので、ここで数えると同じ文字を 2 回報告することになる。
          // ここで失われるのは取り込まれた残余を超えるバッファ部分だけ。
          //
          // 下の、ペイロードを引き渡し用封印に畳み込む分岐（このエントリがまだ実行中ターンを所有している間に
          // `boundaryClearedInFlight` が設定された場合）のペイロード自体も同様: 封印はその後配信または再スタッシュされるので、
          // それらの文字は捨てられず保存される。数えると、運用者がまだ受け取るのにペイロードを損失と報告してしまう。
          // その分岐で本当に失われるのは、取り込まれた残余を超える送信中テキストだけ。引き渡し自体と同様に ownsSession で
          // ゲートする: 所有されていないエントリの封印は handOffSealedPre が捨てる（ログも出す）ので、ペイロード全体が実際の損失。
          const payloadFoldedIntoSeal =
            state.boundaryClearedInFlight !== undefined &&
            this.ownsLiveTurn(sessionId, state) &&
            this.ownsSession(sessionId, state);
          // The else arm of the handoff below preserves the seal this send
          // carried: the payload's own head when the drain folded the stash's
          // `pre` in front of its text (a boundary between a chunk and the idle
          // flush is a normal sequence, and it leaves exactly that seal on the
          // entry). handOffSealedPre re-stashes or delivers it, so those
          // characters are preserved while the rest of the payload is not —
          // charging the whole payload reports delivered text as lost. No
          // carried seal preserves nothing, so the whole payload stays a real
          // loss. Gated on ownsSession like the handoff itself: an unowned
          // entry's seal is dropped (and logged) by handOffSealedPre.
          // 日本語訳: 下の引き渡しの else 分岐は、この送信が運んだ封印を保存する: 吸い出しがスタッシュの `pre` をテキストの
          // 前に畳み込んだ場合はペイロード自身のヘッド（チャンクとアイドルフラッシュの間の境界は普通の流れで、ちょうど
          // その封印がエントリに残る）。handOffSealedPre がそれを再スタッシュまたは配信するので、それらの文字は保存され、
          // ペイロードの残りは保存されない — ペイロード全体を損失に計上すると配信済みテキストを損失と報告してしまう。
          // 持ち越し封印がなければ何も保存されないので、ペイロード全体が実際の損失のまま。引き渡し自体と同様に
          // ownsSession でゲートする: 所有されていないエントリの封印は handOffSealedPre が捨てる（ログも出す）。
          const payloadPreservedBySeal =
            !payloadFoldedIntoSeal &&
            carriedSeal !== undefined &&
            this.ownsSession(sessionId, state)
              ? Math.min(carriedSeal.length, buffer.length)
              : 0;
          // The widened reconstruction below (else arm) rebuilds the whole
          // undelivered window from this flight's payload, so every character
          // of `buffer` is preserved even when the entry is superseded — a
          // carried seal is not required for that and the old gate on it made
          // the arm report a loss it no longer causes. Gated on ownsSession
          // like the handoff itself: an unowned entry's reconstruction is
          // dropped (and logged) by handOffSealedPre.
          //
          // It is owed whenever a boundary cleared the bridge's collection
          // during the widened flight AND the widened seal does not already
          // hold the payload: 'residual' means the boundary overwrote the
          // widened value, and `carriedSeal === undefined` means the flight
          // started with no seal at all, so onPromptEnd's merge could only
          // prepend the older head. With a carried seal and marker 'payload'
          // the live seal already ends with the widened value, so rebuilding
          // there would duplicate the payload.
          // 日本語訳: 下の（else 分岐の）広げた再構成は、この送信のペイロードから未配信区間全体を作り直すので、エントリが
          // 置き換え済みでも `buffer` のすべての文字が保存される — そのために持ち越し封印は不要で、以前それでゲートしていたため
          // この分岐はもう起こさない損失を報告していた。引き渡し自体と同様に ownsSession でゲートする: 所有されていない
          // エントリの再構成は handOffSealedPre が捨てる（ログも出す）。
          //
          // 再構成が必要なのは、広げた送信中に境界がブリッジの収集をクリアし、*かつ*広げた封印がまだペイロードを
          // 含んでいない場合: 'residual' は境界が広げた値を上書きしたことを意味し、`carriedSeal === undefined` は送信が
          // 封印なしで始まったことを意味するので、onPromptEnd の統合は古いヘッドを前置することしかできなかった。
          // 持ち越し封印があってマーカーが 'payload' なら、生きた封印は既に広げた値で終わっているので、そこで再構成すると
          // ペイロードが重複する。
          const widenedWindowReconstructionOwed =
            !payloadFoldedIntoSeal &&
            state.sealWidenedInFlight === true &&
            state.boundaryClearedInFlight !== undefined &&
            (state.boundaryClearedInFlight === 'residual' ||
              carriedSeal === undefined);
          const payloadReconstructedIntoSeal =
            widenedWindowReconstructionOwed &&
            this.ownsSession(sessionId, state);
          const preservedInFlight =
            payloadFoldedIntoSeal || payloadReconstructedIntoSeal
              ? buffer.length
              : payloadPreservedBySeal;
          // A widened in-flight seal already folds the whole `state.buffer`
          // window into the handoff below, so every character counted here is
          // delivered (or re-stashed) and the subtraction would report them as
          // lost: the widened reconstruction is `head + payload + residual`, of
          // which only the residual is the captured, separately-preserved part.
          // Nothing is dropped in flight on that arm, so report zero. Without a
          // widening the subtraction is the pre-existing arithmetic and every
          // un-widened log line stays byte for byte what it was.
          // 日本語訳: 送信中に広げた封印は `state.buffer` の区間全体を下の引き渡しに畳み込むので、ここで数える文字は
          // すべて配信（または再スタッシュ）され、差し引くと損失として報告してしまう: 広げた再構成は
          // `head + payload + residual` で、そのうち取り込み済みで別に保存されるのは残余だけ。その分岐では送信中に
          // 捨てられるものはないのでゼロを報告する。広げていなければ差し引きは従来どおりの計算で、広げていない場合の
          // ログ行はすべてバイト単位で従来のまま。
          const droppedInFlight =
            state.sealWidenedInFlight === true
              ? 0
              : state.buffer.length - this.capturedResidual(state).length;
          const droppedParts: string[] = [];
          const lostInFlight = buffer.length - preservedInFlight;
          if (lostInFlight > 0) {
            droppedParts.push(`${lostInFlight} chars`);
          }
          if (droppedInFlight > 0) {
            droppedParts.push(`${droppedInFlight} chars buffered in flight`);
          }
          process.stderr.write(
            `[QQ:${this.name}] ${logLabel} delivery failed (${e.code}): ${sanitizeLogText(e.message, 200)}, ` +
              (droppedParts.length > 0
                ? `dropping ${droppedParts.join(' plus ')}`
                : preservedInFlight > 0
                  ? `dropping nothing (${preservedInFlight} chars preserved in the handoff seal)`
                  : 'dropping nothing') +
              '\n',
          );
          // RETRY_EXHAUSTED / ACTIVE_MSG_DISABLED / FALLBACK_FAILED = permanent failure.
          // Drop everything — including any residual buffer that arrived concurrently.
          // 日本語訳: RETRY_EXHAUSTED / ACTIVE_MSG_DISABLED / FALLBACK_FAILED = 恒久的な失敗。
          // すべて捨てる — 並行して届いた残余バッファも含めて。
          const current = this.streamState.get(sessionId);
          // Hand the sealed pre-boundary head off BEFORE any delete and outside
          // the identity guard below: this entry carries the only copy,
          // and the boundary cleared the bridge's collection so it is absent
          // from fullText. The handoff is itself gated on session ownership
          // inside handOffSealedPre (ownsSession), which drops the seal when the
          // session was torn down or replaced outright. A superseded state
          // reached here precisely because the superseded branch left the head
          // in place for the in-flight owner — when this send is that owner and
          // it fails permanently, this arm is the only remaining chance to
          // re-stash it; a parked turn with no successor delivers it on its own
          // anchor. handOffSealedPre is idempotent (it clears sealedPre at
          // its top), so a state that already handed off is a no-op. The seal
          // this send carried is passed too: a boundary may have re-sealed the
          // state while it was in flight, and only this chain knows the older
          // head ever existed. When such a boundary cleared the collection
          // during the flight, the entry's seal is widened to the whole payload
          // first (folded in, so the merge below is not applied twice) — but
          // only while this state still owns the live turn: a superseded
          // entry's text is abandoned with its permanent failure and must not
          // be injected into a successor's reply.
          // 日本語訳: 封印済みの境界前ヘッドを、どの削除よりも*前*に、かつ下の同一性ガードの外で引き渡す: このエントリが
          // 唯一の複製を持っており、境界がブリッジの収集をクリアしたので fullText にもない。引き渡し自体は
          // handOffSealedPre 内でセッションの所有権（ownsSession）によりゲートされ、セッションが破棄されたり丸ごと
          // 置き換えられたりしていれば封印を捨てる。置き換え済みの状態がここに到達するのは、まさに置き換え分岐が
          // 送信中の所有者のためにヘッドをその場に残したから — この送信がその所有者で恒久的に失敗したなら、この分岐が
          // 再スタッシュする最後の機会。後続のない保留ターンは自分のアンカーでそれを配信する。handOffSealedPre は冪等
          // （先頭で sealedPre をクリアする）なので、既に引き渡した状態では何もしない。この送信が運んだ封印も渡す:
          // 送信中に境界が状態を再封印したかもしれず、古いヘッドが存在したことを知っているのはこのチェーンだけ。
          // そのような境界が送信中に収集をクリアした場合は、まずエントリの封印をペイロード全体に広げる（畳み込むので
          // 下の統合は二重に適用されない）— ただしこの状態がまだ実行中ターンを所有している間だけ: 置き換え済みの
          // エントリのテキストは恒久失敗とともに放棄され、後続の返信に注入してはならない。
          if (payloadFoldedIntoSeal) {
            // A boundary cleared the bridge's collection, so the whole
            // undelivered window must be re-sealed. When onPromptEnd's stash
            // merge widened the seal during this flight, that window is the
            // reconstruction rebufferAfterStashMerge builds from the entry —
            // the OLDER stashed head, then this payload, then whatever
            // accumulated since — exactly what the transient re-buffer arm
            // seals. sealClearedPayload would instead put the payload in front
            // of the head and drop the head with the entry. Both arms ask the
            // same rule (sealForClearedWindow) so they cannot drift.
            // 日本語訳: 境界がブリッジの収集をクリアしたので、未配信の区間全体を再封印しなければならない。この送信中に
            // onPromptEnd のスタッシュ統合が封印を広げていた場合、その区間は rebufferAfterStashMerge がエントリから作る
            // 再構成 — *古い*スタッシュヘッド、次にこのペイロード、その後に蓄積したもの — で、一時的エラーの再バッファ
            // 分岐が封印するものと全く同じ。sealClearedPayload ではペイロードをヘッドの前に置き、ヘッドをエントリと一緒に
            // 捨ててしまう。両分岐とも同じ規則（sealForClearedWindow）に問い合わせるので、食い違うことはない。
            state.sealedPre = this.sealForClearedWindow(state, buffer, () =>
              this.rebufferAfterStashMerge(state, buffer),
            );
            this.handOffSealedPre(state, sessionId);
          } else {
            // onPromptEnd's stash merge already folded the carried head into
            // the live seal as its suffix (sealWidenedInFlight), so passing it
            // again would prepend the delivered head a second time in
            // handOffSealedPre's merge. Same rule resealOnRebuffer applies.
            //
            // EXCEPT when the widened seal does not already hold the payload.
            // Two explicit states say so, and neither is a text comparison:
            //
            //  * marker 'residual' — the boundary overwrote the widened seal
            //    with its own live residual, which is the OLDER stashed head
            //    plus whatever arrived since the boundary. The in-flight payload
            //    belongs BETWEEN those two portions: the exact
            //    `head + payload + newer` window rebufferAfterStashMerge
            //    rebuilds. Suppressing `carriedSeal` would drop the payload (it
            //    is on no wire and in no seal) while a plain prepend would
            //    transpose it in front of the older head ('PA').
            //
            //  * `carriedSeal === undefined` with any boundary marker — the
            //    flight started with no seal, so onPromptEnd's merge could only
            //    prepend the older head; the widened seal is the head alone and
            //    misses the payload the boundary stripped from the collection.
            //
            // With a carried seal and marker 'payload' (or no marker) the live
            // seal still ends with the widened value and already holds the
            // carried head as its suffix, so rebuilding there would duplicate
            // the payload (the very 'PAP' this branch prevents). No marker at
            // all means no boundary cleared the collection, so the payload is
            // still in fullText and must not be welded into the seal.
            //
            // The window is rebuilt from THIS FLIGHT's payload, not from
            // `carriedSeal`: the send may have started with no seal at all, and
            // `buffer` is what the wire was asked to carry either way. Both arms
            // therefore ask sealForClearedWindow with the same payload, so they
            // cannot drift — the payloadFoldedIntoSeal arm above uses exactly
            // the same expression.
            // 日本語訳: onPromptEnd のスタッシュ統合が、持ち越したヘッドを既に生きた封印の接尾辞として畳み込んでいる
            // （sealWidenedInFlight）ので、もう一度渡すと handOffSealedPre の統合で配信済みヘッドを二重に前置してしまう。
            // resealOnRebuffer が適用するのと同じ規則。
            //
            // *例外*は、広げた封印がまだペイロードを含んでいない場合。それを示す明示的な状態が 2 つあり、どちらも
            // テキスト比較ではない:
            //
            //  * マーカー 'residual' — 境界が広げた封印を自身の生きた残余で上書きした。残余は*古い*スタッシュヘッドと
            //    境界以降に届いたものの和。送信中のペイロードはその 2 つの部分の*間*に属する: まさに
            //    rebufferAfterStashMerge が作り直す `head + payload + newer` の区間。`carriedSeal` を抑止すると
            //    ペイロードが失われ（回線にも封印にもない）、単純に前置すると古いヘッドの前に入れ替わってしまう（'PA'）。
            //
            //  * 何らかの境界マーカーがあって `carriedSeal === undefined` — 送信は封印なしで始まったので、onPromptEnd の
            //    統合は古いヘッドを前置することしかできなかった。広げた封印はヘッドだけで、境界が収集から剥がした
            //    ペイロードが欠けている。
            //
            // 持ち越し封印があってマーカーが 'payload'（またはマーカーなし）なら、生きた封印はまだ広げた値で終わっており
            // 持ち越したヘッドを接尾辞として既に含むので、そこで作り直すとペイロードが重複する（この分岐が防ぐ 'PAP' そのもの）。
            // マーカーがまったくなければ境界は収集をクリアしていないので、ペイロードはまだ fullText にあり、封印に溶接してはならない。
            //
            // 区間は `carriedSeal` からではなく*この送信の*ペイロードから作り直す: 送信は封印なしで始まったかもしれず、
            // どちらにせよ回線に載せようとしたのは `buffer` だから。よって両分岐は同じペイロードで sealForClearedWindow に
            // 問い合わせ、食い違わない — 上の payloadFoldedIntoSeal 分岐はまったく同じ式を使っている。
            if (widenedWindowReconstructionOwed) {
              state.sealedPre = this.sealForClearedWindow(state, buffer, () =>
                this.rebufferAfterStashMerge(state, buffer),
              );
            }
            this.handOffSealedPre(
              state,
              sessionId,
              undefined,
              state.sealWidenedInFlight ? undefined : carriedSeal,
            );
          }
          if (current === state) {
            this.streamState.delete(sessionId);
          }
          // Release only when the settle is terminal (the session was parked
          // for teardown) or this entry was superseded by a later turn. While
          // this state is still the session's live turn, the anchor belongs to
          // the reply still streaming: releasing it now cascades the
          // msgSeqMap counter away, and the next chunk re-resolves the same
          // msg_id from replyContextByMessageId and restarts msg_seq at 1 —
          // a pair QQ already accepted, which it dedupes and silently drops.
          // onResponseComplete's terminal release reclaims it at turn end.
          // 日本語訳: 決着が最終的（セッションが破棄のために保留されていた）か、このエントリが後のターンに置き換えられた
          // 場合だけ解放する。この状態がまだセッションの実行中ターンである間、アンカーはまだストリーミング中の返信のもの:
          // 今解放すると msgSeqMap のカウンターが連鎖削除され、次のチャンクは replyContextByMessageId から同じ msg_id を
          // 再解決して msg_seq を 1 から再開する — QQ が既に受け付けた組なので、重複除外されて黙って捨てられる。
          // ターン終了時に onResponseComplete の最終解放がそれを回収する。
          const turnStillLive =
            this.ownsLiveTurn(sessionId, state) &&
            !this.pendingStreamDelete.has(sessionId);
          if (!turnStillLive && state.msgId !== undefined) {
            this.releaseSessionReplyAnchor(sessionId, state.msgId);
          }
          // Only consume the park/flush records when this chain still owns
          // the session's entry: a successor turn that parked its own
          // residual must keep its flags.
          // 日本語訳: このチェーンがまだセッションのエントリを所有している場合だけ、保留/フラッシュの記録を消費する:
          // 自分の残余を保留した後続ターンはそのフラグを保持しなければならない。
          if (current === state && this.pendingStreamDelete.has(sessionId)) {
            this.pendingStreamDelete.delete(sessionId);
            this.flushedSessions.delete(sessionId);
            this.deleteTurnGenerationIfOwned(state, sessionId);
          }
          return;
        }

        process.stderr.write(
          `[QQ:${this.name}] ${logLabel} send failed: ${sanitizeLogText(e instanceof Error ? e.message : String(e), 200)}\n`,
        );
        // #1: Never undo previously-succeeded flush records on failure
        //
        // The sealed pre-boundary head must be handed off exactly when
        // this chain gives up on delivering it, and the chain gives up when it
        // neither succeeded nor scheduled a retry FOR THIS STATE. The predicate
        // is therefore "scheduled a retry", NOT "msgId present": a state with
        // no msgId (session anchor expired mid-turn, or a proactive turn) still
        // carries a head, and gating the handoff on msgId drops it. Every
        // branch below that arms a retry for `current === state` sets this
        // flag; every other transient path falls through to the handoff at the
        // end of this arm, which covers pending/non-pending x current/not.
        // 日本語訳: #1: 失敗時に、以前成功したフラッシュの記録を取り消さない
        //
        // 封印済みの境界前ヘッドは、このチェーンがその配信を諦めたときにちょうど引き渡さなければならない。チェーンが
        // 諦めるのは、成功もせず*この状態に対する*リトライも予約しなかったとき。よって判定条件は「リトライを予約した」
        // であって「msgId がある」ではない: msgId のない状態（ターン途中でセッションのアンカーが失効、または能動ターン）も
        // ヘッドを持っており、msgId で引き渡しをゲートするとそれを失う。下で `current === state` に対してリトライを
        // 設定する分岐はすべてこのフラグを立てる。それ以外の一時的エラー経路はすべてこの分岐の末尾の引き渡しに落ちる
        // （保留中/非保留 × 最新/非最新 の全組み合わせをカバーする）。
        let retryScheduled = false;

        if (this.pendingStreamDelete.has(sessionId)) {
          // Session is ending - retry up to MAX_FLUSH_RETRIES. When a retry is
          // scheduled, re-arm the pending flag so whichever branch settles the
          // retry chain (its .then() success path, or exhaustion below)
          // performs the anchor release exactly once — releasing earlier would
          // reset msg_seq for the retried tail send (see .then() above).
          // 日本語訳: セッション終了中 — MAX_FLUSH_RETRIES までリトライする。リトライを予約したら保留フラグを再設定し、
          // リトライチェーンを決着させる分岐（その .then() の成功経路、または下の枯渇）がアンカーの解放をちょうど
          // 1 回行うようにする — 早く解放するとリトライする末尾送信の msg_seq がリセットされる（上の .then() 参照）。
          const current = this.streamState.get(sessionId);
          // Only consume the park flag when this chain still owns the
          // session's entry: a successor turn that parked its own residual
          // must keep its flag.
          // 日本語訳: このチェーンがまだセッションのエントリを所有している場合だけ保留フラグを消費する:
          // 自分の残余を保留した後続ターンはそのフラグを保持しなければならない。
          if (current === state) {
            this.pendingStreamDelete.delete(sessionId);
            // Restore the failed send's text to the buffer in the order the
            // seal states: the stashed head onPromptEnd merged during this
            // flight sits at the front of the buffer and is OLDER than the
            // payload, which in turn is older than any chunk that arrived since
            // (see rebufferAfterStashMerge). Without a widening this is the
            // plain prepend: the payload predates the text that accumulated
            // during the flight.
            // 日本語訳: 失敗した送信のテキストを、封印が示す順序でバッファに戻す: この送信中に onPromptEnd が統合した
            // スタッシュヘッドはバッファの先頭にあってペイロードより*古く*、ペイロードはその後に届いたどのチャンクよりも
            // 古い（rebufferAfterStashMerge 参照）。広げていなければ単純な前置: ペイロードは送信中に蓄積したテキストより前のもの。
            current.buffer = this.rebufferAfterStashMerge(current, buffer);
            // The failed payload is buffer-resident again and must be sealed.
            // A boundary that cleared the bridge's collection while this send
            // was in flight removed the payload's whole text from fullText —
            // the seal it carried may cover only a prefix — so the whole
            // payload is re-sealed, plus the residual it sealed itself (flagged
            // deterministically, not by comparing seal text). Only a chain that
            // still owns the live turn may write the seal: a superseded
            // entry's payload is abandoned with its failure and must not be
            // injected into a successor's reply. The carried-seal
            // branch is the backstop for a re-seal whose boundary marker was
            // missed.
            // 日本語訳: 失敗したペイロードは再びバッファ上にあるので、封印しなければならない。この送信中にブリッジの
            // 収集をクリアした境界は、ペイロードのテキスト全体を fullText から取り除いた — 運んでいた封印は接頭辞しか
            // カバーしていないかもしれない — ので、ペイロード全体と、それ自身が封印した残余を再封印する（封印テキストの
            // 比較ではなく決定的なフラグで判定）。封印を書いてよいのは、まだ実行中ターンを所有するチェーンだけ:
            // 置き換え済みのエントリのペイロードは失敗とともに放棄され、後続の返信に注入してはならない。
            // 持ち越し封印の分岐は、境界マーカーを取りこぼした再封印のためのバックストップ。
            this.resealOnRebuffer(
              sessionId,
              state,
              current,
              buffer,
              carriedSeal,
            );
            this.carryWidenedWindowIntoSeal(current);
            current.retryCount++;
            if (
              this.maxFlushRetries <= 0 ||
              current.retryCount < this.maxFlushRetries
            ) {
              this.pendingStreamDelete.add(sessionId);
              const reconnectId = this._reconnectId;
              const delay =
                current.retryCount > 1
                  ? QQChannel.IDLE_FLUSH_BACKOFF_MS
                  : QQChannel.IDLE_FLUSH_MS;
              // onPromptEnd parks BEFORE it clears the entry's timer, so a
              // chunk that arrived while this send was in flight can still
              // hold a live idle handle here. Overwriting it without clearing
              // would orphan that timer: it fires at IDLE_FLUSH_MS, ahead of
              // the IDLE_FLUSH_BACKOFF_MS retry armed below, collapsing the
              // backoff tier and burning maxFlushRetries faster — and no
              // teardown path can reach the orphan because state.timer now
              // holds the new handle.
              // 日本語訳: onPromptEnd はエントリのタイマーをクリアする*前*に保留するので、この送信中に届いたチャンクが
              // ここでまだ生きたアイドルハンドルを持っていることがある。クリアせずに上書きするとそのタイマーが孤立する:
              // それは下で設定する IDLE_FLUSH_BACKOFF_MS のリトライより早い IDLE_FLUSH_MS で発火し、バックオフの段階を
              // 潰して maxFlushRetries を早く使い切る — しかも state.timer は新しいハンドルを持つので、どの破棄経路も
              // その孤立タイマーに到達できない。
              if (current.timer) {
                clearTimeout(current.timer);
                current.timer = null;
              }
              current.timer = setTimeout(() => {
                this.idleFlush(sessionId, reconnectId);
              }, delay);
              current.timerReconnectId = reconnectId;
              current.timer.unref?.();
              // Retry armed for this state — this chain still owns the head. （この状態にリトライを設定した — このチェーンがまだヘッドを所有している。）
              retryScheduled = true;
            } else {
              // The entry carries the sealed pre-boundary head; hand it off
              // before the delete drops the only copy (see handOffSealedPre).
              // This branch consumed the park flag above, so it states the
              // turn is over explicitly — otherwise the handoff would re-stash
              // into a turn whose counter it is about to drop.
              // 日本語訳: エントリは封印済みの境界前ヘッドを持っている。削除で唯一の複製が失われる前に引き渡す
              // （handOffSealedPre 参照）。この分岐は上で保留フラグを消費したので、ターンが終わったことを明示的に伝える —
              // さもないと、引き渡しがまさにカウンターを消そうとしているターンに再スタッシュしてしまう。
              this.handOffSealedPre(state, sessionId, true);
              this.streamState.delete(sessionId);
              if (state.msgId !== undefined) {
                this.releaseSessionReplyAnchor(sessionId, state.msgId);
              }
              // #2: Clean up flushedSessions on retry exhaustion （#2: リトライ枯渇時に flushedSessions を掃除する）
              this.flushedSessions.delete(sessionId);
              // Deferred turn fully abandoned — drop its turn-generation
              // records only when they still belong to this turn.
              // 日本語訳: 延期されたターンを完全に放棄する — ターン世代の記録がまだこのターンのものである場合だけ削除する。
              this.deleteTurnGenerationIfOwned(state, sessionId);
              process.stderr.write(
                `[QQ:${this.name}] ${logLabel} retries exhausted for ${sanitizeLogText(sessionId, 64)}\n`,
              );
            }
          }
        } else {
          // Not ending - re-buffer and retry （終了中ではない — 再バッファしてリトライする）
          const current = this.streamState.get(sessionId);
          // #6: Identity guard — only operate on the same state reference （#6: 同一性ガード — 同じ状態オブジェクトの参照に対してだけ処理する）
          if (current === state) {
            current.buffer = this.rebufferAfterStashMerge(current, buffer);
            // Same re-seal and turn-ownership rule as the parked branch above
            // (see resealOnRebuffer for why the whole payload is sealed and
            // `carriedSeal` is the backstop).
            // 日本語訳: 上の保留分岐と同じ再封印とターン所有権の規則（ペイロード全体を封印する理由と、`carriedSeal` が
            // バックストップである理由は resealOnRebuffer 参照）。
            this.resealOnRebuffer(
              sessionId,
              state,
              current,
              buffer,
              carriedSeal,
            );
            this.carryWidenedWindowIntoSeal(current);
            // #3: If re-buffer exceeds max length, flush immediately （#3: 再バッファが最大長を超えたら即座にフラッシュする）
            if (current.buffer.length >= this.streamBufferLimit(current)) {
              current.retryCount++;
              if (
                this.maxFlushRetries > 0 &&
                current.retryCount >= this.maxFlushRetries
              ) {
                // Hand the sealed pre-boundary head off before the delete
                // drops the only copy (see handOffSealedPre).
                // 日本語訳: 削除で唯一の複製が失われる前に、封印済みの境界前ヘッドを引き渡す（handOffSealedPre 参照）。
                this.handOffSealedPre(state, sessionId);
                this.streamState.delete(sessionId);
                // No release here: the turn is not over (onResponseComplete
                // has not fired) — the anchor still belongs to this reply,
                // and onResponseComplete's terminal release cleans it up.
                // Releasing now would make later chunks fall back to the
                // racy chat-level entry.
                // 日本語訳: ここでは解放しない: ターンは終わっていない（onResponseComplete は未発火）— アンカーはまだこの返信のもので、
                // onResponseComplete の最終解放が掃除する。今解放すると、後のチャンクが競合しやすいチャット単位のエントリに
                // フォールバックしてしまう。
                this.flushedSessions.delete(sessionId);
                process.stderr.write(
                  `[QQ:${this.name}] ${logLabel} retries exhausted (buffer exceeds limit) for ${sanitizeLogText(sessionId, 64)}\n`,
                );
              } else {
                // Retry armed for this state (idleFlush re-flushes now, or
                // re-arms while a send is in flight): this chain owns the head.
                // 日本語訳: この状態にリトライを設定した（idleFlush が今再フラッシュするか、送信中なら再設定する）:
                // このチェーンがヘッドを所有している。
                retryScheduled = true;
                this.idleFlush(sessionId, this._reconnectId);
              }
            } else {
              current.retryCount++;
              if (
                this.maxFlushRetries <= 0 ||
                current.retryCount < this.maxFlushRetries
              ) {
                if (!current.timer) {
                  const reconnectId = this._reconnectId;
                  const delay =
                    current.retryCount > 1
                      ? QQChannel.IDLE_FLUSH_BACKOFF_MS
                      : QQChannel.IDLE_FLUSH_MS;
                  current.timer = setTimeout(() => {
                    this.idleFlush(sessionId, reconnectId);
                  }, delay);
                  current.timerReconnectId = reconnectId;
                  current.timer.unref?.();
                }
                // Retry armed (or already pending) for this state — this chain
                // still owns the head.
                // 日本語訳: この状態にリトライを設定した（または既に保留中）— このチェーンがまだヘッドを所有している。
                retryScheduled = true;
              } else {
                // Hand the sealed pre-boundary head off before the delete
                // drops the only copy (see handOffSealedPre).
                // 日本語訳: 削除で唯一の複製が失われる前に、封印済みの境界前ヘッドを引き渡す（handOffSealedPre 参照）。
                this.handOffSealedPre(state, sessionId);
                this.streamState.delete(sessionId);
                // No release here — same rationale as the buffer-over-limit
                // branch above: the turn has not ended, so the anchor is
                // still this reply's and onResponseComplete's terminal
                // release will clean it up.
                // #2: Clean up flushedSessions on retry exhaustion
                // 日本語訳: ここでは解放しない — 上のバッファ上限超過の分岐と同じ理由: ターンは終わっていないので、アンカーは
                // まだこの返信のもので、onResponseComplete の最終解放が掃除する。
                // #2: リトライ枯渇時に flushedSessions を掃除する。
                this.flushedSessions.delete(sessionId);
                process.stderr.write(
                  `[QQ:${this.name}] ${logLabel} retries exhausted for ${sanitizeLogText(sessionId, 64)}\n`,
                );
              }
            }
          } else {
            // The entry was destroyed while this send was in flight (session
            // death or a successor turn). Nothing will settle for this state,
            // so release its anchor here — expectedMsgId keeps a successor's
            // anchor untouched. The sealed head is NOT handled here:
            // ownership passes on by the retryScheduled check at the end of
            // this arm, whose predicate is "no retry armed for this state",
            // not "msgId present".
            // The payload has no entry left to re-buffer into and no retry can
            // carry it, so it is abandoned here (a superseded turn's payload is
            // never re-sealed into a successor). Report the loss like the
            // permanent arm does instead of letting it vanish with the entry.
            // 日本語訳: この送信中にエントリが破棄された（セッション消滅か後続ターン）。この状態に対して決着するものは何もないので、
            // ここでアンカーを解放する — expectedMsgId で後続のアンカーには触れない。封印済みヘッドはここでは扱わない:
            // 所有権はこの分岐の末尾の retryScheduled チェックで引き継がれ、その判定条件は「この状態にリトライが設定されていない」
            // であって「msgId がある」ではない。
            // ペイロードには再バッファ先のエントリがもうなく、どのリトライも運べないので、ここで放棄する（置き換え済みターンの
            // ペイロードは後続に再封印されない）。エントリとともに消えるに任せず、恒久失敗の分岐と同様に損失を報告する。
            if (buffer) {
              process.stderr.write(
                `[QQ:${this.name}] ${logLabel} dropped ${buffer.length} chars of an abandoned turn for ${sanitizeLogText(sessionId, 64)}\n`,
              );
            }
            if (state.msgId !== undefined) {
              this.releaseSessionReplyAnchor(sessionId, state.msgId);
            }
          }
        }
        // No branch above armed a retry for this state, so this chain
        // has given up on delivering the sealed pre-boundary head — pass its
        // ownership on. handOffSealedPre is idempotent (it clears sealedPre at
        // its top), so the exhaustion arms that already handed off are
        // unaffected. Deliberately not gated on msgId: the head's ownership is
        // independent of the reply anchor.
        // 日本語訳: 上のどの分岐もこの状態にリトライを設定しなかったので、このチェーンは封印済みの境界前ヘッドの配信を
        // 諦めた — その所有権を引き継ぐ。handOffSealedPre は冪等（先頭で sealedPre をクリアする）なので、既に引き渡した
        // 枯渇分岐には影響しない。意図的に msgId でゲートしない: ヘッドの所有権は返信アンカーとは独立している。
        if (!retryScheduled) {
          this.handOffSealedPre(state, sessionId);
        }
      })
      .finally(() => {
        // Ownership-keyed release: only the chain that still owns the marker
        // may clear it, so a superseded chain cannot unblock a successor's
        // concurrent send.
        // 日本語訳: 所有権をキーとした解放: マーカーをまだ所有するチェーンだけがそれをクリアできるので、置き換え済みの
        // チェーンが後続の並行送信のブロックを解除することはない。
        if (this.flushingSessions.get(sessionId) !== state) return;
        this.flushingSessions.delete(sessionId);
        if (deferredRelease !== undefined) {
          this.releaseSessionReplyAnchor(sessionId, deferredRelease);
        }
        // A successor turn can only park while this chain's marker is live
        // (onResponseComplete/onPromptEnd test .has(), not identity), so every
        // settle path above guards on the state reference and never reaches
        // the park flag. Service it here — the one place that knows the marker
        // just became free — by handing the residual to a fresh idle timer;
        // the re-flush's own settle then consumes the flag.
        // 日本語訳: 後続ターンが保留できるのはこのチェーンのマーカーが生きている間だけ（onResponseComplete/onPromptEnd は
        // 同一性ではなく .has() で判定する）なので、上のすべての決着経路は状態の参照でガードして保留フラグに到達しない。
        // マーカーがちょうど空いたことを知っている唯一の場所であるここでそれを処理する — 残余を新しいアイドルタイマーに
        // 渡し、再フラッシュ自身の決着がフラグを消費する。
        if (this.pendingStreamDelete.has(sessionId)) {
          const parked = this.streamState.get(sessionId);
          if (parked && parked !== state) {
            if (parked.buffer) {
              if (parked.timer) clearTimeout(parked.timer);
              const reconnectId = this._reconnectId;
              parked.timer = setTimeout(() => {
                this.idleFlush(sessionId, reconnectId);
              }, QQChannel.IDLE_FLUSH_MS);
              parked.timerReconnectId = reconnectId;
              parked.timer.unref?.();
            } else {
              // No residual to deliver — the turn is over, so run the terminal
              // teardown now rather than leaving the park flag to outlive it.
              // Clear the timer first: the release guard scans this entry for a
              // live handle and would otherwise keep the msg_seq counter for a
              // turn that is already gone.
              // 日本語訳: 配信する残余がない — ターンは終わっているので、保留フラグがそれより長生きしないよう今すぐ最終の
              // 破棄処理を行う。まずタイマーをクリアする: 解放のガードはこのエントリに生きたハンドルがないか走査し、
              // さもないと既に終わったターンのために msg_seq カウンターを保持し続けてしまう。
              if (parked.timer) {
                clearTimeout(parked.timer);
                parked.timer = null;
              }
              if (parked.msgId !== undefined) {
                this.releaseSessionReplyAnchor(sessionId, parked.msgId);
              }
              this.pendingStreamDelete.delete(sessionId);
              this.flushedSessions.delete(sessionId);
              this.deleteTurnGenerationIfOwned(parked, sessionId);
              if (this.streamState.get(sessionId) === parked) {
                this.streamState.delete(sessionId);
              }
            }
          }
        }
      });
  }

  /**
   * Drop the session's turn-generation records — the turn counter and the
   * completion record completedTurns — only when they still belong to the
   * settling turn. A successor turn that started while this chain was in flight
   * bumped the counter and cleared the completion record already (see
   * onPromptStart); deleting them here would reset the successor's stale-state
   * detection to 0 and let a stale completion record alias onto its turn.
   *
   * The counter is kept while this session still has a prompt in flight. A
   * settle can run in the microtask window between onResponseComplete parking
   * the session and ChannelBase's onPromptEnd (which clears the active marker
   * first), and onPromptEnd then recognises the turn's own re-stashed sealed
   * head by comparing the stash's turn against this counter — as does the
   * parked-stash service before its early return. Deleting the counter here
   * makes that gate read 0 and discard the head as superseded: the reply's
   * opening reaches no wire, no buffer and no stash while the turn reports
   * completed. The completion record still goes: it is turn-scoped, and a
   * later prompt reusing the number must not alias it. onPromptEnd,
   * onPromptStart and onSessionDied all still delete the counter once the
   * prompt is over, so it stays bounded by the live sessions and can never be
   * inherited by a successor turn.
   *
   * 日本語
   * セッションのターン世代の記録 — ターンカウンターと完了記録 completedTurns — を、それらがまだ決着中のターンの
   * ものである場合だけ削除する。このチェーンの送信中に始まった後続ターンは、既にカウンターを進め完了記録を
   * クリアしている（onPromptStart 参照）。ここで削除すると後続ターンの古い状態検出が 0 にリセットされ、
   * 古い完了記録がそのターンと取り違えられてしまう。
   *
   * このセッションでまだプロンプトが進行中の間はカウンターを残す。決着処理は、onResponseComplete がセッションを
   * 保留してから ChannelBase の onPromptEnd（先に実行中マーカーをクリアする）までのマイクロタスクの隙間に走ることがあり、
   * その後 onPromptEnd は、スタッシュのターンをこのカウンターと比較してターン自身の再スタッシュされた封印済みヘッドを
   * 認識する — 早期 return 前の保留スタッシュ処理も同様。ここでカウンターを消すとそのゲートが 0 を読み、ヘッドを
   * 置き換え済みとして捨ててしまう: ターンは完了を報告するのに、返信の冒頭は回線にもバッファにもスタッシュにも
   * 届かない。完了記録はそれでも削除する: それはターン単位であり、番号を再利用する後のプロンプトと取り違えてはならない。
   * onPromptEnd・onPromptStart・onSessionDied はいずれもプロンプト終了後にカウンターを削除するので、生きたセッション数で
   * 上限があり、後続ターンに引き継がれることはない。
   * 【補足】引数型 `{ turn: number }` は構造的型付け（structural typing）: turn プロパティさえあれば
   * QQStreamState でも他のオブジェクトでも渡せる（Java の名前的型付けとの違い）。
   */
  private deleteTurnGenerationIfOwned(
    state: { turn: number },
    sessionId: string,
  ): void {
    if (state.turn !== (this.turnCounter.get(sessionId) ?? 0)) return;
    if (this.completedTurns.get(sessionId) === state.turn) {
      this.completedTurns.delete(sessionId);
    }
    if (this.activePromptSessions.has(sessionId)) return;
    this.turnCounter.delete(sessionId);
  }

  // 【補足】エージェントがツールを呼び出したとき ChannelBase から呼ばれる。ツール実行中は応答が途切れるので、
  // それまでにバッファに溜まった「ツール前のテキスト」をタイマーを待たずに即座にフラッシュする。
  override onToolCall(_chatId: string, event: ToolCallEvent): void {
    const state = this.streamState.get(event.sessionId);
    if (!state || !state.buffer) return;
    if (this.flushingSessions.has(event.sessionId)) return;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    const buffer = state.buffer;
    state.buffer = '';
    this.flushAndTrack(event.sessionId, buffer, state, 'toolCallFlush');
  }

  // 【補足】応答の区切り（responseBoundary: 例えばツール呼び出しの直前）で ChannelBase から呼ばれる。
  // ブリッジはこの時点でチャンク収集をクリアするので、未送信の残余や退避済みテキストを失わないよう封印・保持する。
  protected override onResponseBoundary(
    _chatId: string,
    sessionId: string,
  ): void {
    const state = this.streamState.get(sessionId);
    const currentTurn = this.turnCounter.get(sessionId) ?? 0;
    // The bridge's collection is cleared here, in-flight payload included: seal
    // the live turn's residual and record what a re-buffer must re-seal. The
    // ungated bridge observer reaches the same seal when this hook is
    // suppressed. The bridge's chunk collection is cleared on every boundary,
    // so a stash accumulated before this point is no longer part of any later
    // fullText and must still be prepended when the turn completes. Seal that
    // portion separately: chunks arriving after the boundary append to `text`
    // but are already in fullText and must not be prepended too.
    // 日本語訳: ここでブリッジの収集は（送信中のペイロードも含めて）クリアされる: 実行中ターンの残余を封印し、
    // 再バッファ時に再封印すべきものを記録する。このフックが抑止された場合は、ゲートのないブリッジ監視者が同じ封印に
    // 到達する。ブリッジのチャンク収集は境界ごとにクリアされるので、この時点より前に蓄積したスタッシュは以降の
    // どの fullText にも含まれず、ターン完了時に前置しなければならない。その部分は別に封印する: 境界後に届いた
    // チャンクは `text` に追記されるが既に fullText に含まれるので、前置してはならない。
    this.captureBoundaryClear(sessionId);
    this.sealOrphanStash(sessionId);
    // A stale entry belongs to an earlier turn; when the deletes below drop it
    // its parked flush chain can never settle again, so its reply anchor has
    // to be released here (expectedMsgId-gated, so a live turn's own anchor is
    // untouched). A stale entry kept by the branch below must NOT release: it
    // still needs the anchor to deliver its residual.
    // 日本語訳: 古いエントリは前のターンのもの。下の削除でそれを捨てると保留中のフラッシュチェーンは二度と
    // 決着できないので、その返信アンカーはここで解放しなければならない（expectedMsgId でゲートするので、実行中ターン
    // 自身のアンカーには触れない）。下の分岐で残す古いエントリは解放してはならない: 残余を配信するのにまだアンカーが必要。
    const staleMsgId =
      state && state.turn !== currentTurn ? state.msgId : undefined;
    if (
      state &&
      (state.buffer ||
        this.flushingSessions.has(sessionId) ||
        this.pendingStreamDelete.has(sessionId))
    ) {
      // An unflushed residual must survive the boundary. The bridge emits this
      // boundary immediately before the tool-call/permission event that
      // QQChannel.onToolCall flushes that very buffer with, so deleting the
      // entry here silently destroys the pre-tool text. A send still in flight
      // or a turn parked for teardown has the same claim on its residual — no
      // other path can re-deliver it. Keep the entry; the tool-call event (or
      // the idle timer below) delivers it.
      // Do NOT arm pendingStreamDelete: for the in-flight case that flag means
      // "the turn is over", and for the parked case it is already armed. This
      // is a mid-turn window gap, so hand the residual to the idle timer
      // instead — idleFlush's blocked branch re-arms while the send is live.
      // 日本語訳: フラッシュされていない残余は境界を生き延びなければならない。ブリッジはこの境界を、QQChannel.onToolCall が
      // まさにそのバッファをフラッシュするツール呼び出し/権限イベントの直前に発行するので、ここでエントリを消すと
      // ツール前のテキストを黙って破壊してしまう。送信中の送信や、破棄のために保留されたターンも、その残余に対して
      // 同じ権利を持つ — 他の経路はそれを再配信できない。エントリは残す。ツール呼び出しイベント（または下のアイドル
      // タイマー）がそれを配信する。
      // pendingStreamDelete は設定しない: 送信中のケースではそのフラグは「ターンが終わった」を意味し、保留中のケースでは
      // 既に設定済み。これはターン途中の区間の切れ目なので、代わりに残余をアイドルタイマーに渡す — idleFlush の
      // ブロック分岐は送信が生きている間は再設定する。
      if (state.buffer) {
        // The live turn's prefix is already sealed above by
        // captureBoundaryClear, which applies the same live-turn gate.
        // Leave a handle already live under this generation alone: a parked
        // retry's backoff timer is already going to deliver this residual, and
        // re-arming at the shorter idle cadence on every boundary would
        // collapse that tier and push the parked residual's deadline out. Same
        // guard as the divert self-heal below.
        // 日本語訳: 実行中ターンの接頭辞は、上の captureBoundaryClear（同じ実行中ターンのゲートを適用する）で既に封印済み。
        // この世代で既に生きているハンドルはそのままにする: 保留中のリトライのバックオフタイマーがこの残余を配信する予定で、
        // 境界ごとに短いアイドル間隔で再設定すると、その段階を潰して保留中の残余の期限を先送りしてしまう。
        // 下の迂回時の自己修復と同じガード。
        const timerLive =
          state.timer !== null && state.timerReconnectId === this._reconnectId;
        if (!timerLive) {
          if (state.timer) clearTimeout(state.timer);
          const reconnectId = this._reconnectId;
          state.timer = setTimeout(() => {
            this.idleFlush(sessionId, reconnectId);
          }, QQChannel.IDLE_FLUSH_MS);
          state.timerReconnectId = reconnectId;
          state.timer.unref?.();
        }
      }
      return;
    }
    // The entry is being dropped: disarm its timer before the delete. （エントリを捨てる: 削除の前にタイマーを無効化する。）
    if (state?.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    this.streamState.delete(sessionId);
    this.flushingSessions.delete(sessionId);
    this.pendingStreamDelete.delete(sessionId);
    this.flushedSessions.delete(sessionId);
    if (staleMsgId !== undefined) {
      this.releaseSessionReplyAnchor(sessionId, staleMsgId);
    }
  }

  // 【補足】エージェントの応答が完了したとき ChannelBase から呼ばれる（fullText は応答全体、ただし直近の境界以降）。
  // 主な分岐:
  //   A. 古いエントリ（前のターンのもの）が残っている → このターンのテキストを別経路で送る（古いアンカーと混ぜない）
  //   B. 送信中 → pendingStreamDelete に保留し、送信中チェーンに後始末を任せる
  //   C. 通常 → バッファの残り（一度もフラッシュしていなければ fullText）を最終セグメントとして送り、アンカーを解放
  protected override async onResponseComplete(
    chatId: string,
    fullText: string,
    sessionId: string,
    segment?: ChannelOutputSegmentContext,
  ): Promise<void> {
    const state = this.streamState.get(sessionId);
    const currentTurn = this.turnCounter.get(sessionId) ?? 0;
    // This turn's completion has run — the deferred branch below counts too.
    // It will not run again for this turn, so a stash tagged with it would have
    // no guaranteed consumer: record that for handOffSealedPre.
    // 日本語訳: このターンの完了処理が実行された — 下の延期分岐も含めて数える。このターンに対してはもう実行されないので、
    // このターンのタグが付いたスタッシュには確実な消費者がない: handOffSealedPre のためにそれを記録する。
    this.completedTurns.set(sessionId, currentTurn);
    if (state && state.turn !== currentTurn) {
      // Stale entry owned by a previous turn's deferred flush chain — it
      // will deliver its own residual and tear itself down. Send this turn's
      // text through the base path so it is neither lost nor mixed with the
      // old turn's anchor.
      // This turn's own anchor (set by onPromptStart) may still be valid —
      // use it instead of falling back to the racy chat-level entry, which
      // this PR exists to avoid re-parenting onto.
      // A live turn's stashed pre-boundary text is prepended only when a
      // boundary has cleared the bridge's chunk collection since it was
      // taken; otherwise fullText already carries those chunks and prepending
      // would deliver the head twice. A superseded stash is dropped
      // with a log.
      // 日本語訳: 前のターンの延期フラッシュチェーンが所有する古いエントリ — それは自分の残余を配信して自分を破棄する。
      // このターンのテキストは失われもせず古いターンのアンカーとも混ざらないよう、基底の経路で送る。
      // このターン自身のアンカー（onPromptStart が設定）はまだ有効かもしれない — 競合しやすいチャット単位のエントリに
      // フォールバックする代わりにそれを使う。この PR はまさにそちらへの付け替えを避けるために存在する。
      // 実行中ターンのスタッシュ済み境界前テキストを前置するのは、それを取得して以降に境界がブリッジのチャンク収集を
      // クリアした場合だけ。そうでなければ fullText が既にそれらのチャンクを含んでおり、前置するとヘッドを 2 回配信する。
      // 置き換え済みのスタッシュはログを出して捨てる。
      let replyText = fullText;
      const held = this.streamOrphanBuffer.get(sessionId);
      if (held !== undefined) {
        if (held.turn === currentTurn) {
          this.reportOrphanStashCap(sessionId, held);
          this.streamOrphanBuffer.delete(sessionId);
          if (held.pre) {
            replyText = held.pre + fullText;
          }
        } else {
          this.dropOrphanStash(sessionId, held);
        }
      }
      // Only the stash this send actually carries may be reported as a sealed
      // head: a superseded stash is dropped above and never enters replyText,
      // so handing it to the checked send would report the same characters a
      // second time as a loss the delivery never caused.
      // 日本語訳: 封印済みヘッドとして報告してよいのは、この送信が実際に運ぶスタッシュだけ: 置き換え済みのスタッシュは
      // 上で捨てられ replyText に入らないので、それを検査付き送信に渡すと、配信が引き起こしていない損失として
      // 同じ文字を 2 回報告してしまう。
      const carried =
        held !== undefined && held.turn === currentTurn ? held : undefined;
      const { entry: capturedEntry, msgId: captured } =
        this.resolveSessionReplyAnchor(sessionId);
      try {
        if (captured) {
          // Keep the [sender · task] attribution: sendMessage hardcodes an
          // undefined sourceLabel, so the anchored send goes through the
          // reply-context helper. The stale entry's own sourceLabel belongs to
          // the old turn, so only this turn's label is used.
          // Mark the send in flight for the release guard: the surviving
          // streamState entry carries the OLD turn's msgId, so the
          // streamState/flushingSessions check cannot see this send.
          // 日本語訳: [送信者 · タスク] の帰属を保つ: sendMessage は sourceLabel を undefined に固定しているので、アンカー付き
          // 送信は返信文脈ヘルパー経由で行う。古いエントリ自身の sourceLabel は古いターンのものなので、このターンの
          // ラベルだけを使う。
          // 解放ガードのためにこの送信を送信中として登録する: 残っている streamState エントリは*古い*ターンの msgId を
          // 持つので、streamState/flushingSessions の確認ではこの送信が見えない。
          this.beginMsgSeqSend(captured);
          try {
            await this.sendFinalSegmentChecked(sessionId, carried, () =>
              this.sendMessageWithReplyContext(
                chatId,
                replyText,
                undefined,
                segment?.sourceLabel ?? this.getResponseSourceLabel(sessionId),
                captured,
                capturedEntry?.timestamp,
              ),
            );
          } finally {
            this.endMsgSeqSend(captured);
          }
        } else {
          // super.onResponseComplete types as void and dispatches to the QQ
          // sendResponseMessage override, which drops the SendBlock — an
          // anchorless stale completion (this turn's own reply anchor absent or
          // past REPLY_MSG_ID_TTL_MS) would look delivered to the catch below,
          // which only sees throws. Send what the base path sends and route the
          // block through the checked helper.
          // 日本語訳: super.onResponseComplete は void 型で、QQ の sendResponseMessage 上書きに処理を回すが、それは SendBlock を
          // 捨ててしまう — アンカーのない古い完了（このターン自身の返信アンカーがない、または REPLY_MSG_ID_TTL_MS 超過）は、
          // 例外しか見ない下の catch には配信済みに見えてしまう。基底経路が送るものを送り、ブロックは検査付きヘルパーに流す。
          await this.sendFinalSegmentChecked(sessionId, carried, () =>
            this.sendMessageWithReplyContext(
              chatId,
              replyText,
              this.resolveResponseReplyContext(sessionId),
              segment?.sourceLabel ?? this.getResponseSourceLabel(sessionId),
            ),
          );
        }
      } catch (e: unknown) {
        this.logLostSealedHead(carried?.pre, sessionId, e);
        throw e;
      } finally {
        // Release for both outcomes. onPromptEnd cannot cover this branch: the
        // predecessor's park flag makes it early-return, and on a throw the
        // in-try release used to be skipped, leaving this turn's anchor (and
        // its msg_seq counter) behind an in-flight-send veto forever. The
        // `finally` runs after endMsgSeqSend, so the counter this send owns is
        // reclaimable. Identity-gated either way: `captured` for a live anchor,
        // the raw entry's msgId for one that expired — /clear deletes the
        // session queue, so a successor turn can install its own anchor while a
        // wedged send is still in flight, and an unguarded release would delete
        // it. With no anchor of this turn's at all there is nothing to release.
        // 日本語訳: どちらの結果でも解放する。onPromptEnd はこの分岐をカバーできない: 先行ターンの保留フラグで早期 return し、
        // 例外時は try 内の解放が飛ばされていたため、このターンのアンカー（とその msg_seq カウンター）が送信中の拒否の陰に
        // 永遠に残っていた。`finally` は endMsgSeqSend の後に走るので、この送信が所有するカウンターは回収可能。
        // どちらにせよ同一性でゲートする: 生きたアンカーなら `captured`、失効したものなら生のエントリの msgId —
        // /clear はセッションのキューを消すので、詰まった送信がまだ送信中の間に後続ターンが自分のアンカーを設定することがあり、
        // ガードなしの解放はそれを消してしまう。このターンのアンカーがまったくなければ解放するものはない。
        if (captured) {
          this.releaseSessionReplyAnchor(sessionId, captured);
        } else if (capturedEntry) {
          this.releaseSessionReplyAnchor(sessionId, capturedEntry.msgId);
        }
      }
      return;
    }
    if (state?.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    if (state && this.flushingSessions.has(sessionId)) {
      this.pendingStreamDelete.add(sessionId);
      process.stderr.write(
        `[QQ:${this.name}] onResponseComplete deferred (flush in-flight) session=${sanitizeLogText(sessionId, 32)}\n`,
      );
      return;
    }
    const wasFlushed = this.flushedSessions.has(sessionId);
    // A streamState entry's buffer is authoritative whenever the entry exists:
    // an empty one means the turn's text already went out as flushed segments.
    // fullText is only the fallback for a turn that never created an entry and
    // never flushed, so a buffered residual shadows the daemon task output the
    // bridge picks.
    // 日本語訳: streamState エントリが存在する限り、そのバッファが正: 空ならそのターンのテキストはフラッシュ済みの
    // セグメントとして既に送られている。fullText はエントリを一度も作らずフラッシュもしなかったターンのための
    // フォールバックにすぎないので、バッファの残余はブリッジが選ぶデーモンタスクの出力より優先される。
    let remaining = state?.buffer ?? (wasFlushed ? '' : fullText);
    // A live turn's stashed pre-boundary text must go out with the final text
    // only when a boundary cleared the bridge's collection since it was taken —
    // state.buffer and fullText both miss it then. Without a boundary, fullText
    // already carries the diverted chunks, and prepending would double the HEAD.
    // The entry is removed here, before the send, so a chunk arriving
    // during the send cannot drain the same stash into a fresh entry and
    // duplicate the HEAD. A superseded entry is dropped with a log.
    // 日本語訳: 実行中ターンのスタッシュ済み境界前テキストを最終テキストと一緒に送る必要があるのは、それを取得して
    // 以降に境界がブリッジの収集をクリアした場合だけ — その場合は state.buffer にも fullText にもない。境界がなければ
    // fullText が既に迂回されたチャンクを含んでおり、前置すると HEAD が二重になる。エントリは送信の前にここで削除するので、
    // 送信中に届いたチャンクが同じスタッシュを新しいエントリに吸い出して HEAD を重複させることはない。
    // 置き換え済みのエントリはログを出して捨てる。
    const held = this.streamOrphanBuffer.get(sessionId);
    if (held !== undefined) {
      if (held.turn === currentTurn) {
        this.reportOrphanStashCap(sessionId, held);
        this.streamOrphanBuffer.delete(sessionId);
        if (held.pre) {
          remaining = held.pre + remaining;
        }
      } else {
        this.dropOrphanStash(sessionId, held);
      }
    }
    // Only the stash this send actually carries may be reported as a sealed
    // head (see the stale-state branch above).
    // 日本語訳: 封印済みヘッドとして報告してよいのは、この送信が実際に運ぶスタッシュだけ（上の古い状態の分岐を参照）。
    const carried =
      held !== undefined && held.turn === currentTurn ? held : undefined;
    const sourceLabel =
      segment?.sourceLabel ??
      state?.sourceLabel ??
      this.getResponseSourceLabel(sessionId);
    // TTL-check the anchor like onResponseChunk does: a final segment sent
    // after the anchor expired must go out as an active message instead of
    // with a stale msg_id.
    // 日本語訳: onResponseChunk と同様にアンカーの TTL を確認する: アンカー失効後に送る最終セグメントは、古い msg_id 付き
    // ではなく能動メッセージとして送らなければならない。
    const { entry: anchorEntry, msgId: capturedMsgId } =
      this.resolveSessionReplyAnchor(sessionId);
    this.streamState.delete(sessionId);
    this.flushedSessions.delete(sessionId);
    // This path just took over a parked deferred flush and delivered the
    // residual itself, so the park flag must go with the entry. Left behind,
    // onPromptEnd early-returns on it and the NEXT turn's first successful
    // flush consumes it mid-turn and runs the terminal settle, which clears
    // flushedSessions and makes onResponseComplete re-send that turn's text.
    // 日本語訳: この経路は保留中の延期フラッシュを引き継ぎ、残余を自分で配信したので、保留フラグもエントリと一緒に
    // 消さなければならない。残しておくと onPromptEnd がそれで早期 return し、*次の*ターンの最初の成功したフラッシュが
    // ターン途中でそれを消費して最終決着を実行し、flushedSessions をクリアして onResponseComplete にそのターンの
    // テキストを再送させてしまう。
    this.pendingStreamDelete.delete(sessionId);
    if (remaining) {
      try {
        if (capturedMsgId) {
          // Final segment keeps this session's reply anchor (per-session msgId),
          // consistent with how idleFlush/flushAndTrack send mid-stream chunks,
          // and keeps the [sender · task] attribution: sendMessage hardcodes an
          // undefined sourceLabel, so the anchored send goes through the
          // reply-context helper instead (msgIdOverride still wins over the
          // reply context, so the anchor is unchanged).
          // Mark the send in flight for the release guard: the streamState
          // entry was deleted above, so nothing else can tell the guard that
          // this msgId's counter is still being used.
          // 日本語訳: 最終セグメントはこのセッションの返信アンカー（セッション単位の msgId）を保つ。これは idleFlush/flushAndTrack が
          // ストリーム途中のチャンクを送る方法と一貫している。また [送信者 · タスク] の帰属も保つ: sendMessage は sourceLabel を
          // undefined に固定しているので、アンカー付き送信は代わりに返信文脈ヘルパー経由で行う（msgIdOverride は引き続き返信文脈
          // より優先されるので、アンカーは変わらない）。
          // 解放ガードのためにこの送信を送信中として登録する: streamState エントリは上で削除したので、この msgId のカウンターが
          // まだ使用中であることをガードに伝えられるものは他にない。
          this.beginMsgSeqSend(capturedMsgId);
          try {
            await this.sendFinalSegmentChecked(sessionId, carried, () =>
              this.sendMessageWithReplyContext(
                chatId,
                remaining,
                undefined,
                sourceLabel,
                capturedMsgId,
                anchorEntry?.timestamp,
              ),
            );
          } finally {
            this.endMsgSeqSend(capturedMsgId);
          }
        } else {
          if (anchorEntry) {
            // The anchor existed but outlived its TTL — a long turn whose final
            // segment arrived late. Fall back to the session-aware base path
            // (active send) and say so: a silent fallback here is what made the
            // final segment race the chat-level entry in the first place.
            // 日本語訳: アンカーは存在したが TTL を過ぎた — 最終セグメントが遅れて届いた長いターン。セッションを意識した基底経路
            // （能動送信）にフォールバックし、その旨をログに出す: ここで黙ってフォールバックしていたことが、そもそも最終セグメントが
            // チャット単位のエントリと競合する原因だった。
            process.stderr.write(
              `[QQ:${this.name}] per-session reply anchor expired for final segment of ${sanitizeLogText(sessionId, 64)}\n`,
            );
          }
          await this.sendFinalSegmentChecked(sessionId, carried, () =>
            this.sendMessageWithReplyContext(
              chatId,
              remaining,
              this.resolveResponseReplyContext(sessionId),
              sourceLabel,
            ),
          );
        }
      } catch (e: unknown) {
        this.logLostSealedHead(carried?.pre, sessionId, e);
        throw e;
      }
    }
    // Release the anchor only AFTER the final segment went out. Releasing
    // first would drop the msgSeqMap counter for capturedMsgId (when no other
    // session is anchored to it and the chat entry has moved on), making the
    // final sendMessage above resolve nextSeq = 1 — QQ dedupes on msg_id +
    // msg_seq and would silently drop the reply tail. If sendMessage throws,
    // ChannelBase's finally still runs onPromptEnd, which releases the anchor
    // (idempotent — a second release here is a no-op).
    // Identity-gated: /clear deletes the session queue, so a successor turn can
    // install its own anchor while a wedged final send is still in flight;
    // releasing by sessionId alone would delete the successor's anchor. Pass
    // this turn's resolved msgId (the raw entry's for an expired anchor) so
    // only an anchor that still belongs to this turn is removed. With no anchor
    // of this turn's, there is nothing to release.
    // 日本語訳: 最終セグメントを送った*後*でのみアンカーを解放する。先に解放すると capturedMsgId の msgSeqMap カウンターが
    // 消え（他のセッションがアンカーしておらず、チャットのエントリも次に移っている場合）、上の最終 sendMessage が
    // nextSeq = 1 を解決してしまう — QQ は msg_id + msg_seq で重複除外し、返信の末尾を黙って捨てる。sendMessage が
    // 例外を投げても、ChannelBase の finally が onPromptEnd を実行してアンカーを解放する（冪等 — ここでの 2 回目の解放は何もしない）。
    // 同一性でゲートする: /clear はセッションのキューを消すので、詰まった最終送信がまだ送信中の間に後続ターンが自分の
    // アンカーを設定することがあり、sessionId だけで解放すると後続のアンカーを消してしまう。このターンが解決した msgId
    // （失効したアンカーなら生のエントリのもの）を渡し、まだこのターンのものであるアンカーだけを消す。このターンの
    // アンカーがなければ解放するものはない。
    const releaseMsgId = capturedMsgId ?? anchorEntry?.msgId;
    if (releaseMsgId !== undefined) {
      this.releaseSessionReplyAnchor(sessionId, releaseMsgId);
    }
  }

  /**
   * A stash's sealed head has no other copy — the bridge cleared it from its
   * collection at the boundary — so a delivery that fails after the entry was
   * consumed must report the loss (length and error) instead of dropping it
   * silently. Delete-before-send is deliberate: it stops a chunk arriving
   * mid-send from draining the same stash twice.
   *
   * 日本語
   * スタッシュの封印済みヘッドには他に複製がない — 境界でブリッジが収集からクリアした — ので、エントリを
   * 消費した後に配信が失敗したら、黙って捨てずに損失（長さとエラー）を報告しなければならない。
   * 送信前に削除するのは意図的: 送信中に届いたチャンクが同じスタッシュを 2 回吸い出すのを防ぐため。
   */
  private logLostSealedHead(
    head: string | undefined,
    sessionId: string,
    error: unknown,
  ): void {
    if (!head) return;
    process.stderr.write(
      `[QQ:${this.name}] dropping ${head.length} chars of sealed head: delivery failed (${sanitizeLogText(error instanceof Error ? error.message : String(error), 160)}) for ${sanitizeLogText(sessionId, 64)}\n`,
    );
  }

  /**
   * Act on the route class a completion-path send reports. A blocked send never
   * reached the wire but throws nothing, so without this the final segment is
   * indistinguishable from a delivered one: the sealed head's loss log is
   * bypassed and the turn is reported delivered. A transient block (token
   * refresh failure) can clear on a later attempt, so it is re-attempted; a
   * permanent block, or exhaustion, reports the sealed head this path consumed
   * instead of dropping it silently. Exhaustion is bounded by maxFlushRetries
   * when that is positive, and by FINAL_SEGMENT_ROUTE_ATTEMPTS when
   * maxFlushRetries is the documented "unlimited" (<= 0): this send is awaited
   * inside the turn, so unlike the fire-and-forget flush paths it cannot be
   * allowed to retry forever — the turn's finally (and with it the session's
   * turn lock) would never run. The caller holds the msg_seq counter across the
   * whole call and releases the anchor only after it returns, so a re-attempt
   * cannot restart at seq 1 (QQ dedupes on msg_id + msg_seq).
   *
   * 日本語
   * 完了経路の送信が報告したルート分類に応じて動く。ブロックされた送信は回線に届いていないが何も投げないので、
   * これがないと最終セグメントは配信済みのものと区別できない: 封印済みヘッドの損失ログが迂回され、ターンは
   * 配信済みと報告される。一時的なブロック（トークン更新失敗）は後の試行で解消し得るので再試行する。恒久的な
   * ブロック、または試行回数の枯渇では、この経路が消費した封印済みヘッドを黙って捨てずに報告する。
   * 枯渇の上限は maxFlushRetries が正ならその値、maxFlushRetries がドキュメント上の「無制限」（<= 0）なら
   * FINAL_SEGMENT_ROUTE_ATTEMPTS: この送信はターン内で await されるので、投げっぱなしのフラッシュ経路と違って
   * 永遠にリトライさせるわけにはいかない — ターンの finally（とそれに伴うセッションのターンロック）が実行されなくなる。
   * 呼び出し元は呼び出し全体を通して msg_seq カウンターを保持し、戻った後にだけアンカーを解放するので、
   * 再試行が seq 1 から再スタートすることはない（QQ は msg_id + msg_seq で重複除外する）。
   * 【補足】send 引数は「送信を実行する関数」（コールバック）。呼ぶたびに新しい送信が行われるので再試行に使える。
   */
  private async sendFinalSegmentChecked(
    sessionId: string,
    held: QQOrphanStash | undefined,
    send: () => Promise<SendBlock | undefined>,
  ): Promise<void> {
    const bound =
      this.maxFlushRetries > 0
        ? this.maxFlushRetries
        : QQChannel.FINAL_SEGMENT_ROUTE_ATTEMPTS;
    for (let attempt = 1; ; attempt++) {
      const blocked = await send();
      if (blocked === undefined) return;
      if (blocked === 'permanent' || attempt >= bound) {
        this.logLostSealedHead(
          held?.pre,
          sessionId,
          new Error(
            blocked === 'permanent'
              ? 'outgoing route permanently blocked'
              : 'outgoing route blocked, retries exhausted',
          ),
        );
        return;
      }
      const delay =
        attempt > 1 ? QQChannel.IDLE_FLUSH_BACKOFF_MS : QQChannel.IDLE_FLUSH_MS;
      process.stderr.write(
        `[QQ:${this.name}] final segment blocked by unresolved route (attempt ${attempt}), retrying in ${delay}ms for ${sanitizeLogText(sessionId, 64)}\n`,
      );
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delay);
        timer.unref?.();
      });
    }
  }

  // 【補足】フラッシュを強制するバッファ長の上限。送信元ラベル（[送信者 · タスク] 等）を付けて送る場合は、
  // ラベル分の長さを差し引いて、ラベル込みで設定上限に収まるようにする（最低 1）。
  private streamBufferLimit(state: QQStreamState): number {
    const configured =
      this.qqConfig.bufferFlushLength ?? QQChannel.MAX_BUFFER_LENGTH;
    if (!state.sourceLabel) return configured;
    const attributed = this.formatMarkdownAttributedText(
      'x',
      state.sourceLabel,
    );
    return Math.max(1, configured - (attributed.length - 1));
  }

  /**
   * Build a fresh streamState entry for a session's first chunk, resolving
   * the session's reply anchor (TTL-checked) and the segment's reply context.
   * Shared by onResponseChunk's fresh-entry path and onPromptEnd's delivery
   * of a cancelled turn's stashed head.
   *
   * 日本語
   * セッションの最初のチャンク用に新しい streamState エントリを作る。セッションの返信アンカー（TTL 確認済み）と
   * セグメントの返信文脈を解決する。onResponseChunk の新規エントリ経路と、onPromptEnd によるキャンセル済み
   * ターンのスタッシュ済みヘッドの配信が共有する。
   */
  private createStreamState(
    chatId: string,
    sessionId: string,
    chunk: string,
    currentTurn: number,
    segment?: ChannelOutputSegmentContext,
  ): QQStreamState {
    // Reuse the session's reply anchor across buffer windows (a single
    // response may flush several times, each creating a fresh state entry).
    // The anchor was set deterministically by onPromptStart from the
    // triggering message's id; drop it when stale (past the 5-minute TTL)
    // so a long stream's later windows fall back to the active send path
    // instead of sending chunks with an expired msg_id.
    // 日本語訳: セッションの返信アンカーをバッファ区間をまたいで再利用する（1 つの応答が何度もフラッシュし、
    // その都度新しい状態エントリを作ることがある）。アンカーは onPromptStart がトリガーとなったメッセージの id から
    // 決定的に設定したもの。古ければ（5 分の TTL 超過）捨てて、長いストリームの後半の区間が失効した msg_id で
    // チャンクを送る代わりに能動送信経路にフォールバックするようにする。
    let anchor: string | undefined;
    let anchorTimestamp: number | undefined;
    const { entry: anchorEntry, msgId: freshAnchor } =
      this.resolveSessionReplyAnchor(sessionId);
    if (anchorEntry) {
      if (freshAnchor !== undefined) {
        anchor = freshAnchor;
        // Carry the capture time so the flush/sealed-head read sites can
        // expire this anchor when the entry outlives the TTL.
        // 日本語訳: 取得時刻を持ち回り、エントリが TTL より長生きした場合にフラッシュ/封印済みヘッドの読み出し箇所が
        // このアンカーを失効させられるようにする。
        anchorTimestamp = anchorEntry.timestamp;
      } else {
        // Drop the stale anchor through the release path so its orphaned
        // msg_seq counter is purged too (a raw delete would leave it behind).
        // 日本語訳: 古いアンカーは解放経路を通して捨て、孤立した msg_seq カウンターも一緒に消す（直接 delete すると残ってしまう）。
        process.stderr.write(
          `[QQ:${this.name}] per-session reply anchor expired for ${sanitizeLogText(sessionId, 64)}, falling back to active send\n`,
        );
        this.releaseSessionReplyAnchor(sessionId);
      }
    }
    const messageId =
      segment?.messageId ?? this.getResponseMessageId(sessionId);
    const replyContext = messageId
      ? this.replyContextByMessageId.get(messageId)
      : undefined;
    // 【補足】`...(cond ? { key: v } : {})` は条件付きでプロパティを追加する書き方。値が undefined のプロパティを
    // 作らず「プロパティが存在しない」状態にしておける（`in` 演算子や JSON 化、テストの toEqual で違いが出る）。
    return {
      chatId,
      buffer: chunk,
      timer: null,
      retryCount: 0,
      msgId: anchor,
      ...(anchorTimestamp !== undefined
        ? { msgIdTimestamp: anchorTimestamp }
        : {}),
      turn: currentTurn,
      ...(replyContext ? { replyContext } : {}),
      ...(segment?.sourceLabel ? { sourceLabel: segment.sourceLabel } : {}),
    };
  }

  /**
   * Report the tail a capped divert episode accumulated after its first
   * overflow line. See the cap branch in onResponseChunk: the first drop is
   * logged immediately so the loss is visible, later chunks only count, and
   * this emits the cumulative total once per episode when the stash leaves
   * the side buffer. `capDropped` counts characters, not fields: the sealed
   * pre's own trim is a subset of the text trim and is not charged again.
   *
   * 日本語
   * 上限を適用した迂回エピソードが、最初の超過ログの後に蓄積した末尾分を報告する。onResponseChunk の上限分岐を参照:
   * 損失が見えるよう最初の破棄はすぐにログに出し、以降のチャンクは数えるだけで、これはスタッシュがサイドバッファを
   * 離れるときにエピソードごとに 1 回だけ累計を出力する。`capDropped` はフィールドではなく文字を数える: 封印済み
   * pre 自身の削減はテキストの削減の部分集合なので、重ねて計上しない。
   */
  private reportOrphanStashCap(sessionId: string, held: QQOrphanStash): void {
    const total = held.capDropped ?? 0;
    const logged = held.capLogged ?? 0;
    if (total <= logged) return;
    process.stderr.write(
      `[QQ:${this.name}] diverted turn ${held.turn} stash capped: ${total - logged} further chars dropped (${total} total) for ${sanitizeLogText(sessionId, 64)}\n`,
    );
  }

  /**
   * Drop a side-buffer entry that cannot be delivered (it belongs to a
   * superseded turn, or a fresh turn is starting and can never own it) and
   * log the discarded text so the loss is observable.
   *
   * 日本語
   * 配信できないサイドバッファのエントリ（置き換え済みターンのもの、または新しいターンが始まっていて決して所有
   * できないもの）を捨て、損失が観測できるよう破棄したテキストをログに出す。
   */
  private dropOrphanStash(sessionId: string, held: QQOrphanStash): void {
    this.reportOrphanStashCap(sessionId, held);
    this.streamOrphanBuffer.delete(sessionId);
    if (held.text) {
      process.stderr.write(
        `[QQ:${this.name}] dropping ${held.text.length} chars of superseded turn ${held.turn} for ${sanitizeLogText(sessionId, 64)}\n`,
      );
    }
  }

  /**
   * The seal a failed payload needs when a boundary cleared the bridge's
   * collection while the send was in flight: the payload's whole text is now
   * absent from fullText, so it is sealed outright rather than only by the seal
   * the send carried, which may cover just a prefix. `residual` is the text the
   * boundary stripped from the live turn, captured by the boundary hooks ('' =
   * nothing), and is appended after the payload — no string comparison against
   * the carried seal, so a residual whose text repeats it still counts.
   *
   * 日本語
   * 送信中に境界がブリッジの収集をクリアした場合に、失敗したペイロードに必要な封印: ペイロードのテキスト全体が
   * もう fullText にないので、送信が運んでいた封印（接頭辞しかカバーしていないかもしれない）だけでなく、
   * ペイロードを丸ごと封印する。`residual` は境界が実行中ターンから剥がしたテキストで、境界フックが取得したもの
   * （'' = なし）。ペイロードの後ろに付ける — 持ち越し封印との文字列比較はしないので、残余のテキストがそれと
   * 同じでも数に入る。
   */
  private sealClearedPayload(payload: string, residual: string): string {
    return residual ? payload + residual : payload;
  }

  /**
   * Put a transiently-failed payload back on `current` in the order the seal
   * states it in.
   *
   * With no stash merged during this flight the payload predates whatever
   * accumulated while it was in flight — chunks sent to state.buffer by the
   * bridge's fallback path, or a residual that arrived mid-send — so the plain
   * prepend (`payload + buffer`) is correct and is what the non-widened case
   * has always done.
   *
   * After onPromptEnd merged a stash while this send was flight, the buffer is
   * `[stashed head][chunks that arrived since]`: the merge prepends the head,
   * and every later writer appends. That head is OLDER than the failed payload
   * (it is the seal's leading segment — see handOffSealedPre, "the older
   * first"), so the payload belongs BETWEEN the two portions and the
   * reconstruction is `head + payload + newer`. Reconstructing it is the whole
   * reason `staleStashPrefix` exists: the failed payload's text may repeat
   * either portion of the buffer, the newer text may itself begin with the
   * payload's text, and the payload may even be empty, so no boundary can be
   * found by comparing text. A `startsWith`/dedup test against the buffer would
   * strip the newer text's own leading characters — dropping real reply text —
   * so the split uses the recorded length alone and never compares strings.
   * The marker is consumed here — the payload is folded in and the next flight
   * must not reorder against it again (flushAndTrack also resets it).
   *
   * A boundary that sealed a residual of its own while the send was in flight
   * does not change that order: captureBoundaryClear records the residual and
   * marks the re-seal, but the residual is only the text that accumulated
   * since the boundary — it never contains the in-flight payload, and it does
   * not know that the head prepended in front of it is older. A plain prepend
   * would therefore read `head + payload + newer` as `payload + head + newer`.
   * The reconstruction above stays the same; resealOnRebuffer's boundary arm
   * extends the widened seal to match it.
   *
   * 日本語
   * 一時的に失敗したペイロードを、封印が示す順序で `current` に戻す。
   *
   * この送信中にスタッシュが統合されていなければ、ペイロードは送信中に蓄積したもの — ブリッジのフォールバック
   * 経路で state.buffer に送られたチャンク、または送信中に届いた残余 — より古いので、単純な前置
   * （`payload + buffer`）が正しく、広げていないケースが常にしてきたことでもある。
   *
   * この送信中に onPromptEnd がスタッシュを統合した後は、バッファは `[スタッシュヘッド][その後に届いたチャンク]`:
   * 統合はヘッドを前置し、以降の書き手はすべて追記する。そのヘッドは失敗したペイロードより*古い*（封印の先頭部分 —
   * handOffSealedPre の「古い方が先」参照）ので、ペイロードは 2 つの部分の*間*に属し、再構成は
   * `head + payload + newer` となる。これを再構成することこそ `staleStashPrefix` が存在する理由: 失敗したペイロードの
   * テキストはバッファのどちらの部分とも一致し得るし、新しいテキスト自体がペイロードのテキストで始まることもあり、
   * ペイロードが空のことさえあるので、テキスト比較では境界を見つけられない。バッファに対する `startsWith`/重複除去の
   * テストは新しいテキスト自身の先頭文字を剥がしてしまう — 本物の返信テキストを失う — ので、分割は記録した長さだけを
   * 使い、文字列は一切比較しない。マーカーはここで消費される — ペイロードは畳み込まれ、次の送信はそれに対して
   * 再び並べ替えてはならない（flushAndTrack もリセットする）。
   *
   * 送信中に境界が自身の残余を封印しても、その順序は変わらない: captureBoundaryClear は残余を記録して再封印の印を
   * 付けるが、残余は境界以降に蓄積したテキストにすぎない — 送信中のペイロードは決して含まず、その前に前置された
   * ヘッドの方が古いことも知らない。よって単純な前置では `head + payload + newer` を `payload + head + newer` と
   * 読んでしまう。上の再構成は同じままで、resealOnRebuffer の境界分岐が広げた封印をそれに合わせて拡張する。
   * 【補足】具体例: buffer = "HHnn"、staleStashPrefix = 2、payload = "PP" なら "HH" + "PP" + "nn" = "HHPPnn"。
   */
  private rebufferAfterStashMerge(
    current: QQStreamState,
    payload: string,
  ): string {
    const afterFlight = current.buffer || '';
    const headLength = current.staleStashPrefix;
    // Consumed either way, ahead of both arms: the payload is folded in below
    // and the next flight must not reorder against this merge.
    // 日本語訳: どちらの分岐でも、その前に消費する: ペイロードは下で畳み込まれ、次の送信はこの統合に対して並べ替えてはならない。
    current.staleStashPrefix = undefined;
    if (headLength !== undefined && headLength > 0) {
      const head = afterFlight.slice(0, headLength);
      const newer = afterFlight.slice(headLength);
      return head + payload + newer;
    }
    return payload + afterFlight;
  }

  /**
   * The seal owed for `payload` when a boundary cleared the bridge's collection
   * while its send was in flight. onPromptEnd's stash merge may have widened the
   * seal during this flight; the undelivered window is then the reconstruction
   * rebufferAfterStashMerge builds (the OLDER stashed head, then this payload,
   * then whatever accumulated since), read lazily so the non-widened path never
   * consumes the stash marker. Otherwise the plain payload-plus-residual seal
   * stands. Shared by the transient re-buffer arms (resealOnRebuffer) and the
   * permanent handoff: all describe the same window, so they must not drift.
   *
   * 日本語
   * 送信中に境界がブリッジの収集をクリアしたときに `payload` に対して必要な封印。この送信中に onPromptEnd の
   * スタッシュ統合が封印を広げたかもしれず、その場合の未配信区間は rebufferAfterStashMerge が作る再構成
   * （*古い*スタッシュヘッド、次にこのペイロード、その後に蓄積したもの）で、広げていない経路がスタッシュマーカーを
   * 消費しないよう遅延評価で読む。そうでなければ単純な「ペイロード + 残余」の封印のまま。一時的エラーの再バッファ分岐
   * （resealOnRebuffer）と恒久的な引き渡しが共有する: いずれも同じ区間を表すので、食い違ってはならない。
   * 【補足】widenedWindow をコールバックにしているのは、rebufferAfterStashMerge が staleStashPrefix を消費する
   * 副作用を持つため、必要なときだけ呼ぶため（遅延評価）。
   */
  private sealForClearedWindow(
    state: QQStreamState,
    payload: string,
    widenedWindow: () => string,
  ): string {
    return state.sealWidenedInFlight === true
      ? widenedWindow()
      : this.sealClearedPayload(payload, this.capturedResidual(state));
  }

  /**
   * Re-seal a failed payload that a transient re-buffer puts back on `current`:
   * a boundary that cleared the bridge's collection while the send was in
   * flight removed the payload's whole text from fullText, so the entire
   * payload is sealed, plus the residual the boundary captured (flagged
   * deterministically, not by comparing seal text). Only a chain that still
   * owns the live turn may write the seal — a superseded entry's payload is
   * abandoned with its failure and must not be injected into a successor's
   * reply. `carriedSeal` is the backstop for a re-seal whose boundary marker
   * was missed, but it is skipped when the seal was widened during this flight
   * (sealWidenedInFlight — onPromptEnd's stash merge already folded the carried
   * head in as the widened seal's suffix, so prepending it again would seal it
   * twice). Shared by the parked and non-parked re-buffer arms, and by the
   * permanent handoff through sealForClearedWindow; they must stay identical
   * because they encode the same rule.
   *
   * 日本語
   * 一時的な再バッファが `current` に戻す失敗したペイロードを再封印する: 送信中にブリッジの収集をクリアした境界は
   * ペイロードのテキスト全体を fullText から取り除いたので、ペイロード全体と、境界が取得した残余を封印する
   * （封印テキストの比較ではなく決定的なフラグで判定）。封印を書いてよいのは、まだ実行中ターンを所有するチェーンだけ —
   * 置き換え済みのエントリのペイロードは失敗とともに放棄され、後続の返信に注入してはならない。`carriedSeal` は境界
   * マーカーを取りこぼした再封印のためのバックストップだが、この送信中に封印が広げられた場合（sealWidenedInFlight —
   * onPromptEnd のスタッシュ統合が持ち越したヘッドを広げた封印の接尾辞として既に畳み込んだ）は使わない。もう一度
   * 前置すると二重に封印してしまうため。保留中と非保留の再バッファ分岐、および sealForClearedWindow 経由の恒久的な
   * 引き渡しが共有する。同じ規則を表すので、同一でなければならない。
   */
  private resealOnRebuffer(
    sessionId: string,
    state: QQStreamState,
    current: QQStreamState,
    payload: string,
    carriedSeal: string | undefined,
  ): void {
    if (!this.ownsLiveTurn(sessionId, state)) return;
    if (state.boundaryClearedInFlight !== undefined) {
      // The boundary cleared the bridge's collection, so the whole undelivered
      // window must be re-sealed. When onPromptEnd's stash merge widened the
      // seal during this flight, that window is exactly what
      // rebufferAfterStashMerge just rebuilt in `current.buffer`: the older
      // stashed head, then this payload, then the residual/whatever
      // accumulated since. `payload + capturedResidual` would instead put the
      // payload in front of the head and overwrite the widened head — its only
      // copy. The permanent handoff asks the same rule. Without a widening the
      // buffer is already `payload + residual` and the plain seal stands byte
      // for byte. `current === state` at both call sites, so `current.buffer` is
      // this state's reconstructed window.
      // 日本語訳: 境界がブリッジの収集をクリアしたので、未配信の区間全体を再封印しなければならない。この送信中に
      // onPromptEnd のスタッシュ統合が封印を広げていた場合、その区間はまさに rebufferAfterStashMerge が `current.buffer` に
      // 作り直したもの: 古いスタッシュヘッド、次にこのペイロード、その後に残余/蓄積したもの。`payload + capturedResidual` では
      // ペイロードをヘッドの前に置き、広げたヘッド — その唯一の複製 — を上書きしてしまう。恒久的な引き渡しも同じ規則に
      // 問い合わせる。広げていなければバッファは既に `payload + residual` で、単純な封印がバイト単位でそのまま成り立つ。
      // 両方の呼び出し箇所で `current === state` なので、`current.buffer` はこの状態の再構成された区間。
      current.sealedPre = this.sealForClearedWindow(
        state,
        payload,
        () => current.buffer || '',
      );
    } else if (
      carriedSeal !== undefined &&
      !state.sealWidenedInFlight &&
      current.sealedPre !== carriedSeal
    ) {
      current.sealedPre = carriedSeal + (current.sealedPre ?? '');
    }
  }

  /**
   * Carry a widened, boundary-cleared re-buffer into the seal the NEXT flight
   * captures, so the knowledge survives the per-flight resets and a permanent
   * failure on a retry re-stashes the whole window instead of the stale
   * residual.
   *
   * resealOnRebuffer writes exactly this for a live turn, but its live-turn
   * gate skips a superseded entry — whose re-buffer would otherwise keep the
   * residual the boundary overwrote ('AC') while `current.buffer` already holds
   * the reconstruction ('APC'). The retry flight then starts with `sealedPre`
   * 'AC' and, because flushAndTrack resets sealWidenedInFlight /
   * boundaryClearedInFlight at every flight start, its permanent arm can no
   * longer rebuild the window: the payload 'P' is on no wire and in no seal and
   * the entry is deleted. Recording the reconstruction on the entry hands the
   * retry flight the one value it needs: its success path still clears it
   * without delivering, and only a give-up re-stashes it (or delivers it), the
   * same handoff the widened permanent arm performs.
   *
   * Gated on the boundary marker AND the widening, not on the buffer alone: a
   * widened re-buffer with NO boundary leaves the newer text in the bridge's
   * collection, so welding it into the seal would deliver it twice. The value
   * is the reconstruction `rebufferAfterStashMerge` just wrote to
   * `current.buffer` — no seal/buffer text comparison anywhere.
   *
   * 日本語
   * 広げられ、かつ境界でクリアされた再バッファを、*次の*送信が取得する封印に持ち越す。こうすることでその知識が
   * 送信ごとのリセットを生き延び、リトライでの恒久失敗が古い残余ではなく区間全体を再スタッシュする。
   *
   * resealOnRebuffer は実行中ターンに対してまさにこれを書くが、その実行中ターンのゲートは置き換え済みエントリを
   * 飛ばす — その再バッファは、さもないと境界が上書きした残余（'AC'）を保持し続けるのに、`current.buffer` は既に
   * 再構成（'APC'）を持っている。するとリトライの送信は `sealedPre` 'AC' で始まり、flushAndTrack は送信開始ごとに
   * sealWidenedInFlight / boundaryClearedInFlight をリセットするので、その恒久失敗分岐はもう区間を作り直せない:
   * ペイロード 'P' は回線にも封印にもなく、エントリは削除される。再構成をエントリに記録すれば、リトライの送信に
   * 必要な唯一の値を渡せる: その成功経路は配信せずにそれをクリアし、諦めたときだけ再スタッシュ（または配信）する —
   * 広げた恒久失敗分岐が行うのと同じ引き渡し。
   *
   * バッファだけでなく、境界マーカー*かつ*拡張でゲートする: 境界のない広げた再バッファでは新しいテキストがブリッジの
   * 収集に残っているので、それを封印に溶接すると 2 回配信してしまう。値は `rebufferAfterStashMerge` が
   * `current.buffer` に書いたばかりの再構成 — 封印/バッファのテキスト比較はどこにもない。
   */
  private carryWidenedWindowIntoSeal(current: QQStreamState): void {
    if (current.sealWidenedInFlight !== true) return;
    if (current.boundaryClearedInFlight === undefined) return;
    if (!current.buffer) return;
    current.sealedPre = current.buffer;
  }

  /**
   * Whether a settling flush chain still owns the session: its entry is the
   * live streamState entry, or the chain still holds the flush marker. The
   * marker is cleared only by `.finally()` after the settle arms, so this stays
   * true while those arms hand state off; a session torn down by onSessionDied
   * (or replaced outright) owns neither, and its chain must not write shared
   * per-session state.
   *
   * 日本語
   * 決着中のフラッシュチェーンがまだセッションを所有しているか: そのエントリが生きた streamState エントリであるか、
   * チェーンがまだフラッシュマーカーを保持しているか。マーカーは決着分岐の後に `.finally()` だけがクリアするので、
   * それらの分岐が状態を引き渡している間は true のまま。onSessionDied で破棄された（または丸ごと置き換えられた）
   * セッションはどちらも所有しておらず、そのチェーンはセッション単位の共有状態を書いてはならない。
   */
  private ownsSession(sessionId: string, state: QQStreamState): boolean {
    return (
      this.streamState.get(sessionId) === state ||
      this.flushingSessions.get(sessionId) === state
    );
  }

  /**
   * Whether this entry is still the turn that owns the session's counter. A
   * superseded entry's text is abandoned with its failure and must not be
   * sealed into a successor's reply.
   *
   * 日本語
   * このエントリが、まだセッションのカウンターを所有するターンであるか。置き換え済みエントリのテキストは失敗とともに
   * 放棄され、後続の返信に封印してはならない。
   */
  private ownsLiveTurn(sessionId: string, state: QQStreamState): boolean {
    return state.turn === (this.turnCounter.get(sessionId) ?? 0);
  }

  /**
   * Hand a doomed entry's sealed pre-boundary head to whatever can still
   * deliver it, before the entry carrying the only copy is dropped. The
   * boundary cleared the bridge's chunk collection, so this text is absent
   * from fullText: dropping it truncates the reply's opening with no log.
   *
   * A later settle of this turn (onResponseComplete has not run yet), or a
   * successor turn that owns the counter now, can still prepend it — re-stash,
   * merging into an existing stash. A fresh entry is tagged with the turn that
   * owns the counter, never the doomed one: every consumer gates on the entry
   * turn matching the live turn, so a doomed tag is dropped as superseded by
   * the successor's first chunk and the head is lost anyway. The merge branch
   * keeps the existing entry's turn, which a stash always carries as the turn
   * that wrote it. `pre` carries the sealed head alone and is never widened to
   * the whole dropped buffer: the post-boundary text is still in fullText and
   * prepending it again would deliver it twice.
   *
   * Otherwise the turn is already over — completion returned and parked the
   * session, or the caller is the park-consuming exhaustion branch, which
   * clears the flag before reaching here — and this turn still owns the
   * counter, so the block that drops the entry also drops the counter and a
   * stash would be discarded as superseded. Deliver the sealed head on this
   * turn's own anchor instead — the same path onPromptEnd already uses for a
   * parked cancelled turn's HEAD. The same delivery is taken when the turn
   * being tagged has already run its completion (see completedTurns): its
   * completion is the reader that would prepend the stash, it will not run
   * again, and a stash it cannot consume is dropped by the next onPromptStart.
   *
   * `turnIsOver` defaults to the park flag, which is still armed at the four
   * sites that reach here while it is; the pending-exhaustion branch has
   * already consumed it, so it passes the fact explicitly.
   *
   * `carriedSeal` is the seal a permanently-failed send captured when it
   * started (flushAndTrack). A later boundary can re-seal the same state's
   * residual while that send is in flight, overwriting `sealedPre`; the failed
   * send carried the older head, which then has no other copy. Both are
   * recovered here — the older first, since the seal always covers a later
   * buffer window.
   *
   * 日本語
   * 破棄予定のエントリの封印済み境界前ヘッドを、唯一の複製を持つそのエントリが捨てられる前に、まだ配信できるものに
   * 引き渡す。境界がブリッジのチャンク収集をクリアしたので、このテキストは fullText にない: 捨てるとログもなく
   * 返信の冒頭が切り詰められる。
   *
   * このターンの後の決着（onResponseComplete がまだ実行されていない）か、今カウンターを所有する後続ターンは
   * まだそれを前置できる — 再スタッシュし、既存のスタッシュがあれば統合する。新規エントリには破棄予定のターンではなく
   * カウンターを所有するターンのタグを付ける: すべての消費者はエントリのターンが実行中ターンと一致することでゲートするので、
   * 破棄予定のタグは後続の最初のチャンクで置き換え済みとして捨てられ、結局ヘッドは失われる。統合分岐は既存エントリの
   * ターンを保つ。スタッシュは常にそれを書いたターンを持つため。`pre` は封印済みヘッドだけを持ち、捨てたバッファ全体に
   * 広げることはない: 境界後のテキストはまだ fullText にあり、再び前置すると 2 回配信してしまう。
   *
   * そうでなければターンは既に終わっている — 完了処理が return してセッションを保留したか、呼び出し元が保留フラグを
   * 消費する枯渇分岐（ここに来る前にフラグをクリアする）— かつこのターンがまだカウンターを所有しているので、エントリを
   * 捨てるブロックはカウンターも捨て、スタッシュは置き換え済みとして破棄されてしまう。代わりに封印済みヘッドをこの
   * ターン自身のアンカーで配信する — onPromptEnd が保留中のキャンセル済みターンの HEAD に既に使っているのと同じ経路。
   * タグを付けるターンが既に完了処理を実行済みの場合（completedTurns 参照）も同じ配信を行う: スタッシュを前置する
   * 読み手はその完了処理で、それはもう実行されず、消費できないスタッシュは次の onPromptStart で捨てられるため。
   *
   * `turnIsOver` の既定値は保留フラグで、ここに到達する 4 箇所ではフラグはまだ設定されている。保留中の枯渇分岐は
   * 既にそれを消費しているので、事実を明示的に渡す。
   *
   * `carriedSeal` は、恒久的に失敗した送信が開始時（flushAndTrack）に取得した封印。その送信中に後の境界が同じ状態の
   * 残余を再封印して `sealedPre` を上書きすることがあり、失敗した送信は古いヘッドを運んでいたので、それには他に
   * 複製がない。ここで両方を回収する — 封印は常により後のバッファ区間をカバーするので、古い方を先にする。
   */
  private handOffSealedPre(
    state: QQStreamState,
    sessionId: string,
    turnIsOver = this.pendingStreamDelete.has(sessionId),
    carriedSeal?: string,
  ): void {
    // A chain whose session was torn down (onSessionDied) or replaced outright
    // owns neither map: its seal has no consumer left, and re-writing the side
    // buffer here would later prepend a dead turn's head to an unrelated
    // successor reply. A superseded chain that still holds the flush
    // marker legitimately hands off, which is why both maps are consulted.
    // 日本語訳: セッションが破棄された（onSessionDied）か丸ごと置き換えられたチェーンは、どちらのマップも所有していない:
    // その封印にはもう消費者がおらず、ここでサイドバッファを書き直すと、後で死んだターンのヘッドを無関係な後続の返信に
    // 前置してしまう。フラッシュマーカーをまだ持つ置き換え済みのチェーンは正当に引き渡せるので、両方のマップを参照する。
    if (!this.ownsSession(sessionId, state)) {
      // The seal is dropped here, so log it like every other loss: nothing else
      // observes this path.
      // 日本語訳: 封印はここで捨てられるので、他のあらゆる損失と同様にログに出す: この経路を観測するものは他にない。
      if (state.sealedPre !== undefined) {
        process.stderr.write(
          `[QQ:${this.name}] dropping ${state.sealedPre.length} chars of sealed head for unowned session ${sanitizeLogText(sessionId, 64)}\n`,
        );
      }
      return;
    }
    const liveSeal = state.sealedPre;
    const sealed =
      carriedSeal !== undefined && carriedSeal !== liveSeal
        ? carriedSeal + (liveSeal ?? '')
        : liveSeal;
    if (sealed === undefined) return;
    state.sealedPre = undefined;
    // The turn this text ends up tagged with: the one an existing stash already
    // carries when the two are merged, since the write below keeps that tag.
    // 日本語訳: このテキストに最終的に付くターンのタグ: 統合する場合は既存のスタッシュが既に持っているもの
    // （下の書き込みはそのタグを保つため）。
    const existing = this.streamOrphanBuffer.get(sessionId);
    const taggedTurn =
      existing?.turn ?? this.turnCounter.get(sessionId) ?? state.turn;
    // A successor that ended by cancel can never read a re-stash either:
    // onPromptStart marks the session active and onPromptEnd clears it, while
    // completedTurns is only written by onResponseComplete, so the cancel path
    // is invisible to the record. With no prompt active there is no completion
    // left that could consume the stash, and the next onPromptStart would drop
    // it as dead text — deliver on this turn's own anchor instead.
    // 日本語訳: キャンセルで終わった後続ターンも再スタッシュを読むことはない: onPromptStart がセッションを実行中にし
    // onPromptEnd がそれを消す一方、completedTurns を書くのは onResponseComplete だけなので、キャンセル経路は記録から
    // 見えない。実行中のプロンプトがなければスタッシュを消費できる完了処理は残っておらず、次の onPromptStart が
    // 死んだテキストとして捨ててしまう — 代わりにこのターン自身のアンカーで配信する。
    const noSuccessorCanConsume =
      (turnIsOver && (this.turnCounter.get(sessionId) ?? 0) === state.turn) ||
      !this.activePromptSessions.has(sessionId);
    // That turn has already run its own onResponseComplete, so a re-stash is a
    // write with no guaranteed consumer: the next onPromptStart drops it as
    // superseded and the sealed opening is lost. Deliver it on this turn's
    // anchor instead.
    // 日本語訳: そのターンは既に自分の onResponseComplete を実行済みなので、再スタッシュは確実な消費者のいない書き込み:
    // 次の onPromptStart が置き換え済みとして捨て、封印済みの冒頭が失われる。代わりにこのターンのアンカーで配信する。
    const completionAlreadyRan =
      this.completedTurns.get(sessionId) === taggedTurn;
    if (noSuccessorCanConsume || completionAlreadyRan) {
      // The sealed text belongs to this state's turn, so anchor it there: a
      // successor may already own the session anchor by the time this runs.
      // Its attribution label is passed for the same reason — the fallback
      // lookup resolves against a possibly-successor active prompt.
      // 日本語訳: 封印済みテキストはこの状態のターンのものなので、そこにアンカーする: これが走る頃には後続ターンが
      // セッションのアンカーを既に所有しているかもしれない。帰属ラベルも同じ理由で渡す — フォールバックの検索は、
      // 後続のものかもしれない実行中プロンプトに対して解決されるため。
      void this.deliverCancelledStash(
        state.chatId,
        sessionId,
        sealed,
        state.msgId ?? null,
        state.msgIdTimestamp,
        state.sourceLabel,
      );
      return;
    }
    const limit = this.streamBufferLimit(state);
    // This is the second write site for the side buffer. The sealed head is the
    // reason this handoff exists, so it is kept whole and only the successor's
    // contribution is capped. The stash is therefore at most
    // max(streamBufferLimit(state), sealed.length); `sealed` is itself bounded —
    // a carried seal plus a boundary seal, each derived from a capped buffer —
    // so this write site cannot grow without bound.
    // 日本語訳: これはサイドバッファへの 2 つ目の書き込み箇所。封印済みヘッドはこの引き渡しが存在する理由なので丸ごと保ち、
    // 後続の寄与分だけに上限を適用する。よってスタッシュは最大でも max(streamBufferLimit(state), sealed.length)。
    // `sealed` 自体も有界 — 持ち越し封印と境界の封印の和で、それぞれ上限付きバッファから導かれる — なので、
    // この書き込み箇所が際限なく大きくなることはない。
    const room = Math.max(0, limit - sealed.length);
    let merged: QQOrphanStash = {
      turn: taggedTurn,
      text: sealed,
      pre: sealed,
      // The doomed entry's own [sender · task] attribution must survive the
      // re-stash: the successor's completion would otherwise deliver this head
      // under the main agent's identity instead of the one that wrote it.
      // 日本語訳: 破棄予定エントリ自身の [送信者 · タスク] の帰属は再スタッシュ後も残らなければならない: さもないと
      // 後続の完了処理は、このヘッドを書いたものではなくメインエージェントの名義で配信してしまう。
      ...(state.sourceLabel !== undefined
        ? { sourceLabel: state.sourceLabel }
        : {}),
    };
    if (existing !== undefined) {
      const successorText = truncateUtf16Units(existing.text, room);
      const dropped = existing.text.length - successorText.length;
      merged = {
        turn: existing.turn,
        text: sealed + successorText,
        pre: sealed + truncateUtf16Units(existing.pre ?? '', room),
        // Carry the cap accounting across the merge. This site reports its own
        // drop below, so that count is marked logged as well: the later
        // summary must not repeat it. Left off entirely when the episode never
        // hit the cap, so the stash keeps its plain shape.
        // 日本語訳: 上限の集計を統合後も引き継ぐ。この箇所は自分の破棄を下で報告するので、その数もログ済みとして印を付ける:
        // 後の要約でそれを繰り返してはならない。エピソードが一度も上限に達していなければ丸ごと省き、スタッシュは素の形のまま。
        ...(existing.capDropped !== undefined || dropped > 0
          ? {
              capDropped: (existing.capDropped ?? 0) + dropped,
              capLogged: (existing.capLogged ?? 0) + dropped,
            }
          : {}),
        ...(existing.sourceLabel !== undefined
          ? { sourceLabel: existing.sourceLabel }
          : {}),
      };
      // `pre` is a prefix of `text` and is what onResponseComplete prepends, so
      // it must never outrun the kept text; the trims above keep that true, and
      // this stays as the safety net.
      // 日本語訳: `pre` は `text` の接頭辞で onResponseComplete が前置するものなので、残したテキストより長くなってはならない。
      // 上の切り詰めでそれは保たれているが、これは安全網として残す。
      if (merged.pre !== undefined && merged.pre.length > merged.text.length) {
        merged.pre = merged.text;
      }
      if (dropped > 0) {
        process.stderr.write(
          `[QQ:${this.name}] dropping ${dropped} chars of successor stash over the buffer limit, sealed head kept, for ${sanitizeLogText(sessionId, 64)}\n`,
        );
      }
    }
    this.streamOrphanBuffer.set(sessionId, merged);
  }

  // 【補足】セッションが消滅したとき（/clear やエラー等）ChannelBase から呼ばれる。そのセッションに関する
  // ストリーミング状態・アンカー・スタッシュをすべて破棄し（損失はログに出す）、最後に親クラスの処理を呼ぶ。
  override onSessionDied(sessionId: string): void {
    this.sessionTurnChat.delete(sessionId);
    const state = this.streamState.get(sessionId);
    if (state?.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    // Disarm the residual too, for the same reason as onResponseChunk's
    // superseded branch: the release below must not veto on state this block
    // destroys, or the dead session's counter orphans with nothing left to
    // reclaim it. flushingSessions stays set — a genuine in-flight send still
    // owns that marker.
    // 日本語訳: 残余も無効化する。onResponseChunk の置き換え分岐と同じ理由: 下の解放が、このブロックが破棄する状態を理由に
    // 拒否してはならない。さもないと死んだセッションのカウンターが孤立し、回収するものが何も残らない。
    // flushingSessions は設定したまま — 本当に送信中の送信がまだそのマーカーを所有している。
    if (state) state.buffer = '';
    // Release before the deletes so the release guard still sees this
    // session's in-flight marker (flushingSessions) and can keep the msg_seq
    // counter while a live flush owns it — a delete-then-release order would
    // drop the counter under an in-flight send and its tail would re-resolve
    // msg_seq from 1 (QQ dedupes on msg_id + msg_seq).
    // 日本語訳: 削除の前に解放し、解放のガードがこのセッションの送信中マーカー（flushingSessions）をまだ見られるようにして、
    // 生きたフラッシュが所有している間は msg_seq カウンターを保てるようにする — 削除してから解放する順序だと、送信中の
    // 送信の下でカウンターを消してしまい、その末尾は msg_seq を 1 から再解決する（QQ は msg_id + msg_seq で重複除外する）。
    this.releaseSessionReplyAnchor(sessionId);
    // The entry's sealed head is the only copy of a boundary-cleared opening
    // and a died session has no owner left to hand it to, so its loss must be
    // observable like every other drop (matching the unowned-session log in
    // handOffSealedPre) instead of vanishing with the entry below.
    // 日本語訳: エントリの封印済みヘッドは境界でクリアされた冒頭の唯一の複製で、消滅したセッションには引き渡す所有者が
    // もういないので、下でエントリとともに消えるのではなく、他のあらゆる破棄と同様に（handOffSealedPre の所有者なし
    // セッションのログに合わせて）損失を観測可能にしなければならない。
    if (state?.sealedPre) {
      process.stderr.write(
        `[QQ:${this.name}] dropping ${state.sealedPre.length} chars of sealed head for unowned session ${sanitizeLogText(sessionId, 64)}\n`,
      );
    }
    this.streamState.delete(sessionId);
    this.flushingSessions.delete(sessionId);
    this.pendingStreamDelete.delete(sessionId);
    this.flushedSessions.delete(sessionId);
    this.activePromptSessions.delete(sessionId);
    this.turnCounter.delete(sessionId);
    // The stash is head text the bridge already cleared at a boundary, so its
    // loss must be observable like every other drop rather than silent.
    // 日本語訳: スタッシュは境界でブリッジが既にクリアしたヘッドのテキストなので、その損失も黙ってではなく、
    // 他のあらゆる破棄と同様に観測可能でなければならない。
    const heldStash = this.streamOrphanBuffer.get(sessionId);
    if (heldStash) this.dropOrphanStash(sessionId, heldStash);
    this.completedTurns.delete(sessionId);
    super.onSessionDied(sessionId);
  }
  // ── State Persistence (cross-server context continuation) ──────
  // ── 状態の永続化（サーバーをまたいだ文脈の継続）──

  // 【補足】永続化する QQ 固有の状態を JSON 文字列にする。Map はそのままでは JSON にできないので、
  // Array.from(map.entries()) で [キー, 値] の配列の配列に変換している（復元時は new Map(配列)）。
  private serializeQQState(): string {
    return JSON.stringify({
      chatTypeMap: Array.from(this.chatTypeMap.entries()),
      replyMsgId: Array.from(this.replyMsgId.entries()),
      msgSeqMap: Array.from(this.msgSeqMap.entries()),
      groupActiveMsgEnabled: Array.from(this.groupActiveMsgEnabled.entries()),
      botOpenIdByGroup: Array.from(this.botOpenIdByGroup.entries()),
    });
  }

  /** Debounced state persistence with atomic write. （アトミックな書き込みによる、デバウンス付きの状態永続化。） */
  private saveQQState(): void {
    // NOTE: guarded here; flushQQState() is intentionally NOT — disconnect()
    // sets disposed=true *before* calling it, so it must still write final state.
    // 日本語訳: 注意: ここではガードするが、flushQQState() は意図的にガードしない — disconnect() はそれを呼ぶ*前*に
    // disposed=true にするので、最終状態は書き込まれなければならない。
    // 【補足】アトミック書き込み: 一時ファイル（.tmp）に書いてから renameSync で置き換える。書き込み途中でクラッシュしても
    // 元のファイルが壊れない。mode 0o600 は所有者のみ読み書き可（認証関連の情報を含み得るため）。500ms のデバウンスで
    // 頻繁な書き込みをまとめる。
    if (this.disposed) return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      if (this.disposed) return;
      const tmpPath = this.qqStatePath + '.tmp';
      try {
        writeFileSync(tmpPath, this.serializeQQState(), { mode: 0o600 });
        renameSync(tmpPath, this.qqStatePath);
      } catch (e) {
        try {
          unlinkSync(tmpPath);
        } catch {
          /* best-effort cleanup */
          // ベストエフォートの後始末（失敗しても無視する）
        }
        process.stderr.write(
          `[QQ:${this.name}] saveQQState write failed: ${sanitizeLogText(e instanceof Error ? e.message : String(e), 200)}\n
`,
        );
      }
    }, 500);
    this.saveTimer.unref();
  }

  /**
   * Attach the permanent textChunk handler for cron/non-prompt messages
   * to the current bridge. No-op if already attached or if cron is disabled.
   *
   * 日本語
   * cron / プロンプト外メッセージ用の常駐 textChunk ハンドラーを現在のブリッジに取り付ける。
   * 既に取り付け済み、または cron が無効なら何もしない。
   * 【補足】`this.bridge.on?.(...)` はメソッドが存在する場合だけ呼ぶオプショナル呼び出し（ブリッジの実装によっては on がない）。
   */
  private attachCronHandler(): void {
    if (
      this.qqConfig['cron-msg-experimental'] &&
      this._cronTextHandler &&
      !this.cronTextHandlerAttached
    ) {
      this.bridge.on?.('textChunk', this._cronTextHandler);
      this.cronTextHandlerAttached = true;
    }
  }

  // 【補足】groupAllPolicy が keyword/all なのに、どのグループでも requireMention が false になっていない場合に警告する。
  // requireMention が true（既定）だと、@ のないメッセージは GroupGate（ChannelBase 側のグループ入場判定）で黙って捨てられ、
  // keyword/all ポリシーが実質的に効かないため。
  private _checkGroupAllPolicyRequireMention(): void {
    const policy = this.qqConfig.groupAllPolicy;
    if (policy !== 'keyword' && policy !== 'all') return;
    const groups = this.config.groups;
    const anyFalse =
      groups && Object.values(groups).some((g) => g.requireMention === false);
    if (!anyFalse) {
      process.stderr.write(
        `[QQ:${this.name}] WARNING: groupAllPolicy is '${policy}' but requireMention is true (default). Non-@-bot messages passing keyword/all policy will be silently dropped by GroupGate. Set 'groups': { '*': { 'requireMention': false } } in channel config.\n`,
      );
    }
  }

  /**
   * Detach the permanent textChunk handler from the current bridge.
   * No-op if not attached or if cron is disabled.
   *
   * 日本語
   * 常駐の textChunk ハンドラーを現在のブリッジから外す。
   * 取り付けられていない、または cron が無効なら何もしない。
   */
  private detachCronHandler(): void {
    if (
      this.qqConfig['cron-msg-experimental'] &&
      this._cronTextHandler &&
      this.cronTextHandlerAttached
    ) {
      this.bridge.off?.('textChunk', this._cronTextHandler);
      this.cronTextHandlerAttached = false;
    }
  }

  /**
   * Attach the ungated `responseBoundary` observer to the current bridge.
   * No-op if already attached.
   *
   * 日本語
   * ゲートなしの `responseBoundary` 監視者を現在のブリッジに取り付ける。
   * 既に取り付け済みなら何もしない。
   */
  private attachBridgeBoundarySeal(): void {
    if (this.bridgeBoundarySealAttached) return;
    this.bridge.on?.('responseBoundary', this._bridgeBoundarySeal);
    this.bridgeBoundarySealAttached = true;
  }

  /** Detach the boundary observer. No-op if not attached. （境界の監視者を外す。取り付けられていなければ何もしない。） */
  private detachBridgeBoundarySeal(): void {
    if (!this.bridgeBoundarySealAttached) return;
    this.bridge.off?.('responseBoundary', this._bridgeBoundarySeal);
    this.bridgeBoundarySealAttached = false;
  }

  /**
   * Seal the pre-boundary portion of a stashed head. Called from both the
   * adapter hook and the bridge's own boundary event: ChannelBase suppresses
   * the hook while a cancel is pending, but the bridge clears its chunk
   * collection on every boundary it emits, so only the ungated observer can
   * guarantee `pre` is set before the turn completes.
   *
   * 日本語
   * スタッシュ済みヘッドの境界前部分を封印する。アダプターのフックとブリッジ自身の境界イベントの両方から呼ばれる:
   * ChannelBase はキャンセル保留中はフックを抑止するが、ブリッジは発行するすべての境界でチャンク収集をクリアするので、
   * ターン完了前に `pre` が設定されることを保証できるのはゲートなしの監視者だけ。
   */
  private sealOrphanStash(sessionId: string): void {
    const stashed = this.streamOrphanBuffer.get(sessionId);
    if (stashed) stashed.pre = stashed.text;
  }

  /**
   * A boundary clears the bridge's chunk collection. Seal the live turn's
   * buffer-resident prefix for the completion path, and record on the
   * entry whose flush is in flight what its re-buffer must re-seal: the payload
   * the boundary stripped from fullText, always, plus that residual when the
   * flushed entry is the live turn's own. Called by the adapter hook and by the
   * ungated bridge observer — the observer is the only signal when ChannelBase
   * suppresses the hook (cancel pending) — and both run on a normal boundary,
   * where the assignments are idempotent. Keyed off the in-flight marker rather
   * than streamState, so a successor turn replacing the entry cannot hide the
   * chain whose payload is still in the air.
   *
   * 日本語
   * 境界はブリッジのチャンク収集をクリアする。完了経路のために、実行中ターンのバッファ上の接頭辞を封印し、
   * フラッシュ送信中のエントリには、その再バッファが再封印すべきものを記録する: 境界が fullText から剥がした
   * ペイロードは常に、さらにフラッシュ中のエントリが実行中ターン自身のものならその残余も。アダプターのフックと
   * ゲートなしのブリッジ監視者の両方から呼ばれ — ChannelBase がフックを抑止する（キャンセル保留中）ときは監視者が
   * 唯一の信号 — 通常の境界では両方が走るが、代入は冪等。streamState ではなく送信中マーカーをキーにするので、
   * エントリを置き換えた後続ターンが、ペイロードがまだ宙に浮いているチェーンを隠すことはない。
   */
  private captureBoundaryClear(sessionId: string): void {
    const state = this.streamState.get(sessionId);
    const currentTurn = this.turnCounter.get(sessionId) ?? 0;
    // Seal ONLY the live turn's buffer-resident prefix: a stale/parked
    // predecessor's buffer is delivered by its own chain on its own anchor, and
    // sealing it would let the permanent-failure arm re-stash that text into a
    // successor turn's reply.
    // 日本語訳: 実行中ターンのバッファ上の接頭辞*だけ*を封印する: 古い/保留中の先行ターンのバッファはそれ自身のチェーンが
    // 自分のアンカーで配信するので、それを封印すると恒久失敗分岐がそのテキストを後続ターンの返信に再スタッシュできてしまう。
    const liveResidual =
      state !== undefined && state.turn === currentTurn && state.buffer
        ? state.buffer
        : undefined;
    if (state !== undefined && liveResidual !== undefined) {
      state.sealedPre = liveResidual;
    }
    const flushing = this.flushingSessions.get(sessionId);
    if (!flushing) return;
    // A boundary always strips the in-flight payload from fullText. The
    // residual rides along only when it belongs to the flushed entry itself,
    // whose `sealedPre` was just set to it — never a successor's buffer, and
    // never the stale carried seal. A later boundary may upgrade 'payload' to
    // 'residual', never the reverse.
    // 日本語訳: 境界は常に送信中のペイロードを fullText から剥がす。残余が一緒に記録されるのは、それがフラッシュ中の
    // エントリ自身のもの（その `sealedPre` はちょうどそれに設定された）である場合だけ — 後続のバッファや古い持ち越し封印では
    // 決してない。後の境界が 'payload' を 'residual' に格上げすることはあるが、逆はない。
    if (flushing === state && liveResidual !== undefined) {
      flushing.boundaryClearedInFlight = 'residual';
    } else if (flushing.boundaryClearedInFlight === undefined) {
      flushing.boundaryClearedInFlight = 'payload';
    }
  }

  /**
   * The residual text a boundary captured for this entry, or '' when it
   * recorded none. The text lives in `sealedPre`, written by
   * captureBoundaryClear in the same call that sets the marker, so it is always
   * a real residual and never the seal the failed payload carried.
   *
   * 日本語
   * 境界がこのエントリのために取得した残余テキスト。何も記録していなければ ''。テキストは `sealedPre` にあり、
   * マーカーを設定するのと同じ呼び出しで captureBoundaryClear が書くので、常に本物の残余であり、失敗したペイロードが
   * 運んでいた封印であることはない。
   */
  private capturedResidual(state: QQStreamState): string {
    return state.boundaryClearedInFlight === 'residual'
      ? (state.sealedPre ?? '')
      : '';
  }

  /** Flush pending state writes immediately (called on disconnect). （保留中の状態書き込みを即座にフラッシュする（disconnect 時に呼ばれる）。） */
  private flushQQState(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    const tmpPath = this.qqStatePath + '.tmp';
    try {
      writeFileSync(tmpPath, this.serializeQQState(), { mode: 0o600 });
      renameSync(tmpPath, this.qqStatePath);
    } catch (e) {
      try {
        unlinkSync(tmpPath);
      } catch {
        /* best-effort cleanup */
        // ベストエフォートの後始末（失敗しても無視する）
      }
      process.stderr.write(
        `[QQ:${this.name}] flushQQState write failed: ${sanitizeLogText(e instanceof Error ? e.message : String(e), 200)}\n
`,
      );
    }
  }

  /**
   * Restore QQ routing state from disk.
   *
   * Validates all restored state extensively — type checks, length bounds,
   * and sanity filters — so a corrupted file produces clean empty maps
   * rather than propagating invalid data.
   *
   * 日本語
   * QQ のルーティング状態をディスクから復元する。
   *
   * 復元した状態はすべて入念に検証する — 型チェック、長さの上限、妥当性フィルター — ので、壊れたファイルは
   * 不正なデータを広めるのではなく、きれいな空のマップになる。
   * 【補足】JSON.parse の結果は any 相当なので、各エントリを filter で型・長さ・TTL を確認してから Map に戻している。
   * 戻り値は「何か復元できたか」。
   */
  private restoreQQState(): boolean {
    try {
      if (!existsSync(this.qqStatePath)) return false;
      const raw = JSON.parse(readFileSync(this.qqStatePath, 'utf-8'));
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        process.stderr.write(
          `[QQ:${this.name}] Invalid QQ state file (not an object), ignoring\n`,
        );
        return false;
      }

      if (raw.chatTypeMap) {
        const arr = raw.chatTypeMap as Array<[string, unknown]>;
        const totalRaw = Array.isArray(arr) ? arr.length : 0;
        this.chatTypeMap = new Map(
          Array.isArray(arr)
            ? arr.filter(
                ([k, v]) =>
                  typeof k === 'string' &&
                  k.length <= 256 &&
                  (v === 'c2c' || v === 'group'),
              )
            : [],
        ) as Map<string, 'c2c' | 'group'>;
        if (this.chatTypeMap.size < totalRaw) {
          process.stderr.write(
            `[QQ:${this.name}] restoreQQState: accepted ${this.chatTypeMap.size} chatTypeMap entries (rejected ${totalRaw - this.chatTypeMap.size})\n`,
          );
        }
      }
      // 【補足】replyMsgId は TTL 内のタイムスタンプを持つものだけ受け入れる。旧形式（値が msgId 文字列だけ）との互換のため、
      // 文字列なら現在時刻をタイムスタンプとして補う（下の .map）。
      if (raw.replyMsgId) {
        const arr = raw.replyMsgId as Array<[string, unknown]>;
        const totalRaw = Array.isArray(arr) ? arr.length : 0;
        this.replyMsgId = new Map(
          Array.isArray(arr)
            ? arr
                .filter(([k]) => typeof k === 'string' && k.length <= 256)
                .filter(([, v]) => {
                  if (typeof v === 'string' && v.length <= 128) return true;
                  if (v === null || typeof v !== 'object') return false;
                  const o = v as Record<string, unknown>;
                  return (
                    typeof o['msgId'] === 'string' &&
                    (o['msgId'] as string).length <= 128 &&
                    typeof o['timestamp'] === 'number' &&
                    Number.isFinite(o['timestamp']) &&
                    o['timestamp'] >=
                      Date.now() - QQChannel.REPLY_MSG_ID_TTL_MS &&
                    o['timestamp'] <= Date.now() + QQChannel.REPLY_MSG_ID_TTL_MS
                  );
                })
                .map(([k, v]) => [
                  k,
                  typeof v === 'string'
                    ? { msgId: v, timestamp: Date.now() }
                    : (v as { msgId: string; timestamp: number }),
                ])
            : [],
        );
        if (this.replyMsgId.size < totalRaw) {
          process.stderr.write(
            `[QQ:${this.name}] restoreQQState: accepted ${this.replyMsgId.size} replyMsgId entries (rejected ${totalRaw - this.replyMsgId.size})\n`,
          );
        }
      }
      // 【補足】復元した replyMsgId（chatId → 最新 msgId）から、逆引きの replyContextByMessageId（msgId → 文脈）を作り直す。
      this.replyContextByMessageId = new Map(
        Array.from(this.replyMsgId, ([chatId, entry]) => [
          entry.msgId,
          { chatId, ...entry },
        ]),
      );
      if (raw.msgSeqMap) {
        const arr = raw.msgSeqMap as Array<[string, unknown]>;
        const totalRaw = Array.isArray(arr) ? arr.length : 0;
        this.msgSeqMap = new Map(
          Array.isArray(arr)
            ? arr.filter(
                ([k, v]) =>
                  typeof k === 'string' &&
                  k.length <= 256 &&
                  typeof v === 'number' &&
                  Number.isSafeInteger(v) &&
                  v >= 0,
              )
            : [],
        ) as Map<string, number>;
        if (this.msgSeqMap.size < totalRaw) {
          process.stderr.write(
            `[QQ:${this.name}] restoreQQState: accepted ${this.msgSeqMap.size} msgSeqMap entries (rejected ${totalRaw - this.msgSeqMap.size})\n`,
          );
        }
      }
      // Same holder predicate as every other msg_seq reclamation site: a
      // cold-start restore is reached with the in-memory holder collections
      // intact (INVALID_SESSION / non-1000 WS close set coldStart without a
      // restart), and replyContextByMessageId only names each chat's *latest*
      // msgId. Filtering on that map alone dropped the counter a session
      // anchored to an older msgId still needed, so the next anchored flush
      // restarted at msg_seq 1 and QQ deduped the tail away.
      // 日本語訳: 他のすべての msg_seq 回収箇所と同じ「保持者」判定: コールドスタートでの復元は、メモリ上の保持者コレクションが
      // 残ったまま到達することがある（INVALID_SESSION や 1000 以外の WS クローズは、再起動なしに coldStart を立てる）。また
      // replyContextByMessageId は各チャットの*最新*の msgId しか示さない。そのマップだけで絞り込むと、古い msgId にアンカーした
      // セッションがまだ必要としていたカウンターを消してしまい、次のアンカー付きフラッシュが msg_seq 1 から再開して、
      // QQ に末尾を重複除外で捨てられていた。
      for (const msgId of this.msgSeqMap.keys()) {
        if (!this.isMsgSeqStillInUse(msgId)) {
          this.msgSeqMap.delete(msgId);
        }
      }
      if (raw.groupActiveMsgEnabled) {
        const arr = raw.groupActiveMsgEnabled as Array<[string, unknown]>;
        const totalRaw = Array.isArray(arr) ? arr.length : 0;
        this.groupActiveMsgEnabled = new Map(
          Array.isArray(arr)
            ? arr.filter(
                ([k, v]) =>
                  typeof k === 'string' &&
                  k.length <= 256 &&
                  typeof v === 'boolean',
              )
            : [],
        ) as Map<string, boolean>;
        if (this.groupActiveMsgEnabled.size < totalRaw) {
          process.stderr.write(
            `[QQ:${this.name}] restoreQQState: accepted ${this.groupActiveMsgEnabled.size} groupActiveMsgEnabled entries (rejected ${totalRaw - this.groupActiveMsgEnabled.size})\n`,
          );
        }
      }
      if (raw.botOpenIdByGroup) {
        const arr = raw.botOpenIdByGroup as Array<[string, unknown]>;
        const totalRaw = Array.isArray(arr) ? arr.length : 0;
        this.botOpenIdByGroup = new Map(
          Array.isArray(arr)
            ? arr.filter(
                ([k, v]) =>
                  typeof k === 'string' &&
                  k.length <= 256 &&
                  typeof v === 'string' &&
                  QQ_OPENID_RE.test(v),
              )
            : [],
        ) as Map<string, string>;
        if (this.botOpenIdByGroup.size < totalRaw) {
          process.stderr.write(
            `[QQ:${this.name}] restoreQQState: accepted ${this.botOpenIdByGroup.size} botOpenIdByGroup entries (rejected ${totalRaw - this.botOpenIdByGroup.size})\n`,
          );
        }
      }
      return true;
    } catch (e) {
      process.stderr.write(
        `[QQ:${this.name}] Failed to restore QQ state: ${sanitizeLogText(e instanceof Error ? e.message : String(e), 200)}\n`,
      );
      return false;
    }
  }

  /**
   * Backup the global sessions.json before start.ts deletes it on shutdown.
   * Restored on next connect so conversations survive daemon restarts.
   *
   * 日本語
   * start.ts が終了時に削除する前に、グローバルな sessions.json をバックアップする。
   * 次回の接続時に復元するので、デーモンの再起動後も会話が継続する。
   */
  private backupGlobalSessions(): void {
    try {
      if (existsSync(this.globalSessionsPath)) {
        const data = readFileSync(this.globalSessionsPath, 'utf-8');
        if (data.trim())
          writeFileSync(this.sessionsBackupPath, data, { mode: 0o600 });
      }
    } catch (e) {
      process.stderr.write(
        `[QQ:${this.name}] backupGlobalSessions failed: ${sanitizeLogText(e instanceof Error ? e.message : String(e), 200)}\n
`,
      );
    }
  }

  // 【補足】sessions.json が存在せずバックアップがある場合だけ、バックアップから書き戻す
  // （SessionRouter.restoreSessions() が読む前に呼ぶ必要がある）。
  private restoreGlobalSessions(): void {
    try {
      if (
        !existsSync(this.globalSessionsPath) &&
        existsSync(this.sessionsBackupPath)
      ) {
        writeFileSync(
          this.globalSessionsPath,
          readFileSync(this.sessionsBackupPath, 'utf-8'),
          { mode: 0o600 },
        );
      }
    } catch (e) {
      process.stderr.write(
        `[QQ:${this.name}] restoreGlobalSessions failed: ${sanitizeLogText(e instanceof Error ? e.message : String(e), 200)}\n
`,
      );
    }
  }

  /**
   * Compatibility repair for legacy restored session state where older router
   * code could keep an empty session id after bridge.loadSession() failed to
   * return a session_id.
   *
   * **Fragile**: accesses SessionRouter's private `toSession`/`toTarget`/`toCwd`
   * maps via type coercion. If SessionRouter internals change, this breaks
   * silently. The only signal will be cross-server conversations failing to
   * restore after daemon restart — no crash, no log.
   *
   * Keep this while old persisted files may still exist.
   *
   * 日本語
   * 旧来の復元済みセッション状態に対する互換性の修復。古いルーターのコードは、bridge.loadSession() が session_id を
   * 返さなかった場合に空のセッション id を保持し続けることがあった。
   *
   * **脆弱**: SessionRouter の private な `toSession`/`toTarget`/`toCwd` マップに型の強制変換でアクセスしている。
   * SessionRouter の内部が変わると黙って壊れる。唯一の兆候は、デーモン再起動後にサーバーをまたいだ会話が復元に
   * 失敗することで、クラッシュもログもない。
   *
   * 古い永続化ファイルがまだ存在し得る間は残しておく。
   * 【補足】TypeScript の private はコンパイル時だけの制約なので、`as unknown as Record<...>` で外せば実行時には
   * アクセスできてしまう（Java のリフレクションに近い荒技）。
   */
  private fixRestoredSessions(): void {
    try {
      if (!existsSync(this.globalSessionsPath)) return;
      const raw = JSON.parse(readFileSync(this.globalSessionsPath, 'utf-8'));
      const r = this.router as unknown as Record<string, unknown>;
      const tm = r['toSession'] as Map<string, string> | undefined;
      const tt = r['toTarget'] as Map<string, unknown> | undefined;
      const tc = r['toCwd'] as Map<string, string> | undefined;
      if (!tm || !tt) return;

      for (const [key, sid] of tm) {
        if (sid) continue;
        const entry = raw[key] as
          | { sessionId?: string; target?: unknown; cwd?: string }
          | undefined;
        if (!entry?.sessionId) continue;
        const correctId: string = entry.sessionId;
        const target = entry.target;
        tm.set(key, correctId);
        tt.delete(undefined as unknown as string);
        tt.set(correctId, target);
        if (tc) {
          tc.delete(undefined as unknown as string);
          tc.set(correctId, entry.cwd || '');
        }
      }
    } catch (e) {
      process.stderr.write(
        `[QQ:${this.name}] fixRestoredSessions failed: ${sanitizeLogText(e instanceof Error ? e.message : String(e), 200)}\n
`,
      );
    }
  }

  /**
   * Purge orphaned session mappings left over from older scope eras:
   * `<channel>:__single__` keys (single-scope era, see PR #6457) and this
   * channel's own three-part user-scope keys.
   *
   * `<channel>:__single__` is the live routing key under an explicit 'single'
   * sessionScope, so it is an orphan only under any other scope. There it can
   * never be routed to again and is dead weight in the router maps and the
   * persisted sessions file — and worse, restore re-attaches it via
   * bridge.loadSession on every restart, silently resetting continuity.
   *
   * User-scope keys (`<channel>:<sender>:<chat>`) are unroutable under every
   * scope other than 'user' (including 'single'): SessionRouter's
   * thread/chat_thread routing key is `<channel>:<chatId>` and its 'single'
   * key is `<channel>:__single__`, while resolve() is a bare map lookup with
   * no shape fallback. This channel's own user-scope entries are therefore
   * purged under every recognized non-'user' scope; an unrecognized scope
   * fails closed (see knownScope below). A sibling channel's are left alone,
   * decided by target ownership, never by key prefix. The purge runs after
   * restore, so on the first boot those keys are still re-attached once by
   * bridge.loadSession and then released here; afterwards they are gone from
   * the persisted file.
   *
   * The destructive half is opt-in via `purgeLegacySessions` (default false):
   * the default scope changing is not the operator asking to delete persisted
   * conversations. With it off, the doomed routes are only counted and
   * reported, and nothing is released. With it on, before the first deletion
   * the doomed routes are appended to `<name>-sessions-purged.json` in the
   * channel state directory so an operator can restore a legacy conversation
   * by hand; if that write fails, nothing is deleted. Each record carries the
   * route's `cwd` when the router's persisted route store still has it, so a
   * restored route resolves to the same workspace. The file accumulates purge
   * records and is never read back automatically.
   *
   * Runs AFTER restoreSessions(): SessionRouter exposes no public API to drop
   * persisted entries before restore (readPersistedEntries/deleteByKey are
   * private), and rewriting the persist file from here would be fragile and
   * race-prone. The orphan is therefore re-attached by bridge.loadSession
   * during restore and then released here — both the router mapping and the
   * daemon-side session (see bridge.discardSession below) are torn down.
   *
   * 日本語
   * 古いスコープ時代から残っている孤立したセッションマッピングをパージする:
   * `<channel>:__single__` キー（single スコープ時代。PR #6457 参照）と、このチャネル自身の 3 部構成の user スコープのキー。
   *
   * `<channel>:__single__` は明示的な 'single' sessionScope の下では生きたルーティングキーなので、孤立とみなすのは
   * それ以外のスコープの下だけ。そこでは二度とルーティングされることがなく、ルーターのマップと永続化された
   * セッションファイルの無駄な重荷になる — さらに悪いことに、復元処理が再起動のたびに bridge.loadSession で
   * 再接続し、継続性を黙ってリセットしてしまう。
   *
   * user スコープのキー（`<channel>:<sender>:<chat>`）は 'user' 以外のすべてのスコープ（'single' を含む）で
   * ルーティング不能: SessionRouter の thread/chat_thread のルーティングキーは `<channel>:<chatId>`、'single' のキーは
   * `<channel>:__single__` で、resolve() は形状のフォールバックのない単純なマップ検索だから。よってこのチャネル自身の
   * user スコープのエントリは、認識できる 'user' 以外のすべてのスコープでパージされる。認識できないスコープは
   * 安全側に倒して何もしない（下の knownScope 参照）。兄弟チャネルのものはキーの接頭辞ではなくターゲットの所有権で
   * 判断し、手を付けない。パージは復元の後に走るので、初回起動ではそれらのキーはまだ bridge.loadSession で 1 回
   * 再接続されてからここで解放される。以降は永続化ファイルから消えている。
   *
   * 破壊的な部分は `purgeLegacySessions`（既定 false）によるオプトイン: 既定のスコープが変わったことは、運用者が
   * 永続化された会話の削除を求めたことにはならない。オフのときは削除対象のルートを数えて報告するだけで、何も解放しない。
   * オンのときは最初の削除の前に、削除対象のルートをチャネルの状態ディレクトリの `<name>-sessions-purged.json` に
   * 追記し、運用者が旧来の会話を手で復元できるようにする。その書き込みが失敗したら何も削除しない。各記録には、
   * ルーターの永続化されたルートストアにまだあればルートの `cwd` を含めるので、復元したルートは同じワークスペースに
   * 解決される。このファイルはパージ記録を蓄積し、自動で読み戻されることはない。
   *
   * restoreSessions() の*後*に実行する: SessionRouter には復元前に永続化エントリを消す公開 API がなく
   * （readPersistedEntries/deleteByKey は private）、ここから永続化ファイルを書き換えるのは脆弱で競合しやすい。
   * そのため孤立エントリは復元中に bridge.loadSession で再接続されてからここで解放される — ルーターのマッピングと
   * デーモン側のセッション（下の bridge.discardSession 参照）の両方が破棄される。
   */
  private purgeSingleScopeOrphans(): void {
    const scope: string = this.config.sessionScope;
    // Fail closed on an unrecognized scope. SessionRouter.routingKey() switches
    // on scope with `case 'user': default:`, so any value outside the
    // SessionScope union still builds LIVE `<channel>:<sender>:<chat>` keys.
    // Testing orphanhood with `scope !== 'user'` therefore treats an operator
    // typo (or a value written by a different version) as "every live route is
    // an orphan" and discards all of the channel's persisted sessions on each
    // cold start. Only a scope this code can reason about may authorise a
    // destructive purge.
    // 日本語訳: 認識できないスコープでは安全側に倒す（fail closed）。SessionRouter.routingKey() はスコープで
    // `case 'user': default:` と分岐するので、SessionScope ユニオン外の値でも*生きた* `<channel>:<sender>:<chat>` キーを作る。
    // よって `scope !== 'user'` で孤立を判定すると、運用者の打ち間違い（や別バージョンが書いた値）を「すべての生きたルートが
    // 孤立」とみなし、コールドスタートのたびにチャネルの永続化セッションをすべて破棄してしまう。破壊的なパージを
    // 許可できるのは、このコードが推論できるスコープだけ。
    const knownScope =
      scope === 'user' ||
      scope === 'thread' ||
      scope === 'chat_thread' ||
      scope === 'single';
    const singleScope = scope === 'single';
    if (!knownScope) {
      // Fail closed, but not silently: the operator asked for a cleanup (or at
      // least has a scope this build cannot reason about) and must know that
      // nothing was counted or purged.
      // 日本語訳: 安全側に倒すが、黙ってではない: 運用者はクリーンアップを求めた（少なくともこのビルドが推論できない
      // スコープを持っている）ので、何も数えずパージもしなかったことを知る必要がある。
      process.stderr.write(
        `[QQ:${this.name}] purgeSingleScopeOrphans skipped: unrecognized sessionScope '${sanitizeLogText(scope, 32)}' — refusing to guess which keys a scope would build, so nothing was purged\n`,
      );
      return;
    }
    try {
      // Optional-call like the READY path: an externally supplied router may
      // not expose getAll; fall back to an empty list rather than crash.
      // 日本語訳: READY 経路と同じくオプショナル呼び出しにする: 外部から渡されたルーターは getAll を公開していないことがあり、
      // クラッシュせず空のリストにフォールバックする。
      const all =
        (
          this.router as unknown as {
            getAll?: () => RouterRoute[];
          }
        ).getAll?.() ?? [];
      // Phase 1: collect what would be deleted, with the predicate that doomed
      // it. Nothing is torn down yet — the rescue copy below must reach disk
      // before the first removeSessionId(), because that call persists.
      // getAll() reports no cwd, so the only source for a doomed route's cwd is
      // the store the router persists to, which records entry.cwd verbatim
      // (SessionRouter.persist). In daemon mode that is the shared router's own
      // routes.json, not this channel's sessions.json, so resolve the path off
      // the router and fall back to globalSessionsPath only for a supplied
      // router that exposes no persistPath (external/duck-typed). The fallback
      // cannot serve standalone mode: there the internally built router's own
      // persistPath is the per-channel file and wins, so the fallback reads the
      // shared sessions.json. Read it once, best-effort: a missing, empty, or
      // unparsable file — or a key absent from it — must leave cwd off the
      // record rather than fall back to the router default, which would point a
      // hand-restored route at the wrong workspace.
      // 日本語訳: フェーズ 1: 削除される予定のものを、それを決めた判定条件とともに集める。まだ何も破棄しない — 下の救済コピーは、
      // 最初の removeSessionId() より前にディスクに届かなければならない。その呼び出しが永続化を行うため。
      // getAll() は cwd を報告しないので、削除対象ルートの cwd の唯一の情報源は、ルーターが永続化するストア
      // （entry.cwd をそのまま記録する。SessionRouter.persist）。デーモンモードではそれは共有ルーター自身の routes.json であって
      // このチャネルの sessions.json ではないので、パスはルーターから解決し、persistPath を公開しない渡されたルーター
      // （外部/ダックタイピング）の場合だけ globalSessionsPath にフォールバックする。このフォールバックは単体モードには使えない:
      // そこでは内部で作ったルーター自身の persistPath がチャネルごとのファイルで優先されるので、フォールバックは共有の
      // sessions.json を読む。ベストエフォートで 1 回だけ読む: ファイルがない・空・解析不能、またはキーが含まれていない場合は、
      // ルーターの既定値にフォールバックせず記録から cwd を省く必要がある。さもないと手で復元したルートが間違った
      // ワークスペースを指してしまう。
      const routerPersistPath = (
        this.router as unknown as Record<string, unknown>
      )['persistPath'];
      const cwdStorePath =
        typeof routerPersistPath === 'string' && routerPersistPath.length > 0
          ? routerPersistPath
          : this.globalSessionsPath;
      // A message route persists its key as a fixed wrapper around its
      // chat-level key (SessionRouter.routingKey), so an entry's base key has
      // to be unwrapped before the orphan predicates can match it. The unwrap
      // lives next to the wrap in channels/base, so the two cannot drift apart
      // and leave this purge matching a shape the router no longer writes.
      // 日本語訳: メッセージルートは、そのキーをチャット単位のキーを固定の形で包んだものとして永続化する
      // （SessionRouter.routingKey）ので、孤立判定が一致できるよう、エントリのベースキーを先に取り出す必要がある。
      // 取り出し処理は channels/base で包む処理の隣にあるので、両者が食い違ってこのパージがルーターがもう書かない形状に
      // 一致し続けることはない。
      // 【補足】関数内のローカルな type 宣言。このメソッド内だけで使う型エイリアス。
      type PersistedRouteMeta = {
        cwd?: string;
        isolation?: 'worktree';
        workspaceCwd?: string;
        turns?: number;
        startedAt?: number;
      };
      const persistedCwdByKey = new Map<string, PersistedRouteMeta>();
      try {
        if (existsSync(cwdStorePath)) {
          const raw: unknown = JSON.parse(readFileSync(cwdStorePath, 'utf-8'));
          if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
            for (const [key, value] of Object.entries(
              raw as Record<string, unknown>,
            )) {
              const entry = value as Record<string, unknown> | null;
              const meta: PersistedRouteMeta = {};
              if (
                typeof entry?.['cwd'] === 'string' &&
                entry['cwd'].length > 0
              ) {
                meta.cwd = entry['cwd'];
              }
              if (entry?.['isolation'] === 'worktree') {
                meta.isolation = 'worktree';
              }
              if (
                typeof entry?.['workspaceCwd'] === 'string' &&
                entry['workspaceCwd'].length > 0
              ) {
                meta.workspaceCwd = entry['workspaceCwd'];
              }
              if (typeof entry?.['turns'] === 'number') {
                meta.turns = entry['turns'];
              }
              if (typeof entry?.['startedAt'] === 'number') {
                meta.startedAt = entry['startedAt'];
              }
              if (Object.keys(meta).length > 0) {
                persistedCwdByKey.set(key, meta);
              }
            }
          }
        }
      } catch (e) {
        // Best-effort: a rescue record without cwd is still restorable by hand. （ベストエフォート: cwd のない救済記録でも手で復元できる。）
        process.stderr.write(
          `[QQ:${this.name}] purgeSingleScopeOrphans route metadata read failed, rescue copies omit cwd/isolation: ${sanitizeLogText(e instanceof Error ? e.message : String(e), 200)}\n`,
        );
      }
      const doomed: Array<
        RouterRoute & { kind: 'single' | 'user' } & PersistedRouteMeta
      > = [];
      for (const entry of all) {
        // Match only this channel's own keys, on the entry's base key (a
        // message route wraps it, see unwrapMessageRoutingKey):
        // in daemon mode the router is shared across
        // channels, so a suffix match on ':__single__' would also hit sibling
        // channels' live single-scope routing state and silently reset their
        // sessions. Orphan keys from the single-scope era are
        // `<thisChannel>:__single__`, so the base-key match still cleans up
        // this channel's orphans without touching sibling routes — but only
        // when the current scope is not 'single', where this key is the live
        // one. Gated on knownScope too, and there the purge is suppressed
        // deliberately (with a log): an unrecognized scope cannot tell us which
        // keys a scope would build, so even a currently unreachable
        // `__single__` route is left for the operator rather than guessed at.
        // Key equality alone is not ownership: channel names are unrestricted
        // user config and may contain colons, so a sibling named `<ourName>:x`
        // can route `chatId: 'x', threadId: '__single__'` (or `senderId: 'x',
        // chatId: '__single__'` under 'user') to the same base string. Apply
        // the target check here too; a target-less entry still has to be
        // purgeable, which is why the check permits `undefined`.
        // Legacy user-scope routes of THIS channel are unroutable under every
        // non-'user' scope (including 'single', whose key is
        // `<channel>:__single__`), so a persisted user-era key there can never
        // resolve again. Ownership comes from the entry's target, not from a
        // key prefix, so a sibling channel whose name prefixes ours is never
        // touched. The base key is compared against the exact string the
        // router builds for 'user' scope rather than being split on ':' — the
        // channel name is unrestricted user config and may itself contain
        // colons, so the part count does not identify the scope.
        // 日本語訳: このチャネル自身のキーだけを、エントリのベースキーで照合する（メッセージルートはそれを包む。
        // unwrapMessageRoutingKey 参照）: デーモンモードではルーターがチャネル間で共有されるので、':__single__' の接尾辞照合では
        // 兄弟チャネルの生きた single スコープのルーティング状態にも一致し、そのセッションを黙ってリセットしてしまう。
        // single スコープ時代の孤立キーは `<thisChannel>:__single__` なので、ベースキーの照合でも兄弟のルートに触れずに
        // このチャネルの孤立を掃除できる — ただし現在のスコープが 'single'（このキーが生きている）でない場合だけ。
        // knownScope でもゲートし、そこでは意図的に（ログを出して）パージを抑止する: 認識できないスコープでは、どのキーを
        // 作るか分からないので、現在到達不能な `__single__` ルートでさえ推測せず運用者に任せる。
        // キーが一致するだけでは所有ではない: チャネル名は制限のないユーザー設定でコロンを含み得るので、`<ourName>:x` という
        // 名前の兄弟が `chatId: 'x', threadId: '__single__'`（'user' なら `senderId: 'x', chatId: '__single__'`）を同じベース
        // 文字列にルーティングできてしまう。ここでもターゲットの確認を適用する。ターゲットのないエントリもパージ可能で
        // なければならないので、確認は `undefined` を許す。
        // このチャネルの旧来の user スコープのルートは 'user' 以外のすべてのスコープ（キーが `<channel>:__single__` の
        // 'single' を含む）でルーティング不能なので、そこに永続化された user 時代のキーは二度と解決されない。所有権はキーの
        // 接頭辞ではなくエントリのターゲットから得るので、名前が自分の接頭辞になっている兄弟チャネルに触れることはない。
        // ベースキーは ':' で分割するのではなく、ルーターが 'user' スコープで作る文字列そのものと比較する — チャネル名は
        // 制限のないユーザー設定でそれ自体コロンを含み得るので、部分の数ではスコープを判別できない。
        const baseKey = unwrapMessageRoutingKey(entry.key);
        const ownsEntry =
          entry.target === undefined || entry.target.channelName === this.name;
        const isSingleOrphan =
          knownScope &&
          !singleScope &&
          baseKey === singleScopeRoutingKey(this.name) &&
          ownsEntry;
        const isOwnLegacyUserKey =
          knownScope &&
          scope !== 'user' &&
          entry.target?.channelName === this.name &&
          baseKey ===
            `${entry.target.channelName}:${entry.target.senderId}:${entry.target.chatId}`;
        if (isSingleOrphan || isOwnLegacyUserKey) {
          doomed.push({
            kind: isSingleOrphan ? 'single' : 'user',
            key: entry.key,
            sessionId: entry.sessionId,
            target: entry.target,
            ...(persistedCwdByKey.get(entry.key) ?? {}),
          });
        }
      }
      if (doomed.length > 0 && this.qqConfig.purgeLegacySessions !== true) {
        // A default changing is not an operator request to delete persisted
        // conversations, so the destructive half is opt-in.
        // 日本語訳: 既定値が変わったことは、運用者が永続化された会話の削除を求めたことにはならないので、破壊的な部分はオプトイン。
        process.stderr.write(
          `[QQ:${this.name}] Left ${doomed.length} orphaned session route(s) in place (nothing removed); set "purgeLegacySessions": true to delete them\n`,
        );
        return;
      }
      if (doomed.length > 0) {
        // Append to any earlier record instead of truncating it: it is the
        // only copy of routes a previous purge already deleted. A file that
        // cannot be read, or does not hold a records list, is quarantined
        // rather than replaced, so a torn-but-hand-recoverable copy survives
        // the new record.
        // 日本語訳: 以前の記録を切り詰めずに追記する: それは以前のパージが既に削除したルートの唯一の複製だから。読めない、
        // または記録のリストを持たないファイルは置き換えずに隔離（quarantine）するので、破損しているが手で回収できる
        // 複製は新しい記録の後も残る。
        let earlier: unknown[] = [];
        let unreadable: string | undefined;
        try {
          if (existsSync(this.sessionsPurgedPath)) {
            const raw: unknown = JSON.parse(
              readFileSync(this.sessionsPurgedPath, 'utf-8'),
            );
            if (Array.isArray(raw)) {
              earlier = raw;
            } else if (
              raw !== null &&
              typeof raw === 'object' &&
              Array.isArray((raw as { routes?: unknown }).routes)
            ) {
              // An earlier build of this branch wrote a single record as a bare
              // object. It is the only copy of routes that purge already
              // deleted, so keep it as one prior record rather than discard it.
              // 日本語訳: このブランチの以前のビルドは、1 件の記録を裸のオブジェクトとして書いていた。それはそのパージが既に削除した
              // ルートの唯一の複製なので、捨てずに 1 件の過去記録として保持する。
              earlier = [raw];
            } else {
              unreadable = 'is not a purge-record list';
            }
          }
        } catch (e) {
          unreadable = `unreadable: ${sanitizeLogText(e instanceof Error ? e.message : String(e), 200)}`;
        }
        if (unreadable !== undefined) {
          // Quarantine on the same pattern SessionRouter uses for its persist
          // file: keep the damaged copy instead of letting the write below
          // destroy whatever an operator could still salvage by hand.
          // 日本語訳: SessionRouter が自分の永続化ファイルに使うのと同じやり方で隔離する: 下の書き込みが、運用者がまだ手で
          // 救い出せるものを破壊しないよう、破損した複製を残す。
          const quarantinePath = `${this.sessionsPurgedPath}.corrupt-${Date.now()}`;
          try {
            renameSync(this.sessionsPurgedPath, quarantinePath);
            process.stderr.write(
              `[QQ:${this.name}] purgeSingleScopeOrphans rescue file ${unreadable}, quarantined to ${quarantinePath}\n`,
            );
          } catch (e) {
            process.stderr.write(
              `[QQ:${this.name}] purgeSingleScopeOrphans rescue file ${unreadable}, quarantine failed: ${sanitizeLogText(e instanceof Error ? e.message : String(e), 200)}\n`,
            );
          }
        }
        // Self-describing so an operator can restore a route by hand; there is
        // no automatic restore, and no other path writes this file.
        // 日本語訳: 運用者がルートを手で復元できるよう自己記述的にする。自動復元はなく、このファイルを書く経路は他にない。
        const tmpPath = `${this.sessionsPurgedPath}.tmp`;
        try {
          // Write a sibling temp file then rename it over the rescue file: an
          // in-place truncating write that fails (ENOSPC/EIO, a kill mid-write)
          // would erase the earlier records just read, and `{ mode: 0o600 }`
          // does not tighten an existing 0o644 file the way a fresh rename does.
          // 日本語訳: 兄弟の一時ファイルに書いてから救済ファイルの上に rename する: その場で切り詰めて書く方式だと、失敗したとき
          // （ENOSPC/EIO、書き込み途中の kill）に今読んだ以前の記録を消してしまう。また `{ mode: 0o600 }` は、新規に rename する
          // 場合と違って、既存の 0o644 のファイルの権限を厳しくしない。
          writeFileSync(
            tmpPath,
            JSON.stringify(
              [
                ...earlier,
                {
                  purgedAt: new Date().toISOString(),
                  sessionScope: scope,
                  routes: doomed,
                },
              ].slice(-QQChannel.MAX_PURGE_RECORDS),
              null,
              2,
            ),
            { mode: 0o600 },
          );
          renameSync(tmpPath, this.sessionsPurgedPath);
          process.stderr.write(
            `[QQ:${this.name}] Saved ${doomed.length} session route(s) about to be purged to ${this.sessionsPurgedPath}\n`,
          );
        } catch (e) {
          // A failed write can leave a partial sibling behind; drop it
          // best-effort so a failed purge leaves no garbage, never masking the
          // original error.
          // 日本語訳: 失敗した書き込みは不完全な兄弟ファイルを残すことがあるので、パージの失敗がゴミを残さないよう
          // ベストエフォートで削除する。元のエラーを覆い隠すことはしない。
          try {
            unlinkSync(tmpPath);
          } catch {
            /* best-effort cleanup */
            // ベストエフォートの後始末（失敗しても無視する）
          }
          // Fail closed: without the rescue copy the deletions are not
          // recoverable by hand, so nothing is removed.
          // 日本語訳: 安全側に倒す: 救済コピーがなければ削除は手で回復できないので、何も削除しない。
          process.stderr.write(
            `[QQ:${this.name}] purgeSingleScopeOrphans rescue write failed, leaving ${doomed.length} session route(s) in place: ${sanitizeLogText(e instanceof Error ? e.message : String(e), 200)}\n`,
          );
          return;
        }
      }
      // Phase 2: perform the deletions exactly as before, one entry at a time. （フェーズ 2: 以前とまったく同じく、1 エントリずつ削除を実行する。）
      let singlePurged = 0;
      let userPurged = 0;
      for (const entry of doomed) {
        // Release the daemon-side session too: restoreSessions() already
        // re-attached it via bridge.loadSession, so without this the orphan
        // stays alive in the daemon until the process ends. removeSessionId
        // below only clears the router maps. Best-effort — a bridge without
        // discardSession (or a failed discard) must not break the purge.
        // No binding token: the orphan is no longer routed to, and purge
        // runs before any new route can reference it.
        // 日本語訳: デーモン側のセッションも解放する: restoreSessions() が既に bridge.loadSession で再接続しているので、これがないと
        // 孤立セッションはプロセス終了までデーモン内で生き続ける。下の removeSessionId はルーターのマップをクリアするだけ。
        // ベストエフォート — discardSession を持たないブリッジ（または破棄の失敗）がパージを壊してはならない。
        // バインディングトークンは不要: 孤立セッションはもうルーティングされず、パージは新しいルートが参照できるようになる前に走る。
        try {
          void this.bridge
            .discardSession?.(entry.sessionId)
            .catch(() => undefined);
        } catch {
          // Best-effort cleanup must not abort the purge. （ベストエフォートの後始末がパージを中断させてはならない。）
        }
        if (this.router.removeSessionId(entry.sessionId)) {
          if (entry.kind === 'single') singlePurged++;
          else userPurged++;
        }
      }
      // Report the two kinds separately: the user-scope branch deletes persisted
      // conversations that a reader may still want to recover, so it must not be
      // reported as single-scope housekeeping.
      // 日本語訳: 2 種類を別々に報告する: user スコープの分岐は、読み手がまだ回復したいかもしれない永続化された会話を
      // 削除するので、single スコープの後片付けとして報告してはならない。
      if (singlePurged > 0) {
        process.stderr.write(
          `[QQ:${this.name}] Purged ${singlePurged} orphaned single-scope session mapping(s)\n`,
        );
      }
      if (userPurged > 0) {
        process.stderr.write(
          `[QQ:${this.name}] Purged ${userPurged} orphaned user-scope session mapping(s)\n`,
        );
      }
    } catch (e) {
      process.stderr.write(
        `[QQ:${this.name}] purgeSingleScopeOrphans failed: ${sanitizeLogText(e instanceof Error ? e.message : String(e), 200)}\n`,
      );
    }
  }

  // ── ReplyMsgId helpers ────────────────────────────────────────
  // ── 返信先 msgId（ReplyMsgId）関連のヘルパー ──
  // 【補足】ここから下は「どの msg_id に返信するか」と「msg_id ごとの msg_seq カウンターをいつ捨ててよいか」の管理。
  // カウンターを早く捨てすぎると msg_seq が 1 に戻って QQ に重複扱いされ返信の末尾が消えるため、
  // 「まだ誰かが使っているか」の判定（isMsgSeqStillInUse）を 1 か所に集約している。

  /**
   * Resolve a session's reply anchor, returning both the raw entry and the
   * msgId only while the entry is still inside REPLY_MSG_ID_TTL_MS. Callers
   * that just need a usable anchor take `.msgId`; callers that must tell an
   * absent anchor from an expired one (the final-segment fallback logs the
   * expired case) branch on `.entry`. One site, so the freshness rule cannot
   * drift between the flush, cancelled-stash, completion and create paths.
   *
   * 日本語
   * セッションの返信アンカーを解決し、生のエントリと、エントリがまだ REPLY_MSG_ID_TTL_MS 以内の場合だけ msgId の両方を返す。
   * 使えるアンカーだけが必要な呼び出し元は `.msgId` を使い、アンカーがないのか失効したのかを区別する必要がある
   * 呼び出し元（最終セグメントのフォールバックは失効の場合にログを出す）は `.entry` で分岐する。1 か所にまとめているので、
   * フラッシュ・キャンセル済みスタッシュ・完了・作成の各経路で鮮度の規則が食い違うことはない。
   */
  private resolveSessionReplyAnchor(sessionId: string): {
    entry: { msgId: string; timestamp: number } | undefined;
    msgId: string | undefined;
  } {
    const entry = this.sessionReplyMsgId.get(sessionId);
    const fresh =
      entry !== undefined &&
      Date.now() - entry.timestamp < QQChannel.REPLY_MSG_ID_TTL_MS;
    return { entry, msgId: fresh ? entry.msgId : undefined };
  }

  /**
   * Release a session's reply anchor, cascading to msgSeqMap when the
   * anchored msgId is no longer referenced by any live session or by the
   * chat's current replyMsgId entry. Idempotent — safe to call on sessions
   * that never held an anchor. This is the single release path for
   * sessionReplyMsgId so every release point (flush completion, permanent
   * delivery failure, retry exhaustion, onResponseComplete, onSessionDied,
   * onPromptEnd, group removal) also cleans up msg_seq counters whose msgId
   * can never be used again — otherwise they accumulate forever in memory
   * and in the persisted QQ state.
   *
   * When expectedMsgId is given, the map entry is only removed if it still
   * points at that msgId. A deferred send chain may settle after the next
   * prompt on the same session has already overwritten the anchor with a new
   * msgId; releasing by sessionId alone would delete the *successor's* anchor
   * (the exact defect this parameter guards). The msgSeqMap cascade still
   * runs for expectedMsgId so the superseded turn's counter cannot orphan.
   *
   * 日本語
   * セッションの返信アンカーを解放し、アンカーしていた msgId が生きたセッションにもチャットの現在の replyMsgId エントリにも
   * 参照されなくなったら msgSeqMap まで連鎖的に削除する。冪等 — アンカーを持ったことのないセッションに呼んでも安全。
   * これは sessionReplyMsgId の唯一の解放経路なので、すべての解放地点（フラッシュ完了、恒久的な配信失敗、リトライ枯渇、
   * onResponseComplete、onSessionDied、onPromptEnd、グループ削除）は、msgId が二度と使われない msg_seq カウンターも
   * 掃除する — さもないとメモリ上と永続化された QQ 状態に永遠に溜まり続ける。
   *
   * expectedMsgId が与えられた場合、マップのエントリはまだその msgId を指しているときだけ削除される。延期された送信チェーンは、
   * 同じセッションの次のプロンプトがアンカーを新しい msgId で上書きした後に決着することがあり、sessionId だけで解放すると
   * *後続の*アンカーを消してしまう（このパラメータが防ぐまさにその欠陥）。msgSeqMap の連鎖削除は expectedMsgId に対して
   * 引き続き実行されるので、置き換えられたターンのカウンターが孤立することはない。
   */
  private releaseSessionReplyAnchor(
    sessionId: string,
    expectedMsgId?: string,
  ): void {
    const current = this.sessionReplyMsgId.get(sessionId);
    if (expectedMsgId === undefined) {
      // Caller has no identity expectation — preserve legacy behavior and
      // drop whatever anchor the session currently holds.
      // 日本語訳: 呼び出し元に同一性の期待値がない — 従来の動作を保ち、セッションが現在持っているアンカーを何であれ消す。
      this.sessionReplyMsgId.delete(sessionId);
    } else if (current !== undefined && current.msgId === expectedMsgId) {
      // Still this turn's anchor — safe to remove. （まだこのターンのアンカー — 削除して安全。）
      this.sessionReplyMsgId.delete(sessionId);
    }
    // Otherwise (expectedMsgId given but the current entry is missing or has
    // been overwritten by a successor turn) leave the map entry untouched —
    // it no longer belongs to this turn. The cascade below still runs for
    // expectedMsgId so this turn's msg_seq counter cannot orphan.
    // 日本語訳: それ以外（expectedMsgId が与えられたが、現在のエントリがないか後続ターンに上書きされている）はマップのエントリに
    // 触れない — それはもうこのターンのものではない。下の連鎖削除は expectedMsgId に対して引き続き実行されるので、
    // このターンの msg_seq カウンターが孤立することはない。
    const target = expectedMsgId ?? current?.msgId;
    if (target === undefined) return;
    // Derived reclamation: the predicate now covers every holder —
    // another session's anchor, the chat-level anchor that used to be scanned
    // inline here, a live stream entry, an in-flight send — so this one call
    // replaces the veto + scan + delete. Releasing while a holder remains
    // would drop the counter and the tail's sendMessage would resolve
    // nextSeq = 1 after the first flush's (msg-A,1); QQ dedupes on msg_id +
    // msg_seq and silently drops the tail.
    // 日本語訳: 導出による回収: 判定条件は今やすべての保持者 — 別セッションのアンカー、以前はここでインラインに走査していた
    // チャット単位のアンカー、生きたストリームエントリ、送信中の送信 — をカバーするので、この 1 回の呼び出しが
    // 拒否 + 走査 + 削除を置き換える。保持者が残っている間に解放するとカウンターが消え、末尾の sendMessage は最初の
    // フラッシュの (msg-A,1) の後に nextSeq = 1 を解決してしまう。QQ は msg_id + msg_seq で重複除外し、末尾を黙って捨てる。
    this.reclaimMsgSeq(target);
  }

  /**
   * Whether a msgId's msg_seq counter is still needed: another session is
   * anchored to it, the chat-level replyMsgId entry still points at it, a
   * streamState entry holds it with a pending residual or an in-flight flush,
   * an anchored send under it is in flight (including the entry-less sends
   * flushingSessions cannot see), or the replyContextByMessageId routing map
   * still names it. The single predicate for every msgSeqMap reclamation site,
   * so the release veto and the TTL/teardown reclaimers cannot disagree and
   * drop a counter under a live send. It errs toward retaining: a counter that
   * survives too long only makes a later send under the same msgId start at a
   * higher msg_seq, which QQ accepts, while reclaiming it early loses the tail
   * (QQ dedupes on msg_id + msg_seq).
   *
   * 日本語
   * msgId の msg_seq カウンターがまだ必要か: 別のセッションがそれにアンカーしている、チャット単位の replyMsgId エントリが
   * まだそれを指している、streamState エントリが保留中の残余か送信中のフラッシュとともにそれを持っている、それに対する
   * アンカー付き送信が送信中（flushingSessions から見えないエントリなしの送信を含む）、または replyContextByMessageId の
   * ルーティングマップがまだそれを示している。すべての msgSeqMap 回収箇所で使う唯一の判定条件なので、解放の拒否と
   * TTL/破棄時の回収処理の判断が食い違って、生きた送信の下でカウンターを消すことはない。判定は保持寄りに倒す:
   * 長生きしすぎたカウンターは、同じ msgId での後の送信がより大きな msg_seq から始まるだけで QQ はそれを受け付けるが、
   * 早く回収すると末尾が失われる（QQ は msg_id + msg_seq で重複除外する）。
   */
  private isMsgSeqStillInUse(msgId: string): boolean {
    if (this.isMsgIdAnchoredBySession(msgId)) return true;
    // Chat-level anchor: this scan used to live inline in
    // releaseSessionReplyAnchor only, so the TTL/teardown reclaimers could
    // drop a counter the chat entry still named. Folding it in gives every
    // site the same holder set.
    // 日本語訳: チャット単位のアンカー: この走査は以前は releaseSessionReplyAnchor の中にだけインラインで書かれていたので、
    // TTL/破棄時の回収処理がチャットのエントリがまだ指しているカウンターを消すことがあった。ここに畳み込むことで、
    // すべての箇所が同じ保持者の集合を使う。
    for (const [, entry] of this.replyMsgId) {
      if (entry.msgId === msgId) return true;
    }
    for (const [sid, s] of this.streamState) {
      if (
        s.msgId === msgId &&
        (s.buffer || s.timer || this.flushingSessions.has(sid))
      )
        return true;
    }
    if ((this.inFlightMsgSeqSends.get(msgId) ?? 0) > 0) return true;
    // Routing map: replyContextByMessageId is the structure a send
    // actually resolves its outgoing msg_id from (sendResponseMessage,
    // sendMessageWithReplyContext, handleInbound), so a counter it still names
    // is still reachable by a send even when no anchor/stream/in-flight holder
    // remains. Plain presence, not a TTL check: this predicate must err toward
    // retaining, and it cannot leak — the sweep's first loop already evicts
    // expired entries through deleteReplyContext before the orphan pass runs.
    // 日本語訳: ルーティングマップ: replyContextByMessageId は、送信が実際に送出する msg_id を解決する構造
    // （sendResponseMessage、sendMessageWithReplyContext、handleInbound）なので、それがまだ示しているカウンターは、
    // アンカー/ストリーム/送信中の保持者が残っていなくても送信から到達可能。TTL 確認ではなく単純な存在確認: この判定は
    // 保持寄りに倒すべきで、漏れることもない — 掃除の最初のループが、孤立チェックの前に deleteReplyContext で期限切れの
    // エントリを既に追い出しているため。
    return this.replyContextByMessageId.has(msgId);
  }

  /**
   * Drop a msgId's msg_seq counter once no holder remains. Derived,
   * not decided per call site: a release site that vetoes reclamation while a
   * holder still exists never gets a second chance once that holder later
   * disappears, so every site routes through isMsgSeqStillInUse and the sweep
   * re-checks the counter map itself. Returns whether the counter was dropped;
   * the drop is persisted so a cold restart cannot resurrect it.
   *
   * 日本語
   * 保持者がいなくなったら msgId の msg_seq カウンターを捨てる。呼び出し箇所ごとに判断するのではなく導出する:
   * 保持者がまだいる間に回収を拒否した解放箇所は、後でその保持者がいなくなっても二度目の機会がないので、すべての箇所は
   * isMsgSeqStillInUse を通り、掃除処理はカウンターのマップ自体を再確認する。カウンターを捨てたかどうかを返す。
   * 削除は永続化されるので、コールドリスタートで復活することはない。
   */
  private reclaimMsgSeq(msgId: string): boolean {
    if (this.isMsgSeqStillInUse(msgId)) return false;
    if (!this.msgSeqMap.delete(msgId)) return false;
    this.saveQQState();
    return true;
  }

  /**
   * Safety net that reclaims a msg_seq counter once its last holder is gone:
   * the iteration domain is the counter map itself, so a
   * counter whose only *naming* entry (session anchor, chat anchor,
   * replyContextByMessageId routing entry, stream entry) was already deleted
   * is still visited. It cannot make orphaning impossible — a counter can
   * outlive its last holder between two 60s ticks — but it guarantees the
   * counter is dropped on the next tick instead of leaking forever. Deleting
   * from a Map while iterating its keys is safe. Returns whether anything was
   * reclaimed.
   *
   * 日本語
   * 最後の保持者がいなくなった msg_seq カウンターを回収する安全網: 反復対象はカウンターのマップ自体なので、
   * それを*示していた*唯一のエントリ（セッションのアンカー、チャットのアンカー、replyContextByMessageId のルーティング
   * エントリ、ストリームエントリ）が既に削除されたカウンターも訪問される。孤立を不可能にはできない — カウンターは 60 秒の
   * 2 回のティックの間、最後の保持者より長生きし得る — が、永遠に漏れるのではなく次のティックで捨てられることを保証する。
   * Map のキーを反復中にそこから削除するのは安全（JavaScript の Map の仕様）。何か回収したかどうかを返す。
   */
  private reclaimOrphanMsgSeqCounters(): boolean {
    let reclaimed = false;
    for (const msgId of this.msgSeqMap.keys()) {
      if (this.reclaimMsgSeq(msgId)) reclaimed = true;
    }
    return reclaimed;
  }

  /** Mark an anchored send under msgId in flight for the release guard. （解放ガードのために、msgId でのアンカー付き送信を送信中として登録する（参照カウントを増やす）。） */
  private beginMsgSeqSend(msgId: string): void {
    this.inFlightMsgSeqSends.set(
      msgId,
      (this.inFlightMsgSeqSends.get(msgId) ?? 0) + 1,
    );
  }

  /** Clear the matching beginMsgSeqSend once the send has settled. （送信が決着したら、対応する beginMsgSeqSend の登録を外す（参照カウントを減らす）。） */
  private endMsgSeqSend(msgId: string): void {
    const remaining = (this.inFlightMsgSeqSends.get(msgId) ?? 1) - 1;
    if (remaining > 0) this.inFlightMsgSeqSends.set(msgId, remaining);
    else this.inFlightMsgSeqSends.delete(msgId);
  }

  /** Whether any live session is still anchored to this msgId. （まだこの msgId にアンカーしている生きたセッションがあるか。） */
  private isMsgIdAnchoredBySession(msgId: string): boolean {
    // for...of instead of [...values()].some(...) — this is called inside
    // cleanupExpiredReplyMsgIds' interval loop, so avoid allocating an array
    // on every call.
    // 日本語訳: [...values()].some(...) ではなく for...of を使う — これは cleanupExpiredReplyMsgIds のインターバル処理の
    // ループ内で呼ばれるので、呼び出しごとに配列を確保するのを避ける。
    for (const a of this.sessionReplyMsgId.values()) {
      if (a.msgId === msgId) return true;
    }
    return false;
  }

  /**
   * Set replyMsgId for a chat, replacing any previous entry. The previous
   * msgId's msg_seq counter is deliberately NOT dropped here (see the NOTE
   * below): it is left to the TTL sweep, which reclaims it only once no
   * holder remains.
   *
   * 日本語
   * チャットの replyMsgId を設定し、以前のエントリを置き換える。以前の msgId の msg_seq カウンターはここでは意図的に
   * 捨てない（下の NOTE 参照）: TTL の掃除に任せ、保持者がいなくなってから回収する。
   */
  private setReplyMsgId(chatId: string, msgId: string): void {
    const timestamp = Date.now();
    // NOTE: main's #10145 (session-aware delivery) deliberately does NOT drop
    // the previous msgId's msg_seq counter here; counters are reclaimed by TTL
    // through deleteReplyContext / startReplyMsgIdCleanup. PR #8241's eager,
    // session-guarded delete is therefore not applied: main's TTL path (now
    // itself guarded by isMsgIdAnchoredBySession) supersedes it.
    // 日本語訳: 注意: main の #10145（セッションを意識した配信）は、ここで以前の msgId の msg_seq カウンターを意図的に捨てない。
    // カウンターは deleteReplyContext / startReplyMsgIdCleanup を通じて TTL で回収される。よって PR #8241 の即時の
    // （セッションでガードされた）削除は適用しない: main の TTL 経路（今やそれ自体が isMsgIdAnchoredBySession でガードされている）
    // がそれに取って代わる。
    this.replyMsgId.set(chatId, { msgId, timestamp });
    this.replyContextByMessageId.set(msgId, { chatId, msgId, timestamp });
    this.saveQQState();
  }

  /**
   * Track an inbound message for the moderation tools. Kept in memory only:
   * the ring does not survive a restart, so member-targeted recall only
   * reaches messages received since the process started.
   *
   * 日本語
   * モデレーションツールのために受信メッセージを記録する。メモリ上にだけ保持する: リングは再起動を生き延びないので、
   * メンバー指定の撤回は、プロセス開始以降に受信したメッセージにしか届かない。
   */
  private recordRecentInbound(
    chatId: string,
    senderId: string | undefined,
    messageId: string,
  ): void {
    // Nothing can resolve a member's message when the tools are off or the
    // window is 0, so do not spend memory recording one.
    // 日本語訳: ツールがオフかウィンドウが 0 のときは、メンバーのメッセージを解決できるものがないので、記録にメモリを使わない。
    const window = this.moderationRecallWindowMs;
    if (this.qqConfig.moderationTools !== true || window === 0) return;
    if (!senderId || !messageId) return;
    const prior = this.recentInbound.get(chatId) ?? [];
    // First write wins for one message id. The same platform id is redelivered
    // on reconnect replay and arrives twice when a message is both
    // GROUP_AT_MESSAGE_CREATE and GROUP_MESSAGE_CREATE; re-stamping it would
    // make an older message outrank a newer one and extend its lifetime.
    // 日本語訳: 1 つのメッセージ id については最初の書き込みが勝つ。同じプラットフォーム id は再接続時のリプレイで再配信されるし、
    // GROUP_AT_MESSAGE_CREATE と GROUP_MESSAGE_CREATE の両方であるメッセージは 2 回届く。時刻を付け直すと、古いメッセージが
    // 新しいものより上位になり、寿命も延びてしまう。
    if (prior.some((entry) => entry.messageId === messageId)) return;
    const now = Date.now();
    const entries =
      window > 0 ? prior.filter((entry) => now - entry.at < window) : prior;
    entries.push({ messageId, senderId, at: now });
    if (entries.length > QQChannel.MAX_RECENT_INBOUND) {
      entries.splice(0, entries.length - QQChannel.MAX_RECENT_INBOUND);
    }
    this.recentInbound.set(chatId, entries);
    if (this.recentInbound.size > QQChannel.MAX_RECENT_INBOUND_CHATS) {
      this.sweepRecentInbound(now);
    }
  }

  /**
   * Drop one recalled message from the ring so the next member-targeted recall
   * resolves the previous message instead of re-targeting the destroyed one.
   * Splices in place: `recentMemberMessage`'s backward scan relies on the ring
   * staying ascending by `at`.
   *
   * 日本語
   * 撤回したメッセージ 1 件をリングから取り除き、次のメンバー指定の撤回が、破棄済みのものを再び狙うのではなく
   * 1 つ前のメッセージに解決されるようにする。その場で splice する: `recentMemberMessage` の後ろからの走査は、
   * リングが `at` の昇順のままであることに依存している。
   */
  private dropRecentMessage(chatId: string, messageId: string): void {
    const entries = this.recentInbound.get(chatId);
    if (!entries) return;
    const index = entries.findIndex((entry) => entry.messageId === messageId);
    if (index === -1) return;
    entries.splice(index, 1);
    if (entries.length === 0) this.recentInbound.delete(chatId);
  }

  /** Keep the ring's chat keys bounded: stale chats first, then LRU. （リングのチャットキー数を上限内に保つ: まず古いチャットを、次に LRU（最も長く使われていないもの）を消す。） */
  private sweepRecentInbound(now: number): void {
    const window = this.moderationRecallWindowMs;
    if (window > 0) {
      for (const [chatId, entries] of this.recentInbound) {
        if (entries.every((entry) => now - entry.at >= window)) {
          this.recentInbound.delete(chatId);
        }
      }
    }
    while (this.recentInbound.size > QQChannel.MAX_RECENT_INBOUND_CHATS) {
      let oldestChat: string | undefined;
      let oldestAt = Infinity;
      for (const [chatId, entries] of this.recentInbound) {
        const last = entries[entries.length - 1]?.at ?? 0;
        if (last < oldestAt) {
          oldestAt = last;
          oldestChat = chatId;
        }
      }
      if (oldestChat === undefined) return;
      this.recentInbound.delete(oldestChat);
    }
  }

  /** Newest tracked message id from `senderId` in `chatId`. （`chatId` で `senderId` が送った、記録済みの最新メッセージ id。） */
  // 【補足】リングは時刻の昇順なので末尾から走査し、ウィンドウ外の古いエントリに達したら打ち切る。
  private recentMemberMessage(
    chatId: string,
    senderId: string,
  ): string | undefined {
    const now = Date.now();
    const window = this.moderationRecallWindowMs;
    const entries = this.recentInbound.get(chatId) ?? [];
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]!;
      if (window > 0 && now - entry.at >= window) break;
      if (entry.senderId === senderId) return entry.messageId;
    }
    return undefined;
  }

  /**
   * The chat a tool call may touch, resolved from the turn in progress. Under a
   * shared `sessionScope` one session serves every group and DM, and the router
   * target frozen at session creation is whichever chat happened to create it —
   * using it would recall a message, or hand a file, to a chat nobody asked
   * about. ChannelBase calls `onPromptStart` for every turn with that turn's
   * envelope chat, which is the only chat the turn is about.
   *
   * 日本語
   * ツール呼び出しが操作してよいチャットを、進行中のターンから解決する。共有の `sessionScope` では 1 つのセッションが
   * すべてのグループと DM を担当し、セッション作成時に固定されたルーターのターゲットはたまたまそれを作ったチャットにすぎない —
   * それを使うと、誰も頼んでいないチャットのメッセージを撤回したり、そこへファイルを渡したりしてしまう。ChannelBase は
   * すべてのターンでそのターンのエンベロープのチャットを渡して `onPromptStart` を呼ぶので、それがそのターンが扱う唯一のチャット。
   */
  private resolveTurnChat(
    sessionId: string,
  ): { chatId: string; isGroup: boolean } | undefined {
    const turn = this.sessionTurnChat.get(sessionId);
    if (turn) return turn;
    // No turn in progress. A per-chat scope still maps the session to one
    // chat, so its routed target is that chat — keep the channel-name guard so
    // this instance's token cannot act on another channel's chat when several
    // channels share one router. 'single' maps every chat onto one session, so
    // its frozen target cannot say which chat this is: fail closed.
    // 日本語訳: 進行中のターンがない。チャット単位のスコープならセッションは 1 つのチャットに対応するので、ルーティング先が
    // そのチャット — チャネル名のガードは残し、複数のチャネルが 1 つのルーターを共有する場合に、このインスタンスのトークンが
    // 他のチャネルのチャットを操作できないようにする。'single' はすべてのチャットを 1 つのセッションに対応させるので、固定された
    // ターゲットからはどのチャットか分からない: 安全側に倒す（undefined を返す）。
    if (this.config.sessionScope === 'single') return undefined;
    const target = this.router.getTarget(sessionId);
    if (!target || target.channelName !== this.name) return undefined;
    return { chatId: target.chatId, isGroup: target.isGroup === true };
  }

  /**
   * Expose the QQ group-management surface to the agent as client MCP tools.
   * Opt-in: a no-op unless the channel sets moderationTools: true, and also a
   * no-op when the bridge has no client MCP tool support. Tools are owned by
   * this channel instance: one bridge can serve several channels, and the
   * owner is what keeps each channel's sessions on their own credentials.
   *
   * 日本語
   * QQ のグループ管理機能を、クライアント MCP ツールとしてエージェントに公開する。オプトイン: チャネルが
   * moderationTools: true を設定しない限り何もせず、ブリッジがクライアント MCP ツールに対応していない場合も何もしない。
   * ツールはこのチャネルインスタンスが所有する: 1 つのブリッジが複数のチャネルを担当することがあり、所有者が各チャネルの
   * セッションをそれぞれ自分の認証情報に留める。
   * 【補足】実際のツール定義（撤回・ミュート等）は ./moderation-tools.ts の buildModerationTools。ここでは
   * チャネル固有の処理（チャット解決、受信履歴の参照、API 呼び出し）をコールバックとして注入している（依存性注入）。
   * `.bind(this.bridge)` はメソッドを取り出しても this がブリッジを指すようにするため。
   */
  private registerModerationTools(): void {
    if (this.qqConfig.moderationTools !== true) return;
    const register = this.bridge.registerChannelTool?.bind(this.bridge);
    if (!register) return;
    for (const tool of buildModerationTools({
      resolveChat: (sessionId) => this.resolveTurnChat(sessionId),
      memberRecallDisabled: this.moderationRecallWindowMs === 0,
      currentSenderId: (sessionId) => this.getResponseSenderId(sessionId),
      recentMemberMessage: (chatId, senderId) =>
        this.recentMemberMessage(chatId, senderId),
      dropRecentMessage: (chatId, messageId) =>
        this.dropRecentMessage(chatId, messageId),
      request: (input) => this.requestModerationApi(input),
      log: (message) =>
        process.stderr.write(
          `[QQ:${this.name}] ${sanitizeLogText(message, 200)}\n`,
        ),
    })) {
      register({ ...tool, owner: this.name });
    }
  }

  /**
   * Expose the outbound media tools to the agent as client MCP tools. Opt-in:
   * a no-op unless the channel sets fileTools: true, because the tools let the
   * model hand a local file to the platform under the bot's own identity.
   *
   * 日本語
   * 送信用のメディアツールを、クライアント MCP ツールとしてエージェントに公開する。オプトイン: チャネルが
   * fileTools: true を設定しない限り何もしない。このツールはモデルがローカルファイルを Bot 自身の名義で
   * プラットフォームに渡せるようにするため。
   * 【補足】ツール定義は ./file-tools.ts の buildFileTools。実際のアップロード・送信は下の sendQQMedia。
   */
  private registerFileTools(): void {
    if (this.qqConfig.fileTools !== true) return;
    const register = this.bridge.registerChannelTool?.bind(this.bridge);
    if (!register) return;
    for (const tool of buildFileTools({
      // The turn's chat, not the router target: under a shared `sessionScope`
      // the routed target is whichever chat created the session, so using it
      // would upload and deliver the file into a chat the caller never asked
      // about. Same resolver as the moderation tools, which fails closed for a
      // 'single' session outside a turn.
      // 日本語訳: ルーターのターゲットではなくターンのチャット: 共有の `sessionScope` ではルーティング先はセッションを作った
      // チャットなので、それを使うと呼び出し元が頼んでいないチャットにファイルをアップロード・配信してしまう。モデレーション
      // ツールと同じ解決処理で、ターン外の 'single' セッションでは安全側に倒す。
      resolveChat: (sessionId) => {
        const chat = this.resolveTurnChat(sessionId);
        return chat === undefined ? undefined : { chatId: chat.chatId };
      },
      sessionCwd: (sessionId) => this.router.getSessionCwd(sessionId),
      sendMedia: (input) => this.sendQQMedia(input),
      log: (message) => process.stderr.write(`[QQ:${this.name}] ${message}\n`),
    })) {
      register({ ...tool, owner: this.name });
    }
  }

  /**
   * Upload local bytes and deliver them as a QQ media message, sharing the text
   * path's route, reply anchor, active-message guard and msg_seq bookkeeping.
   *
   * There is deliberately no text fallback: media that cannot be sent is
   * reported to the model, because replacing it with a text message would read
   * as success while the user never got it. The only retry is the same media
   * message re-sent as an active one (no msg_id/msg_seq) when the anchored
   * attempt is rejected.
   *
   * 日本語
   * ローカルのバイト列をアップロードし、QQ のメディアメッセージとして配信する。テキスト経路のルート、返信アンカー、
   * 能動メッセージのガード、msg_seq の管理を共有する。
   *
   * 意図的にテキストへのフォールバックはない: 送れなかったメディアはモデルに報告する。テキストメッセージで置き換えると、
   * ユーザーは受け取っていないのに成功のように読めてしまうため。唯一のリトライは、アンカー付きの試行が拒否されたときに
   * 同じメディアメッセージを能動送信（msg_id/msg_seq なし）として再送すること。
   * 【補足】処理の流れ: ルート解決 → アンカー確認（能動送信不可なら拒否）→ uploadQQRichMedia でアップロードし file_info 取得
   * → アンカーを再解決 → msg_type: 7（リッチメディア）で送信 → 失敗時は条件付きで msg_seq を巻き戻し、必要なら能動送信で再試行。
   * 戻り値 `{ ok: true } | { ok: false; message }` はモデルへのツール結果になる。
   */
  private async sendQQMedia(input: {
    sessionId: string;
    chatId: string;
    kind: QQMediaKind;
    fileName: string;
    bytes: Buffer;
  }): Promise<{ ok: true } | { ok: false; message: string }> {
    const { sessionId, chatId, kind, fileName, bytes } = input;
    const toolName = QQ_MEDIA_TOOL_NAMES[kind];
    const route = await this.resolveRoute(chatId);
    if ('block' in route) {
      return {
        ok: false,
        message: `${toolName}: the message route is not usable right now (${route.block}).`,
      };
    }
    // The same per-session anchor the streaming sends use, so the media lands in
    // this turn's reply chain instead of starting a new one. Read before the
    // upload only for this cheap refusal: the anchor is re-resolved after it.
    // 日本語訳: ストリーミング送信が使うのと同じセッション単位のアンカーを使い、メディアが新しい返信チェーンを始めるのではなく
    // このターンの返信チェーンに入るようにする。アップロード前に読むのはこの安価な拒否判定のためだけ: アンカーはアップロード後に
    // 再解決する。
    const initial = this.resolveSessionReplyAnchor(sessionId);
    if (!initial.msgId && this.groupActiveMsgEnabled.get(chatId) === false) {
      return {
        ok: false,
        message: `${toolName}: active messages are disabled for this chat and this turn has no open reply window, so the media cannot be sent.`,
      };
    }
    const scope: QQRichMediaScope =
      this.chatTypeFor(chatId) === 'group' ? 'groups' : 'users';

    let fileInfo: string;
    try {
      const uploaded = await uploadQQRichMedia({
        base: route.base,
        accessToken: this.accessToken,
        scope,
        chatId,
        fileName,
        bytes,
        fileType: QQ_FILE_TYPE[kind],
      });
      fileInfo = uploaded.fileInfo;
    } catch (error) {
      const message = describeUploadFailure(error, toolName);
      process.stderr.write(
        `[QQ:${this.name}] ${toolName} upload failed: ${sanitizeLogText(message, 200)}\n`,
      );
      return { ok: false, message };
    }

    // Re-resolve after the upload: a multi-part upload can outlive
    // REPLY_MSG_ID_TTL_MS, and the TTL sweep then drops both the session anchor
    // and its msg_seq counter. Sending the pre-upload msgId would restart the
    // counter at 1 — a (msg_id, msg_seq) pair the streaming text already used,
    // which QQ dedupes silently while this path reports success. The fresh
    // anchor is also what lets the documented "reply window closed, send
    // actively" fallback happen instead of posting into a dead chain.
    // 日本語訳: アップロード後に再解決する: 分割アップロードは REPLY_MSG_ID_TTL_MS より長くかかることがあり、その場合 TTL の掃除が
    // セッションのアンカーと msg_seq カウンターの両方を消す。アップロード前の msgId で送るとカウンターが 1 から再開する —
    // ストリーミングのテキストが既に使った (msg_id, msg_seq) の組で、QQ はこの経路が成功を報告している間に黙って重複除外する。
    // 新しいアンカーは、ドキュメントに書かれた「返信ウィンドウが閉じたら能動送信する」フォールバックを、死んだチェーンへの
    // 投稿の代わりに実現するものでもある。
    const { msgId } = this.resolveSessionReplyAnchor(sessionId);
    if (!msgId && this.groupActiveMsgEnabled.get(chatId) === false) {
      return {
        ok: false,
        message: `${toolName}: the reply window closed during the upload and active messages are disabled for this chat, so the media cannot be sent.`,
      };
    }

    let seq = 0;
    // The rollback runs at most once: a second one could restore a counter a
    // concurrent send under the same msgId has since advanced, which would
    // replay a (msg_id, msg_seq) pair QQ silently dedupes.
    // 日本語訳: 巻き戻しは最大 1 回: 2 回目は、同じ msgId での並行送信がその後進めたカウンターを戻してしまうことがあり、
    // QQ が黙って重複除外する (msg_id, msg_seq) の組を再送することになる。
    let rolledBack = false;
    if (msgId) {
      seq = (this.msgSeqMap.get(msgId) ?? 0) + 1;
      this.msgSeqMap.set(msgId, seq);
      this.beginMsgSeqSend(msgId);
    }
    try {
      // 【補足】msg_type: 7 はリッチメディア（アップロード済みの file_info を参照して送る）。
      const body: Record<string, unknown> = {
        msg_type: 7,
        media: { file_info: fileInfo },
      };
      if (msgId) {
        body['msg_id'] = msgId;
        body['msg_seq'] = seq;
      }
      const resp = await sendQQMessage(
        route.base,
        route.path,
        this.accessToken,
        body,
      );
      const errorBody = await resp.text().catch(() => '');
      if (resp.ok) {
        if (msgId) this.saveQQState();
        return { ok: true };
      }
      if (msgId) {
        // Conditional rollback, as in the text path: a concurrent send under
        // the same msgId may have advanced the counter past ours, and
        // restoring would forget the seq that send accepted.
        // 日本語訳: テキスト経路と同様の条件付き巻き戻し: 同じ msgId での並行送信が自分の値よりカウンターを進めているかもしれず、
        // 戻すとその送信が受理された seq を忘れてしまう。
        if (this.msgSeqMap.get(msgId) === seq) {
          this.msgSeqMap.set(msgId, seq - 1);
        }
        rolledBack = true;
        this.saveQQState();
      }
      process.stderr.write(
        `[QQ:${this.name}] ${toolName} send failed (HTTP ${resp.status}: ${sanitizeLogText(errorBody, 200)})\n`,
      );
      // 429 is rate limiting rather than a closed reply window, so retrying
      // without the anchor would only double the pressure — the same reason
      // the text path bails instead of falling back. Without an anchor this
      // send already was the active one, so there is nothing to fall back to.
      // 304080 means the uploaded handle expired: re-sending the same
      // file_info would fail again, and the message below already tells the
      // model to call again, which re-uploads.
      // 日本語訳: 429 は返信ウィンドウが閉じたのではなくレート制限なので、アンカーなしで再試行しても負荷を倍にするだけ —
      // テキスト経路がフォールバックせずに諦めるのと同じ理由。アンカーがなければこの送信は既に能動送信だったので、
      // フォールバック先はない。304080 はアップロードしたハンドルが失効したことを意味する: 同じ file_info を再送しても再び失敗し、
      // 下のメッセージは既にモデルに再度呼ぶよう伝えている（そうすれば再アップロードされる）。
      if (
        resp.status === 429 ||
        !msgId ||
        parseQQErrorCode(errorBody) === 304080
      ) {
        // The code is read from the whole body: a truncated copy can cut the
        // JSON and lose the error code the message is chosen from.
        // 日本語訳: コードはボディ全体から読む: 切り詰めた複製では JSON が切れて、メッセージを選ぶ元のエラーコードが失われ得る。
        return {
          ok: false,
          message: describeMediaSendFailure(resp.status, errorBody, toolName),
        };
      }
      // The anchored (passive) send was rejected. Mirror the text path's
      // active retry: the same media body without msg_id/msg_seq is an active
      // message, which outlives the reply window but needs the chat to accept
      // active messages.
      // 日本語訳: アンカー付き（受動）送信が拒否された。テキスト経路の能動リトライと同じく、msg_id/msg_seq なしの同じメディアの
      // ボディは能動メッセージになる。返信ウィンドウより長く使えるが、チャットが能動メッセージを受け付ける必要がある。
      if (this.groupActiveMsgEnabled.get(chatId) === false) {
        return {
          ok: false,
          message: `${toolName}: the anchored send was rejected (HTTP ${resp.status}) and active messages are disabled for this chat, so the media cannot be sent.`,
        };
      }
      const activeResp = await sendQQMessage(
        route.base,
        route.path,
        this.accessToken,
        { msg_type: 7, media: { file_info: fileInfo } },
      );
      const activeErrorBody = await activeResp.text().catch(() => '');
      if (activeResp.ok) {
        process.stderr.write(
          `[QQ:${this.name}] ${toolName} active retry succeeded for ${sanitizeLogText(chatId, 64)}\n`,
        );
        this.saveQQState();
        return { ok: true };
      }
      process.stderr.write(
        `[QQ:${this.name}] ${toolName} active retry failed (HTTP ${activeResp.status}: ${sanitizeLogText(activeErrorBody, 200)})\n`,
      );
      return {
        ok: false,
        message: describeMediaSendFailure(
          activeResp.status,
          activeErrorBody,
          toolName,
        ),
      };
    } catch (error) {
      if (msgId && !rolledBack) {
        if (this.msgSeqMap.get(msgId) === seq) {
          this.msgSeqMap.set(msgId, seq - 1);
        }
        this.saveQQState();
      }
      const message = `${toolName}: the platform call did not complete (${sanitizeLogText(error instanceof Error ? error.message : String(error), 120)}).`;
      process.stderr.write(`[QQ:${this.name}] ${message}\n`);
      return { ok: false, message };
    } finally {
      if (msgId) this.endMsgSeqSend(msgId);
    }
  }

  /** Single REST entry point for the moderation tools. （モデレーションツール用の唯一の REST 呼び出し口。） */
  // 【補足】トークンの更新、API 呼び出し、エラー応答（code / err_code / message）の正規化を行い、
  // ModerationApiResult（./moderation-tools.ts で定義）として返す。例外は投げず ok: false で表す。
  private async requestModerationApi(input: {
    method: QQApiMethod;
    path: string;
    body?: Record<string, unknown>;
  }): Promise<ModerationApiResult> {
    if (this.disposed) {
      return { ok: false, status: 0, message: 'channel disposed' };
    }
    if (!this.accessToken || Date.now() >= this.tokenExpiresAt) {
      try {
        await this.fetchToken();
      } catch (error) {
        return {
          ok: false,
          status: 0,
          message: `token refresh failed: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }
    if (!this.accessToken) {
      return { ok: false, status: 0, message: 'no QQ access token' };
    }
    try {
      const response = await requestQQApi(
        getApiBase(Boolean(this.qqConfig.sandbox)),
        input.method,
        input.path,
        this.accessToken,
        input.body,
      );
      const text = await response.text().catch(() => '');
      let data: unknown;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = text;
        }
      }
      if (!response.ok) {
        const record = (
          typeof data === 'object' && data !== null ? data : {}
        ) as Record<string, unknown>;
        const rawCode = record['code'] ?? record['err_code'];
        const code = typeof rawCode === 'number' ? rawCode : undefined;
        const message =
          typeof record['message'] === 'string' && record['message']
            ? record['message']
            : text || `HTTP ${response.status}`;
        return {
          ok: false,
          status: response.status,
          ...(code === undefined ? {} : { code }),
          message,
        };
      }
      return { ok: true, status: response.status, data };
    } catch (error) {
      return {
        ok: false,
        status: 0,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // 【補足】返信文脈 1 件を削除する（TTL 切れ時や送信時の期限切れ検出で呼ばれる）。逆引きマップとチャット単位の
  // エントリを消してから、msg_seq カウンターの回収を試みる。
  private deleteReplyContext(context: QQReplyContext): void {
    this.replyContextByMessageId.delete(context.msgId);
    // Drop the chat-level naming entry BEFORE the reclaim: while it is still
    // present it is itself a holder, so reclaiming first would always veto and
    // the counter would linger until the next 60s tick.
    // 日本語訳: 回収の*前*にチャット単位の名前付けエントリを消す: それが残っている間はそれ自体が保持者なので、先に回収すると
    // 必ず拒否され、カウンターは次の 60 秒のティックまで残ってしまう。
    if (this.replyMsgId.get(context.chatId)?.msgId === context.msgId) {
      this.replyMsgId.delete(context.chatId);
    }
    // A streaming reply anchored to this msgId may still be in flight
    // (per-session msgId, PR #8241): reclaimMsgSeq keeps its msg_seq counter
    // alive while any remaining holder still needs it — a session anchor, the
    // chat-level anchor, a buffered or in-flight stream entry, an anchored send
    // in flight, or the replyContextByMessageId routing entry (the full set
    // lives in isMsgSeqStillInUse).
    // 日本語訳: この msgId にアンカーしたストリーミング返信がまだ送信中かもしれない（セッション単位の msgId、PR #8241）:
    // reclaimMsgSeq は、残っている保持者 — セッションのアンカー、チャット単位のアンカー、バッファ中または送信中のストリーム
    // エントリ、送信中のアンカー付き送信、replyContextByMessageId のルーティングエントリ（完全な集合は isMsgSeqStillInUse にある）—
    // のいずれかがまだ必要とする間は msg_seq カウンターを残す。
    this.reclaimMsgSeq(context.msgId);
  }

  /**
   * Start periodic cleanup of expired replyMsgId entries.
   * Evicts entries older than 5 minutes every 60 seconds, and cascades
   * to msgSeqMap.
   *
   * 日本語
   * 期限切れの replyMsgId エントリの定期的な掃除を開始する。
   * 60 秒ごとに 5 分より古いエントリを追い出し、msgSeqMap まで連鎖させる。
   * 【補足】connect() の成功時に呼ばれ、disconnect() で stopReplyMsgIdCleanup により止められる。
   * setInterval は Java の ScheduledExecutorService.scheduleAtFixedRate に相当する。
   */
  private startReplyMsgIdCleanup(): void {
    this.stopReplyMsgIdCleanup();
    this.replyMsgIdCleanupTimer = setInterval(() => {
      const cutoff = Date.now() - QQChannel.REPLY_MSG_ID_TTL_MS;
      let dirty = false;
      // Whether any of the tick's steps reclaimed a counter, so the explicit
      // save below only runs for a tick that evicted entries without dropping
      // one (reclaimMsgSeq persists internally).
      // 日本語訳: このティックのどれかのステップがカウンターを回収したか。下の明示的な保存は、エントリを追い出したが
      // カウンターを 1 つも消さなかったティックでだけ実行される（reclaimMsgSeq は内部で永続化する）。
      let reclaimed = false;
      for (const context of this.replyContextByMessageId.values()) {
        if (context.timestamp < cutoff) {
          this.deleteReplyContext(context);
          dirty = true;
        }
      }
      for (const [chatId, entry] of this.replyMsgId) {
        if (entry.timestamp < cutoff) {
          // Drop the naming entry BEFORE the reclaim, like deleteReplyContext:
          // while it is still present it is itself a holder, so reclaiming
          // first would always veto. A still-live holder (session anchor,
          // stream entry, in-flight send, routing map) vetoes as before.
          // Pre-reorder, that first call was a self-vetoed no-op and this
          // tick's orphan pass below reclaimed the counter anyway, so the
          // ordering has no observable difference (accepted zero coverage).
          // 日本語訳: deleteReplyContext と同様に、回収の*前*に名前付けエントリを消す: それが残っている間はそれ自体が
          // 保持者なので、先に回収すると必ず拒否される。まだ生きている保持者（セッションのアンカー、ストリームエントリ、
          // 送信中の送信、ルーティングマップ）は従来どおり拒否する。並べ替える前は、その最初の呼び出しは自己拒否で何もせず、
          // このティックの下の孤立パスが結局カウンターを回収していたので、順序による観測可能な違いはない
          // （カバレッジがゼロであることは許容済み）。
          this.replyMsgId.delete(chatId);
          if (this.reclaimMsgSeq(entry.msgId)) reclaimed = true;
          dirty = true;
        }
      }
      // TTL safety net for orphaned per-session anchors: every release path
      // cleans its own entry, but any missed release would otherwise leak
      // the anchor (and its msgSeqMap counter) forever. Passing the entry's
      // own msgId as the identity expectation always matches, so the anchor
      // entry IS deleted here even when a live stream still holds it; the
      // veto lives in reclaimMsgSeq/isMsgSeqStillInUse, which keeps only the
      // msg_seq counter alive while a holder remains.
      // No dirty flag here: releaseSessionReplyAnchor already persists
      // internally when it actually drops the msgSeqMap counter — marking
      // dirty unconditionally would force a full serialization every 60s
      // tick while an expired anchor is present.
      // 日本語訳: 孤立したセッション単位のアンカーに対する TTL の安全網: すべての解放経路は自分のエントリを掃除するが、解放の
      // 取りこぼしがあればアンカー（とその msgSeqMap カウンター）が永遠に漏れる。エントリ自身の msgId を同一性の期待値として
      // 渡すと必ず一致するので、生きたストリームがまだ保持していてもアンカーのエントリはここで*削除される*。拒否は
      // reclaimMsgSeq/isMsgSeqStillInUse にあり、保持者が残っている間は msg_seq カウンターだけを生かしておく。
      // ここでは dirty フラグを立てない: releaseSessionReplyAnchor は実際に msgSeqMap のカウンターを消したときに内部で既に
      // 永続化する — 無条件に dirty にすると、失効したアンカーがある間、60 秒のティックごとに全体のシリアライズを強いてしまう。
      for (const [sessionId, entry] of this.sessionReplyMsgId) {
        if (entry.timestamp < cutoff) {
          this.releaseSessionReplyAnchor(sessionId, entry.msgId);
        }
      }
      // Derived reclamation: the iteration domain is the counter
      // map itself, so a counter whose only naming entry was already deleted —
      // earlier in this tick or on a previous one — is still visited, and one
      // that outlived its last holder between two ticks is dropped here rather
      // than leaking. reclaimMsgSeq persists internally when it drops a counter,
      // which already covers the TTL evictions above; the explicit save below
      // is only needed for a tick that evicted entries without dropping one.
      // 日本語訳: 導出による回収: 反復対象はカウンターのマップ自体なので、それを示していた唯一のエントリが既に削除された
      // カウンター — このティックの前半でも以前のティックでも — も訪問され、2 回のティックの間に最後の保持者より長生きした
      // カウンターも漏れずにここで捨てられる。reclaimMsgSeq はカウンターを消したときに内部で永続化し、上の TTL による
      // 追い出しもそれでカバーされる。下の明示的な保存は、エントリを追い出したがカウンターを 1 つも消さなかったティックでだけ必要。
      if (this.reclaimOrphanMsgSeqCounters()) reclaimed = true;
      if (dirty && !reclaimed) this.saveQQState();
    }, 60_000);
    this.replyMsgIdCleanupTimer.unref();
  }

  private stopReplyMsgIdCleanup(): void {
    if (this.replyMsgIdCleanupTimer) {
      clearInterval(this.replyMsgIdCleanupTimer);
      this.replyMsgIdCleanupTimer = null;
    }
  }

  // ── Token ──────────────────────────────────────────────────────
  // ── アクセストークン ──

  // 【補足】QQ Bot API のアクセストークンを取得する。appID/appSecret の取得順は
  //   設定値 → 保存済み認証情報ファイル（デーモンのワーカーでは使わない）→ QR コードログイン（対話時のみ）。
  // index.ts の plugin 定義にあるコメントの「フォールバックチェーン」の実体がここ。取得後は scheduleTokenRefresh で
  // 期限前の自動更新を予約する。
  private async fetchToken(): Promise<void> {
    const safeName = this.name.replace(/[^A-Za-z0-9_-]/g, '_');
    const credsFile = getCredsFilePath(safeName);

    // Only a daemon worker has no operator watching. A stream cannot tell
    // "piped to a human-visible tee" from "piped to a worker" — both are
    // pipes — so key on the explicit context the supervisor stamps on every
    // child it spawns (QWEN_CODE_SERVE=1, set in
    // cli/src/serve/channel-worker-supervisor.ts and not scrubbed).
    // 日本語訳: 運用者が見ていないのはデーモンのワーカーだけ。ストリームからは「人が見ている tee へのパイプ」と
    // 「ワーカーへのパイプ」を区別できない — どちらもパイプ — ので、スーパーバイザーが起動するすべての子プロセスに付ける
    // 明示的な文脈（QWEN_CODE_SERVE=1。cli/src/serve/channel-worker-supervisor.ts で設定され、消されない）をキーにする。
    const daemonWorker = process.env['QWEN_CODE_SERVE'] === '1';

    let appID = this.qqConfig.appID;
    let appSecret = this.qqConfig.appSecret;

    // The credentials file is keyed by channel name under one shared QWEN_HOME,
    // so in a daemon it can hold a bot bound by a different workspace. The
    // workspace channel config is the daemon's only source of truth; adopting
    // that file would connect this workspace to someone else's bot.
    // 日本語訳: 認証情報ファイルは 1 つの共有 QWEN_HOME 下でチャネル名をキーにしているので、デーモンでは別のワークスペースが
    // バインドした Bot を保持していることがある。ワークスペースのチャネル設定がデーモンにとって唯一の信頼できる情報源で、
    // そのファイルを採用すると、このワークスペースを他人の Bot に接続してしまう（セキュリティ上の理由）。
    if (!daemonWorker && (!appID || !appSecret)) {
      const saved = loadCredentials(credsFile);
      if (saved) {
        appID = saved.appId;
        appSecret = saved.appSecret;
        this.qqConfig.appID = appID;
        this.qqConfig.appSecret = appSecret;
      }
    }

    if (!appID || !appSecret) {
      if (daemonWorker) {
        throw new Error(
          `QQ channel "${this.name}" has no appID/appSecret. Bind it by QR from the channel management UI, or set appID and appSecret in the channel config.`,
        );
      }
      process.stderr.write(
        `[QQ:${this.name}] No credentials, scan QR code with QQ...\n`,
      );
      const creds = await qrCodeLogin();
      appID = creds.appId;
      appSecret = creds.appSecret;
      this.qqConfig.appID = appID;
      this.qqConfig.appSecret = appSecret;
      saveCredentials(credsFile, appID, appSecret);
    }

    const token = await fetchAccessToken(appID, appSecret);
    this.accessToken = token.accessToken;
    this.tokenExpiresAt = Date.now() + token.expiresIn * 1000;
    this.scheduleTokenRefresh();
  }

  private scheduleTokenRefresh(): void {
    if (this.disposed) return;
    this.stopTokenRefresh();
    const ttl = Math.max(0, this.tokenExpiresAt - Date.now());
    // Refresh at 80% of TTL, at least 10s before expiry, at most ttl-30s （TTL の 80% の時点で更新する。ただし最低 10 秒、最大でも期限の 30 秒前まで。）
    // 【補足】式は delay = min(ttl × 0.8, max(ttl − 30 秒, 10 秒))。例: ttl = 7200 秒なら min(5760, 7170) = 5760 秒後。
    // 英語コメントの "at least 10s" は max() の下限（最低でも 10 秒は待つ）を指す。期限までの余裕は主に ttl × 0.8 が確保する。
    const delay = Math.min(ttl * 0.8, Math.max(ttl - 30_000, 10_000));
    if (delay > 0) {
      const tokenReconnectId = this._reconnectId;
      this.tokenRefreshTimer = setTimeout(() => {
        this.fetchToken().catch((e) => {
          if (this.disposed || this._reconnectId !== tokenReconnectId) return;
          process.stderr.write(
            `[QQ:${this.name}] Token refresh failed: ${sanitizeLogText(e instanceof Error ? e.message : String(e), 200)}, will retry\n
`,
          );
          // Retry up to 10 times at 60s intervals, then give up.
          // Token refresh failure after 10 attempts (10 min) indicates
          // a persistent issue (revoked credentials, DNS, firewall) that
          // won't resolve by retrying — disconnect and reconnect so the
          // fresh connection re-fetches the token, preventing zombie-state
          // where the WS stays connected but outbound messages are dropped.
          // 日本語訳: 60 秒間隔で最大 10 回リトライし、その後は諦める。10 回（10 分）試してもトークン更新が失敗するのは、
          // リトライでは直らない持続的な問題（認証情報の失効、DNS、ファイアウォール）を示す — 切断して再接続し、新しい接続で
          // トークンを取り直すことで、WS は接続したままなのに送信メッセージが捨てられるゾンビ状態を防ぐ。
          let retryCount = 0;
          const retry = () => {
            if (this.disposed || this._reconnectId !== tokenReconnectId) return;
            if (++retryCount > 10) {
              process.stderr.write(
                `[QQ:${this.name}] FATAL: token refresh exhausted, reconnecting\n
`,
              );
              this.isReconnecting = true;
              this.disconnect();
              const postDisconnectReconnectId = this._reconnectId;
              this.reconnectTimer = setTimeout(() => {
                if (this._reconnectId !== postDisconnectReconnectId) return;
                this.isReconnecting = false;
                this.disposed = false;
                // Use reconnectWithRetry instead of bare connect() —
                // gives exponential backoff + maxReconnectAttempts guard,
                // preventing zombie state where the channel is permanently
                // offline after token exhaustion.
                // 日本語訳: 素の connect() ではなく reconnectWithRetry を使う — 指数バックオフと maxReconnectAttempts のガードが付き、
                // トークン枯渇後にチャネルが恒久的にオフラインになるゾンビ状態を防ぐ。
                this.reconnectWithRetry();
              }, 1000);
              this.reconnectTimer.unref?.();
              return;
            }
            this.tokenRefreshTimer = setTimeout(() => {
              this.fetchToken().catch((e2) => {
                if (this.disposed || this._reconnectId !== tokenReconnectId)
                  return;
                process.stderr.write(
                  `[QQ:${this.name}] Token refresh retry failed (attempt ${retryCount}): ${sanitizeLogText(e2 instanceof Error ? e2.message : String(e2), 200)}\n
`,
                );
                retry();
              });
            }, 60_000);
            this.tokenRefreshTimer.unref?.();
          };
          retry();
        });
      }, delay);
      this.tokenRefreshTimer.unref?.();
    }
  }

  private stopTokenRefresh(): void {
    if (this.tokenRefreshTimer) {
      clearTimeout(this.tokenRefreshTimer);
      this.tokenRefreshTimer = null;
    }
  }

  // ── WebSocket Gateway ──────────────────────────────────────────
  // ── WebSocket ゲートウェイ ──

  // 【補足】ゲートウェイ URL を取得し、WebSocket 接続を張る。返す Promise は READY イベント受信時に resolve され
  // （handleGatewayMessage の onReady）、READY 前に閉じたりタイムアウトしたりすると reject される。
  private async connectGateway(): Promise<void> {
    if (this.disposed) throw new Error('Channel disposed');
    const url = await fetchGatewayUrl(
      this.accessToken,
      Boolean(this.qqConfig.sandbox),
    );

    return new Promise<void>((resolve, reject) => {
      this.connectReject = reject;
      this.dialGateway(url, resolve, reject);
    });
  }

  // 【補足】WebSocket を生成し、open / message / close / error の各イベントハンドラーを登録する。
  // `dialed` で自分が作ったソケットを覚えておき、古いソケットのイベント（this.ws !== dialed）は無視する。
  private dialGateway(
    url: string,
    resolve: () => void,
    reject: (err: Error) => void,
  ): void {
    this.ws = new WebSocket(url);
    const dialed = this.ws;

    // 30-second READY timeout — if the gateway never sends READY,
    // close the connection so connect() rejects instead of hanging.
    // 日本語訳: 30 秒の READY タイムアウト — ゲートウェイが READY を送ってこなければ、接続を閉じて connect() が
    // 固まらずに reject されるようにする。
    this.readyTimeout = setTimeout(() => {
      if (this.ws !== dialed) return;
      process.stderr.write(
        `[QQ:${this.name}] READY timeout after 30s, closing\n`,
      );
      this.ws?.close(4002, 'READY timeout');
      reject(new Error(`[QQ:${this.name}] READY timeout after 30s`));
    }, 30_000);
    this.readyTimeout.unref?.();

    this.ws.on('open', () => {
      process.stderr.write(`[QQ:${this.name}] WebSocket connected\n`);
    });

    this.ws.on('message', (data: Buffer) => {
      try {
        const msg = JSON.parse(data.toString());
        this.handleGatewayMessage(msg, resolve);
      } catch (e) {
        process.stderr.write(
          `[QQ:${this.name}] Malformed gateway message: ${sanitizeLogText(e instanceof Error ? e.message : String(e), 200)}\n`,
        );
      }
    });

    this.ws.on('close', (code: number) => {
      if (this.ws !== dialed) return;
      process.stderr.write(
        `[QQ:${this.name}] WebSocket closed (code=${code})\n`,
      );
      if (this.readyTimeout) {
        clearTimeout(this.readyTimeout);
        this.readyTimeout = null;
      }
      this.stopHeartbeat();
      this.ws = null;
      this._ready = false;

      // 【補足】再接続するのは、サーバーが RECONNECT を要求した場合か、正常終了（1000）以外で試行回数が上限内の場合。
      // maxReconnectAttempts <= 0 は無制限。
      const shouldReconnect =
        this.serverRequestedReconnect ||
        (code !== 1000 &&
          (this.maxReconnectAttempts <= 0 ||
            this.reconnectAttempts < this.maxReconnectAttempts));

      this.serverRequestedReconnect = false;

      // Non-1000 close codes (e.g. 4009) imply the server-side session is
      // gone; skip the RESUME attempt and go straight to IDENTIFY.
      // 日本語訳: 1000 以外のクローズコード（例: 4009）はサーバー側のセッションが失われたことを意味するので、RESUME を試さずに
      // 直接 IDENTIFY に進む。
      // 【補足】【注意: 実装との差異】条件は `code !== 1000 && code !== 4000` なので、4000 も RESUME を試す側に含まれる
      // （コメントは「1000 以外」としか書いていない）。4000 は、サーバーの RECONNECT オペコードを受けたときに
      // このクラス自身が ws.close(4000) で閉じるコード（handleGatewayMessage 参照）なので、セッションは生きており RESUME を試す。
      if (code !== 1000 && code !== 4000) {
        this.tryResume = false;
        this.flushQQState();
        this.coldStart = true;
      }
      if (shouldReconnect && this.connectReject) {
        this.connectReject(
          new Error(`WebSocket closed before READY (code=${code})`),
        );
        this.connectReject = null;
      } else if (shouldReconnect) {
        // 【補足】指数バックオフ: 1 秒, 2 秒, 4 秒, … と倍々にし、最大 30 秒。`**` はべき乗演算子。
        const delay = Math.min(1000 * 2 ** this.reconnectAttempts, 30000);
        process.stderr.write(
          `[QQ:${this.name}] Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts}${this.maxReconnectAttempts > 0 ? `/${this.maxReconnectAttempts}` : ''})\n`,
        );
        if (!this.isReconnecting) {
          this.reconnectTimer = setTimeout(
            () => this.reconnectWithRetry(),
            delay,
          );
          this.reconnectTimer.unref();
        }
      } else if (
        this.maxReconnectAttempts > 0 &&
        this.reconnectAttempts >= this.maxReconnectAttempts
      ) {
        process.stderr.write(
          `[QQ:${this.name}] FATAL: reconnect exhausted after ${this.maxReconnectAttempts} attempts. Bot is offline until daemon restart.\n`,
        );
        if (this.connectReject) {
          this.connectReject(
            new Error(
              `WebSocket closed (max reconnect attempts, code=${code})`,
            ),
          );
          this.connectReject = null;
        }
      } else {
        if (this.connectReject) {
          this.connectReject(
            new Error(`WebSocket closed before READY (code=${code})`),
          );
          this.connectReject = null;
        }
      }
    });

    this.ws.on('error', (e: Error) => {
      process.stderr.write(
        `[QQ:${this.name}] WebSocket error: ${sanitizeLogText(e.message, 200)}\n`,
      );
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(e);
      }
    });
  }

  /**
   * Finalize READY state across cold-start and warm-reconnect paths.
   * Extracted to eliminate triplication in the READY handler.
   *
   * 日本語
   * コールドスタートとウォーム再接続の両経路で READY 状態を確定させる。
   * READY ハンドラー内の 3 重の重複をなくすために切り出した。
   */
  private finalizeReady(): void {
    if (!this.ws || this.disposed) return;
    this._ready = true;
    this.reconnectAttempts = 0;
    this.isReconnecting = false;
    this.coldStart = false;
    this.attachCronHandler();
    this.attachBridgeBoundarySeal();
  }

  // 【補足】ゲートウェイからのメッセージ（JSON）をオペコード（op）で振り分ける。
  //   HELLO（ハートビート間隔の通知）→ IDENTIFY / RESUME を送る
  //   DISPATCH（イベント本体。t がイベント種別、s がシーケンス番号）→ READY・メッセージ受信等を処理
  //   その他（HEARTBEAT_ACK / RECONNECT / INVALID_SESSION 等）は下の case で処理する
  // OpCode / Intent の定義は ./types.ts。
  private handleGatewayMessage(
    msg: Record<string, unknown>,
    onReady: () => void,
  ): void {
    const op = msg['op'] as number;

    switch (op) {
      case OpCode.HELLO: {
        this.heartbeatInterval = Math.max(
          ((msg['d'] as Record<string, unknown> | undefined)?.[
            'heartbeat_interval'
          ] as number) || 45000,
          5000,
        );
        this.sendIdentify();
        break;
      }
      case OpCode.DISPATCH: {
        const t = msg['t'] as string;
        const s = msg['s'] as number | undefined;
        if (s !== undefined) this.seq = s;

        // 【補足】以下はイベント種別 t による振り分け（READY: 接続完了とコールドスタート時の状態復元）:
        //   C2C_MESSAGE_CREATE（1 対 1 のメッセージ）→ handleC2C
        //   GROUP_AT_MESSAGE_CREATE（グループで Bot に @ したメッセージ）→ handleGroup
        //   GROUP_MESSAGE_CREATE（グループの全メッセージ。groupAllPolicy 用の追加インテントが必要）→ handleGroupAll
        //   GROUP_ADD_ROBOT / GROUP_DEL_ROBOT（Bot のグループ追加/削除）、GROUP_MSG_REJECT / RECEIVE（能動メッセージの可否切替）
        //   RESUMED（RESUME 成功）
        if (t === 'READY') {
          this.reconnectAttempts = 0;
          this.isReconnecting = false;
          if (this.readyTimeout) {
            clearTimeout(this.readyTimeout);
            this.readyTimeout = null;
          }
          this.sessionId =
            ((msg['d'] as Record<string, unknown> | undefined)?.[
              'session_id'
            ] as string) || '';
          this.tryResume = true;

          this.connectReject = null;
          this.startHeartbeat();
          // 【補足】コールドスタート（プロセス起動直後や、サーバー側セッション喪失後）の場合だけ、ディスクから状態を復元する:
          // sessions.json のバックアップ → QQ ルーティング状態 → SessionRouter のセッション復元 → 修復と孤立エントリのパージ。
          // ウォーム再接続（RESUME 成功等）ではメモリ上の状態がそのまま使えるので復元しない。
          if (this.coldStart) {
            this.restoreGlobalSessions();
            if (!this.restoreQQState()) {
              process.stderr.write(
                `[QQ:${this.name}] WARNING: QQ state restore failed — routing maps are empty, group messages may be misrouted\n`,
              );
            }
            this.router
              .restoreSessions()
              .then(() => {
                this.fixRestoredSessions();
                this.purgeSingleScopeOrphans();
                const all = (
                  this.router as unknown as {
                    getAll?: () => Array<{
                      target?: { chatId?: string };
                      sessionId?: string;
                    }>;
                  }
                ).getAll?.();
                const count = all?.length ?? 0;
                process.stderr.write(
                  `[QQ:${this.name}] Ready (${count} sessions)\n`,
                );
                this.finalizeReady();
                this._checkGroupAllPolicyRequireMention();
                onReady();
              })
              .catch(() => {
                this.fixRestoredSessions();
                // A partial restore attached orphans too (each loaded session
                // is exactly what the purge releases), so the repair branch
                // must run the same purge as the success branch.
                // 日本語訳: 部分的な復元でも孤立セッションは再接続されている（読み込まれた各セッションはまさにパージが解放する対象）ので、
                // 修復分岐でも成功分岐と同じパージを実行しなければならない。
                this.purgeSingleScopeOrphans();
                process.stderr.write(
                  `[QQ:${this.name}] WARNING: router session restore failed — cron messages will be dropped until sessions re-establish\n`,
                );
                this.finalizeReady();
                this._checkGroupAllPolicyRequireMention();
                onReady();
              });
          } else {
            process.stderr.write(
              `[QQ:${this.name}] Ready (warm reconnect, skipping state restore)\n`,
            );
            this.finalizeReady();
            this._checkGroupAllPolicyRequireMention();
            onReady();
          }
        } else if (t === 'C2C_MESSAGE_CREATE') {
          this.handleC2C(msg['d'] as unknown as QQMessageEvent);
        } else if (t === 'GROUP_AT_MESSAGE_CREATE') {
          this.handleGroup(msg['d'] as unknown as QQGroupMessageEvent);
        } else if (t === 'GROUP_MESSAGE_CREATE') {
          this.handleGroupAll(msg['d'] as unknown as QQGroupMessageEvent);
        } else if (t === 'GROUP_ADD_ROBOT') {
          this.handleGroupAddRobot(msg['d'] as unknown as GroupAddRobotEvent);
        } else if (t === 'GROUP_DEL_ROBOT') {
          void this.handleGroupDelRobot(
            msg['d'] as unknown as GroupDelRobotEvent,
          ).catch((error: unknown) =>
            this.logGroupEventError(
              'handleGroupDelRobot',
              (msg['d'] as unknown as GroupDelRobotEvent).group_openid,
              error,
            ),
          );
        } else if (t === 'GROUP_MSG_REJECT') {
          void this.handleGroupMsgToggle(
            msg['d'] as unknown as GroupMsgToggleEvent,
            false,
          ).catch((error: unknown) =>
            this.logGroupEventError(
              'handleGroupMsgToggle',
              (msg['d'] as unknown as GroupMsgToggleEvent).group_openid,
              error,
            ),
          );
        } else if (t === 'GROUP_MSG_RECEIVE') {
          void this.handleGroupMsgToggle(
            msg['d'] as unknown as GroupMsgToggleEvent,
            true,
          ).catch((error: unknown) =>
            this.logGroupEventError(
              'handleGroupMsgToggle',
              (msg['d'] as unknown as GroupMsgToggleEvent).group_openid,
              error,
            ),
          );
        } else if (t === 'RESUMED') {
          // RESUME success — the process did NOT restart, all in-memory
          // session state, QQ routing state, and global sessions.json are
          // still intact. Calling restoreSessions() would drop and re-attach
          // every session, aborting in-flight LLM prompts.
          // 日本語訳: RESUME 成功 — プロセスは再起動して*おらず*、メモリ上のセッション状態、QQ のルーティング状態、グローバルな
          // sessions.json はすべてそのまま残っている。restoreSessions() を呼ぶと全セッションを切り離して再接続し、実行中の
          // LLM プロンプトを中断してしまう。
          if (this.readyTimeout) {
            clearTimeout(this.readyTimeout);
            this.readyTimeout = null;
          }
          this.connectReject = null;
          this.finalizeReady();
          this.startHeartbeat();
          onReady();
        }
        break;
      }
      // 【補足】HEARTBEAT_ACK: ハートビートへの応答。受信時刻を記録し、startHeartbeat がゾンビ接続の検出に使う。
      // RECONNECT: サーバーからの再接続要求。フラグを立てて閉じると close ハンドラーが再接続する。
      case OpCode.HEARTBEAT_ACK:
        this.lastHeartbeatAck = Date.now();
        break;
      case OpCode.RECONNECT:
        this.serverRequestedReconnect = true;
        this.ws?.close(4000);
        break;
      case OpCode.INVALID_SESSION:
        process.stderr.write(
          `[QQ:${this.name}] Server sent INVALID_SESSION, falling back to IDENTIFY\n`,
        );
        this.tryResume = false;
        // Cancel any pending debounced save to prevent a TOCTOU race
        // between saveQQState and the coldStart restore on the next READY.
        // 日本語訳: 保留中のデバウンス保存を取り消し、saveQQState と次の READY でのコールドスタート復元との間の
        // TOCTOU（確認と使用の間の時間差）競合を防ぐ。
        if (this.saveTimer) {
          clearTimeout(this.saveTimer);
          this.saveTimer = null;
        }
        // Flush state first to persist any debounced updates before
        // coldStart=true triggers a full restore on the next READY.
        // 日本語訳: coldStart=true によって次の READY で全体の復元が起きる前に、まず状態をフラッシュしてデバウンス中の更新を永続化する。
        this.flushQQState();
        // Mark not ready to prevent concurrent processors from calling
        // saveQQState() during the INVALID_SESSION recovery window.
        // 日本語訳: 未準備の印を付け、INVALID_SESSION からの回復期間中に並行する処理が saveQQState() を呼ぶのを防ぐ。
        this._ready = false;
        // Trigger full state restore on the next READY — the gateway
        // assigned a new session_id, so in-memory routing state
        // (chatTypeMap, replyMsgId, msgSeqMap) must be reloaded.
        // 日本語訳: 次の READY で全体の状態復元を起こす — ゲートウェイは新しい session_id を割り当てたので、メモリ上の
        // ルーティング状態（chatTypeMap, replyMsgId, msgSeqMap）を読み直さなければならない。
        this.coldStart = true;
        // Note: intentionally NOT refreshing token here. The server's
        // INVALID_SESSION is more likely from gateway-side session reset
        // than from token expiry. If the token IS expired, the re-IDENTIFY
        // will fail with a WS close, and the reconnect path will refresh
        // the token before the next attempt.
        // 日本語訳: 注意: ここでは意図的にトークンを更新しない。サーバーの INVALID_SESSION は、トークンの期限切れよりも
        // ゲートウェイ側のセッションリセットが原因である可能性が高い。トークンが本当に期限切れなら、再 IDENTIFY は WS の
        // クローズで失敗し、再接続経路が次の試行の前にトークンを更新する。
        this.sendIdentify();
        // Guard the re-IDENTIFY READY with a fresh timeout. The initial
        // readyTimeout was cleared by the first READY handler; without this,
        // an INVALID_SESSION re-IDENTIFY that never gets a response will
        // hang forever with no timeout to trigger a reconnect.
        // 日本語訳: 再 IDENTIFY の READY を新しいタイムアウトで守る。最初の readyTimeout は最初の READY ハンドラーがクリア済みなので、
        // これがないと、応答のない INVALID_SESSION の再 IDENTIFY は、再接続を起こすタイムアウトもなく永遠に固まってしまう。
        if (this.readyTimeout) {
          clearTimeout(this.readyTimeout);
          this.readyTimeout = null;
        }
        this.readyTimeout = setTimeout(() => {
          if (
            this.ws &&
            (this.ws.readyState === WebSocket.OPEN ||
              this.ws.readyState === WebSocket.CONNECTING)
          ) {
            this.ws.close(4002);
            if (this.connectReject) {
              this.connectReject(new Error('Timed out waiting for READY'));
              this.connectReject = null;
            }
          }
        }, 30_000);
        this.readyTimeout.unref?.();
        break;
      default:
        break;
    }
  }

  // 【補足】ゲートウェイへの認証メッセージを送る。前回の session_id があり再開可能なら RESUME（取りこぼしたイベントを
  // seq 以降から再送してもらう）、そうでなければ IDENTIFY（新規セッション。受信したいイベント種別を intents ビットで指定）。
  private sendIdentify(): void {
    if (!this.ws) return;
    if (this.tryResume && this.sessionId) {
      process.stderr.write(
        `[QQ:${this.name}] Sending RESUME (session: ${this.sessionId})\n`,
      );
      this.ws.send(
        JSON.stringify({
          op: OpCode.RESUME,
          d: {
            token: `QQBot ${this.accessToken}`,
            session_id: this.sessionId,
            seq: this.seq,
          },
        }),
      );
      return;
    }
    // Include GROUP_MESSAGE intent when groupAllPolicy requires it （groupAllPolicy が必要とする場合は GROUP_MESSAGE インテントを含める）
    // 【補足】'log' も含むのは、@ なしのグループメッセージを受信してログに残す（返信はしない）ため。
    // intents は `|`（ビット OR）で複数のイベント種別を組み合わせる。
    const needsGroupMsg =
      this.qqConfig.groupAllPolicy === 'keyword' ||
      this.qqConfig.groupAllPolicy === 'all' ||
      this.qqConfig.groupAllPolicy === 'log';
    this.ws.send(
      JSON.stringify({
        op: OpCode.IDENTIFY,
        d: {
          token: `QQBot ${this.accessToken}`,
          intents:
            Intent.C2C_MESSAGE |
            Intent.GROUP_AT_MESSAGE |
            (needsGroupMsg ? Intent.GROUP_MESSAGE : 0),
          shard: [0, 1],
          properties: {},
        },
      }),
    );
  }

  /**
   * Reconnect loop with retry on gateway fetch failures.
   * Refreshes token before each attempt, and retries GW HTTP failures
   * with exponential backoff. Keeps retrying until success.
   *
   * 日本語
   * ゲートウェイ取得の失敗時にリトライする再接続ループ。
   * 各試行の前にトークンを更新し、ゲートウェイの HTTP 失敗は指数バックオフでリトライする。成功するまでリトライを続ける。
   * 【補足】1 回のループは最大 maxGwRetries 回（既定 5、<= 0 で無制限）試し、使い切ったら 60 秒後に自分自身を再予約する。
   * isReconnecting で多重起動を防ぎ、_reconnectId が変わったら（明示的な connect/disconnect があった）中断する。
   */
  private async reconnectWithRetry(): Promise<void> {
    if (this.disposed) return;
    if (this.isReconnecting) return;
    this.isReconnecting = true;
    try {
      const myReconnectId = this._reconnectId;

      const maxGwRetries = this.qqConfig.maxGwRetries ?? 5;
      const unlimitedRetries = maxGwRetries <= 0;
      for (
        let attempt = 0;
        unlimitedRetries || attempt < maxGwRetries;
        attempt++
      ) {
        if (this.disposed || this._reconnectId !== myReconnectId) return;

        this.reconnectAttempts++;

        if (
          this.maxReconnectAttempts > 0 &&
          this.reconnectAttempts >= this.maxReconnectAttempts
        ) {
          process.stderr.write(
            `[QQ:${this.name}] RC: reconnect attempts exhausted, giving up\n`,
          );
          return;
        }

        try {
          try {
            await this.fetchToken();
          } catch {
            process.stderr.write(
              `[QQ:${this.name}] RC: token refresh failed, retrying...\n`,
            );
            await this.sleep(2000);
            if (this.disposed) return;
            continue;
          }
          await this.connectGateway();
          this.startReplyMsgIdCleanup();
          return;
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          const backoff = Math.min(1000 * 2 ** (attempt + 1), 30000);
          process.stderr.write(
            `[QQ:${this.name}] RC: ${sanitizeLogText(msg, 200)} (retry in ${backoff}ms, attempt ${attempt + 1}${unlimitedRetries ? '' : `/${maxGwRetries}`})\n`,
          );
          if (unlimitedRetries || attempt < maxGwRetries - 1)
            await this.sleep(backoff);
        }
      }
      process.stderr.write(
        `[QQ:${this.name}] RC: exhausted ${unlimitedRetries ? '∞' : maxGwRetries} reconnect retries, will retry in 60s\n`,
      );
      this.tryResume = false;
    } finally {
      this.isReconnecting = false;
    }
    this.reconnectTimer = setTimeout(() => this.reconnectWithRetry(), 60000);
    this.reconnectTimer.unref();
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((r) => {
      const t = setTimeout(r, ms);
      t.unref?.();
    });
  }

  // 【補足】HELLO で通知された間隔でハートビート（op: HEARTBEAT、d: 最後に受信した seq）を送る。最後の ACK から
  // 間隔の 2 倍以上経っていたらゾンビ接続とみなし、4001 で閉じて再接続させる。
  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.lastHeartbeatAck = Date.now();
    this.heartbeatTimer = setInterval(() => {
      if (this.ws?.readyState !== WebSocket.OPEN) return;
      const elapsed = Date.now() - this.lastHeartbeatAck;
      if (elapsed > this.heartbeatInterval * 2) {
        process.stderr.write(
          `[QQ:${this.name}] Heartbeat ACK timeout (${elapsed}ms), forcing reconnect\n`,
        );
        this.ws?.close(4001);
        return;
      }
      this.ws.send(JSON.stringify({ op: OpCode.HEARTBEAT, d: this.seq }));
    }, this.heartbeatInterval);
    this.heartbeatTimer.unref();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  // ── Bot OpenID extraction ──────────────────────────────────────
  // ── Bot 自身の OpenID の抽出 ──

  // 【補足】メンション一覧から is_you（= この Bot）のエントリを探し、Bot 自身の OPENID をグループごとに記録する。
  // QQ ではグループごとに Bot の OPENID が異なり得るため、グループ単位のマップで持つ。
  private extractBotOpenId(
    mentions: QQGroupMessageEvent['mentions'],
    chatId?: string,
  ): string {
    const selfMention = mentions?.find((m) => m.is_you);
    if (!selfMention) return '';
    const botOpenId = selfMention.member_openid || selfMention.id || '';
    if (!QQ_OPENID_RE.test(botOpenId)) {
      process.stderr.write(
        `[QQ:${this.name}] Invalid botOpenId format: ${sanitizeLogText(botOpenId, 64)}\n`,
      );
      return '';
    }
    if (chatId) {
      this.botOpenIdByGroup.set(chatId, botOpenId);
      this.saveQQState();
    }
    return botOpenId;
  }

  // ── Message Handlers ───────────────────────────────────────────
  // ── メッセージハンドラー ──

  /** Check if a message ID was already processed (reconnect replay dedup). （メッセージ ID が既に処理済みか確認する（再接続時のリプレイの重複除外）。） */
  // 【補足】初めて見た ID は記録して false を返す。掃除タイマーは必要になったときだけ起動し、空になったら止める。
  private isDuplicate(eventId: string): boolean {
    if (this.seenMessages.has(eventId)) return true;
    const now = Date.now();
    this.seenMessages.set(eventId, now);
    if (!this.seenCleanupTimer) {
      this.seenCleanupTimer = setInterval(() => {
        const cutoff = Date.now() - QQChannel.REPLY_MSG_ID_TTL_MS;
        for (const [id, ts] of this.seenMessages) {
          if (ts < cutoff) this.seenMessages.delete(id);
        }
        if (this.seenMessages.size === 0) {
          clearInterval(this.seenCleanupTimer!);
          this.seenCleanupTimer = null;
        }
      }, 60_000).unref();
    }
    return false;
  }

  /**
   * One rate-limited stderr line per chat per minute when a forwarded bot
   * message is handed to the base channel. Forwarding is the one enabled path
   * whose only brake is the model's own judgement, so an operator needs to see
   * it is live; the line carries no sender name or payload, only the sanitized
   * chat id.
   *
   * Worded as "dispatched", not "forwarded": the base channel still runs its
   * own gates (e.g. `requireMention`) after this point, so a dispatched message
   * is not necessarily one the model saw.
   *
   * 日本語
   * 転送された Bot のメッセージを基底チャネルに渡したとき、チャットごとに 1 分に 1 行だけ stderr に出す（頻度制限付き）。
   * 転送は、モデル自身の判断が唯一のブレーキとなる有効化可能な経路なので、運用者はそれが動いていることを見られる必要がある。
   * この行には送信者名もペイロードも含めず、無害化したチャット id だけを含める。
   *
   * 「forwarded」ではなく「dispatched」という語にしている: 基底チャネルはこの後も独自のゲート（例: `requireMention`）を
   * 実行するので、dispatched されたメッセージが必ずしもモデルが見たものとは限らない。
   */
  private logForwardedBotMessage(chatId: string): void {
    const now = Date.now();
    if (now - (this._lastForwardedBotLog.get(chatId) ?? 0) < 60_000) return;
    this._lastForwardedBotLog.set(chatId, now);
    process.stderr.write(
      `[QQ:${this.name}] forwardBotMessages: bot-authored message in ${sanitizeLogText(chatId, 64)} dispatched\n`,
    );
  }

  /**
   * Extract common group-message fields shared by handleGroup and handleGroupAll.
   * Returns null when the message has no meaningful text after @-tag stripping.
   *
   * 日本語
   * handleGroup と handleGroupAll が共有する、グループメッセージの共通フィールドを抽出する。
   * @ タグを取り除いた後に意味のあるテキストがなければ null を返す。
   * 【補足】戻り値の主なフィールド: isAtBot（Bot に @ されたか）、isSlash（スラッシュコマンドか）、commandText
   * （コマンド解釈用テキスト）、text（モデルに渡す、送信者行を付けたテキスト）、forwardedBot（転送された Bot の発言か）。
   * 引数の `{ forceAtMention }: { ... } = {}` は分割代入 + 既定値付きのオプション引数（Java のオーバーロード代わり）。
   */
  private prepareGroupMessage(
    event: QQGroupMessageEvent,
    chatId: string,
    { forceAtMention }: { forceAtMention?: boolean } = {},
  ): {
    isAtBot: boolean;
    isSlash: boolean;
    safeName: string;
    cleanText: string;
    commandText: string;
    routeText: string;
    body: string;
    text: string;
    senderName: string;
    forwardedBot: boolean;
  } | null {
    // Keep identity values out of the display-name position. In particular,
    // falling back to member_openid would expose a full mentionable OPENID
    // even when allowMention is disabled and duplicate it when enabled.
    // 日本語訳: 識別子の値を表示名の位置に入れない。特に member_openid にフォールバックすると、allowMention が無効でも
    // メンション可能な完全な OPENID を露出してしまい、有効なら重複させてしまう。
    const senderName = event.author?.username || 'QQ User';
    const safeName = sanitizeSenderName(senderName);
    const senderOpenId =
      event.author?.member_openid || event.author?.user_openid || '';
    const senderIdentity = senderOpenId || event.author?.id || '';

    const content = (event.content || '').trim();
    const cleanText = content.replace(/<@[^>]{1,64}>/g, '').trim();
    let mentionIndex = 0;
    const displayContent = content
      .replace(/<@[^>]{1,64}>/g, (mention) =>
        event.mentions?.[mentionIndex++]?.is_you ? '' : mention,
      )
      .trim();
    // Strip trusted tags that could be forged by users （ユーザーが偽造し得る「信頼済み」タグを取り除く）
    // 【補足】プロンプトインジェクション対策: [atMention=...] / [botOpenId:...] / [bot] はチャネルが付ける印なので、
    // ユーザーが本文に書いた同じ文字列は除去し、モデルが偽の印を信じないようにする。
    const safeCleanText = cleanText
      .replace(/\[atMention=[^\]]*]/g, '')
      .replace(/\[botOpenId:[^\]]*]/g, '')
      .replace(/\[bot]/g, '')
      .trim();
    const safeDisplayText = displayContent
      .replace(/\[atMention=[^\]]*]/g, '')
      .replace(/\[botOpenId:[^\]]*]/g, '')
      .replace(/\[bot]/g, '')
      .trim();
    const isAtBot = event.mentions?.some((m) => m.is_you) ?? false;

    // Extract bot's own OPENID from mentions (per-group) — must come
    // BEFORE the cleanText guard so pure @-bot messages still populate
    // the per-group OPENID cache.
    // 日本語訳: メンションから Bot 自身の OPENID を抽出する（グループごと）— cleanText のガードより*前*に行う必要があり、
    // そうすることで @Bot だけのメッセージでもグループごとの OPENID キャッシュが埋まる。
    if (isAtBot && !this.botOpenIdByGroup.has(chatId)) {
      this.extractBotOpenId(event.mentions, chatId);
    }

    if (!cleanText && this.inboundMedia(event).length === 0) return null;

    const effectiveIsAtBot = forceAtMention ?? isAtBot;

    const rawCommandText = safeCleanText.replace(/<@[^>]{1,64}>/g, '').trim();
    // A forwarded bot message must reach the model instead of the channel's
    // local command table: a peer bot's `/clear` or `!cmd` is another bot
    // talking, not this channel being commanded.
    // Same truthiness predicate as the three drop guards above, so a malformed
    // non-boolean `author.bot` can never be forwarded untagged.
    // 日本語訳: 転送された Bot のメッセージは、チャネルのローカルなコマンド表ではなくモデルに届かなければならない:
    // 相手の Bot の `/clear` や `!cmd` は別の Bot の発言であって、このチャネルへの命令ではない。
    // 上の 3 つの破棄ガードと同じ truthy 判定なので、不正な非 boolean の `author.bot` がタグなしで転送されることはない。
    // 【補足】「3 つの破棄ガード」はファイル上ではこれより下の handleC2C / handleGroup / handleGroupAll にある
    // （`event.author.bot && forwardBotMessages !== true` で早期 return）が、実行順ではこの関数より前に走る。
    const forwardedBot =
      Boolean(event.author?.bot) && this.qqConfig.forwardBotMessages === true;
    const isSlash =
      effectiveIsAtBot && !forwardedBot && rawCommandText.startsWith('/');
    const commandText = sanitizePromptText(rawCommandText);

    // Bot-authored messages are a feature when the operator opts in, and the
    // switch is the whole tradeoff. This traffic is another bot talking in the
    // group: QQ delivers message events for user-authored messages only, and a
    // bot's own sends come back in the send API's response (a message the bot
    // itself sent is referenced through the response's ext_info.ref_idx, not
    // through a message event), so a self-echo cannot reach this handler. No
    // automatic rate cap follows the switch — the group's human members and the
    // model's own silence rules are the guard. Dropping them is the default. A
    // user-supplied `[bot]` is stripped above, so the tag cannot be forged.
    // 日本語訳: Bot が書いたメッセージは、運用者がオプトインした場合の機能であり、そのスイッチがトレードオフのすべて。
    // このトラフィックはグループ内で別の Bot が話しているもの: QQ がメッセージイベントを配信するのはユーザーが書いた
    // メッセージだけで、Bot 自身の送信は送信 API の応答で返ってくる（Bot 自身が送ったメッセージは、メッセージイベントではなく
    // 応答の ext_info.ref_idx で参照される）ので、自分の発言のこだま（self-echo）がこのハンドラーに届くことはない。
    // スイッチに伴う自動の頻度上限はない — グループの人間のメンバーとモデル自身の沈黙規則がガード。既定は破棄。
    // ユーザーが書いた `[bot]` は上で除去しているので、このタグは偽造できない。
    const botTag = forwardedBot ? QQ_BOT_TAG : '';

    // 【補足】suffixFromBotOpenId の中国語は「ロボット OPENID: …」の意。モデルに自分の OPENID を伝え、
    // <@自分の OPENID> が自分宛てのメンションだと分かるようにする。
    const groupBotOpenId = this.botOpenIdByGroup.get(chatId);
    const openIdSuffix =
      this.qqConfig.allowMention !== false && groupBotOpenId
        ? ` [botOpenId:${groupBotOpenId}]`
        : '';
    const suffixFromBotOpenId =
      this.qqConfig.allowMention !== false && groupBotOpenId
        ? `\n机器人 OPENID: ${groupBotOpenId}`
        : '';
    // Full sender OPENID is only exposed when mention support is enabled
    // and the value is a well-formed 32-hex OPENID.
    // 日本語訳: 送信者の完全な OPENID を見せるのは、メンション機能が有効で、値が正しい形式の 32 桁 16 進 OPENID の場合だけ。
    const showSenderOpenId =
      this.qqConfig.allowMention !== false &&
      !!senderOpenId &&
      QQ_OPENID_RE.test(senderOpenId);
    // Warn once per (chatId, senderOpenId) about malformed OPENIDs, and only
    // when mention support is enabled (with allowMention=false the 8-char
    // fragment below surfaces the value instead, so a warning is noise).
    // Bounded: reset the set past 500 entries so unusual chatId/senderOpenId
    // combos can't accumulate without limit. `showSenderOpenId` is exactly
    // `allowMention !== false && senderOpenId && QQ_OPENID_RE.test(...)`, so
    // this condition is equivalent to the old explicit re-test, without the
    // duplicate regex evaluation.
    // 日本語訳: 不正な形式の OPENID については (chatId, senderOpenId) ごとに 1 回だけ警告し、それもメンション機能が有効な
    // 場合だけ（allowMention=false では下の 8 文字の断片が代わりに値を見せるので、警告はノイズになる）。
    // 上限あり: 500 件を超えたらセットをリセットし、珍しい chatId/senderOpenId の組み合わせが際限なく溜まらないようにする。
    // `showSenderOpenId` はちょうど `allowMention !== false && senderOpenId && QQ_OPENID_RE.test(...)` なので、
    // この条件は以前の明示的な再テストと等価で、正規表現の重複評価がない。
    if (
      !showSenderOpenId &&
      this.qqConfig.allowMention !== false &&
      senderOpenId
    ) {
      // chatId is already validated and bounded. Cap only the remote-controlled
      // sender component so different senders in a long chatId remain distinct.
      // 日本語訳: chatId は検証済みで長さも上限内。リモートから制御される送信者の部分だけに上限を設け、長い chatId 内の
      // 異なる送信者が区別できるようにする。
      const dedupKey = `${chatId}:${truncateCodePoints(senderOpenId, 64)}`;
      if (!this.warnedSenderOpenIds.has(dedupKey)) {
        this.warnedSenderOpenIds.add(dedupKey);
        if (this.warnedSenderOpenIds.size > 500) {
          this.warnedSenderOpenIds.clear();
        }
        process.stderr.write(
          `[QQ:${this.name}] Unexpected senderOpenId format: ${sanitizeLogText(senderOpenId, 64)}\n`,
        );
      }
    }
    // Unified fallback: whenever the full OPENID can't be shown (mention
    // support off, the value failing the 32-hex shape, or only a legacy author
    // ID being available), surface a short 8-code-point identity fragment +
    // ellipsis so same-nickname senders stay distinguishable without exposing
    // a constructible full <@OPENID>.
    // Truncation is code-point aware (truncateCodePoints), so an emoji-laden
    // malformed id can't be split mid-surrogate-pair into a lone surrogate.
    // 日本語訳: 統一的なフォールバック: 完全な OPENID を見せられない場合（メンション機能がオフ、値が 32 桁 16 進の形でない、
    // または旧来の author ID しかない）は常に、8 コードポイントの短い識別子の断片 + 省略記号を表示し、同じニックネームの
    // 送信者を区別できるようにしつつ、組み立て可能な完全な <@OPENID> は露出しない。
    // 切り詰めはコードポイントを意識している（truncateCodePoints）ので、絵文字だらけの不正な id がサロゲートペアの途中で
    // 分割されて孤立サロゲートになることはない。
    const senderTag = showSenderOpenId
      ? `(${senderOpenId})`
      : senderIdentity
        ? `(${truncateCodePoints(sanitizeSenderName(senderIdentity), 8)}…)`
        : '';
    // 【補足】モデルに渡す送信者行の形式: `[atMention=true] [botOpenId:...] [bot] [ニックネーム(OPENID)]: 本文`。
    // スラッシュコマンドの場合は送信者行を付けず、コマンド本文だけを渡す（ChannelBase がコマンドとして解釈するため）。
    const head = `[atMention=${effectiveIsAtBot}]${openIdSuffix} ${botTag}[${safeName}${senderTag}]: `;
    const body = sanitizePromptText(
      this.qqConfig.allowMention !== false ? safeDisplayText : safeCleanText,
    );
    const text = isSlash
      ? sanitizePromptText(safeCleanText)
      : `${head}${body}${suffixFromBotOpenId}`;

    return {
      isAtBot: effectiveIsAtBot,
      isSlash,
      safeName,
      cleanText,
      commandText,
      routeText: sanitizePromptText(safeDisplayText),
      body,
      text,
      senderName,
      forwardedBot,
    };
  }

  /** All supported attachments of a message, in event order. （メッセージの対応済み添付ファイルすべて（イベント内の順序のまま）。） */
  // 【補足】`(entry): entry is QQInboundMedia => ...` は型ガード付きの filter コールバック。これにより
  // filter 後の配列の型が kind: undefined を含まない QQInboundMedia[] に絞り込まれる。
  private inboundMedia(event: QQMessageEvent): QQInboundMedia[] {
    return (event.attachments ?? [])
      .map((attachment) => ({
        attachment,
        kind: classifyQQAttachment(attachment.content_type),
      }))
      .filter((entry): entry is QQInboundMedia => entry.kind !== undefined);
  }

  // 【補足】エンベロープを ChannelBase に渡す。添付がなければそのまま handleInbound、あれば
  // prepareThenHandleInbound（ChannelBase 側）で添付のダウンロード（attachInboundMedia）を済ませてから処理させる。
  private dispatchInbound(
    envelope: Envelope,
    media: QQInboundMedia[],
  ): Promise<void> {
    if (media.length === 0) return this.handleInbound(envelope);
    return this.prepareThenHandleInbound(envelope, () =>
      this.attachInboundMedia(envelope, media),
    );
  }

  // 【補足】添付ファイルを種類ごとのサイズ上限でダウンロードし（./media.ts の downloadQQAttachment）、OS の一時ディレクトリ
  // 配下のランダムなサブディレクトリ（権限 0o700）に 0o600 で保存して、Envelope の attachments に追加する。
  // 1 件の失敗は他の添付に影響させず、ログを出して飛ばす。
  private async attachInboundMedia(
    envelope: Envelope,
    media: QQInboundMedia[],
  ): Promise<void> {
    const selected = cappedMedia(media);
    if (selected.length < media.length) {
      process.stderr.write(
        `[QQ:${this.name}] skipping ${media.length - selected.length} attachment(s): over the per-message limit of ${QQ_MAX_ATTACHMENTS}\n`,
      );
    }
    const attachments: Attachment[] = [];
    for (const { attachment, kind } of selected) {
      try {
        const maxBytes =
          kind === 'image'
            ? QQ_IMAGE_MAX_BYTES
            : kind === 'video'
              ? QQ_VIDEO_MAX_BYTES
              : kind === 'voice'
                ? QQ_VOICE_MAX_BYTES
                : QQ_FILE_MAX_BYTES;
        // A voice message offers the SILK-converted WAV alongside the original
        // SILK URL; the WAV is preferred because it needs no conversion to be
        // read.
        // 日本語訳: 音声メッセージは元の SILK の URL と一緒に SILK から変換した WAV を提供している。変換なしで読めるので WAV を優先する。
        const downloadUrl =
          kind === 'voice'
            ? (attachment.voice_wav_url ?? attachment.url)
            : attachment.url;
        const { buffer, mimeType } = await downloadQQAttachment(
          downloadUrl,
          maxBytes,
          attachment.content_type,
        );
        // The download helper cannot label a voice attachment: its declared
        // `content_type` is the literal `voice`, which resolveMimeType drops to
        // application/octet-stream. The URL that was fetched decides instead.
        // 日本語訳: ダウンロード用ヘルパーは音声の添付にラベルを付けられない: 宣言された `content_type` は文字どおり `voice` で、
        // resolveMimeType はそれを application/octet-stream に落としてしまう。代わりに取得した URL で決める。
        const attachmentMimeType =
          kind === 'voice'
            ? attachment.voice_wav_url
              ? 'audio/wav'
              : 'audio/silk'
            : mimeType;
        const fileName = attachmentFileName(
          attachment.filename,
          kind,
          attachmentMimeType,
        );
        const dir = join(tmpdir(), 'channel-files', randomUUID());
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const filePath = join(dir, fileName);
        await writeFile(filePath, buffer, { mode: 0o600 });
        if (kind === 'image') {
          // The image entry carries the picture for an image-capable model; the
          // file entry only exists so a text-only model still gets a path.
          // 日本語訳: 画像エントリは画像を扱えるモデルのための画像本体を運び、ファイルエントリはテキスト専用モデルでもパスが得られる
          // ようにするためだけに存在する。
          attachments.push({
            type: 'image',
            data: buffer.toString('base64'),
            mimeType: attachmentMimeType,
            fileName,
          });
          attachments.push({
            type: 'file',
            filePath,
            mimeType: attachmentMimeType,
            fileName,
          });
          continue;
        }
        // Voice is delivered once, by path: the base layer has no audio content
        // part, so only the `filePath` line reaches the prompt.
        // 日本語訳: 音声はパスで 1 回だけ渡す: 基底層には音声のコンテンツパートがないので、プロンプトに届くのは `filePath` の行だけ。
        attachments.push({
          type: kind === 'voice' ? 'audio' : kind,
          filePath,
          mimeType: attachmentMimeType,
          fileName,
        });
      } catch (err) {
        process.stderr.write(
          `[QQ:${this.name}] skipping ${kind} attachment: ${sanitizeLogText(
            err instanceof Error ? err.message : String(err),
            160,
          )}\n`,
        );
      }
    }
    if (attachments.length > 0) envelope.attachments = attachments;
    if (envelope.syntheticText && attachments.length === 0) {
      envelope.text = '(User sent media but download failed)';
    }
  }

  // 【補足】C2C（1 対 1）メッセージの受信処理。重複除外 → 送信者の検証（Bot の発言は既定で破棄）→ chatId（= ユーザーの
  // OPENID）の検証 → チャット種別と返信先 msg_id の記録 → 偽造タグの除去 → Envelope を組み立てて dispatchInbound。
  // DM なので isMentioned は常に true。
  private handleC2C(event: QQMessageEvent): void {
    if (this.isDuplicate(event.id)) return;
    const media = this.inboundMedia(event);
    const rawContent = event.content ?? '';
    if (!rawContent.trim() && media.length === 0) return;
    if (!event.author) {
      process.stderr.write(
        `[QQ:${this.name}] C2C message dropped: missing author\n`,
      );
      return;
    }
    if (event.author.bot && this.qqConfig.forwardBotMessages !== true) {
      process.stderr.write(`[QQ:${this.name}] Bot C2C message dropped\n`);
      return;
    }
    const chatId = event.author.user_openid || event.author.id;
    if (!chatId) {
      process.stderr.write(
        `[QQ:${this.name}] C2C message dropped: no chatId for author\n`,
      );
      return;
    }
    if (!isValidChatId(chatId)) {
      process.stderr.write(
        `[QQ:${this.name}] C2C message dropped: invalid chatId (length=${chatId.length})\n`,
      );
      return;
    }
    this.chatTypeMap.set(chatId, 'c2c');
    this.setReplyMsgId(chatId, event.id);
    // Not recorded in the recent-inbound ring: it is read only by the
    // group-only member-targeted recall, so a DM entry could never be
    // resolved and would consume the ring's shared 256-chat budget.
    // 日本語訳: 最近受信リングには記録しない: それを読むのはグループ専用のメンバー指定撤回だけなので、DM のエントリは
    // 決して解決されず、リングで共有している 256 チャット分の枠を消費するだけになる。
    const senderName = event.author.username || event.author.id || 'QQ User';
    const safeName = sanitizeSenderName(senderName);
    // Same truthiness predicate as the drop guard above (see prepareGroupMessage). （上の破棄ガードと同じ truthy 判定（prepareGroupMessage 参照）。）
    const forwardedBot =
      Boolean(event.author.bot) && this.qqConfig.forwardBotMessages === true;
    const botTag = forwardedBot ? QQ_BOT_TAG : '';
    const cleanText = rawContent.trim();
    // Strip system-reserved tags that could be forged by users （ユーザーが偽造し得るシステム予約タグを取り除く）
    const safeContent = cleanText
      .replace(/\[atMention=[^\]]*]/g, '')
      .replace(/\[botOpenId:[^\]]*]/g, '')
      .replace(/\[bot]/g, '');
    // Same rule as the group path: a forwarded bot's slash/bang text is a
    // model prompt, not a command for this channel to execute locally.
    // 日本語訳: グループ経路と同じ規則: 転送された Bot のスラッシュ/感嘆符のテキストはモデルへのプロンプトであって、
    // このチャネルがローカルで実行するコマンドではない。
    const isSlash = !forwardedBot && safeContent.startsWith('/');
    const body = sanitizePromptText(safeContent);
    const mediaOnly = !body && media.length > 0;
    const text = mediaOnly
      ? mediaPlaceholder(media)
      : isSlash || this.config.messageRoutes
        ? body
        : `[atMention=true] ${botTag}[${safeName}]: ${body}`;
    const envelope: Envelope = {
      channelName: this.name,
      senderId: chatId,
      senderName,
      chatId,
      text,
      ...(forwardedBot ? { senderTag: QQ_BOT_SENDER_TAG } : {}),
      messageId: event.id,
      isGroup: false,
      isMentioned: true,
      isReplyToBot: false,
      ...(mediaOnly ? { syntheticText: true as const } : {}),
      // A forwarded bot's media-only text is a bare placeholder with no sender
      // line, so leave it unprefixed: ChannelBase then renders the senderTag
      // (and keeps it when a failed download replaces the placeholder).
      // 日本語訳: 転送された Bot のメディアだけのテキストは送信者行のない素の代替テキストなので、接頭辞なしのままにする:
      // そうすると ChannelBase が senderTag を表示する（ダウンロード失敗で代替テキストが置き換えられても保たれる）。
      // 【補足】alreadyPrefixed: true は「送信者行はチャネル側で付けたので ChannelBase は付けなくてよい」という印。
      ...(isSlash || this.config.messageRoutes || (forwardedBot && mediaOnly)
        ? {}
        : { alreadyPrefixed: true as const }),
    };
    if (forwardedBot) this.logForwardedBotMessage(chatId);
    this.dispatchInbound(envelope, media).catch((e) =>
      process.stderr.write(
        `[QQ:${this.name}] C2C handler error: ${sanitizeLogText(e instanceof Error ? e.message : String(e), 200)}\n`,
      ),
    );
  }

  // 【補足】GROUP_AT_MESSAGE_CREATE（グループで Bot に @ したメッセージ）の受信処理。@ されているので常に返信対象
  // （isMentioned / isReplyToBot = true）。prepareGroupMessage で共通処理を行い、重複除外はその後で行う
  // （下のコメント参照）。
  private handleGroup(event: QQGroupMessageEvent): void {
    if (!event.group_openid) {
      process.stderr.write(
        `[QQ:${this.name}] Group message dropped: missing group_openid\n`,
      );
      return;
    }
    if (!event.author) {
      process.stderr.write(
        `[QQ:${this.name}] Group message dropped: missing author\n`,
      );
      return;
    }
    if (event.author.bot && this.qqConfig.forwardBotMessages !== true) {
      process.stderr.write(
        `[QQ:${this.name}] Bot message dropped in group ${sanitizeLogText(event.group_openid, 64)}\n`,
      );
      return;
    }
    const chatId = event.group_openid;
    if (!isValidChatId(chatId)) {
      process.stderr.write(
        `[QQ:${this.name}] Group message dropped: invalid group_openid\n`,
      );
      return;
    }
    const isNewGroup = !this.chatTypeMap.has(chatId);
    this.chatTypeMap.set(chatId, 'group');
    if (isNewGroup) this.saveQQState();

    // Deduplicate after prepareGroupMessage so side effects
    // (extractBotOpenId) always run, even for replayed duplicates.
    // Only skip handleInbound on duplicates — this prevents silent
    // drops when GROUP_MESSAGE_CREATE fires before GROUP_AT_MESSAGE_CREATE
    // for the same message.
    // 日本語訳: 重複除外は prepareGroupMessage の後に行い、副作用（extractBotOpenId）がリプレイされた重複に対しても常に走るようにする。
    // 重複時に飛ばすのは handleInbound だけ — これで、同じメッセージに対して GROUP_MESSAGE_CREATE が GROUP_AT_MESSAGE_CREATE より
    // 先に発火した場合に黙って捨てられるのを防ぐ。

    const result = this.prepareGroupMessage(event, chatId, {
      forceAtMention: true,
    });
    if (!result) return;
    const {
      isSlash,
      text,
      commandText,
      routeText,
      senderName,
      safeName,
      forwardedBot,
    } = result;
    const media = this.inboundMedia(event);
    const mediaOnly = result.body === '' && media.length > 0;

    // Deduplicate before handleInbound — prepareGroupMessage already ran
    // so side effects (extractBotOpenId) are applied regardless of dedup.
    // 日本語訳: handleInbound の前に重複除外する — prepareGroupMessage は既に実行済みなので、副作用（extractBotOpenId）は
    // 重複除外に関係なく適用されている。
    if (this.isDuplicate(event.id)) return;

    if (isSlash) {
      process.stderr.write(
        `[QQ:${this.name}] Slash cmd from ${sanitizeLogText(safeName, 64)} (${sanitizeLogText(chatId, 64)}): ${sanitizeLogText(commandText.split(/\s/)[0], 64)}\n`,
      );
    }

    // GROUP_AT_MESSAGE_CREATE always has finalIsAtBot=true, so @-bot
    // messages are always delivered. Log when active messages are disabled.
    // 日本語訳: GROUP_AT_MESSAGE_CREATE は常に finalIsAtBot=true なので、@Bot のメッセージは常に配信される。
    // 能動メッセージが無効なときはログを出す（受動返信なので送信できる）。
    if (this.groupActiveMsgEnabled.get(chatId) === false) {
      process.stderr.write(
        `[QQ:${this.name}] handleGroup: active messages disabled but @-bot allowed through (passive)\n`,
      );
    }
    const senderId =
      event.author.user_openid || event.author.id || event.author.member_openid;
    if (!senderId) {
      process.stderr.write(
        `[QQ:${this.name}] Group message dropped: no senderId for author\n`,
      );
      return;
    }
    this.setReplyMsgId(chatId, event.id);
    this.recordRecentInbound(chatId, senderId, event.id);
    const envelope: Envelope = {
      channelName: this.name,
      senderId,
      senderName,
      chatId,
      text: mediaOnly
        ? mediaPlaceholder(media)
        : this.config.messageRoutes
          ? routeText
          : text,
      ...(forwardedBot ? { senderTag: QQ_BOT_SENDER_TAG } : {}),
      messageId: event.id,
      isGroup: true,
      isMentioned: true,
      isReplyToBot: true,
      ...(mediaOnly ? { syntheticText: true as const } : {}),
      // A forwarded bot's media-only text is a bare placeholder with no sender
      // line, so leave it unprefixed: ChannelBase then renders the senderTag
      // attribution. Every other self-prefixed path keeps the flag.
      // 日本語訳: 転送された Bot のメディアだけのテキストは送信者行のない素の代替テキストなので、接頭辞なしのままにする:
      // そうすると ChannelBase が senderTag の帰属を表示する。自前で接頭辞を付ける他の経路はすべてこのフラグを保つ。
      ...(isSlash || this.config.messageRoutes || (forwardedBot && mediaOnly)
        ? {}
        : { alreadyPrefixed: true as const }),
    };
    if (forwardedBot) this.logForwardedBotMessage(chatId);
    this.dispatchInbound(envelope, media).catch((e) =>
      process.stderr.write(
        `[QQ:${this.name}] Group handler error: ${sanitizeLogText(e instanceof Error ? e.message : String(e), 200)}\n`,
      ),
    );
  }
  // 【補足】GROUP_MESSAGE_CREATE（グループの全メッセージ）の受信処理。@ されていないメッセージには
  // groupAllPolicy を適用する: 'log'（ログのみ・既定）/ 'keyword'（キーワード一致時のみ渡す）/ 'all'（すべて渡す）。
  // ただし @ なしメッセージは isMentioned: false で渡すので、グループ設定で requireMention: false にしない限り
  // ChannelBase の GroupGate で捨てられる（下のコメント参照）。
  private handleGroupAll(event: QQGroupMessageEvent): void {
    if (!event.group_openid) {
      process.stderr.write(
        `[QQ:${this.name}] Group all-message dropped: missing group_openid\n`,
      );
      return;
    }

    if (!event.author) {
      process.stderr.write(
        `[QQ:${this.name}] Group all-message dropped: missing author\n`,
      );
      return;
    }
    if (event.author.bot && this.qqConfig.forwardBotMessages !== true) {
      process.stderr.write(
        `[QQ:${this.name}] Bot message dropped in group ${sanitizeLogText(event.group_openid, 64)}\n`,
      );
      return;
    }

    const chatId = event.group_openid;
    if (!isValidChatId(chatId)) {
      process.stderr.write(
        `[QQ:${this.name}] Group all-message dropped: invalid group_openid\n`,
      );
      return;
    }
    const isNewGroup = !this.chatTypeMap.has(chatId);
    this.chatTypeMap.set(chatId, 'group');
    if (isNewGroup) this.saveQQState();

    // Track before the policy gates below: a 'log'-policy message is still a
    // message the bot received, and its id is what a later recall needs.
    // 日本語訳: 下のポリシーゲートより前に記録する: 'log' ポリシーのメッセージも Bot が受信したメッセージであり、
    // 後の撤回にはその id が必要になる。
    this.recordRecentInbound(
      chatId,
      event.author.user_openid || event.author.id || event.author.member_openid,
      event.id,
    );

    const result = this.prepareGroupMessage(event, chatId);
    if (!result) return;
    const {
      isSlash,
      text,
      commandText,
      routeText,
      senderName,
      isAtBot,
      safeName,
      forwardedBot,
    } = result;
    const media = this.inboundMedia(event);
    const mediaOnly = result.body === '' && media.length > 0;

    // @-bot messages always pass through (passive reply).
    // Non-@-bot messages are subject to active-message and keyword policies.
    // 日本語訳: @Bot のメッセージは常に通す（受動返信）。
    // @ のないメッセージには能動メッセージとキーワードのポリシーが適用される。
    if (!isAtBot) {
      if (this.groupActiveMsgEnabled.get(chatId) === false) {
        process.stderr.write(
          `[QQ:${this.name}] handleGroupAll blocked: active messages disabled for ${sanitizeLogText(chatId, 64)}\n`,
        );
        return;
      }

      const rawPolicy = this.qqConfig.groupAllPolicy;
      const policy =
        rawPolicy === 'keyword' || rawPolicy === 'all' ? rawPolicy : 'log';

      if (policy === 'log') {
        process.stderr.write(
          `[QQ:${this.name}] Group ${sanitizeLogText(chatId, 64)}: log policy — message from ${sanitizeLogText(senderName, 64)} not forwarded\n`,
        );
        return;
      }

      if (policy === 'keyword') {
        // 【補足】キーワードを正規表現にコンパイルしてキャッシュする:
        //   1. NFC 正規化（Unicode の合成形を揃える）し、正規表現の特殊文字をエスケープする
        //   2. キーワードの先頭/末尾が英数字なら、単語境界相当（前後が非単語文字か文字列端）を付ける
        //      → "ai" が "said" に誤一致しないようにする。中国語など非 ASCII ならそのまま部分一致
        //   3. 'i' フラグで大文字小文字を区別しない
        if (!this._keywordTriggerCache) {
          this._keywordTriggerCache = (this.qqConfig.keywordTriggers ?? [])
            .filter((kw) => kw.length > 0)
            .map((kw) => {
              const normalized = kw.normalize('NFC');
              const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
              const firstIsAscii = /^[A-Za-z0-9_]/.test(normalized);
              const lastIsAscii = /[A-Za-z0-9_]$/.test(normalized);
              const lb = firstIsAscii ? '(?:^|[^\\w])' : '';
              const la = lastIsAscii ? '(?:[^\\w]|$)' : '';
              return new RegExp(`${lb}${escaped}${la}`, 'i');
            });
        }
        if (this._keywordTriggerCache.length === 0) {
          process.stderr.write(
            `[QQ:${this.name}] Group ${sanitizeLogText(chatId, 64)}: keyword policy — no keywords configured, message from ${sanitizeLogText(senderName, 64)} not forwarded\n`,
          );
          return;
        }
        const keywordText = result.cleanText.normalize('NFC');
        const matched = this._keywordTriggerCache.some((re) =>
          re.test(keywordText),
        );
        if (!matched) {
          const now = Date.now();
          const lastLog = this._lastKeywordNoMatchLog.get(chatId) ?? 0;
          if (now - lastLog >= 60000) {
            this._lastKeywordNoMatchLog.set(chatId, now);
            process.stderr.write(
              `[QQ:${this.name}] Group ${sanitizeLogText(chatId, 64)}: keyword policy — no match for message from ${sanitizeLogText(senderName, 64)}\n`,
            );
          }
          return;
        }
      }
    } else if (this.groupActiveMsgEnabled.get(chatId) === false) {
      process.stderr.write(
        `[QQ:${this.name}] handleGroupAll: @-bot message allowed through (passive) despite active messages disabled for ${sanitizeLogText(chatId, 64)}\n`,
      );
    }

    // isDuplicate handles reconnect replay protection (same event.id). （isDuplicate は再接続時のリプレイ（同じ event.id）からの保護を担う。）
    if (this.isDuplicate(event.id)) return;

    if (isSlash) {
      process.stderr.write(
        `[QQ:${this.name}] Slash cmd from ${sanitizeLogText(safeName, 64)} (${sanitizeLogText(chatId, 64)}): ${sanitizeLogText(commandText.split(/\s/)[0], 64)}\n`,
      );
    }

    // Non-@-bot messages pass isMentioned:false, which causes GroupGate.requireMention
    // to silently drop them before they reach the LLM. This is by core design:
    // non-@-bot group messages should flow through cron/log only, not trigger AI.
    // The isMentioned=true override for non-@-bot keyword/all matches (PR #6457
    // review thread #17, landed in 998d36068b, then reverted there) was
    // intentionally not restored — it violated principle #1.
    // Users must set requireMention: false in group config
    // (e.g., `groups: { '*': { requireMention: false } }`) to allow
    // non-@-bot keyword/all messages to reach the AI.
    // 日本語訳: @ のないメッセージは isMentioned:false で渡すので、GroupGate.requireMention が LLM に届く前に黙って捨てる。
    // これはコアの設計どおり: @ のないグループメッセージは cron/ログにだけ流れ、AI を起動すべきではない。
    // @ なしの keyword/all 一致に対する isMentioned=true の上書き（PR #6457 のレビュースレッド #17。998d36068b で入り、
    // その後そこで取り消された）は意図的に復活させていない — 原則 #1 に反していたため。
    // @ なしの keyword/all メッセージを AI に届けるには、ユーザーがグループ設定で requireMention: false を設定する必要がある
    // （例: `groups: { '*': { requireMention: false } }`）。

    const senderId =
      event.author.user_openid || event.author.id || event.author.member_openid;
    if (!senderId) {
      process.stderr.write(
        `[QQ:${this.name}] Group all-message dropped: no senderId for author\n`,
      );
      return;
    }
    // Set replyMsgId for all messages that pass the policy gate,
    // not just @-bot ones.
    // 日本語訳: @Bot のものだけでなく、ポリシーゲートを通過したすべてのメッセージについて replyMsgId を設定する。
    this.setReplyMsgId(chatId, event.id);
    const envelope: Envelope = {
      channelName: this.name,
      chatId,
      text: mediaOnly
        ? mediaPlaceholder(media)
        : this.config.messageRoutes
          ? routeText
          : text,
      senderId,
      senderName,
      ...(forwardedBot ? { senderTag: QQ_BOT_SENDER_TAG } : {}),
      messageId: event.id,
      isGroup: true,
      isMentioned: isAtBot,
      isReplyToBot: isAtBot,
      ...(mediaOnly ? { syntheticText: true as const } : {}),
      // A forwarded bot's media-only text is a bare placeholder with no sender
      // line, so leave it unprefixed: ChannelBase then renders the senderTag
      // attribution. Every other self-prefixed path keeps the flag.
      // 日本語訳: 転送された Bot のメディアだけのテキストは送信者行のない素の代替テキストなので、接頭辞なしのままにする:
      // そうすると ChannelBase が senderTag の帰属を表示する。自前で接頭辞を付ける他の経路はすべてこのフラグを保つ。
      ...(isSlash || this.config.messageRoutes || (forwardedBot && mediaOnly)
        ? {}
        : { alreadyPrefixed: true as const }),
    };
    if (forwardedBot) this.logForwardedBotMessage(chatId);
    this.dispatchInbound(envelope, media).catch((e) => {
      process.stderr.write(
        `[QQ:${this.name}] handleGroupAll error: ${sanitizeLogText(e instanceof Error ? e.message : String(e), 200)}\n`,
      );
    });
  }

  // ── Group management events ────────────────────────────────────
  // ── グループ管理イベント ──

  private logGroupEventError(
    handler: string,
    groupOpenid: string | undefined,
    error: unknown,
  ): void {
    process.stderr.write(
      `[QQ:${this.name}] ${handler} failed for group ${sanitizeLogText(groupOpenid ?? '', 64)}: ${sanitizeLogText(error instanceof Error ? error.message : String(error), 200)}\n`,
    );
  }

  // 【補足】Bot がグループに追加されたイベント。そのグループをチャット種別 'group' として記録するだけ。
  private handleGroupAddRobot(event: GroupAddRobotEvent): void {
    const groupId = event.group_openid;
    if (!groupId) {
      process.stderr.write(
        `[QQ:${this.name}] handleGroupAddRobot: missing group_openid\n`,
      );
      return;
    }
    if (!isValidChatId(groupId)) {
      process.stderr.write(
        `[QQ:${this.name}] handleGroupAddRobot: invalid group_openid (length=${groupId.length})\n`,
      );
      return;
    }
    this.chatTypeMap.set(groupId, 'group');
    this.saveQQState();
    process.stderr.write(
      `[QQ:${this.name}] Added to group ${sanitizeLogText(groupId, 64)} by ${sanitizeLogText(event.op_member_openid, 64)}\n`,
    );
  }

  // 【補足】Bot がグループから削除されたイベント。そのグループに関するルーティング状態・返信先・msg_seq カウンター・
  // 受信履歴・cron バッファ・ストリーミング状態をすべて掃除し、そのチャット向けのループジョブ（定期実行）も無効化する
  // （disableLoopJobsForChat は ChannelBase 側の機能）。
  private async handleGroupDelRobot(event: GroupDelRobotEvent): Promise<void> {
    const groupId = event.group_openid;
    if (!groupId) {
      process.stderr.write(
        `[QQ:${this.name}] handleGroupDelRobot: missing group_openid\n`,
      );
      return;
    }
    if (!isValidChatId(groupId)) {
      process.stderr.write(
        `[QQ:${this.name}] handleGroupDelRobot: invalid group_openid (length=${groupId.length})\n`,
      );
      return;
    }
    this.chatTypeMap.delete(groupId);
    this.groupActiveMsgEnabled.delete(groupId);
    // msgSeqMap is keyed by message ID, not group_openid — get the message ID
    // from replyMsgId before dropping the entry. The entry is removed BEFORE
    // the reclaim: while it is still present it is itself a holder, so
    // reclaiming first would always veto and leave the counter until the next
    // 60s sweep tick. A still-live holder (session anchor, stream entry,
    // in-flight send, routing map) vetoes as before.
    // 日本語訳: msgSeqMap のキーは group_openid ではなくメッセージ ID — エントリを消す前に replyMsgId からメッセージ ID を取得する。
    // エントリは回収の*前*に削除する: それが残っている間はそれ自体が保持者なので、先に回収すると必ず拒否され、カウンターは
    // 次の 60 秒の掃除ティックまで残ってしまう。まだ生きている保持者（セッションのアンカー、ストリームエントリ、送信中の送信、
    // ルーティングマップ）は従来どおり拒否する。
    const replyEntry = this.replyMsgId.get(groupId);
    this.replyMsgId.delete(groupId);
    if (replyEntry) {
      this.reclaimMsgSeq(replyEntry.msgId);
    }
    for (const context of this.replyContextByMessageId.values()) {
      if (context.chatId === groupId) {
        this.replyContextByMessageId.delete(context.msgId);
        this.reclaimMsgSeq(context.msgId);
      }
    }
    this.botOpenIdByGroup.delete(groupId);
    this._lastKeywordNoMatchLog.delete(groupId);
    this._lastForwardedBotLog.delete(groupId);
    this.recentInbound.delete(groupId);
    // Clean up cron buffers targeting this group (always, regardless of config flag) （このグループ宛ての cron バッファを掃除する（設定フラグに関係なく常に））
    // 【補足】【推測】宛先の判定は streamState のエントリの chatId で行っているため、プロンプト外（cron）のセッションで
    // streamState エントリを持たない cronBuffer はここでは掃除されない可能性がある。その場合でも flushCronEntry の
    // リトライ時ガードや resolveRoute（chatTypeMap から削除済みなら 'permanent' でブロック）で送信は止まる。
    let cleanedCron = 0;
    for (const [sid, entry] of this.cronBuffer) {
      const state = this.streamState.get(sid);
      if (state?.chatId === groupId) {
        if (entry.timer) clearTimeout(entry.timer);
        this.cronBuffer.delete(sid);
        cleanedCron++;
      }
    }
    // Clean up active streamState sessions targeting this group.
    // Cancel pending idle-flush timers before deleting entries so
    // setTimeout callbacks don't fire and attempt to send to the
    // removed group.
    // 日本語訳: このグループ宛ての実行中の streamState セッションを掃除する。エントリを削除する前に保留中のアイドルフラッシュ
    // タイマーを取り消し、setTimeout のコールバックが発火して削除されたグループに送ろうとしないようにする。
    let cleanedStreams = 0;
    for (const [sid, state] of this.streamState) {
      if (state.chatId === groupId) {
        if (state.timer) {
          clearTimeout(state.timer);
          state.timer = null;
        }
        // Disarm the residual before the release: the guard would otherwise
        // veto on state this same block destroys (the entry is deleted two
        // lines later), leaving the counter orphaned with no path left to
        // reclaim it. Same ordering property as onResponseChunk's superseded
        // branch; flushingSessions stays set for a genuine in-flight send.
        // 日本語訳: 解放の前に残余を無効化する: さもないとガードが、この同じブロックが破棄する状態（エントリは 2 行後に削除される）を
        // 理由に拒否し、回収する経路のないままカウンターが孤立してしまう。onResponseChunk の置き換え分岐と同じ順序の性質。
        // flushingSessions は本当に送信中の送信のために設定したままにする。
        state.buffer = '';
        // Release before the deletes so the release guard still sees this
        // entry's in-flight marker and keeps the msg_seq counter while a
        // send owns it (release-before-delete ordering). Expected-msgId-gated:
        // under 'single' scope the matched session is channel-wide and may
        // already belong to a newer turn, whose anchor must not be deleted. A
        // proactive/loop turn's entry carries no msgId; releasing with
        // `undefined` would mean "no identity expectation" and delete the
        // shared session's live anchor, so skip the release entirely then.
        // 日本語訳: 削除の前に解放し、解放のガードがこのエントリの送信中マーカーをまだ見られるようにして、送信が所有している間は
        // msg_seq カウンターを保つ（解放してから削除する順序）。期待 msgId でゲートする: 'single' スコープでは一致したセッションは
        // チャネル全体のもので、既により新しいターンのものかもしれず、そのアンカーを消してはならない。能動/ループのターンの
        // エントリは msgId を持たない。`undefined` で解放すると「同一性の期待値なし」を意味し、共有セッションの生きたアンカーを
        // 消してしまうので、その場合は解放自体を飛ばす。
        if (state.msgId !== undefined) {
          this.releaseSessionReplyAnchor(sid, state.msgId);
        }
        this.flushingSessions.delete(sid);
        this.pendingStreamDelete.delete(sid);
        this.flushedSessions.delete(sid);
        this.streamState.delete(sid);
        if (this.config.sessionScope !== 'single') {
          this.onSessionDied(sid);
        }
        cleanedStreams++;
      }
    }
    const disabledLoops = await this.disableLoopJobsForChat(groupId);
    this.saveQQState();
    process.stderr.write(
      `[QQ:${this.name}] Removed from group ${sanitizeLogText(groupId, 64)} by ${sanitizeLogText(event.op_member_openid, 64)}, cleaned ${cleanedStreams} stream(s), ${cleanedCron} cron buffer(s), and disabled ${disabledLoops} loop(s)\n`,
    );
  }

  // 【補足】GROUP_MSG_REJECT（enabled=false）/ GROUP_MSG_RECEIVE（enabled=true）イベント。グループ管理者が Bot の
  // 能動メッセージを拒否/許可したことを記録する。false の間は msg_id なしの能動送信を止める（受動返信は可能）。
  private async handleGroupMsgToggle(
    event: GroupMsgToggleEvent,
    enabled: boolean,
  ): Promise<void> {
    if (!event.group_openid) {
      process.stderr.write(
        `[QQ:${this.name}] Group msg toggle dropped: missing group_openid\n`,
      );
      return;
    }
    if (!isValidChatId(event.group_openid)) {
      process.stderr.write(
        `[QQ:${this.name}] Group msg toggle dropped: invalid group_openid\n`,
      );
      return;
    }
    this.groupActiveMsgEnabled.set(event.group_openid, enabled);
    this.saveQQState();
    process.stderr.write(
      `[QQ:${this.name}] Active msg ${enabled ? 'enabled' : 'disabled'} for group ${sanitizeLogText(event.group_openid, 64)}\n`,
    );
    // No eager loop teardown here: a toggle is reversible. The pre-flight
    // target gate already refuses the next fire (so no turn is burned), and a
    // loop left failing is retired by the scheduler's 5-failure limit.
    // handleGroupDelRobot still disables eagerly: the gate cannot see a
    // removal, so there the teardown is the only thing that stops the fires.
    // 日本語訳: ここではループを即座に破棄しない: トグルは元に戻せる。事前のターゲットゲート（supportsProactiveTarget）が
    // 次の発火を既に拒否する（ターンは消費されない）し、失敗し続けるループはスケジューラーの 5 回失敗の上限で退役する。
    // handleGroupDelRobot は引き続き即座に無効化する: ゲートは削除を検知できないので、そこでは破棄処理だけが発火を止められる。
  }
}
