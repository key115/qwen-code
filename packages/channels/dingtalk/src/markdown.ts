import { truncateUtf16Units } from '@qwen-code/channel-base';
import { splitMarkdown } from '@qwen-code/channel-base/markdown-chunks';

// 【補足】このファイルの役割: DingTalk（钉钉）へ送る Markdown の整形ユーティリティ。
// - escapeDingTalkMarkdown: ユーザー由来の文字列を Markdown 記号として解釈させないためのエスケープ。
//   interaction-presenter.ts / question-card-controller.ts / status-card-controller.ts から使われる。
// - splitChunks / normalizeDingTalkMarkdown: 長文を DingTalk の 1 メッセージ上限に収まるよう分割する。
//   DingtalkAdapter.ts（返信送信）と managed-dingtalk-deps.ts（managed モードの送信）から呼ばれる。
// - extractTitle: Markdown メッセージの title フィールド（通知プレビュー等に出る短い見出し）を作る。
//   DingtalkAdapter.ts と DingtalkWebhookChannel.ts から呼ばれる。
// 実際の分割アルゴリズムは @qwen-code/channel-base の splitMarkdown に委譲している。

// 【補足】DINGTALK_CHUNK_LIMIT は分割時の「目標」長、DINGTALK_MAX_CHUNK_LENGTH は絶対上限。
// 単位は UTF-16 コード単位（JavaScript の string.length と同じ数え方）。
// `20_000` の `_` は数値区切り（Java の 20_000 と同じ）。
export const DINGTALK_CHUNK_LIMIT = 3800;
export const DINGTALK_MAX_CHUNK_LENGTH = 20_000;

// 【補足】Markdown で意味を持つ記号の前に `\` を付けてリテラル表示させる。
// 正規表現の `u` フラグは Unicode モード、`$1` はキャプチャした記号そのもの。

export function escapeDingTalkMarkdown(value: string): string {
  return value.replace(/([\\`*_[\]{}()#+.!|>~:-])/gu, '\\$1');
}

export function splitChunks(
  text: string,
  chunkLimit = DINGTALK_CHUNK_LIMIT,
  maxLength = DINGTALK_MAX_CHUNK_LENGTH,
  reservedLength = 0,
): string[] {
  // 【補足】reservedLength は呼び出し側が後で付け足す文字列（例: 「(1/3)」のような連番や
  // 接頭辞）の分だけ、各チャンクの長さを予約しておくための値。
  return splitMarkdown(text, {
    targetLength: chunkLimit,
    reservedLength,
    maxLength,
    unit: 'utf16',
  });
}

// 【補足】先頭の `#`・`*`・空白・`-`・`>` を取り除き、20 UTF-16 単位で切り詰める。
// 空になった場合は 'Reply' を既定タイトルとする。
/** Extract a short title from the first line of markdown for the webhook payload. （Webhook ペイロード用に、Markdown の 1 行目から短いタイトルを取り出す） */
export function extractTitle(text: string): string {
  const firstLine = text.split('\n')[0] || '';
  const cleaned = truncateUtf16Units(firstLine.replace(/^[#*\s\->]+/, ''), 20);
  return cleaned || 'Reply';
}

// 【補足】現状は splitChunks の別名（DingtalkAdapter.ts 側の呼び出し名として残っている）。
/** Split long Markdown messages without cutting inline structures. （インライン構造を途中で切らずに長い Markdown メッセージを分割する） */
export function normalizeDingTalkMarkdown(
  text: string,
  chunkLimit = DINGTALK_CHUNK_LIMIT,
  maxLength = DINGTALK_MAX_CHUNK_LENGTH,
  reservedLength = 0,
): string[] {
  return splitChunks(text, chunkLimit, maxLength, reservedLength);
}
