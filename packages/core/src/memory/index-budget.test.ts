/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: メモリのインデックスファイル MEMORY.md（各トピックファイルへのリンク一覧で、
// システムプロンプトに読み込まれる）の書式と予算処理 ./index-budget.ts を検証する。
// - formatIndexEntry / parseIndexEntry: "- [タイトル](パス) — 説明 (also: x.md)" 形式の行の生成と解析が往復一致すること
// - trimIndexToBudget / trimIndexToBudgetDetailed: 行数上限（MAX_INDEX_LINES=200）と文字数上限
//   （MAX_INDEX_CHARS=25,000）に収めるための切り詰めが、境界値・改行の数え方・長い行の扱い・
//   ネイティブ/取り込みエントリの優先順位・削除エントリの報告について正しいこと
// 主な利用者は ./indexer.ts の buildManagedAutoMemoryIndex()（インデックス再構築）。
import { describe, expect, it } from 'vitest';
import {
  formatIndexEntry,
  MAX_INDEX_CHARS,
  MAX_INDEX_LINES,
  parseIndexEntry,
  trimIndexToBudget,
  trimIndexToBudgetDetailed,
} from './index-budget.js';

// 【補足】インデックス 1 行の書式の生成・解析を検証するグループ。
describe('index entry format', () => {
  // 【補足】書き手（formatIndexEntry）が作る 4 形態（説明あり／説明なし・パーセントエンコードされたパス／
  // also 付き／説明なし＋複数 also）が、parseIndexEntry で元のオブジェクトに戻る（ラウンドトリップ）ことを確認する。
  it.each([
    { link: '- [Topic](notes/topic.md)', description: 'hook', suffix: '' },
    {
      link: '- [Topic — title](notes/a%28b%29.md)',
      description: undefined,
      suffix: '',
    },
    {
      link: '- [Topic](notes/topic.md)',
      description: 'hook',
      suffix: ' (also: notes/other.md)',
    },
    {
      link: '- [Topic](notes/topic.md)',
      description: undefined,
      suffix: ' (also: notes/other.md, notes/third.md)',
    },
  ])('round-trips the writer shape %j', (entry) => {
    expect(parseIndexEntry(formatIndexEntry(entry))).toEqual(entry);
  });

  // 【補足】書き手が作らない形（太字リンク、パス内の生の括弧、区切りが " — " でなく ":"、also の後ろに余計な文字）は
  // undefined を返し「既知の形式」と認定しないことを確認する。認定すると書き換え時に行を壊す恐れがあるため【推測】。
  it.each([
    '- **[Topic](notes/topic.md)** — hook',
    '- [Topic](notes/a(b).md) — hook',
    '- [Topic](notes/topic.md): hook',
    '- [Topic](notes/topic.md) — h (also: x.md) note',
  ])('does not certify an unknown shape: %s', (entry) =>
    expect(parseIndexEntry(entry)).toBeUndefined(),
  );
});

// 【補足】予算内に切り詰めた結果の文字列だけを返す trimIndexToBudget の検証グループ。
describe('trimIndexToBudget', () => {
  // 【補足】空配列は空文字列、予算内なら（空行も含め）改行で連結しただけの内容になることを確認する。
  it('keeps empty and within-budget content unchanged', () => {
    expect(trimIndexToBudget([])).toBe('');
    const lines = ['- [One](notes/one.md)', '', '- [Two](notes/two.md)'];
    expect(trimIndexToBudget(lines)).toBe(lines.join('\n'));
  });

  // 【補足】行数上限の境界値: 201 行渡すと先頭 200 行だけが残る。
  it('keeps exactly 200 lines and excludes later entries', () => {
    const lines = Array.from(
      { length: MAX_INDEX_LINES + 1 },
      (_, i) => `- [Note ${i}](notes/${i}.md)`,
    );
    expect(trimIndexToBudget(lines)).toBe(
      lines.slice(0, MAX_INDEX_LINES).join('\n'),
    );
  });

  // 【補足】文字数上限の境界値: ちょうど 25,000 文字の 1 行は残り、1 文字超えると行ごと削除される
  // （途中で切ってリンクを壊すことはしない）。23 は '- [Boundary](notes/' と '.md)' の長さの合計。
  it('retains a complete entry at the character limit and drops one over it', () => {
    const entry = `- [Boundary](notes/${'a'.repeat(MAX_INDEX_CHARS - 23)}.md)`;
    expect(entry).toHaveLength(MAX_INDEX_CHARS);
    expect(trimIndexToBudget([entry])).toBe(entry);
    expect(trimIndexToBudget([`${entry}x`])).toBe('');
  });

  // 【補足】行間の改行 1 文字も予算に数えることを確認する。12,500 + 改行 1 + 12,499 = 25,000 は収まり、
  // 2 行目を 1 文字増やすと 25,001 になって 2 行目が削除される。
  it('counts newline separators in the budget', () => {
    const first = 'a'.repeat(12_500);
    const second = 'b'.repeat(12_499);
    expect(trimIndexToBudget([first, second])).toBe(`${first}\n${second}`);
    expect(trimIndexToBudget([first, `${second}b`])).toBe(first);
  });

  // 【補足】単独で予算を超える先頭行は、パーセントエンコード（%28 等）の途中で切られることなく丸ごと削除され、
  // 後続の短い行は残ることを確認する。
  it('drops an oversized first entry without cutting its percent-encoded target', () => {
    const oversized = `- [Oversized](notes/${'%28'.repeat(9_000)}.md)`;
    const kept = '- [Kept](notes/kept%28note%29.md)';
    expect(trimIndexToBudget([oversized, kept])).toBe(kept);
  });

  // 【補足】貪欲法の 2 パス（先に 150 文字以下の通常行、次に長い行）を確認する。通常行 ordinary が先に枠を確保し、
  // 長い行は first（約 1 万文字）だけ入り second（約 1.5 万文字）は入らない。結果は元の順序（first → ordinary）に戻る。
  it('reserves space for ordinary entries and preserves the retained order', () => {
    const first = `- [First](notes/${'a'.repeat(10_000)}.md)`;
    const second = `- [Second](notes/${'b'.repeat(15_000)}.md)`;
    const ordinary = '- [Ordinary](notes/ordinary.md)';
    expect(trimIndexToBudget([first, second, ordinary])).toBe(
      `${first}\n${ordinary}`,
    );
  });

  // 【補足】上限は UTF-8 のバイト数ではなく JavaScript 文字列の length（UTF-16 コードユニット数）で数えることを確認する。
  // 絵文字 '😀' は 2 コードユニット（UTF-8 では 4 バイト）なので、12,500 個でちょうど 25,000 となり残る。
  it('does not replace the existing code-unit limit with UTF-8 bytes', () => {
    const entry = '😀'.repeat(MAX_INDEX_CHARS / 2);
    expect(trimIndexToBudget([entry])).toBe(entry);
    expect(trimIndexToBudget([`${entry}😀`])).toBe('');
  });
});

// 【補足】残った内容（content）に加え、削除された行（dropped）も返す詳細版の検証グループ。
// dropped は MEMORY.md の「切り詰められました」診断（./index-drop-notice.ts 等）でエントリ名を示すのに使われる。
describe('trimIndexToBudgetDetailed', () => {
  // 【補足】予算内なら dropped は空配列。
  it('reports nothing dropped when the index fits the budget', () => {
    const lines = ['- [One](notes/one.md)', '- [Two](notes/two.md)'];
    expect(trimIndexToBudgetDetailed(lines)).toEqual({
      content: lines.join('\n'),
      dropped: [],
    });
  });

  // 【補足】行数上限で落ちた 3 行が、インデックス内の順序どおり dropped に入ることを確認する。
  it('reports the entries removed by the line cap, in index order', () => {
    const lines = Array.from(
      { length: MAX_INDEX_LINES + 3 },
      (_, i) => `- [Note ${i}](notes/${i}.md)`,
    );
    const result = trimIndexToBudgetDetailed(lines);
    expect(result.content).toBe(lines.slice(0, MAX_INDEX_LINES).join('\n'));
    expect(result.dropped).toEqual(lines.slice(MAX_INDEX_LINES));
  });

  // The backfill pass keeps later short entries after an earlier long one is
  // refused, so a caller must not infer the drop set from the tail.
  //
  // 日本語
  // 埋め戻し（backfill）パスは、前方の長いエントリが入らなかった後でも、後方の短いエントリを残す。
  // そのため呼び出し側は「末尾から削除された」と推測して削除集合を求めてはならない。
  // 【補足】この例では short（150 文字）が先に確保され、次の長い行パスで long（24,600）が入り、
  // middle（300）は残り容量に収まらないため、末尾でない middle だけが dropped になる。
  it('reports a non-tail drop when backfill keeps a later short entry', () => {
    const long = 'a'.repeat(24_600);
    const middle = 'b'.repeat(300);
    const short = 'c'.repeat(150);
    const result = trimIndexToBudgetDetailed([long, middle, short]);
    expect(result.content).toBe(`${long}\n${short}`);
    expect(result.dropped).toEqual([middle]);
  });

  // 【補足】priorityPrefixLength=1 で先頭 1 行（ネイティブのエントリ）を優先区間にする。ネイティブの長い行（24,600）が
  // 先に確保され、取り込み（import）エントリは残り容量に入る 2 件（各 150 + 改行）だけ残り、残る 2 件が dropped になる。
  // 短い取り込みエントリがネイティブの長い行を押し出さないことの確認。trimIndexToBudget も同じ内容を返す。
  it('preserves native entries ahead of imports and reports the dropped imports', () => {
    const native = 'n'.repeat(24_600);
    const imports = ['a', 'b', 'c', 'd'].map((value) => value.repeat(150));
    const lines = [native, ...imports];
    const result = trimIndexToBudgetDetailed(lines, 1);

    expect(result.content).toBe([native, ...imports.slice(0, 2)].join('\n'));
    expect(result.dropped).toEqual(imports.slice(2));
    expect(trimIndexToBudget(lines, 1)).toBe(result.content);
  });

  // 【補足】trimIndexToBudget が詳細版の content 部分だけを返す薄いラッパーであることを確認する。
  it('leaves trimIndexToBudget as the content-only projection', () => {
    const lines = Array.from(
      { length: MAX_INDEX_LINES + 1 },
      (_, i) => `- [Note ${i}](notes/${i}.md)`,
    );
    expect(trimIndexToBudget(lines)).toBe(
      trimIndexToBudgetDetailed(lines).content,
    );
  });
});
