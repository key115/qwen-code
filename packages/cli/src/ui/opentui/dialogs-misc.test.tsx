/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Verifies the disabled-skipping radio navigation used by the editor dialog
 * (ink BaseSelectionList parity): arrows clamp at the edges and walk past
 * disabled entries.
 *
 * 日本語
 * エディター選択ダイアログで使う「無効項目を飛ばすラジオ選択の移動」（Ink の
 * BaseSelectionList と同じ挙動）を検証する: 矢印キーは端で止まり、無効な項目は通り過ぎる。
 * 【注意: 実装との差異】このファイルの実際のテスト対象は Shell 枠・readHooksEnabled・
 * /diff と /subagents の行数計算で、エディターのナビゲーションは
 * dialogs-misc.editor.test.tsx 側でテストされている（説明文が古いまま残っている）。
 */

// 【補足】このファイルの役割: ./dialogs-misc.tsx の雑多なダイアログ群のうち、
// - Shell（全ダイアログ共通の枠: 角丸罫線・太字タイトル・縮む/縮まない設定）
// - readHooksEnabled（フック機能の有効/無効判定）
// - OpenTuiDiffDialog（/diff）、OpenTuiSubagentListDialog（/subagents）の
//   「端末の高さに合わせたスクロール領域の高さ計算」とサンドボックス時の挙動
// を検証する。OpenTUI の JSX（<box>/<text>/<scrollbox>）を React DOM の div/span に
// 置き換えて jsdom 上で描画し、実端末なしで props（高さ等）を観察できるようにしている。

// @vitest-environment jsdom

import { beforeEach, describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';
import { execFile } from 'node:child_process';
import type { Config } from '@qwen-code/qwen-code-core';

// 【補足】/diff ダイアログは git を子プロセスで起動する。execFile をモック関数に差し替え、
// 実際に git を実行しないこと・サンドボックス時に呼ばれないことを検証できるようにする。
// importOriginal で本物のモジュールを取り込み、execFile だけ上書きする（部分モック）。
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const execFile = vi.fn();
  return { ...actual, default: { ...actual, execFile }, execFile };
});
// 【補足】vi.hoisted で作った値は vi.mock のファクトリ（import より先に実行される）からも参照できる。
// テストごとに端末幅を変えるための可変状態。
const miscState = vi.hoisted(() => ({ width: 100 }));
// 【補足】OpenTUI の React フック類をスタブ化。キー入力は使わず、端末サイズだけ miscState から返す。
vi.mock('@opentui/react', () => ({
  useRenderer: () => ({
    addInputHandler: vi.fn(),
    removeInputHandler: vi.fn(),
  }),
  useKeyboard: vi.fn(),
  useTerminalDimensions: () => ({ width: miscState.width, height: 40 }),
}));
// 【補足】OpenTUI 用の JSX ランタイムの代替を作る。コンパイル後の JSX は jsx(type, props) 呼び出しに
// なるので、それを差し替えて 'box' → div、'text' → span に変換し、jsdom で描画可能にする。
// 'scrollbox' だけは、高さなどのプリミティブな props を JSON にして data-scrollbox 属性に残し、
// テストから「実レンダラーが受け取るはずの高さ」を読めるようにしている。
const buildJsxRuntime = vi.hoisted(() => async () => {
  const React = await import('react');
  const Box = ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children);
  const Text = ({ children }: { children?: React.ReactNode }) =>
    React.createElement('span', null, children);
  const jsx = (
    type: unknown,
    props: Record<string, unknown> | null,
    key?: React.Key,
  ) => {
    if (type === 'scrollbox') {
      // Keep the sizing primitives as an attribute so the windowing tests can
      // read the height the real renderer would receive.
      // サイズ関連の値を属性として残し、ウィンドウ計算のテストが
      // 実レンダラーに渡るはずの高さを読めるようにする。
      const captured = JSON.stringify(
        Object.fromEntries(
          Object.entries(props ?? {}).filter(
            ([k, v]) =>
              k !== 'children' &&
              (typeof v === 'string' ||
                typeof v === 'number' ||
                typeof v === 'boolean'),
          ),
        ),
      );
      return React.createElement(
        'div',
        { ...(key === undefined ? {} : { key }), 'data-scrollbox': captured },
        props?.['children'] as React.ReactNode,
      );
    }
    return React.createElement(
      type === 'box'
        ? Box
        : type === 'text'
          ? Text
          : (type as React.ElementType),
      { ...props, key },
      props?.['children'] as React.ReactNode,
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

import {
  readHooksEnabled,
  Shell,
  OpenTuiDiffDialog,
  OpenTuiSubagentListDialog,
} from './dialogs-misc.js';
import { C } from './theme.js';
import type { LoadedSettings } from '../../config/settings.js';

beforeEach(() => {
  miscState.width = 100;
});

// 【補足】Shell は関数として直接呼び、返ってきた React 要素の props を調べている（描画はしない）。
// attributes=1 は OpenTUI のテキスト属性ビットで太字（bold）を表す。
describe('Shell (ink dialog chrome)', () => {
  it('frames with a rounded border.default outline and a bold primary title', () => {
    const frame = Shell({ title: 'Resume Session' }) as unknown as {
      props: Record<string, unknown> & { children: unknown[] };
    };
    expect(frame.props['borderStyle']).toBe('rounded');
    expect(frame.props['borderColor']).toBe(C.borderDefault);
    const title = frame.props.children[0] as { props: Record<string, unknown> };
    expect(title.props['fg']).toBe(C.text);
    expect(title.props['attributes']).toBe(1);
  });

  it('opens flush with the region and stays unshrinkable for the clip', () => {
    // The rule the sibling frames (arena, memory, statusline, stats/skills)
    // already follow, measured on the real renderer: a shrinkable frame lets
    // a short region take the deficit out of the body's only unsized child,
    // dropping text rows from the middle of the body while the keys keep
    // committing them; an unshrinkable frame keeps its rows contiguous and
    // lets the region's clip cut the tail. The clip cuts child text but not
    // the frame's own border strokes, so the sized bodies (/diff, /subagents)
    // window their height from the region budget instead of relying on it.
    //
    // 日本語
    // 兄弟の枠（arena、memory、statusline、stats/skills）が既に従っているルールで、実レンダラーで
    // 測定済み: 縮む枠だと、低い領域では本文中の唯一サイズ未指定の子から不足分が差し引かれ、
    // 本文の途中からテキスト行が消える（キー操作ではその行が選択され続ける）。縮まない枠なら行は
    // 連続したまま、領域のクリップが末尾を切る。クリップは子のテキストは切るが枠自身の罫線は
    // 切らないため、高さを持つ本文（/diff、/subagents）はクリップに頼らず領域の行予算から高さを決める。
    const frame = Shell({ title: 'Diff' }) as unknown as {
      props: Record<string, unknown>;
    };
    expect(frame.props['marginTop']).toBeUndefined();
    expect(frame.props['flexShrink']).toBe(0);
  });

  it('lets a static body shed its blank rows instead of clipping the border', () => {
    // /auth measured the difference at the default 80x24: unshrinkable, its
    // frame is one row taller than the region and the clip takes the bottom
    // border; shrinkable, it sheds a blank row like ink and closes cleanly.
    // Only static bodies opt in — a list-carrying frame would let the region
    // squeeze text rows to zero mid-list.
    //
    // 日本語
    // /auth で既定の 80x24 端末で差を測定した: 縮まない場合は枠が領域より 1 行高くなり、
    // クリップで下罫線が切れる。縮む場合は ink と同様に空白行を 1 行削ってきれいに閉じる。
    // これを有効にするのは静的な本文だけ。一覧を持つ枠で有効にすると、領域が一覧の途中の
    // テキスト行を 0 行まで押し潰してしまう。
    const frame = Shell({ title: 'Auth', shrinkable: true }) as unknown as {
      props: Record<string, unknown>;
    };
    expect(frame.props['flexShrink']).toBe(1);
  });
});

// 【補足】LoadedSettings のうち merged（全スコープを統合した設定値）だけを持つ最小の偽物を作る。
// `as unknown as T` は型チェックを意図的に迂回する二段キャスト（テスト用の手抜きオブジェクトに使う）。
const settingsWith = (merged: Record<string, unknown>): LoadedSettings =>
  ({ merged }) as unknown as LoadedSettings;

// 【補足】/hooks ダイアログに出す「フック有効/無効」の判定を検証する。
// Config（実行時の状態）に getDisableAllHooks があればそれを優先する。そちらは bare/safe モードで
// 強制的に無効化された状態も反映しているため、設定ファイルの値だけ見ると誤表示になる。
describe('readHooksEnabled (the real disableAllHooks switch)', () => {
  it('reads the top-level setting; default is enabled', () => {
    expect(readHooksEnabled(undefined, settingsWith({}))).toBe(true);
    expect(
      readHooksEnabled(undefined, settingsWith({ disableAllHooks: true })),
    ).toBe(false);
    expect(
      readHooksEnabled(undefined, settingsWith({ disableAllHooks: false })),
    ).toBe(true);
  });

  it('prefers the runtime gate (includes bare/safe modes)', () => {
    expect(
      readHooksEnabled(
        { getDisableAllHooks: () => false },
        settingsWith({ disableAllHooks: true }),
      ),
    ).toBe(true);
    expect(
      readHooksEnabled(
        { getDisableAllHooks: () => true },
        settingsWith({ disableAllHooks: false }),
      ),
    ).toBe(false);
  });
});

// 【補足】ツールサンドボックス（シェル実行が隔離されている状態）では、ダイアログから直接
// git を起動するとサンドボックスを迂回してしまうため、起動前に拒否して案内文を出すことを確認する。
describe('OpenTuiDiffDialog sandbox', () => {
  it('refuses a direct diff mount before spawning Git', () => {
    const config = {
      getShellExecutionSandbox: () => ({ network: 'closed' }),
    } as unknown as Config;
    const { container } = render(
      <OpenTuiDiffDialog
        config={config}
        settings={settingsWith({})}
        onClose={() => {}}
      />,
    );
    expect(container.textContent).toContain(
      'Diff preview unavailable in tool sandbox',
    );
    expect(execFile).not.toHaveBeenCalled();
  });
});

/** The scrollbox's declared geometry, captured by the jsx mock. （jsx モックが記録した scrollbox の宣言上の寸法） */
function scrollboxOf(container: HTMLElement): Record<string, unknown> {
  const node = container.querySelector('[data-scrollbox]');
  expect(node, 'no scrollbox rendered').not.toBeNull();
  return JSON.parse(node!.getAttribute('data-scrollbox') ?? '{}') as Record<
    string,
    unknown
  >;
}

describe('sized bodies window from the region budget', () => {
  // The Shell frame pays six rows above a sized body (border and padding 4,
  // title 1, the body's margin 1), so the body's cap is the region minus six:
  // the unshrinkable frame's natural height then never exceeds the region,
  // and its title row and bottom border both survive at the boundary.
  //
  // 日本語
  // Shell 枠は高さ指定のある本文の上に 6 行を使う（罫線とパディングで 4、タイトル 1、
  // 本文の margin 1）。よって本文の上限は「領域の行数 − 6」。こうすれば縮まない枠の自然な高さが
  // 領域を超えず、境界ちょうどでもタイトル行と下罫線の両方が残る。
  // 【補足】例: 領域 17 行 → 本文 11 行。領域が十分なら本文は既定上限（/diff は 14 行）で止まる。
  it('windows the /diff scrollbox so the frame fits a seventeen-row region', () => {
    const config = {
      getShellExecutionSandbox: () => undefined,
    } as unknown as Config;
    const { container } = render(
      <OpenTuiDiffDialog
        config={config}
        settings={settingsWith({})}
        onClose={() => {}}
        availableTerminalHeight={17}
      />,
    );
    expect(scrollboxOf(container)).toMatchObject({ height: 11, marginTop: 1 });
  });

  it('keeps the /diff body at its natural height while the region pays for it', () => {
    const config = {
      getShellExecutionSandbox: () => undefined,
    } as unknown as Config;
    const { container } = render(
      <OpenTuiDiffDialog
        config={config}
        settings={settingsWith({})}
        onClose={() => {}}
        availableTerminalHeight={40}
      />,
    );
    expect(scrollboxOf(container)['height']).toBe(14);
  });

  it('charges the Shell title the rows it wraps into at a narrow width', () => {
    // An eleven-column terminal gives the shell a three-column content
    // width, so even the four-column 'Diff' title wraps to two rows: the
    // measured chrome is seven, not the flat six, and the scrollbox windows
    // one row shorter instead of the frame growing past the region.
    //
    // 日本語
    // 11 桁幅の端末では Shell の内容幅が 3 桁しかなく、4 文字の 'Diff' タイトルでさえ 2 行に折り返す。
    // 測定上の枠行数は固定の 6 ではなく 7 になり、枠が領域からはみ出す代わりに scrollbox が 1 行短くなる。
    miscState.width = 11;
    const config = {
      getShellExecutionSandbox: () => undefined,
    } as unknown as Config;
    const { container } = render(
      <OpenTuiDiffDialog
        config={config}
        settings={settingsWith({})}
        onClose={() => {}}
        availableTerminalHeight={17}
      />,
    );
    expect(scrollboxOf(container)).toMatchObject({ height: 10, marginTop: 1 });
    miscState.width = 100;
  });

  it('windows the /subagents scrollbox the same way', () => {
    const { container } = render(
      <OpenTuiSubagentListDialog
        settings={settingsWith({})}
        onClose={() => {}}
        availableTerminalHeight={15}
      />,
    );
    expect(scrollboxOf(container)).toMatchObject({ height: 9, marginTop: 1 });
  });
});

// 【補足】極端に低い領域（1〜6 行）でも本文がスクロール可能なまま残ることを検証する。
// この場合はコンパクト表示になり、タイトルとパディングを省く（だからタイトル文字列が出ない）。
// 3 行以上なら上下罫線の 2 行を残し、それ未満では罫線も消して全行を本文に使う。
// また領域の高さが変わったら本文を作り直す（key が変わり別の scrollbox 要素になる）ことも確認する。
// 作り直さないとスクロール位置や高さが古いまま残る【推測】。
describe('read-only sized bodies on very short terminals', () => {
  for (const [name, Dialog] of [
    ['diff', OpenTuiDiffDialog],
    ['subagents', OpenTuiSubagentListDialog],
  ] as const) {
    it.each([1, 2, 3, 4, 5, 6])(
      `keeps ${name} scrollable in a %i-row region`,
      (height) => {
        const { container } = render(
          <Dialog
            settings={settingsWith({})}
            onClose={() => {}}
            availableTerminalHeight={height}
          />,
        );
        expect(scrollboxOf(container)).toMatchObject({
          height: height - (height >= 3 ? 2 : 0),
          marginTop: 0,
          flexShrink: 1,
        });
        expect(container.textContent).not.toContain(
          name === 'diff' ? 'Diff' : 'Subagents',
        );
      },
    );

    it(`remounts the ${name} sized body when its region changes`, () => {
      const dialog = (height: number) => (
        <Dialog
          settings={settingsWith({})}
          onClose={() => {}}
          availableTerminalHeight={height}
        />
      );
      const { container, rerender } = render(dialog(15));
      const before = container.querySelector('[data-scrollbox]');
      rerender(dialog(12));
      expect(container.querySelector('[data-scrollbox]')).not.toBe(before);
      expect(scrollboxOf(container)).toMatchObject({
        height: 6,
        flexShrink: 1,
      });
      rerender(dialog(3));
      expect(scrollboxOf(container)).toMatchObject({ height: 1, marginTop: 0 });
    });
  }
});
