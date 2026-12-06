/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { getEffectiveTerminalBackground } from './theme-background.js';
import { themeManager } from '../themes/theme-manager.js';

// 【補足】このファイルの役割: getEffectiveTerminalBackground()（./theme-background.ts）のテスト。
// この関数はテーマではなく「ターミナル自体の背景が明るいか暗いか」に応じて代表色
// （'#ffffff' / '#000000'）を返す。テーマ背景は実際には塗られないため、色のコントラスト計算などは
// ターミナルの実背景を基準にする必要がある、という前提を検証している。

// Force the terminal background detection result without probing the real
// terminal: cachedAutoDetection takes precedence in getTerminalBackgroundType.
// 実ターミナルへ問い合わせ（probe）せずに背景検出結果を強制する。
// getTerminalBackgroundType では cachedAutoDetection が優先されるため、ここを書き換えれば十分。
// 【補足】private フィールドへ触るため `as unknown as {...}` で型を一時的に読み替えている
// （Java のリフレクションで private フィールドを書き換えるのに近い、テスト専用の手法）。
function setDetectedTerminal(value: 'dark' | 'light') {
  (
    themeManager as unknown as { cachedAutoDetection: 'dark' | 'light' }
  ).cachedAutoDetection = value;
}

describe('theme-background', () => {
  beforeEach(() => {
    // themeManager is a module-level singleton; reset state so ordering is not
    // load-bearing across tests.
    // themeManager はモジュール単位のシングルトンなので、テストの実行順序に結果が
    // 左右されないよう毎回状態をリセットする。
    themeManager.loadCustomThemes({});
    (
      themeManager as unknown as {
        cachedAutoDetection: unknown;
        terminalBackground: unknown;
      }
    ).cachedAutoDetection = undefined;
    (
      themeManager as unknown as { terminalBackground: unknown }
    ).terminalBackground = undefined;
  });

  describe('getEffectiveTerminalBackground', () => {
    // 【補足】明るい端末なら白、暗い端末なら黒を代表色として返すことを確認。
    it('returns a light stand-in for a light terminal', () => {
      setDetectedTerminal('light');
      expect(getEffectiveTerminalBackground()).toBe('#ffffff');
    });

    it('returns a dark stand-in for a dark terminal', () => {
      setDetectedTerminal('dark');
      expect(getEffectiveTerminalBackground()).toBe('#000000');
    });

    it('does not depend on the active theme (no background is painted)', () => {
      // Forcing a light theme onto a dark terminal must still report the
      // terminal's own (dark) background, since the theme background is never
      // painted.
      // 暗い端末にライトテーマを強制しても、テーマ背景は塗られないので
      // 端末自身の（暗い）背景を返さなければならない。
      themeManager.setActiveTheme('Qwen Light');
      setDetectedTerminal('dark');
      expect(getEffectiveTerminalBackground()).toBe('#000000');
    });
  });
});
