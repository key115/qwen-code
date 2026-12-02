/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Terminal theme auto-adaptation parity (OSC 10/11 + live switching).
 *
 * Ink's `auto` theme resolves the terminal's light/dark background through a
 * detection chain (COLORFGBG → OSC 11 → macOS appearance → dark) and picks
 * Qwen Light / Qwen Dark accordingly (`ThemeManager.resolveAutoTheme`).
 * OpenTUI's renderer performs the OSC 10/11 probe itself and emits
 * `theme_mode` on live changes, so this module combines both worlds: the
 * renderer's mode wins, the ink sync chain is the fallback, and the Qwen
 * light/dark pair selection matches the ink manager exactly.
 *
 * 日本語
 * ターミナルテーマの自動適応を Ink 版と同等（parity）にする（OSC 10/11 + ライブ切り替え）。
 *
 * Ink の `auto` テーマは、ターミナル背景が明るいか暗いかを検出チェーン
 * （COLORFGBG → OSC 11 → macOS の外観設定 → dark）で判定し、それに応じて
 * Qwen Light / Qwen Dark を選ぶ（`ThemeManager.resolveAutoTheme`）。
 * OpenTUI のレンダラーは OSC 10/11 の問い合わせ（probe）を自分で行い、
 * 変化があれば `theme_mode` イベントを発行するので、このモジュールは両方を組み合わせる:
 * レンダラーのモードを優先し、Ink の同期チェーンをフォールバックとし、
 * Qwen の light/dark ペアの選び方は Ink のマネージャーと完全に一致させる。
 */

// 【補足】このファイルの役割: OpenTUI（Ink に代わる新しい TUI レンダラー）版 UI で、
// 'auto' テーマ時にターミナル背景の明暗を判定し Qwen Light / Qwen Dark を選ぶための
// 小さな関数群。判定ロジック本体は ../themes/detect-terminal-theme.ts（Ink 版と共有）を再利用し、
// OSC 11（ターミナルへ背景色を問い合わせるエスケープシーケンス）の部分だけを
// OpenTUI レンダラーの themeMode / waitForThemeMode / 'theme_mode' イベントに置き換える。
// 【推測】現時点で本番コードからの import は見当たらず、theme-auto.test.ts からのみ参照されている
// （OpenTUI 版の auto テーマ対応の準備段階と思われる）。
// 関連: ../themes/theme-manager.ts の resolveAutoTheme() / resolveAutoThemeAsync()。

import type { ThemeMode } from '@opentui/core';
import type { Theme } from '../themes/theme.js';
import { QwenDark } from '../themes/qwen-dark.js';
import { QwenLight } from '../themes/qwen-light.js';
import {
  detectFromColorFgBg,
  detectMacOSTheme,
  OSC11_TIMEOUT_MS,
} from '../themes/detect-terminal-theme.js';

/** Ink's OSC 11 probe timeout — the shared constant, not a hand copy. （Ink の OSC 11 問い合わせのタイムアウト。手で複製した値ではなく共有定数そのもの） */
export const THEME_MODE_WAIT_MS = OSC11_TIMEOUT_MS;

/** Structural view of the OpenTUI renderer's theme-mode query API. （OpenTUI レンダラーのテーマモード問い合わせ API を構造的に表した型） */
// 【補足】TypeScript のインターフェースは構造的型付け（structural typing）なので、
// Java と違い implements 宣言がなくても、同じ形（themeMode と waitForThemeMode を持つ）の
// オブジェクトなら何でも渡せる。実レンダラーを直接 import せずに済み、テストでは
// 簡単なフェイクオブジェクトを渡せる。
export interface OpenTuiThemeModeHost {
  themeMode: ThemeMode | null;
  waitForThemeMode(timeoutMs?: number): Promise<ThemeMode | null>;
}

/** Structural view of the OpenTUI renderer's `theme_mode` event API. （OpenTUI レンダラーの `theme_mode` イベント購読 API を構造的に表した型） */
// 【補足】Node.js の EventEmitter 風の on/off だけを要求する。戻り値は使わないので unknown。
export interface OpenTuiThemeModeEmitter {
  on(event: 'theme_mode', listener: (mode: ThemeMode) => void): unknown;
  off(event: 'theme_mode', listener: (mode: ThemeMode) => void): unknown;
}

/**
 * Normalises a probed mode to a definite value. Unknown / null stays dark —
 * the exact ink default (`detectTerminalTheme` ends in 'dark').
 *
 * 日本語
 * 問い合わせで得たモードを確定値に正規化する。不明 / null は dark のままにする
 * （Ink の既定値と完全に同じ。`detectTerminalTheme` は最後に 'dark' を返す）。
 */
export function resolveThemeMode(
  mode: ThemeMode | null | undefined,
): ThemeMode {
  return mode === 'light' ? 'light' : 'dark';
}

/**
 * Parity of `ThemeManager.resolveAutoTheme`: auto resolves to the Qwen pair,
 * light terminal → Qwen Light, otherwise Qwen Dark.
 *
 * 日本語
 * `ThemeManager.resolveAutoTheme` と同等の処理: auto は Qwen のペアに解決され、
 * 明るいターミナルなら Qwen Light、それ以外は Qwen Dark になる。
 */
export function resolveAutoTheme(mode: ThemeMode | null | undefined): Theme {
  return resolveThemeMode(mode) === 'light' ? QwenLight : QwenDark;
}

/**
 * Initial dark/light resolution for OpenTUI, in the exact order of ink's
 * async chain (`detectTerminalThemeAsync`): COLORFGBG first (instant), then
 * the OSC 10/11 probe — performed by the renderer here —, then macOS system
 * appearance, then the dark default.
 *
 * 日本語
 * OpenTUI 用の初期 dark/light 判定。Ink の非同期チェーン（`detectTerminalThemeAsync`）と
 * 完全に同じ順序で行う: まず COLORFGBG 環境変数（即時）、次に OSC 10/11 の問い合わせ
 * （ここではレンダラーが実行）、次に macOS のシステム外観設定、最後に既定値 dark。
 *
 * 【補足】処理の流れ:
 *   1. COLORFGBG があれば即決定（非同期待ちなし）。
 *   2. host（レンダラー）が既にモードを知っていればそれを返す。
 *   3. 知らなければ waitForThemeMode(timeoutMs) で最大 timeoutMs ミリ秒待つ
 *      （await で Promise の解決を待つ。Java の Future.get(timeout) に近い）。
 *   4. それでも不明なら macOS の外観設定、最後に 'dark'。
 * `??`（Null 合体演算子）は左辺が null/undefined のときだけ右辺を使う。
 */
export async function detectInitialThemeMode(
  host?: OpenTuiThemeModeHost | null,
  timeoutMs: number = THEME_MODE_WAIT_MS,
): Promise<ThemeMode> {
  const colorFgBg = detectFromColorFgBg();
  if (colorFgBg) {
    return colorFgBg;
  }

  if (host) {
    if (host.themeMode) {
      return host.themeMode;
    }
    try {
      const waited = await host.waitForThemeMode(timeoutMs);
      if (waited) {
        return waited;
      }
    } catch {
      // A failing probe must degrade to the fallback chain, never crash.
      // 問い合わせが失敗してもクラッシュさせず、フォールバックチェーンへ降格させる。
    }
  }

  return detectMacOSTheme() ?? 'dark';
}

/**
 * Subscribes to live terminal theme changes (OSC 10/11 updates reported by
 * the renderer as `theme_mode`). Returns the unsubscribe function.
 *
 * 日本語
 * ターミナルテーマのライブ変更（レンダラーが `theme_mode` として通知する OSC 10/11 の更新）を
 * 購読する。購読解除関数を返す。
 *
 * 【補足】購読解除関数を返すのは React の useEffect のクリーンアップに
 * そのまま返せるようにするための定番パターン（リスナーのリーク防止）。
 */
export function subscribeThemeMode(
  emitter: OpenTuiThemeModeEmitter,
  onChange: (mode: ThemeMode) => void,
): () => void {
  emitter.on('theme_mode', onChange);
  return () => {
    emitter.off('theme_mode', onChange);
  };
}
