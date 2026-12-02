/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import {
  runLogger,
  enableKittyKeyboardProtocol,
  disableKittyKeyboardProtocol,
  enableModifyOtherKeys,
  disableModifyOtherKeys,
  enableBracketedPasteMode,
  disableBracketedPasteMode,
  disableMouseEvents,
} from '@qwen-code/core';
import { parseColor } from '../themes/color-utils.js';

export type TerminalBackgroundColor = string | undefined;

const TERMINAL_CLEANUP_SEQUENCE =
  '\x1b[<u\x1b[>4;0m\x1b[?2004l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l';

export function cleanupTerminalOnExit() {
  try {
    if (process.stdout?.fd !== undefined) {
      fs.writeSync(process.stdout.fd, TERMINAL_CLEANUP_SEQUENCE);
      return;
    }
  } catch (e) {
    runLogger.warn('Failed to synchronously cleanup terminal modes:', e);
  }

  disableKittyKeyboardProtocol();
  disableModifyOtherKeys();
  disableBracketedPasteMode();
  disableMouseEvents();
}

export class TerminalCapabilityManager {
  private static instance: TerminalCapabilityManager | undefined;

  private static readonly KITTY_QUERY = '\x1b[?u';
  private static readonly OSC_11_QUERY = '\x1b]11;?\x1b\\';
  private static readonly TERMINAL_NAME_QUERY = '\x1b[>q';
  private static readonly DEVICE_ATTRIBUTES_QUERY = '\x1b[c';
  private static readonly MODIFY_OTHER_KEYS_QUERY = '\x1b[>4;?m';
  private static readonly HIDDEN_MODE = '\x1b[8m';
  private static readonly CLEAR_LINE_AND_RETURN = '\x1b[2K\r';
  private static readonly RESET_ATTRIBUTES = '\x1b[0m';

  /**
   * Triggers a terminal background color query.
   * @param stdout The stdout stream to write to.
   */
  // 指定された標準出力ストリームに問い合わせを書き込み、端末の背景色を調べる。
  static queryBackgroundColor(stdout: {
    write: (data: string) => void | boolean;
  }): void {
    stdout.write(TerminalCapabilityManager.OSC_11_QUERY);
  }

  // Kitty keyboard flags: CSI ? flags u
  // Kitty のキーボードフラグを返す CSI 応答。
  // eslint-disable-next-line no-control-regex
  private static readonly KITTY_REGEX = /\x1b\[\?(\d+)u/;
  // Terminal Name/Version response: DCS > | text ST (or BEL)
  // 端末名とバージョンを返す DCS 応答。
  // ST または BEL で終わる。
  // eslint-disable-next-line no-control-regex
  private static readonly TERMINAL_NAME_REGEX = /\x1bP>\|(.+?)(\x1b\\|\x07)/;
  // Primary Device Attributes: CSI ? ID ; ... c
  // 端末の主デバイス属性を返す CSI 応答。
  // eslint-disable-next-line no-control-regex
  private static readonly DEVICE_ATTRIBUTES_REGEX = /\x1b\[\?(\d+)(;\d+)*c/;
  // OSC 11 response: OSC 11 ; rgb:rrrr/gggg/bbbb ST (or BEL)
  // RGB 形式で背景色を返す OSC 11 応答。
  // ST または BEL で終わる。
  static readonly OSC_11_REGEX =
    // eslint-disable-next-line no-control-regex
    /\x1b\]11;rgb:([0-9a-fA-F]{1,4})\/([0-9a-fA-F]{1,4})\/([0-9a-fA-F]{1,4})(\x1b\\|\x07)/;
  // modifyOtherKeys response: CSI > 4 ; level m
  // modifyOtherKeys のレベルを返す CSI 応答。
  // eslint-disable-next-line no-control-regex
  private static readonly MODIFY_OTHER_KEYS_REGEX = /\x1b\[>4;(\d+)m/;

  /**
   * Known ANSI color indices → approximate hex values.
   * Used by $COLORFGBG seed detection. Indices 0–7 are standard colors,
   * 8–15 are bright variants.
   */
  // 既知の ANSI 色の添字と、近似する16進数の色の対応。
  // COLORFGBG による初期判定で使う。
  // 0～7 は標準色、8～15 はその明るい色。
  private static readonly ANSI_BG_COLORS: Record<number, string> = {
    0: '#000000', // Black（黒。）
    1: '#800000', // Red（赤。）
    2: '#008000', // Green（緑。）
    3: '#808000', // Yellow/Brown（黄または茶。）
    4: '#000080', // Blue（青。）
    5: '#800080', // Magenta（マゼンタ。）
    6: '#008080', // Cyan（シアン。）
    7: '#c0c0c0', // White (light gray)（白（薄い灰色）。）
    8: '#808080', // Bright Black (dark gray)（明るい黒（濃い灰色）。）
    9: '#ff0000', // Bright Red（明るい赤。）
    10: '#00ff00', // Bright Green（明るい緑。）
    11: '#ffff00', // Bright Yellow（明るい黄。）
    12: '#0000ff', // Bright Blue（明るい青。）
    13: '#ff00ff', // Bright Magenta（明るいマゼンタ。）
    14: '#00ffff', // Bright Cyan（明るいシアン。）
    15: '#ffffff', // Bright White（明るい白。）
  };

  private detectionComplete = false;
  private terminalBackgroundColor: TerminalBackgroundColor;
  private kittySupported = false;
  private kittyEnabled = false;
  private modifyOtherKeysSupported = false;
  private terminalName: string | undefined;
  private drainHandler: ((data: Buffer) => void) | undefined;
  private detectionPromise: Promise<void> | undefined;

  private constructor() {
    // Seed terminal background from $COLORFGBG synchronously.
    // This env var is set by some terminals (rxvt, Konsole, iTerm2) and gives
    // us an immediate best-effort guess before the async OSC 11 query completes.
    // Format: "fg;bg" or "fg;other;bg" — the last component is the bg index.
    // 一部の端末（rxvt、Konsole、iTerm2）が設定する環境変数 COLORFGBG を同期的に読み、非同期の OSC 11 問い合わせが終わる前に背景色を推定する。
    // 値は前景色と背景色、またはその間に別の値を挟む形式で、最後の要素が背景色の添字。
    this.terminalBackgroundColor =
      TerminalCapabilityManager.detectFromColorFgBg();
    if (this.terminalBackgroundColor) {
      runLogger.log(
        `Seeded terminal background from $COLORFGBG: ${this.terminalBackgroundColor}`,
      );
    }
  }

  /**
   * Detect dark/light from $COLORFGBG environment variable.
   * Returns an approximate hex color for the ANSI index, or undefined
   * if the variable is absent or unparseable.
   */
  // 環境変数 COLORFGBG から暗い背景か明るい背景かを判定する。
  // ANSI の添字に近い16進数の色を返し、変数がないか解析できなければ undefined を返す。
  private static detectFromColorFgBg(): string | undefined {
    const colorfgbg = process.env['COLORFGBG'];
    if (!colorfgbg) return undefined;
    const parts = colorfgbg.split(';');
    const bg = parts[parts.length - 1];
    if (bg === undefined || bg === '') return undefined;
    const bgNum = Number(bg);
    if (!Number.isInteger(bgNum) || bgNum < 0 || bgNum > 15) return undefined;
    return TerminalCapabilityManager.ANSI_BG_COLORS[bgNum];
  }

  static getInstance(): TerminalCapabilityManager {
    if (!this.instance) {
      this.instance = new TerminalCapabilityManager();
    }
    return this.instance;
  }

  static resetInstanceForTesting(): void {
    this.instance = undefined;
  }

  /**
   * Detects terminal capabilities (Kitty protocol support, terminal name,
   * background color).
   * This should be called once at app startup.
   */
  // アプリの起動時に一度呼び、Kitty プロトコルの対応状況、端末名、背景色を検出する。
  async detectCapabilities(): Promise<void> {
    if (this.detectionComplete) return;
    if (this.detectionPromise) return this.detectionPromise;

    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      this.detectionComplete = true;
      return;
    }

    process.off('exit', cleanupTerminalOnExit);
    process.off('SIGTERM', cleanupTerminalOnExit);
    process.off('SIGINT', cleanupTerminalOnExit);
    process.on('exit', cleanupTerminalOnExit);
    process.on('SIGTERM', cleanupTerminalOnExit);
    process.on('SIGINT', cleanupTerminalOnExit);

    this.detectionPromise = new Promise((resolve) => {
      const originalRawMode = process.stdin.isRaw;
      if (!originalRawMode) {
        process.stdin.setRawMode(true);
      }

      let buffer = '';
      let kittyKeyboardReceived = false;
      let terminalNameReceived = false;
      let deviceAttributesReceived = false;
      let bgReceived = false;
      let modifyOtherKeysReceived = false;
      // eslint-disable-next-line prefer-const
      let timeoutId: NodeJS.Timeout;

      const cleanup = () => {
        if (timeoutId) {
          clearTimeout(timeoutId);
        }
        process.stdin.removeListener('data', onData);

        if (originalRawMode) {
          // Continue swallowing terminal response bytes until the interactive UI
          // takes over stdin. Windows ConPTY can deliver probe response fragments
          // after the DA1 sentinel, so a single synchronous read is not enough.
          // 対話 UI が stdin を引き受けるまで端末応答のバイトを読み捨てる。
          // Windows の ConPTY では DA1 の終端の目印より後で応答の断片が届く場合があるため、同期的に1回読むだけでは足りない。
          this.startDraining();
        } else {
          // Standalone/non-raw callers do not have a known Ink handoff point.
          // Preserve the previous best-effort cleanup before restoring cooked mode.
          // 単独で呼ぶ場合や raw モード外では、Ink に引き渡す時点が決まっていない。
          // 通常の入力モードに戻す前に、従来どおり可能な範囲で後片付けする。
          try {
            if (process.stdin.isRaw) {
              process.stdin.read();
            }
          } catch {
            // Non-fatal: if read() throws, move on with cleanup.
            // read() の失敗は致命的ではないので、後片付けを続ける。
          }
        }

        if (!originalRawMode) {
          process.stdin.setRawMode(false);
        }
        this.detectionComplete = true;
        this.detectionPromise = undefined;
        resolve();
      };

      // A somewhat long timeout is acceptable as all terminals should respond
      // to the device attributes query used as a sentinel.
      // 終端の目印に使うデバイス属性の問い合わせにはすべての端末が応答する想定なので、タイムアウトは多少長くしてよい。
      timeoutId = setTimeout(cleanup, 1000);

      const onData = (data: Buffer) => {
        buffer += data.toString();

        // Check OSC 11
        // OSC 11 の応答を調べる。
        if (!bgReceived) {
          const match = buffer.match(TerminalCapabilityManager.OSC_11_REGEX);
          if (match) {
            bgReceived = true;
            this.terminalBackgroundColor = parseColor(
              match[1],
              match[2],
              match[3],
            );
            runLogger.log(
              `Detected terminal background color: ${this.terminalBackgroundColor}`,
            );
          }
        }

        if (
          !kittyKeyboardReceived &&
          TerminalCapabilityManager.KITTY_REGEX.test(buffer)
        ) {
          kittyKeyboardReceived = true;
          this.kittySupported = true;
        }

        // check for modifyOtherKeys support
        // modifyOtherKeys に対応しているか調べる。
        if (!modifyOtherKeysReceived) {
          const match = buffer.match(
            TerminalCapabilityManager.MODIFY_OTHER_KEYS_REGEX,
          );
          if (match) {
            modifyOtherKeysReceived = true;
            const level = parseInt(match[1], 10);
            this.modifyOtherKeysSupported = level >= 2;
            runLogger.log(
              `Detected modifyOtherKeys support: ${this.modifyOtherKeysSupported} (level ${level})`,
            );
          }
        }

        // Check for Terminal Name/Version response.
        // 端末名とバージョンの応答を調べる。
        if (!terminalNameReceived) {
          const match = buffer.match(
            TerminalCapabilityManager.TERMINAL_NAME_REGEX,
          );
          if (match) {
            terminalNameReceived = true;
            this.terminalName = match[1];

            runLogger.log(`Detected terminal name: ${this.terminalName}`);
          }
        }

        // We use the Primary Device Attributes response as a sentinel to know
        // that the terminal has processed all our queries. Since we send it
        // last, receiving it means we can stop waiting.
        // すべての問い合わせを端末が処理した目印として主デバイス属性の応答を使う。
        // この問い合わせは最後に送るので、受け取った時点で待機を終えられる。
        if (!deviceAttributesReceived) {
          const match = buffer.match(
            TerminalCapabilityManager.DEVICE_ATTRIBUTES_REGEX,
          );
          if (match) {
            deviceAttributesReceived = true;
            cleanup();
          }
        }
      };

      process.stdin.on('data', onData);

      try {
        fs.writeSync(
          process.stdout.fd,
          // Use hidden mode to prevent potential "m" character from being printed
          // to the terminal during startup when querying for modifyOtherKeys.
          // This can happen on some terminals that might echo the query or
          // malform the response. We hide the output, send queries, then
          // immediately clear the line and reset attributes.
          // modifyOtherKeys の問い合わせをエコーしたり不正な形式で返したりする端末では、起動時に m の文字が見えることがある。
          // それを防ぐため出力を隠して問い合わせを送り、すぐに行を消去して属性を戻す。
          TerminalCapabilityManager.HIDDEN_MODE +
            TerminalCapabilityManager.KITTY_QUERY +
            TerminalCapabilityManager.OSC_11_QUERY +
            TerminalCapabilityManager.TERMINAL_NAME_QUERY +
            TerminalCapabilityManager.MODIFY_OTHER_KEYS_QUERY +
            TerminalCapabilityManager.DEVICE_ATTRIBUTES_QUERY +
            TerminalCapabilityManager.CLEAR_LINE_AND_RETURN +
            TerminalCapabilityManager.RESET_ATTRIBUTES,
        );
      } catch (e) {
        runLogger.warn('Failed to write terminal capability queries:', e);
        cleanup();
      }
    });
    return this.detectionPromise;
  }

  private startDraining(): void {
    this.stopDraining();
    this.drainHandler = () => {};
    process.stdin.on('data', this.drainHandler);
  }

  stopDraining(): void {
    if (!this.drainHandler) {
      return;
    }

    process.stdin.removeListener('data', this.drainHandler);
    this.drainHandler = undefined;
  }

  enableSupportedModes() {
    try {
      if (this.kittySupported) {
        runLogger.log('Enabling Kitty keyboard protocol');
        enableKittyKeyboardProtocol();
        this.kittyEnabled = true;
      } else if (this.modifyOtherKeysSupported) {
        runLogger.log('Enabling modifyOtherKeys');
        enableModifyOtherKeys();
      }
      // Always enable bracketed paste since it'll be ignored if unsupported.
      // 開始と終了を通知する貼り付けモードは、未対応端末なら無視されるため常に有効にする。
      enableBracketedPasteMode();
    } catch (e) {
      runLogger.warn('Failed to enable keyboard protocols:', e);
    }
  }

  getTerminalBackgroundColor(): TerminalBackgroundColor {
    return this.terminalBackgroundColor;
  }

  getTerminalName(): string | undefined {
    return this.terminalName;
  }

  isKittyProtocolEnabled(): boolean {
    return this.kittyEnabled;
  }

  /**
   * Returns true if the terminal can reliably distinguish modified Enter
   * (Shift+Enter, Ctrl+Enter, Alt+Enter) from a plain Enter keypress.
   *
   * Terminals that support the Kitty keyboard protocol or xterm's
   * modifyOtherKeys (level 2+) encode modifier state in the escape
   * sequence, so the parser can tell them apart. Without either
   * protocol, the terminal sends a bare CR/LF for all Enter variants
   * and the modifier information is lost.
   *
   * When this returns false, callers should fall back to alternative
   * newline methods (Ctrl+J, backslash+Enter) and adjust user-facing
   * hints accordingly.
   */
  // Shift、Ctrl、Alt 付きの Enter を通常の Enter と確実に識別できる端末なら true を返す。
  // Kitty キーボードプロトコルや xterm の modifyOtherKeys のレベル2以上では、エスケープシーケンスに修飾キー情報が入り識別できる。
  // どちらもなければ各 Enter は CR や LF だけで届き、修飾状態が失われる。
  // false の場合は Ctrl+J やバックスラッシュ＋Enter など別の改行操作を使い、ユーザー向けの案内も合わせる。
  canDistinguishModifiedEnter(): boolean {
    return this.kittyEnabled || this.modifyOtherKeysSupported;
  }

  isGhosttyTerminal(env: NodeJS.ProcessEnv = process.env): boolean {
    const termProgram = env['TERM_PROGRAM']?.toLowerCase();
    const term = env['TERM']?.toLowerCase();
    const name = this.getTerminalName()?.toLowerCase();

    return !!(
      name?.includes('ghostty') ||
      termProgram?.includes('ghostty') ||
      term?.includes('ghostty')
    );
  }

  supportsOsc9Notifications(env: NodeJS.ProcessEnv = process.env): boolean {
    if (env['WT_SESSION']) {
      return false;
    }

    return (
      this.hasOsc9TerminalSignature(this.getTerminalName()) ||
      this.hasOsc9TerminalSignature(env['TERM_PROGRAM']) ||
      this.hasOsc9TerminalSignature(env['TERM'])
    );
  }

  private hasOsc9TerminalSignature(value: string | undefined): boolean {
    if (!value) {
      return false;
    }

    const normalized = value.toLowerCase();
    return (
      normalized.includes('wezterm') ||
      normalized.includes('ghostty') ||
      normalized.includes('iterm') ||
      normalized.includes('kitty')
    );
  }
}

export const terminalCapabilityManager =
  TerminalCapabilityManager.getInstance();
