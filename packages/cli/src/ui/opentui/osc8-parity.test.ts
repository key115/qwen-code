/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Verifies the OpenTUI OSC 8 parity module keeps the ink hyperlink security
 * constraints intact: scheme allowlist, whitespace rejection, legacy
 * `label (url)` fallback, the label-deception suffix, and bare-URL target
 * trimming that leaves visible bytes untouched.
 *
 * 日本語
 * OpenTUI 用の OSC 8 互換モジュールが、ink 版ハイパーリンク処理のセキュリティ制約を
 * そのまま守っていることを検証する。対象は、スキームの許可リスト（allowlist）、空白を含む URL の拒否、
 * 旧来の `ラベル (url)` 形式へのフォールバック、ラベル偽装時に実際のリンク先を付け足す処理、
 * そして表示される文字は変えずにリンク先 URL だけ末尾を削る裸 URL（bare URL）の処理である。
 */

// 【補足】このファイルの役割: osc8-parity.ts のテスト。OSC 8 とは端末にハイパーリンクを埋め込む
// エスケープシーケンス（`ESC ] 8 ;; URL ESC \ 表示文字列 ESC ] 8 ;; ESC \`）のこと。
// LLM の出力した Markdown リンクをそのままクリック可能にすると、`javascript:` や `file:` のような
// 危険なスキームや、「表示は google.com なのに実体は attacker.com」という偽装リンクが作れてしまう。
// そのためこのテストでは、セキュリティ上の防御が OpenTUI 版でも維持されているかを一つずつ確認する。
// 元の ink 版実装は packages/cli/src/ui/utils/osc8.ts。

import { describe, it, expect } from 'vitest';
import {
  renderMarkdownLink,
  renderBareUrl,
  osc8Open,
  osc8Close,
  isSafeOscScheme,
  shouldWrapMarkdownLink,
  labelMayDeceive,
} from './osc8-parity.js';

// 【補足】renderMarkdownLink(ラベル, URL, 端末がハイパーリンク対応か) は Markdown の [label](url) を描画する。
// 戻り値 { text, wrapped（OSC 8 で包んだか）, deceptionSuffix（偽装対策で URL を付け足したか） } を検証する。
describe('osc8-parity renderMarkdownLink', () => {
  it('wraps an allowlisted URL in an OSC 8 envelope when hyperlinks are available', () => {
    const out = renderMarkdownLink('click me', 'https://example.com', true);
    expect(out.wrapped).toBe(true);
    expect(out.deceptionSuffix).toBe(false);
    expect(out.text).toBe(
      `${osc8Open('https://example.com')}click me${osc8Close()}`,
    );
  });

  it('shows the URL as the label when the markdown label is empty', () => {
    const out = renderMarkdownLink('', 'https://example.com', true);
    expect(out.text).toBe(
      `${osc8Open('https://example.com')}https://example.com${osc8Close()}`,
    );
  });

  it('falls back to legacy `label (url)` when the terminal cannot hyperlink', () => {
    const out = renderMarkdownLink('click me', 'https://example.com', false);
    expect(out).toEqual({
      text: 'click me (https://example.com)',
      wrapped: false,
      deceptionSuffix: false,
    });
  });

  // 【補足】javascript: など許可リスト外のスキームはクリック可能にせず、URL を文字列で見せるだけにする。
  it('falls back to legacy spelling for a disallowed scheme', () => {
    const out = renderMarkdownLink('trap', 'javascript:alert(1)', true);
    expect(out.wrapped).toBe(false);
    expect(out.text).toBe('trap (javascript:alert(1))');
  });

  it('falls back to legacy spelling when the URL contains whitespace', () => {
    const out = renderMarkdownLink('docs', 'https://example.com/a b', true);
    expect(out.wrapped).toBe(false);
    expect(out.text).toBe('docs (https://example.com/a b)');
  });

  // 【補足】ラベルが別ホストの URL に見える（偽装の疑い）場合、リンクは張りつつ末尾に
  // 「 (実際の URL)」を付けてユーザーが本当の行き先を確認できるようにする。
  it('appends the real target when the label spoofs a different host', () => {
    const out = renderMarkdownLink(
      'https://google.com',
      'https://attacker.com',
      true,
    );
    expect(out.wrapped).toBe(true);
    expect(out.deceptionSuffix).toBe(true);
    expect(out.text.endsWith(' (https://attacker.com)')).toBe(true);
  });

  it('appends the target for a bare-host spoof label too', () => {
    const out = renderMarkdownLink('google.com', 'https://attacker.com', true);
    expect(out.deceptionSuffix).toBe(true);
  });

  it('does not append the suffix when the label matches the target host', () => {
    const out = renderMarkdownLink(
      'example.com docs',
      'https://example.com/docs',
      true,
    );
    expect(out.wrapped).toBe(true);
    expect(out.deceptionSuffix).toBe(false);
  });

  // 【補足】モデル（LLM）がラベルに端末制御用のエスケープを仕込んでも、出力前に除去されることを確認。
  it('strips escape bytes a model embedded in the label before emitting', () => {
    const out = renderMarkdownLink('lbl\x1b[31m', 'https://example.com', true);
    expect(out.text).not.toContain('\x1b[31m');
  });

  it('unescapes backslash-dollars in the label (R1-9)', () => {
    // The math-enabled markdown pipeline emits '\$' labels; ink shows '$'.
    // 数式対応の Markdown 処理はラベル中の $ を '\$' として出力するが、ink は '$' と表示する。
    // 【補足】R1-9 はレビュー指摘の番号と思われる（【推測】）。TS ソース上の '\\$' は実際の文字列では '\$'。
    const wrapped = renderMarkdownLink('cost \\$5', 'https://x.dev', true);
    expect(wrapped.text).toContain('cost $5');
    const legacy = renderMarkdownLink('cost \\$5', 'https://x.dev', false);
    expect(legacy.text).toBe('cost $5 (https://x.dev)');
  });
});

// 【補足】renderBareUrl は文中に裸で書かれた URL を描画する。文末の「.」のような句読点は
// リンク先からは除くが、画面上の表示文字はそのまま残す（見た目を変えないため）。
describe('osc8-parity renderBareUrl', () => {
  it('wraps the trimmed target while keeping the visible bytes untouched', () => {
    const out = renderBareUrl('https://example.com/page.', true);
    expect(out.wrapped).toBe(true);
    expect(out.text).toBe(
      `${osc8Open('https://example.com/page')}https://example.com/page.${osc8Close()}`,
    );
  });

  it('emits the URL as-is when hyperlinks are unavailable', () => {
    const out = renderBareUrl('https://example.com/page.', false);
    expect(out).toEqual({
      text: 'https://example.com/page.',
      wrapped: false,
      deceptionSuffix: false,
    });
  });

  // 【補足】末尾の「)」は通常は文の括弧として削るが、URL 内に対応する「(」があれば URL の一部として残す
  // （Wikipedia の URL のような例）。
  it('rebalances a trailing paren against opens in the URL', () => {
    const out = renderBareUrl('https://en.wikipedia.org/wiki/Foo_(bar)', true);
    expect(out.text).toBe(
      `${osc8Open('https://en.wikipedia.org/wiki/Foo_(bar)')}https://en.wikipedia.org/wiki/Foo_(bar)${osc8Close()}`,
    );
  });

  it('drops a trailing underscore when the next char ends the URL run (R1-93)', () => {
    // The break set is CJK/fullwidth punctuation; a fullwidth comma after
    // the underscore ends the run, so the target trims it off.
    // URL の区切りとみなす文字は CJK/全角の句読点。アンダースコアの直後に全角カンマ「，」が来ると
    // URL の連なりがそこで終わるので、リンク先からは末尾の _ を削る。
    // 【補足】第 3 引数は URL 直後の文字。'b' のように URL が続く場合は _ を残す（kept 側）。
    const out = renderBareUrl('https://x.dev/a_', true, '，');
    expect(out.text).toBe(
      `${osc8Open('https://x.dev/a')}https://x.dev/a_${osc8Close()}`,
    );
    const kept = renderBareUrl('https://x.dev/a_', true, 'b');
    expect(kept.text).toBe(
      `${osc8Open('https://x.dev/a_')}https://x.dev/a_${osc8Close()}`,
    );
  });
});

// 【補足】osc8-parity.ts が ink 側（ui/utils/osc8.ts）から再エクスポートしている判定関数が、
// 同じ挙動のまま公開されていることを確認する（file:, data:, 相対パスは不許可）。
describe('osc8-parity re-exported primitives', () => {
  it('exposes the scheme allowlist', () => {
    expect(isSafeOscScheme('https://x.com')).toBe(true);
    expect(isSafeOscScheme('mailto:a@b.com')).toBe(true);
    expect(isSafeOscScheme('file:///etc/passwd')).toBe(false);
    expect(isSafeOscScheme('data:text/html,hi')).toBe(false);
    expect(isSafeOscScheme('relative/path')).toBe(false);
  });

  it('exposes the wrap predicate (scheme + whitespace)', () => {
    expect(shouldWrapMarkdownLink('https://x.com', true)).toBe(true);
    expect(shouldWrapMarkdownLink('https://x.com', false)).toBe(false);
    expect(shouldWrapMarkdownLink('file:///x', true)).toBe(false);
    expect(shouldWrapMarkdownLink('https://x.com/a b', true)).toBe(false);
  });

  it('exposes the label-deception heuristic', () => {
    expect(labelMayDeceive('https://google.com', 'https://evil.com')).toBe(
      true,
    );
    expect(labelMayDeceive('https://evil.com', 'https://evil.com')).toBe(false);
  });
});
