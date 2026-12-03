/**
 * Persisted satisfied / not-satisfied marks for assistant answers.
 *
 * The mark is Web Shell's own UI state: the host is notified through
 * `customization.assistantFeedback.onRate`, but never feeds state back. Storage
 * is therefore best-effort and local to this browser — a failure to read or
 * write must never affect the click that just happened.
 *
 * 日本語
 * アシスタントの回答に付ける「満足 / 不満足」（👍 / 👎）の印を永続化する。
 *
 * この印は Web Shell 自身の UI 状態である。ホスト（埋め込み先アプリ）には
 * `customization.assistantFeedback.onRate` で通知するが、ホストから状態が戻されることはない。
 * そのため保存はベストエフォートで、このブラウザのローカルに限られる。読み書きの失敗が、
 * 直前のクリック操作に影響してはならない。
 * 【補足】保存先は localStorage（ブラウザのキーバリュー保存領域）。
 * 主な呼び出し元: hooks/useAssistantFeedback.ts（状態管理）、components/MessageList.tsx（ボタン表示）。
 * 保存形式: { v: 1, <sessionId>: { <promptId>: 'up' | 'down' }, ... }
 */

import type {
  WebShellAssistantFeedbackInfo,
  WebShellAssistantFeedbackOptions,
  WebShellAssistantFeedbackUserMessage,
} from '../customization';
import type { TranscriptRenderMode } from '../transcriptRenderMode';

/**
 * Whether an assistant answer may carry satisfied / not-satisfied marks.
 *
 * Two conditions, both required: a session to store the mark under, and an
 * interactive rendering — read-only and document transcripts stay untouched
 * however much session context they carry.
 *
 * 日本語
 * アシスタントの回答に満足 / 不満足の印を付けられるようにするかを返す。
 *
 * 条件は 2 つで、両方必須: 印を保存するためのセッションがあること、そして対話型の描画であること。
 * 読み取り専用や文書モードの会話履歴は、どれだけセッション情報を持っていても対象外にする。
 * 【補足】さらに、ホストが options を渡し、かつ enabled を false にしていないことも条件になる。
 */
export function shouldOfferAssistantFeedback({
  renderMode,
  sessionId,
  options,
}: {
  renderMode: TranscriptRenderMode;
  sessionId?: string;
  options?: WebShellAssistantFeedbackOptions;
}): boolean {
  return (
    renderMode === 'interactive' &&
    sessionId !== undefined &&
    options !== undefined &&
    options.enabled !== false
  );
}

/**
 * Tells the host about a mark the user just made. The host is a listener, not
 * an authority: it cannot veto the mark, and a throw here must not reach the
 * click handler.
 *
 * 日本語
 * ユーザーが今付けた印をホストに知らせる。ホストは聞き手であって決定権者ではない。印を拒否する
 * ことはできず、ここでホストのハンドラーが例外を投げても、クリックハンドラーまで伝わってはならない
 * （try/catch で握りつぶし、警告ログだけ出す）。
 */
export function notifyAssistantFeedback(
  handler: ((info: WebShellAssistantFeedbackInfo) => void) | undefined,
  info: WebShellAssistantFeedbackInfo,
): void {
  if (!handler) return;
  try {
    handler(info);
  } catch (error) {
    console.warn('[web-shell] assistant feedback handler threw:', error);
  }
}

export type AssistantFeedbackRating = 'up' | 'down';

/** Session id -> turn prompt id -> mark. （セッション ID → ターンのプロンプト ID → 印、の 2 段のマップ） */
export type AssistantFeedbackStore = Record<
  string,
  Record<string, AssistantFeedbackRating>
>;

export const ASSISTANT_FEEDBACK_STORAGE_KEY =
  'qwen-web-shell-assistant-feedback';

/** Sessions kept in storage; the rest age out oldest-first. （保存しておくセッション数。超えた分は古いものから消える） */
export const MAX_ASSISTANT_FEEDBACK_SESSIONS = 10;

/** Characters of the turn's prompt forwarded to the host. （ホストに渡すターンのプロンプトの文字数） */
export const FEEDBACK_USER_MESSAGE_MAX_CHARS = 100;

/**
 * Summarises the turn's prompt for the host. Only the tail is kept: the end of
 * a prompt is what distinguishes it from its neighbours in a list of marks.
 *
 * 日本語
 * ホスト向けにターンのプロンプトを要約する。残すのは末尾だけ。印の一覧の中で、プロンプトを
 * 隣のものと区別できるのは末尾の部分だからである。
 * 【補足】本文が空（画像や添付ファイルだけ）の場合は '[图片]'（画像）/ '[附件]'（添付）という
 * 中国語の固定ラベルを返す（i18n されていない文字列で、ホストへの通知用データ）。
 */
export function describeFeedbackUserMessage(message: {
  content: string;
  images?: readonly unknown[];
  files?: readonly unknown[];
  timestamp?: number;
}): WebShellAssistantFeedbackUserMessage {
  const trimmed = message.content.trim();
  const text =
    trimmed.length > 0
      ? trimmed.slice(-FEEDBACK_USER_MESSAGE_MAX_CHARS)
      : [
          (message.images?.length ?? 0) > 0 ? '[图片]' : undefined,
          (message.files?.length ?? 0) > 0 ? '[附件]' : undefined,
        ]
          .filter((part): part is string => part !== undefined)
          .join(' ');
  return {
    text,
    ...(message.timestamp !== undefined
      ? { timestamp: message.timestamp }
      : {}),
  };
}

/**
 * The prompt that started the turn whose head message is `turnId`. A shell
 * turn's prompt is its command; anything else is reported as unknown rather
 * than guessed.
 *
 * 日本語
 * 先頭メッセージが `turnId` であるターンを始めたプロンプトを返す。シェルターン（`!` で実行したコマンド）の
 * プロンプトはそのコマンド。それ以外の種類は推測せず、不明（空）として報告する。
 * 【補足】先頭メッセージが見つからない場合も空のプロンプトとして扱われる（head が undefined でも
 * 最初の分岐に入り、content が '' になるため）。
 */
export function feedbackUserMessageOf(
  messages: readonly {
    id: string;
    role: string;
    content?: string;
    command?: string;
    images?: readonly unknown[];
    files?: readonly unknown[];
    timestamp?: number;
  }[],
  turnId: string,
): WebShellAssistantFeedbackUserMessage {
  const head = messages.find((message) => message.id === turnId);
  if (!head || head.role === 'user' || head.role === 'user_shell') {
    return describeFeedbackUserMessage({
      content: head?.command ?? head?.content ?? '',
      images: head?.images,
      files: head?.files,
      timestamp: head?.timestamp,
    });
  }
  return describeFeedbackUserMessage({ content: '' });
}

// 【補足】保存形式のバージョン。形式を変えたときに古い/新しいデータを誤読しないための目印。
const STORAGE_VERSION = 1;

const VALID_RATINGS: ReadonlySet<string> = new Set(['up', 'down']);

function isRating(value: unknown): value is AssistantFeedbackRating {
  return typeof value === 'string' && VALID_RATINGS.has(value);
}

// 【補足】オブジェクトのキーは（数値風でない限り）挿入順に並ぶので、末尾の N 件 = 最近編集した N セッション。
function keepMostRecentSessions(
  store: AssistantFeedbackStore,
): AssistantFeedbackStore {
  const sessionIds = Object.keys(store);
  if (sessionIds.length <= MAX_ASSISTANT_FEEDBACK_SESSIONS) return store;
  const kept: AssistantFeedbackStore = {};
  for (const sessionId of sessionIds.slice(-MAX_ASSISTANT_FEEDBACK_SESSIONS)) {
    kept[sessionId] = store[sessionId]!;
  }
  return kept;
}

/**
 * Reads the persisted marks, dropping anything unrecognizable rather than
 * guessing: a hand-edited or future payload must degrade to "nothing marked".
 *
 * 日本語
 * 保存済みの印を読み込む。認識できないものは推測せずに捨てる。手で編集されたデータや
 * 将来の形式のデータは「何も印がない」状態に劣化させなければならない。
 */
export function readAssistantFeedbackStore(): AssistantFeedbackStore {
  if (typeof window === 'undefined') return {};
  let parsed: unknown;
  try {
    const raw = window.localStorage.getItem(ASSISTANT_FEEDBACK_STORAGE_KEY);
    if (!raw) return {};
    parsed = JSON.parse(raw);
  } catch {
    // localStorage can be unavailable in private or embedded contexts, and the
    // stored value may not be JSON at all.
    // プライベートブラウジングや埋め込み環境では localStorage が使えないことがあり、
    // 保存値がそもそも JSON でないこともある。
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  // 【補足】分割代入の残余（`...sessions`）で、バージョン v 以外のキーをすべてセッションとして取り出す。
  // v が無い（古い形式）か 1 のときだけ読み込む。
  const { v, ...sessions } = parsed as Record<string, unknown>;
  if (v !== undefined && v !== STORAGE_VERSION) return {};

  const store: AssistantFeedbackStore = {};
  for (const [sessionId, value] of Object.entries(sessions)) {
    if (
      !sessionId ||
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value)
    ) {
      continue;
    }
    const ratings: Record<string, AssistantFeedbackRating> = {};
    for (const [turnId, rating] of Object.entries(
      value as Record<string, unknown>,
    )) {
      if (turnId && isRating(rating)) ratings[turnId] = rating;
    }
    if (Object.keys(ratings).length > 0) store[sessionId] = ratings;
  }
  return keepMostRecentSessions(store);
}

export function writeAssistantFeedbackStore(
  store: AssistantFeedbackStore,
): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      ASSISTANT_FEEDBACK_STORAGE_KEY,
      JSON.stringify({ v: STORAGE_VERSION, ...keepMostRecentSessions(store) }),
    );
  } catch (error) {
    // A full or disabled localStorage must not break the click that just
    // happened; the mark still shows for this page.
    // localStorage が満杯または無効でも、直前のクリックを壊してはならない。印はこのページ上では表示され続ける。
    console.warn('[web-shell] failed to persist assistant feedback:', error);
  }
}

/**
 * Returns a new store with `promptId` marked (or cleared when `rating` is
 * null). Pure so React can run it inside a state updater.
 *
 * 日本語
 * `promptId` に印を付けた（`rating` が null なら印を消した）新しいストアを返す。元のストアは変更しない
 * 純粋関数なので、React の state 更新関数（setState(prev => ...)）の中で実行できる。
 */
export function setAssistantFeedbackRating(
  store: AssistantFeedbackStore,
  sessionId: string,
  promptId: string,
  rating: AssistantFeedbackRating | null,
): AssistantFeedbackStore {
  if (!sessionId || !promptId) return store;
  const session = { ...(store[sessionId] ?? {}) };
  if (rating === null) delete session[promptId];
  else session[promptId] = rating;

  const next: AssistantFeedbackStore = { ...store };
  // Re-insert the session so its position tracks its last edit: pruning keeps
  // the tail of the key order, and an existing key keeps its old position.
  // セッションを入れ直して、その位置が最後に編集した時点を反映するようにする。間引き処理はキー順の
  // 末尾を残すが、既存のキーに代入しただけでは元の位置のままになるため。
  delete next[sessionId];
  if (Object.keys(session).length > 0) next[sessionId] = session;
  return next;
}
