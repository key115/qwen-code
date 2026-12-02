/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { splitByTables } from './markdown.js';

// 【補足】このファイルの役割: Feishu のカスタムボット Webhook に送る「インタラクティブカード」
// （msg_type: 'interactive'）の本体 JSON を組み立てる。
// 呼び出し元: FeishuWebhookChannel.ts の送信処理（card: buildFeishuWebhookCard(text)）。
// 関連: markdown.ts の splitByTables()（表ごとに markdown 要素を分割する）。

// 【補足】Markdown テキストからカード JSON（schema 2.0）を作る。
// 1. `<at ...>` / `</at>` タグ（Feishu の @メンション記法）を HTML 数値文字参照（&#60; / &#62;）に
//    置き換え、文字どおりのテキストとして表示させる。エージェントの出力に含まれた `<at user_id="all">`
//    などがグループ全員へのメンションとして解釈されるのを防ぐ（安全対策）。
//    正規表現は属性値の中の引用符（"..." / '...'）も考慮してタグ全体にマッチさせている。
// 2. splitByTables() で「1 要素に表は最大 1 つ」になるよう分割し、それぞれを markdown 要素にする
//    （表の後に他の内容が続くと Feishu のカード描画が崩れるため）。
// 戻り値の型は明示していない（TypeScript の型推論に任せている）。
export function buildFeishuWebhookCard(text: string) {
  const literalMentions = text.replace(
    /<\/?at(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi,
    (tag) => tag.replaceAll('<', '&#60;').replaceAll('>', '&#62;'),
  );
  return {
    schema: '2.0',
    body: {
      elements: splitByTables(literalMentions).map((content) => ({
        tag: 'markdown',
        content,
      })),
    },
  };
}
