// 【補足】このファイルの役割: Web Shell のテーマ（dark/light）の型定義と React Context、
// および CLI 側の設定値（'ui.theme' に入る 'Qwen Dark' / 'Qwen Light'）との相互変換を提供する。
// - components/WebShellTranscript.tsx などが ThemeProvider でテーマを配り、各コンポーネントは useTheme() で読む。
// - components/messages/SettingsMessage.tsx が設定値⇔Web Shell テーマの変換関数を使う。
import { createContext, useContext } from 'react';

// 【補足】`as const` 付きオブジェクトで enum 相当の定数を作る TypeScript の定番パターン。
// 下の WebShellTheme 型は値 'dark' | 'light' のユニオン型になる。
export const WebShellThemeId = {
  Dark: 'dark',
  Light: 'light',
} as const;

export type WebShellTheme =
  (typeof WebShellThemeId)[keyof typeof WebShellThemeId];

export const WEB_SHELL_THEMES: readonly WebShellTheme[] = [
  WebShellThemeId.Dark,
  WebShellThemeId.Light,
];

// 【補足】Provider が無い場合の既定値は dark。
const ThemeContext = createContext<WebShellTheme>(WebShellThemeId.Dark);

export const ThemeProvider = ThemeContext.Provider;

export function useTheme(): WebShellTheme {
  return useContext(ThemeContext);
}

export const THEME_SETTING_KEY = 'ui.theme';
export const LANGUAGE_SETTING_KEY = 'general.language';

// 【補足】設定ファイルの値（'dark'/'light' または CLI のテーマ名 'Qwen Dark'/'Qwen Light'）を
// Web Shell のテーマに変換する。それ以外の CLI テーマ名など、対応しない値なら fallback を返す。
export function themeSettingToWebShellTheme(
  value: unknown,
  fallback?: WebShellTheme,
): WebShellTheme | undefined {
  if (value === WebShellThemeId.Light || value === 'Qwen Light')
    return WebShellThemeId.Light;
  if (value === WebShellThemeId.Dark || value === 'Qwen Dark')
    return WebShellThemeId.Dark;
  return fallback;
}

// 【補足】逆変換。Web Shell でテーマを切り替えたとき、設定には CLI と共通のテーマ名で保存する。
export function webShellThemeToSettingValue(theme: WebShellTheme): string {
  return theme === WebShellThemeId.Light ? 'Qwen Light' : 'Qwen Dark';
}
