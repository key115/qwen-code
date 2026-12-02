/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ターミナルの背景が暗い（dark）か明るい（light）かを推定する。
// テーマ設定が「auto」のとき、どちらの配色を使うかを決めるために使われる。
// 判定手段は 3 つ:
//   1. 環境変数 COLORFGBG（一部のターミナルが設定する。同期・即時）
//   2. OSC 11 エスケープシーケンスでターミナルに背景色を問い合わせる（非同期・最大 200ms）
//   3. macOS のシステム外観設定（`defaults read` を子プロセスで実行。同期）
// 呼び出し元: ui/themes/theme-manager.ts（detectTerminalTheme / detectTerminalThemeAsync）。
// ui/opentui/theme-auto.ts（OpenTUI 版）も detectFromColorFgBg / detectMacOSTheme / OSC11_TIMEOUT_MS を import して再利用する。
import { execSync } from 'node:child_process';
import process from 'node:process';
import { createDebugLogger } from '@qwen-code/qwen-code-core';

const debugLogger = createDebugLogger('THEME_DETECT');

// 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実行時は単なる文字列。
export type DetectedTheme = 'dark' | 'light';

// ---------------------------------------------------------------------------
// OSC 11 – query terminal background color
// ---------------------------------------------------------------------------
// OSC 11 によるターミナル背景色の問い合わせ
// 【補足】OSC（Operating System Command）はターミナル制御用のエスケープシーケンスの一種。
// `ESC ] 11 ; ? BEL` を送ると、対応ターミナルは背景色を `ESC ] 11 ; rgb:RRRR/GGGG/BBBB BEL` の形で
// 標準入力側に返してくる。

/** Timeout (ms) for the OSC 11 query. （OSC 11 問い合わせのタイムアウト（ミリ秒）） */
export const OSC11_TIMEOUT_MS = 200;

interface Rgb {
  r: number;
  g: number;
  b: number;
}

/**
 * Normalises a variable-length hex colour component (1–4 hex digits) to
 * the [0, 1] range.  For example "ff" → 1, "8000" → 0.5 (≈ 32768/65535).
 *
 * 日本語
 * 桁数が可変（1〜4 桁）の 16 進の色成分を 0〜1 の範囲に正規化する。
 * 例: "ff" → 1、"8000" → 0.5（≈ 32768/65535）。
 * 【補足】ターミナルによって 1 成分を 2 桁（8 bit）で返すものと 4 桁（16 bit）で返すものがあるため、
 * 桁数に応じた最大値で割って比較可能な値に揃える。
 */
function hexComponent(hex: string): number {
  const max = 16 ** hex.length - 1; // 1-digit → 15, 4-digit → 65535（1 桁なら 15、4 桁なら 65535）
  return parseInt(hex, 16) / max;
}

/**
 * Parses an XParseColor RGB string returned by OSC 11.
 *
 * Accepted formats:
 *   - `rgb:RRRR/GGGG/BBBB` (1–4 hex digits per component)
 *   - `#RRGGBB` or `#RRRRGGGGBBBB` (equal-length triplets)
 *
 * 日本語
 * OSC 11 の応答に含まれる XParseColor 形式の RGB 文字列を解析する。
 *
 * 受け付ける形式:
 *   - `rgb:RRRR/GGGG/BBBB`（各成分 1〜4 桁の 16 進）
 *   - `#RRGGBB` または `#RRRRGGGGBBBB`（同じ長さの 3 成分）
 * 【補足】解析できない形式なら undefined を返す。正規表現の `rgba?` により `rgba:` 接頭辞も受け付ける。
 * `rgbMatch[1]!` の `!` は TypeScript の非 null アサーション（null/undefined でないとコンパイラに伝える）。
 */
export function parseOscRgb(data: string): Rgb | undefined {
  // rgb:R/G/B
  // rgb:R/G/B 形式
  const rgbMatch =
    /^rgba?:([0-9a-f]{1,4})\/([0-9a-f]{1,4})\/([0-9a-f]{1,4})$/i.exec(data);
  if (rgbMatch) {
    return {
      r: hexComponent(rgbMatch[1]!),
      g: hexComponent(rgbMatch[2]!),
      b: hexComponent(rgbMatch[3]!),
    };
  }

  // #RRGGBB or #RRRRGGGGBBBB
  // #RRGGBB または #RRRRGGGGBBBB 形式（桁数が 3 の倍数なら 3 等分して各成分とする）
  const hashMatch = /^#([0-9a-f]+)$/i.exec(data);
  if (hashMatch && hashMatch[1]!.length % 3 === 0) {
    const hex = hashMatch[1]!;
    const n = hex.length / 3;
    return {
      r: hexComponent(hex.slice(0, n)),
      g: hexComponent(hex.slice(n, 2 * n)),
      b: hexComponent(hex.slice(2 * n)),
    };
  }

  return undefined;
}

/**
 * Converts an OSC 11 colour response into a dark/light theme decision
 * using ITU-R BT.709 relative luminance.
 *
 * 日本語
 * OSC 11 の色応答を、ITU-R BT.709 の相対輝度（relative luminance）を使って dark/light の判定に変換する。
 * 【補足】輝度 = 0.2126R + 0.7152G + 0.0722B（人の目は緑に敏感なので G の重みが大きい）。
 * 0.5 を超えれば明るい背景とみなして 'light'、それ以外は 'dark'。
 * なお sRGB のガンマ補正（線形化）は行わない簡易計算。
 */
export function themeFromOscColor(data: string): DetectedTheme | undefined {
  const rgb = parseOscRgb(data);
  if (!rgb) return undefined;
  const luminance = 0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b;
  return luminance > 0.5 ? 'light' : 'dark';
}

/**
 * Sends an OSC 11 query (`ESC ] 11 ; ? BEL`) to the terminal and waits
 * for the response containing the background colour.
 *
 * The caller is responsible for having stdin in raw mode with an active
 * consumer (so the stream is in flowing mode). This probe only attaches
 * an extra listener to parse the OSC 11 response — it does NOT flip raw
 * mode or resume/pause stdin, because doing so interleaves with other
 * early-startup stdin consumers (kitty protocol detection, early input
 * capture) and causes terminal response bytes to leak into the TUI.
 *
 * Returns `undefined` when stdin/stdout is not a TTY or when no response
 * arrives within {@link OSC11_TIMEOUT_MS}.
 *
 * 日本語
 * ターミナルに OSC 11 問い合わせ（`ESC ] 11 ; ? BEL`）を送り、背景色を含む応答を待つ。
 *
 * 呼び出し側は、標準入力（stdin）を raw モードにし、データを読み取る消費者が動いている状態
 * （ストリームがフローイングモード）にしておく責任がある。このプローブは OSC 11 の応答を解析するための
 * リスナーを 1 つ追加するだけで、raw モードの切り替えや stdin の resume/pause は行わない。
 * それを行うと起動直後に stdin を使う他の処理（kitty キーボードプロトコルの検出、起動直後の入力の取り込み）
 * と処理が交錯し、ターミナルの応答バイトが TUI に漏れ出してしまうためである。
 *
 * stdin/stdout が TTY でない場合や、{@link OSC11_TIMEOUT_MS} 以内に応答が来ない場合は `undefined` を返す。
 *
 * 【補足】非同期処理の流れ:
 *   1. Promise を作り、stdin に 'data' イベントのリスナー onData を登録する。
 *   2. stdout に問い合わせシーケンスを書き込む。
 *   3. 受信データをバッファに蓄積し、応答パターンに一致したら finish() で解決する。
 *   4. タイムアウト（setTimeout）が先に来たら undefined で解決する。
 *   finish() は resolved フラグで二重実行を防ぎ、タイマー解除とリスナー除去（後片付け）を必ず行う。
 */
export function detectOsc11Theme(): Promise<DetectedTheme | undefined> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    return Promise.resolve(undefined);
  }

  return new Promise<DetectedTheme | undefined>((resolve) => {
    const stdin = process.stdin;
    let resolved = false;
    let buffer = '';

    const finish = (result: DetectedTheme | undefined) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timer);
      stdin.removeListener('data', onData);
      resolve(result);
    };

    const timer = setTimeout(() => finish(undefined), OSC11_TIMEOUT_MS);

    const onData = (data: Buffer) => {
      buffer += data.toString();
      // OSC response: ESC ] 11 ; <data> BEL  or  ESC ] 11 ; <data> ST
      // OSC 応答の形式: ESC ] 11 ; <data> BEL または ESC ] 11 ; <data> ST（ST は ESC \ で表す終端文字）
      // 【補足】応答は複数回の 'data' イベントに分割されて届くことがあるため、buffer に連結してから照合する。
      // eslint-disable-next-line no-control-regex
      const match = /\x1b\]11;(.*?)(?:\x07|\x1b\\)/.exec(buffer);
      if (match) {
        finish(themeFromOscColor(match[1]!));
      }
    };

    stdin.on('data', onData);
    process.stdout.write('\x1b]11;?\x07');
  });
}

// ---------------------------------------------------------------------------
// Synchronous detection helpers
// ---------------------------------------------------------------------------
// 同期的に判定するヘルパー関数群

/**
 * Detects the macOS system appearance using `defaults read -g AppleInterfaceStyle`.
 * Returns 'dark' if Dark Mode is active, 'light' when `defaults` reports the key
 * is missing (the canonical macOS Light Mode signal), and undefined for any
 * other failure (timeout, `defaults` not on PATH, killed by signal, …) so the
 * caller can continue its fallback chain instead of pinning to Light.
 * Returns undefined on non-macOS platforms.
 *
 * 日本語
 * `defaults read -g AppleInterfaceStyle` を使って macOS のシステム外観を判定する。
 * ダークモードなら 'dark'、`defaults` がキーが存在しないと報告した場合（macOS のライトモードを示す正規のシグナル）
 * は 'light' を返す。それ以外の失敗（タイムアウト、PATH に `defaults` がない、シグナルで強制終了された等）では
 * undefined を返し、呼び出し側がライトに固定せず次の判定手段へ進めるようにする。
 * macOS 以外のプラットフォームでは undefined を返す。
 * 【補足】execSync は子プロセスを同期実行する（完了までイベントループをブロックする）。
 * timeout: 3000 で最大 3 秒に制限している。コマンドが非 0 で終了すると例外が投げられる。
 */
export function detectMacOSTheme(): DetectedTheme | undefined {
  if (process.platform !== 'darwin') {
    return undefined;
  }

  try {
    const result = execSync('defaults read -g AppleInterfaceStyle', {
      encoding: 'utf-8',
      timeout: 3000,
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();

    return result.toLowerCase() === 'dark' ? 'dark' : 'light';
  } catch (error) {
    const err = error as { stderr?: string | Buffer; message?: string };
    const stderr =
      typeof err.stderr === 'string'
        ? err.stderr
        : (err.stderr?.toString?.() ?? '');
    const message = err.message ?? '';
    // Only the explicit "… does not exist" error confirms Light Mode. Any
    // other failure is inconclusive — returning undefined lets the caller
    // fall through to the next detection layer (or the default-dark).
    //
    // 日本語
    // 明示的な「… does not exist」エラーだけがライトモードを確定させる。
    // それ以外の失敗は判断材料にならないため、undefined を返して呼び出し側が
    // 次の判定手段（または既定の dark）へ進めるようにする。
    if (/does not exist/i.test(stderr) || /does not exist/i.test(message)) {
      return 'light';
    }
    return undefined;
  }
}

/**
 * Detects theme from the COLORFGBG environment variable.
 *
 * COLORFGBG is set by some terminals (e.g., rxvt, xterm, iTerm2, Konsole)
 * in the format "foreground;background" where values are ANSI color indices (0-15).
 *
 * A dark background (0-6, 8) → dark theme.
 * A light background (7, 9-15) → light theme.
 *
 * 日本語
 * 環境変数 COLORFGBG からテーマを判定する。
 *
 * COLORFGBG は一部のターミナル（rxvt、xterm、iTerm2、Konsole など）が「前景色;背景色」の形式で設定し、
 * 値は ANSI カラーのインデックス（0〜15）である。
 *
 * 暗い背景（0〜6、8）→ dark テーマ。
 * 明るい背景（7、9〜15）→ light テーマ。
 * 【補足】「15;0」や「0;default;15」のように要素数が変わる場合があるため、最後の要素を背景色として扱う。
 * 数値として解釈できない場合は undefined。
 */
export function detectFromColorFgBg(): DetectedTheme | undefined {
  const colorFgBg = process.env['COLORFGBG'];
  if (!colorFgBg) {
    return undefined;
  }

  const parts = colorFgBg.split(';');
  const bgStr = parts[parts.length - 1];
  if (bgStr === undefined) {
    return undefined;
  }

  const bg = parseInt(bgStr, 10);
  if (isNaN(bg)) {
    return undefined;
  }

  if (bg === 7 || (bg >= 9 && bg <= 15)) {
    return 'light';
  }

  return 'dark';
}

// ---------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------
// 公開エントリーポイント

/**
 * Synchronous theme detection (for theme dialog live-preview).
 *
 * Order: COLORFGBG → macOS system appearance → default dark.
 *
 * 日本語
 * 同期的なテーマ判定（テーマ選択ダイアログのライブプレビュー用）。
 *
 * 判定順序: COLORFGBG → macOS のシステム外観 → 既定の dark。
 * 【補足】OSC 11 は非同期で stdin の状態にも依存するため、この同期版では使わない。
 * theme-manager.ts の ThemeManager から、起動時の非同期判定結果がない場合のフォールバックとして呼ばれる。
 */
export function detectTerminalTheme(): DetectedTheme {
  const colorFgBgResult = detectFromColorFgBg();
  if (colorFgBgResult) {
    debugLogger.info(`Detected theme from COLORFGBG: ${colorFgBgResult}`);
    return colorFgBgResult;
  }

  const macResult = detectMacOSTheme();
  if (macResult) {
    debugLogger.info(
      `Detected theme from macOS system appearance: ${macResult}`,
    );
    return macResult;
  }

  debugLogger.info('Could not detect terminal theme, defaulting to dark');
  return 'dark';
}

/**
 * Asynchronous theme detection (for startup).
 *
 * Checks cheap synchronous sources first (COLORFGBG) so we never pay the
 * ~200 ms OSC 11 timeout when a fast answer is already available.  OSC 11 is
 * tried only when no synchronous source provides an answer.
 *
 * Order: COLORFGBG → OSC 11 → macOS system appearance → default dark.
 *
 * 日本語
 * 非同期のテーマ判定（起動時用）。
 *
 * まず低コストな同期の判定手段（COLORFGBG）を調べ、すぐに答えが得られる場合は
 * OSC 11 の約 200ms のタイムアウトを待たずに済むようにする。OSC 11 は同期の手段で答えが得られなかった
 * 場合にだけ試す。
 *
 * 判定順序: COLORFGBG → OSC 11 → macOS のシステム外観 → 既定の dark。
 */
export async function detectTerminalThemeAsync(): Promise<DetectedTheme> {
  // Fast path: COLORFGBG is instant and terminal-specific.
  // 高速経路: COLORFGBG は即座に読め、ターミナル固有の情報である。
  const colorFgBgResult = detectFromColorFgBg();
  if (colorFgBgResult) {
    debugLogger.info(
      `Detected theme from COLORFGBG (async path): ${colorFgBgResult}`,
    );
    return colorFgBgResult;
  }

  // OSC 11 directly reads the terminal background colour.  It is the most
  // universal method but requires a TTY and may block up to OSC11_TIMEOUT_MS.
  //
  // 日本語
  // OSC 11 はターミナルの背景色を直接読み取る。最も汎用的な方法だが TTY が必要で、
  // 最大 OSC11_TIMEOUT_MS だけ待たされる可能性がある。
  const osc11Result = await detectOsc11Theme();
  if (osc11Result) {
    debugLogger.info(
      `Detected theme from OSC 11 background query: ${osc11Result}`,
    );
    return osc11Result;
  }

  // Remaining synchronous fallbacks (macOS → default dark).
  // 残りの同期的なフォールバック（macOS → 既定の dark）。
  const macResult = detectMacOSTheme();
  if (macResult) {
    debugLogger.info(
      `Detected theme from macOS system appearance: ${macResult}`,
    );
    return macResult;
  }

  debugLogger.info('Could not detect terminal theme, defaulting to dark');
  return 'dark';
}
