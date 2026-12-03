/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Display summaries for held peer messages.
 *
 * A held message is shown to a human who is about to decide whether to run it,
 * so everything peer-authored is sanitized and bounded before it reaches a
 * surface. The summary type carries the disclosures with it — truncation, the
 * attachment count, and the fact that identity is only claimed — so no surface
 * can render a summary while omitting them.
 *
 * The promise, stated exactly: **before you decide what to do with a message,
 * every string that message brought with it has been sanitized.** The subject is
 * the message. The peer listing around it — display names and cwds read from the
 * session registry — is an address book rather than message content, and is not
 * covered here: a session that names itself in escape sequences damages its own
 * addressability, which is a different problem from misleading the person
 * holding the approval prompt.
 *
 * 日本語
 * 保留中（held）のピアメッセージの表示用要約。
 *
 * 保留メッセージは、それを実行するかどうか判断しようとしている人間に見せるものなので、
 * ピアが書いたものはすべて、画面に出る前にサニタイズ（無害化）され長さを制限される。
 * 要約の型には開示事項（切り詰めたこと、添付ファイル数、送信者の名乗りは自称にすぎないこと）
 * が含まれているので、どの画面もそれらを省いて要約を表示することはできない。
 *
 * 約束を正確に書くと: **メッセージをどう扱うか決める前に、そのメッセージが持ち込んだ
 * すべての文字列はサニタイズ済みである。** 対象はメッセージ自体である。その周りのピア一覧
 * （セッションレジストリから読む表示名や cwd）はメッセージ内容ではなくアドレス帳なので、
 * ここでは扱わない。エスケープシーケンスで自分を名付けたセッションは自分の宛先指定のしやすさを
 * 損なうだけで、承認プロンプトを前にした人を欺くこととは別の問題である。
 */

// 【補足】このファイルの役割:
// - ピアから届いた信頼できないテキストを、端末に安全に表示できる形にする共通ユーティリティ。
// - summarizeHeldMessage: 受信ポリシーで保留されたメッセージの要約（inbound-policy.ts、
//   CLI の /peers コマンド packages/harness/cli/src/ui/commands/peersCommand.ts から使用）。
// - formatPeerAttribution: 送信者名の表示（CLI の PeerInboundApprovalDialog.tsx、
//   messages/PeerMessage.tsx から使用）。
// - boundPeerBodyForFeed: 会話フィードに表示する本文の長さ制限（PeerMessage.tsx から使用）。
// 【補足】「held（保留）」とは、他セッションから届いたメッセージを自動実行せず、
// ユーザーの承認を待っている状態のこと。

import type { QueuedCommand } from '../input/types.js';
import { peerHandleFromAddress } from './peer-address.js';

/** Longest one-line preview, used by `/peers` and the dialog header. （1 行プレビューの最大長。`/peers` とダイアログのヘッダーで使う） */
export const MAX_PREVIEW_LENGTH = 120;

/** Most body lines a dialog shows. （ダイアログに表示する本文の最大行数） */
export const MAX_BODY_LINES = 8;

/** Longest single body line a dialog shows. （ダイアログに表示する本文 1 行の最大長） */
export const MAX_BODY_LINE_LENGTH = 240;

/**
 * Most body lines the conversation feed shows when expanded.
 *
 * Looser than the dialog's bound because the feed is reading material rather
 * than the basis of a decision, and tighter than unbounded because the inbound
 * frame cap is a megabyte: without a bound here one peer can push everything
 * else off the screen, and the feed is neither scrollable nor cheap to redraw.
 *
 * 日本語
 * 会話フィードで展開表示するときの本文の最大行数。
 *
 * フィードは判断材料ではなく読み物なのでダイアログより緩くしているが、受信フレームの上限は
 * 1 MB もあるので無制限にはしない。ここに上限が無いと 1 つのピアが他の表示をすべて画面外に
 * 押し出せてしまい、しかもフィードはスクロールできず再描画も安くない。
 */
export const MAX_FEED_BODY_LINES = 40;

/** Longest single body line the feed shows. （フィードに表示する本文 1 行の最大長） */
export const MAX_FEED_BODY_LINE_LENGTH = 2000;

/** Longest claimed name retained. （保持する自称名の最大長） */
export const MAX_CLAIMED_NAME_LENGTH = 80;

/**
 * Characters removed before peer text is displayed.
 *
 * Scoped to what could impersonate this CLI's own chrome or subvert how the
 * terminal lays text out, rather than to punctuation in general:
 *
 * - C0/C1 controls except newline and tab, which covers ANSI escapes;
 * - zero-width characters, bidi overrides and isolates, which can reorder a line
 *   so it reads as something other than what will run;
 * - box-drawing and block elements, which are what dialog borders are made of.
 *
 * Deliberately *not* a general Unicode quote/bracket/dash strip. Those classes
 * are ordinary punctuation in Chinese and Japanese text, and removing them would
 * mangle the common case to defend against the rare one.
 *
 * 日本語
 * ピアのテキストを表示する前に取り除く文字。
 *
 * 句読点全般ではなく、この CLI 自身の UI 装飾（chrome）になりすませるものや、端末の
 * テキスト配置を乱せるものに限定している:
 *
 * - 改行とタブを除く C0/C1 制御文字（ANSI エスケープシーケンスもこれに含まれる）
 * - ゼロ幅文字、双方向（bidi）オーバーライドと分離文字。行の並びを入れ替えて、実際に
 *   実行される内容とは違うものに見せかけられる
 * - 罫線素片とブロック要素。ダイアログの枠線はこれらでできている
 *
 * Unicode の引用符・括弧・ダッシュ全般を除去するものでは *意図的に* ない。それらは中国語や
 * 日本語の文章では普通の句読点であり、除去すると稀なケースを守るためによくあるケースを
 * 壊してしまう。
 */
const UNSAFE_DISPLAY_CHARS = new RegExp(
  '[' +
    '\\u0000-\\u0008\\u000B-\\u001F\\u007F-\\u009F' + // controls, incl. ESC （制御文字。ESC を含み、タブ \u0009 と改行 \u000A は除外）
    '\\u200B-\\u200F\\u2028\\u2029\\u202A-\\u202E\\u2066-\\u2069' + // zero-width, bidi （ゼロ幅文字、双方向制御文字）
    '\\u2500-\\u259F' + // box drawing and block elements （罫線素片とブロック要素）
    ']',
  'g',
);

/** Strips display-unsafe characters, preserving newlines and tabs. （表示に危険な文字を除去する。改行とタブは残す） */
// 【補足】peer-mention.ts の isMentionableLabel など、ピア由来の文字列を扱う各所から使われる。
// 山括弧 `<>` は除去しない点に注意（モデル向けに使う側で別途除去している）。
export function sanitizeForDisplay(text: string): string {
  return text.replace(UNSAFE_DISPLAY_CHARS, '');
}

/** Stands in for a sender that offered neither a name nor a usable address. （名前も有効なアドレスも示さなかった送信者の代わりに表示するラベル） */
export const UNKNOWN_PEER_LABEL = '@peer';

/**
 * Whether a label already ends in a given suffix, ignoring anything a relay
 * appended.
 *
 * A teammate relaying through a session signs `<session> / <member>`
 * (`agents/teams/agent-team-tools.ts`), so the part that carries the handle is the
 * segment before the separator. Registry-free on purpose: the same rule has to
 * apply on the peer listing, which has a whole population in hand, and on a
 * single arriving message, which has nothing but itself.
 *
 * 日本語
 * ラベルが指定のサフィックスで終わっているか。中継者が付け足した部分は無視する。
 *
 * セッション経由で中継するチームメイトは `<session> / <member>` という署名を付ける
 * （`agents/teams/agent-team-tools.ts`）ので、ハンドルを含むのは区切りより前の部分。
 * あえてレジストリに依存しない作りにしている。同じ規則を、全ピアを手元に持つピア一覧
 * （peer-listing.ts の handleFact）にも、自分自身しか情報の無い単一の受信メッセージにも
 * 適用する必要があるため。
 * 【補足】例: labelCarriesHandle('qwen-4-46 / reviewer', '46') → true
 */
export function labelCarriesHandle(label: string, suffix: string): boolean {
  const session = label.split(' / ')[0]?.trimEnd() ?? '';
  return session.endsWith(`-${suffix}`);
}

// 【補足】送信者の表示用情報。name が主表示、handleSuffix は名乗りとアドレスが食い違う
// ときだけ付く補助表示（例: name="reviewer", handleSuffix="-46"）。
export interface PeerAttribution {
  /** Primary token: the claimed name, the handle alone, or `@peer`. （主表示: 自称名、ハンドル単独、または `@peer`） */
  name: string;
  /**
   * The address-derived handle, present only when {@link name} does not already
   * carry it. Rendered secondary — it is a correction, not the subject.
   *
   * 日本語
   * アドレスから導出したハンドル。{@link name} がすでにそれを含んでいない場合だけ存在する。
   * 主題ではなく訂正情報なので、副次的に表示される。
   */
  handleSuffix?: string;
}

/**
 * Names the sender of one message, for every surface that shows it to a human.
 *
 * Both inputs are sender-authored. The handle is the half that can be checked:
 * it is derived from the address the sender asks for replies at, so it either
 * agrees with the claimed name or exposes that the two disagree.
 *
 * An untitled session already signs itself `base-<handle>`
 * (`displayNameForSession`), which is why the handle is *compared* rather than
 * prepended. Printing it unconditionally renders the same two hex digits twice
 * on the ordinary row and spends the reader's attention on agreement; comparing
 * lets a consistent claim read as one clean name and makes a disagreeing one
 * the thing that stands out.
 *
 * Sanitizes here rather than trusting callers: this is the type through which
 * peer-authored names reach a terminal.
 *
 * 日本語
 * 1 通のメッセージの送信者名を、人間に見せるすべての画面向けに作る。
 *
 * 入力はどちらも送信者が書いたもの。検証できるのはハンドルの方で、送信者が返信先として
 * 指定するアドレスから導出されるため、自称名と一致するか、食い違っていることを露呈させる。
 *
 * タイトル無しセッションはすでに `base-<handle>` と署名している（`displayNameForSession`）ので、
 * ハンドルは先頭に付けるのではなく *比較* する。無条件に表示すると普通の行で同じ 16 進 2 桁が
 * 2 回出て、一致していることに読み手の注意を使わせてしまう。比較すれば、整合する名乗りは
 * 1 つのきれいな名前として読め、食い違う名乗りだけが目立つ。
 *
 * 呼び出し側を信用せずここでサニタイズする。この型こそが、ピアの書いた名前が端末に届く経路だから。
 * 【補足】戻り値のパターン:
 *   - 名前なし → ハンドルがあれば "-46"、無ければ "@peer"
 *   - 名前がハンドルを含む（またはハンドル不明）→ { name }
 *   - 名前がハンドルを含まない → { name, handleSuffix: "-46" }（なりすましの可能性を示す）
 */
export function formatPeerAttribution(message: {
  from?: string;
  claimedName?: string;
}): PeerAttribution {
  const handle =
    message.from !== undefined ? peerHandleFromAddress(message.from) : undefined;
  const name = sanitizeForDisplay(message.claimedName ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_CLAIMED_NAME_LENGTH);

  if (!name) {
    return { name: handle ? `-${handle}` : UNKNOWN_PEER_LABEL };
  }
  if (handle === undefined || labelCarriesHandle(name, handle)) {
    return { name };
  }
  return { name, handleSuffix: `-${handle}` };
}

/** Joins an attribution for a single-line context. （1 行で表示する場面向けに送信者表示を連結する） */
export function joinPeerAttribution(attribution: PeerAttribution): string {
  return attribution.handleSuffix
    ? `${attribution.name} ${attribution.handleSuffix}`
    : attribution.name;
}

// 【補足】保留メッセージ 1 通分の表示用要約。summarizeHeldMessage が生成し、
// 承認ダイアログや /peers コマンドが表示する。
export interface HeldMessageSummary {
  /** Single line, sanitized and capped at {@link MAX_PREVIEW_LENGTH}. （サニタイズ済みで {@link MAX_PREVIEW_LENGTH} 文字までの 1 行プレビュー） */
  preview: string;
  /** Sanitized body for a dialog, bounded by lines and line length. （ダイアログ用のサニタイズ済み本文。行数と行の長さで制限） */
  body: string;
  /** True when {@link body} omits part of the message. （{@link body} がメッセージの一部を省略している場合 true） */
  truncated: boolean;
  /**
   * Attachments already copied into this session's uploads directory.
   *
   * Disclosed rather than merely counted internally: approving a message that
   * silently brought files is not an informed decision.
   *
   * 日本語
   * このセッションのアップロード用ディレクトリにすでにコピーされた添付ファイルの数。
   *
   * 内部で数えるだけでなく利用者に開示する。ファイルを黙って持ち込んだメッセージを承認するのは、
   * 十分な情報に基づいた判断とは言えないため。
   */
  attachmentCount: number;
  /** Sender-authored display name. Claimed, never verified. （送信者が書いた表示名。自称であり検証されていない） */
  claimedName?: string;
  /** Sender-authored reply address. Claimed, never verified. （送信者が書いた返信先アドレス。自称であり検証されていない） */
  claimedAddress: string;
}

/** Stands in for a peer that sent an envelope with nothing inside it. （中身の無いエンベロープを送ってきたピアの本文の代わりに表示する文字列） */
export const EMPTY_BODY_PLACEHOLDER = '(empty message)';

// 【補足】キューに積まれたコマンドから、プレビュー用の本文テキストを取り出す。
// 文字列として取り出せなければ undefined（呼び出し側が describeOpaqueBody で代替する）。
function bodyTextOf(command: QueuedCommand): string | undefined {
  // A peer command's `prompt` is the envelope the *model* reads, so previewing
  // it spends the whole budget on markup and shows none of the message.
  // `origin.body` is the same text before wrapping — and before the `@"path"`
  // attachment prefix, which the summary discloses separately as a count.
  //
  // 日本語
  // ピアコマンドの `prompt` は *モデル* が読むエンベロープ（XML 風の包み）なので、それを
  // プレビューすると文字数の予算をすべてマークアップに使い、メッセージ本体が何も見えない。
  // `origin.body` は包む前の同じテキストで、`@"path"` の添付プレフィックスも付く前のもの
  // （添付は要約で件数として別途開示する）。
  const origin = command.origin;
  if (origin?.kind === 'peer' && typeof origin.body === 'string') {
    // An envelope may legitimately carry an empty body — the parser defaults it
    // to '' — and rendering that as blank space tells a reviewer even less than
    // the markup this replaces.
    // （エンベロープの本文が空なのは正当にあり得る（パーサーは既定で '' にする）。それを空白として
    // 表示すると、置き換え前のマークアップよりもさらに確認者に何も伝わらないので、プレースホルダーにする）
    return origin.body.trim() === '' ? EMPTY_BODY_PLACEHOLDER : origin.body;
  }
  if (typeof command.prompt === 'string') return command.prompt;
  if (typeof command.displaySummary === 'string') return command.displaySummary;
  return undefined;
}

/** Describes a body we cannot preview, without coercing it to a string. （プレビューできない本文を、文字列に変換せずに説明する） */
// 【補足】prompt が配列（画像などを含むマルチパート）の場合、ブロック数と概算文字数だけを示す。
function describeOpaqueBody(command: QueuedCommand): string {
  const blocks = Array.isArray(command.prompt) ? command.prompt.length : 0;
  const chars = Array.isArray(command.prompt)
    ? JSON.stringify(command.prompt).length
    : 0;
  return `Unpreviewable content: ${blocks} block(s), ~${chars} chars`;
}

// 【補足】サニタイズ後に空白類（改行含む）を 1 個の空白に畳み、120 文字超なら "…" で切る。
function toPreview(text: string): string {
  const collapsed = sanitizeForDisplay(text).replace(/\s+/g, ' ').trim();
  return collapsed.length > MAX_PREVIEW_LENGTH
    ? `${collapsed.slice(0, MAX_PREVIEW_LENGTH)}…`
    : collapsed;
}

// 【補足】本文を行数・行長で制限する共通処理（ダイアログ用とフィード用で上限だけ変えて使う）。
// 戻り値: 制限後の本文、末尾で捨てた行数、1 行でも長さで切ったかどうか。
function bound(
  text: string,
  maxLines: number,
  maxLineLength: number,
): { body: string; omittedLines: number; truncatedLine: boolean } {
  const lines = sanitizeForDisplay(text).split('\n');
  const kept = lines.slice(0, maxLines);
  let truncatedLine = false;

  const bounded = kept.map((line) => {
    if (line.length <= maxLineLength) return line;
    truncatedLine = true;
    return `${line.slice(0, maxLineLength)}…`;
  });

  return {
    body: bounded.join('\n').trim(),
    omittedLines: Math.max(0, lines.length - maxLines),
    truncatedLine,
  };
}

function toBoundedBody(text: string): { body: string; truncated: boolean } {
  const { body, omittedLines, truncatedLine } = bound(
    text,
    MAX_BODY_LINES,
    MAX_BODY_LINE_LENGTH,
  );
  return { body, truncated: omittedLines > 0 || truncatedLine };
}

export interface BoundedPeerBody {
  /** Sanitized body, bounded by line count and line length. （行数と行長で制限したサニタイズ済み本文） */
  body: string;
  /** Lines dropped from the end, for the caller to disclose. （末尾で捨てた行数。呼び出し側が開示するため） */
  omittedLines: number;
}

/**
 * Bounds a peer body for the conversation feed.
 *
 * Separate bounds from {@link summarizeHeldMessage}'s, same sanitizer. The
 * omitted count is returned rather than folded into the text so the caller can
 * render it as chrome instead of as something the peer appears to have written.
 *
 * 日本語
 * 会話フィードに表示するピアの本文を制限する。
 *
 * {@link summarizeHeldMessage} とは上限が別で、サニタイザーは同じ。省略した行数は本文に
 * 埋め込まず別に返す。そうすることで呼び出し側（CLI の PeerMessage.tsx）はそれを
 * ピアが書いた文字に見える形ではなく、UI 装飾として表示できる。
 */
export function boundPeerBodyForFeed(text: string): BoundedPeerBody {
  const source = text.trim() === '' ? EMPTY_BODY_PLACEHOLDER : text;
  const { body, omittedLines } = bound(
    source,
    MAX_FEED_BODY_LINES,
    MAX_FEED_BODY_LINE_LENGTH,
  );
  return { body, omittedLines };
}

export interface SummarizableMessage {
  command: QueuedCommand;
  from: string;
  fromName?: string;
  attachmentPaths?: readonly string[];
}

/**
 * Builds the display summary for one held message.
 *
 * Pure and synchronous: it is called on the inbound path, where blocking on I/O
 * would stall the socket reader.
 *
 * 日本語
 * 保留メッセージ 1 通分の表示用要約を作る。
 *
 * 純粋関数かつ同期処理。受信経路（inbound-policy.ts）から呼ばれ、そこで I/O を待つと
 * ソケットの読み取りが止まってしまうため。
 * 【補足】claimedAddress は 300 文字、claimedName は 80 文字で切る。
 * `...(claimedName ? { claimedName } : {})` は、値があるときだけプロパティを追加する
 * スプレッド構文のイディオム（undefined のプロパティを作らないため）。
 */
export function summarizeHeldMessage(
  message: SummarizableMessage,
): HeldMessageSummary {
  const text = bodyTextOf(message.command);
  const source = text ?? describeOpaqueBody(message.command);
  const { body, truncated } = toBoundedBody(source);

  const claimedName =
    message.fromName === undefined
      ? undefined
      : sanitizeForDisplay(message.fromName).trim().slice(0, MAX_CLAIMED_NAME_LENGTH);

  return {
    preview: toPreview(source),
    body,
    // An opaque body is fully described by its placeholder, so it is not a
    // truncation the user needs warning about.
    // （中身を表示できない本文はプレースホルダーで完全に説明されるので、警告すべき切り詰めではない）
    truncated: text === undefined ? false : truncated,
    attachmentCount: message.attachmentPaths?.length ?? 0,
    ...(claimedName ? { claimedName } : {}),
    claimedAddress: sanitizeForDisplay(message.from).slice(0, 300),
  };
}
