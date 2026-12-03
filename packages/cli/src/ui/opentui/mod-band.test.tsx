/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

/**
 * ink `ModBand` parity: the same normalized tree drawn with OpenTUI's box,
 * text and span, its props, colors and borders, the clip and the error
 * boundary.
 *
 * 日本語
 * Ink 版 `ModBand` との同等性（parity）テスト: 同じ正規化済みツリーが OpenTUI の box / text / span で
 * 描かれること、そのプロパティ・色・枠線、クリッピング（はみ出し部分の切り取り）、
 * エラー境界（error boundary）を検証する。
 */
// 【補足】このファイルの役割: mod-band.tsx（Mod＝ユーザー拡張がプロンプト上に出す「帯」を
// OpenTUI で描画するモジュール）のテスト。
// 本物の OpenTUI はネイティブライブラリを必要とし、テスト環境（jsdom）では描画できない。そこで:
//  1. @opentui/core を最小限の定数・関数だけのスタブに差し替える
//  2. @opentui/react の JSX ランタイムを差し替え、<box> などのホスト要素を
//     `<div data-tag="box" data-props="{...}">` に変換する（タグ名とプロパティを DOM 属性として観察可能にする）
// これにより「どのタグに、どのプロパティが渡ったか」を通常の React Testing Library で検証できる。
// 先頭の `@vitest-environment jsdom` は、このファイルだけ DOM（ブラウザ風環境）で実行する指定。

import { describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import type { ReactElement } from 'react';
import type { ModRenderElement } from '@qwen-code/qwen-code-core/mods/render-tree.js';

// 【補足】vi.hoisted() は vi.mock() と同じく import より前に実行される。vi.mock のファクトリから
// 参照する関数は、ここで定義しておかないと「初期化前の変数を参照」エラーになる。
// buildJsxRuntime() は jsx/jsxs/jsxDEV/Fragment を持つ偽の JSX ランタイムを作る。
const mocks = vi.hoisted(() => {
  async function buildJsxRuntime() {
    const React = await import('react');
    // A host element keeps its tag and props, and draws them as data; a text
    // holding "THROW" throws, as a renderer would on a tree it cannot draw.
    //
    // 日本語
    // ホスト要素（box/text/span など小文字のタグ）は、タグ名とプロパティをそのまま保持し、
    // データ属性として描画する。"THROW" を含む text は例外を投げる。描画できないツリーに対して
    // 本物のレンダラーが失敗する状況を再現し、エラー境界のテストに使う。
    const Host = ({
      tag,
      children,
      ...props
    }: {
      tag: string;
      children?: React.ReactNode;
    }) => {
      if (tag === 'text' && [children].flat()[0] === 'THROW')
        throw new Error('boom');
      return React.createElement(
        'div',
        { 'data-tag': tag, 'data-props': JSON.stringify(props) },
        children,
      );
    };
    // 【補足】文字列タイプ（'box' など）は Host に置き換え、関数コンポーネントは通常どおり生成する。
    const jsx = (
      type: unknown,
      props: Record<string, unknown> | null,
      key?: React.Key,
    ) => {
      const { children, ...rest } = props ?? {};
      return typeof type === 'string'
        ? React.createElement(
            Host,
            { ...rest, tag: type, key },
            children as React.ReactNode,
          )
        : React.createElement(
            type as React.ElementType,
            { ...rest, key },
            children as React.ReactNode,
          );
    };
    return { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: React.Fragment };
  }
  return { buildJsxRuntime };
});

// 【補足】mod-band.tsx / theme.ts が読み込み時に使う @opentui/core の API だけを用意する。
// TextAttributes はビットフラグ（太字=1, 薄字=2, ...）で、属性の組み合わせを OR で表す。
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  borderCharsToArray: (chars: unknown) => chars,
  MouseButton: { LEFT: 0 },
  TextAttributes: {
    NONE: 0,
    BOLD: 1,
    DIM: 2,
    ITALIC: 4,
    UNDERLINE: 8,
    BLINK: 16,
    INVERSE: 32,
    HIDDEN: 64,
    STRIKETHROUGH: 128,
  },
}));
vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());

import { C } from './theme.js';
import {
  OpenTuiModBand,
  clipBorder,
  drawOpenTuiModTree,
  openTuiColor,
  type PlacedBox,
} from './mod-band.js';

// 【補足】以下はテスト用の小さなヘルパー群:
// - drawn: Mod ツリーを OpenTUI 要素に変換（描画はせず React 要素のまま検査する）
// - children: 要素の子を必ず配列として取り出す
// - band: OpenTuiModBand に渡す帯データ（owner は Mod 名、revision は更新番号）
// - hosts: 実際に render() した DOM から data-tag / data-props を読み戻す
type Drawn = ReactElement<
  Record<string, unknown> & { tag: string; children?: unknown }
>;
const drawn = (tree: ModRenderElement) => drawOpenTuiModTree(tree) as Drawn;
const children = (element: Drawn) =>
  [element.props.children].flat() as Array<Drawn | string>;
const band = (tree: ModRenderElement, revision = 1) => ({
  tree,
  owner: 'token-weather',
  revision,
});
const hosts = (container: HTMLElement) =>
  [...container.querySelectorAll('[data-tag]')].map((node) => ({
    tag: node.getAttribute('data-tag'),
    props: JSON.parse(node.getAttribute('data-props')!) as Record<
      string,
      unknown
    >,
    text: node.textContent,
  }));

describe('OpenTuiModBand', () => {
  // 【補足】Box → <box>、Text → <text>、Text 内の Text → <span>、Box 直下の裸の文字列 → <text> に
  // 包まれること。'engine' 型（ref で参照される内部ノード）は描画されず null になる。
  it('draws boxes, texts, spans and the strings a box holds', () => {
    const root = drawn({
      type: 'Box',
      props: { flexDirection: 'row', gap: 1 },
      children: [
        { type: 'Text', props: { bold: true }, children: ['☀ Clear'] },
        '12%',
        { type: 'Box', children: [{ type: 'engine', ref: 0 }] },
        { type: 'Text', children: ['a', { type: 'Text', children: ['b'] }] },
      ],
    });
    expect(root.props.tag).toBe('box');
    expect(root.props).toMatchObject({ flexDirection: 'row', gap: 1 });
    const [title, loose, engine, nested] = children(root) as Drawn[];
    expect(title.props).toMatchObject({ tag: 'text', attributes: 1 });
    expect(children(title)).toEqual(['☀ Clear']);
    expect(loose.props.tag).toBe('text');
    expect(children(loose)).toEqual(['12%']);
    expect(children(engine)).toEqual([null]);
    const [plain, span] = children(nested) as [string, Drawn];
    expect(plain).toBe('a');
    expect(span.props.tag).toBe('span');
    // Uncolored text takes the theme's color, and a span its text's.
    // 色指定のない text はテーマの文字色になり、span は親 text の色を引き継ぐ（fg を持たない）。
    expect([title, loose, nested].map((text) => text.props['fg'])).toEqual([
      C.text,
      C.text,
      C.text,
    ]);
    expect(span.props['fg']).toBeUndefined();
    // Ink's Box defaults: a row that shrinks, though it has a width.
    // Ink の Box の既定値: 幅が指定されていても、横並び（row）で縮小可能（flexShrink: 1）。
    expect(drawn({ type: 'Box', props: { width: 4 } }).props).toMatchObject({
      flexDirection: 'row',
      flexShrink: 1,
    });
    expect(
      drawn({ type: 'Box', props: { flexDirection: 'column', flexShrink: 0 } })
        .props,
    ).toMatchObject({ flexDirection: 'column', flexShrink: 0 });
  });

  // 【補足】Ink の枠線スタイル名（round/bold/dashed/quote/arrow）を OpenTUI の名前や独自枠線文字に
  // 対応付けること、テーマ色キー（'warning' など）を実際の色に解決すること、
  // display: 'none' を visible: false に変換すること等を確認する。
  it('maps borders, their colors and display', () => {
    const box = (props: Record<string, string | number | boolean>) =>
      drawn({ type: 'Box', props }).props;
    expect(box({ borderStyle: 'round' })).toMatchObject({
      border: true,
      borderStyle: 'rounded',
    });
    expect(box({ borderStyle: 'bold' })).toMatchObject({
      borderStyle: 'heavy',
    });
    expect(box({ borderStyle: 'dashed' })).toMatchObject({
      border: true,
      customBorderChars: { horizontal: '╌', vertical: '╎', topLeft: ' ' },
    });
    expect(box({ borderStyle: 'quote', padding: 'md' })).toMatchObject({
      border: ['left'],
      customBorderChars: { vertical: '▎' },
      paddingX: 2,
      paddingY: 1,
      paddingRight: 3,
      marginTop: 1,
      marginBottom: 1,
    });
    expect(box({ borderStyle: 'quote', marginY: 2 })).toMatchObject({
      marginTop: 3,
      marginBottom: 3,
    });
    // Ink's blank rows sit within the height; the margins here do not.
    // Ink では quote の上下の空行は height の内側に含まれるが、ここでは margin で表すので
    // height の外側になる。そのため height/minHeight から空行分（2 行）を差し引いている。
    expect(
      box({ borderStyle: 'quote', height: 3, minHeight: 1 }),
    ).toMatchObject({ height: 1, minHeight: 0 });
    expect(box({ borderStyle: 'quote', height: '50%' })).toMatchObject({
      height: '50%',
    });
    expect(box({ borderStyle: 'arrow' })).toMatchObject({
      customBorderChars: { topLeft: '↘', horizontal: '↓', vertical: '→' },
    });
    expect(
      box({ borderStyle: 'single', borderColor: 'warning' }),
    ).toMatchObject({ borderColor: C.yellow.toLowerCase() });
    expect(box({ borderStyle: 'single', borderDimColor: true })).toMatchObject({
      borderColor: C.dim,
    });
    expect(box({ borderStyle: 'single' })).toMatchObject({
      borderColor: C.text,
    });
    expect(box({ gap: 'md' })).toMatchObject({ columnGap: 2, rowGap: 1 });
    expect(box({ borderColor: 'warning' })).not.toHaveProperty('borderColor');
    expect(box({ display: 'none' })).toMatchObject({ visible: false });
    expect(box({ display: 'flex' })).not.toHaveProperty('display');
    expect(box({ backgroundColor: '#123' })).toMatchObject({
      backgroundColor: '#112233',
    });
  });

  // 【補足】空文字・空の Text・制御文字だけの Text は、Ink では 1 行も占めない。OpenTUI の <text> は
  // 空でも 1 行取ってしまうため、幅 0・高さ 0 の <box> に置き換えることを確認する。
  // 空白 1 文字（' '）は見える内容として扱い、<text> のまま残す。
  it('draws text with nothing to draw as an empty box, as Ink takes no rows', () => {
    const root = drawn({
      type: 'Box',
      children: [
        '',
        { type: 'Text', children: [] },
        { type: 'Text', children: ['', { type: 'Text', children: [''] }] },
        { type: 'Text', children: ['\u0007'] },
        { type: 'Text', children: [' '] },
      ],
    });
    const drawnChildren = children(root) as Drawn[];
    expect(drawnChildren.map((child) => child.props.tag)).toEqual([
      'box',
      'box',
      'box',
      'box',
      'text',
    ]);
    for (const empty of drawnChildren.slice(0, 4))
      expect(empty.props).toMatchObject({ width: 0, height: 0 });
  });

  // 【補足】overflow: 'hidden' の親にはみ出した子の枠線を、Ink と同じように切り取る処理（clipBorder）。
  // 枠線付きの box には独自描画関数 renderSelf が付き、その中で切り取った範囲・辺だけを描く。
  it('keeps borders within the boxes that clip them', () => {
    const box = (props: Record<string, string | number | boolean>) =>
      drawn({ type: 'Box', props }).props;
    expect(box({ borderStyle: 'single' })['renderSelf']).toBeTypeOf('function');
    expect(box({ borderStyle: 'quote' })['renderSelf']).toBeTypeOf('function');
    expect(box({})).not.toHaveProperty('renderSelf');

    const at = (
      screenX: number,
      screenY: number,
      width: number,
      height: number,
      extra: Partial<PlacedBox> = {},
    ): PlacedBox => ({
      screenX,
      screenY,
      width,
      height,
      parent: null,
      ...extra,
    });
    const band = at(0, 1, 40, 4, { overflow: 'hidden' });
    const tall = at(0, 1, 35, 8, {
      border: true,
      parent: at(0, 1, 35, 8, { parent: band }),
    });
    // Cut off at the band's bottom: no bottom side, as Ink clips it.
    // 帯の下端で切られるので、Ink が切り取るのと同じく下辺は描かない。
    expect(clipBorder(tall)).toEqual({
      x: 0,
      y: 1,
      width: 35,
      height: 4,
      sides: ['top', 'right', 'left'],
    });
    expect(
      clipBorder(at(0, 1, 35, 3, { border: ['left'], parent: band })),
    ).toEqual({ x: 0, y: 1, width: 35, height: 3, sides: ['left'] });
    // A bordered clip keeps its own border; one wholly outside draws nothing.
    // 枠線付きの切り取り親は自分の枠線を保つ（子はその内側に収まる）。完全に外側にある子は何も描かない。
    const framed = at(0, 0, 20, 5, { overflow: 'hidden', border: true });
    expect(
      clipBorder(at(1, 1, 30, 2, { border: true, parent: framed })),
    ).toEqual({
      x: 1,
      y: 1,
      width: 18,
      height: 2,
      sides: ['top', 'bottom', 'left'],
    });
    expect(
      clipBorder(at(0, 6, 10, 2, { border: true, parent: band })),
    ).toBeUndefined();

    // 【補足】renderSelf を偽のバッファ（drawBox だけを持つ）で呼び、切り取り後の範囲と辺で
    // drawBox が呼ばれることを確認する。this には描画時の box の状態を渡している。
    const drawBox = vi.fn();
    const renderSelf = box({ borderStyle: 'dashed', borderColor: 'red' })[
      'renderSelf'
    ] as (this: unknown, buffer: unknown) => void;
    renderSelf.call(
      {
        ...tall,
        borderStyle: 'single',
        customBorderChars: { vertical: '╎' },
        borderColor: 'border',
        backgroundColor: 'background',
        shouldFill: true,
      },
      { drawBox },
    );
    expect(drawBox).toHaveBeenCalledWith({
      x: 0,
      y: 1,
      width: 35,
      height: 4,
      border: ['top', 'right', 'left'],
      borderStyle: 'single',
      customBorderChars: { vertical: '╎' },
      borderColor: 'border',
      backgroundColor: 'background',
      shouldFill: true,
    });
  });

  // 【補足】文字装飾（太字・斜体など）が TextAttributes のビット OR になること、
  // テーマ色キー・CSS 風の色表記（#rgb、rgb()、ansi256()）が #rrggbb に正規化されること、
  // Ink の wrap 指定が OpenTUI の wrapMode/truncate に対応付けられることを確認する。
  it('draws text attributes, theme keys, colors and truncation', () => {
    const text = (props: Record<string, string | number | boolean>) =>
      drawn({ type: 'Text', props, children: ['x'] }).props;
    expect(
      text({
        weight: 'semibold',
        dimColor: true,
        italic: true,
        underline: true,
        strikethrough: true,
        inverse: true,
      })['attributes'],
    ).toBe(1 | 2 | 4 | 8 | 128 | 32);
    expect(text({ color: 'success', backgroundColor: 'claude' })).toMatchObject(
      { fg: C.green.toLowerCase(), bg: C.accent.toLowerCase() },
    );
    expect(text({ color: 'subtle' })['fg']).toBe(C.dim.toLowerCase());
    expect(text({ color: 'permission' })['fg']).toBe(C.text);
    expect(text({ wrap: 'truncate-middle' })).toMatchObject({
      wrapMode: 'none',
      truncate: true,
    });
    expect(text({ wrap: 'middle' })).toMatchObject({
      wrapMode: 'none',
      truncate: true,
    });
    expect(text({ wrap: 'end' })).toMatchObject({ wrapMode: 'none' });
    expect(text({ wrap: 'end' })).not.toHaveProperty('truncate');
    expect(text({ wrap: 'truncate-end' })).toMatchObject({ wrapMode: 'none' });
    expect(text({ wrap: 'truncate-end' })).not.toHaveProperty('truncate');
    expect(text({ wrap: 'wrap' })).not.toHaveProperty('truncate');
    expect(openTuiColor('cyanBright')).toBe('#80ffff');
    expect(openTuiColor('#0af')).toBe('#00aaff');
    expect(openTuiColor('rgb(1, 2, 300)')).toBe('#0102ff');
    expect(openTuiColor('ansi256(9)')).toBe('#ff8080');
    expect(openTuiColor('ansi256(42)')).toBe('#00d787');
    expect(openTuiColor('ansi256(100)')).toBe('#878700');
    expect(openTuiColor('ansi256(240)')).toBe('#585858');
    expect(text({ color: 'level' })['fg']).toBe(C.text);
    expect(text({ color: 'grayBright' })['fg']).toBe(C.text);
    expect(text({ color: 'grey' })['fg']).toBe('#808080');
  });

  // 【補足】行数制限（maxLines）の扱い: 1 行なら折り返しなし、複数行なら高さ制限付きの <box> で包む。
  // 横スクロール指定の Box（overflowX: 'scroll'）は OpenTUI に無いので属性を落とし、中身を折り返さない。
  it('cuts clip, one-row maxLines and a sideways scroller, and clips taller maxLines', () => {
    const text = (props: Record<string, string | number | boolean>) =>
      drawn({ type: 'Text', props, children: ['x'] });
    expect(text({ wrap: 'clip' }).props).toMatchObject({ wrapMode: 'none' });
    const oneLine = text({ maxLines: 1 });
    expect(oneLine.props).toMatchObject({ maxHeight: 1, overflow: 'hidden' });
    expect((children(oneLine)[0] as Drawn).props).toMatchObject({
      wrapMode: 'none',
    });
    const clipped = text({ maxLines: 3 });
    expect(clipped.props).toMatchObject({
      tag: 'box',
      maxHeight: 3,
      overflow: 'hidden',
    });
    expect((children(clipped)[0] as Drawn).props.tag).toBe('text');
    const scroller = drawn({
      type: 'Box',
      props: { overflowX: 'scroll', mono: true },
      children: [
        { type: 'Text', props: { maxLines: 3 }, children: ['x'] },
        'y',
      ],
    });
    expect(scroller.props).not.toHaveProperty('overflowX');
    expect(scroller.props).not.toHaveProperty('mono');
    const [inner, loose] = children(scroller) as Drawn[];
    expect(inner.props).toMatchObject({ tag: 'text', wrapMode: 'none' });
    expect(loose.props).toMatchObject({ tag: 'text', wrapMode: 'none' });
  });

  // 【補足】Progress ノードが「ラベル + 10 マスのバー + 百分率」の文字列になること。
  // max 省略時は 1 が上限、valueText があればそれを表示、値が無ければ不定（…）表示。
  it('draws a Progress bar, its figure, and a task with no known end', () => {
    const progress = (props: Record<string, string | number | boolean>) => {
      const { container } = render(
        <OpenTuiModBand
          maxRows={4}
          band={band({ type: 'Box', children: [{ type: 'Progress', props }] })}
        />,
      );
      return hosts(container).find((host) => host.tag === 'text')!;
    };
    expect(progress({ label: 'Indexing', value: 3, max: 10 }).text).toBe(
      'Indexing ███░░░░░░░ 30%',
    );
    const done = progress({ label: 'Indexing', value: 1, color: 'success' });
    expect(done.text).toBe('Indexing ██████████ 100%');
    expect(done.props).toMatchObject({ wrapMode: 'none' });
    expect(progress({ label: 'Indexing', valueText: 'waiting' }).text).toBe(
      'Indexing waiting',
    );
    expect(progress({ label: 'Indexing' }).text).toBe('Indexing …');
  });

  // 【補足】Mod が出す文字列から ANSI エスケープ・制御文字・双方向制御文字（U+202E）を取り除くこと
  // （ターミナル操作や表示の偽装を防ぐセキュリティ対策）。また同じ key が重複しても
  // React の key が一意になるよう付け直されることを確認する。
  it('sanitizes the text it draws and keys boxes once each', () => {
    const root = drawn({
      type: 'Box',
      children: [
        { type: 'Text', children: ['a\u001b[31mb\u0007c‮d'] },
        ...['k', 'k'].map((key) => ({
          type: 'Box' as const,
          props: { key },
        })),
      ],
    });
    const [text, first, second] = children(root) as Drawn[];
    expect(children(text)).toEqual(['abcd']);
    expect([first.key, second.key]).toEqual(['kk', '2']);
  });

  // 【補足】帯全体を maxRows 行で切り取る外枠と、右側に予約列（marginRight）を残す内枠の構造を確認。
  // band が undefined なら何も描かない。
  it('clips the band at maxRows and keeps the collapse columns', () => {
    const { container } = render(
      <OpenTuiModBand
        maxRows={3}
        band={band({ type: 'Text', children: ['☀'] })}
      />,
    );
    const [outer, inner] = hosts(container);
    expect(outer.props).toEqual({
      flexDirection: 'column',
      flexShrink: 0,
      maxHeight: 3,
      overflow: 'hidden',
    });
    expect(inner.props).toMatchObject({ flexShrink: 0, marginRight: 5 });
    expect(container.textContent).toBe('☀');
    expect(
      render(<OpenTuiModBand maxRows={3} band={undefined} />).container
        .textContent,
    ).toBe('');
  });

  // 【補足】エラー境界のテスト。描画中に例外を投げる帯は何も表示せず（アプリ全体を落とさない）、
  // 同じ revision の再描画でも空のまま、新しい revision の帯が来たらエラー状態をリセットして描画する。
  // console.error は React が出すエラーログでテスト出力が汚れないよう一時的に黙らせている。
  it('shows nothing for an answer that throws while drawn, and draws the next afresh', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const broken = band({ type: 'Text', children: ['THROW'] });
      const { container, rerender } = render(
        <OpenTuiModBand maxRows={2} band={broken} />,
      );
      expect(container.textContent).toBe('');
      rerender(<OpenTuiModBand maxRows={2} band={{ ...broken }} />);
      expect(container.textContent).toBe('');
      rerender(
        <OpenTuiModBand
          maxRows={2}
          band={band({ type: 'Text', children: ['ok'] }, 2)}
        />,
      );
      expect(container.textContent).toBe('ok');
    } finally {
      errors.mockRestore();
    }
  });
});
