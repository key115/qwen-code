/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ui/themes/color-utils.ts（と theme.ts から再エクスポートされる色関数）のテスト。
// テーマ設定やユーザー定義テーマ（settings の customThemes）に書かれた色文字列が使えるかの判定（isValidColor）、
// Ink で描画できる形への変換（resolveColor）、2 色の補間（interpolateColor）、
// 端末背景色から light/dark を推定する処理（getThemeTypeFromBackgroundColor / getBackgroundTypeWithHysteresis）、
// 端末の OSC 11 応答（X11 形式の RGB）の解析（parseColor）を検証する。
import { describe, it, expect } from 'vitest';
import {
  isValidColor,
  resolveColor,
  interpolateColor,
  CSS_NAME_TO_HEX_MAP,
  INK_SUPPORTED_NAMES,
  getThemeTypeFromBackgroundColor,
  getLuminance,
  parseColor,
  getBackgroundTypeWithHysteresis,
} from './color-utils.js';

describe('Color Utils', () => {
  // 【補足】isValidColor: 16 進表記・Ink 対応色名・CSS 色名を大文字小文字を問わず受け付け、それ以外は拒否する。
  describe('isValidColor', () => {
    it('should validate hex colors', () => {
      expect(isValidColor('#ff0000')).toBe(true);
      expect(isValidColor('#00ff00')).toBe(true);
      expect(isValidColor('#0000ff')).toBe(true);
      expect(isValidColor('#fff')).toBe(true);
      expect(isValidColor('#000')).toBe(true);
      expect(isValidColor('#FF0000')).toBe(true); // Case insensitive（大文字と小文字を区別しない。）
    });

    it('should validate Ink-supported color names', () => {
      expect(isValidColor('black')).toBe(true);
      expect(isValidColor('red')).toBe(true);
      expect(isValidColor('green')).toBe(true);
      expect(isValidColor('yellow')).toBe(true);
      expect(isValidColor('blue')).toBe(true);
      expect(isValidColor('cyan')).toBe(true);
      expect(isValidColor('magenta')).toBe(true);
      expect(isValidColor('white')).toBe(true);
      expect(isValidColor('gray')).toBe(true);
      expect(isValidColor('grey')).toBe(true);
      expect(isValidColor('blackbright')).toBe(true);
      expect(isValidColor('redbright')).toBe(true);
      expect(isValidColor('greenbright')).toBe(true);
      expect(isValidColor('yellowbright')).toBe(true);
      expect(isValidColor('bluebright')).toBe(true);
      expect(isValidColor('cyanbright')).toBe(true);
      expect(isValidColor('magentabright')).toBe(true);
      expect(isValidColor('whitebright')).toBe(true);
    });

    it('should validate Ink-supported color names case insensitive', () => {
      expect(isValidColor('BLACK')).toBe(true);
      expect(isValidColor('Red')).toBe(true);
      expect(isValidColor('GREEN')).toBe(true);
    });

    it('should validate CSS color names', () => {
      expect(isValidColor('darkkhaki')).toBe(true);
      expect(isValidColor('coral')).toBe(true);
      expect(isValidColor('teal')).toBe(true);
      expect(isValidColor('tomato')).toBe(true);
      expect(isValidColor('turquoise')).toBe(true);
      expect(isValidColor('violet')).toBe(true);
      expect(isValidColor('wheat')).toBe(true);
      expect(isValidColor('whitesmoke')).toBe(true);
      expect(isValidColor('yellowgreen')).toBe(true);
    });

    it('should validate CSS color names case insensitive', () => {
      expect(isValidColor('DARKKHAKI')).toBe(true);
      expect(isValidColor('Coral')).toBe(true);
      expect(isValidColor('TEAL')).toBe(true);
    });

    it('should reject invalid color names', () => {
      expect(isValidColor('invalidcolor')).toBe(false);
      expect(isValidColor('notacolor')).toBe(false);
      expect(isValidColor('')).toBe(false);
    });
  });

  // 【補足】resolveColor: Ink が直接扱える色（16 進・Ink 色名）はそのまま返し、CSS 色名だけ 16 進に変換する。
  describe('resolveColor', () => {
    it('should resolve hex colors', () => {
      expect(resolveColor('#ff0000')).toBe('#ff0000');
      expect(resolveColor('#00ff00')).toBe('#00ff00');
      expect(resolveColor('#0000ff')).toBe('#0000ff');
      expect(resolveColor('#fff')).toBe('#fff');
      expect(resolveColor('#000')).toBe('#000');
    });

    it('should resolve Ink-supported color names', () => {
      expect(resolveColor('black')).toBe('black');
      expect(resolveColor('red')).toBe('red');
      expect(resolveColor('green')).toBe('green');
      expect(resolveColor('yellow')).toBe('yellow');
      expect(resolveColor('blue')).toBe('blue');
      expect(resolveColor('cyan')).toBe('cyan');
      expect(resolveColor('magenta')).toBe('magenta');
      expect(resolveColor('white')).toBe('white');
      expect(resolveColor('gray')).toBe('gray');
      expect(resolveColor('grey')).toBe('grey');
    });

    it('should resolve CSS color names to hex', () => {
      expect(resolveColor('darkkhaki')).toBe('#bdb76b');
      expect(resolveColor('coral')).toBe('#ff7f50');
      expect(resolveColor('teal')).toBe('#008080');
      expect(resolveColor('tomato')).toBe('#ff6347');
      expect(resolveColor('turquoise')).toBe('#40e0d0');
      expect(resolveColor('violet')).toBe('#ee82ee');
      expect(resolveColor('wheat')).toBe('#f5deb3');
      expect(resolveColor('whitesmoke')).toBe('#f5f5f5');
      expect(resolveColor('yellowgreen')).toBe('#9acd32');
    });

    it('should handle case insensitive color names', () => {
      expect(resolveColor('DARKKHAKI')).toBe('#bdb76b');
      expect(resolveColor('Coral')).toBe('#ff7f50');
      expect(resolveColor('TEAL')).toBe('#008080');
    });

    it('should return undefined for invalid colors', () => {
      expect(resolveColor('invalidcolor')).toBeUndefined();
      expect(resolveColor('notacolor')).toBeUndefined();
      expect(resolveColor('')).toBeUndefined();
    });
  });

  describe('CSS_NAME_TO_HEX_MAP', () => {
    it('should contain expected CSS color mappings', () => {
      expect(CSS_NAME_TO_HEX_MAP['darkkhaki']).toBe('#bdb76b');
      expect(CSS_NAME_TO_HEX_MAP['coral']).toBe('#ff7f50');
      expect(CSS_NAME_TO_HEX_MAP['teal']).toBe('#008080');
      expect(CSS_NAME_TO_HEX_MAP['tomato']).toBe('#ff6347');
      expect(CSS_NAME_TO_HEX_MAP['turquoise']).toBe('#40e0d0');
    });

    it('should not contain Ink-supported color names', () => {
      expect(CSS_NAME_TO_HEX_MAP['black']).toBeUndefined();
      expect(CSS_NAME_TO_HEX_MAP['red']).toBeUndefined();
      expect(CSS_NAME_TO_HEX_MAP['green']).toBeUndefined();
      expect(CSS_NAME_TO_HEX_MAP['blue']).toBeUndefined();
    });
  });

  describe('INK_SUPPORTED_NAMES', () => {
    it('should contain all Ink-supported color names', () => {
      expect(INK_SUPPORTED_NAMES.has('black')).toBe(true);
      expect(INK_SUPPORTED_NAMES.has('red')).toBe(true);
      expect(INK_SUPPORTED_NAMES.has('green')).toBe(true);
      expect(INK_SUPPORTED_NAMES.has('yellow')).toBe(true);
      expect(INK_SUPPORTED_NAMES.has('blue')).toBe(true);
      expect(INK_SUPPORTED_NAMES.has('cyan')).toBe(true);
      expect(INK_SUPPORTED_NAMES.has('magenta')).toBe(true);
      expect(INK_SUPPORTED_NAMES.has('white')).toBe(true);
      expect(INK_SUPPORTED_NAMES.has('gray')).toBe(true);
      expect(INK_SUPPORTED_NAMES.has('grey')).toBe(true);
      expect(INK_SUPPORTED_NAMES.has('blackbright')).toBe(true);
      expect(INK_SUPPORTED_NAMES.has('redbright')).toBe(true);
      expect(INK_SUPPORTED_NAMES.has('greenbright')).toBe(true);
      expect(INK_SUPPORTED_NAMES.has('yellowbright')).toBe(true);
      expect(INK_SUPPORTED_NAMES.has('bluebright')).toBe(true);
      expect(INK_SUPPORTED_NAMES.has('cyanbright')).toBe(true);
      expect(INK_SUPPORTED_NAMES.has('magentabright')).toBe(true);
      expect(INK_SUPPORTED_NAMES.has('whitebright')).toBe(true);
    });

    it('should not contain CSS color names', () => {
      expect(INK_SUPPORTED_NAMES.has('darkkhaki')).toBe(false);
      expect(INK_SUPPORTED_NAMES.has('coral')).toBe(false);
      expect(INK_SUPPORTED_NAMES.has('teal')).toBe(false);
    });
  });

  // 【補足】「有効と判定した色は必ず解決できる」「無効な色は解決もできない」という 2 関数の整合性を確認する。
  // ずれていると、検証を通ったテーマ色が描画時に undefined になる不具合が起きる。
  describe('Consistency between validation and resolution', () => {
    it('should have consistent behavior between isValidColor and resolveColor', () => {
      // Test that any color that isValidColor returns true for can be resolved
      // isValidColor が true を返すすべての色を解決できることを検証する。
      const testColors = [
        '#ff0000',
        '#00ff00',
        '#0000ff',
        '#fff',
        '#000',
        'black',
        'red',
        'green',
        'yellow',
        'blue',
        'cyan',
        'magenta',
        'white',
        'gray',
        'grey',
        'darkkhaki',
        'coral',
        'teal',
        'tomato',
        'turquoise',
        'violet',
        'wheat',
        'whitesmoke',
        'yellowgreen',
      ];

      for (const color of testColors) {
        expect(isValidColor(color)).toBe(true);
        expect(resolveColor(color)).toBeDefined();
      }

      // Test that invalid colors are consistently rejected
      // 無効な色を一貫して拒否することを検証する。
      const invalidColors = [
        'invalidcolor',
        'notacolor',
        '',
        '#gg0000',
        '#ff00',
      ];

      for (const color of invalidColors) {
        expect(isValidColor(color)).toBe(false);
        expect(resolveColor(color)).toBeUndefined();
      }
    });
  });

  // 【補足】interpolateColor(開始色, 終了色, 係数 0〜1): グラデーションや背景との混色に使う。範囲外の係数は 0/1 に丸める。
  // 片方が空文字（端末既定色）のときは補間できないので、係数がちょうど有効な側を選ぶ場合を除き '' を返す。
  describe('interpolateColor', () => {
    it('should interpolate between two colors', () => {
      // Midpoint between black (#000000) and white (#ffffff) should be gray
      // 黒（#000000）と白（#ffffff）の中間色が灰色になること。
      expect(interpolateColor('#000000', '#ffffff', 0.5)).toBe('#7f7f7f');
    });

    it('should return start color when factor is 0', () => {
      expect(interpolateColor('#ff0000', '#0000ff', 0)).toBe('#ff0000');
    });

    it('should return end color when factor is 1', () => {
      expect(interpolateColor('#ff0000', '#0000ff', 1)).toBe('#0000ff');
    });

    it('should return start color when factor is < 0', () => {
      expect(interpolateColor('#ff0000', '#0000ff', -0.5)).toBe('#ff0000');
    });

    it('should return end color when factor is > 1', () => {
      expect(interpolateColor('#ff0000', '#0000ff', 1.5)).toBe('#0000ff');
    });

    it('should return valid color if one is empty but factor selects the valid one', () => {
      expect(interpolateColor('', '#ffffff', 1)).toBe('#ffffff');
      expect(interpolateColor('#ffffff', '', 0)).toBe('#ffffff');
    });

    it('should return empty string if either color is empty and factor does not select the valid one', () => {
      expect(interpolateColor('', '#ffffff', 0.5)).toBe('');
      expect(interpolateColor('#ffffff', '', 0.5)).toBe('');
      expect(interpolateColor('', '', 0.5)).toBe('');
      expect(interpolateColor('', '#ffffff', 0)).toBe('');
      expect(interpolateColor('#ffffff', '', 1)).toBe('');
    });
  });

  describe('getThemeTypeFromBackgroundColor', () => {
    it('should return light for light backgrounds', () => {
      expect(getThemeTypeFromBackgroundColor('#ffffff')).toBe('light');
      expect(getThemeTypeFromBackgroundColor('#f0f0f0')).toBe('light');
      expect(getThemeTypeFromBackgroundColor('#cccccc')).toBe('light');
    });

    it('should return dark for dark backgrounds', () => {
      expect(getThemeTypeFromBackgroundColor('#000000')).toBe('dark');
      expect(getThemeTypeFromBackgroundColor('#1a1a1a')).toBe('dark');
      expect(getThemeTypeFromBackgroundColor('#333333')).toBe('dark');
    });

    it('should return undefined for undefined background', () => {
      expect(getThemeTypeFromBackgroundColor(undefined)).toBeUndefined();
    });

    it('should handle colors without # prefix', () => {
      expect(getThemeTypeFromBackgroundColor('ffffff')).toBe('light');
      expect(getThemeTypeFromBackgroundColor('000000')).toBe('dark');
    });
  });

  // 【補足】getLuminance は theme.ts で定義され、WCAG の相対輝度（tinycolor の getLuminance）を 0〜255 に換算した値を返す。
  // 下の数式は純色の場合の値。灰色ではガンマ補正がかかるため、#808080 でも 128 にはならない点に注意。
  describe('getLuminance', () => {
    it('should calculate luminance correctly', () => {
      // White: 0.2126*255 + 0.7152*255 + 0.0722*255 = 255
      // 白の輝度は 0.2126 × 255 + 0.7152 × 255 + 0.0722 × 255 = 255。
      expect(getLuminance('#ffffff')).toBeCloseTo(255);
      // Black: 0.2126*0 + 0.7152*0 + 0.0722*0 = 0
      // 黒の輝度は 0.2126 × 0 + 0.7152 × 0 + 0.0722 × 0 = 0。
      expect(getLuminance('#000000')).toBeCloseTo(0);
      // Pure Red: 0.2126*255 = 54.213
      // 純粋な赤の輝度は 0.2126 × 255 = 54.213。
      expect(getLuminance('#ff0000')).toBeCloseTo(54.213);
      // Pure Green: 0.7152*255 = 182.376
      // 純粋な緑の輝度は 0.7152 × 255 = 182.376。
      expect(getLuminance('#00ff00')).toBeCloseTo(182.376);
      // Pure Blue: 0.0722*255 = 18.411
      // 純粋な青の輝度は 0.0722 × 255 = 18.411。
      expect(getLuminance('#0000ff')).toBeCloseTo(18.411);
    });

    it('should handle colors without # prefix', () => {
      expect(getLuminance('ffffff')).toBeCloseTo(255);
    });

    it('should handle 3-digit hex codes', () => {
      // #fff -> #ffffff -> 255
      // （訳）#fff は #ffffff と同じ扱いで 255 になる。
      expect(getLuminance('#fff')).toBeCloseTo(255);
      // #000 -> #000000 -> 0
      // （訳）#000 は #000000 と同じ扱いで 0 になる。
      expect(getLuminance('#000')).toBeCloseTo(0);
      // #f00 -> #ff0000 -> 54.213
      // （訳）#f00 は #ff0000 と同じ扱いで 54.213 になる。
      expect(getLuminance('#f00')).toBeCloseTo(54.213);
    });
  });

  // 【補足】parseColor: 端末に背景色を問い合わせた応答（OSC 11、例: rgb:ffff/ffff/ffff）の各成分を #rrggbb に変換する。
  // 成分の桁数は 1〜4 桁がありえるので、桁数に応じて 0〜255 に換算する。
  describe('parseColor', () => {
    it('should parse 1-digit components', () => {
      // F/F/F => #ffffff
      // （訳）各成分 F（1 桁）は #ffffff になる。
      expect(parseColor('f', 'f', 'f')).toBe('#ffffff');
      // 0/0/0 => #000000
      // （訳）各成分 0 は #000000 になる。
      expect(parseColor('0', '0', '0')).toBe('#000000');
    });

    it('should parse 2-digit components', () => {
      // ff/ff/ff => #ffffff
      // （訳）各成分 ff（2 桁）は #ffffff になる。
      expect(parseColor('ff', 'ff', 'ff')).toBe('#ffffff');
      // 80/80/80 => #808080
      // （訳）各成分 80 は #808080 になる。
      expect(parseColor('80', '80', '80')).toBe('#808080');
    });

    it('should parse 4-digit components (standard X11)', () => {
      // ffff/ffff/ffff => #ffffff (65535/65535 * 255 = 255)
      // （訳）4 桁の ffff は最大値 65535 なので、65535/65535 × 255 = 255 で #ffffff になる。
      expect(parseColor('ffff', 'ffff', 'ffff')).toBe('#ffffff');
      // 0000/0000/0000 => #000000
      // （訳）各成分 0000 は #000000 になる。
      expect(parseColor('0000', '0000', '0000')).toBe('#000000');
      // 7fff/7fff/7fff => approx #7f7f7f (32767/65535 * 255 = 127.498... -> 127 -> 7f)
      // 7fff/7fff/7fff はおよそ #7f7f7f に相当する（32767/65535 × 255 = 127.498… → 127 → 7f）。
      expect(parseColor('7fff', '7fff', '7fff')).toBe('#7f7f7f');
    });

    it('should handle mixed case', () => {
      expect(parseColor('FFFF', 'FFFF', 'FFFF')).toBe('#ffffff');
      expect(parseColor('Ffff', 'fFFF', 'ffFF')).toBe('#ffffff');
    });
  });

  describe('getBackgroundTypeWithHysteresis', () => {
    // Deliberately wider than getThemeTypeFromBackgroundColor's 128 midpoint:
    // callers use this to ask "would auto switch away from this theme?", so it
    // must abstain on exactly the backgrounds auto refuses to act on.
    // 意図的に getThemeTypeFromBackgroundColor の中間値 128 よりも広い判定区間を取る。
    // 呼び出し側は「自動設定でこのテーマから切り替わるか」を調べるため、自動設定が切り替えを見送る背景色では、ここでも判断を保留する必要がある。
    it('reports light only above the light threshold', () => {
      // 【補足】行末の数値は各色の輝度。しきい値は light が 140 超、dark が 110 未満（color-utils.ts の定数）。
      expect(getBackgroundTypeWithHysteresis('#c4c4c4')).toBe('light'); // 140.8
      expect(getBackgroundTypeWithHysteresis('#ffffff')).toBe('light'); // 255
    });

    it('reports dark only below the dark threshold', () => {
      expect(getBackgroundTypeWithHysteresis('#000000')).toBe('dark'); // 0
      expect(getBackgroundTypeWithHysteresis('#1e1e1e')).toBe('dark'); // 3.3
      expect(getBackgroundTypeWithHysteresis('#a0a0a0')).toBe('dark'); // 89.6
    });

    it('abstains inside the ambiguous band', () => {
      // The exact backgrounds from the bug report: the old warning path called
      // these "light" (its midpoint was 128) while auto-switching never fired.
      // 不具合報告に含まれていた背景色そのもの。
      // 以前の警告処理は中間値 128 を基準に「明るい」と判定していたが、自動のテーマ切り替えは発動しなかった。
      expect(getBackgroundTypeWithHysteresis('#c0c0c0')).toBeUndefined(); // 134.4
      expect(getBackgroundTypeWithHysteresis('#bfbfbf')).toBeUndefined(); // 132.9
      expect(getBackgroundTypeWithHysteresis('#b8b8b8')).toBeUndefined(); // 122.2
      expect(getBackgroundTypeWithHysteresis('#b0b0b0')).toBeUndefined(); // 110.7
    });

    it('returns undefined for missing or unresolvable colors', () => {
      expect(getBackgroundTypeWithHysteresis(undefined)).toBeUndefined();
      expect(getBackgroundTypeWithHysteresis('not-a-color')).toBeUndefined();
    });
  });
});
