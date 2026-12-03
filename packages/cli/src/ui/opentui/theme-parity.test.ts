/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Verifies every built-in ink theme maps onto OpenTUI: the 15 selectable
 * themes plus the NoColor theme (the 16th, activated via NO_COLOR), palette
 * values taken from the same semantic tokens the ink UI renders with, and
 * syntax styles taken from each theme's resolved hljs color map.
 *
 * 日本語
 * ink の組み込みテーマがすべて OpenTUI 用に変換されることを検証する。対象は選択可能な 15 テーマと、
 * NO_COLOR で有効になる 16 番目の NoColor テーマ。パレットの値は ink の UI 描画で使うのと同じ
 * セマンティックトークン（意味で名付けた色: text.primary など）から取り、シンタックスハイライトの
 * スタイルは各テーマで解決済みの hljs（highlight.js）カラーマップから取る。
 */

// 【補足】このファイルの役割: theme-parity.ts（ink のテーマ定義を OpenTUI 用のパレット・グラデーション・
// SyntaxStyle に変換する処理）の単体テスト。「parity（同等性）」とは、旧来の ink UI と新しい
// OpenTUI UI でテーマを切り替えても同じ色で表示されることを指す。期待値の色コードはテーマ定義
// （packages/cli/src/ui/themes/*.ts）から来ているため、テーマを変更するとこのテストも更新が必要になる。

import { describe, it, expect, vi } from 'vitest';

// 【補足】@opentui/core はネイティブライブラリを読み込むためテストでは使えない。SyntaxStyle.fromStyles を
// 「受け取った styles をそのまま包んで返す」偽物に差し替え、createSyntaxStyle の入力を検査できるようにする。
// vi.mock は巻き上げ（hoist）られるので、下の import より前に有効になる。
vi.mock('@opentui/core', () => ({
  SyntaxStyle: {
    fromStyles: (styles: Record<string, unknown>) => ({ styles }),
  },
}));

import {
  createSyntaxStyle,
  getActiveOpenTuiTheme,
  getBuiltInOpenTuiThemes,
  getOpenTuiTheme,
  HLJS_TO_SYNTAX_TOKEN,
} from './theme-parity.js';
import { themeManager } from '../themes/theme-manager.js';
import { QwenDark } from '../themes/qwen-dark.js';

// 【補足】全テーマで必ず埋まっているべきパレットのキー。`as const` で要素を文字列リテラル型として固定し、
// definition.palette[key] の key が実在するキー名であることを型チェックさせている。
const PALETTE_KEYS = [
  'text',
  'dim',
  'accent',
  'green',
  'red',
  'yellow',
  'purple',
  'hover',
] as const;

describe('getBuiltInOpenTuiThemes', () => {
  // 【補足】ink の themeManager が持つ組み込みテーマ（カスタムテーマ以外）と、名前・順序・件数が一致すること。
  // ink 側にテーマを追加して OpenTUI 側の対応を忘れると、ここで失敗する。
  it('maps all 15 selectable ink themes', () => {
    const builtIns = getBuiltInOpenTuiThemes();
    const expected = themeManager
      .getAvailableThemes()
      .filter((theme) => !theme.isCustom);
    expect(builtIns).toHaveLength(expected.length);
    expect(builtIns.map((theme) => theme.name)).toEqual(
      expected.map((theme) => theme.name),
    );
  });

  // 【補足】全テーマについてパレットの欠けがなく、emphasis=斜体・strong=太字が設定され、
  // type が dark/light/ansi のいずれかであること。expect の第 2 引数は失敗時に表示するラベル。
  it('produces a full palette and syntax map for every built-in theme', () => {
    for (const definition of getBuiltInOpenTuiThemes()) {
      for (const key of PALETTE_KEYS) {
        expect(
          typeof definition.palette[key],
          `${definition.name}.${key}`,
        ).toBe('string');
      }
      expect(definition.syntaxStyles['emphasis']).toMatchObject({
        italic: true,
      });
      expect(definition.syntaxStyles['strong']).toMatchObject({ bold: true });
      expect(definition.type).toMatch(/^(dark|light|ansi)$/);
    }
  });

  // 【補足】代表的なテーマ（既定の Qwen 組、ANSI 系など）が確実に含まれていること。
  it('includes the Qwen pair and the ANSI themes', () => {
    const names = getBuiltInOpenTuiThemes().map((theme) => theme.name);
    for (const expected of [
      'Qwen Dark',
      'Qwen Light',
      'Dracula',
      'ANSI',
      'ANSI Light',
      'GitHub Light',
    ]) {
      expect(names).toContain(expected);
    }
  });
});

describe('palette parity (semantic tokens → opentui palette)', () => {
  // 【補足】既定テーマ Qwen Dark の各パレット色を具体値で固定する。
  // `definition!` の `!` は非 null 表明（non-null assertion）で、undefined でないとコンパイラに伝える。
  it('maps Qwen Dark through its semantic tokens with the hljs default text', () => {
    const definition = getOpenTuiTheme('Qwen Dark');
    expect(definition).toBeDefined();
    // Semantic text.primary is empty for this theme and ink then emits no
    // foreground at all; the fallback is this port's own, because both its
    // plain-text colour and the markdown syntax `default` token read this key.
    //
    // 日本語
    // このテーマではセマンティックトークン text.primary が空で、ink はその場合前景色を一切出力しない。
    // ここでのフォールバック値（hljs の既定テキスト色）は OpenTUI 移植側独自のもの。
    // 通常テキストの色と Markdown シンタックスの `default` トークンの両方がこのキーを読むため必要になる。
    expect(definition!.palette.text).toBe('#bfbdb6');
    expect(definition!.palette.dim).toBe('#6C7086');
    expect(definition!.palette.accent).toBe('#CBA6F7');
    expect(definition!.palette.green).toBe('#A6E3A1');
    expect(definition!.palette.red).toBe('#F38BA8');
    expect(definition!.palette.yellow).toBe('#F9E2AF');
    expect(definition!.palette.purple).toBe('#89B4FA');
    expect(definition!.palette.hover).toBe('#1E1E2E');
  });

  // 【補足】独自のセマンティック色セットを持つ Dracula は、パレット全体が完全一致すること。
  it('maps Dracula from its own color set', () => {
    const definition = getOpenTuiTheme('Dracula');
    expect(definition!.palette).toEqual({
      text: '#a3afb7',
      dim: '#6272a4',
      accent: '#ff79c6',
      green: '#50fa7b',
      red: '#ff5555',
      yellow: '#fff783',
      warningDim: '#8B7530',
      errorDim: '#8B3A4A',
      purple: '#8be9fd',
      symbol: '#8be9fd',
      borderFocused: '#8be9fd',
      borderDefault: '#6272a4',
      hover: '#282a36',
    });
  });

  // 【補足】ANSI テーマでは 'blue' のような色名（16 色端末向け）がシンタックス側に残り、
  // パレット側はダーク用セマンティックトークン経由の値になることを確認する。
  it('keeps ANSI color names in the syntax map (palette follows semantic tokens)', () => {
    const definition = getOpenTuiTheme('ANSI');
    // The ANSI theme wires its UI palette through the dark semantic tokens
    // (exactly as the ink theme passes darkSemanticColors), so the ANSI names
    // live in the syntax styles, not the palette.
    //
    // 日本語
    // ANSI テーマは UI パレットをダーク用セマンティックトークン経由で設定している
    // （ink のテーマが darkSemanticColors を渡しているのとまったく同じ）。そのため ANSI の色名は
    // パレットではなくシンタックススタイルの側に現れる。
    expect(definition!.palette.text).toBe('white');
    expect(definition!.syntaxStyles['keyword']).toEqual({ fg: 'blue' });
    expect(definition!.syntaxStyles['string']).toEqual({ fg: 'yellow' });
    expect(definition!.syntaxStyles['comment']).toEqual({ fg: 'green' });
  });
});

describe('gradient parity (ui.gradient → wordmark ramp)', () => {
  // 【補足】ロゴ（ワードマーク）のグラデーション色の段階（ramp）が、ink の解決結果と同じであること。
  // 2 色・3 色など段数（stop count）が違っても、そのまま引き継がれることを確認する。
  it('carries the ramp ink resolves, at any stop count', () => {
    expect(getOpenTuiTheme('Dracula')!.gradient).toEqual([
      '#ff79c6',
      '#8be9fd',
    ]);
    expect(getOpenTuiTheme('Shades Of Purple')!.gradient).toEqual([
      '#4d21fc',
      '#847ace',
      '#ff628c',
    ]);
  });

  it('inherits the semantic ramp for themes that share a semantic set', () => {
    // Qwen Dark declares its own gold GradientColors, but it is constructed
    // with darkSemanticColors, whose `ui.gradient` is the dark base ramp — so
    // that is what ink's Header paints, and what the port must paint too.
    //
    // 日本語
    // Qwen Dark は独自の金色の GradientColors を宣言しているが、生成時には darkSemanticColors を
    // 使っており、その `ui.gradient` はダーク共通の基本グラデーションである。したがって ink の
    // Header が実際に描くのはそちらで、OpenTUI 移植版も同じ色を描かなければならない。
    expect(getOpenTuiTheme('Qwen Dark')!.gradient).toEqual([
      '#4796E4',
      '#847ACE',
      '#C3677F',
    ]);
    expect(getOpenTuiTheme('ANSI')!.gradient).toEqual([
      '#4796E4',
      '#847ACE',
      '#C3677F',
    ]);
  });

  // 【補足】NO_COLOR 環境変数があるとき（色を出さない設定）はグラデーションが空になること。
  // 環境変数はプロセス全体で共有されるので、try/finally で必ず元の値に戻して他テストへの影響を防ぐ。
  it('yields no ramp for NoColor, so the logo renders uncolored as in ink', () => {
    const previous = process.env['NO_COLOR'];
    process.env['NO_COLOR'] = '1';
    try {
      expect(getActiveOpenTuiTheme().gradient).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env['NO_COLOR'];
      else process.env['NO_COLOR'] = previous;
    }
  });
});

describe('syntax style parity (hljs map → opentui tokens)', () => {
  // 【補足】キーワード・文字列・コメントなどの色が各テーマの hljs 定義から取られていること。
  it('uses each theme’s own resolved hljs colors', () => {
    // Ink resolves hljs colors through `resolveColor`, which lowercases hex.
    // ink は hljs の色を `resolveColor` で解決し、その際 16 進カラーコードを小文字にする（期待値も小文字）。
    const qwen = getOpenTuiTheme('Qwen Dark')!.syntaxStyles;
    expect(qwen['keyword']).toEqual({ fg: '#ffd700' });
    expect(qwen['string']).toEqual({ fg: '#aad94c' });
    expect(qwen['comment']).toEqual({ fg: '#646a71' });
    expect(qwen['variable']).toEqual({ fg: '#bfbdb6' });
    expect(qwen['type']).toEqual({ fg: '#39bae6' });

    const dracula = getOpenTuiTheme('Dracula')!.syntaxStyles;
    expect(dracula['keyword']).toEqual({ fg: '#8be9fd' });
    expect(dracula['string']).toEqual({ fg: '#fff783' });
    expect(dracula['comment']).toEqual({ fg: '#6272a4' });
    expect(dracula['heading']).toEqual({ fg: '#8be9fd' });
  });

  // 【補足】Markdown の強調（*斜体* / **太字**）はテーマに関係なく固定のスタイルであること。
  it('keeps the fixed italic/bold semantics for emphasis and strong', () => {
    const styles = getOpenTuiTheme('Dracula')!.syntaxStyles;
    expect(styles['emphasis']).toEqual({ italic: true });
    expect(styles['strong']).toEqual({ bold: true });
  });

  it('omits tokens the theme has no hljs color for (default-fg parity)', () => {
    const styles = getOpenTuiTheme('Dracula')!.syntaxStyles;
    // Dracula defines no hljs-number entry — opentui must fall back, not
    // invent a color.
    // Dracula には hljs-number の定義がない。OpenTUI は勝手に色を作らず、既定色に任せなければならない。
    expect(styles['number']).toBeUndefined();
  });

  // 【補足】出力されるトークン名が OpenTUI レンダラーの知っている名前（HLJS_TO_SYNTAX_TOKEN の変換先 +
  // emphasis/strong）だけであること。未知の名前は無視されて色が付かないので、タイプミス検出の意味がある。
  it('only emits token names the opentui renderer understands', () => {
    const known = new Set(HLJS_TO_SYNTAX_TOKEN.map(([, token]) => token));
    known.add('emphasis');
    known.add('strong');
    for (const definition of getBuiltInOpenTuiThemes()) {
      for (const token of Object.keys(definition.syntaxStyles)) {
        expect(
          known,
          `${definition.name}: unexpected token ${token}`,
        ).toContain(token);
      }
    }
  });
});

describe('getOpenTuiTheme / unknown themes', () => {
  // 【補足】存在しないテーマ名では例外ではなく undefined を返すこと（呼び出し側でフォールバックする）。
  it('returns undefined for unknown theme names', () => {
    expect(getOpenTuiTheme('does-not-exist')).toBeUndefined();
  });
});

describe('getActiveOpenTuiTheme (NO_COLOR parity)', () => {
  // 【補足】設定がなければ既定テーマ Qwen Dark が有効になっていること。
  it('returns the active theme (Qwen Dark by default)', () => {
    expect(getActiveOpenTuiTheme().name).toBe(QwenDark.name);
  });

  // 【補足】NO_COLOR 指定時は NoColor テーマに切り替わり、パレットの色がすべて空文字（色指定なし）になること。
  it('switches to the empty NoColor palette under NO_COLOR', () => {
    const previous = process.env['NO_COLOR'];
    process.env['NO_COLOR'] = '1';
    try {
      const definition = getActiveOpenTuiTheme();
      expect(definition.name).toBe('NoColor');
      for (const key of PALETTE_KEYS) {
        expect(definition.palette[key]).toBe('');
      }
    } finally {
      if (previous === undefined) delete process.env['NO_COLOR'];
      else process.env['NO_COLOR'] = previous;
    }
  });
});

describe('createSyntaxStyle', () => {
  // 【補足】createSyntaxStyle が変換済みの syntaxStyles をそのまま SyntaxStyle.fromStyles に渡すこと。
  // 上のモックが受け取った styles を返すので、参照が同一（toBe）かで確認できる。
  it('builds the opentui SyntaxStyle from the mapped styles', () => {
    const definition = getOpenTuiTheme('Dracula')!;
    const style = createSyntaxStyle(definition) as unknown as {
      styles: Record<string, unknown>;
    };
    expect(style.styles).toBe(definition.syntaxStyles);
  });
});
