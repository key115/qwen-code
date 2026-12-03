/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

/**
 * Tests for the restored OpenTUI header banner: it renders the title, model and
 * directory, and suppresses itself in screen-reader mode or when `ui.hideBanner`
 * is set — the same conditions the ink AppHeader honours.
 *
 * 日本語
 * 復元された OpenTUI のヘッダーバナーのテスト。タイトル・モデル名・ディレクトリを表示し、
 * スクリーンリーダーモード時や `ui.hideBanner` 設定時には表示しないこと（ink 版 AppHeader と
 * 同じ条件）を確認する。
 */

// 【補足】このファイルの役割: opentui-header.tsx の OpenTuiBanner（起動時に出る「>_ Qwen Code」
// ロゴと情報パネル）のテスト。前半はパネルの文言（認証方式・サブスクリプションプラン・モデル名・
// バージョン・非表示条件）、後半はロゴ（wordmark）のグラデーション色が ink 版と一致するかを検証する。
// OpenTUI の box/text を div/span に置き換え、色属性（fg/bg/borderColor）を data-* 属性として
// DOM に残して検査できるようにしている。

import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';

// theme.ts builds a SyntaxStyle at module scope, which needs the OpenTUI
// native FFI — unavailable in the test runtime. Stub the graphics surface.
// theme.ts はモジュール読み込み時に SyntaxStyle を作るが、それには OpenTUI のネイティブ FFI が
// 必要で、テスト実行環境では使えない。そのため描画まわりの API をスタブ化する。
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));

// 【補足】OpenTUI の JSX ランタイムの代用品と、useTerminalDimensions() が返す端末サイズ。
// vi.hoisted() で定義しているので、巻き上げられた vi.mock() ファクトリから参照できる。
const mocks = vi.hoisted(() => {
  const state = { dimensions: { width: 110, height: 40 } };
  async function buildJsxRuntime() {
    const React = await import('react');
    const jsx = (
      type: unknown,
      props: { children?: unknown; key?: React.Key } | null,
      key?: React.Key,
    ) => {
      const config = key === undefined ? props : { ...props, key };
      const children = (config?.children ?? null) as React.ReactNode;
      if (type === 'box' || type === 'text') {
        // jsdom drops unknown props, so the colour-bearing opentui attributes
        // are surfaced as data-* for assertions to pin.
        // jsdom は未知の属性を捨てるので、色を持つ OpenTUI の属性を data-* として出し、
        // テストのアサーションで確認できるようにする。
        const dom: Record<string, unknown> = key === undefined ? {} : { key };
        const source = (config ?? {}) as Record<string, unknown>;
        for (const name of ['fg', 'bg', 'borderColor', 'attributes']) {
          if (source[name] !== undefined) dom[`data-${name}`] = source[name];
        }
        return React.createElement(
          type === 'box' ? 'div' : 'span',
          dom,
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
  }
  return { state, buildJsxRuntime };
});

vi.mock('@opentui/react', () => ({
  useTerminalDimensions: () => mocks.state.dimensions,
}));
vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());

import type { Config } from '@qwen-code/qwen-code-core';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import type { LoadedSettings } from '../../config/settings.js';
import { OpenTuiBanner } from './opentui-header.js';
import { getActiveOpenTuiTheme, getOpenTuiTheme } from './theme-parity.js';
import { C, applyOpenTuiTheme, applyThemeMode } from './theme.js';

/** Per-wordmark-row foregrounds, in column order. （ロゴの各行について、列順に並べた文字色の配列） */
// 【補足】枠線色を持つ情報パネルの親要素の最初の子がロゴ。その各行・各セルの data-fg を取り出し、
// 2 次元配列 [行][列] = 色 にする。グラデーションのテストで使う。
function logoRows(container: HTMLElement): Array<Array<string | null>> {
  const panel = container.querySelector('[data-bordercolor]');
  const logo = panel?.parentElement?.children[0];
  return (
    [...(logo?.children ?? [])]
      .map((row) =>
        [...row.children].map((cell) => cell.getAttribute('data-fg')),
      )
      // The bundled logo string ends with a newline, which leaves one empty row.
      // 同梱のロゴ文字列は改行で終わるため空行が 1 つできる。それを除外する。
      .filter((row) => row.length > 0)
  );
}

// 【補足】バナーが参照する Config のメソッドだけを持つ偽オブジェクトと、ui 設定だけを差し替えられる
// 偽 LoadedSettings。どちらも型チェックを通すため `as unknown as` でキャストしている。
function fakeConfig(overrides: Partial<Config> = {}): Config {
  return {
    getSubscriptionPlan: () => undefined,
    getScreenReader: () => false,
    getCliVersion: () => '9.9.9-test',
    getContentGeneratorConfig: () => ({ contextWindowSize: 1_000_000 }),
    getModelDisplayName: () => 'qwen3-coder-plus',
    getTargetDir: () => '/home/user/projects/qwen-code',
    ...overrides,
  } as unknown as Config;
}

function fakeSettings(ui: Record<string, unknown> = {}): LoadedSettings {
  return {
    merged: { ui },
    isTrusted: true,
    system: { settings: {} },
    workspace: { settings: {} },
    user: { settings: {} },
    systemDefaults: { settings: {} },
  } as unknown as LoadedSettings;
}

describe('OpenTuiBanner', () => {
  it('renders the title, model and project directory', () => {
    const { container } = render(
      <OpenTuiBanner config={fakeConfig()} settings={fakeSettings()} />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('>_ Qwen Code');
    expect(text).toContain('qwen3-coder-plus');
    expect(text).toContain('qwen-code');
  });

  // 【補足】バナーは一度描画したら終わりではなく、/auth や /model で認証方式・モデル・プランが
  // 変わった後の再描画で最新値を表示し直す必要がある。クロージャの変数（authType/model/plan）を
  // 書き換えて rerender し、表示が追従すること、ログアウト（authType=undefined）でプラン表示が消えることを確認。
  it('refreshes live subscription identity and model, and hides the plan after logout', () => {
    let authType: AuthType | undefined = AuthType.USE_OPENAI;
    let model = 'previous-model';
    let plan: 'plus' | 'pro' | undefined;
    const config = fakeConfig({
      getContentGeneratorConfig: () => ({ authType, model }),
      getModelDisplayName: () => model,
      getSubscriptionPlan: () => plan,
    });
    const settings = fakeSettings();
    const ui = render(<OpenTuiBanner config={config} settings={settings} />);
    expect(ui.container.textContent).toContain('API Key | previous-model');
    authType = AuthType.QWEN_SUBSCRIPTION;
    model = 'qwen3.8-max';
    plan = 'pro';
    ui.rerender(<OpenTuiBanner config={config} settings={settings} />);
    expect(ui.container.textContent).toContain(
      'Qwen Pro | [Qwen Subscription] qwen3.8-max',
    );
    expect(ui.container.textContent).not.toContain('previous-model');
    plan = 'plus';
    ui.rerender(<OpenTuiBanner config={config} settings={settings} />);
    expect(ui.container.textContent).toContain(
      'Qwen Plus | [Qwen Subscription] qwen3.8-max',
    );
    expect(ui.container.textContent).not.toContain('Qwen Pro');
    model = 'next-model';
    ui.rerender(<OpenTuiBanner config={config} settings={settings} />);
    expect(ui.container.textContent).toContain(
      '[Qwen Subscription] next-model',
    );
    authType = undefined;
    ui.rerender(<OpenTuiBanner config={config} settings={settings} />);
    expect(ui.container.textContent).not.toContain('Qwen Plus');
    expect(ui.container.textContent).not.toContain('[Qwen Subscription]');
    ui.unmount();
  });

  // 【補足】プランが未取得（undefined）のときに Pro/Plus を勝手に表示しないことを確認。
  it('shows the subscription provider without inventing an unknown plan', () => {
    const ui = render(
      <OpenTuiBanner
        config={fakeConfig({
          getContentGeneratorConfig: () => ({
            authType: AuthType.QWEN_SUBSCRIPTION,
            model: 'qwen3.8-max',
          }),
          getModelDisplayName: () => 'qwen3.8-max',
        })}
        settings={fakeSettings()}
      />,
    );
    expect(ui.container.textContent).toContain(
      '[Qwen Subscription] qwen3.8-max',
    );
    expect(ui.container.textContent).not.toContain('Qwen Pro');
    expect(ui.container.textContent).not.toContain('Qwen Plus');
    ui.unmount();
  });

  // 【補足】パネルの行構成を確認する。行 0 = タイトル、行 1 = カスタムサブタイトル（ある場合）または
  // 既定の空白行、その次 = 「プラン | [プロバイダー] モデル」。/usage の案内ヒントは出さない。
  it.each([undefined, 'Custom subtitle'])(
    'omits the subscription usage tip and only the default spacer (%s)',
    (customBannerSubtitle) => {
      const config = fakeConfig({
        getContentGeneratorConfig: () => ({
          authType: AuthType.QWEN_SUBSCRIPTION,
          model: 'qwen3.8-max',
        }),
        getModelDisplayName: () => 'qwen3.8-max',
        getSubscriptionPlan: () => 'pro',
      });
      const ui = render(
        <OpenTuiBanner
          config={config}
          settings={fakeSettings({ customBannerSubtitle })}
        />,
      );
      expect(ui.container.textContent).not.toContain(
        'Tip: Run /usage to see your plan usage.',
      );
      const rows = [
        ...ui.container.querySelector('[data-bordercolor]')!.children,
      ].map((element) => element.textContent);
      expect(rows[0]).toContain('>_ Qwen Code');
      expect(rows[customBannerSubtitle ? 2 : 1]).toContain(
        'Qwen Pro | [Qwen Subscription]',
      );
      if (customBannerSubtitle) expect(rows[1]).toBe(customBannerSubtitle);
      ui.unmount();
    },
  );

  it.each([
    { hideTips: true, screenReader: false },
    { hideTips: false, screenReader: true },
  ])(
    'respects subscription tip visibility (%j)',
    ({ hideTips, screenReader }) => {
      const config = fakeConfig({
        getContentGeneratorConfig: () => ({
          authType: AuthType.QWEN_SUBSCRIPTION,
          model: 'qwen3.8-max',
        }),
        getScreenReader: () => screenReader,
      });
      const ui = render(
        <OpenTuiBanner config={config} settings={fakeSettings({ hideTips })} />,
      );
      expect(ui.container.textContent).not.toContain(
        'Tip: Run /usage to see your plan usage.',
      );
      ui.unmount();
    },
  );

  it('keeps the default spacer and no subscription usage tip for other providers', () => {
    const ui = render(
      <OpenTuiBanner config={fakeConfig()} settings={fakeSettings()} />,
    );
    const rows = [
      ...ui.container.querySelector('[data-bordercolor]')!.children,
    ];
    expect(rows[1].textContent).toBe(' ');
    expect(ui.container.textContent).not.toContain(
      'Tip: Run /usage to see your plan usage.',
    );
    ui.unmount();
  });

  // 【補足】ここから下は、情報パネルの枠線色・バージョン表記（semver なら v を付ける、取得できなければ
  // 'unknown'）・非表示条件（ui.hideBanner、スクリーンリーダーモード）の確認。
  it('outlines the info panel with the palette’s default border colour', () => {
    const { container } = render(
      <OpenTuiBanner config={fakeConfig()} settings={fakeSettings()} />,
    );
    const panel = container.querySelector('[data-bordercolor]');
    expect(panel).not.toBeNull();
    expect(panel?.getAttribute('data-bordercolor')).toBe(C.borderDefault);
  });

  it('renders the version reported by the config with a v prefix', () => {
    const { container } = render(
      <OpenTuiBanner config={fakeConfig()} settings={fakeSettings()} />,
    );
    expect(container.textContent).toContain('(v9.9.9-test)');
  });

  it('shows a non-semver version as-is instead of prefixing it', () => {
    const { container } = render(
      <OpenTuiBanner
        config={fakeConfig({
          getCliVersion: () => 'nightly',
        } as Partial<Config>)}
        settings={fakeSettings()}
      />,
    );
    expect(container.textContent).toContain('(nightly)');
  });

  it('falls back to unknown rather than an empty label', () => {
    const { container } = render(
      <OpenTuiBanner
        config={fakeConfig({
          getCliVersion: () => undefined,
        } as Partial<Config>)}
        settings={fakeSettings()}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('(unknown)');
    expect(text).not.toContain('()');
  });

  it('suppresses the banner when ui.hideBanner is set', () => {
    const { container } = render(
      <OpenTuiBanner
        config={fakeConfig()}
        settings={fakeSettings({ hideBanner: true })}
      />,
    );
    expect(container.textContent).toBe('');
  });

  it('suppresses the banner in screen-reader mode', () => {
    const { container } = render(
      <OpenTuiBanner
        config={fakeConfig({ getScreenReader: () => true } as Partial<Config>)}
        settings={fakeSettings()}
      />,
    );
    expect(container.textContent).toBe('');
  });
});

/**
 * Expected foregrounds read off the ink truecolor capture of this frame
 * (s01-boot-banner/ink/boot.styled.txt), where the wordmark is 36,37,37,37,37,37
 * columns wide and `ink-gradient` samples a fresh ramp per laid-out line.
 *
 * 日本語
 * 期待する文字色は、このフレームの ink 版トゥルーカラー出力のキャプチャ
 * （s01-boot-banner/ink/boot.styled.txt）から読み取った値。そこではロゴの各行が
 * 36,37,37,37,37,37 列の幅で、`ink-gradient` はレイアウトされた行ごとに新しく
 * グラデーション（ramp）を計算し直している。
 *
 * 【補足】つまり「行ごとに独立したグラデーション」を OpenTUI 版でも再現できているかを、
 * 具体的な 16 進カラーコードで確認するテスト群。
 */
describe('wordmark gradient', () => {
  it('samples each line on its own ramp, as ink’s per-line Transform does', () => {
    const { container } = render(
      <OpenTuiBanner config={fakeConfig()} settings={fakeSettings()} />,
    );
    const rows = logoRows(container);
    expect(rows.map((row) => row.length)).toEqual([36, 37, 37, 37, 37, 37]);

    // The 36-column line rebalances its two segments to 17/18, so its middle
    // stop lands at index 17; the 37-column lines balance to 18/18 and land at
    // 18. Index 1 therefore differs between the two — a single shared ramp
    // cannot produce both.
    // 36 列の行は 2 つの区間を 17/18 に配分し直すので中間色はインデックス 17 に来る。
    // 37 列の行は 18/18 に配分され、インデックス 18 に来る。そのためインデックス 1 の色も
    // 両者で異なり、全行で 1 本のグラデーションを共有する実装ではこの両方を満たせない。
    expect(rows[0]!.slice(0, 4)).toEqual([
      '#4796e4',
      '#4b94e3',
      '#4e93e1',
      '#5291e0',
    ]);
    expect(rows[0]![17]).toBe('#847ace');
    expect(rows[1]!.slice(0, 4)).toEqual([
      '#4796e4',
      '#4a94e3',
      '#4e93e2',
      '#5191e0',
    ]);
    expect(rows[1]![18]).toBe('#847ace');
  });

  it('reaches the last stop on every line, including the shorter first one', () => {
    const { container } = render(
      <OpenTuiBanner config={fakeConfig()} settings={fakeSettings()} />,
    );
    for (const row of logoRows(container)) {
      expect(row.at(-1)).toBe('#c3677f');
    }
  });

  // 【補足】テーマ（ここでは Dracula）を適用するとグラデーション色もそのテーマのものになることを確認。
  // テーマはモジュール全体の状態なので、finally で必ず dark に戻して他のテストへ影響させない。
  it('follows the active theme’s own ramp', () => {
    applyOpenTuiTheme(getOpenTuiTheme('Dracula')!);
    try {
      const { container } = render(
        <OpenTuiBanner config={fakeConfig()} settings={fakeSettings()} />,
      );
      for (const row of logoRows(container)) {
        expect(row[0]).toBe('#ff79c6');
        expect(row.at(-1)).toBe('#8be9fd');
      }
    } finally {
      applyThemeMode('dark');
    }
  });

  it('repaints a mounted banner when the theme changes', () => {
    // `/theme` mutates this LoadedSettings in place and leaves the Config
    // alone, so no other memo dep changes identity under a live banner.
    // `/theme` コマンドはこの LoadedSettings をその場で書き換え、Config には触れない。そのため
    // 表示中のバナーでは、メモ化（useMemo）の他の依存値の参照が変わらない。
    // 【補足】つまり props が同じオブジェクトのままでも、テーマ変更で再計算されることを確認している。
    const config = fakeConfig();
    const settings = fakeSettings();
    const { container, rerender } = render(
      <OpenTuiBanner config={config} settings={settings} />,
    );
    expect(logoRows(container)[0]![0]).toBe('#4796e4');

    applyOpenTuiTheme(getOpenTuiTheme('Dracula')!);
    try {
      rerender(<OpenTuiBanner config={config} settings={settings} />);
      expect(logoRows(container)[0]![0]).toBe('#ff79c6');
    } finally {
      applyThemeMode('dark');
    }
  });

  // 【補足】NO_COLOR 環境変数（色出力を無効にする慣習的な設定）があるとテーマに使えるグラデーションが無く、
  // ロゴは色なし（data-fg が null）になることを確認。環境変数は finally で元の値に戻す。
  it('leaves the logo uncolored when the theme has no usable ramp', () => {
    const previous = process.env['NO_COLOR'];
    process.env['NO_COLOR'] = '1';
    applyOpenTuiTheme(getActiveOpenTuiTheme());
    try {
      const { container } = render(
        <OpenTuiBanner config={fakeConfig()} settings={fakeSettings()} />,
      );
      const rows = logoRows(container);
      expect(rows).toHaveLength(6);
      for (const row of rows) {
        for (const cell of row) {
          expect(cell).toBeNull();
        }
      }
    } finally {
      if (previous === undefined) delete process.env['NO_COLOR'];
      else process.env['NO_COLOR'] = previous;
      applyThemeMode('dark');
    }
  });
});
