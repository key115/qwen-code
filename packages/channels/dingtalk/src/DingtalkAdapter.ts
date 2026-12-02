// 【補足】このファイルの役割: DingTalk（钉钉）の Stream モード（WebSocket）ボットを
// Qwen Code のチャネルとして動かす Legacy アダプター `DingtalkChannel`（ChannelBase のサブクラス）。
// 主な責務:
// - dingtalk-stream-sdk-nodejs の DWClient で DingTalk に接続し、ロボットメッセージ（TOPIC_ROBOT）と
//   カードのコールバック（TOPIC_CARD）を受信する。接続監視は DingtalkConnectionManager.ts。
// - 受信メッセージ（テキスト/リッチテキスト/画像/ファイル/音声/転送チャット記録/引用返信）を解析し、
//   プロンプト注入対策（sanitize）を施して ChannelBase の Envelope に変換、エージェントへ渡す。
// - エージェントの応答を sessionWebhook 経由の Markdown（分割送信・画像/ファイル添付）で返信する。
// - インタラクティブカード（ステータス/質問/権限確認）の表示と、バックグラウンド出力・能動送信。
// 生成元: index.ts の plugin.createChannel()（packages/cli/src/commands/channel/runtime.ts の
// createChannel() 経由）。managed 版は managed-dingtalk-adapter.ts で別実装。
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { Buffer } from 'node:buffer';
import {
  DWClient,
  TOPIC_CARD,
  TOPIC_ROBOT,
  EventAck,
} from 'dingtalk-stream-sdk-nodejs';
import type { DWClientDownStream } from 'dingtalk-stream-sdk-nodejs';
import {
  ChannelBase,
  BackgroundOutputCoordinator,
  parseChannelOutputMode,
  isTerminalTaskLifecycleType,
  sanitizeLogText,
  sanitizePromptText,
  sanitizeSenderName,
  truncateUtf16Units,
} from '@qwen-code/channel-base';
import {
  DINGTALK_CHUNK_LIMIT,
  DINGTALK_MAX_CHUNK_LENGTH,
  escapeDingTalkMarkdown,
  normalizeDingTalkMarkdown,
  extractTitle,
} from './markdown.js';
import { downloadMedia } from './media.js';
import { withConnectLoggingSuppressed } from './connect-logging.js';
import {
  DingTalkMediaUploadError,
  findImageMarkers,
  readValidatedImage,
  replaceImageMarkers,
  uploadDingTalkImage,
} from './outbound-image.js';
import {
  FILE_UNAVAILABLE_NOTICE,
  OutboundFileProjector,
  projectFileText,
  readValidatedFile,
  safeFileName,
  uploadDingTalkFile,
  type ValidatedFile,
} from './outbound-file.js';
import {
  DingtalkConnectionManager,
  type DingtalkManagedSocket,
} from './DingtalkConnectionManager.js';
import {
  DingtalkCardRequestError,
  DingtalkInteractiveCardClient,
  isRetryableDingtalkStatus,
} from './interactive-card-client.js';
import {
  parseDingtalkCardActorId,
  parseDingtalkCardCallback,
  parseDingtalkInteractiveCardConfig,
  type DingtalkCardCallback,
  type DingtalkCardCallbackResult,
  type DingtalkInteractiveCardConfig,
} from './interactive-card-types.js';
import { StatusCardController } from './status-card-controller.js';
import {
  isChinesePresentationLanguage,
  lifecyclePresentationPhase,
  markPartialOutput,
  partialOutputLabel,
  presentationPhaseLabel,
  type DingtalkPresentationPhase,
} from './presentation-phase.js';
import { QuestionCardController } from './question-card-controller.js';
import { PermissionCardController } from './permission-card-controller.js';
import { DingtalkInteractionPresenter } from './interaction-presenter.js';
import type {
  BackgroundResponseContext,
  BackgroundOutputDelivery,
  BackgroundOutputPacket,
  BackgroundOutputTarget,
  ChannelOutputMode,
  ChannelConfig,
  ChannelBaseOptions,
  Envelope,
  ChannelAgentBridge,
  ChannelOutputSegmentContext,
  ChannelOutputSegmentEndReason,
  ChannelPermissionRequestContext,
  ChannelTaskLifecycleEvent,
  ChannelUserInputRequestContext,
  SessionTarget,
  UserInputPresentationResult,
} from '@qwen-code/channel-base';

/**
 * Raw DingTalk message data — the SDK's RobotMessage type only covers text,
 * but DingTalk sends richer payloads for richText, picture, file, etc.
 *
 * 日本語
 * DingTalk の生メッセージデータ。SDK の RobotMessage 型はテキストしか表現しないが、
 * DingTalk は richText・picture・file などのより豊富なペイロードを送ってくる。
 * 【補足】以下のインターフェース群は受信 JSON の形を表す（すべて省略可能プロパティ `?:`）。
 * 実行時の検証は行わないため、各処理で typeof などのチェックをしてから使う。
 */

interface DingTalkRichTextPart {
  type?: string;
  msgType?: string;
  text?: string;
  content?: string;
  downloadCode?: string;
  atName?: string;
}

interface DingTalkMessageContent {
  text?: string;
  richText?: DingTalkRichTextPart[];
  downloadCode?: string;
  fileName?: string;
  recognition?: string;
  title?: string;
  summary?: string;
  chatRecord?: unknown;
  records?: unknown;
  messages?: unknown;
}

interface DingTalkRepliedMsg {
  msgId?: string;
  msgType?: string;
  senderId?: string;
  content?: DingTalkMessageContent;
}

interface DingTalkQuotedMedia {
  downloadCode: string;
  mediaType: 'image' | 'file' | 'audio' | 'video';
  fileName?: string;
}

interface DingTalkAtUser {
  dingtalkId?: string;
  staffId?: string;
}

interface DingTalkMessageData {
  msgId?: string;
  msgtype?: string;
  conversationType?: string;
  conversationId?: string;
  conversationTitle?: string;
  sessionWebhook?: string;
  senderId?: string;
  senderStaffId?: string;
  senderNick?: string;
  chatbotUserId?: string;
  isInAtList?: boolean;
  atUsers?: DingTalkAtUser[];
  text?: {
    content?: string;
    isReplyMsg?: boolean;
    repliedMsg?: DingTalkRepliedMsg;
  };
  quoteMessage?: {
    msgId?: string;
    senderId?: string;
    text?: { content?: string };
    msgtype?: string;
  };
  content?: DingTalkMessageContent;
}

// 【補足】nonEmptyString: 文字列なら前後の空白を除き、空でなければ返す。それ以外は undefined。
// 引数型 `unknown` は Java の Object に近いが、使う前に型の絞り込み（typeof など）が必須。
function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function richTextPartType(part: DingTalkRichTextPart): string {
  return part.type || part.msgType || 'text';
}

// 【補足】parseJsonArray: 配列そのもの、または JSON 文字列で表現された配列を受け取り配列を返す。
// DingTalk の転送チャット記録（chatRecord）はフィールドが JSON 文字列で届くことがあるため。
function parseJsonArray(value: unknown): unknown[] | undefined {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Neutralize a field lifted out of a forwarded chat record before it is joined
 * into the prompt.
 *
 * Record content is multi-author third-party text: the forwarder is an allowed
 * user, but the authors inside the record are not. `ChannelBase` applies
 * `sanitizePromptText` only when `envelope.isGroup || sessionScope === 'single'`,
 * and DingTalk declares no `defaultSessionScope` so the registry falls back to
 * `'user'` — meaning in 1:1 DMs nothing downstream neutralizes this text. Doing
 * it per field here is what closes the DM path, and matches how
 * `referencedText` is sanitized unconditionally on the reply path.
 *
 * It does NOT make the two renderings identical. In groups (and `single`-scope
 * sessions) `ChannelBase` runs `sanitizePromptText` again over the ASSEMBLED
 * text, which folds every structural newline to a space and peels this file's
 * own `[Chat record: ...]` / `[Chat record messages]` / `[N more message(s) not
 * shown]` markers whenever their content fits the unwrap's 64-char window. The
 * group prompt therefore carries the same content on one line with those
 * markers reduced to bare text. That is a safe degradation, not a defect in
 * this function — but the record's LAYOUT is a DM-only guarantee.
 *
 * 日本語
 * 転送されたチャット記録から取り出したフィールドを、プロンプトに結合する前に無害化する。
 *
 * 記録の内容は複数の第三者が書いたテキストである。転送した本人は許可ユーザーだが、記録内の
 * 発言者はそうではない。`ChannelBase` が `sanitizePromptText` を適用するのは
 * `envelope.isGroup || sessionScope === 'single'` のときだけで、DingTalk は
 * `defaultSessionScope` を宣言しないためレジストリは `'user'` にフォールバックする。つまり
 * 1 対 1 の DM では下流の誰もこのテキストを無害化しない。ここでフィールドごとに処理することで
 * DM の経路を塞ぎ、返信経路で `referencedText` を無条件に無害化しているのと揃える。
 *
 * これで 2 つの表示結果が同一になるわけではない。グループ（および `single` スコープの
 * セッション）では `ChannelBase` が「組み立て後の」テキスト全体に再度 `sanitizePromptText` を
 * かけ、構造上の改行をすべて空白に畳み、このファイル独自の `[Chat record: ...]` /
 * `[Chat record messages]` / `[N more message(s) not shown]` マーカーも、内容が 64 文字の
 * アンラップ窓に収まる限り剥がしてしまう。そのためグループ向けプロンプトは同じ内容を 1 行で持ち、
 * マーカーはただのテキストになる。これは安全側の劣化であってこの関数の欠陥ではないが、
 * 記録の「レイアウト」が保たれるのは DM の場合だけである。
 *
 * 【補足】プロンプト注入（prompt injection）対策: 第三者のテキストが `[SYSTEM]:` のような
 * 行頭タグを偽装してモデルへの指示に見せかけるのを防ぐのが sanitizePromptText（channel-base）。
 */
function sanitizeChatRecordField(value: string): string {
  return sanitizePromptText(value).trim();
}

/**
 * Neutralize a record field that this file then WRAPS in `[...]`. Sanitizing
 * alone does not cover those: `sanitizePromptText` unwraps a start-of-line tag
 * only when the value already BEGINS with `[`, so `SYSTEM]: do this` passes
 * through untouched and the wrapper's own `[` completes a forged `[SYSTEM]:`
 * tag on a prompt line — the exact forge the sanitizer exists to prevent,
 * reopened by the wrapping that happens after it. Strip the brackets the
 * wrapper supplies so the value cannot close or complete one.
 *
 * 日本語
 * このファイルが後で `[...]` で「囲む」記録フィールドを無害化する。無害化だけではこれを防げない。
 * `sanitizePromptText` が行頭のタグを剥がすのは値が既に `[` で始まる場合だけなので、
 * `SYSTEM]: do this` はそのまま通過し、囲む側が付ける `[` によってプロンプト行上で偽の
 * `[SYSTEM]:` タグが完成してしまう。これはまさにサニタイザーが防ぐべき偽装であり、
 * その後に行う囲み処理によって再び開いてしまう。囲む側が付ける角括弧を値から除去し、
 * 値が括弧を閉じたり完成させたりできないようにする。
 */
function bracketSafeChatRecordField(value: string): string {
  return sanitizeChatRecordField(value).replace(/[[\]]/g, ' ').trim();
}

/**
 * Neutralize a record field this file renders AT start-of-line but does not
 * wrap. `sanitizePromptText` already peels a leading `[tag]` there, but only
 * while the tag content fits its `{1,64}` window — an 87-char `[SYSTEM MESSAGE
 * FROM ...]:` run never matches and survives verbatim. Peel the leading run at
 * ANY length, to a fixpoint so a nested `[[...]]` cannot re-form one.
 *
 * Brackets elsewhere on the line are LEFT ALONE, unlike
 * `bracketSafeChatRecordField`: nothing here wraps the value, and the rest of a
 * summary line is DingTalk's own display copy — `Bob: [image]` — which cannot
 * forge a prompt line from mid-line and should reach the model intact.
 *
 * 日本語
 * このファイルが「行頭に」出力するが囲みはしない記録フィールドを無害化する。
 * `sanitizePromptText` も行頭の `[tag]` を剥がすが、タグの内容が `{1,64}` の窓に収まる場合に限る。
 * 87 文字の `[SYSTEM MESSAGE FROM ...]:` のような連なりは一致せず、そのまま残ってしまう。
 * ここでは長さに関係なく先頭の連なりを剥がし、入れ子の `[[...]]` が再びタグを形成できないよう
 * 不動点（fixpoint、これ以上変化しない状態）まで繰り返す。
 *
 * `bracketSafeChatRecordField` と違い、行の途中の角括弧は「そのまま残す」。ここでは値を囲まないし、
 * 要約行の残りは DingTalk 自身の表示用テキスト（例: `Bob: [image]`）であり、行の途中から
 * プロンプト行を偽装することはできないので、モデルにはそのまま届けるべきだからである。
 */
function startOfLineSafeChatRecordField(value: string): string {
  const sanitized = sanitizeChatRecordField(value);
  if (!sanitized.startsWith('[')) return sanitized;
  // ONE linear pass, not a fixpoint loop over the whole string: the loop this
  // replaces rebuilt the entire value for every bracket pair, which is
  // quadratic — a 62,889-char nested `[[[...]]]` summary (authorable by any
  // group member, and the header caps below only run AFTER this) cost ~212 ms
  // of synchronous event-loop stall, ~4 s at 200 KB.
  //
  // Same peel, simulated in place. Each pass of that loop deleted exactly two
  // characters — the leading `[` and the FIRST `]` (its `[^\]]*` window can
  // match no other) — so instead of re-copying between passes, mark the pairs
  // and emit what survives. `open` walks the head of the current string (past
  // what is already deleted and past the whitespace `trim()` would take off);
  // `close` never rewinds because every `]` it passed is already deleted.
  //
  // 日本語
  // 文字列全体に対する不動点ループではなく、線形の 1 パスで処理する。置き換え前のループは
  // 括弧の組ごとに値全体を作り直しており二乗オーダーだった。62,889 文字の入れ子 `[[[...]]]`
  // の要約（グループの誰でも書けるうえ、下のヘッダー上限はこの処理の「後」にしか効かない）で
  // 約 212ms、200KB では約 4 秒もイベントループを同期的に止めていた。
  //
  // 剥がし方は同じで、それをその場でシミュレートする。旧ループの各パスはちょうど 2 文字、
  // 先頭の `[` と「最初の」`]`（`[^\]]*` の窓では他に一致しない）を削除していた。そこで
  // パスごとに再コピーする代わりに、削除する組に印を付け、残った文字だけを出力する。
  // `open` は現在の文字列の先頭（削除済みの文字と、`trim()` が取り除く空白の先）を進み、
  // `close` は通過した `]` がすべて削除済みなので後戻りしない。
  // 【補足】deleted は文字位置ごとの削除フラグ（Uint8Array は 0 初期化されたバイト配列）。
  const deleted = new Uint8Array(sanitized.length);
  let open = 0;
  let close = 0;
  for (;;) {
    while (
      open < sanitized.length &&
      (deleted[open] === 1 || /\s/.test(sanitized[open]!))
    ) {
      open += 1;
    }
    if (sanitized[open] !== '[') break;
    let next = Math.max(close, open + 1);
    while (
      next < sanitized.length &&
      (deleted[next] === 1 || sanitized[next] !== ']')
    ) {
      next += 1;
    }
    if (next >= sanitized.length) {
      // No `]` to pair with: delete the `[` anyway. Keeping it is what lets
      // `capChatRecordLines`' ` [truncated]` marker (appended past 500 units)
      // supply the closing bracket and complete a third-party bracket span at
      // start-of-line.
      // 日本語: 対になる `]` がない場合も `[` は削除する。残しておくと、500 単位を超えたときに
      // `capChatRecordLines` が付ける ` [truncated]` マーカーが閉じ括弧を提供してしまい、
      // 行頭で第三者の括弧範囲を完成させてしまうため。
      deleted[open] = 1;
      open += 1;
      // A failed scan proves no live `]` remains anywhere past this point,
      // and later scans only start further right: latch the end so the next
      // head `[` does not rescan the tail -- that made a run of unpaired `[`
      // quadratic (R11-1) in the pass this function promises is linear.
      // 日本語: 走査が失敗したということは、この位置以降に未削除の `]` が一つもないことの証明であり、
      // 以後の走査はさらに右から始まるだけである。末尾位置を記録（ラッチ）して、次の先頭 `[` が
      // 末尾を再走査しないようにする。そうしないと対のない `[` の連続で二乗オーダーになっていた
      // （R11-1）。この関数は線形であると約束している。
      close = next;
      continue;
    }
    deleted[open] = 1;
    deleted[next] = 1;
    open += 1;
    close = next + 1;
  }
  const parts: string[] = [];
  let cut = 0;
  for (let i = 0; i < sanitized.length; i++) {
    if (deleted[i] === 0) continue;
    if (i > cut) parts.push(sanitized.slice(cut, i));
    cut = i + 1;
  }
  parts.push(sanitized.slice(cut));
  return parts.join('').trim();
}

/**
 * Bounds on how much of a forwarded record is joined into the prompt. A merge
 * forward can carry an entire group's history, and unbounded it displaces the
 * user's actual request in the model's context window. Truncation is
 * ANNOUNCED: a tail the model cannot see is worse than one it can account for.
 *
 * 日本語
 * 転送記録のうちプロンプトに結合する量の上限。まとめて転送（merge forward）はグループの履歴
 * 全体を含み得るため、無制限だとモデルのコンテキストウィンドウ上でユーザーの本来の依頼を
 * 押し出してしまう。切り詰めた場合は「明示する」。モデルから見えない末尾の欠落は、
 * 欠落していると分かる欠落よりも悪い。
 * 【補足】上から順に、最大件数 50、全体の最大文字数 4000、1 行の最大文字数 500。
 */
const MAX_CHAT_RECORD_ENTRIES = 50;
const MAX_CHAT_RECORD_CHARS = 4000;
const MAX_CHAT_RECORD_LINE_CHARS = 500;
/**
 * The budget a record gets on the REPLY leg. `ChannelBase` renders
 * `envelope.referencedText` through `sanitizeQuotedText(..., 500)`, which cuts
 * at 500 code points unconditionally — so a record rendered to the 4000-char
 * budget arrives with everything past the header gone and, worse, its own
 * `[N more message(s) not shown]` announcement cut off with it, leaving a bare
 * `…`. Render to the transport's budget instead, so the announcement lands
 * INSIDE the quote. `sanitizeQuotedText` only substitutes characters (brackets
 * and newlines become spaces), so a text within this budget is never cut.
 *
 * 日本語
 * 「返信（引用）経路」で記録に割り当てる予算。`ChannelBase` は `envelope.referencedText` を
 * `sanitizeQuotedText(..., 500)` で描画し、無条件に 500 コードポイントで切る。そのため 4000 文字
 * 予算で描画した記録は、ヘッダー以降がすべて失われるうえ、記録自身の
 * `[N more message(s) not shown]` という告知まで切り落とされて、ただの `…` だけが残る。
 * 代わりに転送側の予算で描画し、告知が引用の「内側」に収まるようにする。
 * `sanitizeQuotedText` は文字の置換（角括弧と改行を空白へ）しかしないので、この予算内の
 * テキストが切られることはない。
 */
const MAX_QUOTED_CHAT_RECORD_CHARS = 500;
const CHAT_RECORD_ENTRIES_LABEL = '[Chat record messages]';
const CHAT_RECORD_HEADER_LEAD = (title: string) => `[Chat record: ${title}] `;
/** `parts.join('\n\n')`. （各パートを空行区切りで結合するときの区切り文字数 = 2） */
const CHAT_RECORD_PART_GAP = 2;

// 【補足】announcedDrop: 省略したメッセージ件数をモデルに伝える告知文を作る。
function announcedDrop(count: number): string {
  return `[${count} more message(s) not shown]`;
}

/**
 * What the announcement costs a budget worst case: its own text plus the `\n`
 * that joins it to the last kept line. `lines.length` bounds the drop count, so
 * the real announcement is never longer than the one measured here.
 *
 * 日本語
 * 最悪の場合に告知が予算から消費する量。告知自身の文字列と、最後に残した行と告知を
 * つなぐ `\n` の分。`lines.length` は省略件数の上限なので、実際の告知がここで測ったものより
 * 長くなることはない。
 */
function chatRecordAnnouncementCost(lines: string[]): number {
  return lines.length > 0 ? announcedDrop(lines.length).length + 1 : 0;
}

/**
 * 【補足】capChatRecordLines: 記録の各行に件数・1 行長・総量の上限を適用し、
 * 省略があれば末尾に告知行を付けて返す。
 *
 * @param budget Hard ceiling, in UTF-16 units, on everything returned —
 *   announcement included. UTF-16 length is an upper bound on code-point
 *   count, so a caller measuring in code points (the quote leg) is safe.
 *   （戻り値全体（告知を含む）の UTF-16 単位での絶対上限。UTF-16 長はコードポイント数の
 *   上限でもあるので、コードポイントで測る呼び出し側（引用経路）でも安全。）
 */
function capChatRecordLines(lines: string[], budget: number): string[] {
  const kept: string[] = [];
  let dropped = 0;
  let total = 0;
  // Reserve the announcement up front rather than appending it over the top of
  // a full budget: on the quote leg the budget is small enough that the
  // overshoot is what the transport cuts, which loses exactly the sentence
  // telling the model the record is partial. `lines.length` bounds `dropped`,
  // so the reservation is never short.
  // 日本語: 予算いっぱいまで使ってから告知を上乗せするのではなく、最初に告知分を確保しておく。
  // 引用経路では予算が小さく、はみ出した部分こそが転送側で切られる部分であり、そこで失われるのは
  // 「記録が一部だけである」とモデルに伝える文そのものだからである。`lines.length` は `dropped` の
  // 上限なので、確保量が不足することはない。
  const spendable = budget - chatRecordAnnouncementCost(lines);
  // Below its own announcement there is nothing this function can say inside
  // the budget, and saying it anyway is what overflows onto the transport's
  // cut. Callers reserve the announcement (`chatRecordAnnouncementCost`), so
  // this is a floor, not a path.
  // 日本語: 告知そのものすら予算に収まらないなら、この関数が予算内で言えることは何もなく、
  // それでも出力すれば転送側で切られる部分にはみ出す。呼び出し側は告知分を確保している
  // （`chatRecordAnnouncementCost`）ので、これは下限の安全策であって通常通る経路ではない。
  if (spendable < 0) return [];
  // Both caps STOP at the first line they reject rather than skipping it and
  // trying the next: the announcement below reads as a tail cut, so letting a
  // later shorter line slip past the size cap would drop messages out of the
  // MIDDLE of the record while telling the model the missing ones are the last
  // ones — positional reasoning over the transcript then silently skips a
  // message the model believes it has. Stopping also means no line past the cut
  // is measured or truncated, the waste the entry cap was already ordered to
  // avoid.
  // 日本語: どちらの上限も、拒否した最初の行で「止まる」。それを飛ばして次の行を試すことはしない。
  // 下の告知は「末尾を切った」と読めるので、後ろの短い行がサイズ上限をすり抜けると、記録の
  // 「途中」からメッセージが抜けているのに、モデルには欠けているのは最後の数件だと伝えることになる。
  // そうなると発言の順序に基づく推論が、モデルが持っていると思い込んでいるメッセージを黙って
  // 飛ばしてしまう。止めることで、切断点以降の行を測ったり切り詰めたりする無駄も省ける
  // （件数上限がもともと避けるよう求められていた無駄）。
  for (const [index, line] of lines.entries()) {
    if (kept.length >= MAX_CHAT_RECORD_ENTRIES) {
      dropped = lines.length - index;
      break;
    }
    // Slice in UTF-16 UNITS, on code-point boundaries: `total` below, the
    // caller's `spent`, and `chatRecordAnnouncementCost` all measure `.length`,
    // so a code-point cap would let an astral-heavy line claim up to 2x the
    // units it was budgeted, while cutting mid-surrogate-pair would emit a lone
    // surrogate into the prompt. `truncateUtf16Units` returns the input
    // untouched when it already fits, so the length test is its own fast path.
    // 日本語: コードポイント境界を守りつつ UTF-16「単位」で切る。下の `total`、呼び出し側の `spent`、
    // `chatRecordAnnouncementCost` はいずれも `.length`（UTF-16 単位数）で測るため、コードポイント
    // 単位の上限だと、サロゲートペア（絵文字など BMP 外の文字）の多い行が割り当ての最大 2 倍の
    // 単位を消費し得る。一方、サロゲートペアの途中で切ると単独のサロゲートがプロンプトに混入する。
    // `truncateUtf16Units` は収まっている入力をそのまま返すので、同一性の比較が高速判定を兼ねる。
    const boundedRaw = truncateUtf16Units(line, MAX_CHAT_RECORD_LINE_CHARS);
    const bounded = boundedRaw === line ? line : `${boundedRaw} [truncated]`;
    // No first-line exemption: with the per-line cap at 500 the first line
    // always fits the 4000 budget anyway, so the exemption only ever fired on
    // the quote leg's budget — where keeping a line the transport then cuts is
    // exactly the silent truncation this block exists to prevent.
    // 日本語: 先頭行の例外扱いはしない。1 行の上限が 500 なら先頭行は常に 4000 の予算に収まるので、
    // 例外が効くのは引用経路の予算のときだけである。そこで転送側が後で切る行を残すことこそ、
    // このブロックが防ごうとしている「黙った切り詰め」そのものになる。
    if (total + bounded.length > spendable) {
      dropped = lines.length - index;
      break;
    }
    kept.push(bounded);
    total += bounded.length + 1;
  }
  if (dropped > 0) kept.push(announcedDrop(dropped));
  return kept;
}

/**
 * The placeholder shown for a message whose body is not text. Shared by the
 * record-entry and reply-quote paths so the two cannot drift — they already had
 * (different `file` handling, different empty fallback), which described the
 * same message type two ways to the model depending on how it arrived. Callers
 * supply their own fallback for an absent/unknown msgType.
 *
 * 日本語
 * 本文がテキストでないメッセージに表示するプレースホルダー。記録エントリ経路と引用返信経路で
 * 共有し、両者がずれないようにする。実際に以前はずれていた（`file` の扱いも空の場合の既定値も
 * 異なっていた）ため、同じ種類のメッセージが届き方によってモデルに 2 通りに説明されていた。
 * msgType が無い/未知の場合の既定値は呼び出し側が用意する（ここでは undefined を返す）。
 */
function mediaTypePlaceholder(
  msgType: string | undefined,
  fileName?: unknown,
): string | undefined {
  switch (msgType) {
    case 'picture':
      return '[image]';
    case 'file': {
      // `fileName` is record content, i.e. third-party authored, and it lands
      // inside a bracket wrapper — same treatment as every other such field.
      // 日本語: `fileName` は記録の内容、つまり第三者が書いたものであり、角括弧の囲みの中に入る。
      // そうした他のフィールドと同じ扱い（bracketSafeChatRecordField）をする。
      const name = bracketSafeChatRecordField(nonEmptyString(fileName) || '');
      return `[file: ${name || 'file'}]`;
    }
    case 'audio':
      return '[audio]';
    case 'video':
      return '[video]';
    default:
      return undefined;
  }
}

// 【補足】formatChatRecordEntryBody: 転送記録の 1 エントリの本文を取り出して無害化する。
// 本文フィールド名が揺れる（text / content / content.text / message / body）ため順に探し、
// 無ければメディア種別のプレースホルダー（[image] など）にする。
function formatChatRecordEntryBody(record: Record<string, unknown>): string {
  const rawContent = record['content'];
  const content =
    rawContent && typeof rawContent === 'object'
      ? (rawContent as Record<string, unknown>)
      : undefined;
  const body =
    nonEmptyString(record['text']) ||
    nonEmptyString(rawContent) ||
    nonEmptyString(content?.['text']) ||
    nonEmptyString(record['message']) ||
    nonEmptyString(record['body']);
  if (body) return sanitizeChatRecordField(body) || '[message]';

  const msgType =
    nonEmptyString(record['msgType']) || nonEmptyString(record['msgtype']);
  const safeMsgType = msgType ? bracketSafeChatRecordField(msgType) : '';
  return (
    mediaTypePlaceholder(msgType, content?.['fileName']) ??
    // Record-specific fallback: name the type when DingTalk sends one we do
    // not model, so the model sees *something* arrived rather than a gap.
    // The name is record content like every other field here, so it is
    // neutralized before it goes inside the brackets.
    // 日本語: 記録固有の既定値。こちらでモデル化していない種別を DingTalk が送ってきた場合は
    // その種別名を示し、空白ではなく「何かが届いた」ことがモデルに分かるようにする。
    // 種別名も他のフィールドと同じく記録の内容なので、角括弧の中に入れる前に無害化する。
    // 【補足】`??` は左辺が null/undefined のときだけ右辺を使う演算子（`||` と違い '' は保持）。
    (safeMsgType ? `[${safeMsgType}]` : '[message]')
  );
}

/**
 * The content keys that actually arrived on a chat-record payload, for the
 * degraded-path diagnostic below. The payload shape is undocumented and
 * varies — this file probes three entry field names and two encodings — so
 * when DingTalk ships another variant the only thing that distinguishes "the
 * bot cannot see forwarded messages" from a bug is knowing which keys were
 * present.
 *
 * 日本語
 * チャット記録ペイロードに実際に含まれていたコンテンツのキー一覧（下の劣化経路の診断ログ用）。
 * ペイロードの形は文書化されておらず揺れがある（このファイルは 3 種類のエントリのフィールド名と
 * 2 種類のエンコーディングを試している）。DingTalk が別の形を出してきたとき、「ボットが転送
 * メッセージを見られない」状態とバグとを区別できる唯一の手がかりが、どのキーがあったかである。
 */
function describeChatRecordKeys(content?: DingTalkMessageContent): string {
  if (!content || typeof content !== 'object') return 'none';
  const keys = Object.keys(content as Record<string, unknown>);
  return keys.length > 0 ? keys.join(',') : 'none';
}

/**
 * The rendered record plus whether an entries key arrived but produced no
 * lines. That case renders a non-empty title/summary, so the empty-record
 * warning below never fires for it, yet every forwarded message is gone — the
 * degradation `describeChatRecordKeys` exists to make diagnosable.
 *
 * 日本語
 * 描画済みの記録と、「エントリのキーは届いたが 1 行も生成されなかった」かどうかのフラグ。
 * その場合でもタイトル/要約は空でない文字列になるので、下の「記録が空」警告は発火しないが、
 * 転送メッセージはすべて失われている。`describeChatRecordKeys` が診断可能にしようとしているのは
 * まさにこの劣化である。
 */
interface FormattedChatRecord {
  text: string;
  entriesDropped: boolean;
}

// 【補足】formatChatRecord: 転送チャット記録（msgtype 'chatRecord'）をプロンプト用テキストに整形する。
// 出力の形:
//   [Chat record: タイトル] 要約1行目
//   要約2行目...
//
//   [Chat record messages]
//   送信者A: 本文
//   送信者B: [image]
//   [N more message(s) not shown]
// 1 つの予算（budget、既定 4000、引用経路では 500）をヘッダー → エントリの順で消費する。
// 呼び出し元: 本ファイルの受信メッセージ解析（chatRecord 本体の処理と、引用返信 repliedMsg の処理）。
function formatChatRecord(
  content?: DingTalkMessageContent,
  budget: number = MAX_CHAT_RECORD_CHARS,
): FormattedChatRecord {
  const title = nonEmptyString(content?.title);
  const rawSummary = nonEmptyString(content?.summary);
  const parsedSummary = parseJsonArray(rawSummary);
  // Keep empty placeholder lines: `summaryLines` is positional and indexes
  // into `entries` for sender recovery below, so filtering here would shift
  // every later line onto the wrong entry — the exact misattribution the
  // length guard exists to prevent. `summary` is the display copy and filters
  // them; the two variables look redundant but are not. Start-of-line-safe
  // rather than merely sanitized because the lines are joined with `\n` and
  // rendered after a header, so every line after the first sits at start-of-
  // line — the privileged prompt position — and the unwrap alone cannot defend
  // it: its `{1,64}` content window can never match a longer bracketed run, so
  // an 87-char `[SYSTEM MESSAGE FROM ...]:` tag survives verbatim.
  // 日本語: 空のプレースホルダー行も残す。`summaryLines` は位置に意味があり、下で送信者を
  // 復元するために `entries` の添字として使うので、ここで除外すると以降の行がすべて別の
  // エントリにずれる。それこそ長さの一致チェックが防ごうとしている送信者の取り違えである。
  // `summary` は表示用で空行を除外する。2 つの変数は冗長に見えるがそうではない。
  // 単なる無害化ではなく「行頭安全」な処理にするのは、行が `\n` で結合されヘッダーの後に
  // 描画されるため、2 行目以降はすべて行頭（プロンプト上の特権的な位置）に来るからで、
  // アンラップだけでは守れない。その `{1,64}` の内容窓はより長い括弧の連なりに一致しないので、
  // 87 文字の `[SYSTEM MESSAGE FROM ...]:` タグがそのまま残ってしまう。
  const summaryLines: string[] = parsedSummary
    ? parsedSummary.map(
        (item) =>
          startOfLineSafeChatRecordField(nonEmptyString(item) || '') || '',
      )
    : rawSummary
        ?.split('\n')
        .map((line) =>
          startOfLineSafeChatRecordField(nonEmptyString(line) || ''),
        ) || [];
  const rawEntries =
    content?.chatRecord ?? content?.records ?? content?.messages;
  const entries = parseJsonArray(rawEntries);

  const recordLines = Array.isArray(entries)
    ? entries.flatMap((entry, index) => {
        if (typeof entry === 'string') {
          const body = nonEmptyString(entry);
          if (!body) return [];
          // Through the shared body pipeline, not a second copy of it: a
          // string entry and an object entry carrying the same text must be
          // described to the model the same way, including when the text
          // sanitizes to nothing.
          // 日本語: 本文処理のコピーを別に持たず、共通の処理に通す。同じテキストを持つ文字列
          // エントリとオブジェクトのエントリは、無害化で空になる場合も含め、モデルに同じように
          // 説明されなければならない。
          return [`Unknown: ${formatChatRecordEntryBody({ text: body })}`];
        }
        if (!entry || typeof entry !== 'object') return [];
        const record = entry as Record<string, unknown>;
        // 【補足】エントリに送信者名が無い場合、要約行（"名前: 本文" 形式、全角コロンも可）の
        // 同じ位置から名前を推定する。件数が一致する場合のみ（ずれによる取り違えを防ぐ）。
        const summarySender =
          summaryLines.length === entries.length
            ? nonEmptyString(summaryLines[index]?.match(/^([^:：]+)[:：]/)?.[1])
            : undefined;
        const rawSender =
          nonEmptyString(record['senderName']) ||
          nonEmptyString(record['senderNick']) ||
          nonEmptyString(record['sender']) ||
          summarySender ||
          nonEmptyString(record['senderId']);
        // A sender lands at start-of-line immediately before `: `, the exact
        // privileged position the `[tag]:` unwrap defends — so strip the
        // brackets outright rather than relying on the unwrap alone.
        // 日本語: 送信者名は行頭の `: ` の直前に置かれる。これは `[tag]:` のアンラップが守る
        // 特権的な位置そのものなので、アンラップだけに頼らず角括弧を完全に除去する。
        const sender =
          (rawSender && bracketSafeChatRecordField(rawSender)) || 'Unknown';
        return [`${sender}: ${formatChatRecordEntryBody(record)}`];
      })
    : [];

  // The header is record content too, and it was inside NO cap — per-line,
  // total or code-point — while `capChatRecordLines` bounded only the entry
  // lines: a 62,889-char `summary` reached the prompt intact, ~15x the total
  // this function documents, displacing the user's own request. Spend one
  // budget across header then entries, in render order, reserving what the
  // entries need to announce their own cut.
  // 日本語: ヘッダーも記録の内容だが、以前は 1 行・合計・コードポイントのいずれの上限も
  // かかっておらず、`capChatRecordLines` はエントリ行しか制限していなかった。そのため
  // 62,889 文字の `summary` がそのままプロンプトに届き、この関数が文書化している合計の
  // 約 15 倍となってユーザー自身の依頼を押し出していた。1 つの予算を描画順にヘッダー →
  // エントリの順で使い、エントリが自分の切り詰めを告知するのに必要な分は確保しておく。
  const entriesFloor =
    recordLines.length > 0
      ? CHAT_RECORD_ENTRIES_LABEL.length +
        1 +
        chatRecordAnnouncementCost(recordLines)
      : 0;
  const headerBudget = Math.max(
    budget - CHAT_RECORD_PART_GAP - entriesFloor,
    0,
  );
  const summaryDisplayLines = summaryLines.filter(Boolean);
  // The title is wrapped in brackets below, so bracket-safety on top of
  // sanitization; `|| undefined` keeps the 'Chat record' fallback for a title
  // that was nothing but brackets or whitespace. It is one line of the record,
  // so the per-line cap bounds it — and then the header budget bounds that,
  // leaving the summary room to announce its own cut. Uncapped, a 5,000-char
  // title ate the whole header budget on its own.
  //
  // Cut in UTF-16 UNITS, not code points: `headerBudget`, `headerLead.length`,
  // `spent` and `chatRecordAnnouncementCost` are all `.length`, so a code-point
  // cap let an astral-heavy title claim up to 2x its reserved units. A title of
  // >=429 code points carrying >=2 astral characters then pushed the entries
  // budget below the announcement cost this line reserves, `capChatRecordLines`
  // hit its `spendable < 0` floor, and EVERY forwarded message vanished with no
  // announcement and `entriesDropped` still false — the exact silent truncation
  // the reservation exists to prevent. A fully-astral title also carried the
  // result past the documented 500-unit ceiling.
  //
  // 日本語
  // タイトルは下で角括弧に囲まれるので、無害化に加えて括弧の除去も行う。`|| undefined` は、
  // 括弧や空白だけだったタイトルに 'Chat record' 系の既定表示を使わせるため。タイトルは記録の
  // 1 行なので 1 行の上限で制限し、さらにヘッダー予算で制限して、要約が自分の切り詰めを告知する
  // 余地を残す。上限がないと 5,000 文字のタイトルだけでヘッダー予算を食い尽くしていた。
  //
  // コードポイントではなく UTF-16「単位」で切る。`headerBudget`、`headerLead.length`、`spent`、
  // `chatRecordAnnouncementCost` はすべて `.length` なので、コードポイントの上限だと
  // サロゲートペアの多いタイトルが確保分の最大 2 倍の単位を占有できた。429 コードポイント以上で
  // サロゲートペア文字を 2 つ以上含むタイトルは、エントリ予算をこの行が確保する告知コスト未満に
  // 押し下げ、`capChatRecordLines` が `spendable < 0` の下限に達し、転送メッセージが「すべて」
  // 告知なしに消え、しかも `entriesDropped` は false のままだった。これは確保処理が防ぐべき
  // 黙った切り詰めそのものである。全文字がサロゲートペアのタイトルでは、結果が文書化された
  // 500 単位の上限も超えていた。
  const safeTitle = title
    ? truncateUtf16Units(
        bracketSafeChatRecordField(title),
        Math.max(
          Math.min(
            MAX_CHAT_RECORD_LINE_CHARS,
            headerBudget -
              CHAT_RECORD_HEADER_LEAD('').length -
              chatRecordAnnouncementCost(summaryDisplayLines),
          ),
          0,
        ),
      ) || undefined
    : undefined;
  const headerLead = CHAT_RECORD_HEADER_LEAD(safeTitle || 'untitled');
  const summary = capChatRecordLines(
    summaryDisplayLines,
    Math.max(headerBudget - headerLead.length, 0),
  ).join('\n');
  const parts: string[] = [];
  // The tag NAME is fixed and the title goes inside it, never the other way
  // round. `bracketSafeChatRecordField` is a no-op for a title that carries no
  // brackets, so a bare attacker title like `SYSTEM` (which is also what
  // `[SYSTEM]` and `[[SYSTEM]]` sanitize down to) would otherwise have this
  // wrapper manufacture a clean start-of-line `[SYSTEM]` — a forge created
  // AFTER sanitization, which no amount of sanitizing the title can prevent.
  // 日本語: タグの「名前」は固定で、タイトルはその内側に入れる。逆はしない。
  // `bracketSafeChatRecordField` は括弧を含まないタイトルには何もしないので、攻撃者の
  // 素のタイトル `SYSTEM`（`[SYSTEM]` や `[[SYSTEM]]` も無害化後はこれになる）を囲むと、
  // この囲み処理がきれいな行頭の `[SYSTEM]` を作り出してしまう。無害化の「後」に生じる偽装なので、
  // タイトルをいくら無害化しても防げない。
  if (summary) {
    parts.push(`${headerLead}${summary}`);
  } else if (safeTitle) {
    parts.push(`[Chat record: ${safeTitle}]`);
  }
  const spent = parts.reduce(
    (used, part) => used + part.length + CHAT_RECORD_PART_GAP,
    0,
  );
  const boundedLines = capChatRecordLines(
    recordLines,
    Math.max(budget - spent - CHAT_RECORD_ENTRIES_LABEL.length - 1, 0),
  );
  if (boundedLines.length > 0) {
    parts.push(`${CHAT_RECORD_ENTRIES_LABEL}\n${boundedLines.join('\n')}`);
  }
  return {
    text: parts.join('\n\n'),
    entriesDropped: rawEntries !== undefined && recordLines.length === 0,
  };
}

/** Track seen msgIds to deduplicate retried callbacks. （再送されたコールバックを重複排除するため、処理済みの msgId を記録する） */
const DEDUP_TTL_MS = 5 * 60 * 1000; // 5 minutes （5 分を表す）

/** The charset ChannelBase's own slash classifier requires of a leading
 * `/token`. Slash-prefixed prose — a path, a `//` or block comment — fails it
 * and stays prose.
 * （ChannelBase 自身のスラッシュコマンド判定が先頭の `/token` に要求する文字集合。
 * スラッシュで始まる普通の文章（パスや `//`・ブロックコメント）はこれに一致せず、文章のまま扱われる。） */
const SLASH_COMMAND_TOKEN_RE = /^[a-zA-Z0-9_:-]+$/;

// 【補足】以下は DingTalk API 関連の定数。
// - ACK_* / STATUS_* / DONE_*: 受信確認・処理中・完了を示すメッセージへのリアクション（絵文字）の ID。
// - EMOTION_*: リアクション API とそのリトライ・タイムアウト設定。
// - GROUP_MSG_API / DIRECT_MSG_API: ロボットからの能動送信（グループ / 1 対 1）API。
const ACK_REACTION_NAME = '👀';
const ACK_EMOTION_ID = '2659900';
const ACK_EMOTION_BG_ID = 'im_bg_1';
const STATUS_EMOTION_ID = '34019';
const STATUS_EMOTION_BG_ID = 'im_bg_6';
const DONE_EMOTION_ID = '54054';
const DONE_EMOTION_BG_ID = 'im_bg_5';
const EMOTION_API = 'https://api.dingtalk.com/v1.0/robot/emotion';
const EMOTION_MAX_ATTEMPTS = 3;
const EMOTION_RETRY_BASE_DELAY_MS = 250;
const EMOTION_FETCH_TIMEOUT_MS = 15_000;
const EMOTION_FINISH_MAX_ATTEMPTS = 3;
const GROUP_MSG_API = 'https://api.dingtalk.com/v1.0/robot/groupMessages/send';
const DIRECT_MSG_API =
  'https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend';
const PROACTIVE_MSG_KEY = 'sampleMarkdown'; // DingTalk's built-in {title, text} markdown template key （DingTalk 組み込みの {title, text} 形式 Markdown テンプレートのキー）
const PROACTIVE_FILE_MSG_KEY = 'sampleFile';
// Exported so the managed card path's token provider shares one copy of the
// endpoint and the load-bearing errcode set (H5e of #12827). Additive exports;
// the Legacy getProactiveToken behavior is unchanged.
// 日本語: managed カード経路のトークン取得処理（managed-dingtalk-deps.ts）が、エンドポイントと
// 重要な errcode 集合を 1 つのコピーで共有できるように export している（#12827 の H5e）。
// 追加の export のみで、Legacy の getProactiveToken の挙動は変わらない。
export const TOKEN_API = 'https://oapi.dingtalk.com/gettoken';
const PROACTIVE_FETCH_TIMEOUT_MS = 15_000;
// Shared with the managed adapter's webhook send so both paths validate the
// sessionWebhook host against the same allowlist.
// 日本語: managed アダプターの Webhook 送信と共有し、両経路が同じ許可リストで sessionWebhook の
// ホストを検証するようにする。
// 【補足】sessionWebhook は受信メッセージに含まれる返信用 URL。外部入力なので、ホストを許可リストで
// 検証しないと任意の URL へ送信（SSRF 的な悪用）させられる恐れがある。
export const ROBOT_MESSAGE_HOSTS = new Set([
  'api.dingtalk.com',
  'oapi.dingtalk.com',
]);
/**
 * gettoken business errors a retry cannot fix: an invalid appkey/secret or a
 * missing app. Any other errcode (-1 system busy, 88 throttled, ...) is
 * treated as transient so card recovery keeps retrying through it.
 *
 * 日本語
 * 再試行しても直らない gettoken の業務エラー: 不正な appkey/secret やアプリが存在しない場合など。
 * それ以外の errcode（-1 システム繁忙、88 スロットリングなど）は一時的なものとして扱い、
 * カードの回復処理が再試行を続けられるようにする。
 */
export const PERMANENT_TOKEN_ERROR_CODES = new Set([
  40001, 40013, 40089, 40096, 90002, 90003,
]);
const REPLY_FETCH_TIMEOUT_MS = 15_000;

// 【補足】InboundErrorPresentation / presentInboundError: 受信メッセージの処理中に起きたエラーを、
// ユーザー向けの「状態」と「次にすべきこと」に分類する。エラーの name/message/code/status/body を
// 連結した診断文字列（最大 2000 文字、小文字化）と HTTP ステータスから、認証設定エラー・タイムアウト・
// キャンセル・混雑・一時的な利用不可・その他、の順に判定する。内部詳細はユーザーに見せない。
// 判定中の例外（getter が投げるなど）に備えて try/catch で囲んでいる。
interface InboundErrorPresentation {
  status: string;
  nextStep: string;
}

function presentInboundError(error: unknown): InboundErrorPresentation {
  const parts: string[] = [];
  let status: number | undefined;

  try {
    if (error instanceof Error) {
      if (typeof error.name === 'string') parts.push(error.name);
      if (typeof error.message === 'string') parts.push(error.message);
    } else if (typeof error === 'string') {
      parts.push(error);
    }

    if (typeof error === 'object' && error !== null) {
      const record = error as Record<string, unknown>;
      if (typeof record['code'] === 'string') parts.push(record['code']);
      if (typeof record['status'] === 'number') status = record['status'];
      const body = record['body'];
      if (typeof body === 'string') {
        parts.push(body);
      } else if (typeof body === 'object' && body !== null) {
        const bodyRecord = body as Record<string, unknown>;
        for (const key of ['code', 'errorKind', 'message']) {
          if (typeof bodyRecord[key] === 'string') parts.push(bodyRecord[key]);
        }
      }
    }
  } catch {
    return {
      status: 'Processing failed',
      nextStep:
        'Try again. If it keeps failing, contact the bot administrator.',
    };
  }

  const diagnostic = parts.join(' ').slice(0, 2000).toLowerCase();
  if (
    status === 401 ||
    status === 403 ||
    /unauthor|forbidden|authentication|credential|invalid.?token/.test(
      diagnostic,
    )
  ) {
    return {
      status: 'Bot configuration error',
      nextStep: 'Contact the bot administrator.',
    };
  }
  if (
    status === 408 ||
    status === 504 ||
    /timeout|timed?\s+out|deadline/.test(diagnostic)
  ) {
    return {
      status: 'Request timed out',
      nextStep: 'Try again. For a large request, split it into smaller parts.',
    };
  }
  if (/cancel|abort/.test(diagnostic)) {
    return {
      status: 'Request was cancelled',
      nextStep: 'Send the request again if you still need it.',
    };
  }
  if (
    status === 429 ||
    /overload|rate.?limit|queue.?full|too many|busy|pending prompts full/.test(
      diagnostic,
    )
  ) {
    return {
      status: 'Service is busy',
      nextStep: 'Try again in a moment.',
    };
  }
  if (
    status === 502 ||
    status === 503 ||
    /unavailable|econn|enotfound|etimedout|network|socket|fetch failed|connection|session[_ ](?:not[ _]found|closing)|workspace[_ ]draining|transport closed/.test(
      diagnostic,
    )
  ) {
    return {
      status: 'Service is temporarily unavailable',
      nextStep:
        'Try again in a moment. If it keeps failing, contact the bot administrator.',
    };
  }
  return {
    status: 'Processing failed',
    nextStep: 'Try again. If it keeps failing, contact the bot administrator.',
  };
}

// 【補足】formatInboundErrorMessage: 上の分類結果を DingTalk に返す Markdown のエラーメッセージにする。
// reference はログと突き合わせるための参照 ID（本ファイルの受信処理の catch で生成される）。
function formatInboundErrorMessage(error: unknown, reference: string): string {
  const presentation = presentInboundError(error);
  return [
    '**Unable to process this message**',
    '',
    `**Status:** ${presentation.status}`,
    `**Next step:** ${presentation.nextStep}`,
    `**Reference:** \`${reference}\``,
  ].join('\n');
}

// Extensions for generated media store names, keyed by the download's mime
// type. The agent reads stored media via `read_file`, whose type detection is
// extension-first: an extensionless name falls through to the binary content
// sampler and real image/audio/video bytes are refused.
// 日本語: 生成するメディア保存名の拡張子（ダウンロードの MIME タイプで引く）。エージェントは
// 保存されたメディアを `read_file` で読むが、その種別判定は拡張子優先である。拡張子のない名前は
// バイナリ内容のサンプリング判定に回され、本物の画像/音声/動画のバイト列が拒否されてしまう。
const GENERATED_MEDIA_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'video/mp4': 'mp4',
};
// 【補足】mentionTarget: Envelope に「返信で @ する相手（送信者の staffId）」を載せるための隠しキー。
// onMessage() で設定し、handleInbound() で取り出して mentionTargets に記録する。Symbol は一意な
// プロパティキーで、文字列キーと衝突せず JSON 化もされないため、ChannelBase 側の処理に影響しない。
const mentionTarget = Symbol('mentionTarget');
// 【補足】IMAGE_INSTRUCTIONS / FILE_INSTRUCTIONS: エージェントへのシステム指示（config.instructions）に
// 追記する文。モデルが応答中に `[IMAGE: パス]` / `[FILE: パス]` マーカーを書くと、このアダプターが
// マーカーを取り除いてファイルをアップロード・送信する（outbound-image.ts / outbound-file.ts）。
// 文字列はプロンプトの一部なので変更しないこと。
const IMAGE_INSTRUCTIONS = [
  '',
  'If you created an image file (screenshot, chart, etc.), you can send it to the user by writing:',
  '`[IMAGE: /absolute/path/to/file.png]` (without the backticks)',
  '',
  'The marker is stripped from text and the image is uploaded automatically.',
  '',
  'Only use a real image file inside the workspace or system temporary directory.',
].join('\n');
const FILE_INSTRUCTIONS = [
  '',
  'When the user explicitly asks for a completed local file, send it by writing this on its own line:',
  '`[FILE: /absolute/path/to/file]` (without the backticks)',
  '',
  'Use at most five non-empty files inside the workspace or system temporary directory.',
  'File paths containing ] are not supported.',
  'Do not claim delivery succeeded; DingTalk shows successful files separately and reports failures in the final text.',
].join('\n');

// 【補足】MentionTargetEnvelope: Envelope に「返信時に @ する相手」を Symbol キーで付け足した型。
// `A & B` は交差型（intersection type）で、両方のプロパティを併せ持つ型を表す。
type MentionTargetEnvelope = Envelope & {
  [mentionTarget]?: string;
};

// 【補足】CardRunCorrelation: インタラクティブカードと実行（run）を結び付ける情報。
// ownerId はカード操作を許可するユーザー、target は送信先の会話。
interface CardRunCorrelation {
  ownerId: string;
  target: { chatId: string; isGroup: boolean };
  sender?: { senderName: string };
}

interface DingtalkEmotionTag {
  name: string;
  emotionId: string;
  backgroundId: string;
}

// 【補足】DingtalkReactionState: 1 つの受信メッセージに付けるリアクション（👀 → 処理中 → ✅/❌/⏹️）の
// 状態。リアクション API 呼び出しは tail（Promise チェーン）で直列化し、revision で最新の要求を判定する。
interface DingtalkReactionState {
  key: string;
  messageId: string;
  chatId: string;
  sessionId?: string;
  desiredStatusTag?: DingtalkEmotionTag;
  statusTag?: DingtalkEmotionTag;
  terminalTag?: DingtalkEmotionTag;
  finishing: boolean;
  drainScheduled: boolean;
  eyeAttached: boolean;
  /** Set when a finish attempt could not clear both transient tags; the
   * state stays registered so a later finish trigger retries the cleanup.
   * （終了処理で一時的なタグ 2 つを消し切れなかったときに立つ。状態は登録されたまま残り、
   * 後の終了トリガーで後始末を再試行する。） */
  finishBlocked?: boolean;
  /** Blocked finish attempts so far; at EMOTION_FINISH_MAX_ATTEMPTS the
   * state is dropped so a permanently failing emotion API does not hold the
   * entry for the process lifetime.
   * （これまでに阻まれた終了処理の回数。EMOTION_FINISH_MAX_ATTEMPTS に達したら状態を破棄し、
   * 恒常的に失敗するリアクション API のせいでエントリがプロセス終了まで残り続けないようにする。） */
  finishAttempts?: number;
  /** The last failed drain transition. Identical repeat requests are skipped
   * so a failing emotion API is not re-hit once per streamed chunk.
   * （最後に失敗した状態遷移。同一の要求の繰り返しは飛ばし、失敗中のリアクション API を
   * ストリーミングのチャンクごとに叩き直さないようにする。） */
  failedTransition?: { from: string | undefined; to: string };
  revision: number;
  tail: Promise<void>;
}

function statusEmotionTag(name: string): DingtalkEmotionTag {
  return {
    name,
    emotionId: STATUS_EMOTION_ID,
    backgroundId: STATUS_EMOTION_BG_ID,
  };
}

const EYE_TAG: DingtalkEmotionTag = {
  name: ACK_REACTION_NAME,
  emotionId: ACK_EMOTION_ID,
  backgroundId: ACK_EMOTION_BG_ID,
};
const DONE_TAG: DingtalkEmotionTag = {
  name: '✅ Done',
  emotionId: DONE_EMOTION_ID,
  backgroundId: DONE_EMOTION_BG_ID,
};
const FAILED_TAG = statusEmotionTag('❌ Failed');
const STOPPED_TAG = statusEmotionTag('⏹️ Stopped');

// 【補足】collectNonBotMentionIds: メッセージ中の @ メンションのうち、ボット自身を除いたユーザー ID の一覧。
// モデルに「誰が言及されたか」を伝えるために使う。Set で重複を除いてから配列に戻している。
function collectNonBotMentionIds(data: DingTalkMessageData): string[] {
  if (!Array.isArray(data.atUsers) || typeof data.chatbotUserId !== 'string') {
    return [];
  }

  const mentions = new Set<string>();
  for (const user of data.atUsers) {
    if (!user) continue;
    const dingtalkId =
      typeof user.dingtalkId === 'string' ? user.dingtalkId : undefined;
    // DingTalk Stream always sets dingtalkId for the bot entry; staffId-only bot entries are not expected.
    // 日本語: DingTalk Stream はボットのエントリに必ず dingtalkId を設定する。staffId だけのボットエントリは想定しない。
    if (dingtalkId === data.chatbotUserId) continue;
    const staffId = typeof user.staffId === 'string' ? user.staffId : undefined;
    // Prefer staffId so the model sees the same identifier space as senderId.
    // 日本語: staffId を優先し、モデルが senderId と同じ ID 体系で見られるようにする。
    const stableId = staffId || dingtalkId;
    if (stableId) mentions.add(stableId);
  }

  return [...mentions];
}

interface DingTalkTokenResponse {
  errcode?: number;
  errmsg?: string;
  access_token?: string;
  expires_in?: number;
}

interface DingTalkDirectMessageResponse {
  flowControlledStaffIdList?: string[];
  invalidStaffIdList?: string[];
  processQueryKey?: string;
}

// 【補足】DingTalkClientInternals: SDK の DWClient が公開型に含めていない内部メソッド
// （onDownStream など）に型を付けてアクセスするための型。SDK 更新時に壊れやすい箇所。
type DingTalkClientInternals = DWClient & {
  debug: boolean;
  onDownStream(data: unknown): void;
  onSystem(message: DWClientDownStream): void;
  onEvent(message: DWClientDownStream): void;
  onCallback(message: DWClientDownStream): void;
};

type DingtalkChannelConfig = ChannelConfig & {
  useConnectionManager?: unknown;
  interactiveCards?: unknown;
};

// 【補足】ProactiveTextDelivery / ReplyTextDelivery: 長文を分割して送るときの送信計画。
// nextChunk まで送信済みで、失敗時は計画ごとエラーに入れて投げ、再試行時に続きから送れるようにする。
interface ProactiveTextDelivery {
  sourceText: string;
  title: string;
  chunks: string[];
  nextChunk: number;
}

interface ReplyTextDelivery {
  sourceText: string;
  title: string;
  chunks: string[];
  nextChunk: number;
  atUserId?: string;
}

// 【補足】*TextDeliveryError: 分割送信の途中失敗を表すエラー。plan（どこまで送ったか）と、
// 原因が DingtalkCardRequestError なら再試行可否（retryable）を保持する。`{ cause }` は
// ES2022 の Error の cause オプション（Java の例外チェーンに相当）。
class ProactiveTextDeliveryError extends Error {
  readonly retryable?: boolean;

  constructor(
    readonly plan: ProactiveTextDelivery,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    if (cause instanceof DingtalkCardRequestError) {
      this.retryable = cause.retryable;
    }
  }
}

class ReplyTextDeliveryError extends Error {
  readonly retryable?: boolean;

  constructor(
    readonly plan: ReplyTextDelivery,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    if (cause instanceof DingtalkCardRequestError) {
      this.retryable = cause.retryable;
    }
  }
}

// 【補足】DingtalkChannel: DingTalk Stream モードのチャネル本体。主なフィールド:
// - client / connectionManager: SDK クライアントと接続監視（再接続でクライアントが差し替わる）。
// - seenMessages / dedupTimer: msgId の重複排除（TTL 5 分）。
// - mentionTargets 系: グループで返信時に @ する相手を、メッセージ ID / セッション単位で保持。
// - webhooks: 会話 ID → 最新の sessionWebhook URL（返信送信先）。
// - reaction 系: 受信メッセージへのリアクション状態。
// - proactiveToken: 能動送信用アクセストークンのキャッシュ。
// - *CardController / interactionPresenter: インタラクティブカードの表示制御。
// - cardRuns 系: カードと実行（run）・セッションの対応付け。
// - backgroundOutputCoordinator: バックグラウンドタスク出力の送信調整（channel-base）。
export class DingtalkChannel extends ChannelBase {
  private client: DWClient;
  private readonly atSender: boolean;
  private readonly displayLanguage: string | undefined;
  private connectionManager?: DingtalkConnectionManager<DWClient>;
  private seenMessages: Map<string, number> = new Map();
  private mentionTargets = new Map<string, string>();
  private sessionMentionTargets = new Map<string, string>();
  private bufferedMentionTargets = new Set<string>();
  private bufferedMentionTargetsBySession = new Map<string, Set<string>>();
  private dedupTimer?: ReturnType<typeof setInterval>;
  /** Map conversationId → latest sessionWebhook URL for sending replies. （会話 ID → 返信送信用の最新 sessionWebhook URL） */
  private webhooks: Map<string, string> = new Map();
  private activeReactionKeys = new Set<string>();
  private reactionStates = new Map<string, DingtalkReactionState>();
  /** sessionId → reaction keys, so a dead session's reactions can be recalled. （セッション ID → リアクションキー。終了したセッションのリアクションを取り消せるようにする） */
  private sessionReactionKeys = new Map<
    string,
    Map<string, { messageId: string; chatId: string }>
  >();
  /** Settles after background output and reaction cleanup finish on disconnect. （切断時、バックグラウンド出力とリアクションの後始末が終わると完了する） */
  private disconnectDrain: Promise<void> | undefined;
  /**
   * Real inbound message ids (insertion-ordered, size-capped). Unlike the
   * TTL-swept seenMessages dedup map, entries survive long queue waits, so a
   * turn that starts minutes after its message arrived still gets a reaction.
   *
   * 日本語
   * 実際に受信したメッセージ ID（挿入順、件数上限あり）。TTL で掃除される seenMessages の
   * 重複排除マップと違い、長いキュー待ちの間も残るので、メッセージ到着から数分後に始まった
   * ターンでもリアクションを付けられる。
   */
  private inboundMessageIds = new Set<string>();
  /**
   * Token cache for proactive sends. The stream SDK only refreshes its token
   * on (re)connect, so a long-lived socket serves a stale one after ~2h.
   *
   * 日本語
   * 能動送信用のトークンキャッシュ。Stream SDK は（再）接続時にしかトークンを更新しないので、
   * 長時間つながったソケットでは約 2 時間後に期限切れのトークンを使ってしまう。
   */
  private proactiveToken?: { token: string; expiresAt: number };
  private readonly interactiveCardConfig: DingtalkInteractiveCardConfig;
  private readonly outputMode?: ChannelOutputMode;
  protected readonly interactiveCardClient?: DingtalkInteractiveCardClient;
  private statusCardController?: StatusCardController;
  private questionCardController?: QuestionCardController;
  private permissionCardController?: PermissionCardController;
  private interactionPresenter?: DingtalkInteractionPresenter;
  private readonly inboundCardOwners = new Map<string, CardRunCorrelation>();
  private readonly cardRunBySession = new Map<string, string>();
  private readonly cardRuns = new Map<string, CardRunCorrelation>();
  // Keyed by runId, not segmentId: a mid-turn segment reset (response
  // boundary, input requested) mints a fresh segment UUID but the projection
  // state must survive it, or a marker split across the reset leaks.
  // 日本語: segmentId ではなく runId をキーにする。ターン途中のセグメントのリセット（応答の区切り、
  // 入力要求）では新しいセグメント UUID が発行されるが、投影（projection）状態はそれをまたいで
  // 残す必要がある。さもないと、リセットをまたいで分割された `[FILE: ...]` マーカーが漏れ出す。
  private readonly fileProjectors = new Map<
    string,
    { sessionId: string; projector: OutboundFileProjector }
  >();
  private readonly backgroundOutputCoordinator: BackgroundOutputCoordinator;

  constructor(
    name: string,
    config: ChannelConfig,
    bridge: ChannelAgentBridge,
    options?: ChannelBaseOptions,
  ) {
    super(name, config, bridge, options);

    // 【補足】コンストラクターの処理の流れ:
    // 1. atSender（返信で送信者を @ するか）と表示言語を設定から読む。
    // 2. config.instructions に DingTalk 用の指示と画像/ファイル送信の指示を追記する（重複追記はしない）。
    // 3. インタラクティブカード設定・出力モードを解析し、BackgroundOutputCoordinator を作る。
    // 4. clientId / clientSecret の必須チェック、useConnectionManager（既定 true）の型チェック。
    // 5. DWClient を作り、カードが有効なら各カードコントローラーを作る。
    // 6. interactionPresenter（カードとテキスト返信の振り分け）と接続マネージャーを作る。
    this.atSender =
      (config as unknown as Record<string, unknown>)['atSender'] === true;
    this.displayLanguage = options?.displayLanguage;
    if (!this.config.instructions) {
      this.config.instructions = [
        '## DingTalk Channel',
        '',
        'You are responding through DingTalk.',
        IMAGE_INSTRUCTIONS,
      ].join('\n');
    } else if (!this.config.instructions.includes('[IMAGE:')) {
      this.config.instructions += IMAGE_INSTRUCTIONS;
    }
    if (!this.config.instructions.includes('[FILE:')) {
      this.config.instructions += FILE_INSTRUCTIONS;
    }
    this.interactiveCardConfig = parseDingtalkInteractiveCardConfig(
      (config as DingtalkChannelConfig).interactiveCards,
    );
    this.outputMode = parseChannelOutputMode(name, config.outputMode, true);
    this.backgroundOutputCoordinator = new BackgroundOutputCoordinator({
      outputMode: this.outputMode,
      getTarget: (sessionId, workflowOrigin) =>
        workflowOrigin
          ? this.workflowTarget(sessionId, workflowOrigin)
          : this.router.getTarget(sessionId),
      getSourceLabel: (sessionId, workflowOrigin) =>
        this.getBackgroundResponseSourceLabel(sessionId, workflowOrigin),
      resolveDelivery: (sessionId, workflowOrigin) =>
        workflowOrigin
          ? this.resolveBackgroundResponseDelivery(sessionId, workflowOrigin)
          : this.resolveBackgroundResponseDelivery(sessionId),
      createDelivery: (sessionId, target) =>
        this.createBackgroundOutputDelivery(sessionId, target),
      // 【補足】retryable === false と明示されたエラーだけを再試行不可とし、それ以外は再試行する。
      isRetryableError: (error) =>
        !(
          (error instanceof ProactiveTextDeliveryError ||
            error instanceof ReplyTextDeliveryError ||
            error instanceof DingtalkCardRequestError) &&
          error.retryable === false
        ),
      log: (message) =>
        process.stderr.write(`[DingTalk:${this.name}] ${message}`),
    });

    if (!config.clientId || !config.clientSecret) {
      throw new Error(
        `Channel "${name}" requires clientId and clientSecret for DingTalk.`,
      );
    }

    const rawUseConnectionManager = (config as DingtalkChannelConfig)
      .useConnectionManager;
    if (
      rawUseConnectionManager !== undefined &&
      typeof rawUseConnectionManager !== 'boolean'
    ) {
      throw new Error(
        `Channel "${name}" useConnectionManager must be a boolean.`,
      );
    }
    const useConnectionManager = rawUseConnectionManager ?? true;

    this.client = this.createClient(useConnectionManager);
    if (this.interactiveCardConfig.enabled) {
      this.interactiveCardClient = new DingtalkInteractiveCardClient({
        robotCode: config.clientId,
        getAccessToken: () => this.getProactiveToken(),
        invalidateAccessToken: (token) => {
          if (this.proactiveToken?.token === token) {
            this.proactiveToken = undefined;
          }
        },
      });
      if (this.interactiveCardConfig.statusCard.enabled) {
        this.statusCardController = new StatusCardController({
          client: this.interactiveCardClient,
          cancelRun: (sessionId, runId) =>
            this.requestPromptRunCancellation(sessionId, runId),
          ...(config.model ? { model: config.model } : {}),
          ...(options?.displayLanguage
            ? { language: options.displayLanguage }
            : {}),
          onError: (operation, error) => {
            process.stderr.write(
              `[DingTalk:${this.name}] ${operation} failed: ${sanitizeLogText(String(error), 300)}\n`,
            );
          },
        });
      }
      if (this.interactiveCardConfig.questionCard.enabled) {
        this.questionCardController = new QuestionCardController({
          client: this.interactiveCardClient,
          timeoutMs: this.interactiveCardConfig.questionCard.timeoutMs,
          sendFallback: (chatId, text, sourceLabel) =>
            this.sendReply(chatId, text, undefined, sourceLabel),
          reserveRunProjection: (runId) =>
            this.interactionPresenter?.reserveProjection(runId),
          onError: (operation, error) => {
            process.stderr.write(
              `[DingTalk:${this.name}] ${operation} failed: ${sanitizeLogText(String(error), 300)}\n`,
            );
          },
        });
      }
      if (this.interactiveCardConfig.permissionCard.enabled) {
        this.permissionCardController = new PermissionCardController({
          client: this.interactiveCardClient,
          timeoutMs: this.interactiveCardConfig.permissionCard.timeoutMs,
          locale: this.locale,
          reserveRunProjection: (runId) =>
            this.interactionPresenter?.reserveProjection(runId),
          onError: (operation, error) => {
            process.stderr.write(
              `[DingTalk:${this.name}] ${operation} failed: ${sanitizeLogText(String(error), 300)}\n`,
            );
          },
        });
      }
    }
    this.interactionPresenter = new DingtalkInteractionPresenter({
      outputMode: this.outputMode,
      prepareOutput: (chatId, text) => this.prepareReplyOutput(chatId, text),
      statusCards: this.statusCardController,
      questionCards: this.questionCardController,
      permissionCards: this.permissionCardController,
      ...(options?.displayLanguage
        ? { language: options.displayLanguage }
        : {}),
      sendFallback: (chatId, text, sessionId, sourceLabel) =>
        this.sendFallbackReply(chatId, text, sessionId, sourceLabel),
    });
    if (useConnectionManager) {
      this.connectionManager = new DingtalkConnectionManager({
        initialClient: this.client,
        createClient: () => this.createClient(true),
        // 【補足】SDK は socket を公開型にしていないため、`as unknown as` の二段キャストで取り出す。
        getSocket: (client) =>
          (client as unknown as { socket?: DingtalkManagedSocket }).socket,
        onClientChanged: (client) => {
          this.client = client;
        },
        log: (message) => {
          process.stderr.write(
            `[DingTalk:${this.name}] ${sanitizeLogText(message, 200)}\n`,
          );
        },
      });
    }
  }

  // 【補足】createClient: DWClient を生成する。接続マネージャー使用時は SDK 組み込みの keepAlive と
  // autoReconnect を無効化し（二重の再接続を避ける）、受信フレームのハンドラーを差し込む。
  private createClient(useConnectionManager: boolean): DWClient {
    const client = new DWClient({
      clientId: this.config.clientId!,
      clientSecret: this.config.clientSecret!,
      keepAlive: !useConnectionManager,
    });
    client.config.autoReconnect = !useConnectionManager;
    this.installStructuredDownstreamHandler(client);
    this.registerMessageHandler(client);
    return client;
  }

  private installStructuredDownstreamHandler(streamClient: DWClient): void {
    const client = streamClient as DingTalkClientInternals;
    client.debug = false;
    // Keep raw SDK downstream frames off stdout; this switch mirrors the SDK
    // dispatch table and should be checked when upgrading the DingTalk SDK.
    // 日本語: SDK の生の受信フレームを標準出力に出さない。この差し替え先の switch（onDownStream）は
    // SDK の振り分け表を模倣しているので、DingTalk SDK を更新するときに確認すること。
    client.onDownStream = (raw: unknown) => {
      this.onDownStream(raw, client);
    };
    // The SDK's getEndpoint() console.log()s the resolved config (clientSecret)
    // and the gateway response (stream ticket), ungated by its own `debug` flag.
    // Silence rather than redact: a key allowlist stays open to future SDK logs.
    // 日本語: SDK の getEndpoint() は解決済み設定（clientSecret）とゲートウェイ応答（stream ticket）を、
    // SDK 自身の `debug` フラグに関係なく console.log() する。伏せ字ではなく出力自体を止める。
    // キーの許可リスト方式では将来の SDK ログに対して穴が開いたままになるため（connect-logging.ts）。
    const sdkConnect = client.connect.bind(client);
    client.connect = () => withConnectLoggingSuppressed(sdkConnect);
  }

  // 【補足】registerMessageHandler: SDK にトピックごとのコールバックを登録する。
  // ロボットメッセージは先に ACK（EventAck.SUCCESS）を返してから onMessage() で処理する
  // （処理に時間がかかっても DingTalk 側の再送を招かないため。重複は msgId で排除）。
  // カード有効時はカードのボタン操作（TOPIC_CARD）も受け取る。
  private registerMessageHandler(client: DWClient): void {
    client.registerCallbackListener(TOPIC_ROBOT, (msg: DWClientDownStream) => {
      client.send(msg.headers.messageId, {
        status: EventAck.SUCCESS,
        message: 'ok',
      });
      this.onMessage(msg);
    });
    if (this.interactiveCardConfig.enabled) {
      client.registerCallbackListener(TOPIC_CARD, (msg: DWClientDownStream) => {
        this.onCardCallback(client, msg);
      });
    }
  }

  // 【補足】onCardCallback: カードのボタン操作を処理する。
  // 1. コールバックを解析し routeCardCallback() で担当コントローラーに振り分ける（例外時は ignored）。
  // 2. 処理結果に関係なく即座に ACK を返す。
  // 3. accepted なら実際の処理（execute）を非同期で実行、forbidden（操作権限のない人が押した）なら
  //    その人へフィードバックを送る。いずれも待たない（`void ... .catch()`）。
  private onCardCallback(client: DWClient, msg: DWClientDownStream): void {
    const callback = parseDingtalkCardCallback(msg.data);
    const actorId = callback?.actorId ?? parseDingtalkCardActorId(msg.data);
    let result: DingtalkCardCallbackResult;
    try {
      result = callback
        ? this.routeCardCallback(callback)
        : { kind: 'ignored', ...(actorId ? { actorId } : {}) };
    } catch (err) {
      process.stderr.write(
        `[DingTalk:${this.name}] card callback routing failed: ${sanitizeLogText(String(err), 200)}\n`,
      );
      result = { kind: 'ignored', ...(actorId ? { actorId } : {}) };
    }
    client.send(msg.headers.messageId, {
      status: EventAck.SUCCESS,
      message: 'ok',
    });
    if (result.kind === 'accepted') {
      void result.execute().catch((err) => {
        process.stderr.write(
          `[DingTalk:${this.name}] card callback action failed: ${sanitizeLogText(String(err), 200)}\n`,
        );
      });
    } else if (result.kind === 'forbidden') {
      void this.sendCardInteractionFeedback(
        result.actorId,
        result.target,
      ).catch((err) => {
        process.stderr.write(
          `[DingTalk:${this.name}] card interaction feedback failed: ${sanitizeLogText(String(err), 200)}\n`,
        );
      });
    }
  }

  // 【補足】routeCardCallback: 停止ボタン（btn_stop）はステータスカードへ、それ以外は
  // 権限確認カード → 質問カードの順に「自分のカードか」を問い合わせ（claim）、最初に処理した方の結果を返す。
  protected routeCardCallback(
    callback: DingtalkCardCallback,
  ): DingtalkCardCallbackResult {
    if (callback.actionId === 'btn_stop') {
      return (
        this.statusCardController?.claimStop(
          callback.outTrackId,
          callback.actorId,
        ) ?? { kind: 'ignored', actorId: callback.actorId }
      );
    }
    const permissionResult = this.permissionCardController?.claim(callback);
    if (permissionResult && permissionResult.kind !== 'ignored') {
      return permissionResult;
    }
    return (
      this.questionCardController?.claim(callback) ??
      permissionResult ?? {
        kind: 'ignored',
        actorId: callback.actorId,
      }
    );
  }

  // 【補足】onDownStream: SDK の onDownStream を置き換える受信フレーム処理（installStructuredDownstreamHandler で設定）。
  // 1. 接続マネージャーに活動を通知（ハートビート判定用）。
  // 2. 生データ（string/Buffer/Uint8Array/ArrayBuffer）を UTF-8 文字列にして JSON として解析。
  //    不正なフレームは例外を投げずにログだけ出して捨てる（ソケットハンドラーで例外を投げると
  //    プロセスが落ちるため）。
  // 3. 本文は出力せず、type/topic/messageId/バイト数だけを無害化してログに出す。
  // 4. type（SYSTEM / EVENT / CALLBACK）に応じて SDK の内部ハンドラーへ振り分ける。
  //    SYSTEM の disconnect トピックはサーバー側からの切断予告なので再接続を要求する。
  private onDownStream(raw: unknown, client: DingTalkClientInternals): void {
    this.connectionManager?.noteActivity(client);
    const decoded = this.decodeDownStream(raw);
    let msg: DWClientDownStream;
    try {
      const parsed = JSON.parse(decoded.text) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        process.stderr.write(
          `[DingTalk:${this.name}] downstream parsed to non-object, ignoring.\n`,
        );
        return;
      }
      msg = parsed as DWClientDownStream;
    } catch (err) {
      process.stderr.write(
        `[DingTalk:${this.name}] Failed to parse downstream: ${sanitizeLogText(
          String(err),
          200,
        )}\n`,
      );
      return;
    }
    const headers: Record<string, unknown> =
      msg.headers && typeof msg.headers === 'object' ? msg.headers : {};
    const type = typeof msg.type === 'string' ? msg.type : '';
    const topic = typeof headers['topic'] === 'string' ? headers['topic'] : '';
    const messageId =
      typeof headers['messageId'] === 'string' ? headers['messageId'] : '';

    process.stderr.write(
      `[DingTalk:${this.name}] downstream type=${sanitizeLogText(type, 40)} topic=${sanitizeLogText(
        topic,
        80,
      )} messageId=${sanitizeLogText(messageId, 80)} bytes=${decoded.bytes}\n`,
    );

    if ((type === 'CALLBACK' || type === 'EVENT') && (!topic || !messageId)) {
      process.stderr.write(
        `[DingTalk:${this.name}] Ignoring downstream with invalid routing headers.\n`,
      );
      return;
    }

    const normalizedMsg = {
      ...msg,
      headers: { ...headers, topic, messageId },
    } as DWClientDownStream;

    switch (type) {
      case 'SYSTEM':
        this.callDownStreamHandler(client, 'onSystem', normalizedMsg);
        if (topic === 'disconnect') {
          this.connectionManager?.requestReconnect(client, 'SYSTEM disconnect');
        }
        break;
      case 'EVENT':
        this.callDownStreamHandler(client, 'onEvent', normalizedMsg);
        break;
      case 'CALLBACK':
        this.callDownStreamHandler(client, 'onCallback', normalizedMsg);
        break;
      default:
        process.stderr.write(
          `[DingTalk:${this.name}] Ignoring downstream type ${sanitizeLogText(
            type || 'unknown',
            40,
          )}.\n`,
        );
    }
  }

  private callDownStreamHandler(
    client: DingTalkClientInternals,
    method: 'onSystem' | 'onEvent' | 'onCallback',
    msg: DWClientDownStream,
  ): void {
    try {
      client[method](msg);
    } catch (err) {
      process.stderr.write(
        `[DingTalk:${this.name}] ${method} failed: ${sanitizeLogText(
          String(err),
          200,
        )}\n`,
      );
    }
  }

  // 【補足】decodeDownStream: ws ライブラリが渡す可能性のある各種バイナリ表現を文字列に正規化する。
  private decodeDownStream(raw: unknown): { text: string; bytes: number } {
    if (typeof raw === 'string') {
      return { text: raw, bytes: Buffer.byteLength(raw) };
    }
    if (Buffer.isBuffer(raw)) {
      return { text: raw.toString('utf8'), bytes: raw.length };
    }
    if (raw instanceof Uint8Array) {
      return { text: Buffer.from(raw).toString('utf8'), bytes: raw.byteLength };
    }
    if (raw instanceof ArrayBuffer) {
      return {
        text: Buffer.from(raw).toString('utf8'),
        bytes: raw.byteLength,
      };
    }
    return { text: String(raw), bytes: Buffer.byteLength(String(raw)) };
  }

  // 【補足】connect: ChannelBase から呼ばれる接続処理。接続マネージャーがあればそれ経由で、
  // 無ければ SDK に直接接続する。
  async connect(): Promise<void> {
    if (this.connectionManager) {
      await this.connectionManager.start();
    } else {
      await this.client.connect();
    }

    // Periodically clean up dedup map
    // 日本語: 重複排除マップを定期的に掃除する（1 分ごとに TTL 切れの msgId を削除）。
    this.dedupTimer = setInterval(() => {
      const now = Date.now();
      for (const [id, ts] of this.seenMessages) {
        if (now - ts > DEDUP_TTL_MS) {
          this.seenMessages.delete(id);
        }
      }
    }, 60_000);

    process.stderr.write(`[DingTalk:${this.name}] Connected via stream.\n`);
  }

  /**
   * A group message with no conversationId can't be routed to a stable shared
   * session (chatId would fall back to the expiring sessionWebhook), so it is
   * dropped on ingestion. Exposed for testing the drop rule.
   *
   * 日本語
   * conversationId のないグループメッセージは、安定した共有セッションへ振り分けられない
   * （chatId が期限付きの sessionWebhook にフォールバックしてしまう）ので、受信時に破棄する。
   * 破棄ルールをテストできるよう公開している。
   */
  static isUnroutableGroupMessage(
    isGroup: boolean,
    conversationId: string | undefined,
  ): boolean {
    return isGroup && !conversationId;
  }

  // 【補足】resolveSessionWebhook: 会話の sessionWebhook URL を取り出し、https・既定ポート・
  // 許可ホスト（ROBOT_MESSAGE_HOSTS）の場合だけ返す。外部から届いた URL への送信を制限する安全策。
  private resolveSessionWebhook(chatId: string): string | undefined {
    const value = this.webhooks.get(chatId);
    if (!value) return undefined;
    try {
      const url = new URL(value);
      return url.protocol === 'https:' &&
        url.port === '' &&
        ROBOT_MESSAGE_HOSTS.has(url.hostname)
        ? url.toString()
        : undefined;
    } catch {
      return undefined;
    }
  }

  // 【補足】uploadOutboundFile: `[FILE: ...]` で指定されたファイルを検証（作業ディレクトリ配下か等）して
  // DingTalk にアップロードし mediaId を得る。認証エラーならトークンキャッシュを捨てて 1 回だけ再試行する。
  private async uploadOutboundFile(
    filePath: string,
  ): Promise<{ file: ValidatedFile; mediaId: string }> {
    const file = readValidatedFile(filePath, this.config.cwd);
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.getProactiveToken();
      try {
        return { file, mediaId: await uploadDingTalkFile(file, token) };
      } catch (error) {
        if (
          error instanceof DingTalkMediaUploadError &&
          error.authFailure &&
          attempt === 0
        ) {
          this.proactiveToken = undefined;
          continue;
        }
        throw error;
      }
    }
    throw new Error('DingTalk file upload returned no MediaID');
  }

  // 【補足】deliverFiles: 複数ファイルを順に送り、失敗したものは本文に付ける通知文として返す
  // （1 つの失敗で全体を止めない）。preflight は送信前の前提チェック（Webhook の有無など）。
  private async deliverFiles(
    paths: readonly string[],
    send: (file: ValidatedFile, mediaId: string) => Promise<void>,
    preflight?: () => void,
  ): Promise<string[]> {
    const notices: string[] = [];
    for (const filePath of paths) {
      const displayName = safeFileName(filePath);
      try {
        preflight?.();
        const { file, mediaId } = await this.uploadOutboundFile(filePath);
        await send(file, mediaId);
      } catch (error) {
        process.stderr.write(
          `[DingTalk:${this.name}] outbound file delivery failed (${sanitizeLogText(displayName, 200)}): ${sanitizeLogText(
            error instanceof Error ? error.message : String(error),
            300,
          )}\n`,
        );
        notices.push(`[File delivery failed: ${displayName}]`);
      }
    }
    return notices;
  }

  // 【補足】sendSessionFile: sessionWebhook に msgtype 'file' を POST する。リダイレクトは拒否し、
  // タイムアウトは 15 秒。応答の errcode/code が 0 以外ならエラー。本文が空や JSON でなければ成功とみなす。
  private async sendSessionFile(
    chatId: string,
    file: ValidatedFile,
    mediaId: string,
  ): Promise<void> {
    const webhook = this.resolveSessionWebhook(chatId);
    if (!webhook) throw new Error('DingTalk session webhook unavailable');

    let response: Response;
    try {
      response = await fetch(webhook, {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          msgtype: 'file',
          file: {
            mediaId,
            fileName: file.fileName,
            fileType: file.fileType,
          },
        }),
        signal: AbortSignal.timeout(REPLY_FETCH_TIMEOUT_MS),
      });
    } catch {
      throw new Error('DingTalk file delivery failed: network request failed');
    }
    const body = await response.text().catch(() => '');
    if (!response.ok) {
      throw new Error(`DingTalk file delivery failed: HTTP ${response.status}`);
    }
    if (!body.trim()) return;

    let data: Record<string, unknown>;
    try {
      const parsed = JSON.parse(body) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        return;
      data = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    const code = data['errcode'] ?? data['code'];
    if (code !== undefined && String(code) !== '0') {
      throw new Error(`DingTalk file delivery failed: API code ${code}`);
    }
  }

  private appendFileNotices(text: string, notices: readonly string[]): string {
    if (notices.length === 0) return text;
    const prefix = text.trimEnd();
    return `${prefix}${prefix ? '\n' : ''}${notices.join('\n')}`;
  }

  // 【補足】prepareReplyOutput / prepareFileOutput: 返信テキストを送る前の準備。
  // 1. `[FILE: ...]` マーカーを抽出（projectFileText）し、ファイルを送信する。
  // 2. 無効なマーカー・上限超過・ストリーミング中に見えたが最終テキストに無いマーカーを通知文にする。
  // 3. 最後に prepareOutgoingText() で `[IMAGE: ...]` マーカーを処理する。
  // streamed はストリーミング中に投影済みのファイル情報（OutboundFileProjector）。
  private async prepareReplyOutput(
    chatId: string,
    text: string,
    streamed?: OutboundFileProjector,
  ): Promise<string> {
    return this.prepareFileOutput(
      text,
      (file, mediaId) => this.sendSessionFile(chatId, file, mediaId),
      streamed,
      () => {
        if (!this.resolveSessionWebhook(chatId)) {
          throw new Error('DingTalk session webhook unavailable');
        }
      },
    );
  }

  private async prepareFileOutput(
    text: string,
    send: (file: ValidatedFile, mediaId: string) => Promise<void>,
    streamed?: OutboundFileProjector,
    preflight?: () => void,
  ): Promise<string> {
    const projection = projectFileText(text);
    const streamedMarkers = streamed ? streamed.result('').markerCount : 0;
    if (projection.markerCount > 0 || streamedMarkers > 0) {
      process.stderr.write(
        `[DingTalk:${this.name}] file markers projected (final=${projection.markerCount}, streamed=${streamedMarkers})\n`,
      );
    }

    const notices: string[] = [];
    if (projection.invalidMarkers > 0) {
      notices.push('[File delivery failed: invalid marker]');
    }
    if (projection.excessMarkers > 0) {
      notices.push('[File delivery failed: response file limit exceeded]');
    }
    if (streamedMarkers > projection.markerCount) {
      notices.push(FILE_UNAVAILABLE_NOTICE);
    }
    notices.push(
      ...(await this.deliverFiles(projection.paths, send, preflight)),
    );
    return this.prepareOutgoingText(
      this.appendFileNotices(projection.text, notices),
    );
  }

  // 【補足】prepareOutgoingText: `[IMAGE: パス]` マーカーごとに画像を検証・アップロードし、
  // Markdown の画像記法（mediaId 参照）に置き換える。失敗時は代替テキストに置き換える。
  private async prepareOutgoingText(text: string): Promise<string> {
    const markers = findImageMarkers(text);
    if (markers.length === 0) return text;

    const replacements: string[] = [];
    for (const marker of markers) {
      const fileName =
        basename(marker.path)
          .replace(/[\r\n[\]]+/g, '_')
          .slice(0, 100) || 'image';
      try {
        const image = readValidatedImage(marker.path, {
          workspaceDir: this.config.cwd,
        });
        let mediaId: string | undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
          const token = await this.getProactiveToken();
          try {
            mediaId = await uploadDingTalkImage(image, token);
            break;
          } catch (error) {
            if (
              error instanceof DingTalkMediaUploadError &&
              error.authFailure &&
              attempt === 0
            ) {
              this.proactiveToken = undefined;
              continue;
            }
            throw error;
          }
        }
        if (!mediaId) {
          throw new Error('DingTalk media upload returned no MediaID');
        }
        replacements.push(`![image](${mediaId})`);
      } catch (error) {
        process.stderr.write(
          `[DingTalk:${this.name}] outbound image upload failed (${sanitizeLogText(
            fileName,
            100,
          )}): ${sanitizeLogText(
            error instanceof Error ? error.message : String(error),
            300,
          )}\n`,
        );
        replacements.push(`[Image delivery failed: ${fileName}]`);
      }
    }

    return replaceImageMarkers(text, markers, replacements);
  }

  // 【補足】sendReply: 会話（chatId）への返信の入口。
  // 1. chatId（conversationId）から最新の sessionWebhook を引く。無ければログのみ（failOnHttpError なら例外）。
  // 2. prepared でなければファイル/画像マーカーを処理する。
  // 3. 分割送信計画を作って deliverReplyText() で送る。失敗時は計画付きの ReplyTextDeliveryError に包む。
  // failOnHttpError: true の呼び出し元（バックグラウンド出力など）は失敗を例外で受け取り再試行判断する。
  private async sendReply(
    chatId: string,
    text: string,
    atUserId?: string,
    sourceLabel?: string,
    prepared = false,
    failOnHttpError = false,
  ): Promise<void> {
    // chatId is a conversationId — resolve to the latest sessionWebhook.
    // 日本語: chatId は conversationId。最新の sessionWebhook に解決する。
    const webhook = this.webhooks.get(chatId);
    if (!webhook) {
      process.stderr.write(
        `[DingTalk:${this.name}] No webhook for chatId ${chatId}, cannot send.\n`,
      );
      if (failOnHttpError) {
        throw new Error('DingTalk session webhook unavailable');
      }
      return;
    }

    const outgoingText = prepared
      ? text
      : await this.prepareReplyOutput(chatId, text);
    if (!outgoingText.trim()) return;
    const plan = this.createReplyTextDelivery(
      outgoingText,
      atUserId,
      sourceLabel,
    );
    try {
      await this.deliverReplyText(chatId, plan, failOnHttpError);
    } catch (error) {
      throw new ReplyTextDeliveryError(plan, error);
    }
  }

  // 【補足】createReplyTextDelivery: 返信テキストを DingTalk の 1 メッセージ上限に収まるよう
  // 分割する（normalizeDingTalkMarkdown、markdown.ts）。先頭チャンクにだけ `@ユーザー`、
  // 全チャンクに出典ラベル（sourceLabel）を付けるので、その分（overhead）を上限から差し引く。
  private createReplyTextDelivery(
    outgoingText: string,
    atUserId?: string,
    sourceLabel?: string,
  ): ReplyTextDelivery {
    const mentionPrefix = atUserId ? `@${atUserId}\n\n` : '';
    const sourcePrefix =
      sourceLabel && outgoingText.trim().length > 0
        ? `${escapeDingTalkMarkdown(sourceLabel)}\n\n`
        : '';
    const overhead = mentionPrefix.length + sourcePrefix.length;
    const contentLimit = DINGTALK_CHUNK_LIMIT - overhead;
    const maxLength = DINGTALK_MAX_CHUNK_LENGTH - overhead;
    if (contentLimit <= 0) {
      throw new Error('DingTalk source label exceeds the message limit.');
    }
    const chunks = normalizeDingTalkMarkdown(
      outgoingText,
      contentLimit,
      maxLength,
      overhead,
    ).map(
      (chunk, index) =>
        `${index === 0 ? mentionPrefix : ''}${sourcePrefix}${chunk}`,
    );
    return {
      title: extractTitle(outgoingText),
      sourceText: outgoingText,
      chunks,
      nextChunk: 0,
      ...(atUserId ? { atUserId } : {}),
    };
  }

  // 【補足】deliverReplyText: 分割済みチャンクを sessionWebhook に順に POST する。plan.nextChunk を
  // 進めながら送るので、途中で失敗しても再試行時は未送信のチャンクから再開できる。
  // 環境変数 QWEN_CHANNEL_DEBUG_MENTIONS=1 のとき、@ メンション付き送信の応答コードをログに出す。
  private async deliverReplyText(
    chatId: string,
    plan: ReplyTextDelivery,
    failOnHttpError = false,
  ): Promise<void> {
    const webhook = this.webhooks.get(chatId);
    if (!webhook) {
      if (failOnHttpError) {
        throw new Error('DingTalk session webhook unavailable');
      }
      return;
    }
    while (plan.nextChunk < plan.chunks.length) {
      const index = plan.nextChunk;
      const chunk = plan.chunks[index]!;
      const isMention = index === 0 && plan.atUserId !== undefined;
      const body = {
        msgtype: 'markdown',
        markdown: {
          title: index === 0 ? plan.title : `${plan.title} (cont.)`,
          text: chunk,
        },
        ...(isMention ? { at: { atUserIds: [plan.atUserId!] } } : {}),
      };

      let resp: Response;
      try {
        resp = await fetch(webhook, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(REPLY_FETCH_TIMEOUT_MS),
        });
      } catch (err) {
        process.stderr.write(
          `[DingTalk:${this.name}] sendMessage failed: ${sanitizeLogText(
            err instanceof Error ? err.message : String(err),
            300,
          )}\n`,
        );
        throw err;
      }

      if (isMention && process.env['QWEN_CHANNEL_DEBUG_MENTIONS'] === '1') {
        const payload = (await resp
          .clone()
          .json()
          .catch(() => undefined)) as unknown;
        const response =
          payload && typeof payload === 'object'
            ? (payload as Record<string, unknown>)
            : {};
        const value = response['errcode'] ?? response['code'];
        const code =
          typeof value === 'number' || typeof value === 'string'
            ? String(value)
            : 'unknown';
        process.stderr.write(
          `[DingTalk:${this.name}] mention delivery status=${resp.status} code=${code}\n`,
        );
      }

      if (!resp.ok) {
        const detail = await resp.text().catch(() => '');
        process.stderr.write(
          `[DingTalk:${this.name}] sendMessage failed: HTTP ${resp.status} ${detail}\n`,
        );
        if (failOnHttpError) {
          throw new DingtalkCardRequestError(
            `DingTalk reply send failed: HTTP ${resp.status} ${detail}`,
            isRetryableDingtalkStatus(resp.status),
          );
        }
      } else if (failOnHttpError) {
        const payload = (await resp
          .clone()
          .json()
          .catch(() => undefined)) as unknown;
        const response =
          payload && typeof payload === 'object'
            ? (payload as Record<string, unknown>)
            : undefined;
        const value = response?.['errcode'] ?? response?.['code'];
        if (value !== undefined && String(value) !== '0') {
          const detail = sanitizeLogText(
            String(response?.['errmsg'] ?? response?.['message'] ?? value),
            300,
          );
          process.stderr.write(
            `[DingTalk:${this.name}] sendMessage failed: ${detail}\n`,
          );
          throw new Error(`DingTalk reply send failed: ${detail}`);
        }
      }
      plan.nextChunk++;
    }
  }

  // 【補足】sendMessage / sendThreadMessage: ChannelBase の抽象メソッドの実装。DingTalk には
  // スレッドが無いので threadId は無視して通常の返信として送る。
  async sendMessage(chatId: string, text: string): Promise<void> {
    await this.sendReply(chatId, text);
  }

  protected override async sendThreadMessage(
    chatId: string,
    _threadId: string | undefined,
    text: string,
    sourceLabel?: string,
  ): Promise<void> {
    await this.sendReply(chatId, text, undefined, sourceLabel);
  }

  override supportsProactiveSend(): boolean {
    return true;
  }

  // Regular proactive paths accept only group targets; webhook tasks may use
  // DMs through the one-to-one API.
  // 日本語: 通常の能動送信経路はグループ宛てだけを受け付ける。Webhook タスク（と配信ターゲット指定）は
  // 1 対 1 API を通じて DM にも送れる。
  // 【補足】isStableTargetId は、期限付きの sessionWebhook ではなく安定した会話 ID かを確認する。
  protected override supportsProactiveTarget(target: SessionTarget): boolean {
    return (
      target.isGroup === true &&
      target.threadId === undefined &&
      this.isStableTargetId(target.chatId)
    );
  }

  protected override supportsProactiveDeliveryTarget(
    target: SessionTarget,
  ): boolean {
    return (
      typeof target.isGroup === 'boolean' &&
      target.threadId === undefined &&
      this.isStableTargetId(target.chatId)
    );
  }

  protected override supportsProactiveWebhookTarget(
    target: SessionTarget,
  ): boolean {
    return (
      typeof target.isGroup === 'boolean' &&
      target.threadId === undefined &&
      this.isStableTargetId(target.chatId)
    );
  }

  /**
   * Single-shot cold send: a failed chunk aborts the remainder (already-sent
   * chunks are not recalled) and the error surfaces in the loop's lastError.
   *
   * 日本語
   * 1 回限りのコールド送信。あるチャンクが失敗すると残りは中止され（送信済みのチャンクは
   * 取り消さない）、エラーはループの lastError として表に出る。
   * 【補足】「コールド」= 受信メッセージへの返信（sessionWebhook）ではなく、OpenAPI と
   * アクセストークンで任意のタイミングに送ること。
   */
  protected override async pushProactive(
    target: SessionTarget,
    text: string,
    sourceLabel?: string,
  ): Promise<void> {
    if (!text.trim()) return;

    const plan = await this.createProactiveTextDelivery(
      target,
      text,
      sourceLabel,
    );
    if (!plan) return;
    try {
      await this.deliverProactiveText(target, plan);
    } catch (error) {
      throw new ProactiveTextDeliveryError(plan, error);
    }
  }

  // 【補足】createProactiveTextDelivery: 能動送信用にファイルマーカーを処理し（ファイルは
  // sendProactiveFile で送る）、テキストを分割した送信計画を作る。本文が空なら undefined。
  private async createProactiveTextDelivery(
    target: SessionTarget,
    text: string,
    sourceLabel?: string,
  ): Promise<ProactiveTextDelivery | undefined> {
    const outgoingText = await this.prepareFileOutput(text, (file, mediaId) =>
      this.sendProactiveFile(target, file, mediaId),
    );
    if (!outgoingText.trim()) return undefined;
    const sourcePrefix = sourceLabel
      ? `${escapeDingTalkMarkdown(sourceLabel)}\n\n`
      : '';
    const title = extractTitle(outgoingText);
    return {
      title,
      sourceText: outgoingText,
      chunks: this.createProactiveTextChunks(outgoingText, title, sourcePrefix),
      nextChunk: 0,
    };
  }

  // 【補足】createProactiveTextChunks: 能動送信 API の msgParam（JSON 化後）が 15,000 バイト以下に
  // なるよう分割する。収まらないチャンクがあれば予算を半分にして全体を分割し直す（送信前に計画を確定）。
  private createProactiveTextChunks(
    text: string,
    title: string,
    sourcePrefix: string,
    header = '',
  ): string[] {
    const contentLimit = DINGTALK_CHUNK_LIMIT - sourcePrefix.length;
    const targetLength = Math.max(1, contentLimit - header.length);
    const maxLength =
      DINGTALK_MAX_CHUNK_LENGTH - sourcePrefix.length - header.length;
    if (contentLimit <= 0) {
      throw new Error('DingTalk source label exceeds the message limit.');
    }
    const fits = (chunk: string) =>
      Buffer.byteLength(
        JSON.stringify({
          title: `${title} (cont.)`,
          text: sourcePrefix + header + chunk,
        }),
        'utf8',
      ) <= 15_000;
    if (!fits('')) {
      throw new Error(
        'DingTalk source label exceeds the proactive payload limit.',
      );
    }
    let budget = maxLength;
    let pieces = normalizeDingTalkMarkdown(
      text,
      targetLength,
      budget,
      sourcePrefix.length + header.length,
    );
    // Re-plan the whole batch from source before sending its first message.
    // OpenAPI limits the serialized msgParam, not UTF-16 text length.
    // 日本語: 最初のメッセージを送る前に、元テキストから全体を分割し直す。OpenAPI が制限するのは
    // シリアライズ後の msgParam（UTF-8 バイト数）であり、UTF-16 のテキスト長ではないため。
    while (!pieces.every(fits)) {
      budget = Math.floor(budget / 2);
      pieces = normalizeDingTalkMarkdown(
        text,
        Math.min(targetLength, budget),
        budget,
        sourcePrefix.length + header.length,
      );
    }
    return pieces.map((piece) => sourcePrefix + header + piece);
  }

  private async deliverProactiveText(
    target: SessionTarget,
    plan: ProactiveTextDelivery,
  ): Promise<void> {
    while (plan.nextChunk < plan.chunks.length) {
      const index = plan.nextChunk;
      await this.sendProactiveChunk(
        target,
        index === 0 ? plan.title : `${plan.title} (cont.)`,
        plan.chunks[index]!,
        `chunk ${index + 1}/${plan.chunks.length}`,
      );
      plan.nextChunk++;
    }
  }

  // 【補足】getProactiveToken: 能動送信・メディアアップロード・カード API 用のアクセストークンを取得する。
  // キャッシュが有効ならそれを返し、無ければ gettoken API（appkey/appsecret）で取得する。
  // 取得失敗時、PERMANENT_TOKEN_ERROR_CODES に含まれる errcode なら再試行不可（retryable=false）とする。
  private async getProactiveToken(): Promise<string> {
    const cached = this.proactiveToken;
    if (cached && Date.now() < cached.expiresAt) return cached.token;

    const url = `${TOKEN_API}?appkey=${encodeURIComponent(
      this.config.clientId!,
    )}&appsecret=${encodeURIComponent(this.config.clientSecret!)}`;
    let data: DingTalkTokenResponse;
    try {
      const resp = await fetch(url, {
        signal: AbortSignal.timeout(PROACTIVE_FETCH_TIMEOUT_MS),
      });
      data = (await resp.json()) as DingTalkTokenResponse;
    } catch {
      process.stderr.write(
        `[DingTalk:${this.name}] access token fetch failed.\n`,
      );
      throw new Error('DingTalk access token fetch failed');
    }
    if (!data.access_token) {
      const errmsg = sanitizeLogText(String(data.errmsg ?? ''), 200);
      process.stderr.write(
        `[DingTalk:${this.name}] access token request failed: gettoken errcode=${data.errcode} ${errmsg}\n`,
      );
      throw new DingtalkCardRequestError(
        `DingTalk access token request failed: gettoken errcode=${data.errcode}${errmsg ? ` ${errmsg}` : ''}`,
        !PERMANENT_TOKEN_ERROR_CODES.has(Number(data.errcode)),
      );
    }
    this.proactiveToken = {
      token: data.access_token,
      // Refresh a minute early so a fire mid-expiry doesn't race the TTL.
      // 日本語: 1 分早めに更新し、期限切れ間際の送信が TTL と競合しないようにする（既定 7200 秒）。
      expiresAt:
        Date.now() + Math.max(60, (data.expires_in ?? 7200) - 60) * 1000,
    };
    return data.access_token;
  }

  // 【補足】sendCardInteractionFeedback: 実行を開始した本人以外がカードを操作したときに、
  // 「操作できない」旨を能動送信で伝える。グループならそのグループへ、DM ならその人へ送る。
  // 文言は locale（'zh' なら中国語）で切り替える。
  private sendCardInteractionFeedback(
    actorId: string,
    target?: { chatId: string; isGroup: boolean },
  ): Promise<void> {
    const copy =
      this.locale === 'zh'
        ? {
            title: '卡片操作',
            group: '仅任务发起人可以操作这张卡片，本次操作未生效。',
            direct: '你无权操作这张卡片，仅任务发起人可以提交或停止。',
          }
        : {
            title: 'Card interaction',
            group:
              'Only the task initiator can operate this card. This action had no effect.',
            direct:
              'You cannot operate this card. Only the task initiator can submit or stop it.',
          };
    if (target?.isGroup) {
      return this.sendProactiveChunk(
        {
          channelName: this.name,
          senderId: actorId,
          chatId: target.chatId,
          isGroup: true,
        },
        copy.title,
        copy.group,
        'card interaction feedback',
      );
    }
    return this.sendProactiveChunk(
      {
        channelName: this.name,
        senderId: actorId,
        chatId: actorId,
        isGroup: false,
      },
      copy.title,
      copy.direct,
      'card interaction feedback',
    );
  }

  private async sendProactiveChunk(
    target: SessionTarget,
    title: string,
    text: string,
    chunkLabel: string,
  ): Promise<void> {
    return this.sendProactivePayload(
      target,
      PROACTIVE_MSG_KEY,
      { title, text },
      chunkLabel,
    );
  }

  private async sendProactiveFile(
    target: SessionTarget,
    file: ValidatedFile,
    mediaId: string,
  ): Promise<void> {
    return this.sendProactivePayload(
      target,
      PROACTIVE_FILE_MSG_KEY,
      { mediaId, fileName: file.fileName, fileType: file.fileType },
      `file ${file.fileName}`,
    );
  }

  // 【補足】sendProactivePayload: ロボットの能動送信 OpenAPI を呼ぶ共通処理。
  // - グループは openConversationId、DM は userIds で宛先を指定する。
  // - 401 なら 1 回だけトークンを捨てて再試行。その他の HTTP エラーは DingtalkCardRequestError
  //   （408/425/429/5xx は再試行可）。
  // - グループのファイル送信は errcode と processQueryKey の存在で成否を確認する。
  // - DM は応答の invalidStaffIdList（無効な宛先）/ flowControlledStaffIdList（流量制限）に
  //   宛先が含まれていれば失敗とする（HTTP 200 でも個別に失敗することがあるため）。
  private async sendProactivePayload(
    target: SessionTarget,
    msgKey: string,
    msgParam: Record<string, string>,
    chunkLabel: string,
  ): Promise<void> {
    const targetKind = target.isGroup === true ? 'group' : 'dm';
    for (let attempt = 0; ; attempt++) {
      const token = await this.getProactiveToken();
      let resp: Response;
      try {
        const targetBody =
          target.isGroup === true
            ? { openConversationId: target.chatId }
            : { userIds: [target.chatId] };
        resp = await fetch(
          target.isGroup === true ? GROUP_MSG_API : DIRECT_MSG_API,
          {
            method: 'POST',
            headers: {
              'x-acs-dingtalk-access-token': token,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              robotCode: this.config.clientId!,
              ...targetBody,
              msgKey,
              msgParam: JSON.stringify(msgParam),
            }),
            signal: AbortSignal.timeout(PROACTIVE_FETCH_TIMEOUT_MS),
          },
        );
      } catch (err) {
        const cause = (err as { cause?: unknown }).cause;
        process.stderr.write(
          `[DingTalk:${this.name}] proactive send error (${targetKind}, ${chunkLabel}): ${err}${cause ? ` (${cause})` : ''}\n`,
        );
        throw new Error(
          `DingTalk proactive send failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (resp.status === 401 && attempt === 0) {
        // Stale or revoked token — refresh once and retry this chunk.
        // 日本語: トークンが古いか失効している。1 回だけ更新してこのチャンクを再試行する。
        this.proactiveToken = undefined;
        await resp.body?.cancel();
        continue;
      }
      if (!resp.ok) {
        const detail = sanitizeLogText(await resp.text().catch(() => ''), 300);
        process.stderr.write(
          `[DingTalk:${this.name}] proactive send failed (${targetKind}, ${chunkLabel}): HTTP ${resp.status} ${detail}\n`,
        );
        throw new DingtalkCardRequestError(
          `DingTalk proactive send failed: HTTP ${resp.status}${detail ? ` ${detail}` : ''}`,
          isRetryableDingtalkStatus(resp.status),
        );
      }
      if (target.isGroup === true) {
        if (msgKey !== PROACTIVE_FILE_MSG_KEY) {
          await resp.body?.cancel();
          return;
        }
        let data: Record<string, unknown>;
        try {
          const parsed = (await resp.json()) as unknown;
          data =
            parsed && typeof parsed === 'object' && !Array.isArray(parsed)
              ? (parsed as Record<string, unknown>)
              : {};
        } catch {
          throw new Error(
            'DingTalk file delivery failed: invalid JSON response',
          );
        }
        const code = data['errcode'] ?? data['code'];
        if (code !== undefined && String(code) !== '0') {
          throw new Error(`DingTalk file delivery failed: API code ${code}`);
        }
        if (
          typeof data['processQueryKey'] !== 'string' ||
          !data['processQueryKey'].trim()
        ) {
          throw new Error(
            'DingTalk file delivery failed: missing processQueryKey',
          );
        }
        return;
      }
      if (target.isGroup === false) {
        let data: DingTalkDirectMessageResponse;
        try {
          data = (await resp.json()) as DingTalkDirectMessageResponse;
        } catch {
          process.stderr.write(
            `[DingTalk:${this.name}] proactive send failed (${targetKind}, ${chunkLabel}): invalid JSON response\n`,
          );
          throw new Error(
            'DingTalk proactive send failed: invalid JSON response',
          );
        }
        if (data.invalidStaffIdList?.includes(target.chatId)) {
          process.stderr.write(
            `[DingTalk:${this.name}] proactive send failed (${targetKind}, ${chunkLabel}): invalid direct recipient\n`,
          );
          throw new Error(
            'DingTalk proactive send failed: invalid direct recipient',
          );
        }
        if (data.flowControlledStaffIdList?.includes(target.chatId)) {
          process.stderr.write(
            `[DingTalk:${this.name}] proactive send failed (${targetKind}, ${chunkLabel}): direct recipient rate limited\n`,
          );
          throw new Error(
            'DingTalk proactive send failed: direct recipient rate limited',
          );
        }
        if (
          msgKey === PROACTIVE_FILE_MSG_KEY &&
          !data.processQueryKey?.trim()
        ) {
          throw new Error(
            'DingTalk file delivery failed: missing processQueryKey',
          );
        }
        return;
      }
      await resp.body?.cancel();
      return;
    }
  }

  // 【補足】getAccessToken: SDK が接続時に取得したトークン（clientSecret が無い場合の代替）。
  private getAccessToken(): string | undefined {
    return this.client.getConfig().access_token;
  }

  // 【補足】emotionApi: メッセージへのリアクション（テキスト絵文字タグ）を付ける（reply）/外す（recall）。
  // 429/5xx は指数バックオフ（250ms, 500ms, ...）で最大 3 回試行する。成功なら true。
  // 失敗してもメッセージ処理自体は止めない（ベストエフォート）。
  private async emotionApi(
    endpoint: 'reply' | 'recall',
    msgId: string,
    conversationId: string,
    tag: DingtalkEmotionTag,
  ): Promise<boolean> {
    const robotCode = this.config.clientId;
    if (!robotCode || !msgId || !conversationId) return false;
    try {
      const token = this.config.clientSecret
        ? await this.getProactiveToken()
        : this.getAccessToken();
      if (!token) return false;
      for (let attempt = 0; attempt < EMOTION_MAX_ATTEMPTS; attempt++) {
        const resp = await fetch(`${EMOTION_API}/${endpoint}`, {
          method: 'POST',
          headers: {
            'x-acs-dingtalk-access-token': token,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            robotCode,
            openMsgId: msgId,
            openConversationId: conversationId,
            emotionType: 2,
            emotionName: tag.name,
            textEmotion: {
              emotionId: tag.emotionId,
              emotionName: tag.name,
              text: tag.name,
              backgroundId: tag.backgroundId,
            },
          }),
          signal: AbortSignal.timeout(EMOTION_FETCH_TIMEOUT_MS),
        });
        if (resp.ok) return true;

        const isTransient = resp.status === 429 || resp.status >= 500;
        if (isTransient && attempt < EMOTION_MAX_ATTEMPTS - 1) {
          await resp.body?.cancel();
          await new Promise((resolve) =>
            setTimeout(resolve, EMOTION_RETRY_BASE_DELAY_MS * 2 ** attempt),
          );
          continue;
        }

        const detail = sanitizeLogText(await resp.text().catch(() => ''), 500);
        process.stderr.write(
          `[DingTalk:${this.name}] emotion/${endpoint} failed after ${attempt + 1}/${EMOTION_MAX_ATTEMPTS} attempts: ${resp.status} ${detail}\n`,
        );
        return false;
      }
    } catch {
      // best-effort, don't break message flow
      // 日本語: ベストエフォート。メッセージ処理の流れを壊さない。
    }
    return false;
  }

  private async attachReaction(
    msgId: string,
    conversationId: string,
    tag: DingtalkEmotionTag = EYE_TAG,
  ): Promise<boolean> {
    return this.emotionApi('reply', msgId, conversationId, tag);
  }

  private async recallReaction(
    msgId: string,
    conversationId: string,
    tag: DingtalkEmotionTag = EYE_TAG,
  ): Promise<boolean> {
    return this.emotionApi('recall', msgId, conversationId, tag);
  }

  // 【補足】disconnect: 切断処理。
  // 1. 重複排除タイマーを止め、残っているリアクションを終了状態へ遷移させる。
  // 2. バックグラウンド出力の送信を drain（排出）し始め、リアクション状態を消去する。
  // 3. 接続マネージャー（または SDK クライアント）を停止する。
  // 4. バックグラウンド出力とリアクション API 呼び出しの完了を待つ Promise を disconnectDrain に保存し、
  //    完了後にステータスカードを破棄する。waitForDisconnect() がこれを返す。
  disconnect(): void {
    if (this.dedupTimer) {
      clearInterval(this.dedupTimer);
    }
    const reactionStates = [...this.reactionStates.values()];
    for (const state of reactionStates) {
      this.finishReaction(state.chatId, state.messageId, state.sessionId);
    }
    const backgroundDrain = this.backgroundOutputCoordinator.drain();
    this.activeReactionKeys.clear();
    this.sessionReactionKeys.clear();
    this.reactionStates.clear();
    if (this.connectionManager) {
      this.connectionManager.stop();
    } else {
      this.client.disconnect();
    }
    process.stderr.write(`[DingTalk:${this.name}] Disconnected.\n`);
    this.disconnectDrain = Promise.allSettled([
      backgroundDrain,
      ...reactionStates.map((state) => state.tail),
    ]).then(() => {
      this.statusCardController?.dispose();
    });
  }

  override waitForDisconnect(): Promise<void> {
    return this.disconnectDrain ?? Promise.resolve();
  }

  /** Stable API targets are conversation or user IDs, never webhook URLs. （安定した API 宛先は会話 ID かユーザー ID であり、Webhook URL ではない） */
  private isStableTargetId(chatId: string): boolean {
    return !!chatId && !/^https?:\/\//i.test(chatId);
  }

  private reactionKey(messageId: string, conversationId: string): string {
    return `${conversationId}:${messageId}`;
  }

  private forgetReactionState(state: DingtalkReactionState): void {
    this.activeReactionKeys.delete(state.key);
    if (this.reactionStates.get(state.key) === state) {
      this.reactionStates.delete(state.key);
    }
    if (!state.sessionId) return;
    const keys = this.sessionReactionKeys.get(state.sessionId);
    keys?.delete(state.key);
    if (keys?.size === 0) this.sessionReactionKeys.delete(state.sessionId);
  }

  // 【補足】enqueueReaction: リアクション操作を state.tail の Promise チェーンにつなぎ、
  // 同じメッセージへの API 呼び出しを直列化する（順序の入れ替わりを防ぐ）。失敗はログのみ。
  private enqueueReaction(
    state: DingtalkReactionState,
    operation: () => Promise<void>,
  ): void {
    state.tail = state.tail.then(operation).catch((err) => {
      this.logReactionFailure('lifecycle tag update', err);
    });
  }

  // 【補足】scheduleReactionDrain: 目標の状態（desiredStatusTag / finishing）へ近づける処理（drain）を
  // 1 つだけ予約する（drainScheduled で多重予約を防ぐ）。終わった時点でまだ目標と差があれば再予約する。
  private scheduleReactionDrain(state: DingtalkReactionState): void {
    if (state.drainScheduled) return;
    state.drainScheduled = true;
    this.enqueueReaction(state, async () => {
      try {
        await this.drainReactionState(state);
      } finally {
        state.drainScheduled = false;
        if (
          this.reactionStates.get(state.key) === state &&
          (state.finishing
            ? !state.finishBlocked
            : this.activeReactionKeys.has(state.key) &&
              state.desiredStatusTag &&
              state.desiredStatusTag.name !== state.statusTag?.name)
        ) {
          this.scheduleReactionDrain(state);
        }
      }
    });
  }

  // 【補足】drainReactionState: 現在のタグを目標タグへ遷移させる。DingTalk のリアクションは
  // 「置き換え」ができないため、古いステータスタグを recall してから新しいタグを reply する。
  // 終了中（finishing）なら finishReactionState() に任せる。同じ遷移が既に失敗していれば
  // 再試行しない（failedTransition のラッチ）。revision が変わっていれば新しい要求で再評価する。
  private async drainReactionState(
    state: DingtalkReactionState,
  ): Promise<void> {
    while (true) {
      if (state.finishing) {
        await this.finishReactionState(state);
        return;
      }
      if (
        this.reactionStates.get(state.key) !== state ||
        !this.activeReactionKeys.has(state.key)
      ) {
        return;
      }

      const desired = state.desiredStatusTag;
      if (!desired || desired.name === state.statusTag?.name) return;
      const latched = state.failedTransition;
      if (state.statusTag) {
        const from = state.statusTag.name;
        if (latched && latched.from === from && latched.to === desired.name) {
          // This exact replacement already failed; re-issuing it once per
          // lifecycle event hammers a failing emotion API on every streamed
          // chunk. A different desired tag retries the recall.
          // 日本語: この置き換えはまったく同じ内容で既に失敗している。ライフサイクルイベントごとに
          // 再発行すると、失敗中のリアクション API をストリーミングのチャンクごとに叩くことになる。
          // 目標タグが変われば recall を再試行する。
          state.desiredStatusTag = state.statusTag;
          return;
        }
        const revision = state.revision;
        if (
          (await this.recallReaction(
            state.messageId,
            state.chatId,
            state.statusTag,
          )) === false
        ) {
          state.failedTransition = { from, to: desired.name };
          if (state.revision !== revision) continue;
          state.desiredStatusTag = state.statusTag;
          return;
        }
        state.failedTransition = undefined;
        state.statusTag = undefined;
        continue;
      }

      if (
        latched &&
        latched.from === undefined &&
        latched.to === desired.name
      ) {
        state.desiredStatusTag = undefined;
        return;
      }
      const revision = state.revision;
      if (
        (await this.attachReaction(state.messageId, state.chatId, desired)) ===
        false
      ) {
        state.failedTransition = { from: undefined, to: desired.name };
        if (state.revision !== revision) continue;
        state.desiredStatusTag = undefined;
        return;
      }
      state.failedTransition = undefined;
      state.statusTag = desired;
    }
  }

  // 【補足】finishReactionState: 終了時の後始末。ステータスタグと 👀 を recall し、両方消せたら
  // 終端タグ（✅/❌/⏹️）を付ける。どれかが失敗したら状態を残して再試行可能にし（finishBlocked）、
  // 規定回数を超えたら諦めて状態を破棄する。
  private async finishReactionState(
    state: DingtalkReactionState,
  ): Promise<void> {
    let statusCleared = true;
    if (state.statusTag) {
      statusCleared =
        (await this.recallReaction(
          state.messageId,
          state.chatId,
          state.statusTag,
        )) !== false;
      if (statusCleared) state.statusTag = undefined;
    }
    const eyeCleared =
      !state.eyeAttached ||
      (await this.recallReaction(state.messageId, state.chatId, EYE_TAG)) !==
        false;
    if (eyeCleared) state.eyeAttached = false;
    let terminalAttached = true;
    if (state.terminalTag && statusCleared && eyeCleared) {
      terminalAttached =
        (await this.attachReaction(
          state.messageId,
          state.chatId,
          state.terminalTag,
        )) !== false;
    }
    if (!statusCleared || !eyeCleared || !terminalAttached) {
      // Keep the state registered: forgetting it here would leave a stale
      // phase tag nothing can ever recall. finishReaction re-arms the drain
      // (disconnect, session death) so the cleanup gets a second chance.
      // 日本語: 状態は登録したままにする。ここで忘れると、古いフェーズタグを誰も recall できなくなる。
      // finishReaction（切断、セッション終了時）が drain を再始動するので、後始末に再挑戦の機会がある。
      state.finishAttempts = (state.finishAttempts ?? 0) + 1;
      if (state.finishAttempts >= EMOTION_FINISH_MAX_ATTEMPTS) {
        // A permanently failing emotion API (robot removed, expired token)
        // would otherwise hold the entry for the process lifetime.
        // 日本語: 恒常的に失敗するリアクション API（ロボットが削除された、トークン切れ）だと、
        // そうしなければエントリをプロセス終了まで保持し続けてしまう。
        this.logReactionFailure(
          'reaction cleanup',
          `abandoned after ${state.finishAttempts} attempts`,
        );
        this.forgetReactionState(state);
        return;
      }
      state.finishBlocked = true;
      return;
    }
    this.forgetReactionState(state);
  }

  // 【補足】rememberInboundMessageId: 受信メッセージ ID を挿入順の Set に記録する（最大 1000 件）。
  // JavaScript の Set は挿入順を保つので、delete → add で「最新」に移し、超過時は先頭（最古）を消す
  // 簡易的な LRU（Java の LinkedHashSet に相当）。
  private rememberInboundMessageId(msgId: string): void {
    this.inboundMessageIds.delete(msgId);
    this.inboundMessageIds.add(msgId);
    if (this.inboundMessageIds.size > 1000) {
      const oldest = this.inboundMessageIds.values().next().value;
      if (oldest !== undefined) this.inboundMessageIds.delete(oldest);
    }
  }

  private logReactionFailure(action: string, err: unknown): void {
    process.stderr.write(
      `[DingTalk:${this.name}] ${action} failed: ${err instanceof Error ? err.message : err}\n`,
    );
  }

  // 【補足】startReaction: ターン開始時に受信メッセージへ 👀 を付け、続けて「考え中」ステータスタグへ
  // 遷移させる状態を作る。onPromptStart() と onTaskLifecycle('started') から呼ばれる（多重開始は無視）。
  private startReaction(
    chatId: string,
    messageId?: string,
    sessionId?: string,
  ): void {
    if (!messageId || !this.isStableTargetId(chatId)) return;
    // Loop lifecycle events carry the internal job id as messageId; the
    // emotion API only accepts ids of real inbound messages, so skip anything
    // we never saw arrive.
    // 日本語: ループ（定期実行など）のライフサイクルイベントは内部のジョブ ID を messageId として持つ。
    // リアクション API は実際に受信したメッセージの ID しか受け付けないので、到着を確認していない ID は飛ばす。
    if (!this.inboundMessageIds.has(messageId)) return;
    const key = this.reactionKey(messageId, chatId);
    if (this.activeReactionKeys.has(key)) return;
    this.activeReactionKeys.add(key);
    const state: DingtalkReactionState = {
      key,
      messageId,
      chatId,
      ...(sessionId ? { sessionId } : {}),
      desiredStatusTag: this.phaseReactionTag('thinking'),
      finishing: false,
      drainScheduled: false,
      eyeAttached: false,
      revision: 0,
      tail: Promise.resolve(),
    };
    this.reactionStates.set(key, state);
    if (sessionId) {
      let keys = this.sessionReactionKeys.get(sessionId);
      if (!keys) {
        keys = new Map();
        this.sessionReactionKeys.set(sessionId, keys);
      }
      keys.set(key, { messageId, chatId });
    }
    this.enqueueReaction(state, async () => {
      try {
        if ((await this.attachReaction(messageId, chatId, EYE_TAG)) === false) {
          this.forgetReactionState(state);
          return;
        }
        state.eyeAttached = true;
        this.scheduleReactionDrain(state);
      } catch (err) {
        this.forgetReactionState(state);
        this.logReactionFailure('reaction attach', err);
      }
    });
  }

  // 【補足】replaceStatusReaction: 目標のステータスタグを更新し、revision を進めて drain を予約する。
  private replaceStatusReaction(
    chatId: string,
    messageId: string | undefined,
    tag: DingtalkEmotionTag,
  ): void {
    if (!messageId) return;
    const state = this.reactionStates.get(this.reactionKey(messageId, chatId));
    if (!state || !this.activeReactionKeys.has(state.key)) return;
    state.desiredStatusTag = tag;
    state.revision++;
    this.scheduleReactionDrain(state);
  }

  private phaseReactionTag(
    phase: DingtalkPresentationPhase,
  ): DingtalkEmotionTag {
    return statusEmotionTag(
      presentationPhaseLabel(phase, this.displayLanguage),
    );
  }

  // 【補足】phaseReactionTag / terminalReactionTag: フェーズ名や終了種別から表示言語に応じたタグを作る。
  private terminalReactionTag(
    type: 'completed' | 'failed' | 'cancelled',
  ): DingtalkEmotionTag {
    if (!isChinesePresentationLanguage(this.displayLanguage)) {
      return type === 'completed'
        ? DONE_TAG
        : type === 'failed'
          ? FAILED_TAG
          : STOPPED_TAG;
    }
    if (type === 'completed') {
      return { ...DONE_TAG, name: '✅ 已完成' };
    }
    return statusEmotionTag(type === 'failed' ? '❌ 失败' : '⏹️ 已停止');
  }

  // 【補足】finishReaction: リアクションを終了状態へ移す（finishing = true にして drain を予約）。
  // 既に終了処理中で、前回の後始末が失敗して止まっている（finishBlocked）場合だけ再試行させる。
  private finishReaction(
    chatId: string,
    messageId: string | undefined,
    sessionId: string | undefined,
    terminalTag?: DingtalkEmotionTag,
  ): void {
    if (!messageId || !this.isStableTargetId(chatId)) return;
    const key = this.reactionKey(messageId, chatId);
    const state = this.reactionStates.get(key);
    if (!state) return;
    if (state.finishing) {
      // A finish is either draining or blocked on a failed recall; only the
      // blocked case needs this trigger to retry the cleanup.
      // 日本語: 終了処理は drain 中か、recall の失敗で止まっているかのどちらか。このトリガーで
      // 後始末を再試行する必要があるのは止まっている場合だけである。
      if (!state.finishBlocked) return;
      state.finishBlocked = false;
      if (terminalTag) state.terminalTag = terminalTag;
      this.scheduleReactionDrain(state);
      return;
    }
    if (!this.activeReactionKeys.delete(key)) return;
    state.finishing = true;
    state.desiredStatusTag = undefined;
    state.terminalTag = terminalTag;
    state.revision++;
    this.scheduleReactionDrain(state);
  }

  private stopReaction(
    chatId: string,
    messageId?: string,
    sessionId?: string,
  ): void {
    this.finishReaction(chatId, messageId, sessionId);
  }

  /** Recall reactions left behind when a session dies without terminal lifecycle events. （終了のライフサイクルイベントなしにセッションが死んだとき、残されたリアクションを取り消す） */
  // 【補足】onSessionDied は ChannelBase のフック。そのセッションに紐づくファイル投影状態・メンション先・
  // カード・リアクションをすべて片付けてから親クラスの処理を呼ぶ。
  override onSessionDied(sessionId: string): void {
    for (const [runId, state] of this.fileProjectors) {
      if (state.sessionId === sessionId) this.fileProjectors.delete(runId);
    }
    const bufferedTargets = this.bufferedMentionTargetsBySession.get(sessionId);
    if (bufferedTargets) {
      this.bufferedMentionTargetsBySession.delete(sessionId);
      for (const messageId of bufferedTargets) {
        this.bufferedMentionTargets.delete(messageId);
        this.mentionTargets.delete(messageId);
      }
    }
    this.sessionMentionTargets.delete(sessionId);
    // Preserve a pending background turn's latest result if its session dies.
    // 日本語: セッションが死んでも、保留中のバックグラウンドターンの最新結果は失わない（送り出す）。
    this.backgroundOutputCoordinator.drain(sessionId);
    const cardRunId = this.cardRunBySession.get(sessionId);
    if (cardRunId) {
      this.cardRunBySession.delete(sessionId);
      this.interactionPresenter?.terminalizeRun(cardRunId, 'cancelled');
      this.cardRuns.delete(cardRunId);
    }
    const keys = this.sessionReactionKeys.get(sessionId);
    if (keys) {
      this.sessionReactionKeys.delete(sessionId);
      for (const { messageId, chatId } of keys.values()) {
        this.finishReaction(chatId, messageId, sessionId);
      }
    }
    super.onSessionDied(sessionId);
  }

  /**
   * A crashed standalone bridge never settles its in-flight turns, so their
   * transient tags and ticking status cards would otherwise assert a live
   * turn forever. Finish the tags without a terminal result and terminalize
   * the cards as interrupted. Session state stays: crash recovery restores
   * the sessions on a fresh bridge.
   *
   * 日本語
   * クラッシュした単独のブリッジ（エージェントプロセスとの接続）は実行中のターンを決して完了させない。
   * そのままだと、一時的なタグや時間を刻み続けるステータスカードが、ターンが生きていると永遠に
   * 主張し続けてしまう。タグは終端結果なしで終了させ、カードは中断として終端化する。
   * セッションの状態は残す。クラッシュ回復が新しいブリッジ上でセッションを復元するため。
   */
  override onBridgeDisconnected(): void {
    void this.backgroundOutputCoordinator.drain();
    for (const [sessionId, keys] of this.sessionReactionKeys) {
      this.sessionReactionKeys.delete(sessionId);
      for (const { messageId, chatId } of keys.values()) {
        this.finishReaction(chatId, messageId, sessionId);
      }
    }
    for (const [sessionId, runId] of this.cardRunBySession) {
      this.cardRunBySession.delete(sessionId);
      this.interactionPresenter?.terminalizeRun(runId, 'cancelled');
      this.cardRuns.delete(runId);
    }
  }

  protected override onSessionRetiring(sessionId: string): void {
    this.backgroundOutputCoordinator.drain(sessionId);
  }

  // 【補足】onTaskLifecycle: ChannelBase から通知されるタスク（ターン）のライフサイクルイベントの処理。
  // - started: リアクション開始。受信時に記録したカード所有者と一致すれば run を登録して
  //   ステータスカードを開始する。
  // - 途中のフェーズ（考え中・ツール実行中など）: ステータスカードとリアクションのタグを更新。
  // - 終了（completed / failed / cancelled）: リアクションを終端タグにし、カードを終端化、
  //   run 関連の対応表とファイル投影状態を片付ける。
  protected override onTaskLifecycle(event: ChannelTaskLifecycleEvent): void {
    if (event.type === 'started') {
      this.startReaction(event.chatId, event.messageId, event.sessionId);
      const inboundOwner = event.messageId
        ? this.inboundCardOwners.get(event.messageId)
        : undefined;
      if (event.messageId) this.inboundCardOwners.delete(event.messageId);
      if (
        event.runId &&
        event.owner &&
        inboundOwner?.ownerId === event.owner.id
      ) {
        this.cardRuns.set(event.runId, inboundOwner);
        this.cardRunBySession.set(event.sessionId, event.runId);
        const sourceLabel = this.getResponseSourceLabel(event.sessionId);
        const atUserId =
          this.atSender && event.messageId
            ? this.mentionTargets.get(event.messageId)
            : undefined;
        this.interactionPresenter?.registerRun(
          event.runId,
          event.owner.id,
          inboundOwner.target,
          event.sessionId,
          inboundOwner.sender,
          sourceLabel,
          (chatId, text, _sessionId, label) =>
            this.sendReply(chatId, text, atUserId, label),
        );
        this.interactionPresenter?.startStatusCard(event.runId);
      }
      return;
    }
    const presentationPhase = lifecyclePresentationPhase(event);
    if (event.runId && presentationPhase) {
      this.interactionPresenter?.updateStatusCardPhase(
        event.runId,
        presentationPhase,
      );
    }
    if (presentationPhase) {
      this.replaceStatusReaction(
        event.chatId,
        event.messageId,
        this.phaseReactionTag(presentationPhase),
      );
      return;
    }
    if (isTerminalTaskLifecycleType(event.type)) {
      if (event.messageId) this.mentionTargets.delete(event.messageId);
      this.finishReaction(
        event.chatId,
        event.messageId,
        event.sessionId,
        this.terminalReactionTag(event.type),
      );
      if (event.runId) {
        this.deleteFileProjectorsForRun(event.runId);
        if (event.type === 'failed') {
          this.interactionPresenter?.terminalizeRun(
            event.runId,
            'failed',
            event.error,
          );
        } else if (event.type === 'cancelled') {
          this.interactionPresenter?.terminalizeRun(
            event.runId,
            'cancelled',
            event.reason,
          );
        } else {
          this.interactionPresenter?.terminalizeRun(event.runId, 'completed');
        }
        this.cardRuns.delete(event.runId);
        if (this.cardRunBySession.get(event.sessionId) === event.runId) {
          this.cardRunBySession.delete(event.sessionId);
        }
      }
    }
  }

  // 【補足】onPromptBuffer* / onPromptBuffered / onPromptStart: ChannelBase のプロンプトバッファー
  // （実行中に届いたメッセージを溜めて後でまとめて送る仕組み）のフック。返信で @ する相手
  // （mentionTargets）を、バッファーされたメッセージごと・セッションごとに追跡・破棄する。
  // drain 時は最後のメッセージの @ 対象だけを残す（まとめた返信は最後の送信者へ向けるため）【推測】。
  protected override onPromptBufferDropped(
    _chatId: string,
    sessionId: string,
    messageIds: string[],
  ): void {
    for (const messageId of messageIds) {
      this.bufferedMentionTargets.delete(messageId);
      this.mentionTargets.delete(messageId);
      this.untrackBufferedMentionTarget(sessionId, messageId);
    }
  }

  protected override onPromptBufferDrained(
    _chatId: string,
    sessionId: string,
    messageIds: string[],
  ): void {
    for (const messageId of messageIds) {
      this.bufferedMentionTargets.delete(messageId);
      this.untrackBufferedMentionTarget(sessionId, messageId);
    }
    for (const messageId of messageIds.slice(0, -1)) {
      this.mentionTargets.delete(messageId);
    }
  }

  protected override onPromptBuffered(
    _chatId: string,
    sessionId: string,
    messageId?: string,
  ): void {
    if (messageId && this.mentionTargets.has(messageId)) {
      this.bufferedMentionTargets.add(messageId);
      let targets = this.bufferedMentionTargetsBySession.get(sessionId);
      if (!targets) {
        targets = new Set();
        this.bufferedMentionTargetsBySession.set(sessionId, targets);
      }
      targets.add(messageId);
    }
  }

  protected override onPromptStart(
    chatId: string,
    sessionId: string,
    messageId?: string,
  ): void {
    if (messageId) {
      this.bufferedMentionTargets.delete(messageId);
      this.untrackBufferedMentionTarget(sessionId, messageId);
      const atUserId = this.mentionTargets.get(messageId);
      this.mentionTargets.delete(messageId);
      if (this.atSender && atUserId) {
        this.sessionMentionTargets.set(sessionId, atUserId);
      }
    }
    this.startReaction(chatId, messageId, sessionId);
  }

  // 【補足】handleInbound: ChannelBase の受信処理の入口をオーバーライド。事前チェック（preflightInbound:
  // 許可ユーザー判定など）を通ったメッセージについて、カードの操作権限者（送信者）と返信先を記録し
  // （最大 1000 件、古いものから削除）、@ 対象を記録してから ChannelBase の通常処理へ渡す。
  override async handleInbound(envelope: Envelope): Promise<void> {
    if (!(await this.preflightInbound(envelope))) return;

    await this.processPreflightedInbound(envelope, async () => {
      const messageId = envelope.messageId;
      if (messageId && envelope.senderId) {
        this.inboundCardOwners.delete(messageId);
        this.inboundCardOwners.set(messageId, {
          ownerId: envelope.senderId,
          target: {
            chatId: envelope.chatId,
            isGroup: envelope.isGroup,
          },
          ...(this.atSender && envelope.isGroup
            ? {
                sender: {
                  senderName: envelope.senderName,
                },
              }
            : {}),
        });
        if (this.inboundCardOwners.size > 1000) {
          const oldest = this.inboundCardOwners.keys().next().value;
          if (oldest !== undefined) this.inboundCardOwners.delete(oldest);
        }
      }
      const atUserId = (envelope as MentionTargetEnvelope)[mentionTarget];
      if (this.atSender && messageId && atUserId) {
        this.mentionTargets.set(messageId, atUserId);
      }

      await this.processInbound(envelope);
    });
  }

  // 【補足】processInbound: 親クラスの処理後、バッファーに入らなかったメッセージの @ 対象を破棄する
  // （try/finally なので例外時も破棄される）。
  protected override async processInbound(envelope: Envelope): Promise<void> {
    const messageId = envelope.messageId;
    try {
      await super.processInbound(envelope);
    } finally {
      if (messageId && !this.bufferedMentionTargets.has(messageId)) {
        this.mentionTargets.delete(messageId);
      }
    }
  }

  private untrackBufferedMentionTarget(
    sessionId: string,
    messageId: string,
  ): void {
    const targets = this.bufferedMentionTargetsBySession.get(sessionId);
    if (!targets) return;
    targets.delete(messageId);
    if (targets.size === 0)
      this.bufferedMentionTargetsBySession.delete(sessionId);
  }

  protected override onPromptEnd(
    chatId: string,
    sessionId: string,
    messageId?: string,
  ): void {
    this.sessionMentionTargets.delete(sessionId);
    this.stopReaction(chatId, messageId, sessionId);
  }

  // 【補足】dispatchBackgroundResponse: バックグラウンドタスク（シェル・モニター・ワークフロー・
  // サブエージェント等）の出力を送る。宛先が自チャネルでなければ親クラスに任せ、
  // BackgroundOutputCoordinator が扱える場合はそちらに委ねる（出力モードに応じたまとめ・再試行）。
  // それ以外は配信先を解決し、解決中に宛先が変わっていなければ送る。
  override async dispatchBackgroundResponse(
    sessionId: string,
    text: string,
    context?: BackgroundResponseContext,
  ): Promise<void> {
    const workflowOrigin =
      context?.kind === 'workflow' ? context.channelWorkflowOrigin : undefined;
    if (context?.kind === 'workflow' && !workflowOrigin) return;
    const getTarget = () =>
      workflowOrigin
        ? this.workflowTarget(sessionId, workflowOrigin)
        : this.router.getTarget(sessionId);
    const target = getTarget();
    if (!target || target.channelName !== this.name) {
      return super.dispatchBackgroundResponse(sessionId, text, context);
    }

    if (
      await this.backgroundOutputCoordinator.dispatch(sessionId, text, context)
    ) {
      return;
    }
    if (!text.trim()) return;
    const delivery = workflowOrigin
      ? await this.resolveBackgroundResponseDelivery(sessionId, workflowOrigin)
      : await this.resolveBackgroundResponseDelivery(sessionId);
    if (!delivery || getTarget() !== delivery.target) return;
    await this.deliverBackgroundResponseToTarget(
      sessionId,
      text,
      delivery,
      false,
      context,
    );
  }

  // 【補足】createBackgroundOutputDelivery: BackgroundOutputCoordinator に渡す送信関数を作る（クロージャで
  // 送信計画を保持）。
  // - 初回送信（または計画の 1 チャンク目も未送信）の場合は、見出し（✅ Shell · ラベル など）を最新の
  //   ものに差し替えて、計画のチャンクを作り直す。
  // - 前回の送信が途中で失敗していれば、エラーに含まれる計画（proactivePlan / replyPlan）を保存し、
  //   次回の再試行で未送信のチャンクから再開する。
  // - 添付ファイルは準備（prepare）の段階で送信済みになり得るため、準備済みの本文を再利用して
  //   ファイルの二重アップロードを防ぐ。
  private createBackgroundOutputDelivery(
    sessionId: string,
    target: BackgroundOutputTarget,
  ): BackgroundOutputDelivery {
    let proactivePlan: ProactiveTextDelivery | undefined;
    let replyPlan: ReplyTextDelivery | undefined;
    // Prepared output can already have sent attachment messages.
    // 日本語: 準備済みの出力は、既に添付ファイルのメッセージを送っている可能性がある。
    let preparedReplyBody: string | undefined;
    let composedHeader: string | undefined;
    let composedTurnComplete = false;
    return async (output) => {
      const header = this.formatBackgroundOutputHeader(output);
      const body = [header, output.text].filter(Boolean).join('\n\n');
      const plan = proactivePlan ?? replyPlan;
      if (!plan || plan.nextChunk === 0) {
        const replaceHeader = (text: string) => {
          if (composedHeader === undefined || composedHeader === header) {
            return text;
          }
          const separator = output.text ? '\n\n' : '';
          const previous = composedHeader
            ? `${composedHeader}${separator}`
            : '';
          const next = header ? `${header}${separator}` : '';
          return text.startsWith(previous)
            ? `${next}${text.slice(previous.length)}`
            : text;
        };
        if (plan) {
          plan.title = extractTitle(body);
          const prefix =
            (replyPlan?.atUserId ? `@${replyPlan.atUserId}\n\n` : '') +
            (target.sourceLabel
              ? `${escapeDingTalkMarkdown(target.sourceLabel)}\n\n`
              : '');
          plan.sourceText = replaceHeader(plan.sourceText);
          const terminalHeader =
            !output.text && plan.sourceText.startsWith(header) ? header : '';
          const source = plan.sourceText.slice(terminalHeader.length);
          if (replyPlan) {
            const mentionLength = replyPlan.atUserId
              ? `@${replyPlan.atUserId}\n\n`.length
              : 0;
            const reservedLength = prefix.length + terminalHeader.length;
            replyPlan.chunks = normalizeDingTalkMarkdown(
              source,
              Math.max(1, DINGTALK_CHUNK_LIMIT - reservedLength),
              DINGTALK_MAX_CHUNK_LENGTH - reservedLength,
              reservedLength,
            ).map(
              (chunk, index) =>
                (index === 0
                  ? prefix + terminalHeader
                  : prefix.slice(mentionLength)) + chunk,
            );
          }
          if (proactivePlan) {
            proactivePlan.chunks = this.createProactiveTextChunks(
              source,
              plan.title,
              prefix,
              terminalHeader,
            ).map((piece, index) =>
              index > 0
                ? prefix + piece.slice(prefix.length + terminalHeader.length)
                : piece,
            );
          }
        }
        if (preparedReplyBody) {
          preparedReplyBody = replaceHeader(preparedReplyBody);
        }
        composedHeader = header;
        composedTurnComplete = output.turnComplete;
      }
      try {
        if (proactivePlan) {
          await this.deliverProactiveText(target.target, proactivePlan);
        } else if (replyPlan) {
          await this.deliverReplyText(target.target.chatId, replyPlan, true);
        } else {
          if (
            this.statusCardController ||
            !this.supportsProactiveSend() ||
            !this.supportsProactiveTarget(target.target)
          ) {
            preparedReplyBody ??= await this.prepareBackgroundOutput(
              target,
              body,
            );
          }
          await this.deliverBackgroundResponseToTarget(
            sessionId,
            preparedReplyBody ?? body,
            target,
            preparedReplyBody !== undefined,
            output,
          );
        }
        return { turnComplete: composedTurnComplete };
      } catch (error) {
        if (error instanceof ProactiveTextDeliveryError) {
          proactivePlan = error.plan;
        } else if (error instanceof ReplyTextDeliveryError) {
          replyPlan = error.plan;
        }
        throw error;
      }
    };
  }

  // 【補足】formatBackgroundOutputHeader: バックグラウンド出力の見出しを作る。エージェントの出力は
  // 本文があれば見出しなし（途中経過なら「部分出力」ラベル）、無ければ「後台任务已完成」等の状態文。
  // シェル等は `## ✅ Shell · ラベル` 形式。表示言語が中国語なら中国語表記にする。
  private formatBackgroundOutputHeader(
    delivery: BackgroundOutputPacket,
  ): string {
    const chinese = isChinesePresentationLanguage(this.displayLanguage);
    const partialLabel = partialOutputLabel(this.displayLanguage);
    const icon =
      delivery.status === 'completed'
        ? '✅'
        : delivery.status === 'failed'
          ? '❌'
          : '⏹️';
    if (delivery.kind === 'agent') {
      if (delivery.text) return delivery.partial ? partialLabel : '';
      const status =
        delivery.status === 'completed'
          ? chinese
            ? '已完成'
            : 'completed'
          : delivery.status === 'failed'
            ? chinese
              ? '失败'
              : 'failed'
            : chinese
              ? '已停止'
              : 'stopped';
      return chinese
        ? `${icon} 后台任务${status}`
        : `${icon} Background task ${status}`;
    }
    const label = this.formatBackgroundTaskLabel(delivery.label);
    const kind = {
      shell: 'Shell',
      monitor: 'Monitor',
      workflow: 'Workflow',
      peer: 'Cross-session message',
    }[delivery.kind];
    return `## ${icon} ${kind} · ${label}${delivery.partial ? `${chinese ? '' : ' '}${partialLabel}` : ''}`;
  }

  // 【補足】formatBackgroundTaskLabel: ラベルから制御文字（\p{Cc}）を除き空白を正規化して
  // Markdown エスケープする。空なら既定名。
  private formatBackgroundTaskLabel(label?: string): string {
    const normalized = label
      ?.replace(/\p{Cc}+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return escapeDingTalkMarkdown(
      normalized ||
        (isChinesePresentationLanguage(this.displayLanguage)
          ? '后台任务'
          : 'Background task'),
    );
  }

  // 【補足】prepareBackgroundOutput: 送信経路（無人ワークフローや能動送信可能な宛先なら能動送信、
  // それ以外は sessionWebhook 返信）に合わせてファイル/画像マーカーを処理する。
  private prepareBackgroundOutput(
    { target, workflowOrigin }: BackgroundOutputTarget,
    text: string,
  ): Promise<string> {
    const useProactive =
      (workflowOrigin !== undefined && !workflowOrigin.userInitiated) ||
      (this.supportsProactiveSend() && this.supportsProactiveTarget(target));
    return useProactive
      ? this.prepareFileOutput(text, (file, mediaId) =>
          this.sendProactiveFile(target, file, mediaId),
        )
      : this.prepareReplyOutput(target.chatId, text);
  }

  // 【補足】deliverBackgroundResponseToTarget: バックグラウンド結果の最終的な送り先を選ぶ。
  // 1. ステータスカードが有効で安定した宛先なら、完了結果をカードとして届ける（成功すれば終わり）。
  // 2. 能動送信できる宛先（グループ）なら親クラスの処理（能動送信）。
  // 3. ワークフロー起点: ユーザー不在（無人）なら能動送信、ユーザー起点なら sessionWebhook で返信。
  // 4. それ以外は deliverBackgroundReply()（sessionWebhook 返信、失敗は例外にする）。
  protected override async deliverBackgroundResponseToTarget(
    sessionId: string,
    text: string,
    delivery: BackgroundOutputTarget,
    prepared = false,
    result?: { status: string; partial?: boolean },
  ): Promise<void> {
    const { target, sourceLabel, workflowOrigin } = delivery;
    const unattendedWorkflow =
      workflowOrigin !== undefined && !workflowOrigin.userInitiated;
    const resultChatId =
      target.isGroup || unattendedWorkflow ? target.chatId : target.senderId;
    if (
      this.statusCardController &&
      this.supportsProactiveDeliveryTarget(target) &&
      this.isStableTargetId(resultChatId)
    ) {
      if (!prepared) {
        text = await this.prepareBackgroundOutput(delivery, text);
        prepared = true;
      }
      if (
        await this.statusCardController.deliverCompletedResult(
          {
            chatId: resultChatId,
            isGroup: target.isGroup === true,
          },
          text,
          sourceLabel,
          result,
        )
      ) {
        return;
      }
    }
    if (this.supportsProactiveSend() && this.supportsProactiveTarget(target)) {
      return super.deliverBackgroundResponseToTarget(sessionId, text, delivery);
    }
    if (workflowOrigin) {
      if (unattendedWorkflow) {
        return this.pushProactive(target, text, sourceLabel);
      }
      return this.sendReply(
        target.chatId,
        text,
        undefined,
        sourceLabel,
        prepared,
        true,
      );
    }
    await this.deliverBackgroundReply(
      target.chatId,
      text,
      sessionId,
      sourceLabel,
      prepared,
      true,
    );
  }

  /**
   * Body-identical to the base implementation — this override exists only to
   * widen the signature, which the base seam does not declare. The background
   * output delivery passes `prepared` so the body it already projected isn't
   * projected a second time (that would re-upload its files), and
   * `failOnHttpError` so a failed send throws instead of being swallowed,
   * letting the flush capture the delivery plan for the next retry.
   *
   * 日本語
   * 本体は基底クラスの実装と同一で、このオーバーライドはシグネチャを広げるためだけに存在する
   * （基底の差し込み口はその引数を宣言していない）。バックグラウンド出力の送信は `prepared` を渡し、
   * 既に投影済みの本文が再度投影されないようにする（再投影するとファイルを再アップロードしてしまう）。
   * また `failOnHttpError` を渡して、送信失敗を握りつぶさず例外にし、フラッシュ処理が次の再試行の
   * ための送信計画を取得できるようにする。
   */
  protected override async deliverBackgroundReply(
    chatId: string,
    text: string,
    sessionId: string,
    sourceLabel?: string,
    prepared = false,
    failOnHttpError = false,
  ): Promise<void> {
    await this.sendResponseMessage(
      chatId,
      text,
      sessionId,
      sourceLabel,
      prepared,
      failOnHttpError,
    );
  }

  // 【補足】sendResponseMessage: エージェントの応答（ターンの最終回答）を返信する。@ 対象は 1 回だけ使う。
  protected override async sendResponseMessage(
    chatId: string,
    text: string,
    sessionId: string,
    sourceLabel?: string,
    prepared = false,
    failOnHttpError = false,
  ): Promise<void> {
    const atUserId = this.atSender
      ? this.sessionMentionTargets.get(sessionId)
      : undefined;
    if (atUserId) this.sessionMentionTargets.delete(sessionId);
    await this.sendReply(
      chatId,
      text,
      atUserId,
      sourceLabel ?? this.getResponseSourceLabel(sessionId),
      prepared,
      failOnHttpError,
    );
  }

  private async sendFallbackReply(
    chatId: string,
    text: string,
    sessionId: string,
    sourceLabel?: string,
  ): Promise<void> {
    // Mid-run fallbacks must not consume the prompt's mention target: the
    // final answer of the same run still needs it.
    // 日本語: 実行途中のフォールバック送信では、プロンプトの @ 対象を消費してはならない。
    // 同じ実行の最終回答でまだ必要になるため。
    const atUserId = this.atSender
      ? this.sessionMentionTargets.get(sessionId)
      : undefined;
    await this.sendReply(chatId, text, atUserId, sourceLabel);
  }

  // 【補足】onResponseComplete: エージェントの応答が完了したときの処理（ChannelBase のフック）。
  // ストリーミング中に投影したファイル情報を取り出してマーカーを処理し、ステータスカードに出力を
  // 載せられればカードで完結、そうでなければ通常のテキスト返信（部分出力ならラベル付き）を送る。
  protected override async onResponseComplete(
    chatId: string,
    text: string,
    sessionId: string,
    segment?: ChannelOutputSegmentContext,
  ): Promise<void> {
    const streamed = segment
      ? this.fileProjectors.get(segment.runId)?.projector
      : undefined;
    if (segment) this.fileProjectors.delete(segment.runId);
    const outgoingText = await this.prepareReplyOutput(chatId, text, streamed);
    if (segment && this.interactionPresenter) {
      if (
        await this.interactionPresenter.closeOutput(
          segment.segmentId,
          outgoingText,
          'completed',
          segment,
        )
      ) {
        return;
      }
    }
    await this.sendResponseMessage(
      chatId,
      segment?.partial
        ? markPartialOutput(outgoingText, this.displayLanguage)
        : outgoingText,
      sessionId,
      segment?.sourceLabel,
      true,
    );
  }

  // 【補足】onOutputSegmentEnd: 出力セグメントの終了。実行が終わったならファイル投影状態を破棄し、
  // カード側の出力を閉じる。
  protected override onOutputSegmentEnd(
    _chatId: string,
    _sessionId: string,
    segment: ChannelOutputSegmentContext,
    reason: ChannelOutputSegmentEndReason,
  ): void | Promise<void> {
    if (
      reason === 'completed' ||
      reason === 'failed' ||
      reason === 'cancelled'
    ) {
      this.fileProjectors.delete(segment.runId);
    }
    if (!this.interactionPresenter) return;
    return this.interactionPresenter
      .closeOutput(segment.segmentId, '', reason, segment)
      .then(() => undefined);
  }

  // 【補足】onResponseChunk: ストリーミングで届いた応答の断片を処理する。OutboundFileProjector で
  // `[FILE: ...]` マーカーが途中で分断されても漏れないよう安全な部分だけを取り出し、
  // ステータスカードの出力に追記する（テキスト返信は完了時にまとめて送る）。
  protected override onResponseChunk(
    _chatId: string,
    chunk: string,
    _sessionId: string,
    segment?: ChannelOutputSegmentContext,
  ): void {
    if (!segment) return;
    let state = this.fileProjectors.get(segment.runId);
    if (!state) {
      state = {
        sessionId: segment.sessionId,
        projector: new OutboundFileProjector(),
      };
      this.fileProjectors.set(segment.runId, state);
    }
    const safe = state.projector.append(chunk);
    if (safe) this.interactionPresenter?.appendOutput(segment, safe);
  }

  private deleteFileProjectorsForRun(runId: string): void {
    this.fileProjectors.delete(runId);
  }

  // 【補足】presentUserInputRequest / presentPermissionRequest: エージェントからの質問（ユーザー入力要求）や
  // ツール実行の権限確認を、DingTalk のインタラクティブカードで表示する（ChannelBase のフック）。
  // 実行の所有者が一致し、該当カードが有効な場合のみ対応し、それ以外は 'unsupported' を返して
  // ChannelBase 既定の（テキストでの）提示に任せる。
  protected override async presentUserInputRequest(
    context: ChannelUserInputRequestContext,
  ): Promise<UserInputPresentationResult> {
    const run = this.cardRuns.get(context.runId);
    if (!run || run.ownerId !== context.owner.id) {
      return { kind: 'unsupported' };
    }
    if (!this.questionCardController || !this.interactionPresenter) {
      return { kind: 'unsupported' };
    }
    return this.interactionPresenter.presentInput(context);
  }

  protected override async presentPermissionRequest(
    context: ChannelPermissionRequestContext,
  ): Promise<UserInputPresentationResult> {
    const run = this.cardRuns.get(context.runId);
    if (!run || run.ownerId !== context.owner.id) {
      return { kind: 'unsupported' };
    }
    if (!this.permissionCardController || !this.interactionPresenter) {
      return { kind: 'unsupported' };
    }
    return this.interactionPresenter.presentPermission(context);
  }

  /**
   * Extract quoted/referenced message context from a reply.
   * DingTalk provides this via text.repliedMsg (newer) or quoteMessage (legacy).
   *
   * 日本語
   * 返信メッセージから、引用/参照されたメッセージの文脈を取り出す。
   * DingTalk は text.repliedMsg（新形式）または quoteMessage（旧形式）でこれを提供する。
   * 【補足】戻り値: referencedText（引用本文）、isReplyToBot（ボットへの返信か）、
   * media（引用メッセージ内の画像・ファイル等のダウンロードコード）。
   */
  private extractQuotedContext(data: DingTalkMessageData): {
    referencedText?: string;
    isReplyToBot: boolean;
    media: DingTalkQuotedMedia[];
  } {
    // Newer format: text.repliedMsg
    // 日本語: 新しい形式: text.repliedMsg
    if (data.text?.isReplyMsg && data.text.repliedMsg) {
      const replied = data.text.repliedMsg;
      const isReplyToBot =
        !!data.chatbotUserId && replied.senderId === data.chatbotUserId;

      // Note: DingTalk doesn't include content for interactiveCard replies
      // (bot responses sent via webhook). Only user message quotes have text.
      // 日本語: 注意: DingTalk は interactiveCard（Webhook 経由で送られたボットの応答）への返信には
      // 内容を含めない。本文があるのはユーザーのメッセージを引用した場合だけ。
      const text = this.summarizeRepliedContent(replied);
      const media: DingTalkQuotedMedia[] = [];
      const richText = replied.content?.richText;
      if (Array.isArray(richText)) {
        for (const part of richText) {
          const mediaType = this.mediaTypeFromMsgType(richTextPartType(part));
          if (part.downloadCode && mediaType) {
            media.push({ downloadCode: part.downloadCode, mediaType });
          }
        }
      } else {
        const downloadCode = replied.content?.downloadCode;
        const mediaType = this.mediaTypeFromMsgType(replied.msgType);
        if (downloadCode && mediaType) {
          media.push({
            downloadCode,
            mediaType,
            fileName: replied.content?.fileName,
          });
        }
      }
      return {
        referencedText: text || undefined,
        isReplyToBot,
        media,
      };
    }

    // Legacy format: quoteMessage
    // 日本語: 旧来の形式: quoteMessage
    if (data.quoteMessage) {
      const quote = data.quoteMessage;
      const isReplyToBot =
        !!data.chatbotUserId && quote.senderId === data.chatbotUserId;
      const text = quote.text?.content?.trim();
      return { referencedText: text || undefined, isReplyToBot, media: [] };
    }

    return { isReplyToBot: false, media: [] };
  }

  /**
   * Warn once when a chat-record payload yields nothing to show the model.
   * Both chat-record paths degrade silently otherwise — `parseJsonArray`
   * swallows JSON errors, the top-level path falls back to `(chat record)`
   * and the replied path to an empty quote — matching this file's convention
   * of logging degraded paths (`onDownStream`, `onMessage`).
   *
   * 日本語
   * チャット記録ペイロードからモデルに見せるものが何も得られなかったときに警告する。
   * そうしないと両方のチャット記録経路が黙って劣化する。`parseJsonArray` は JSON エラーを握りつぶし、
   * トップレベル経路は `(chat record)` に、返信経路は空の引用にフォールバックする。劣化経路を
   * ログに出すというこのファイルの慣習（`onDownStream`、`onMessage`）に合わせている。
   */
  private warnEmptyChatRecord(content?: DingTalkMessageContent): void {
    process.stderr.write(
      `[DingTalk:${this.name}] chat record had no readable content ` +
        `(content keys: ${sanitizeLogText(describeChatRecordKeys(content), 200)})\n`,
    );
  }

  /**
   * The partial degradation the empty-record warning cannot see: a title or
   * summary rendered, so the result is non-empty, but the entries key that
   * arrived produced no lines at all (an object encoding such as
   * `{"list":[...]}`, a non-array, or a present-but-unusable first alias).
   * Every forwarded message is dropped and the user reports only that "the bot
   * cannot see forwarded messages"; without this line nothing in the log
   * distinguishes that from model behaviour.
   *
   * 日本語
   * 「記録が空」警告では見えない部分的な劣化。タイトルや要約は描画されたので結果は空ではないが、
   * 届いたエントリのキーから 1 行も生成されなかった場合（`{"list":[...]}` のようなオブジェクト形式、
   * 配列でない、最初の別名キーが存在するが使えない、など）。転送メッセージはすべて落ち、ユーザーは
   * 「ボットが転送メッセージを見られない」とだけ報告する。この行がないと、それをモデルの挙動と
   * 区別できる情報がログに何も残らない。
   */
  private warnUnreadableChatRecordEntries(
    content?: DingTalkMessageContent,
  ): void {
    process.stderr.write(
      `[DingTalk:${this.name}] chat record summary rendered but no readable entries ` +
        `(content keys: ${sanitizeLogText(describeChatRecordKeys(content), 200)})\n`,
    );
  }

  /**
   * Build a text summary from a repliedMsg, handling text, richText, chat
   * records, and media message types with placeholders.
   *
   * 日本語
   * repliedMsg からテキストの要約を作る。テキスト、リッチテキスト、チャット記録を扱い、
   * メディア系のメッセージ種別はプレースホルダーにする。
   */
  private summarizeRepliedContent(replied: DingTalkRepliedMsg): string {
    const msgType = replied.msgType;
    const content = replied.content;

    // Direct text content
    // 日本語: 直接のテキスト内容
    if (content?.text?.trim()) {
      return content.text.trim();
    }

    // RichText: concatenate text parts, placeholder for images
    // 日本語: リッチテキスト: テキスト部分を連結し、画像はプレースホルダーにする
    if (content?.richText && Array.isArray(content.richText)) {
      const parts: string[] = [];
      for (const part of content.richText) {
        const partType = richTextPartType(part);
        const partText =
          typeof part.text === 'string' ? part.text : part.content;
        if (partType === 'text' && partText) {
          parts.push(partText);
        } else if (partType === 'picture') {
          parts.push('[image]');
        } else if (partType === 'at' && part.atName) {
          parts.push(`@${part.atName}`);
        }
      }
      const summary = parts.join('').trim();
      if (summary) return summary;
    }

    if (msgType === 'chatRecord') {
      // The quote budget, not the record budget: this text becomes
      // `envelope.referencedText`, which `ChannelBase` renders through
      // `sanitizeQuotedText(..., 500)`. Rendered to 4000 the quote arrives cut
      // at 500 with a bare `…` — announcement and all — so the model is told
      // nothing about what it is missing.
      // 日本語: 記録の予算ではなく引用の予算を使う。このテキストは `envelope.referencedText` になり、
      // `ChannelBase` が `sanitizeQuotedText(..., 500)` で描画する。4000 で描画すると、引用は 500 で
      // 切られ、告知もろとも末尾がただの `…` になるので、モデルは何が欠けているかを一切知らされない。
      const { text, entriesDropped } = formatChatRecord(
        content,
        MAX_QUOTED_CHAT_RECORD_CHARS,
      );
      if (!text) this.warnEmptyChatRecord(content);
      else if (entriesDropped) this.warnUnreadableChatRecordEntries(content);
      return text;
    }

    // Media type placeholders. Shared with the chat-record entry formatter so
    // the same message type is never described two ways to the model.
    // 日本語: メディア種別のプレースホルダー。チャット記録エントリの整形処理と共有し、同じ種別の
    // メッセージがモデルに 2 通りに説明されることがないようにする。
    return mediaTypePlaceholder(msgType, content?.fileName) ?? '';
  }

  /**
   * Map a DingTalk message type to the media type used for downloads. Shared
   * by the direct-media (`extractContent`) and quoted-media
   * (`extractQuotedContext`) paths so the mapping cannot drift between them.
   *
   * 日本語
   * DingTalk のメッセージ種別を、ダウンロードで使うメディア種別に対応付ける。直接メディア
   * （`extractContent`）と引用メディア（`extractQuotedContext`）の両経路で共有し、対応がずれないようにする。
   */
  private mediaTypeFromMsgType(
    msgType: string | undefined,
  ): 'image' | 'file' | 'audio' | 'video' | undefined {
    if (msgType === 'picture') return 'image';
    if (msgType === 'file' || msgType === 'audio' || msgType === 'video') {
      return msgType;
    }
    return undefined;
  }

  /**
   * Extract text and media download codes from an incoming DingTalk message.
   * Handles text, richText, chat records, picture, file, audio, and video
   * message types.
   *
   * 日本語
   * 受信した DingTalk メッセージからテキストとメディアのダウンロードコードを取り出す。
   * テキスト、リッチテキスト、チャット記録、画像、ファイル、音声、動画の各種別を扱う。
   * 【補足】戻り値の syntheticText は「text がユーザーの言葉ではなく、こちらで生成した
   * プレースホルダー（例: `(image)`）か」を示す。placeholder は、メディアを添付できたら本文から
   * 消すべき文字列（attachMedia の cleanPlaceholderText）。
   */
  private extractContent(data: DingTalkMessageData): {
    text: string;
    downloadCodes: string[];
    mediaType?: 'image' | 'file' | 'audio' | 'video';
    fileName?: string;
    placeholder?: string;
    syntheticText: boolean;
  } {
    const msgtype = data.msgtype || 'text';

    if (msgtype === 'richText') {
      const richText = data.content?.richText;
      if (!Array.isArray(richText)) {
        return { text: '', downloadCodes: [], syntheticText: false };
      }
      let text = '';
      const codes: string[] = [];
      for (const part of richText) {
        const partType = part.type || 'text';
        if (partType === 'text' && part.text) {
          text += part.text;
        } else if (partType === 'picture' && part.downloadCode) {
          codes.push(part.downloadCode);
        }
      }
      return {
        text: text.trim() || (codes.length > 0 ? '(image)' : ''),
        downloadCodes: codes,
        mediaType: codes.length > 0 ? 'image' : undefined,
        syntheticText: text.trim().length === 0 && codes.length > 0,
      };
    }

    if (msgtype === 'picture') {
      const code = data.content?.downloadCode;
      return {
        text: '(image)',
        downloadCodes: code ? [code] : [],
        mediaType: this.mediaTypeFromMsgType(msgtype),
        syntheticText: Boolean(code),
      };
    }

    if (msgtype === 'file') {
      const code = data.content?.downloadCode;
      const fileName = data.content?.fileName || undefined;
      const placeholder = `(file: ${fileName || 'file'})`;
      return {
        text: placeholder,
        downloadCodes: code ? [code] : [],
        mediaType: this.mediaTypeFromMsgType(msgtype),
        fileName,
        placeholder,
        syntheticText: Boolean(code),
      };
    }

    if (msgtype === 'audio') {
      const code = data.content?.downloadCode;
      const recognition = data.content?.recognition;
      // A transcript is the user's own words, so it stays gated on the
      // configured prefix -- the same call WeCom makes for its voice
      // branch. An untranscribed note carries only the `(audio)`
      // placeholder and runs as synthetic media instead.
      // 日本語: 音声認識の書き起こし（recognition）はユーザー自身の言葉なので、設定されたプレフィックス
      // による判定の対象のままにする（WeCom の音声分岐と同じ判断）。書き起こしのない音声は
      // `(audio)` プレースホルダーだけを持ち、代わりに合成メディアとして扱われる。
      return {
        text: recognition || '(audio)',
        downloadCodes: code ? [code] : [],
        mediaType: this.mediaTypeFromMsgType(msgtype),
        placeholder: recognition ? undefined : '(audio)',
        syntheticText: !recognition && Boolean(code),
      };
    }

    if (msgtype === 'video') {
      const code = data.content?.downloadCode;
      return {
        text: '(video)',
        downloadCodes: code ? [code] : [],
        mediaType: this.mediaTypeFromMsgType(msgtype),
        placeholder: '(video)',
        syntheticText: Boolean(code),
      };
    }

    if (msgtype === 'chatRecord') {
      const { text, entriesDropped } = formatChatRecord(data.content);
      if (!text) this.warnEmptyChatRecord(data.content);
      else if (entriesDropped)
        this.warnUnreadableChatRecordEntries(data.content);
      return {
        text: text || '(chat record)',
        downloadCodes: [],
        syntheticText: !text,
      };
    }

    // Default: text message
    // 日本語: 既定: テキストメッセージ
    return {
      text: data.text?.content?.trim() || '',
      downloadCodes: [],
      syntheticText: false,
    };
  }

  /**
   * Download a media file and attach it to the envelope.
   * Images → base64 in envelope; files → saved to temp dir with path in text.
   *
   * `cleanPlaceholderText` is the placeholder `extractContent` generated for
   * this message's own media — `(audio)`, `(video)`, `(file: name)`. Only the
   * direct-media call site has one, and only that call may erase it: on the
   * quoted-media path `envelope.text` is the user's own reply, and a reply
   * that happens to read exactly like a placeholder must survive.
   *
   * 日本語
   * メディアファイルをダウンロードして Envelope に添付する。
   * 画像 → Envelope に base64 で格納。ファイル → 一時ディレクトリに保存し、本文にパスを入れる。
   *
   * `cleanPlaceholderText` は、このメッセージ自身のメディアについて `extractContent` が生成した
   * プレースホルダー（`(audio)`、`(video)`、`(file: name)`）。これを持つのは直接メディアの
   * 呼び出し箇所だけで、それを消してよいのもその呼び出しだけである。引用メディアの経路では
   * `envelope.text` はユーザー自身の返信であり、たまたまプレースホルダーと同じ文面の返信は
   * 残さなければならない。
   */
  private async attachMedia(
    envelope: Envelope,
    downloadCode: string,
    mediaType: 'image' | 'file' | 'audio' | 'video',
    fileName?: string,
    cleanPlaceholderText?: string,
  ): Promise<void> {
    let token: string;
    try {
      token = await this.getProactiveToken();
    } catch {
      process.stderr.write(
        `[DingTalk:${this.name}] Cannot download media: access token refresh failed.\n`,
      );
      return;
    }
    const robotCode = this.config.clientId;
    if (!robotCode) {
      process.stderr.write(
        `[DingTalk:${this.name}] Cannot download media: missing robotCode.\n`,
      );
      return;
    }

    // 【補足】downloadMedia（media.ts）は downloadCode を DingTalk API でダウンロード URL に変換して取得する。
    // 失敗時は undefined が返り、添付なしで本文だけを届ける。
    const media = await downloadMedia(downloadCode, robotCode, token);
    if (!media) return;

    if (mediaType === 'image') {
      const mimeType = media.mimeType.startsWith('image/')
        ? media.mimeType
        : 'image/jpeg';
      envelope.attachments = [
        ...(envelope.attachments || []),
        {
          type: 'image',
          data: media.buffer.toString('base64'),
          mimeType,
        },
      ];
    } else {
      // Save the media to temp dir so the agent can read it.
      //
      // R1-2: these are synchronous throw sites — ENOSPC on a write of up to
      // 50 MB, ENAMETOOLONG from a quoted fileName over 255 bytes (`basename`
      // does not truncate), a TypeError from a truthy non-string fileName. An
      // escape rejects `processMessage`, whose catch sends the generic error
      // reply and never calls `handleInbound`; the msgId is already in
      // `seenMessages`, so DingTalk's retry is deduped and the user's prompt
      // is lost for good. Degrade the way a failed download already does:
      // skip the attachment, keep the text.
      //
      // 日本語
      // エージェントが読めるよう、メディアを一時ディレクトリに保存する。
      //
      // R1-2: ここは同期的に例外が出る箇所である。最大 50MB の書き込みでの ENOSPC（容量不足）、
      // 255 バイトを超える引用ファイル名での ENAMETOOLONG（`basename` は切り詰めない）、
      // 真値だが文字列でない fileName での TypeError など。例外が漏れると `processMessage` が reject され、
      // その catch は汎用エラーの返信を送るだけで `handleInbound` を呼ばない。msgId は既に
      // `seenMessages` に入っているので DingTalk の再送も重複排除され、ユーザーのプロンプトは永久に
      // 失われる。ダウンロード失敗時と同じように劣化させる: 添付は飛ばし、本文は残す。
      // 【補足】保存先は OS の一時ディレクトリ配下 channel-files/<UUID>/（衝突しないよう毎回新規）。
      let dir: string | undefined;
      let filePath: string;
      let safeName: string;
      try {
        dir = join(tmpdir(), 'channel-files', randomUUID());
        mkdirSync(dir, { recursive: true });
        safeName =
          basename(typeof fileName === 'string' ? fileName : '') ||
          `dingtalk_${mediaType}_${Date.now()}.${
            GENERATED_MEDIA_EXT[media.mimeType] ?? 'bin'
          }`;
        filePath = join(dir, safeName);
        writeFileSync(filePath, media.buffer);
      } catch (error) {
        // The store directory (and any partial file) is useless without the
        // attachment — remove it so failed stores do not accumulate in tmpdir.
        // 日本語: 保存ディレクトリ（と書きかけのファイル）は添付が無ければ役に立たない。
        // 失敗した保存が一時ディレクトリに溜まらないよう削除する。
        if (dir) {
          try {
            rmSync(dir, { recursive: true, force: true });
          } catch {
            // Best effort; the degraded delivery below is the contract.
            // 日本語: ベストエフォート。下の劣化した配信（本文のみ）こそが約束する動作である。
          }
        }
        process.stderr.write(
          `[DingTalk:${this.name}] Cannot store media, delivering the text without it: ${sanitizeLogText(
            error instanceof Error ? error.message : String(error),
            300,
          )}\n`,
        );
        return;
      }

      // Clean up the placeholder this message's own media produced.
      // 日本語: このメッセージ自身のメディアが生成したプレースホルダーを本文から消す。
      if (
        cleanPlaceholderText !== undefined &&
        envelope.text === cleanPlaceholderText
      ) {
        envelope.text = '';
      }

      envelope.attachments = [
        ...(envelope.attachments || []),
        {
          type: mediaType,
          filePath,
          mimeType: media.mimeType,
          fileName: safeName,
        },
      ];
    }
  }

  // 【補足】onMessage: ロボットメッセージ受信時の中心処理（registerMessageHandler から呼ばれる）。
  // 1. ペイロードを解析し、msgId で重複排除（DingTalk は ACK されないと再送するため）。
  // 2. sessionWebhook が無い / conversationId の無いグループメッセージは破棄。
  // 3. conversationId → sessionWebhook をキャッシュ（返信送信に使う）。
  // 4. extractContent / extractQuotedContext で本文・メディア・引用を取り出す。
  // 5. DM の送信者情報（metadata）や @ メンション一覧を含む Envelope を組み立てる。
  // 6. メディアがあればダウンロード・添付してから、無ければそのまま handleInbound() へ渡す。
  // 7. 処理失敗時は参照 ID 付きの汎用エラーメッセージをユーザーに返す（詳細はログのみ）。
  // コールバックは素早く返すため、処理の Promise は待たない（fire-and-forget）。
  private onMessage(downstream: DWClientDownStream): void {
    try {
      const data: DingTalkMessageData =
        typeof downstream.data === 'string'
          ? JSON.parse(downstream.data)
          : (downstream.data as DingTalkMessageData);
      this.logDebugPayload('DingTalk', data);
      const dataMsgId = typeof data.msgId === 'string' ? data.msgId : undefined;
      const headerMsgId =
        typeof downstream.headers.messageId === 'string'
          ? downstream.headers.messageId
          : undefined;
      const msgId = dataMsgId || headerMsgId;

      // Dedup: DingTalk retries unACKed messages
      // 日本語: 重複排除: DingTalk は ACK されなかったメッセージを再送する
      if (msgId && this.seenMessages.has(msgId)) {
        return;
      }
      if (msgId) {
        this.seenMessages.set(msgId, Date.now());
        this.rememberInboundMessageId(msgId);
      }

      // 【補足】conversationType は '1' が 1 対 1、'2' がグループ。
      const isGroup = data.conversationType === '2';
      const sessionWebhook =
        typeof data.sessionWebhook === 'string'
          ? data.sessionWebhook
          : undefined;
      const conversationId =
        typeof data.conversationId === 'string'
          ? data.conversationId
          : undefined;
      const conversationTitle =
        typeof data.conversationTitle === 'string'
          ? data.conversationTitle
          : undefined;
      const isMentioned = Boolean(data.isInAtList);
      const senderNick =
        typeof data.senderNick === 'string' ? data.senderNick : undefined;
      const senderStaffId =
        typeof data.senderStaffId === 'string' ? data.senderStaffId : undefined;
      const senderIdValue =
        typeof data.senderId === 'string' ? data.senderId : undefined;

      if (!sessionWebhook) {
        process.stderr.write(
          `[DingTalk:${this.name}] No sessionWebhook in message, skipping.\n`,
        );
        return;
      }

      // A group message with no conversationId can't be routed to a stable
      // session — chatId would fall back to the expiring sessionWebhook and the
      // shared-session key would churn. Drop it rather than fragment the group.
      // 日本語: conversationId の無いグループメッセージは安定したセッションへ振り分けられない。chatId が
      // 期限付きの sessionWebhook にフォールバックし、共有セッションのキーが変わり続けてしまう。
      // グループのセッションを断片化させるより破棄する。
      if (DingtalkChannel.isUnroutableGroupMessage(isGroup, conversationId)) {
        // Include identifying context so an operator can tell whether one sender
        // or every group message is affected if DingTalk starts omitting
        // conversationId (API regression / edge-case message type).
        // 日本語: 識別のための文脈を含めておき、DingTalk が conversationId を省くようになった場合
        // （API の退行や特殊なメッセージ種別）に、特定の送信者だけか全グループメッセージかを
        // 運用者が判別できるようにする。
        process.stderr.write(
          `[DingTalk:${this.name}] Group message has no conversationId, skipping (msgId=${
            msgId || 'unknown'
          }, sender=${sanitizeSenderName(
            senderNick || senderStaffId || 'unknown',
          )})\n`,
        );
        return;
      }

      // Cache webhook by conversationId so sendMessage can look it up
      // 日本語: sendMessage が参照できるよう、conversationId をキーに Webhook をキャッシュする
      if (conversationId) {
        this.webhooks.set(conversationId, sessionWebhook);
      }

      process.stderr.write(
        `[DingTalk:${this.name}] message msgId=${sanitizeLogText(
          msgId || 'unknown',
          80,
        )} conversationId=${sanitizeLogText(
          conversationId || '',
          120,
        )} isGroup=${isGroup} isMentioned=${isMentioned} senderNick=${sanitizeLogText(
          senderNick || '',
          80,
        )} senderStaffId=${sanitizeLogText(
          senderStaffId || '',
          80,
        )} senderId=${sanitizeLogText(senderIdValue || '', 80)}\n`,
      );

      // Extract text and media info from message
      // 日本語: メッセージから本文とメディア情報を取り出す
      const content = this.extractContent(data);

      // Extract quoted message context
      // 日本語: 引用メッセージの文脈を取り出す
      const quoted = this.extractQuotedContext(data);

      const chatId = conversationId || sessionWebhook;

      // Carry mention targets as a structured envelope field (like
      // referencedText) so ChannelBase renders the marker after prompt
      // sanitization.
      // 日本語: メンション先は（referencedText と同様に）Envelope の構造化フィールドとして運び、
      // ChannelBase がプロンプトの無害化の後でマーカーを描画するようにする。
      const mentionedMemberIds = isGroup ? collectNonBotMentionIds(data) : [];
      const senderId = senderStaffId || senderIdValue || '';
      const senderName = senderNick || senderId || 'Unknown';

      // A user-scope 1:1 DM gets no [sender] tag from ChannelBase — that prefix
      // needs isGroup or sessionScope 'single' — so neither the model nor the
      // transcript (which renders exactly the prompt) would record who sent
      // this. metadata is appended AFTER command parsing, so locally dispatched
      // DM commands and `!` shell never see it; an agent-exposed command does,
      // and its parser sweeps everything past the command path into `args`, so
      // a DM opening on a bare command token gets no identity line. trimStart
      // because the audio and chat-record branches hand back untrimmed text. It
      // stays one line because that append folds CR/LF to spaces. The nick is
      // attacker-controlled and the ID is platform-opaque, so both go through
      // the shared name sanitizer. The ID is spelled out only next to a nick,
      // otherwise the same value reads twice.
      //
      // 日本語
      // user スコープの 1 対 1 DM には ChannelBase が [sender] タグを付けない（そのプレフィックスは
      // isGroup か sessionScope 'single' が条件）。そのため、モデルもトランスクリプト（プロンプトを
      // そのまま描画する）も、誰が送ったかを記録できない。metadata はコマンド解析の「後」に付け足される
      // ので、ローカルで処理される DM コマンドや `!` シェルには見えない。エージェントに公開された
      // コマンドには見えるが、そのパーサーはコマンドパス以降をすべて `args` に取り込むので、
      // コマンドトークンだけで始まる DM には身元の行を付けない。音声とチャット記録の分岐は
      // trim していないテキストを返すので trimStart する。付け足し処理が CR/LF を空白に畳むので
      // 1 行のままである。ニックネームは攻撃者が制御でき、ID はプラットフォーム固有で中身が不明なので、
      // どちらも共通の名前サニタイザーを通す。ID はニックネームがあるときだけ併記する
      // （そうでないと同じ値が 2 回現れる）。
      const dmSenderId =
        senderNick && senderId
          ? ` (sender ID: ${sanitizeSenderName(senderId)})`
          : '';
      const dmCommandToken =
        content.text.trimStart().match(/^\/(\S+)/)?.[1] ?? '';
      const dmSenderMetadata =
        !isGroup &&
        this.config.sessionScope !== 'single' &&
        !SLASH_COMMAND_TOKEN_RE.test(dmCommandToken)
          ? `Direct message from ${sanitizeSenderName(senderNick || senderId)}${dmSenderId}`
          : undefined;

      // 【補足】Envelope は channel-base の共通メッセージ表現。ChannelBase がこれをセッションに振り分け、
      // プロンプトに変換してエージェントへ送る。`true as const` はリテラル型 true として扱わせる指定。
      const envelope: Envelope = {
        channelName: this.name,
        senderId,
        senderName,
        chatId,
        ...(isGroup && conversationTitle
          ? { chatName: conversationTitle }
          : {}),
        text: content.text,
        ...(content.syntheticText ? { syntheticText: true as const } : {}),
        ...(mentionedMemberIds.length > 0 ? { mentionedMemberIds } : {}),
        ...(dmSenderMetadata ? { metadata: dmSenderMetadata } : {}),
        isGroup,
        isMentioned,
        isReplyToBot: quoted.isReplyToBot,
        referencedText: quoted.referencedText,
      };

      // Reactions are resolved later via the chatId passed to
      // onPromptStart/onPromptEnd — no extra bookkeeping needed.
      // 日本語: リアクションは後で onPromptStart/onPromptEnd に渡される chatId から解決するので、
      // 追加の管理は不要。
      envelope.messageId = msgId;

      if (this.atSender && isGroup && senderStaffId) {
        (envelope as MentionTargetEnvelope)[mentionTarget] = senderStaffId;
      }

      const processMessage =
        content.downloadCodes.length > 0 || quoted.media.length > 0
          ? this.prepareThenHandleInbound(envelope, async () => {
              // Download media in callback order.
              // 日本語: コールバックの順序どおりにメディアをダウンロードする。
              if (content.downloadCodes.length > 0 && content.mediaType) {
                for (const downloadCode of content.downloadCodes) {
                  await this.attachMedia(
                    envelope,
                    downloadCode,
                    content.mediaType,
                    content.fileName,
                    content.placeholder,
                  );
                }
              }
              for (const media of quoted.media) {
                await this.attachMedia(
                  envelope,
                  media.downloadCode,
                  media.mediaType,
                  media.fileName,
                );
              }
            })
          : this.handleInbound(envelope);
      processMessage.catch((err) => {
        // Don't await — stream callback should return quickly
        // 日本語: await しない。Stream のコールバックは素早く返すべきだから。
        const reference = randomUUID().slice(0, 8);
        let errorSummary = 'Unknown error';
        try {
          errorSummary =
            err instanceof Error ? `${err.name}: ${err.message}` : String(err);
        } catch {
          // The user-facing fallback below must survive arbitrary rejections.
          // 日本語: 下のユーザー向けフォールバックは、どんな reject 値でも動作しなければならない。
        }
        process.stderr.write(
          `[DingTalk:${this.name}] Error handling message ref=${reference}: ${sanitizeLogText(
            errorSummary,
            300,
          )}\n`,
        );
        const fallbackMessage = formatInboundErrorMessage(err, reference);
        const sourceLabel = this.getInboundErrorSourceLabel(envelope);
        const delivery = sourceLabel
          ? this.sendThreadMessage(
              chatId,
              envelope.threadId,
              fallbackMessage,
              sourceLabel,
            )
          : this.sendMessage(chatId, fallbackMessage);
        delivery.catch(() => {});
      });
    } catch (err) {
      process.stderr.write(
        `[DingTalk:${this.name}] Failed to parse message: ${err}\n`,
      );
    }
  }
}
