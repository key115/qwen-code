/** @jsxImportSource @opentui/react */
// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Structural pins for the four sibling dialog frames (arena, memory +
 * statusline shell, stats, skills): they open flush with the popup region
 * (no marginTop) and keep their natural height (flexShrink 0). A shrinkable
 * frame lets the renderer squeeze its text rows to zero height and paint
 * them over each other — measured on /stats and /statusline at 80x24 and on
 * /skills at 100x20 — while an unshrinkable one keeps its rows contiguous
 * for the region's clip to cut at the tail, the way ink clips /stats. The
 * clip cuts child text but not the frame's own border strokes, so a frame
 * taller than the region still paints its border past it, and a body with an
 * explicit height (the /diff and /subagents scrollboxes) windows that height
 * from the region budget instead of relying on the clip.
 *
 * 日本語
 * 兄弟関係にある 4 つのダイアログ枠（arena、memory + statusline の外枠、stats、skills）の
 * 構造を固定（pin）するテスト: ポップアップ領域にぴったり接して開き（marginTop なし）、
 * 自然な高さを保つ（flexShrink 0）。縮む枠だとレンダラーがテキスト行を高さ 0 まで押し潰し、
 * 行同士が重なって描かれてしまう（/stats と /statusline は 80x24、/skills は 100x20 で実測）。
 * 縮まない枠なら行は連続したまま残り、領域のクリップが末尾を切る（ink が /stats を切るのと同じ）。
 * ただしクリップは子のテキストは切るが枠自身の罫線は切らないので、領域より高い枠は罫線が
 * 領域の外まで描かれてしまう。そのため高さを明示した本文（/diff や /subagents のスクロールボックス）は
 * クリップに頼らず、領域の行予算から高さを決める（ウィンドウ化する）。
 */

// 【補足】このファイルの役割: 複数のダイアログ（dialogs-arena / dialogs-shared の DialogFrame /
// dialogs-memory-status / dialogs-statusline / dialogs-stats-skills / dialogs-theme）を
// jsdom 上で描画し、OpenTUI のレイアウト props（flexShrink・marginTop・height・width・border 等）
// が意図どおりかを検証する。ここで言う「領域（region）」は、画面下部でダイアログ表示に
// 割り当てられた行数（availableTerminalHeight）のこと。
// OpenTUI のレイアウトは Yoga（CSS Flexbox 互換エンジン）で計算されるので、flexShrink など
// CSS と同じ名前の props が使われている。

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, within } from '@testing-library/react';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { LoadedSettings } from '../../config/settings.js';
import { getCachedStringWidth } from '../utils/textUtils.js';

// 【補足】テストごとに変える端末幅。vi.hoisted により vi.mock のファクトリからも参照できる。
const frameState = vi.hoisted(() => ({ width: 100 }));
vi.mock('@opentui/react', async () => ({
  useAppContext: (
    await import('../../test-utils/opentui-catalog.js')
  ).catalogAppContext([]),
  useRenderer: () => ({
    addInputHandler: vi.fn(),
    removeInputHandler: vi.fn(),
  }),
  useKeyboard: vi.fn(),
  useTerminalDimensions: () => ({ width: frameState.width, height: 40 }),
}));

// 【補足】OpenTUI 用 JSX ランタイムの代替。box → div、text → span に変換し、
// プリミティブ値（と配列）の props を JSON にして data-p 属性へ記録する。
// これによりネイティブレンダラーを起動せずに「宣言されたレイアウト」を layoutOf() で読める。
// scrollbox はさらに data-kind="scrollbox" を付けて、枠内の他の box と区別できるようにする。
const buildJsxRuntime = vi.hoisted(() => async () => {
  const React = await import('react');
  const jsx = (
    type: unknown,
    props: { children?: unknown; key?: React.Key } | null,
    key?: React.Key,
  ) => {
    const config = key === undefined ? props : { ...props, key };
    const children = (config?.children ?? null) as React.ReactNode;
    if (type === 'scrollbox') {
      // Same attribute capture as box/text, tagged so tests can find the
      // scrollbox among the frame's boxes.
      // box/text と同じ方法で属性を記録し、枠内の box 群の中から scrollbox を
      // 見つけられるよう目印を付ける。
      const captured = JSON.stringify(
        Object.fromEntries(
          Object.entries(config ?? {}).filter(
            ([k, v]) =>
              k !== 'children' &&
              (typeof v === 'string' ||
                typeof v === 'number' ||
                typeof v === 'boolean' ||
                Array.isArray(v)),
          ),
        ),
      );
      return React.createElement(
        'div',
        {
          ...(key === undefined ? {} : { key }),
          'data-p': captured,
          'data-kind': 'scrollbox',
        },
        children,
      );
    }
    if (type === 'box' || type === 'text') {
      // Keep the layout primitives as an attribute so the frame's declared
      // geometry is readable without booting the native renderer.
      // レイアウト関連の値を属性として残し、ネイティブレンダラーを起動しなくても
      // 枠の宣言上の寸法を読めるようにする。
      const captured = JSON.stringify(
        Object.fromEntries(
          Object.entries(config ?? {}).filter(
            ([k, v]) =>
              k !== 'children' &&
              (typeof v === 'string' ||
                typeof v === 'number' ||
                typeof v === 'boolean' ||
                Array.isArray(v)),
          ),
        ),
      );
      return React.createElement(
        type === 'box' ? 'div' : 'span',
        { ...(key === undefined ? {} : { key }), 'data-p': captured },
        children,
      );
    }
    return React.createElement(
      type as React.ElementType,
      config as Record<string, unknown>,
      children,
    );
  };
  return { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: React.Fragment };
});
vi.mock('@opentui/react/jsx-runtime', () => buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => buildJsxRuntime());

// theme.ts builds a SyntaxStyle at module scope, which needs the OpenTUI
// native FFI — unavailable in the test runtime. Stub the graphics surface.
//
// 日本語
// theme.ts はモジュール読み込み時に SyntaxStyle を生成するが、それには OpenTUI の
// ネイティブ FFI が必要で、テスト実行環境では使えない。描画まわりをスタブに置き換える。
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));

import { OpenTuiArenaDialog } from './dialogs-arena.js';
import { DialogFrame } from './dialogs-shared.js';
import { OpenTuiMemoryDialog } from './dialogs-memory-status.js';
import { OpenTuiStatusLineDialog } from './dialogs-statusline.js';
import {
  OpenTuiSkillsDialog,
  OpenTuiStatsDialog,
} from './dialogs-stats-skills.js';
import { OpenTuiThemeDialog } from './dialogs-theme.js';

const SETTINGS = { merged: {} } as unknown as LoadedSettings;

/** The layout primitives the jsx mock captured on the element. （jsx モックが要素に記録したレイアウト値） */
function layoutOf(node: Element | null | undefined): Record<string, unknown> {
  return JSON.parse(node?.getAttribute('data-p') ?? '{}') as Record<
    string,
    unknown
  >;
}

describe('sibling dialog frames (region clips, frame does not shrink)', () => {
  beforeEach(() => {
    frameState.width = 100;
  });

  it('the shared dialog frame keeps its natural height for the clip too', () => {
    // Measured on /mcp's tool list: a shrinkable frame let a short region
    // squeeze the unsized tool rows to zero and paint them over each other
    // mid-list while the cursor kept walking and Enter kept opening them.
    //
    // 日本語
    // /mcp のツール一覧で実測: 縮む枠だと、低い領域でサイズ未指定のツール行が高さ 0 に押し潰され、
    // 一覧の途中で行同士が重なって描かれた。それでもカーソルは進み続け、Enter でその行が開けてしまった。
    const { container } = render(
      <DialogFrame>
        <span />
      </DialogFrame>,
    );
    expect(layoutOf(container.firstElementChild)).toMatchObject({
      flexShrink: 0,
    });
  });

  it('arena frame opens flush and unshrinkable', () => {
    const { container } = render(
      <OpenTuiArenaDialog mode="status" onClose={() => {}} notify={() => {}} />,
    );
    expect(layoutOf(container.firstElementChild)).toMatchObject({
      flexShrink: 0,
    });
    expect(layoutOf(container.firstElementChild)['marginTop']).toBeUndefined();
  });

  it('memory frame opens flush and unshrinkable', () => {
    const { container } = render(
      <OpenTuiMemoryDialog settings={SETTINGS} onClose={() => {}} />,
    );
    expect(layoutOf(container.firstElementChild)).toMatchObject({
      flexShrink: 0,
    });
    expect(layoutOf(container.firstElementChild)['marginTop']).toBeUndefined();
  });

  it('statusline frame opens flush and unshrinkable', () => {
    const { container } = render(
      <OpenTuiStatusLineDialog
        config={{} as Config}
        settings={SETTINGS}
        addItem={vi.fn()}
        onClose={() => {}}
      />,
    );
    expect(layoutOf(container.firstElementChild)).toMatchObject({
      flexShrink: 0,
    });
    expect(layoutOf(container.firstElementChild)['marginTop']).toBeUndefined();
  });

  it('stats frame opens flush and unshrinkable', () => {
    const { container } = render(
      <OpenTuiStatsDialog config={null} onClose={() => {}} />,
    );
    expect(layoutOf(container.firstElementChild)).toMatchObject({
      flexShrink: 0,
    });
    expect(layoutOf(container.firstElementChild)['marginTop']).toBeUndefined();
  });

  it('skills frame opens flush and unshrinkable', () => {
    const { container } = render(
      <OpenTuiSkillsDialog config={null} onClose={() => {}} />,
    );
    expect(layoutOf(container.firstElementChild)).toMatchObject({
      flexShrink: 0,
    });
    expect(layoutOf(container.firstElementChild)['marginTop']).toBeUndefined();
  });

  it('windows the skills scrollbox from the region budget', () => {
    // The frame's border, padding, title and the body's margin row take six
    // rows, so a fifteen-row region leaves the twelve-row body nine. Without
    // the window the unshrinkable frame paints its border past the region's
    // bottom edge and the list's tail has no reveal path.
    //
    // 日本語
    // 枠の罫線・パディング・タイトルと本文の margin で 6 行を使うので、15 行の領域では
    // 12 行の本文が 9 行に縮む。このウィンドウ化が無いと、縮まない枠は領域の下端を越えて
    // 罫線を描き、一覧の末尾はスクロールしても見る手段がなくなる。
    const { container } = render(
      <OpenTuiSkillsDialog
        config={null}
        onClose={() => {}}
        availableTerminalHeight={15}
      />,
    );
    expect(
      layoutOf(container.querySelector('[data-kind="scrollbox"]')),
    ).toMatchObject({ height: 9 });
  });

  it('keeps the twelve-row skills body when no region budget is known', () => {
    const { container } = render(
      <OpenTuiSkillsDialog config={null} onClose={() => {}} />,
    );
    expect(
      layoutOf(container.querySelector('[data-kind="scrollbox"]')),
    ).toMatchObject({ height: 12 });
  });

  it("clips the theme title's scope message to the one row the chrome charges", () => {
    // Both columns' chrome charge the title as one row plus its margin, but
    // the scope message shares the title row: at width 100 the left column
    // owns 45% of the frame's content less its padding — 39 columns — so an
    // unclipped '(Also modified in Workspace)' wraps the row the window
    // charge paid for into two.
    //
    // 日本語
    // 両カラムの枠計算はタイトルを「1 行 + margin」として数えるが、スコープ表示メッセージは
    // タイトルと同じ行に並ぶ。幅 100 では左カラムは枠の内容幅の 45% からパディングを引いた 39 桁なので、
    // 切り詰めなければ '(Also modified in Workspace)' が折り返し、1 行分として計上した行が 2 行になってしまう。
    // 【補足】user と workspace の両方にテーマ設定があると、このメッセージが表示される。
    const themeSettings = {
      merged: { ui: { theme: 'Dark' } },
      user: { settings: { ui: { theme: 'Dark' } } },
      workspace: { settings: { ui: { theme: 'Dark' } } },
      forScope: () => ({ settings: { ui: { theme: 'Dark' } } }),
    } as unknown as LoadedSettings;
    const { container } = render(
      <OpenTuiThemeDialog
        onSelect={() => {}}
        onHighlight={() => {}}
        settings={themeSettings}
        availableTerminalHeight={24}
      />,
    );
    const message = within(container).getByText(/Also modified in/);
    // The row leaves the message 39 - 15 ('> Select Theme ') = 24 columns.
    // 行のうちメッセージに残るのは 39 - 15（'> Select Theme ' の幅）= 24 桁。
    // 【補足】getCachedStringWidth は全角文字を 2 桁と数える表示幅計算。末尾が … なら切り詰め済み。
    expect(getCachedStringWidth(message.textContent ?? '')).toBeLessThanOrEqual(
      24,
    );
    expect(message.textContent).toMatch(/…$/);
  });

  it('theme list column reclaims the full width when the preview pane cannot paint', () => {
    // Region 12 leaves the columns six rows — below the pane's two-row
    // minimum — so the 55% preview column is skipped; the list column takes
    // the whole frame instead of leaving the pane's share blank.
    //
    // 日本語
    // 領域 12 行ではカラムに 6 行しか残らず、プレビュー欄の最小 2 行を下回るので 55% の
    // プレビューカラムは省略される。その場合、一覧カラムは空白を残さず枠の幅全体を使う。
    const themeSettings = {
      merged: {},
      user: { settings: {} },
      workspace: { settings: {} },
      forScope: () => ({ settings: {} }),
    } as unknown as LoadedSettings;
    const narrow = render(
      <OpenTuiThemeDialog
        onSelect={() => {}}
        onHighlight={() => {}}
        settings={themeSettings}
        availableTerminalHeight={12}
      />,
    );
    const listColumn =
      narrow.container.firstElementChild?.firstElementChild?.firstElementChild;
    expect(layoutOf(listColumn)).toMatchObject({ width: '100%' });
    narrow.unmount();

    // With the pane painted, the 45/55 split stays.
    // プレビュー欄が描ける高さなら 45/55 の分割のまま。
    const tall = render(
      <OpenTuiThemeDialog
        onSelect={() => {}}
        onHighlight={() => {}}
        settings={themeSettings}
        availableTerminalHeight={24}
      />,
    );
    const splitColumn =
      tall.container.firstElementChild?.firstElementChild?.firstElementChild;
    expect(layoutOf(splitColumn)).toMatchObject({ width: '45%' });
  });

  it('charges the theme footer hint the rows it wraps into at a narrow width', () => {
    // At a forty-column terminal the 44-column footer hint wraps to two
    // rows, so the measured chrome is nine, not the flat eight: a
    // twelve-row region pays the scroll arrows and one theme row, where the
    // flat count paid two rows — and the unshrinkable frame grew a row past
    // the region.
    //
    // 日本語
    // 40 桁の端末では 44 桁のフッターヒントが 2 行に折り返すので、測定上の枠行数は固定の 8 ではなく 9。
    // 12 行の領域ではスクロール矢印とテーマ 1 行分しか払えない。固定値で数えていた頃は 2 行分払ってしまい、
    // 縮まない枠が領域から 1 行はみ出していた。
    frameState.width = 40;
    const themeSettings = {
      merged: {},
      user: { settings: {} },
      workspace: { settings: {} },
      forScope: () => ({ settings: {} }),
    } as unknown as LoadedSettings;
    const { container } = render(
      <OpenTuiThemeDialog
        onSelect={() => {}}
        onHighlight={() => {}}
        settings={themeSettings}
        availableTerminalHeight={12}
      />,
    );
    // One numbered theme row paints; the second is beyond the window.
    // 番号付きのテーマ行は 1 行だけ描かれ、2 行目は表示範囲（ウィンドウ）の外。
    expect(within(container).getByText(/^\s*1\.$/)).toBeTruthy();
    expect(within(container).queryByText(/^\s*2\.$/)).toBeNull();
    expect(within(container).getByText(/Tab to configure scope/)).toBeTruthy();
    frameState.width = 100;
  });

  it('clips a theme label to the one row its item charge pays', () => {
    // Each theme row is charged one physical row, so the label clips to the
    // columns the row owns: at a forty-column terminal with the preview pane
    // painted, the column is 32 * 0.45 - 2 = 12, and DialogSelect's row
    // spends 2 on the `›` indicator box and `digits + 2` on the number box,
    // so the label owns 12 - 2 - 4 = 6 of them and a longer name clips
    // instead of wrapping onto a second row. The custom theme is the
    // highlighted (last) row, so the window follows the cursor down to it.
    //
    // 日本語
    // 各テーマ行は物理 1 行として計上されるので、ラベルはその行が持つ桁数で切り詰める。
    // 40 桁の端末でプレビュー欄ありのとき、カラム幅は 32 * 0.45 - 2 = 12。DialogSelect の行は
    // `›` 記号の箱に 2 桁、番号の箱に「桁数 + 2」桁を使うので、ラベルに残るのは 12 - 2 - 4 = 6 桁。
    // それより長い名前は 2 行目へ折り返さず切り詰められる。カスタムテーマが選択中（最後の）行なので、
    // 表示範囲はカーソルを追ってその行まで下がる。
    frameState.width = 40;
    const themeSettings = {
      merged: { ui: { theme: 'a-very-long-custom-theme-name' } },
      user: {
        settings: {
          ui: { customThemes: { 'a-very-long-custom-theme-name': {} } },
        },
      },
      workspace: { settings: {} },
      forScope: () => ({ settings: {} }),
    } as unknown as LoadedSettings;
    const { container } = render(
      <OpenTuiThemeDialog
        onSelect={() => {}}
        onHighlight={() => {}}
        settings={themeSettings}
        availableTerminalHeight={24}
      />,
    );
    expect(within(container).getByText('a-very')).toBeTruthy();
    expect(within(container).queryByText(/a-very-long/)).toBeNull();
    frameState.width = 100;
  });

  // 【補足】1〜6 行の極端に低い領域では、タイトル・パディング（3 行未満なら罫線も）を省いた
  // コンパクト表示にして、本文（'no skills available'）を読める状態に保つことを検証する。
  // it.each は配列の各値で同じテストを繰り返す（%i にその値が入る）。
  it.each([1, 2, 3, 4, 5, 6])(
    'keeps skills readable in a %i-row region by shedding chrome',
    (height) => {
      const { container } = render(
        <OpenTuiSkillsDialog
          config={null}
          onClose={() => {}}
          availableTerminalHeight={height}
        />,
      );
      expect(container.textContent).not.toContain('Skills');
      expect(container.textContent).toContain('no skills available');
      const frame = layoutOf(container.firstElementChild);
      expect(frame).toMatchObject({
        border: height >= 3 ? true : [],
        paddingTop: 0,
        paddingBottom: 0,
      });
      expect(
        layoutOf(container.querySelector('[data-kind="scrollbox"]')),
      ).toMatchObject({ height: height - (height >= 3 ? 2 : 0), marginTop: 0 });
    },
  );

  // 【補足】領域が 5 行 → 15 行に広がったら、タイトル・罫線・パディングを元に戻し、
  // スクロール本文は key の変化により作り直される（同じ DOM 要素ではない）ことを確認する。
  it('restores skills chrome and remounts its sized body after resize', () => {
    const dialog = (height: number) => (
      <OpenTuiSkillsDialog
        config={null}
        onClose={() => {}}
        availableTerminalHeight={height}
      />
    );
    const { container, rerender } = render(dialog(5));
    const before = container.querySelector('[data-kind="scrollbox"]');
    rerender(dialog(15));
    expect(container.textContent).toContain('Skills');
    expect(layoutOf(container.firstElementChild)).toMatchObject({
      border: true,
      paddingTop: 1,
      paddingBottom: 1,
    });
    expect(container.querySelector('[data-kind="scrollbox"]')).not.toBe(before);
    expect(
      layoutOf(container.querySelector('[data-kind="scrollbox"]')),
    ).toMatchObject({ height: 9, marginTop: 1, flexShrink: 1 });
  });
});
