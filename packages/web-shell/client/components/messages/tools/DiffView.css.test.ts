/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss, { type ChildNode, type Rule } from 'postcss';
import { describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: DiffView.module.css（差分表示の CSS Modules）の「行リストの高さ上限」
// に関するルールが意図どおりの形で書かれているかを、CSS を postcss で構文解析して検証する。
// - DiffView.tsx は通常 `.lines`（最大 400px でスクロール）を付け、fillScrollRegion=true のとき
//   （フローティングの承認カード）だけ `.lines .linesFill` の 2 クラスを付けて上限を外す。
// - jsdom は CSS のカスケード（どのルールが勝つか）を計算しないため、描画結果ではなく
//   「スタイルシートのソースの形」を固定（pin）するテストにしている。
// - このテストが無いと、CSS の整理でセレクタや宣言を変えた際に、トランスクリプトの差分が
//   無制限に伸びたり、承認カード内で差分が 400px に切られたりする回帰に気付けない。

// jsdom does not compute the cascade, so pin the stylesheet's source shape
// instead. The transcript keeps the 400px line cap; the floating approval
// card opts out through .lines.linesFill, which wins by specificity (two
// classes against .lines' one) regardless of file position.
//
// 日本語
// jsdom はカスケード（cascade）を計算しないので、代わりにスタイルシートのソースの形を固定する。
// トランスクリプト（会話履歴）では行リストの 400px 上限を維持し、フローティングの承認カードは
// .lines.linesFill で上限を外す。このセレクタはクラス 2 つ分の詳細度（specificity）を持ち、
// .lines のクラス 1 つに勝つので、ファイル内の記述順に関係なく優先される。
// 【補足】new URL('./DiffView.module.css', import.meta.url) は「このテストファイルと同じフォルダ」の
// CSS を指す ESM 流のパス解決（CommonJS の __dirname 相当）。fileURLToPath で file:// URL を
// 通常のファイルパスに変換してから読み込む。
const css = readFileSync(
  fileURLToPath(new URL('./DiffView.module.css', import.meta.url)),
  'utf8',
);
const root = postcss.parse(css);

// 【補足】セレクタ中の改行や連続空白を 1 つの空白にまとめ、比較しやすくする正規化関数。
const tidy = (text: string) => text.replace(/\s+/g, ' ').trim();

// 【補足】ルール内の宣言を "prop: value" 形式の文字列配列にする（CSS コメントは除外）。
// 入れ子のルール（@media など）があれば `<nested 種別>` として出し、想定外の入れ子が
// 増えたことも toEqual の差分で検出できるようにしている。
function declarations(rule: Rule): string[] {
  return (rule.nodes ?? [])
    .filter((node: ChildNode) => node.type !== 'comment')
    .map((node: ChildNode) =>
      node.type === 'decl'
        ? `${node.prop}: ${node.value}${node.important ? ' !important' : ''}`
        : `<nested ${node.type}>`,
    );
}

// 【補足】指定セレクタを含むルールを CSS 全体から探す。カンマ区切りの複数セレクタを持つルールも
// 個々のセレクタ単位で照合する。同じセレクタが複数ルールに分散していないか（toHaveLength(1)）
// を確認するため、配列で全件返す。
function find(selector: string): Rule[] {
  const found: Rule[] = [];
  root.walkRules((rule) => {
    if (rule.selectors.map(tidy).includes(selector)) found.push(rule);
  });
  return found;
}

// 【補足】差分の行リストの高さ上限（cap）に関するテスト群。
describe('DiffView line list caps', () => {
  // 【補足】通常のトランスクリプト表示では .lines が 400px 上限＋縦スクロールのまま、という検証。
  // ルールが 1 つだけであることも確認し、別の場所で上書きされていないことを保証する。
  it('keeps the transcript cap on .lines', () => {
    const rules = find('.lines');
    expect(rules).toHaveLength(1);
    expect(declarations(rules[0]!)).toEqual([
      'max-height: 400px',
      'overflow-y: auto',
    ]);
  });

  // 【補足】上限解除用のルールが 2 クラスセレクタ（.lines.linesFill）で書かれていることの検証。
  // 1 クラスだと .lines と詳細度が同じになり、記述順次第で上限が残ってしまうため。
  it('opts the line list out of the cap with a two-class selector', () => {
    const rules = find('.lines.linesFill');
    expect(rules).toHaveLength(1);
    // One rule owns the uncapped state: the floating-card opt-out and the
    // document-mode transcript share the same declarations.
    // 上限なしの状態は 1 つのルールが担う: フローティングカードの解除と、document モード
    // （`/export html` 等の静的出力）のトランスクリプトが同じ宣言を共有する。
    expect(rules[0]!.selectors.map(tidy)).toEqual([
      '.lines.linesFill',
      ":global([data-transcript-render-mode='document']) .lines",
    ]);
    expect(declarations(rules[0]!)).toEqual([
      'max-height: none',
      'overflow-y: visible',
    ]);
  });
});
