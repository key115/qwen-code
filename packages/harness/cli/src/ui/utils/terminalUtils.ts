/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import process from 'node:process';
import { getTuiEnvironment } from './tuiEnvironment.js';

// 【補足】このファイルの役割: 実行中の端末（ターミナル）の能力を環境変数から判定する
// 小さなユーティリティ群。色深度（TrueColor/256 色）、macOS ターミナル.app か、SSH 経由か、
// Unicode の罫線・記号を描けるか、を返す。
// 主な利用先: isLowColorDepth → ui/components/shared/InputFrame.tsx、
// isAppleTerminal → ui/contexts/KeypressContext.tsx・ui/utils/terminalSetup.ts、
// isSSH → ui/utils/terminalSetup.ts・ui/utils/commandUtils.ts、
// isUnicodeSupported → ui/utils/figures.ts・ui/utils/borderStyles.ts・ink/render-border.ts。
// 判定結果はプロセス内で変わらない前提でモジュール変数にキャッシュし、
// テスト用に reset*Cache() でキャッシュを消せるようにしている。

// 【補足】GNU screen（またはその互換層）の中で動いているかを判定する。
// screen はセッション内で STY 環境変数を設定し、TERM を screen / screen-* にする。
// screen は 24 ビット色をそのまま通さないことがあるため、後続の色深度判定で 8 ビットに抑える。
function isGnuScreenCompatibilityLayer(): boolean {
  if (process.env['STY']) {
    return true;
  }

  // tmux often reports TERM=screen-256color, but it has separate passthrough
  // behavior and is handled by the tmux-specific color clamp.
  // tmux は TERM を screen-256color とすることが多いが、端末への通過動作は別なので、色数の制限は tmux 専用の処理で扱う。
  if (process.env['TMUX']) {
    return false;
  }

  const term = process.env['TERM'] ?? '';
  const termcap = process.env['TERMCAP'] ?? '';
  return (
    term === 'screen' ||
    term.startsWith('screen-') ||
    termcap.startsWith('SC|screen|')
  );
}

// 【補足】起動時に configureTuiEnvironment() で trueColor: true が明示されていれば、
// screen 内でも TrueColor を信用する（色数を落とさない）。
function shouldTrustGnuScreenTrueColor(): boolean {
  return getTuiEnvironment().trueColor === true;
}

function shouldUseGnuScreenColorFallback(): boolean {
  return isGnuScreenCompatibilityLayer() && !shouldTrustGnuScreenTrueColor();
}

/**
 * Returns the color depth of the current terminal.
 * Returns 24 (TrueColor) if unknown or not a TTY.
 *
 * process.stdout.getColorDepth() can underreport in alternate-screen / CC Ink
 * environments because the WriteStream may not recognize COLORTERM or TERM
 * environment variables. We check those explicitly as overrides.
 */
// 現在の端末の色深度を返す。
// 不明な場合や TTY でない場合は24ビット（TrueColor）。
// 代替画面や CC Ink では WriteStream が COLORTERM や TERM を認識せず、process.stdout.getColorDepth() が実際より少ない色数を返すことがあるため、環境変数も明示的に確認する。
// 【補足】判定の優先順位:
// 1. COLORTERM が truecolor/24bit → 24（screen 内で信用しない場合を除く）
// 2. TERM に 256color を含む → 通常は 24、screen 内なら 8
// 3. それ以外は Node.js の process.stdout.getColorDepth() の値（screen 内なら最大 8）
// 戻り値はビット数（1/4/8/24）で、isLowColorDepth() などで色の代替表示の要否に使う。
export function getColorDepth(): number {
  const useGnuScreenColorFallback = shouldUseGnuScreenColorFallback();

  // COLORTERM=truecolor is the de-facto standard signal for 24-bit support.
  // Many terminals set this (iTerm2, GNOME Terminal, VS Code, etc.).
  // COLORTERM=truecolor は24ビット色対応を表す事実上の標準で、iTerm2、GNOME Terminal、VS Code など多くの端末が設定する。
  if (
    !useGnuScreenColorFallback &&
    (process.env['COLORTERM'] === 'truecolor' ||
      process.env['COLORTERM'] === '24bit')
  ) {
    return 24;
  }
  // TERM containing 256color signals at least 8-bit (256-color) support.
  // TERM に 256color が含まれれば、少なくとも8ビット（256色）に対応する。
  const term = process.env['TERM'] ?? '';
  if (term.includes('256color')) {
    if (useGnuScreenColorFallback) {
      return 8;
    }
    // 256-color is 8-bit, but most 256-color terminals also support truecolor.
    // Return 24 to avoid falsely triggering low-color fallbacks.
    // 256色は8ビットだが、それに対応する端末の多くは TrueColor も扱える。
    // 少ない色数向けの代替表示に誤って切り替えないよう 24 を返す。
    return 24;
  }
  const stdoutDepth = process.stdout.getColorDepth
    ? process.stdout.getColorDepth()
    : 24;
  return useGnuScreenColorFallback ? Math.min(stdoutDepth, 8) : stdoutDepth;
}

/**
 * Returns true if the terminal has low color depth (less than 24-bit).
 */
// 端末の色深度が24ビット未満なら true を返す。
export function isLowColorDepth(): boolean {
  return getColorDepth() < 24;
}

let cachedIsAppleTerminal: boolean | undefined;

/**
 * Returns true if the current terminal is macOS Terminal.app.
 * Used for terminal-specific keyboard modifier handling.
 */
// 現在の端末が macOS のターミナル.app なら true を返す。
// 端末固有の修飾キー処理で使う。
export function isAppleTerminal(): boolean {
  if (cachedIsAppleTerminal !== undefined) {
    return cachedIsAppleTerminal;
  }
  cachedIsAppleTerminal = process.env['TERM_PROGRAM'] === 'Apple_Terminal';
  return cachedIsAppleTerminal;
}

/**
 * Resets the cached Apple Terminal detection value.
 * Primarily used for testing.
 */
// Apple のターミナルの判定キャッシュをリセットする。
// 主にテスト用。
export function resetAppleTerminalCache(): void {
  cachedIsAppleTerminal = undefined;
}

let cachedIsSSH: boolean | undefined;

/**
 * Returns true if the current session is running over SSH.
 * SSH sessions often have limited terminal protocol support — e.g. Alt+Enter
 * may produce a bare \r instead of the expected escape sequence, and modifier
 * keys on Enter may not be distinguishable.
 */
// SSH 経由のセッションなら true を返す。
// SSH では利用できる端末プロトコルが限られることが多く、たとえば Alt+Enter が本来のエスケープシーケンスではなく CR だけで届き、修飾付き Enter を識別できない場合がある。
export function isSSH(): boolean {
  if (cachedIsSSH !== undefined) {
    return cachedIsSSH;
  }
  cachedIsSSH = Boolean(
    process.env['SSH_TTY'] ||
      process.env['SSH_CONNECTION'] ||
      process.env['SSH_CLIENT'],
  );
  return cachedIsSSH;
}

/**
 * Resets the cached SSH detection value.
 * Primarily used for testing.
 */
// SSH 判定のキャッシュをリセットする。
// 主にテスト用。
export function resetSSHCache(): void {
  cachedIsSSH = undefined;
}

// 【補足】false の場合、figures.ts や borderStyles.ts は ASCII の代替文字
// （例: ╭ の代わりに +）を使い、文字化けを避ける。
let cachedIsUnicodeSupported: boolean | undefined;

/**
 * Returns true if the terminal supports Unicode box-drawing and symbol
 * characters beyond the basic ASCII / CP437 range.
 *
 * On non-Windows platforms, Unicode is assumed supported (except the raw
 * Linux virtual console, `TERM=linux`).
 *
 * On Windows, we check for modern terminal emulators that have full Unicode
 * support. Legacy Windows CMD / conhost with raster fonts cannot render
 * characters like ╭╮╰╯╌╎❯●▶ and will show garbled output.
 *
 * This follows the detection logic from the `is-unicode-supported` npm
 * package with additional checks for common terminal emulators.
 */
// ASCII や CP437 の基本的な範囲を超える Unicode の罫線や記号を描ける端末なら true を返す。
// Windows 以外では、TERM=linux の Linux 仮想コンソールを除き対応しているとみなす。
// Windows では Unicode に対応する新しい端末エミュレーターかを調べる。
// ラスターフォントを使う従来の CMD や conhost は原文の例の罫線や記号を表示できず、文字化けする。
// npm の is-unicode-supported の判定を基に、よく使う端末の確認を追加している。
export function isUnicodeSupported(): boolean {
  if (cachedIsUnicodeSupported !== undefined) {
    return cachedIsUnicodeSupported;
  }

  if (process.platform !== 'win32') {
    // The Linux virtual console (not a terminal emulator) has limited glyph
    // support. Everything else on macOS / Linux is assumed Unicode-capable.
    // 端末エミュレーターとは異なり、Linux の仮想コンソールで描ける字形は限られる。
    // macOS と Linux のほかの環境は Unicode 対応とみなす。
    cachedIsUnicodeSupported = process.env['TERM'] !== 'linux';
    return cachedIsUnicodeSupported;
  }

  // --- Windows-specific detection ---
  // Windows 固有の判定。

  cachedIsUnicodeSupported =
    // Windows Terminal (modern, full Unicode)
    // Unicode を全面的に扱える新しい Windows Terminal。
    Boolean(process.env['WT_SESSION']) ||
    // VS Code integrated terminal
    // VS Code の統合端末。
    process.env['TERM_PROGRAM'] === 'vscode' ||
    // ConEmu / Cmder
    // ConEmu と Cmder。
    process.env['ConEmuANSI'] === 'ON' ||
    Boolean(process.env['ConEmuTask']) ||
    // Terminus (Sublime Text plugin)
    // Sublime Text プラグインの Terminus。
    Boolean(process.env['TERMINUS_SUBLIME']) ||
    process.env['TERM_PROGRAM'] === 'Terminus-Sublime' ||
    // JetBrains terminal
    // JetBrains の端末。
    process.env['TERMINAL_EMULATOR'] === 'JetBrains-JediTerm' ||
    // mintty (Git for Windows default), MSYS2, Cygwin — these set TERM
    // Git for Windows で既定の mintty、MSYS2、Cygwin は TERM を設定する。
    process.env['TERM'] === 'xterm-256color' ||
    process.env['TERM'] === 'xterm' ||
    // Alacritty
    // Alacritty の端末。
    process.env['TERM'] === 'alacritty' ||
    // WezTerm
    // WezTerm の端末。
    process.env['TERM_PROGRAM'] === 'WezTerm' ||
    // Hyper terminal
    // Hyper の端末。
    process.env['TERM_PROGRAM'] === 'Hyper' ||
    // Tabby terminal
    // Tabby の端末。
    process.env['TERM_PROGRAM'] === 'Tabby';

  return cachedIsUnicodeSupported;
}

/**
 * Resets the cached Unicode support detection value.
 * Primarily used for testing.
 */
// Unicode 対応判定のキャッシュをリセットする。
// 主にテスト用。
export function resetUnicodeSupportCache(): void {
  cachedIsUnicodeSupported = undefined;
}
