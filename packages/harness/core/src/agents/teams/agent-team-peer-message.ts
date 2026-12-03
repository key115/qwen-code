/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: エージェント間メッセージを、モデルに渡すテキストとして
// `<teammate-message teammate_id="...">本文</teammate-message>` や
// `<agent-message from="...">本文</agent-message>` の疑似 XML 形式に整形・解析する。
// 主な呼び出し元:
//   - agent-team-main-delivery.ts / agent-team-hook-coordinator.ts（整形してキューや会話へ注入）
//   - packages/harness/cli/src/ui/components/messages/TeammateMessage.tsx（parseTeammateMessage で UI 表示）
// セキュリティ上の要点: 本文に閉じタグを書かれると、メッセージ境界を偽装して別の送り手を装う
// （プロンプトインジェクション）ことができるため、属性値のエスケープと本文中のタグ無害化を行う。

export const TEAMMATE_MESSAGE_TAG = 'teammate-message';
export const AGENT_MESSAGE_TAG = 'agent-message';

// 【補足】parseTeammateMessage() の解析結果。summary / color は存在する場合のみ含まれる。
export interface ParsedTeammateMessage {
  from: string;
  text: string;
  summary?: string;
  color?: string;
}

// 【補足】属性値用の XML エスケープ。`"` などで属性を閉じて偽の属性を挿入されるのを防ぐ。
// & を最初に置換しないと、後で生成した &lt; などの & が二重にエスケープされてしまう点に注意。
export function escapeAgentMessageAttribute(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

// 【補足】本文中の `<teammate-message` / `</teammate-message` の `<` を `<\` に置き換えて無害化する
// （大文字小文字を区別しない）。先読み `(?=...)` を使うので、置き換わるのは `<` 1 文字だけ。
// 例: `</teammate-message>` → `<\/teammate-message>`。parseTeammateMessage() が逆変換する。
// messaging/cross-session-envelope.ts も同じ方式を採用している。
export function guardTeammateMessageText(value: string): string {
  return value.replace(
    new RegExp(`<(?=/?${TEAMMATE_MESSAGE_TAG}(?:[>\\s/]|$))`, 'gi'),
    '<\\',
  );
}

// 【補足】`<agent-message from="...">` 形式に整形する。本文の無害化は agent-message タグに対して行う。
export function formatAgentMessage(params: {
  from: string;
  text: string;
}): string {
  const guardedText = params.text.replace(
    /<(?=\/?agent-message(?:[>\s/]|$))/gi,
    '<\\',
  );
  return `<${AGENT_MESSAGE_TAG} from="${escapeAgentMessageAttribute(params.from)}">\n${guardedText}\n</${AGENT_MESSAGE_TAG}>`;
}

// 【補足】`<teammate-message teammate_id="..." color="..." summary="...">` 形式に整形する。
// color / summary は指定されたときだけ属性として付ける。
export function formatTeammateMessage(params: {
  from: string;
  text: string;
  summary?: string;
  color?: string;
}): string {
  const color = params.color
    ? ` color="${escapeAgentMessageAttribute(params.color)}"`
    : '';
  const summary = params.summary
    ? ` summary="${escapeAgentMessageAttribute(params.summary)}"`
    : '';
  return `<${TEAMMATE_MESSAGE_TAG} teammate_id="${escapeAgentMessageAttribute(params.from)}"${color}${summary}>\n${guardTeammateMessageText(params.text)}\n</${TEAMMATE_MESSAGE_TAG}>`;
}

// 【補足】escapeAgentMessageAttribute() の逆変換。&amp; を最後に戻すことで、
// 元の文字列に含まれていた `&lt;` のような文字列を誤って `<` に変換しないようにしている。
function decodeXmlValue(value: string): string {
  return value
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

// 【補足】整形済みテキストを解析して送り手・本文・要約・色を取り出す。形式に合わなければ null。
// 手順:
//   1. 全体が `<teammate-message ...>…</teammate-message>`（または agent-message）か正規表現で確認。
//      `\1` は後方参照で、開きタグと同じ名前の閉じタグを要求する。
//   2. 属性（teammate_id / from / color / summary）を抜き出してデコードする。
//   3. 送り手は teammate_id を優先し、無ければ from を使う。どちらも無ければ null。
//   4. 本文中で無害化された `<\` を `<` に戻す。
export function parseTeammateMessage(
  value: string,
): ParsedTeammateMessage | null {
  const match = value.match(
    /^<(teammate-message|agent-message)\s+([^>]*)>\s*([\s\S]*?)\s*<\/\1>$/,
  );
  if (!match) return null;

  const attributes = new Map<string, string>();
  const attributePattern = /\b(teammate_id|from|color|summary)="([^"]*)"/g;
  for (const attribute of match[2]?.matchAll(attributePattern) ?? []) {
    const name = attribute[1];
    const attributeValue = attribute[2];
    if (name && attributeValue !== undefined) {
      attributes.set(name, decodeXmlValue(attributeValue));
    }
  }
  const from = attributes.get('teammate_id') ?? attributes.get('from');
  if (!from) return null;

  const tag = match[1] ?? TEAMMATE_MESSAGE_TAG;
  const text = (match[3] ?? '').replace(
    new RegExp(`<\\\\(?=/?${tag}(?:[>\\s/]|$))`, 'gi'),
    '<',
  );
  const summary = attributes.get('summary');
  const color = attributes.get('color');
  return {
    from,
    text,
    ...(summary ? { summary } : {}),
    ...(color ? { color } : {}),
  };
}
