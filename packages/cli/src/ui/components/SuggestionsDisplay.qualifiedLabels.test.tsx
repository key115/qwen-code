/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/** @vitest-environment jsdom */

import { render } from 'ink-testing-library';
import { describe, it, expect, beforeEach } from 'vitest';
import { SuggestionsDisplay } from './SuggestionsDisplay.js';
import { setLanguageAsync } from '../../i18n/index.js';

// 【補足】このファイルの役割: 拡張機能（extension）由来のスキル/コマンドなど「拡張名:コマンド名」形式の
// 修飾名（qualified name）と所有者バッジ（[Extension: rust] など）が長いとき、SuggestionsDisplay.tsx の
// 候補行が折り返されずに 1 行に収まることを検証する回帰テスト。
// setLanguageAsync('en') は表示文言を英語に固定するため（i18n の言語で文字列が変わるとアサーションが壊れる）。
describe('SuggestionsDisplay with qualified extension labels', () => {
  beforeEach(async () => {
    await setLanguageAsync('en');
  });

  // Qualified names plus owner badges overflow the half-width label column at
  // common terminal widths. The row must stay one line, truncating the
  // badge, never wrapping it into the leftover sliver one character per
  // line (the regression this pins).
  //
  // 日本語
  // 修飾名に所有者バッジを付けると、一般的な端末幅ではラベル列（幅の半分）からはみ出す。
  // 行は 1 行のまま保ち、バッジを切り詰めるべきであり、残ったわずかな隙間に 1 行 1 文字ずつ
  // 折り返して表示してはならない（このテストが固定している回帰）。
  it('keeps each row on one line when name plus owner badge exceed the column', () => {
    const desc = 'MUST use when reviewing or writing rust code';
    const { lastFrame } = render(
      <SuggestionsDisplay
        suggestions={[
          {
            label: 'rust:functions',
            value: 'rust:functions',
            sourceBadge: '[Extension: rust]',
            description: desc,
          },
          {
            label: 'rust:function-item-types',
            value: 'rust:function-item-types',
            sourceBadge: '[Extension: rust]',
            description: desc,
          },
          {
            label: 'tailwindcss:functions-and-directives',
            value: 'tailwindcss:functions-and-directives',
            sourceBadge: '[Extension: tailwindcss]',
            description: 'MUST use when writing Tailwind directives',
          },
          {
            label: 'rust:trait-and-lifetime-bounds',
            value: 'rust:trait-and-lifetime-bounds',
            sourceBadge: '[Extension: rust]',
            description: desc,
          },
          {
            label: 'superpowers:functions',
            value: 'superpowers:functions',
            sourceBadge: '[Extension: Superpowers — develo…]',
            description: desc,
          },
          {
            label: 'refresh-plugins',
            value: 'refresh-plugins',
            sourceBadge: '[User]',
            description: 'Use when refreshing explicitly selected plugins',
          },
        ]}
        activeIndex={0}
        isLoading={false}
        width={90}
        scrollOffset={0}
        userInput="/fun"
        mode="slash"
      />,
    );

    const frame = lastFrame() ?? '';
    // 【補足】候補 6 件 = 6 行であること（折り返しが起きると行数が増える）を確認。
    expect(frame.trim().split('\n')).toHaveLength(6);
    expect(frame).toContain('rust:functions [Extension: rust]');
    // A wrapped badge leaves orphan fragments on their own lines.
    // 日本語訳: バッジが折り返されると、「css]」や「rust]」のような断片が単独の行に残ってしまう。
    expect(frame).not.toMatch(/^\s*css\]$/m);
    expect(frame).not.toMatch(/^\s*rust\]$/m);
  });
});
