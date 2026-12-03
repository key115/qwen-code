/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/** @vitest-environment jsdom */

import { render } from 'ink-testing-library';
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { SuggestionsDisplay } from './SuggestionsDisplay.js';
import { setLanguageAsync } from '../../i18n/index.js';

// 【補足】このファイルの役割: 入力欄の下に出る補完候補一覧（SuggestionsDisplay.tsx）の表示テスト。
// スラッシュコマンド（mode="slash"）や @ 参照・MCP リソース補完（mode="reverse"）の候補を描画する部品で、
// ここでは「1 候補 = 1 行」を守るための切り詰め・改行の畳み込み・選択マーカー・カテゴリタブを検証する。
// 候補が複数行に膨らむと入力欄周辺のレイアウトが崩れ、端末全体が埋まってしまうため、この性質は重要。
describe('SuggestionsDisplay', () => {
  // 【補足】i18n の言語設定はモジュール全体で共有される状態なので、各テスト前に英語へ戻し、
  // 最後（afterAll）にも英語に戻して他のテストファイルへ影響が漏れないようにしている。
  beforeEach(async () => {
    await setLanguageAsync('en');
  });

  afterAll(async () => {
    await setLanguageAsync('en');
  });

  // 【補足】言語を中国語（zh）にすると、読み込み中テキストが翻訳済み文字列で表示されることを確認。
  it('renders localized loading text in zh', async () => {
    await setLanguageAsync('zh');

    const { lastFrame } = render(
      <SuggestionsDisplay
        suggestions={[]}
        activeIndex={0}
        isLoading={true}
        width={80}
        scrollOffset={0}
        userInput="/"
        mode="slash"
      />,
    );

    expect(lastFrame()).toContain('正在加载建议...');
  });

  // 【補足】既定ではスラッシュコマンドの長い説明文は 1 行に切り詰められることを確認。
  it('truncates long slash command descriptions to a single line by default', () => {
    const description =
      'This long command description should be truncated to a single line so it cannot fill the entire terminal window.';
    const { lastFrame } = render(
      <SuggestionsDisplay
        suggestions={[
          {
            label: 'review',
            value: 'review',
            description,
          },
        ]}
        activeIndex={0}
        isLoading={false}
        width={40}
        scrollOffset={0}
        userInput="/re"
        mode="slash"
      />,
    );

    const output = lastFrame() ?? '';

    // The description is cut off with an ellipsis and the full text is gone.
    // 訳: 説明文は省略記号（…）で切られ、全文は表示されない。
    expect(output).toContain('…');
    expect(output).not.toContain('entire terminal window');
    // A single suggestion with a long description must not blow up vertically.
    // 訳: 長い説明を持つ候補が 1 件あるだけで、縦方向に表示が膨らんではならない。
    expect(output.split('\n').length).toBeLessThanOrEqual(2);
  });

  it('keeps the full MCP resource reference on one line and truncates its description (reverse mode)', () => {
    // Two resources that share a long `server:scheme://` prefix and differ only
    // in the tail — the discriminating part. The reference (label) must stay
    // intact on a single line so the two rows are distinguishable; the
    // description yields the width and truncates instead.
    //
    // 日本語
    // 長い `server:scheme://` という接頭辞を共有し、末尾（両者を区別する部分）だけが異なる 2 つのリソース。
    // 参照（ラベル）は 2 行を見分けられるよう 1 行のまま欠けずに表示されなければならず、
    // 代わりに説明文が幅を譲って切り詰められる。
    const a = 'asys-mcp-http:asight://skills/ppu_bubble_analysis';
    const b = 'asys-mcp-http:asight://skills/ppu_operator_performance';
    const { lastFrame } = render(
      <SuggestionsDisplay
        suggestions={[
          {
            label: a,
            value: a,
            description:
              'Analyze PPU bubble (idle time) from a loaded trace report.',
          },
          {
            label: b,
            value: b,
            description:
              'Analyze PPU operator performance from a loaded trace report.',
          },
        ]}
        activeIndex={0}
        isLoading={false}
        width={80}
        scrollOffset={0}
        userInput="asys-mcp-http:asight"
        mode="reverse"
      />,
    );

    const output = lastFrame() ?? '';
    // Each full reference appears verbatim (the tail is NOT truncated away), so
    // the two rows can be told apart.
    // 訳: 各参照の全文がそのまま表示される（末尾が切り捨てられない）ので、2 行を区別できる。
    expect(output).toContain(a);
    expect(output).toContain(b);
    // The description is what gets cut — its tail must be gone, ellipsized.
    // 訳: 切られるのは説明文の方。その末尾は消え、省略記号になっていること。
    expect(output).toContain('…');
    expect(output).not.toContain('loaded trace report.');
    // One visible row per suggestion: the label is not wrapped onto extra lines.
    // 訳: 候補 1 件につき表示は 1 行。ラベルが余分な行に折り返されていないこと。
    expect(
      output.split('\n').filter((l) => l.includes('asys-mcp-http:')),
    ).toHaveLength(2);
  });

  // 【補足】スキルの説明文などに含まれる改行・空行・箇条書きは、空白に畳み込んで 1 行に収めることを確認。
  it('collapses newlines in multi-line descriptions so a row stays one line', () => {
    const description = [
      'First line of the skill description.',
      '',
      '- bullet one',
      '- bullet two',
    ].join('\n');
    const { lastFrame } = render(
      <SuggestionsDisplay
        suggestions={[{ label: 'skill', value: 'skill', description }]}
        activeIndex={0}
        isLoading={false}
        width={120}
        scrollOffset={0}
        userInput="/sk"
        mode="slash"
      />,
    );

    const output = lastFrame() ?? '';
    // The verbatim multi-line layout (with the blank line / bullets stacked)
    // must not appear; everything collapses onto the single command row.
    //
    // 日本語
    // 元の複数行レイアウト（空行や箇条書きが縦に並ぶ形）が現れてはならず、すべてがコマンドの 1 行に畳み込まれること。
    expect(output).not.toContain('\n\n');
    expect(output).toContain('First line of the skill description.');
    expect(output).toContain('- bullet one - bullet two');
  });

  // 【補足】選択中（activeIndex）の候補行の先頭に "> " マーカーが付き、他の行は空白 2 つでそろうことを確認。
  it('renders a visible marker for the active suggestion', () => {
    const { lastFrame } = render(
      <SuggestionsDisplay
        suggestions={[
          { label: 'pr', value: 'pr', description: 'Pull request helper' },
          {
            label: 'issue-to-pr',
            value: 'issue-to-pr',
            description: 'Issue helper',
          },
        ]}
        activeIndex={1}
        isLoading={false}
        width={80}
        scrollOffset={0}
        userInput="/pr"
        mode="slash"
      />,
    );

    const lines = (lastFrame() ?? '').split('\n');

    expect(lines[0]).toMatch(/^ {2}pr/);
    expect(lines[1]).toMatch(/^> issue-to-pr/);
  });

  // 【補足】引数ヒント（argumentHint）が長すぎて溢れても、コマンド名（review / doctor）自体は欠けずに表示されることを確認。
  // 名前が切れると、ユーザーがどのコマンドを選ぼうとしているのか分からなくなるため。
  it('keeps slash command names intact when argument hints overflow', () => {
    const { lastFrame } = render(
      <SuggestionsDisplay
        suggestions={[
          {
            label: 'review',
            value: 'review',
            argumentHint:
              '[pr-number|file-path] [--effort low|medium|high] [--comment] [--fix]',
            sourceBadge: '[Skill]',
            description: 'Review changed code.',
          },
          {
            label: 'doctor',
            value: 'doctor',
            argumentHint:
              '[memory|cpu-profile|rollback] [--sample] [--snapshot] [--duration]',
            description: 'Diagnose Qwen Code environment.',
          },
        ]}
        activeIndex={0}
        isLoading={false}
        width={120}
        scrollOffset={0}
        userInput="/rev"
        mode="slash"
      />,
    );

    const lines = (lastFrame() ?? '').split('\n');

    expect(lines).toContainEqual(expect.stringMatching(/^> review(?: |$)/));
    expect(lines).toContainEqual(expect.stringMatching(/^ {2}doctor(?: |$)/));
  });
});

// 【補足】@ 補完などで、ファイル・セッションなど複数カテゴリの候補が混在するときのタブ表示を検証する。
describe('SuggestionsDisplay tabs', () => {
  const mixed = [
    { label: 'a.ts', value: 'a.ts', category: 'file' as const },
    { label: 'Fix bug', value: 'session:id-1', category: 'session' as const },
  ];

  // 【補足】カテゴリが複数あればタブバー（Files / Sessions）が表示されることを確認。
  it('shows a tab bar when multiple categories are present', () => {
    const { lastFrame } = render(
      <SuggestionsDisplay
        suggestions={mixed}
        activeIndex={0}
        isLoading={false}
        width={80}
        scrollOffset={0}
        userInput=""
        mode="reverse"
        activeCategory="all"
        availableCategories={['all', 'file', 'session']}
      />,
    );
    expect(lastFrame()).toContain('Files');
    expect(lastFrame()).toContain('Sessions');
  });

  // 【補足】activeCategory="session" のとき、そのカテゴリの候補だけに絞り込まれることを確認。
  it('filters rows to the active category', () => {
    const { lastFrame } = render(
      <SuggestionsDisplay
        suggestions={mixed}
        activeIndex={0}
        isLoading={false}
        width={80}
        scrollOffset={0}
        userInput=""
        mode="reverse"
        activeCategory="session"
        availableCategories={['all', 'file', 'session']}
      />,
    );
    expect(lastFrame()).toContain('Fix bug');
    expect(lastFrame()).not.toContain('a.ts');
  });

  // 【補足】ファイルだけの補完（カテゴリが all と file の 2 つ）ではタブバーを出さないことを確認。
  it('hides the tab bar for single-category (file-only) completion', () => {
    const { lastFrame } = render(
      <SuggestionsDisplay
        suggestions={[mixed[0]]}
        activeIndex={0}
        isLoading={false}
        width={80}
        scrollOffset={0}
        userInput=""
        mode="reverse"
        activeCategory="all"
        availableCategories={['all', 'file']}
      />,
    );
    expect(lastFrame()).not.toContain('Files');
  });
});
