/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { render } from 'ink-testing-library';
import { PrepareLabel, MAX_WIDTH } from './PrepareLabel.js';

// 【補足】このファイルの役割: PrepareLabel コンポーネントの単体テスト。
// PrepareLabel は入力補完候補（SuggestionsDisplay.tsx が一覧表示する各候補）のラベルを描画する部品で、
// 1. ユーザー入力に一致した部分文字列をハイライトし、
// 2. 折りたたみ時（isExpanded=false）は MAX_WIDTH 文字に収まるよう "..." で省略する。
// ここでは「省略の仕方（末尾省略・一致箇所を中心にした窓）」と「展開時は全文表示」を検証する。
// ink-testing-library の render() は端末 UI（Ink = React で CLI を描く仕組み）を仮想端末に描画し、
// lastFrame() で最後に描画された文字列を取り出せる。toMatchSnapshot() は出力を __snapshots__ と比較する。
describe('PrepareLabel', () => {
  const color = 'white';
  // 【補足】描画結果は端末幅で折り返され改行が入ることがあるため、改行を除去して
  // 「論理的な 1 行の文字列」として長さや先頭/末尾を検証するためのヘルパー。
  // `s ?? ''` は s が undefined/null のとき空文字にする（Java の Objects.requireNonNullElse に近い）。
  const flat = (s: string | undefined) => (s ?? '').replace(/\n/g, '');

  // 【補足】一致なし・短いラベル: 加工せずそのまま表示されることをスナップショットで確認する。
  it('renders plain label when no match (short label)', () => {
    const { lastFrame } = render(
      <PrepareLabel
        label="simple command"
        userInput=""
        matchedIndex={undefined}
        textColor={color}
        isExpanded={false}
      />,
    );
    expect(lastFrame()).toMatchSnapshot();
  });

  // 【補足】一致なし・長いラベル・折りたたみ時: 先頭 MAX_WIDTH 文字 + "..." に切り詰められる
  // （長さがちょうど MAX_WIDTH + 3）ことを検証。候補一覧の 1 行が画面幅を超えないための仕様。
  it('truncates long label when collapsed and no match', () => {
    const long = 'x'.repeat(MAX_WIDTH + 25);
    const { lastFrame } = render(
      <PrepareLabel
        label={long}
        userInput=""
        textColor={color}
        isExpanded={false}
      />,
    );
    const out = lastFrame();
    const f = flat(out);
    expect(f.endsWith('...')).toBe(true);
    expect(f.length).toBe(MAX_WIDTH + 3);
    expect(out).toMatchSnapshot();
  });

  // 【補足】展開時（isExpanded=true）は長いラベルでも省略せず全文を表示することを検証。
  it('shows full long label when expanded and no match', () => {
    const long = 'y'.repeat(MAX_WIDTH + 25);
    const { lastFrame } = render(
      <PrepareLabel
        label={long}
        userInput=""
        textColor={color}
        isExpanded={true}
      />,
    );
    const out = lastFrame();
    const f = flat(out);
    expect(f.length).toBe(long.length);
    expect(out).toMatchSnapshot();
  });

  // 【補足】一致部分のハイライト。lastFrame() は色（ANSI エスケープ）を含まない文字列なので、
  // テキスト上は変化が見えず、スナップショットで「文字列が崩れていないこと」だけを確認している。
  it('highlights matched substring when expanded (text only visible)', () => {
    const label = 'run: git commit -m "feat: add search"';
    const userInput = 'commit';
    const matchedIndex = label.indexOf(userInput);
    const { lastFrame } = render(
      <PrepareLabel
        label={label}
        userInput={userInput}
        matchedIndex={matchedIndex}
        textColor={color}
        isExpanded={true}
      />,
    );
    expect(lastFrame()).toMatchSnapshot();
  });

  // 【補足】一致箇所がラベルの中央付近にある長いラベルを折りたたむと、
  // 一致部分（core）を中心に前後を切り出し、両端に "..." を付けた「窓」で表示されることを検証。
  // 単純な末尾省略だと一致箇所が見えなくなるため、この挙動が必要になる。
  it('creates centered window around match when collapsed', () => {
    const prefix = 'cd /very/long/path/that/keeps/going/'.repeat(3);
    const core = 'search-here';
    const suffix = '/and/then/some/more/components/'.repeat(3);
    const label = prefix + core + suffix;
    const matchedIndex = prefix.length;
    const { lastFrame } = render(
      <PrepareLabel
        label={label}
        userInput={core}
        matchedIndex={matchedIndex}
        textColor={color}
        isExpanded={false}
      />,
    );
    const out = lastFrame();
    const f = flat(out);
    expect(f.includes(core)).toBe(true);
    expect(f.startsWith('...')).toBe(true);
    expect(f.endsWith('...')).toBe(true);
    expect(out).toMatchSnapshot();
  });

  // 【補足】一致部分そのものが MAX_WIDTH より長い極端なケース。
  // 一致箇所の先頭から表示するので先頭に "..." は付かず、末尾だけ "..." で切られる。
  // 期待長 MAX_WIDTH + 2 は実装の切り出し計算に依存する値（スナップショットと合わせて回帰検知に使う）。
  it('truncates match itself when match is very long', () => {
    const prefix = 'find ';
    const core = 'x'.repeat(MAX_WIDTH + 25);
    const suffix = ' in this text';
    const label = prefix + core + suffix;
    const matchedIndex = prefix.length;
    const { lastFrame } = render(
      <PrepareLabel
        label={label}
        userInput={core}
        matchedIndex={matchedIndex}
        textColor={color}
        isExpanded={false}
      />,
    );
    const out = lastFrame();
    const f = flat(out);
    expect(f.includes('...')).toBe(true);
    expect(f.startsWith('...')).toBe(false);
    expect(f.endsWith('...')).toBe(true);
    expect(f.length).toBe(MAX_WIDTH + 2);
    expect(out).toMatchSnapshot();
  });
});
