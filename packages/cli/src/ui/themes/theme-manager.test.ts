/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// Patch: Unset NO_COLOR at the very top before any imports
//
// 日本語
// 修正。すべてのインポートより前、ファイルの先頭で NO_COLOR を解除する。
// 【補足】このファイルの役割: theme-manager.ts のシングルトン themeManager（テーマの登録・切り替え・
// 自動判定・ファイルからのカスタムテーマ読み込みを担う）の単体テスト。
// NO_COLOR 環境変数があると getActiveTheme() が常に 'NoColor' テーマを返すため、
// CI 環境などで NO_COLOR が設定されていてもテストが成立するよう最初に消している。
// fs / os / 端末テーマ検出モジュールはモックに置き換え、実ファイルや実端末に依存しないようにする。
if (process.env['NO_COLOR'] !== undefined) {
  delete process.env['NO_COLOR'];
}

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  themeManager,
  DEFAULT_THEME,
  AUTO_THEME_NAME,
} from './theme-manager.js';
import type { CustomTheme } from './theme.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import type * as osActual from 'node:os';
import * as detectModule from './detect-terminal-theme.js';

vi.mock('node:fs');
vi.mock('node:os', async (importOriginal) => {
  const actualOs = await importOriginal<typeof osActual>();
  return {
    ...actualOs,
    homedir: vi.fn(),
    platform: vi.fn(() => 'linux'),
  };
});
vi.mock('./detect-terminal-theme.js', () => ({
  detectTerminalTheme: vi.fn(() => 'dark'),
  detectTerminalThemeAsync: vi.fn(async () => 'dark'),
}));

// 【補足】settings.json の customThemes に書かれる想定の、全必須色を持つ有効なカスタムテーマ定義。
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
    // Reset themeManager state. themeManager is a module-level singleton,
    // so the cached async auto-detection result would otherwise leak across
    // tests and make ordering load-bearing.
    //
    // 日本語
    // themeManager の状態をリセットする。themeManager はモジュールレベルのシングルトンなので、
    // こうしないと非同期の自動判定結果のキャッシュがテスト間で漏れ、テストの実行順序に
    // 結果が依存してしまう。
    // 【補足】cachedAutoDetection は private 相当のフィールドなので、`as unknown as {...}` で
    // 型を一時的に偽ってテストから直接書き換えている（Java のリフレクションで private を触るのに近い）。
    themeManager.loadCustomThemes({});
    themeManager.setActiveTheme(DEFAULT_THEME.name);
    (
      themeManager as unknown as { cachedAutoDetection: unknown }
    ).cachedAutoDetection = undefined;
  });

  afterEach(() => {
    vi.restoreAllMocks();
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

  // 【補足】内部状態が未登録のテーマを指していても、getActiveTheme() は既定テーマへ戻して
  // UI の描画が壊れないようにすることを確認する。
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

  // 【補足】テーマ名に AUTO_THEME_NAME（自動）を指定すると、端末背景の検出結果に応じて
  // 'Qwen Dark' / 'Qwen Light' を選ぶ。同期版 detectTerminalTheme と、起動時に使う非同期版
  // detectTerminalThemeAsync（OSC 11 問い合わせを含む）の両方の経路を検証する。
  describe('auto theme detection', () => {
    it('should select Qwen Dark when terminal is detected as dark', () => {
      vi.mocked(detectModule.detectTerminalTheme).mockReturnValue('dark');
      const result = themeManager.setActiveTheme(AUTO_THEME_NAME);
      expect(result).toBe(true);
      expect(themeManager.getActiveTheme().name).toBe('Qwen Dark');
    });

    it('should select Qwen Light when terminal is detected as light', () => {
      vi.mocked(detectModule.detectTerminalTheme).mockReturnValue('light');
      const result = themeManager.setActiveTheme(AUTO_THEME_NAME);
      expect(result).toBe(true);
      expect(themeManager.getActiveTheme().name).toBe('Qwen Light');
    });

    it('should always return true for auto theme', () => {
      expect(themeManager.setActiveTheme(AUTO_THEME_NAME)).toBe(true);
    });

    it('should resolve async auto theme with Qwen Light for light', async () => {
      vi.mocked(detectModule.detectTerminalThemeAsync).mockResolvedValue(
        'light',
      );
      await themeManager.resolveAutoThemeAsync();
      expect(themeManager.getActiveTheme().name).toBe('Qwen Light');
    });

    it('should resolve async auto theme with Qwen Dark for dark', async () => {
      vi.mocked(detectModule.detectTerminalThemeAsync).mockResolvedValue(
        'dark',
      );
      await themeManager.resolveAutoThemeAsync();
      expect(themeManager.getActiveTheme().name).toBe('Qwen Dark');
    });

    it('should reuse the async-detected value when auto is re-selected', async () => {
      // Startup: async probe (e.g. OSC 11) reports light.
      // 起動時: 非同期の検出（例: OSC 11）がライトと報告する。
      vi.mocked(detectModule.detectTerminalThemeAsync).mockResolvedValue(
        'light',
      );
      await themeManager.resolveAutoThemeAsync();
      expect(themeManager.getActiveTheme().name).toBe('Qwen Light');

      // User switches to another theme via /theme.
      // ユーザーが /theme で別のテーマに切り替える。
      themeManager.setActiveTheme('Ayu');
      expect(themeManager.getActiveTheme().name).toBe('Ayu');

      // Switching back to Auto must not regress: even if the sync detector
      // disagrees (OSC 11 is unavailable in-session), the cached async
      // result wins so the preview stays consistent with startup.
      //
      // 日本語
      // 自動（Auto）に戻したときに結果が退行してはならない。セッション中は OSC 11 が使えず
      // 同期版の検出結果が食い違っても、キャッシュされた非同期結果を優先し、
      // プレビューが起動時と一致したままになるようにする。
      // 【補足】最後の not.toHaveBeenCalled() で、同期検出がそもそも呼ばれていないことまで確認している。
      vi.mocked(detectModule.detectTerminalTheme).mockReturnValue('dark');
      themeManager.setActiveTheme(AUTO_THEME_NAME);
      expect(themeManager.getActiveTheme().name).toBe('Qwen Light');
      expect(detectModule.detectTerminalTheme).not.toHaveBeenCalled();
    });
  });

  // 【補足】setActiveTheme() にファイルパスを渡すと JSON ファイルからテーマを読み込める。
  // セキュリティ上、ホームディレクトリ配下（ここではモックの '/home/user'）のファイルだけを許可し、
  // それ以外や '/home/user-evil' のような「接頭辞だけ一致する兄弟パス」は読み込み自体を拒否することを検証する。
  // realpathSync はシンボリックリンク解決の代わりに入力パスをそのまま返すようモックしている。
  describe('when loading a theme from a file', () => {
    const mockThemePath = './my-theme.json';
    const mockTheme: CustomTheme = {
      ...validCustomTheme,
      name: 'My File Theme',
    };

    beforeEach(() => {
      vi.mocked(os.homedir).mockReturnValue('/home/user');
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

    it('should not load a theme from an untrusted file path', () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'readFileSync').mockReturnValue(JSON.stringify(mockTheme));

      const result = themeManager.setActiveTheme('/untrusted/my-theme.json');

      expect(result).toBe(false);
      expect(themeManager.getActiveTheme().name).toBe(DEFAULT_THEME.name);
    });

    it('should not load a theme from a sibling path with the same home prefix', () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'readFileSync').mockReturnValue(JSON.stringify(mockTheme));

      const result = themeManager.setActiveTheme(
        '/home/user-evil/my-theme.json',
      );

      expect(result).toBe(false);
      expect(fs.readFileSync).not.toHaveBeenCalled();
      expect(themeManager.getActiveTheme().name).toBe(DEFAULT_THEME.name);
    });
  });
});
