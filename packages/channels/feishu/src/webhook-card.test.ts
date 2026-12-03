/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: webhook-card.ts の buildFeishuWebhookCard() のテスト。
// Feishu のカスタムボット Webhook（送信専用チャネル feishu-webhook）に送るカード JSON（schema 2.0）を
// 正しく組み立てられるかを検証する。呼び出し元は FeishuWebhookChannel.ts の送信処理。
// 主な観点: (1) Markdown や絵文字を加工せずそのまま載せる、(2) `<at ...>` メンション記法を無害化して
// 意図しない一斉メンションを防ぐ、(3) 表ごとに要素を分ける（Feishu の描画崩れ対策）。
import { describe, expect, it } from 'vitest';
import { buildFeishuWebhookCard } from './webhook-card.js';

describe('Feishu webhook static card', () => {
  // 【補足】通常のテキストは 1 つの markdown 要素にそのまま入り、ヘッダー（要約タイトル）やボタンは付かない。
  // 対話型の Feishu チャネル（markdown.ts の buildCardContent）と違い、Webhook は一方向の通知なので操作部品が不要。
  it('preserves Markdown and Unicode without adding summaries or controls', () => {
    const text =
      '# 完成 😀\n\n**Report**\n- [Details](https://example.com)\n> Done';
    expect(buildFeishuWebhookCard(text)).toEqual({
      schema: '2.0',
      body: { elements: [{ tag: 'markdown', content: text }] },
    });
  });

  // 【補足】エージェントの出力に `<at id=all></at>`（グループ全員へのメンション）などが含まれると、
  // Webhook 経由で実際に全員へ通知が飛んでしまう。完全な `<at ...>` / `</at>` タグだけを
  // HTML 数値文字参照（&#60; / &#62;）に変えて文字どおり表示させることを検証する。
  // 大文字・改行・属性値内の `>`・他タグの中・コードブロック内でも変換し、一方で
  // <attribute> や <atlas>、閉じていない `<at id=all`、すでにエスケープ済みの文字列は変えない。
  it.each([
    ['<at id=all></at>', '&#60;at id=all&#62;&#60;/at&#62;'],
    ['<at id="ou_user"></at>', '&#60;at id="ou_user"&#62;&#60;/at&#62;'],
    ["<at ids='a,b'></at>", "&#60;at ids='a,b'&#62;&#60;/at&#62;"],
    ['<AT\n id = all ></AT >', '&#60;AT\n id = all &#62;&#60;/AT &#62;'],
    ['<at id="a>b"></at>', '&#60;at id="a&#62;b"&#62;&#60;/at&#62;'],
    [
      '<font color="red"><at id=all></at></font>',
      '<font color="red">&#60;at id=all&#62;&#60;/at&#62;</font>',
    ],
    [
      '```xml\n<at id=all></at>\n```',
      '```xml\n&#60;at id=all&#62;&#60;/at&#62;\n```',
    ],
    ['`<at id=all></at>`', '`&#60;at id=all&#62;&#60;/at&#62;`'],
    ['&#60;at id=all&#62; &lt;at&gt;', '&#60;at id=all&#62; &lt;at&gt;'],
    ['<attribute> <atlas> x < y', '<attribute> <atlas> x < y'],
    ['<at id=all', '<at id=all'],
  ])('makes complete mention markup literal: %s', (text, expected) => {
    expect(buildFeishuWebhookCard(text).body.elements).toEqual([
      { tag: 'markdown', content: expected },
    ]);
  });

  // 【補足】表が複数あっても 1 枚のカードに収め、表ごとに別の markdown 要素に分ける（splitByTables() を利用）。
  it('keeps several tables in separate elements of one card', () => {
    const tables = Array.from(
      { length: 5 },
      (_, index) => `| Item | Value |\n| --- | --- |\n| ${index} | 完成 😀 |`,
    );
    const card = buildFeishuWebhookCard(tables.join('\n\n'));
    expect(card.body.elements.map(({ content }) => content.trim())).toEqual(
      tables,
    );
    expect(card.body.elements.every(({ tag }) => tag === 'markdown')).toBe(
      true,
    );
  });

  // 【補足】コードフェンス（リスト・タスクリスト内のものを含む）の中にある表っぽい行は分割せず、コードとして 1 要素に保つ。
  it.each(
    ['', '- [ ] ', '- [X] '].flatMap((prefix) =>
      ['```', '~~~'].map((fence) => ({ prefix, fence })),
    ),
  )(
    'preserves $prefix / $fence code regions beside real tables',
    ({ prefix, fence }) => {
      const table = '| A | B |\n| --- | --- |\n| 1 | 2 |';
      const indent = ' '.repeat(prefix.length);
      const code = `${prefix}${fence}text\n${indent}${table.replaceAll('\n', `\n${indent}`)}\n${indent}${fence}`;
      const card = buildFeishuWebhookCard(`${table}\n${code}\n${table}`);
      expect(card.body.elements.map(({ content }) => content)).toEqual([
        table,
        code,
        table,
      ]);
    },
  );
});
