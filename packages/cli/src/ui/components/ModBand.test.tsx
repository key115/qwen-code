/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { render } from 'ink-testing-library';
import type { ReactElement } from 'react';
import type {
  ModRenderElement,
  ModRenderProps,
} from '@qwen-code/qwen-code-core/mods/render-tree.js';
import { theme } from '../semantic-colors.js';
import { modBandMaxRows } from '../utils/mod-band-tree.js';
import { ModBand, drawModTree } from './ModBand.js';

// 【補足】このファイルの役割: ModBand.tsx のテスト。ModBand は Mods（ユーザー拡張）が
// `ui.render` で返した描画ツリー（Box / Text / Progress などの JSON 風ノードの木）を
// Ink の <Box> / <Text> に変換し、入力欄の上の「バンド」領域に描くコンポーネント
// （呼び出し元: packages/cli/src/ui/components/Composer.tsx）。
// 拡張側のツリーは Claude Code 互換の形式なので、多くのテストは
// 「Claude Code と同じ見た目になるか」（切り詰め・枠線・タブ展開など）を確認している。
// また拡張は外部コードなので、端末を壊す制御文字の除去や、壊れたツリーで CLI 全体が
// 落ちないこと（ErrorBoundary）も重要な検証対象になっている。

// 【補足】テスト用のバンド（拡張からの描画結果 1 件）を作るヘルパー。
// owner は描画した拡張の名前、revision は更新ごとに増える版番号
// （ModBand は revision が変わるとエラー状態をリセットして描き直す）。
const band = (tree: ModRenderElement, revision = 1) => ({
  tree,
  owner: 'token-weather',
  revision,
});
// The props an element is drawn with.
// 日本語: 要素を描画するときに Ink コンポーネントへ渡される props を取り出す。
// 【補足】drawModTree() は React 要素を返すので、その .props を見れば
// 「拡張の props がどの Ink props に変換されたか」を画面描画なしで検証できる。
const drawn = (tree: ModRenderElement) =>
  (drawModTree(tree) as ReactElement<Record<string, unknown>>).props;

describe('ModBand', () => {
  // 【補足】基本の描画: Box の直下に置かれた素の文字列（'12%'）も描かれること、
  // 'engine' ノード（拡張エンジン内部の参照で描画対象ではない）は何も出さないこと、
  // Text の入れ子（'a' + 'b'）が連結されることを確認する。
  // gap: 1 のため要素間に空白が 1 つずつ入る（空の Box の前後で空白が 2 つ並ぶ）。
  it('draws boxes, texts and the strings a box holds', () => {
    const { lastFrame } = render(
      <ModBand
        maxRows={4}
        band={band({
          type: 'Box',
          props: { flexDirection: 'row', gap: 1 },
          children: [
            { type: 'Text', props: { bold: true }, children: ['☀ Clear'] },
            '12%',
            { type: 'Box', children: [{ type: 'engine', ref: 0 }] },
            {
              type: 'Text',
              children: ['a', { type: 'Text', children: ['b'] }],
            },
          ],
        })}
      />,
    );
    expect(lastFrame()).toBe('☀ Clear 12%  ab');
  });

  it('draws nothing without a tree', () => {
    expect(render(<ModBand maxRows={4} band={undefined} />).lastFrame()).toBe(
      '',
    );
  });

  // 【補足】高さと幅の上限のテスト。
  // 1. 6 行のツリーを maxRows=2 で描くと先頭 2 行だけ残る（バンドが画面を占領しない）。
  // 2. 幅は端末 100 桁から、折りたたみマーク用に確保した 5 桁
  //    （MOD_BAND_RESERVED_COLUMNS）を引いた 95 桁で折り返される。
  it('clips a tree taller than maxRows and keeps the collapse columns', () => {
    const rows = Array.from({ length: 6 }, (_, index) => ({
      type: 'Text' as const,
      children: [`row ${index}`],
    }));
    const { lastFrame } = render(
      <ModBand
        maxRows={2}
        band={band({
          type: 'Box',
          props: { flexDirection: 'column' },
          children: rows,
        })}
      />,
    );
    const lines = lastFrame()!.split('\n');
    expect(lines).toEqual(['row 0', 'row 1']);
    const wide = render(
      <ModBand
        maxRows={3}
        band={band({ type: 'Text', children: ['y'.repeat(100)] })}
      />,
    ).lastFrame()!;
    // ink-testing-library draws 100 columns.
    // 日本語: ink-testing-library の描画幅は 100 桁固定。
    expect(wide.split('\n')[0]).toBe('y'.repeat(95));
  });

  // 【補足】Claude Code 形式の wrap 値 'end' / 'middle' が、Ink の
  // 'truncate-end' / 'truncate-middle' と同じ結果（はみ出しを … で切り詰める）になることを、
  // 両方を描いた出力の一致で確認する。また 100 桁を超えないことも確認する。
  it('truncates text whose wrap is end or middle, as Claude Code does', () => {
    const text = 'ab '.repeat(70).trim();
    for (const [wrap, expected] of [
      ['end', 'truncate-end'],
      ['middle', 'truncate-middle'],
    ] as const) {
      const truncated = render(
        <ModBand
          maxRows={4}
          band={band({
            type: 'Box',
            children: [
              { type: 'Text', props: { wrap: expected }, children: [text] },
            ],
          })}
        />,
      ).lastFrame();
      const frame = render(
        <ModBand
          maxRows={4}
          band={band({
            type: 'Box',
            children: [{ type: 'Text', props: { wrap }, children: [text] }],
          })}
        />,
      ).lastFrame()!;
      // ink-testing-library draws 100 columns.
      // 日本語: ink-testing-library の描画幅は 100 桁固定。
      expect(
        Math.max(...frame.split('\n').map((line) => line.length)),
      ).toBeLessThanOrEqual(100);
      expect(frame).toBe(truncated);
    }
  });

  // 【補足】はみ出しの扱いを網羅的に確認する。基準 cut は 'truncate-end' の 1 行出力。
  // - wrap: 'clip' と maxLines: 1 も、端末上では同じ 1 行の切り詰めになる。
  // - maxLines: 2 は改行区切りの先頭 2 行だけ残す。
  // - overflowX: 'scroll'（横スクロール領域）内では各 Text が端で切られ、maxLines は効かない。
  // - その中でも独自の width を持つ Box は、中身を通常どおり折り返す。
  // - mono（等幅指定）や overflowX: 'visible' のように端末では意味のない props は
  //   Ink に渡さず捨てる（Ink が未知の props を受け取らないように）。
  it('draws clip, maxLines and a sideways scroller as the terminal cuts them', () => {
    const frame = (tree: ModRenderElement) =>
      render(<ModBand maxRows={6} band={band(tree)} />).lastFrame()!;
    const long = 'ab '.repeat(70).trim();
    const text = (props: ModRenderProps, children = [long]) => ({
      type: 'Text' as const,
      props,
      children,
    });
    const cut = frame(text({ wrap: 'truncate-end' }));
    expect(cut.split('\n')).toHaveLength(1);
    expect(frame(text({ wrap: 'clip' }))).toBe(cut);
    expect(frame(text({ maxLines: 1 }))).toBe(cut);
    expect(frame(text({ maxLines: 2 }, ['one\ntwo\nthree']))).toBe('one\ntwo');
    // A scroller cuts each Text at its edge; maxLines has no effect inside.
    // 日本語: 横スクロール領域は各 Text をその端で切る。内部では maxLines は効かない。
    expect(
      frame({
        type: 'Box',
        props: { overflowX: 'scroll', flexDirection: 'column' },
        children: [text({ maxLines: 2 }), long],
      }),
    ).toBe(`${cut}\n${cut}`);
    // A Box inside it with a width of its own keeps what it holds as written.
    // 日本語: その中にある、自前の幅を持つ Box は、中身を書かれたとおり（通常の折り返し）に保つ。
    expect(
      frame({
        type: 'Box',
        props: { overflowX: 'scroll' },
        children: [
          {
            type: 'Box',
            props: { width: 5 },
            children: [text({}, ['ab cd ef'])],
          },
        ],
      }).split('\n'),
    ).toEqual(['ab cd', expect.stringContaining('ef')]);
    // The terminal is monospaced.
    // 日本語: 端末はもともと等幅なので mono 指定は不要（Ink へ渡さない）。
    expect(
      drawn({
        type: 'Box',
        props: { overflowX: 'scroll', mono: true, paddingX: 1 },
      }),
    ).not.toHaveProperty('mono');
    expect(
      drawn({ type: 'Box', props: { overflowX: 'visible' } }),
    ).not.toHaveProperty('overflowX');
  });

  // 【補足】Progress ノード（進捗バー）の描画を確認する。
  // - value/max があれば 10 マスのバー + 割合（3/10 → 30%）
  // - valueText があれば割合の代わりにその文字列を表示
  // - 値が無い、または max が 0 で割合を計算できないときは「終わりが不明なタスク」として … を表示
  it('draws a Progress bar, its figure, and a task with no known end', () => {
    const frame = (props: ModRenderProps) =>
      render(
        <ModBand
          maxRows={4}
          band={band({ type: 'Box', children: [{ type: 'Progress', props }] })}
        />,
      ).lastFrame();
    expect(frame({ label: 'Indexing', value: 3, max: 10 })).toBe(
      'Indexing ███░░░░░░░ 30%',
    );
    expect(frame({ label: 'Indexing', value: 9, valueText: '9 of 10' })).toBe(
      'Indexing ██████████ 9 of 10',
    );
    expect(frame({ label: 'Indexing' })).toBe('Indexing …');
    expect(frame({ label: 'Indexing', value: 1, max: 0 })).toBe('Indexing …');
  });

  // 【補足】拡張が width: 500 や大きな margin を指定しても、出力が端末幅（100 桁）を
  // 超えないことを確認する。超えると端末側で折り返されて表示が崩れるため。
  it('keeps a tree wider than the terminal within its columns', () => {
    const cases: ModRenderProps[] = [
      { width: 500 },
      { minWidth: 300 },
      { marginLeft: 200 },
    ];
    for (const props of cases) {
      const lines = render(
        <ModBand
          maxRows={4}
          band={band({ type: 'Box', props, children: ['x'.repeat(400)] })}
        />,
      )
        .lastFrame()!
        .split('\n');
      // ink-testing-library draws 100 columns.
      // 日本語: ink-testing-library の描画幅は 100 桁固定。
      expect(Math.max(...lines.map((line) => line.length))).toBeLessThanOrEqual(
        100,
      );
    }
  });

  // 【補足】バンドの最大行数は端末行数の 3 分の 1（切り捨て）、最低 1 行。
  // 24 行 → 8 行、2 行 → 0 になるところを 1 に引き上げる。
  it('takes a third of the terminal rows, at least one', () => {
    expect(modBandMaxRows(24)).toBe(8);
    expect(modBandMaxRows(2)).toBe(1);
  });

  // 【補足】'xs' / 'md' / 'lg' / 'xl' といった余白の段階指定を、端末のセル数に変換する。
  // 端末の文字セルは縦長なので、同じ段階でも横（X）は大きく、縦（Y）は小さくなる
  // （例: padding 'md' → 横 2・縦 1）。個別指定（paddingX: 3）は段階指定より優先され、
  // 数値指定（margin: 2）はそのまま渡る。
  it('turns spacing steps into cells across and down', () => {
    expect(
      drawn({
        type: 'Box',
        props: { padding: 'md', marginX: 'xl', marginTop: 'lg', gap: 'xs' },
      }),
    ).toMatchObject({
      paddingX: 2,
      paddingY: 1,
      marginX: 4,
      marginTop: 1,
      columnGap: 1,
      rowGap: 0,
    });
    expect(
      drawn({ type: 'Box', props: { paddingX: 3, padding: 'lg' } }),
    ).toMatchObject({ paddingX: 3, paddingY: 1 });
    expect(drawn({ type: 'Box', props: { margin: 2 } })).toMatchObject({
      margin: 2,
    });
  });

  // 【補足】Text の props 変換を確認する。
  // 1. weight: 'semibold' → bold: true（端末は太字か否かしか表現できない）
  // 2. size / mono / tabular / dir など端末で描けない props は捨てる
  // 3. 'success' や 'claude' のようなテーマ名は qwen-code のテーマ色（theme）に対応付ける
  // 4. colors 表: Ink が解釈できる色名・#rgb・rgb()・ansi256() はそのまま通し、
  //    対応先の無いテーマ名や色でない文字列は undefined（色指定なし）にする。
  //    不正な色を Ink に渡して描画エラーになるのを防ぐため。
  it('maps weights, drops what the terminal does not draw, and maps theme keys', () => {
    const text = drawn({
      type: 'Text',
      props: {
        weight: 'semibold',
        size: 'title',
        mono: true,
        tabular: true,
        dir: 'rtl',
        color: 'success',
        backgroundColor: 'claude',
        wrap: 'truncate-end',
      },
      children: ['x'],
    });
    expect(text).toMatchObject({
      bold: true,
      color: theme.status.success,
      backgroundColor: theme.text.accent,
      wrap: 'truncate-end',
    });
    for (const name of ['size', 'mono', 'tabular', 'dir'])
      expect(text).not.toHaveProperty(name);
    const colors: Array<[string, string | undefined]> = [
      ['text', theme.text.primary],
      ['subtle', theme.text.secondary],
      ['inactive', theme.text.secondary],
      ['error', theme.status.error],
      ['warning', theme.status.warning],
      ['suggestion', theme.text.accent],
      ['permission', undefined],
      ['diffAdded', undefined],
      ['cyanBright', 'cyanBright'],
      ['grey', 'grey'],
      ['grayBright', undefined],
      ['#0af', '#0af'],
      ['rgb(1, 2, 3)', 'rgb(1, 2, 3)'],
      ['ansi256(42)', 'ansi256(42)'],
      ['level', undefined],
      ['bold', undefined],
      ['not a color', undefined],
    ];
    for (const [color, expected] of colors)
      expect(
        drawn({ type: 'Text', props: { color }, children: ['x'] })['color'],
      ).toBe(expected);
    expect(
      drawn({ type: 'Box', props: { borderColor: 'warning' } })['borderColor'],
    ).toBe(theme.status.warning);
  });

  // 【補足】Ink 標準にはない Claude Code 独自の枠線スタイル 'dashed'（╎ の破線枠）と
  // 'quote'（左側だけ ▎ の引用風）を描けることを確認する。
  it('draws Claude Code’s dashed and quote borders', () => {
    const { lastFrame } = render(
      <ModBand
        maxRows={6}
        band={band({
          type: 'Box',
          props: { flexDirection: 'column' },
          children: [
            {
              type: 'Box',
              props: { borderStyle: 'dashed', width: 5 },
              children: ['a'],
            },
            {
              type: 'Box',
              props: { borderStyle: 'quote' },
              children: ['b'],
            },
          ],
        })}
      />,
    );
    expect(lastFrame()).toContain('╎a  ╎');
    expect(lastFrame()).toContain('▎b');
  });

  // 【補足】React の子要素には一意の key が必要で、重複すると console.error に
  // 「same key」の警告が出る。拡張が key 'a' を 2 回使っても、重複分は位置で区別して
  // 警告を出さずに描けることを確認する。console.error は spyOn で差し替えて呼び出し内容を
  // 記録し、finally で必ず元に戻す（戻さないと他のテストのエラー出力が消える）。
  it('keys boxes by their own key, and a repeated key by position', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { lastFrame } = render(
        <ModBand
          maxRows={2}
          band={band({
            type: 'Box',
            children: ['a', 'b', 'a'].map((key) => ({
              type: 'Box' as const,
              props: { key },
              children: [key],
            })),
          })}
        />,
      );
      expect(lastFrame()).toBe('aba');
      expect(errors.mock.calls.flat().join(' ')).not.toMatch(/same key/);
    } finally {
      errors.mockRestore();
    }
  });

  // 【補足】セキュリティ上の検証。拡張が渡した文字列から、ANSI エスケープシーケンス
  // （\u001b[31m = 文字色変更）、ベル文字（\u0007）、文字の向きを反転させる
  // 双方向制御文字（U+202E）を取り除き、素の文字 'abcd' だけを描くことを確認する。
  // 除去しないと拡張が端末表示を乗っ取ったり、偽装した表示を出せてしまう。
  it('sanitizes the text it draws', () => {
    const { lastFrame } = render(
      <ModBand
        maxRows={2}
        band={band({ type: 'Text', children: ['a\u001b[31mb\u0007c‮d'] })}
      />,
    );
    expect(lastFrame()).toBe('abcd');
  });

  it('expands tabs to the next 8-column stop, as Claude Code does', () => {
    // Ink measures a tab as no columns while the terminal jumps to a stop.
    // 日本語: Ink はタブを幅 0 として測るが、実際の端末は次のタブ位置（8 桁ごと）まで進む。
    // 【補足】このずれでレイアウトが崩れるので、描画前にタブを空白へ展開する。
    // 'ctx' は 3 桁なので、次の 8 桁位置まで空白 5 個で埋まる。
    const { lastFrame } = render(
      <ModBand
        maxRows={2}
        band={band({ type: 'Text', children: ['ctx\t42%'] })}
      />,
    );
    expect(lastFrame()).toBe('ctx     42%');
  });

  // 【補足】壊れたツリー（Text の中に Box を入れる、Ink では描画時に例外になる形）を
  // 渡しても、ErrorBoundary が例外を受け止めて何も表示しないだけで CLI 全体は落ちないこと、
  // そして revision が変わった次のバンドは改めて正常に描けることを確認する。
  // 同じ revision・同じ壊れた中身の別オブジェクト（{ ...broken }）を渡し直しても空のまま。
  // `as unknown as string` は型チェックを意図的にすり抜けて不正なデータを作るためのキャスト。
  it('shows nothing for an answer that throws while drawn, and draws the next afresh', () => {
    const broken = band({
      type: 'Text',
      children: [{ type: 'Box', children: ['x'] } as unknown as string],
    });
    const { lastFrame, rerender } = render(
      <ModBand maxRows={2} band={broken} />,
    );
    expect(lastFrame()).toBe('');
    rerender(<ModBand maxRows={2} band={{ ...broken }} />);
    expect(lastFrame()).toBe('');
    rerender(
      <ModBand
        maxRows={2}
        band={band({ type: 'Text', children: ['ok'] }, 2)}
      />,
    );
    expect(lastFrame()).toBe('ok');
  });
});
