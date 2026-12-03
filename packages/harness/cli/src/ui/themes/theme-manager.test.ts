/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ui/themes/theme-manager.ts のシングルトン themeManager のテスト。
// themeManager は組み込みテーマ・ユーザー定義テーマ（settings の customThemes）・JSON ファイルのテーマを管理し、
// 現在のテーマ（setActiveTheme / getActiveTheme）と、端末背景色を反映した色（getColors / getSemanticColors）を UI に提供する。
// テーマ設定 'auto' の解決（resolveThemeSetting）や、背景とテーマの明暗が食い違う警告（getMismatchedBackgroundType）もここで扱う。
// 【補足】NO_COLOR 環境変数があると色なしテーマ（NoColor）が強制されるため、テスト環境の値の影響を受けないよう最初に消している。
// Patch: Unset NO_COLOR at the very top before any imports
// 修正。
// すべてのインポートより前、ファイルの先頭で NO_COLOR を解除する。
if (process.env['NO_COLOR'] !== undefined) {
  delete process.env['NO_COLOR'];
}

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  themeManager,
  DEFAULT_THEME,
  isAutoThemeSetting,
} from './theme-manager.js';
import { runLogger, type CustomTheme } from '@qwen-code/core';
import type { Theme } from './theme.js';
import { interpolateColor } from './theme.js';
import { DEFAULT_SELECTION_OPACITY } from '../constants.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import type * as osActual from 'node:os';

// 【補足】ファイル読み込み（テーマ JSON）と OS のホームディレクトリをモック化し、実ファイルに依存せずテストする。
// node:os は本物の実装を保ちつつ homedir/platform だけ差し替えている（importOriginal で元のモジュールを取得）。
vi.mock('node:fs');
vi.mock('node:os', async (importOriginal) => {
  const actualOs = await importOriginal<typeof osActual>();
  return {
    ...actualOs,
    homedir: vi.fn(),
    platform: vi.fn(() => 'linux'),
  };
});

// 【補足】core の homedir() も上でモックした os.homedir() を返すようにし、「ホーム配下かどうか」の判定をテストで制御できるようにする。
vi.mock('@qwen-code/core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/core')>();
  return {
    ...actual,
    homedir: () => os.homedir(),
  };
});

// 【補足】検証を通る最小限のカスタムテーマ定義。色は 16 進・Ink 色名の両方を混ぜている。
const validCustomTheme: CustomTheme = {
  type: 'custom',
  name: 'MyCustomTheme',
  Background: '#000000',
  Foreground: '#ffffff',
  LightBlue: '#89BDCD',
  AccentBlue: '#3B82F6',
  AccentPurple: '#8B5CF6',
  AccentCyan: '#06B6D4',
  AccentGreen: '#3CA84B',
  AccentYellow: 'yellow',
  AccentRed: 'red',
  DiffAdded: 'green',
  DiffRemoved: 'red',
  Comment: 'gray',
  Gray: 'gray',
};

describe('ThemeManager', () => {
  beforeEach(() => {
    // 【補足】themeManager はモジュール全体で共有されるシングルトンなので、テストごとに初期状態へ戻す（前のテストの影響を残さない）。
    // Reset themeManager state and inject mocks
    // themeManager の状態をリセットし、モックを注入する。
    themeManager.reinitialize({ fs, homedir: os.homedir });
    themeManager.loadCustomThemes({});
    themeManager.setActiveTheme(DEFAULT_THEME.name);
    themeManager.setTerminalBackground(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】購読者への通知の検証。テーマ変更・背景色変更のたびに revision（getSnapshot の値）が 1 増え、通知時点で新しい色が取得できる。
  // 同じ値の再設定や存在しないテーマの指定では通知しない。購読解除後も通知されない。
  it('notifies subscribers after theme and background colors are invalidated', () => {
    const initialRevision = themeManager.getSnapshot();
    const observed: string[] = [];
    const listener = vi.fn(() => {
      observed.push(themeManager.getSemanticColors().background.primary);
    });
    const unsubscribe = themeManager.subscribe(listener);
    try {
      themeManager.getSemanticColors();
      themeManager.setActiveTheme('Default Light');
      themeManager.setTerminalBackground('#ffffff');
      expect(themeManager.getSnapshot()).toBe(initialRevision + 2);
      expect(listener).toHaveBeenCalledTimes(2);
      expect(observed).toEqual(['#FFFFFF', '#ffffff']);

      themeManager.setActiveTheme('Default Light');
      themeManager.setTerminalBackground('#ffffff');
      expect(themeManager.setActiveTheme('NonExistentTheme')).toBe(false);
      expect(listener).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
    }
    themeManager.setActiveTheme(DEFAULT_THEME.name);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  // 【補足】使用中のカスタムテーマが設定再読込で書き換わった・削除された場合に、色のキャッシュを無効化して通知すること。
  // 削除された場合は既定テーマに戻る。
  it('invalidates an active custom theme when it is replaced or removed', () => {
    themeManager.loadCustomThemes({ MyCustomTheme: validCustomTheme });
    themeManager.setActiveTheme('MyCustomTheme');
    expect(themeManager.getColors().Foreground).toBe('#ffffff');
    const listener = vi.fn();
    const unsubscribe = themeManager.subscribe(listener);
    try {
      themeManager.loadCustomThemes({
        MyCustomTheme: { ...validCustomTheme, Foreground: '#123456' },
      });
      expect(themeManager.getColors().Foreground).toBe('#123456');
      expect(themeManager.getSemanticColors().text.primary).toBe('#123456');
      expect(listener).toHaveBeenCalledOnce();

      themeManager.loadCustomThemes();
      expect(themeManager.getActiveTheme()).toBe(DEFAULT_THEME);
      expect(themeManager.getSemanticColors()).toEqual(DEFAULT_THEME.semanticColors);
      expect(listener).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
    }
  });

  it('does not notify when only inactive custom themes are reloaded', () => {
    const listener = vi.fn();
    const unsubscribe = themeManager.subscribe(listener);
    try {
      themeManager.loadCustomThemes({ MyCustomTheme: validCustomTheme });
      expect(listener).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it('should load valid custom themes', () => {
    themeManager.loadCustomThemes({ MyCustomTheme: validCustomTheme });
    expect(themeManager.getCustomThemeNames()).toContain('MyCustomTheme');
    expect(themeManager.isCustomTheme('MyCustomTheme')).toBe(true);
  });

  it('should set and get the active theme', () => {
    expect(themeManager.getActiveTheme().name).toBe(DEFAULT_THEME.name);
    themeManager.setActiveTheme('Ayu');
    expect(themeManager.getActiveTheme().name).toBe('Ayu');
  });

  it('should set and get a custom active theme', () => {
    themeManager.loadCustomThemes({ MyCustomTheme: validCustomTheme });
    themeManager.setActiveTheme('MyCustomTheme');
    expect(themeManager.getActiveTheme().name).toBe('MyCustomTheme');
  });

  it('should return false when setting a non-existent theme', () => {
    expect(themeManager.setActiveTheme('NonExistentTheme')).toBe(false);
    expect(themeManager.getActiveTheme().name).toBe(DEFAULT_THEME.name);
  });

  it('should list available themes including custom themes', () => {
    themeManager.loadCustomThemes({ MyCustomTheme: validCustomTheme });
    const available = themeManager.getAvailableThemes();
    expect(
      available.some(
        (t: { name: string; isCustom?: boolean }) =>
          t.name === 'MyCustomTheme' && t.isCustom,
      ),
    ).toBe(true);
  });

  it('should get a theme by name', () => {
    expect(themeManager.getTheme('Ayu')).toBeDefined();
    themeManager.loadCustomThemes({ MyCustomTheme: validCustomTheme });
    expect(themeManager.getTheme('MyCustomTheme')).toBeDefined();
  });

  // 【補足】private な activeTheme を unknown 経由のキャストで直接壊し、不正状態でも既定テーマにフォールバックすることを確認する。
  it('should fall back to default theme if active theme is invalid', () => {
    (themeManager as unknown as { activeTheme: unknown }).activeTheme = {
      name: 'NonExistent',
      type: 'custom',
    };
    expect(themeManager.getActiveTheme().name).toBe(DEFAULT_THEME.name);
  });

  it('should return NoColorTheme if NO_COLOR is set', () => {
    const original = process.env['NO_COLOR'];
    process.env['NO_COLOR'] = '1';
    expect(themeManager.getActiveTheme().name).toBe('NoColor');
    if (original === undefined) {
      delete process.env['NO_COLOR'];
    } else {
      process.env['NO_COLOR'] = original;
    }
  });

  // 【補足】テーマ名の代わりにファイルパスを指定してテーマ JSON を読み込む機能のテスト。
  // セキュリティ上、ホームディレクトリ外のファイルは読み込まない（任意パスの読み込みを防ぐ）。
  describe('when loading a theme from a file', () => {
    const mockThemePath = './my-theme.json';
    const mockTheme: CustomTheme = {
      ...validCustomTheme,
      name: 'My File Theme',
    };

    beforeEach(() => {
      vi.mocked(os.homedir).mockReturnValue('/home/user');
      // 【補足】realpathSync（シンボリックリンク解決）はパスをそのまま返すようにして、パス判定を単純化している。
      vi.spyOn(fs, 'realpathSync').mockImplementation((p) => p as string);
    });

    it('should load a theme from a valid file path', () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'readFileSync').mockReturnValue(JSON.stringify(mockTheme));

      const result = themeManager.setActiveTheme('/home/user/my-theme.json');

      expect(result).toBe(true);
      const activeTheme = themeManager.getActiveTheme();
      expect(activeTheme.name).toBe('My File Theme');
      expect(fs.readFileSync).toHaveBeenCalledWith(
        expect.stringContaining('my-theme.json'),
        'utf-8',
      );
    });

    it('should not load a theme if the file does not exist', () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(false);

      const result = themeManager.setActiveTheme(mockThemePath);

      expect(result).toBe(false);
      expect(themeManager.getActiveTheme().name).toBe(DEFAULT_THEME.name);
    });

    it('should not load a theme from a file with invalid JSON', () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'readFileSync').mockReturnValue('invalid json');

      const result = themeManager.setActiveTheme(mockThemePath);

      expect(result).toBe(false);
      expect(themeManager.getActiveTheme().name).toBe(DEFAULT_THEME.name);
    });

    it('should not load a theme from an untrusted file path and log a message', () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'readFileSync').mockReturnValue(JSON.stringify(mockTheme));
      const consoleWarnSpy = vi
        .spyOn(runLogger, 'warn')
        .mockImplementation(() => {});

      const result = themeManager.setActiveTheme('/untrusted/my-theme.json');

      expect(result).toBe(false);
      expect(themeManager.getActiveTheme().name).toBe(DEFAULT_THEME.name);
      expect(consoleWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining('is outside your home directory'),
      );

      consoleWarnSpy.mockRestore();
    });
  });

  // 【補足】端末の実際の背景色（OSC 11 で検出）でテーマの背景色を上書きする機能のテスト。
  // テーマと端末の明暗が一致するときだけ上書きし、関連する派生色（枠線・選択背景など）も再計算する。
  describe('terminalBackground override', () => {
    // 【補足】Qwen Light/Dark で、選択中の項目の色がスラッシュコマンドのアクセント色と揃っていること、
    // 背景検出後は選択背景が「端末背景とアクセント色の混色（不透明度 DEFAULT_SELECTION_OPACITY）」になることを検証する。
    it.each([
      ['Qwen Light', '#FFFFFF', '#8B5CF6'],
      ['Qwen Dark', '#111111', '#CBA6F7'],
    ])(
      'keeps %s selection aligned with slash-command accent before and after background detection',
      (name, background, accent) => {
        themeManager.setActiveTheme(name);
        const initial = themeManager.getSemanticColors();
        expect(initial.text.accent).toBe(accent);
        expect(initial.ui.focus).toBe(accent);
        expect(initial.ui.active).toBe(accent);
        expect(initial.background.focus).toBe(
          themeManager.getActiveTheme().colors.FocusBackground,
        );

        themeManager.setTerminalBackground(background);
        const detected = themeManager.getSemanticColors();
        expect(detected.ui.focus).toBe(detected.text.accent);
        expect(detected.ui.active).toBe(accent);
        expect(detected.background.focus).toBe(
          interpolateColor(background, accent, DEFAULT_SELECTION_OPACITY),
        );
        expect(detected.status.success).toBe(initial.status.success);
      },
    );

    it('should store and retrieve terminal background', () => {
      themeManager.setTerminalBackground('#123456');
      expect(themeManager.getTerminalBackground()).toBe('#123456');
      themeManager.setTerminalBackground(undefined);
      expect(themeManager.getTerminalBackground()).toBeUndefined();
    });

    it('should override background.primary in semantic colors when terminal background is set', () => {
      const color = '#1a1a1a';
      themeManager.setTerminalBackground(color);
      const semanticColors = themeManager.getSemanticColors();
      expect(semanticColors.background.primary).toBe(color);
    });

    it('should override Background in colors when terminal background is set', () => {
      const color = '#1a1a1a';
      themeManager.setTerminalBackground(color);
      const colors = themeManager.getColors();
      expect(colors.Background).toBe(color);
    });

    it('should re-calculate dependent semantic colors when terminal background is set', () => {
      themeManager.setTerminalBackground('#000000');
      const semanticColors = themeManager.getSemanticColors();

      // border.default should be interpolated from background (#000000) and Gray
      // ui.dark should be interpolated from Gray and background (#000000)
      // border.default は背景（#000000）と Gray の間、ui.dark は Gray と背景（#000000）の間で補間されること。
      expect(semanticColors.border.default).toBeDefined();
      expect(semanticColors.ui.dark).toBeDefined();
      expect(semanticColors.border.default).not.toBe(
        DEFAULT_THEME.semanticColors.border.default,
      );
    });

    it('should return original semantic colors when terminal background is NOT set', () => {
      themeManager.setTerminalBackground(undefined);
      const semanticColors = themeManager.getSemanticColors();
      expect(semanticColors).toEqual(DEFAULT_THEME.semanticColors);
    });

    it('should NOT override background when theme is incompatible (Light theme on Dark terminal)', () => {
      themeManager.setActiveTheme('Default Light');
      const darkTerminalBg = '#000000';
      themeManager.setTerminalBackground(darkTerminalBg);

      const semanticColors = themeManager.getSemanticColors();
      expect(semanticColors.background.primary).toBe(
        themeManager.getTheme('Default Light')!.colors.Background,
      );

      const colors = themeManager.getColors();
      expect(colors.Background).toBe(
        themeManager.getTheme('Default Light')!.colors.Background,
      );
    });

    it('should NOT override background when theme is incompatible (Dark theme on Light terminal)', () => {
      themeManager.setActiveTheme('Default');
      const lightTerminalBg = '#FFFFFF';
      themeManager.setTerminalBackground(lightTerminalBg);

      const semanticColors = themeManager.getSemanticColors();
      expect(semanticColors.background.primary).toBe(
        themeManager.getTheme('Default')!.colors.Background,
      );

      const colors = themeManager.getColors();
      expect(colors.Background).toBe(
        themeManager.getTheme('Default')!.colors.Background,
      );
    });

    it('should override background for custom theme when compatible', () => {
      themeManager.loadCustomThemes({
        MyDark: {
          name: 'MyDark',
          type: 'custom',
          Background: '#000000',
          Foreground: '#ffffff',
        },
      });
      themeManager.setActiveTheme('MyDark');

      const darkTerminalBg = '#1a1a1a';
      themeManager.setTerminalBackground(darkTerminalBg);

      const semanticColors = themeManager.getSemanticColors();
      expect(semanticColors.background.primary).toBe(darkTerminalBg);
    });

    it('should NOT override background for custom theme when incompatible', () => {
      themeManager.loadCustomThemes({
        MyLight: {
          name: 'MyLight',
          type: 'custom',
          Background: '#ffffff',
          Foreground: '#000000',
        },
      });
      themeManager.setActiveTheme('MyLight');

      const darkTerminalBg = '#000000';
      themeManager.setTerminalBackground(darkTerminalBg);

      const semanticColors = themeManager.getSemanticColors();
      expect(semanticColors.background.primary).toBe('#ffffff');
    });
  });

  // 【補足】isAutoThemeSetting: 設定値が「背景に合わせて自動選択」を意味するか。未設定も auto 扱い。
  describe('isAutoThemeSetting', () => {
    it('treats an unset theme as auto', () => {
      // Unset has always been resolved from the background at startup and
      // followed at runtime, so folding it into 'auto' preserves behavior.
      // 未設定時は以前から起動時に背景で判定し、実行中も背景に追従していたため、'auto' にまとめても動作は変わらない。
      expect(isAutoThemeSetting(undefined)).toBe(true);
      expect(isAutoThemeSetting('auto')).toBe(true);
      expect(isAutoThemeSetting('Default')).toBe(false);
      expect(isAutoThemeSetting('Dracula')).toBe(false);
    });
  });

  // 【補足】resolveThemeSetting(設定値, 背景色, 明暗の組, 現在のテーマ): 設定値から実際に使うテーマ名を決める。
  // 具体名ならそのまま、auto（または未設定）なら背景の明暗で Default / Default Light（または指定の組）を選ぶ。
  describe('resolveThemeSetting', () => {
    it('passes concrete theme names through untouched', () => {
      expect(
        themeManager.resolveThemeSetting('Dracula', '#ffffff'),
      ).toBe('Dracula');
      // Even when the background disagrees — a pinned theme is never overridden.
      // テーマを明示的に固定した場合は、背景と合わなくても上書きしない。
      expect(
        themeManager.resolveThemeSetting('GitHub Dark', '#ffffff'),
      ).toBe('GitHub Dark');
    });

    it('resolves auto from the background at cold start', () => {
      expect(themeManager.resolveThemeSetting('auto', '#ffffff')).toBe(
        'Default Light',
      );
      expect(themeManager.resolveThemeSetting('auto', '#000000')).toBe(
        DEFAULT_THEME.name,
      );
    });

    it('resolves an unset theme identically to auto', () => {
      expect(themeManager.resolveThemeSetting(undefined, '#ffffff')).toBe(
        'Default Light',
      );
      expect(themeManager.resolveThemeSetting(undefined, '#000000')).toBe(
        DEFAULT_THEME.name,
      );
    });

    it('falls back to the dark default when no background was detected', () => {
      expect(themeManager.resolveThemeSetting('auto', undefined)).toBe(
        DEFAULT_THEME.name,
      );
    });

    it('honours a configured theme pair', () => {
      const pair = { dark: 'Dracula', light: 'GitHub Light' };
      expect(themeManager.resolveThemeSetting('auto', '#000000', pair)).toBe(
        'Dracula',
      );
      expect(themeManager.resolveThemeSetting('auto', '#ffffff', pair)).toBe(
        'GitHub Light',
      );
    });

    it('falls back per-key when a paired theme name is unknown', () => {
      const warnSpy = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
      const pair = { dark: 'No Such Theme', light: 'GitHub Light' };

      expect(themeManager.resolveThemeSetting('auto', '#000000', pair)).toBe(
        DEFAULT_THEME.name,
      );
      // The valid half of the pair still applies.
      // 組のうち有効な側は引き続き適用する。
      expect(themeManager.resolveThemeSetting('auto', '#ffffff', pair)).toBe(
        'GitHub Light',
      );
      expect(warnSpy).toHaveBeenCalled();
      warnSpy.mockRestore();
    });

    // 【補足】ヒステリシス: 現在のテーマが渡された場合、背景が明暗どちらとも言えない輝度帯では切り替えずに現状を保つ（ちらつき防止）。
    it('applies hysteresis when re-resolving against a current theme', () => {
      const dark = DEFAULT_THEME.name;
      const light = 'Default Light';

      // #c0c0c0 is luminance 134.4 — inside the ambiguous band, so hold.
      // #c0c0c0 の輝度 134.4 は判定を保留する区間に入るため、現在の状態を保つ。
      expect(
        themeManager.resolveThemeSetting('auto', '#c0c0c0', undefined, dark),
      ).toBe(dark);
      expect(
        themeManager.resolveThemeSetting('auto', '#c0c0c0', undefined, light),
      ).toBe(light);

      // Outside the band it commits.
      // 区間を外れたら変更を確定する。
      expect(
        themeManager.resolveThemeSetting('auto', '#ffffff', undefined, dark),
      ).toBe(light);
      expect(
        themeManager.resolveThemeSetting('auto', '#000000', undefined, light),
      ).toBe(dark);
    });

    it('holds the current theme when the background becomes unknown', () => {
      expect(
        themeManager.resolveThemeSetting(
          'auto',
          undefined,
          undefined,
          'Default Light',
        ),
      ).toBe('Default Light');
    });
  });

  // 【補足】getMismatchedBackgroundType: テーマと端末背景の明暗が明確に食い違うときだけ背景の種類を返す（警告表示用）。
  // 自動切り替えと同じヒステリシス帯を使い、「警告したのに切り替わらない」状態を避ける。
  describe('getMismatchedBackgroundType', () => {
    const darkTheme = themeManager.getTheme(DEFAULT_THEME.name)!;
    const lightTheme = themeManager.getTheme('Default Light')!;

    it('reports the background type on an unambiguous mismatch', () => {
      expect(
        themeManager.getMismatchedBackgroundType(darkTheme, '#ffffff'),
      ).toBe('light');
      expect(
        themeManager.getMismatchedBackgroundType(lightTheme, '#000000'),
      ).toBe('dark');
    });

    it('reports nothing when the theme already matches', () => {
      expect(
        themeManager.getMismatchedBackgroundType(darkTheme, '#000000'),
      ).toBeUndefined();
      expect(
        themeManager.getMismatchedBackgroundType(lightTheme, '#ffffff'),
      ).toBeUndefined();
    });

    it('stays silent inside the ambiguous band', () => {
      // The bug: the old predicate called #c0c0c0 "light" and warned forever,
      // while auto-switching never acted on it. Warning must imply a fix.
      // 以前は #c0c0c0 を「明るい」と判定し、自動切り替えでは変わらないのに警告を出し続けていた。
      // 警告を出すなら、切り替えによって不一致を解消できる必要がある。
      expect(
        themeManager.getMismatchedBackgroundType(darkTheme, '#c0c0c0'),
      ).toBeUndefined();
      expect(
        themeManager.getMismatchedBackgroundType(lightTheme, '#b8b8b8'),
      ).toBeUndefined();
    });

    it('never flags ansi-typed themes or a missing background', () => {
      // No built-in currently carries type 'ansi' (the "ANSI" theme is typed
      // 'dark', and NoColorTheme only sets 'ansi' on its colors), so the branch
      // is exercised with a stand-in rather than a real theme.
      // 現在、型が 'ansi' の組み込みテーマはない。
      // 「ANSI」テーマの型は 'dark' で、NoColorTheme は色にだけ 'ansi' を設定する。
      // そのため、この分岐は実際のテーマではなく代替のテーマで検証する。
      // 【注意: 実装との差異】上のコメントは「ANSI テーマの型は 'dark'」としているが、現在の builtin/dark/ansi-dark.ts は
      // 型 'ansi' で定義されており、ansi-themes.test.tsx も type が 'ansi' であることを検証している。コメントが古い可能性がある。
      // 【補足】Object.create(プロトタイプ) + Object.assign で darkTheme の複製を作り、type だけ 'ansi' に変えた代替テーマ。
      const ansiTheme = Object.assign(
        Object.create(Object.getPrototypeOf(darkTheme) as object),
        darkTheme,
        { type: 'ansi' },
      ) as Theme;
      expect(
        themeManager.getMismatchedBackgroundType(ansiTheme, '#ffffff'),
      ).toBeUndefined();
      expect(
        themeManager.getMismatchedBackgroundType(darkTheme, undefined),
      ).toBeUndefined();
    });
  });
});
