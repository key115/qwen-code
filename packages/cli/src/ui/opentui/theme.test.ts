/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Verifies the OpenTUI palette/syntax switching: light/dark mode swaps and
 * the settings `ui.theme` face (applyOpenTuiTheme), including the
 * `markup.*` markdown tokens the OpenTUI markdown renderable needs for
 * heading / inline-code / emphasis / link styling.
 *
 * 日本語
 * OpenTUI のパレット・シンタックススタイル切り替えを検証する。対象は light/dark モードの切り替えと、
 * 設定 `ui.theme` に対応する入口（applyOpenTuiTheme）。OpenTUI の Markdown 描画部品（markdown
 * renderable）が見出し・インラインコード・強調・リンクのスタイル付けに必要とする
 * `markup.*` トークンが含まれることも確認する。
 */

// 【補足】このファイルの役割: theme.ts の単体テスト。theme.ts は描画色の集合 C、ロゴのグラデーション
// GRADIENT、コード/Markdown 用の SyntaxStyle（SYNTAX、思考表示用の薄い SYNTAX_DIM）を
// モジュールレベルの可変状態（Java でいう static フィールド）として持ち、applyThemeMode /
// applyOpenTuiTheme でそれらを差し替える。各コンポーネントはこれらを直接参照して描画する。
// テストはこの共有状態を書き換えるため、各テストの最後に applyThemeMode('dark') で元に戻している。

import { describe, it, expect, vi } from 'vitest';

// theme.ts builds SyntaxStyles at module scope; the real implementation
// needs the OpenTUI native FFI. Capture the registered token maps instead.
//
// 日本語
// theme.ts はモジュール読み込み時（トップレベル）に SyntaxStyle を作るが、本物の実装は OpenTUI の
// ネイティブ FFI（Zig 製ライブラリの呼び出し）を必要とする。代わりに、登録されたトークンの対応表を
// そのまま保持する偽物にして、テストから中身を検査できるようにする。
vi.mock('@opentui/core', () => ({
  SyntaxStyle: {
    fromStyles: (styles: Record<string, unknown>) => ({ styles }),
  },
}));

import {
  C,
  GRADIENT,
  SYNTAX,
  SYNTAX_DIM,
  applyOpenTuiTheme,
  applyThemeMode,
  markdownMarkupTokens,
  type Palette,
} from './theme.js';
import type { OpenTuiThemeDefinition } from './theme-parity.js';

// 【補足】モック化した SyntaxStyle（{ styles } の形）から登録済みトークン表を取り出すヘルパー。
// 型上は本物の SyntaxStyle なので、`as unknown as` で偽物の形に読み替えている。
function syntaxTokens(): Record<string, unknown> {
  return (SYNTAX as unknown as { styles: Record<string, unknown> }).styles;
}

function dimSyntaxTokens(): Record<string, unknown> {
  return (SYNTAX_DIM as unknown as { styles: Record<string, unknown> }).styles;
}

// 【補足】テスト用の架空パレット。値がすべて異なるので、どのキーがどこへ反映されたか見分けられる。
const PALETTE = {
  text: '#112233',
  dim: '#445566',
  accent: '#778899',
  green: '#00aa00',
  red: '#aa0000',
  yellow: '#aaaa00',
  warningDim: '#bb1100',
  errorDim: '#bb0011',
  purple: '#aa00aa',
  symbol: '#00aaaa',
  borderFocused: '#0011aa',
  borderDefault: '#1100aa',
  hover: '#010101',
};

/** The NoColor theme maps every ink color to ''. （NoColor テーマは ink の色をすべて空文字 '' に対応付ける） */
const EMPTY_PALETTE: Palette = {
  text: '',
  dim: '',
  accent: '',
  green: '',
  red: '',
  yellow: '',
  warningDim: '',
  errorDim: '',
  purple: '',
  symbol: '',
  borderFocused: '',
  borderDefault: '',
  hover: '',
};

describe('markdownMarkupTokens', () => {
  // 【補足】Markdown 描画部品が使う markup.* の名前（見出し 1〜3、インラインコード raw、斜体、太字、リンク）が
  // dark/light の両方で定義され、見出し 1=太字・斜体・リンク URL=下線になっていること。
  // 1 つでも欠けると、その要素だけ装飾なしで表示されてしまう。
  it('covers the markdown renderable capture names', () => {
    for (const mode of ['dark', 'light'] as const) {
      const tokens = markdownMarkupTokens(mode);
      for (const key of [
        'markup.heading',
        'markup.heading.1',
        'markup.heading.2',
        'markup.heading.3',
        'markup.raw',
        'markup.italic',
        'markup.strong',
        'markup.link',
        'markup.link.url',
      ]) {
        expect(tokens[key], `${mode}:${key}`).toBeDefined();
      }
      expect(tokens['markup.heading.1']).toMatchObject({ bold: true });
      expect(tokens['markup.italic']).toMatchObject({ italic: true });
      expect(tokens['markup.link.url']).toMatchObject({ underline: true });
    }
  });
});

describe('applyThemeMode', () => {
  // 【補足】light では背景色 #FAFAFA を塗り、dark では背景を塗らない（undefined＝端末の背景を透過）。
  // シンタックスの既定文字色もモードに合わせて変わり、markup.* トークンも維持されること。
  it('switches palette and syntax style by terminal mode', () => {
    applyThemeMode('light');
    expect(C.bg).toBe('#FAFAFA');
    expect(syntaxTokens()['default']).toMatchObject({ fg: '#1f2328' });
    expect(syntaxTokens()['markup.heading.1']).toBeDefined();

    applyThemeMode('dark');
    expect(C.bg).toBeUndefined();
    expect(syntaxTokens()['default']).toMatchObject({ fg: '#e6edf3' });
    expect(syntaxTokens()['markup.raw']).toBeDefined();
  });

  // 【補足】判定不能（null/undefined）のときは dark 扱いになること。
  it('defaults unknown modes to dark', () => {
    applyThemeMode(null);
    expect(C.bg).toBeUndefined();
    applyThemeMode(undefined);
    expect(C.bg).toBeUndefined();
  });
});

describe('applyOpenTuiTheme (settings ui.theme face)', () => {
  // 【補足】設定で選んだダーク系テーマのパレットとシンタックス色が反映され、背景は透過のままであること。
  // `satisfies OpenTuiThemeDefinition` は「型に合っているかを検査するが、変数の型は推論結果のまま」という
  // TS 4.9 以降の構文。テストデータが型定義からずれていないことをコンパイル時に保証する。
  it('applies the mapped palette and keeps dark transparency', () => {
    applyOpenTuiTheme({
      name: 'Some Dark',
      type: 'dark',
      palette: PALETTE,
      syntaxStyles: { keyword: { fg: '#abcdef' } },
      gradient: [],
    } satisfies OpenTuiThemeDefinition);
    expect(C.text).toBe('#112233');
    expect(C.hover).toBe('#010101');
    expect(C.bg).toBeUndefined();
    const tokens = syntaxTokens();
    expect(tokens['default']).toMatchObject({ fg: '#112233' });
    expect(tokens['keyword']).toMatchObject({ fg: '#abcdef' });
    // Markdown structure tokens survive the named-theme swap.
    // 名前付きテーマに差し替えても、Markdown の構造用トークン（markup.*）は失われない。
    expect(tokens['markup.heading.1']).toBeDefined();
  });

  // 【補足】ライト系テーマでは、ブロックの背景色を塗ること（暗い端末背景のままだと読めないため）。
  it('paints the block background for light themes', () => {
    applyOpenTuiTheme({
      name: 'Some Light',
      type: 'light',
      palette: PALETTE,
      syntaxStyles: {},
      gradient: [],
    } satisfies OpenTuiThemeDefinition);
    expect(C.bg).toBe('#FAFAFA');
    expect(syntaxTokens()['markup.raw']).toBeDefined();
    // Restore the dark default for other suites.
    // C・SYNTAX はモジュール全体で共有される可変状態なので、他のテストのために既定の dark に戻す。
    applyThemeMode('dark');
  });

  it('skips empty-string palette values (NoColor) instead of overwriting the surface', () => {
    // The NoColor theme maps every ink color to ''. Downstream parseColor('')
    // is not "unset" — it falls back to magenta — so the empties must be
    // dropped and the built-in dark surface left in place.
    //
    // 日本語
    // NoColor テーマは ink の色をすべて '' に対応付ける。下流の parseColor('') は「未設定」ではなく
    // マゼンタにフォールバックしてしまうので、空文字は捨てて、組み込みのダーク配色をそのまま残す必要がある。
    applyOpenTuiTheme({
      name: 'NoColor',
      type: 'dark',
      palette: EMPTY_PALETTE,
      syntaxStyles: {},
      gradient: [],
    } satisfies OpenTuiThemeDefinition);
    expect(C.text).toBe('#CDD6F4');
    expect(C.hover).toBe('#313244');
    expect(C.errorDim).toBe('#8B3A4A');
    expect(C.bg).toBeUndefined();
    expect(syntaxTokens()['default']).toBeUndefined();
    // Restore the dark default for other suites.
    // C・SYNTAX はモジュール全体で共有される可変状態なので、他のテストのために既定の dark に戻す。
    applyThemeMode('dark');
  });

  // 【補足】'coral' のような CSS 色名を 16 進（#ff7f50）に変換してから渡すこと。
  it('resolves CSS color names ink accepts (coral) instead of degrading to magenta', () => {
    // opentui's parseColor knows only a small named table; ink themes
    // accept the CSS names, so the palette must be resolved to hex first.
    // OpenTUI の parseColor は少数の色名しか知らないが、ink のテーマは CSS の色名を受け付ける。
    // そのためパレットは先に 16 進カラーコードへ解決しておかなければならない。
    applyOpenTuiTheme({
      name: 'Coral Dark',
      type: 'dark',
      palette: { ...PALETTE, text: 'coral' },
      syntaxStyles: {},
      gradient: [],
    } satisfies OpenTuiThemeDefinition);
    expect(C.text).toBe('#ff7f50');
    // Restore the dark default for other suites.
    // C・SYNTAX はモジュール全体で共有される可変状態なので、他のテストのために既定の dark に戻す。
    applyThemeMode('dark');
  });

  // 【補足】解決できない色名はパレットでは既定色のまま（上書きしない）、シンタックスでは fg なしで登録すること。
  // どちらもマゼンタで表示される事故を防ぐための確認。
  it('keeps unresolvable palette values unset instead of degrading to magenta', () => {
    applyOpenTuiTheme({
      name: 'Odd Dark',
      type: 'dark',
      palette: { ...PALETTE, text: 'not-a-color' },
      syntaxStyles: { keyword: { fg: 'not-a-color' } },
      gradient: [],
    } satisfies OpenTuiThemeDefinition);
    expect(C.text).toBe('#CDD6F4');
    // The unresolvable style registered without a fg color.
    // 解決できなかったスタイルは、前景色（fg）なしで登録されている。
    expect(syntaxTokens()['keyword']).toMatchObject({});
    expect((syntaxTokens()['keyword'] as { fg?: string }).fg).toBeUndefined();
    // Restore the dark default for other suites.
    // C・SYNTAX はモジュール全体で共有される可変状態なので、他のテストのために既定の dark に戻す。
    applyThemeMode('dark');
  });
});

describe('GRADIENT (banner wordmark ramp)', () => {
  // 【補足】ロゴのグラデーション各段の色も、CSS 色名を含めて #rrggbb 形式に変換されること。
  it('resolves each stop through toHex, CSS names included', () => {
    // The ANSI themes declare ink color names; opentui's parseColor knows
    // only a small named table, so the stops must arrive as #rrggbb.
    // ANSI 系テーマは ink の色名で宣言している。OpenTUI の parseColor は少数の色名しか知らないので、
    // 各段の色は #rrggbb 形式で届かなければならない。
    applyOpenTuiTheme({
      name: 'Some Dark',
      type: 'dark',
      palette: PALETTE,
      syntaxStyles: {},
      gradient: ['cyan', '#FF79C6'],
    } satisfies OpenTuiThemeDefinition);
    expect(GRADIENT).toEqual(['#00ffff', '#ff79c6']);
    // Restore the dark default for other suites.
    // C・SYNTAX はモジュール全体で共有される可変状態なので、他のテストのために既定の dark に戻す。
    applyThemeMode('dark');
  });

  // 【補足】有効な色が 2 つ未満しか残らなければグラデーションは空（ロゴは無着色）になること。
  it('yields no ramp when fewer than two stops survive', () => {
    // ink renders the logo uncolored rather than painting a single stop.
    // ink は 1 色だけで塗るのではなく、ロゴを無着色で描画する。
    applyOpenTuiTheme({
      name: 'NoColor',
      type: 'dark',
      palette: EMPTY_PALETTE,
      syntaxStyles: {},
      gradient: ['not-a-color', '#ff0000'],
    } satisfies OpenTuiThemeDefinition);
    expect(GRADIENT).toEqual([]);
    // Restore the dark default for other suites.
    // C・SYNTAX はモジュール全体で共有される可変状態なので、他のテストのために既定の dark に戻す。
    applyThemeMode('dark');
  });

  // 【補足】モード切り替えで組み込みのグラデーションに戻ること。
  it('restores the built-in ramp on a mode switch', () => {
    applyThemeMode('dark');
    expect(GRADIENT).toEqual(['#4796E4', '#847ACE', '#C3677F']);
  });
});

describe('SYNTAX_DIM (thought body)', () => {
  // 【補足】SYNTAX_DIM は AI の「思考（thought）」本文用の控えめなスタイル。本文と見出しは dim 色にするが、
  // インラインコードとリンクは通常スタイルと同じ色を保つこと、通常の SYNTAX は影響を受けないことを確認する。
  it('dims plain text and headings, keeping inline code and links', () => {
    applyOpenTuiTheme({
      name: 'Some Dark',
      type: 'dark',
      palette: PALETTE,
      syntaxStyles: {},
      gradient: [],
    } satisfies OpenTuiThemeDefinition);
    // ink's ThinkBody paints the whole body with theme.text.secondary.
    // ink の ThinkBody は本文全体を theme.text.secondary（副次テキスト色）で描画する。
    expect(dimSyntaxTokens()['default']).toMatchObject({ fg: '#445566' });
    expect(dimSyntaxTokens()['markup.heading.1']).toMatchObject({
      fg: '#445566',
      bold: true,
    });
    // ink's InlineMarkdownRenderer keeps these on their own colors.
    // ink の InlineMarkdownRenderer は、インラインコードとリンクを独自の色のまま保つ。
    expect(dimSyntaxTokens()['markup.raw']).toEqual(
      syntaxTokens()['markup.raw'],
    );
    expect(dimSyntaxTokens()['markup.link.url']).toEqual(
      syntaxTokens()['markup.link.url'],
    );
    // The main style still anchors plain text on the theme's foreground.
    // 通常のスタイルは、引き続き本文をテーマの前景色で表示する。
    expect(syntaxTokens()['default']).toMatchObject({ fg: '#112233' });
    // Restore the dark default for other suites.
    // C・SYNTAX はモジュール全体で共有される可変状態なので、他のテストのために既定の dark に戻す。
    applyThemeMode('dark');
  });

  // 【補足】light/dark 切り替えで SYNTAX_DIM の色も追従すること。
  it('follows the palette across a mode switch', () => {
    applyThemeMode('light');
    expect(dimSyntaxTokens()['default']).toMatchObject({ fg: '#97a0b0' });
    applyThemeMode('dark');
    expect(dimSyntaxTokens()['default']).toMatchObject({ fg: '#6C7086' });
  });

  // 【補足】NoColor テーマでは SYNTAX_DIM にも既定色を設定しないこと。
  it('omits default when the theme does (NoColor)', () => {
    applyOpenTuiTheme({
      name: 'NoColor',
      type: 'dark',
      palette: EMPTY_PALETTE,
      syntaxStyles: {},
      gradient: [],
    } satisfies OpenTuiThemeDefinition);
    expect(dimSyntaxTokens()['default']).toBeUndefined();
    // Restore the dark default for other suites.
    // C・SYNTAX はモジュール全体で共有される可変状態なので、他のテストのために既定の dark に戻す。
    applyThemeMode('dark');
  });
});
