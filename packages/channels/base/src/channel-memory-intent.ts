// 【補足】このファイルの役割: チャネル（DingTalk/WeCom などのチャット）で受け取った自然文が
// 「チャネルメモリ（このチャット用に覚えておくメモ）」の操作要求かどうかを判定し、意図（intent）に変換する。
// LLM を使わず、中国語・英語の定型フレーズの正規表現で判定するルールベース方式。
// 呼び出し元: packages/channels/base/src/ChannelBase.ts の受信処理（parseChannelMemoryIntent(envelope.text)）。
// 判定結果が null ならメモリ操作ではなく、通常どおりエージェントへのプロンプトとして扱われる。
// 関連: channel-memory-recall.ts（保存済みメモリから関連するものを選んでプロンプトに添える側）。
import { PROMPT_UNSAFE_INVISIBLES } from './sanitize.js';

// 【補足】判別可能なユニオン型（discriminated union）。`kind` で種類を区別し、種類ごとに持つ
// フィールドが異なる（Java なら sealed interface + record 群に相当）。
//   remember: 記憶する / list: 一覧（ページ番号付き）/ inspect: 1 件表示 / remove: 削除 /
//   update: 内容更新 / *_confirm: 破壊的操作の確認応答 / clear_request: 全消去の要求（確認待ちになる）

export type ChannelMemoryIntent =
  | { kind: 'remember'; texts: string[] }
  | { kind: 'list'; page: number }
  | { kind: 'inspect'; id: string }
  | { kind: 'remove'; id: string }
  | { kind: 'update'; id: string; text: string }
  | { kind: 'update_confirm' }
  | { kind: 'remove_confirm' }
  | { kind: 'clear_request' }
  | { kind: 'clear_confirm' };

// 【補足】各パターン配列は意図ごとの受理フレーズ。正規表現フラグ: `u` は Unicode モード、
// `s` は `.` が改行にもマッチ（複数行のメモを許す）、`i` は大文字小文字を無視。
// 中国語例: 「记住：…」=「覚えて: …」、「帮我记一下…」=「メモしておいて…」。
const REMEMBER_PATTERNS: RegExp[] = [
  /^记住[:：]\s*(.+)$/su,
  /^记一下[:：,，]?\s*(.+)$/su,
  /^帮我记一下[:：,，]?\s*(.+)$/su,
  /^帮我记住[:：,，]?\s*(.+)$/su,
  /^以后记住[:：,，]?\s*(.+)$/su,
  /^remember:\s*(.+)$/isu,
];

// 【補足】一覧表示（1 ページ目）。例:「你现在记住了什么？」=「今何を覚えている？」、「查看记忆」=「メモリを見る」。
const LIST_PATTERNS: RegExp[] = [
  /^你现在记住了什么[?？]?$/u,
  /^查看记忆$/u,
  /^当前记忆$/u,
  /^这个聊天你记住了什么[?？]?$/u,
  /^what do you remember[?？]?$/iu,
];

// 【補足】ページ指定の一覧。例:「查看第 2 页记忆」=「メモリの 2 ページ目を見る」。
const LIST_PAGE_PATTERNS: RegExp[] = [
  /^查看第\s*(\d+)\s*页记忆$/u,
  /^show memory page\s+(\d+)$/iu,
];

const INSPECT_PATTERNS: RegExp[] = [
  /^查看记忆\s+(\S+)$/u,
  /^show memory\s+(\S+)$/iu,
];

// 【補足】ID 指定の削除（「忘掉/删除/删掉」= 忘れて/削除して）。キャプチャした ID は後段で
// MEMORY_ID_PATTERN に一致する場合だけ採用し、「删除 这个文件」のような普通の依頼を誤判定しない。
const REMOVE_PATTERNS: RegExp[] = [
  /^忘掉\s+(\S+)$/u,
  /^删除\s+(\S+)$/u,
  /^删掉\s+(\S+)$/u,
  /^forget\s+(\S+)$/iu,
  /^delete\s+(\S+)$/iu,
  /^remove\s+(\S+)$/iu,
];

// 【補足】ID 指定の更新。例:「把 m-xxxx 改成 …」=「m-xxxx を … に変更」。グループ 1 が ID、グループ 2 が新しい本文。
const UPDATE_PATTERNS: RegExp[] = [
  /^把\s+(\S+)\s+改成\s*(.+)$/su,
  /^更新\s+(\S+)\s+为\s*(.+)$/su,
  /^update\s+(\S+)\s+to\s+(.+)$/isu,
  /^change\s+(\S+)\s+to\s+(.+)$/isu,
];

// 【補足】メモリエントリ ID の形式（`m-` + 16 進 12 桁）。ID らしくない語を削除/更新/表示の対象にしないための防御。
const MEMORY_ID_PATTERN = /^m-[a-f0-9]{12}$/u;

// 【補足】全消去の「要求」。すぐには消さず、確認フレーズ（CLEAR_CONFIRM_PATTERNS）を待つ 2 段階方式。
const CLEAR_REQUEST_PATTERNS: RegExp[] = [
  /^清空记忆$/u,
  /^清除记忆$/u,
  /^忘掉这个聊天的所有记忆$/u,
  /^把.+的?记忆清空$/u,
  /^clear memory$/iu,
];

const CLEAR_CONFIRM_PATTERNS: RegExp[] = [
  /^确认清空记忆$/u,
  /^确认清除记忆$/u,
  /^confirm clear memory$/iu,
];

// 【補足】更新・削除の確認フレーズ（「确认更新记忆」=「メモリ更新を確定」、「确认删除记忆」=「メモリ削除を確定」）。
const UPDATE_CONFIRM_PATTERNS: RegExp[] = [
  /^确认更新记忆$/u,
  /^confirm memory update$/iu,
];

const REMOVE_CONFIRM_PATTERNS: RegExp[] = [
  /^确认删除记忆$/u,
  /^confirm memory removal$/iu,
];

// 【補足】入力テキストをメモリ操作の意図に変換する。メモリ操作でなければ null。
// 処理手順:
//   1. プロンプトに危険な不可視文字（PROMPT_UNSAFE_INVISIBLES）を除去して trim。空文字や
//      `/` で始まるスラッシュコマンドは対象外（null）。
//   2. パターンを優先度順に照合し、最初に一致したものを返す。順序は
//      確認系 → 削除 → 更新 → 全消去要求 → 表示 → ページ一覧 → 一覧 → 記憶。
//      確認系や ID 指定のような具体的なものを先に、本文を自由に取る「記憶」を最後に置くことで、
//      より曖昧なパターンが具体的な操作を横取りしないようにしている。
//   3. ページ番号が 0 や巨大値なら（安全な正の整数でなければ）null。
// 【補足】`match?.[1]` はオプショナルチェーン: match が null なら undefined になり例外にならない。
export function parseChannelMemoryIntent(
  text: string,
): ChannelMemoryIntent | null {
  const trimmed = text.replace(PROMPT_UNSAFE_INVISIBLES, '').trim();
  if (!trimmed || trimmed.startsWith('/')) {
    return null;
  }

  for (const pattern of UPDATE_CONFIRM_PATTERNS) {
    if (pattern.test(trimmed)) {
      return { kind: 'update_confirm' };
    }
  }
  for (const pattern of REMOVE_CONFIRM_PATTERNS) {
    if (pattern.test(trimmed)) {
      return { kind: 'remove_confirm' };
    }
  }
  for (const pattern of CLEAR_CONFIRM_PATTERNS) {
    if (pattern.test(trimmed)) {
      return { kind: 'clear_confirm' };
    }
  }
  for (const pattern of REMOVE_PATTERNS) {
    const match = trimmed.match(pattern);
    if (match?.[1] && MEMORY_ID_PATTERN.test(match[1])) {
      return { kind: 'remove', id: match[1] };
    }
  }
  for (const pattern of UPDATE_PATTERNS) {
    const match = trimmed.match(pattern);
    const id = match?.[1];
    const updated = match?.[2]?.trim();
    if (id && updated && MEMORY_ID_PATTERN.test(id)) {
      return { kind: 'update', id, text: updated };
    }
  }
  for (const pattern of CLEAR_REQUEST_PATTERNS) {
    if (pattern.test(trimmed)) {
      return { kind: 'clear_request' };
    }
  }
  for (const pattern of INSPECT_PATTERNS) {
    const match = trimmed.match(pattern);
    if (match?.[1] && MEMORY_ID_PATTERN.test(match[1])) {
      return { kind: 'inspect', id: match[1] };
    }
  }
  for (const pattern of LIST_PAGE_PATTERNS) {
    const match = trimmed.match(pattern);
    if (match?.[1]) {
      const page = Number(match[1]);
      return Number.isSafeInteger(page) && page > 0
        ? { kind: 'list', page }
        : null;
    }
  }
  for (const pattern of LIST_PATTERNS) {
    if (pattern.test(trimmed)) {
      return { kind: 'list', page: 1 };
    }
  }
  for (const pattern of REMEMBER_PATTERNS) {
    const match = trimmed.match(pattern);
    const remembered = match?.[1]?.replace(PROMPT_UNSAFE_INVISIBLES, '').trim();
    if (remembered) {
      return { kind: 'remember', texts: [remembered] };
    }
  }

  return null;
}
