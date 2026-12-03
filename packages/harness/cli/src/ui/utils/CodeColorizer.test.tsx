/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ui/utils/CodeColorizer.tsx の colorizeCode() のテスト。
// colorizeCode はコードブロック（Markdown の ``` や diff・ファイル表示）を lowlight（highlight.js の構文木版）で
// 構文ハイライトし、Ink の <Text> 要素の配列に変換する。主に MarkdownDisplay.tsx などのメッセージ表示から呼ばれる。
// 検証内容: (1) ANSI テーマで拡張色を出さない、(2) linkUrls 指定時に URL をクリック可能な Link にする
// （ハイライトで分割されても URL 全体を 1 つのリンク先にする）、(3) 空行の保持、(4) 行配列での返却。
import { createLoadedSettings } from '../../config/settings.js';
import { describe, it, expect, vi, afterEach } from 'vitest';
import React, { act } from 'react';
import { Text } from 'ink';
import { colorizeCode } from './CodeColorizer.js';
import chalk from 'chalk';
import { ANSI } from '../themes/builtin/dark/ansi-dark.js';
import { ANSILight } from '../themes/builtin/light/ansi-light.js';
import { renderToAnsiString } from './staticRender.js';
import { renderWithProviders } from '../../test-utils/render.js';
import { createMockSettings } from '../../test-utils/settings.js';
import { Link } from '../components/shared/Link.js';

// 【補足】vi.hoisted は vi.mock より先に評価される値を作る。モックの中から参照するハイライトの挙動切替フラグ。
// 'normal'=本物どおり、'empty'=空の構文木を返す、'throw'=例外を投げる（ハイライト失敗時のフォールバック検証用）。
const highlightMode = vi.hoisted(() => ({ value: 'normal' }));
// 【補足】lowlight の createLowlight をラップし、上のフラグに応じて highlight/highlightAuto の結果を差し替えるモック。
vi.mock('lowlight', async (importOriginal) => {
  const original = await importOriginal<typeof import('lowlight')>();
  return {
    ...original,
    createLowlight: (...args: Parameters<typeof original.createLowlight>) => {
      const highlighter = original.createLowlight(...args);
      const highlight = (
        ...params: Parameters<typeof highlighter.highlight>
      ) => {
        if (highlightMode.value === 'throw')
          throw new Error('Highlight failed');
        if (highlightMode.value === 'empty')
          return { type: 'root' as const, children: [] };
        return highlighter.highlight(...params);
      };
      const highlightAuto = (
        ...params: Parameters<typeof highlighter.highlightAuto>
      ) => {
        if (highlightMode.value === 'throw')
          throw new Error('Highlight failed');
        if (highlightMode.value === 'empty')
          return { type: 'root' as const, children: [] };
        return highlighter.highlightAuto(...params);
      };
      return { ...highlighter, highlight, highlightAuto };
    },
  };
});

// 【補足】colorizeCode が返す React 要素ツリーを再帰的にたどり、[テキスト, リンク先 href, 色] の並びに平らにする検証用ヘルパー。
// Link 要素の内側なら href を引き継ぎ、Text 要素ならその color を付ける。これで「どの文字がどの色・どのリンクか」を比較できる。
function textRuns(
  node: React.ReactNode,
  href?: string,
): Array<{ text: string; href?: string; color?: string }> {
  if (typeof node === 'string' || typeof node === 'number')
    return [{ text: String(node), href }];
  if (Array.isArray(node))
    return node.flatMap((child) => textRuns(child, href));
  if (
    !React.isValidElement<{
      children?: React.ReactNode;
      href?: string;
      color?: string;
    }>(node)
  )
    return [];
  const runs = textRuns(
    node.props.children,
    node.type === Link ? node.props.href : href,
  );
  return node.type === Text
    ? runs.map((run) => ({ ...run, color: node.props.color ?? run.color }))
    : runs;
}

afterEach(() => {
  highlightMode.value = 'normal';
});

// The shared test alias discards colors. Exercise the real ANSI tokenizer.
// 共通のテスト用エイリアスは色を取り除くため、実際の ANSI トークナイザーを使う。
vi.mock('@alcalzone/ansi-tokenize', async () => {
  const { createRequire } = await import('node:module');
  const { pathToFileURL } = await import('node:url');
  const packageJson = createRequire(import.meta.url).resolve(
    '@alcalzone/ansi-tokenize/package.json',
  );
  return import(new URL('./build/index.js', pathToFileURL(packageJson)).href);
});

describe('colorizeCode', () => {
  // 【補足】ANSI テーマでは、構文ハイライトの色が基本 16 色（SGR 30〜37 / 90〜97）だけで出力され、
  // 256 色・フルカラー（38;5 / 38;2 など）を使わないことを実際の ANSI 出力で検証する。
  it.each([ANSI, ANSILight])('uses $name slots', async (theme) => {
    const settings = createLoadedSettings(
      { path: '', settings: {}, originalSettings: {} },
      { path: '', settings: {}, originalSettings: {} },
      { path: '', settings: {}, originalSettings: {} },
      true,
      [],
    );
    const previousLevel = chalk.level;
    try {
      chalk.level = 3;
      const lines = colorizeCode({
        code: 'const answer = { value: "text", count: 42 }; // comment',
        language: 'typescript',
        maxWidth: 80,
        settings,
        theme,
        returnLines: true,
      });
      let output = '';
      await act(async () => {
        output = await renderToAnsiString(<>{lines}</>);
      });
      expect(output).toContain('answer');
      // eslint-disable-next-line no-control-regex -- Inspect actual terminal SGR.
      expect(output).toMatch(/\x1b\[(?:3[0-7]|9[0-7])m/);
      // eslint-disable-next-line no-control-regex -- Reject extended color SGR.
      expect(output).not.toMatch(/\x1b\[[\d;]*(?:38|48);(?:2|5);/);
    } finally {
      chalk.level = previousLevel;
    }
  });

  // 【補足】テンプレート文字列内の `${name}` 部分（hljs-subst）は端末既定の前景色（SGR 39）に戻ること。
  // 戻さないと、外側の文字列の色が埋め込み式にまで漏れてしまう。
  it.each([ANSI, ANSILight])('restores default foreground for $name string interpolation', async (theme) => {
    const settings = createLoadedSettings(
      { path: '', settings: {}, originalSettings: {} },
      { path: '', settings: {}, originalSettings: {} },
      { path: '', settings: {}, originalSettings: {} },
      true,
      [],
    );
    const previousLevel = chalk.level;
    try {
      chalk.level = 3;
      expect(theme.getInkColor('hljs-subst')).toBe('');
      const lines = colorizeCode({
        code: '`hello ${name}`',
        language: 'javascript',
        maxWidth: 80,
        settings,
        theme,
        hideLineNumbers: true,
        returnLines: true,
      });
      let output = '';
      await act(async () => {
        output = await renderToAnsiString(<>{lines}</>);
      });
      expect(output).toContain('\x1b[39m${name}');
    } finally {
      chalk.level = previousLevel;
    }
  });

  // 【補足】以下の URL リンク化テストで使う共通データ。クエリ・エンコード文字・フラグメントを含む URL。
  const url = 'https://example.com/path?x=%2F&y=1#part';
  const code = `  const url = "${url}";`;

  // 【補足】言語指定あり・プレーンテキスト・言語なし・色無効の各場合で、
  // 表示文字列が元のコードと完全に一致し、URL 部分だけが完全な URL をリンク先とする Link になることを確認する。
  // maxWidth: 25 で行が折り返されても、リンク先が途中で切れないことも確認している。
  it.each([
    { language: 'javascript', disableColor: false },
    { language: 'text', disableColor: false },
    { language: null, disableColor: false },
    { language: 'javascript', disableColor: true },
  ])(
    'keeps complete targets and original text with $language / disableColor=$disableColor',
    ({ language, disableColor }) => {
      const settings = createMockSettings({ ui: { showLineNumbers: false } });
      const result = colorizeCode({
        code,
        language,
        disableColor,
        settings,
        maxWidth: 25,
        returnLines: true,
        linkUrls: true,
      });
      const runs = textRuns(result);
      expect(runs.map((run) => run.text).join('')).toBe(code);
      const linked = runs.filter((run) => run.href);
      expect(linked.length).toBeGreaterThan(0);
      expect(linked.every((run) => run.href === url)).toBe(true);
      expect(linked.map((run) => run.text).join('')).toBe(url);
    },
  );

  // 【補足】引用符で囲まれた URL が ')' で終わる場合でも、閉じ括弧を URL の一部として正しく残すこと（各種引用符で検証）。
  it.each(["'", '"', '`'])(
    'preserves quoted URL targets ending in a closing parenthesis with %s',
    (quote) => {
      const href = 'https://example.com/search?q=)';
      const source = `const url = ${quote}${href}${quote};`;
      for (const disableColor of [false, true]) {
        const runs = textRuns(
          colorizeCode({
            code: source,
            language: 'javascript',
            settings: createMockSettings(),
            hideLineNumbers: true,
            disableColor,
            maxWidth: 25,
            returnLines: true,
            linkUrls: true,
          }),
        );
        expect(runs.map((run) => run.text).join('')).toBe(source);
        const linked = runs.filter((run) => run.href);
        expect(linked.every((run) => run.href === href)).toBe(true);
        expect(linked.map((run) => run.text).join('')).toBe(href);
      }
    },
  );

  // 【補足】ハイライトで URL が複数の色の断片に分かれても、全断片が同じ URL へのリンクになり、
  // しかもリンク化の有無で文字ごとの色が変わらないこと。行番号（'2'）はリンクにしない。
  // 中国語や絵文字（サロゲートペア）を前に置き、文字位置の計算がずれないことも確認する。
  it('maps one URL across syntax-highlight leaves without changing colors or line numbers', () => {
    const settings = createMockSettings({ ui: { showLineNumbers: true } });
    const source = `中😀\n  const target = ${url} `;
    const options = {
      code: source,
      language: 'javascript',
      settings,
      maxWidth: 80,
      returnLines: true as const,
    };
    const original = textRuns(colorizeCode(options));
    const linked = textRuns(colorizeCode({ ...options, linkUrls: true }));
    const byCharacter = (runs: ReturnType<typeof textRuns>) =>
      runs.flatMap((run) => [...run.text].map((char) => [char, run.color]));
    expect(byCharacter(linked)).toEqual(byCharacter(original));
    const urlRuns = linked.filter((run) => run.href);
    expect(urlRuns.length).toBeGreaterThan(1);
    expect(urlRuns.every((run) => run.href === url)).toBe(true);
    expect(urlRuns.map((run) => run.text).join('')).toBe(url);
    expect(linked.some((run) => run.text === '2' && !run.href)).toBe(true);
  });

  // 【補足】コード中の ANSI エスケープを取り除いた後の文字位置で URL の範囲を計算していること（ずれると別の文字がリンクになる）。
  it('handles ANSI stripping before mapping highlighted offsets', () => {
    const source = `\u001b[31m中😀\u001b[0m "${url}"`;
    const runs = textRuns(
      colorizeCode({
        code: source,
        language: 'javascript',
        settings: createMockSettings(),
        hideLineNumbers: true,
        maxWidth: 80,
        returnLines: true,
        linkUrls: true,
      }),
    );
    expect(runs.map((run) => run.text).join('')).toBe(`中😀 "${url}"`);
    expect(
      runs
        .filter((run) => run.href)
        .map((run) => run.text)
        .join(''),
    ).toBe(url);
  });

  // 【補足】ハイライトが空・例外の場合も、プレーンテキストとして表示し URL はリンク化すること（フォールバック）。
  it.each(['empty', 'throw'])(
    'links plain text when highlighting returns %s',
    (mode) => {
      highlightMode.value = mode;
      const runs = textRuns(
        colorizeCode({
          code,
          settings: createMockSettings(),
          hideLineNumbers: true,
          maxWidth: 80,
          returnLines: true,
          linkUrls: true,
        }),
      );
      expect(runs.map((run) => run.text).join('')).toBe(code);
      expect(
        runs
          .filter((run) => run.href)
          .map((run) => run.text)
          .join(''),
      ).toBe(url);
    },
  );

  // 【補足】linkUrls を指定しない呼び出し元では自動リンクしない（既存の利用箇所の挙動を変えないため）。
  it('does not auto-link other colorizeCode callers by default', () => {
    const runs = textRuns(
      colorizeCode({
        code: url,
        settings: createMockSettings(),
        maxWidth: 80,
        returnLines: true,
      }),
    );
    expect(runs.every((run) => !run.href)).toBe(true);
  });

  // 【補足】制御文字（\u0007 = ベル）を含む URL はリンクにしない。端末のハイパーリンク（OSC 8）に制御文字を入れると、
  // 端末への不正なエスケープシーケンス注入につながる恐れがあるため。
  it('rejects control characters in uncolored URL targets', () => {
    const source = 'https://example.com/a\u0007b';
    const runs = textRuns(
      colorizeCode({
        code: source,
        settings: createMockSettings(),
        hideLineNumbers: true,
        disableColor: true,
        maxWidth: 80,
        returnLines: true,
        linkUrls: true,
      }),
    );
    expect(runs.map((run) => run.text).join('')).toBe(source);
    expect(runs.every((run) => !run.href)).toBe(true);
  });

  // 【補足】代替画面バッファ（alternate buffer）モードで空行が消えずに描画されることを確認する回帰テスト。
  it('renders empty lines correctly when useAlternateBuffer is true', async () => {
    const code = 'line 1\n\nline 3';
    const settings = createLoadedSettings(
      {
        path: '',
        settings: { ui: { useAlternateBuffer: true, showLineNumbers: false } },
        originalSettings: {
          ui: { useAlternateBuffer: true, showLineNumbers: false },
        },
      },
      { path: '', settings: {}, originalSettings: {} },
      { path: '', settings: {}, originalSettings: {} },
      true,
      [],
    );

    const result = colorizeCode({
      code,
      language: 'javascript',
      maxWidth: 80,
      settings,
      hideLineNumbers: true,
    });

    const { lastFrame, unmount } = await renderWithProviders(<>{result}</>);
    // We expect the output to preserve the empty line.
    // If the bug exists, it might look like "line 1\nline 3"
    // If fixed, it should look like "line 1\n \nline 3" (if we use space) or just have the newline.
    // 出力で空行を保つことを期待する。
    // 不具合があると「line 1\nline 3」のようになる。
    // 修正後は空白を使えば「line 1\n \nline 3」、使わない場合も改行そのものは残る。

    // We can check if the output matches the code (ignoring color codes if any, but lastFrame returns plain text usually unless configured otherwise)
    // Actually lastFrame() returns string with ANSI codes stripped by default in some setups, or not.
    // But ink-testing-library usually returns the visual representation.
    // 出力がコードに一致するかを調べる。
    // 色コードがあれば除外する。
    // lastFrame() で ANSI が取り除かれるかは設定によるが、ink-testing-library は通常、画面に現れる表現を返す。

    expect(lastFrame()).toMatch(/line 1\s*\n\s*\n\s*line 3/);
    unmount();
  });

  // （訳）skip: 現在失敗しているためスキップ中。
  // 【補足】コード中の ANSI 背景色（\x1b[41m）がハイライト結果に漏れ出さないことを SVG スナップショットで確認するテスト（現状は無効化）。
  // skip: 现存失败
  it.skip('does not let colors from ansi escape codes leak into colorized code', async () => {
    const code = 'line 1\n\x1b[41mline 2 with red background\x1b[0m\nline 3';
    const settings = createLoadedSettings(
      {
        path: '',
        settings: { ui: { useAlternateBuffer: true, showLineNumbers: false } },
        originalSettings: {
          ui: { useAlternateBuffer: true, showLineNumbers: false },
        },
      },
      { path: '', settings: {}, originalSettings: {} },
      { path: '', settings: {}, originalSettings: {} },
      true,
      [],
    );

    const result = colorizeCode({
      code,
      language: 'javascript',
      maxWidth: 80,
      settings,
      hideLineNumbers: true,
    });

    const renderResult = await renderWithProviders(<>{result}</>);
    await renderResult.waitUntilReady();

    await expect(renderResult).toMatchSvgSnapshot();
    renderResult.unmount();
  });

  // 【補足】returnLines: true のときは 1 つの要素ではなく、行ごとの要素の配列を返す（呼び出し側で行単位にレイアウトするため）。
  it('returns an array of lines when returnLines is true', () => {
    const code = 'line 1\nline 2\nline 3';
    const settings = createLoadedSettings(
      { path: '', settings: {}, originalSettings: {} },
      { path: '', settings: {}, originalSettings: {} },
      { path: '', settings: {}, originalSettings: {} },
      true,
      [],
    );

    const result = colorizeCode({
      code,
      language: 'javascript',
      maxWidth: 80,
      settings,
      hideLineNumbers: true,
      returnLines: true,
    });

    expect(Array.isArray(result)).toBe(true);
    expect(result).toHaveLength(3);
  });
});
