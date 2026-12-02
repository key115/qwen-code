/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import type { Writable } from 'stream';
import { env } from './stubs/env.js';
import {
  getClearTerminalSequence,
  getEraseViewportSequence,
} from './clearTerminal.js';
import type { Diff } from './frame.js';
import {
  clampCursorMoveY,
  cursorMove,
  cursorTo,
  eraseLines,
} from './termio/csi.js';
import { BSU, ESU, HIDE_CURSOR, SHOW_CURSOR } from './termio/dec.js';
import { LINK_END, link } from './termio/osc.js';

const SGR_RESET = '\x1b[0m';

/**
 * Checks if the terminal supports DEC mode 2026 (synchronized output).
 * When supported, BSU/ESU sequences prevent visible flicker during redraws.
 */
// 端末が同期出力の DEC モード 2026 に対応するかを調べる。
// 対応端末では BSU と ESU を使い、描き直し時のちらつきを防げる。
export function isSynchronizedOutputSupported(): boolean {
  // tmux parses and proxies every byte but doesn't implement DEC 2026.
  // BSU/ESU pass through to the outer terminal but tmux has already
  // broken atomicity by chunking. Skip to save 16 bytes/frame + parser work.
  // tmux はすべてのバイトを解析して中継するが、DEC 2026 を実装していない。
  // BSU と ESU が外側の端末へ届いても、tmux が途中で分割して一括性が失われているため、省いてフレームごとに16バイトと解析処理を節約する。
  if (process.env['TMUX']) return false;

  // SSH sessions: env vars like WT_SESSION/TERM_PROGRAM are not forwarded,
  // so we can't identify the client terminal. Modern terminals universally
  // support DEC 2026 (unknown modes are silently ignored per spec), and the
  // cost of unsynchronized output over SSH (GPU renderer overload on Windows
  // Terminal) far outweighs the cost of 16 extra bytes/frame on terminals
  // that ignore the mode.
  // SSH では WT_SESSION や TERM_PROGRAM などの環境変数が転送されず、クライアント端末を識別できない。
  // 現代の端末は広く DEC 2026 に対応し、未知のモードも仕様上は黙って無視される。
  // 非対応端末で1フレームに16バイト増えるコストより、SSH で同期せずに出力して Windows Terminal の GPU レンダラーを過負荷にするコストの方がはるかに大きい。
  if (process.env['SSH_CONNECTION'] || process.env['SSH_TTY']) return true;

  const termProgram = process.env['TERM_PROGRAM'];
  const term = process.env['TERM'];

  // Modern terminals with known DEC 2026 support
  // DEC 2026 への対応が分かっている端末。
  if (
    termProgram === 'iTerm.app' ||
    termProgram === 'WezTerm' ||
    termProgram === 'WarpTerminal' ||
    termProgram === 'ghostty' ||
    termProgram === 'contour' ||
    termProgram === 'vscode' ||
    termProgram === 'alacritty'
  ) {
    return true;
  }

  // kitty sets TERM=xterm-kitty or KITTY_WINDOW_ID
  // kitty は TERM を xterm-kitty にするか、KITTY_WINDOW_ID を設定する。
  if (term?.includes('kitty') || process.env['KITTY_WINDOW_ID']) return true;

  // Ghostty may set TERM=xterm-ghostty without TERM_PROGRAM
  // Ghostty は TERM_PROGRAM なしで TERM を xterm-ghostty に設定する場合がある。
  if (term === 'xterm-ghostty') return true;

  // foot sets TERM=foot or TERM=foot-extra
  // foot は TERM を foot または foot-extra に設定する。
  if (term?.startsWith('foot')) return true;

  // Alacritty may set TERM containing 'alacritty'
  // Alacritty は TERM に alacritty を含む値を設定することがある。
  if (term?.includes('alacritty')) return true;

  // Zed uses the alacritty_terminal crate which supports DEC 2026
  // Zed は DEC 2026 に対応した alacritty_terminal クレートを使う。
  if (process.env['ZED_TERM']) return true;

  // Windows Terminal
  if (process.env['WT_SESSION']) return true;

  // VTE-based terminals (GNOME Terminal, Tilix, etc.) since VTE 0.68
  // GNOME Terminal や Tilix など、VTE 0.68 以降を使う端末。
  const vteVersion = process.env['VTE_VERSION'];
  if (vteVersion) {
    const version = parseInt(vteVersion, 10);
    if (version >= 6800) return true;
  }

  return false;
}

// -- XTVERSION-detected terminal name (populated async at startup) --
//
// TERM_PROGRAM is not forwarded over SSH by default, so env-based detection
// fails when the app runs remotely inside a VS Code integrated terminal.
// XTVERSION (CSI > 0 q → DCS > | name ST) goes through the pty — the query
// reaches the *client* terminal and the reply comes back through stdin.
// App.tsx fires the query when raw mode enables; setXtversionName() is called
// from the response handler. Readers should treat undefined as "not yet known"
// and fall back to env-var detection.
// 起動時に XTVERSION で非同期に取得した端末名。
// SSH は既定で TERM_PROGRAM を転送しないため、VS Code の統合端末からリモートでアプリを動かすと環境変数だけでは識別できない。
// XTVERSION は疑似端末を通じてクライアントに届き、返事は stdin に戻る。
// App.tsx が raw モードを有効にするときに問い合わせ、応答ハンドラーが setXtversionName() を呼ぶ。
// 読み取り側は undefined をまだ不明という意味に扱い、環境変数による判定に戻る。

let xtversionName: string | undefined;

/** Record the XTVERSION response. Called once from App.tsx when the reply
 *  arrives on stdin. No-op if already set (defend against re-probe).
 *  If the identified terminal supports DEC 2026, upgrades SYNC_OUTPUT_SUPPORTED. */
// stdin に XTVERSION の応答が届くと App.tsx から一度だけ呼ばれ、結果を記録する。
// 再問い合わせに備え、すでに設定済みなら何もしない。
// 端末が DEC 2026 対応と分かれば SYNC_OUTPUT_SUPPORTED を有効にする。
export function setXtversionName(name: string): void {
  if (xtversionName === undefined) {
    xtversionName = name;
    if (xtversionSupportsSyncOutput(name)) {
      setSyncOutputSupported();
    }
  }
}

function xtversionSupportsSyncOutput(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower.startsWith('microsoft.windowsterminal')) return true;
  if (lower.startsWith('xterm.js')) return true;
  if (lower.startsWith('wezterm')) return true;
  if (lower.startsWith('iterm2')) return true;
  if (lower.startsWith('ghostty')) return true;
  if (lower.startsWith('foot')) return true;
  if (lower.startsWith('alacritty')) return true;
  if (lower.startsWith('kitty')) return true;
  if (lower.startsWith('contour')) return true;
  return false;
}

/** True if running in an xterm.js-based terminal (VS Code, Cursor, Windsurf
 *  integrated terminals). Combines TERM_PROGRAM env check (fast, sync, but
 *  not forwarded over SSH) with the XTVERSION probe result (async, survives
 *  SSH — query/reply goes through the pty). Early calls may miss the probe
 *  reply — call lazily (e.g. in an event handler) if SSH detection matters. */
// VS Code、Cursor、Windsurf の統合端末など xterm.js を使う端末なら true。
// 高速で同期的に読める TERM_PROGRAM と、非同期だが SSH 越しにも使える疑似端末経由の XTVERSION を併用する。
// 早く呼ぶと応答前の場合があるため、SSH での識別が必要ならイベントハンドラーなど使用時に呼ぶ。
export function isXtermJs(): boolean {
  if (process.env['TERM_PROGRAM'] === 'vscode') return true;
  return xtversionName?.startsWith('xterm.js') ?? false;
}

// Terminals known to correctly implement the Kitty keyboard protocol
// (CSI >1u) and/or xterm modifyOtherKeys (CSI >4;2m) for ctrl+shift+<letter>
// disambiguation. We previously enabled unconditionally (#23350), assuming
// terminals silently ignore unknown CSI — but some terminals honor the enable
// and emit codepoints our input parser doesn't handle (notably over SSH and
// in xterm.js-based terminals like VS Code). tmux is allowlisted because it
// accepts modifyOtherKeys and doesn't forward the kitty sequence to the outer
// terminal.
// Ctrl+Shift+英字と Ctrl+英字を区別するための Kitty キーボードプロトコルまたは xterm の modifyOtherKeys を正しく扱える端末。
// 以前は未知の CSI を端末が無視するという想定で無条件に有効にした（#23350）が、SSH 越しや VS Code などの xterm.js 系では有効化に応じつつパーサー未対応のコードポイントを送る端末もある。
// tmux は modifyOtherKeys に対応し、Kitty のシーケンスを外側の端末に転送しないため対象に含める。
const EXTENDED_KEYS_TERMINALS = [
  'iTerm.app',
  'kitty',
  'WezTerm',
  'ghostty',
  'tmux',
  'windows-terminal',
];

/** True if this terminal correctly handles extended key reporting
 *  (Kitty keyboard protocol + xterm modifyOtherKeys). */
// この端末が Kitty キーボードプロトコルと xterm の modifyOtherKeys による拡張キー報告を正しく扱えるなら true。
export function supportsExtendedKeys(): boolean {
  return EXTENDED_KEYS_TERMINALS.includes(env.terminal ?? '');
}

// Computed at module load; upgraded by setSyncOutputSupported() if XTVERSION
// later identifies a capable terminal (covers SSH where env detection failed).
// ESM live binding ensures all importers see the updated value.
// モジュール読み込み時に判定する。
// SSH などで環境から検出できなくても、後で XTVERSION が対応端末を識別したら setSyncOutputSupported() で有効にする。
// ESM のライブバインディングにより、すべてのインポート元に更新が見える。
export let SYNC_OUTPUT_SUPPORTED = isSynchronizedOutputSupported();

/** Upgrade sync-output flag to true. Called when XTVERSION identifies a
 *  terminal with DEC 2026 support. Only flips false→true, never downgrades. */
// XTVERSION により DEC 2026 対応と分かったとき、同期出力のフラグを有効にする。
// false から true にするだけで、無効には戻さない。
export function setSyncOutputSupported(): void {
  SYNC_OUTPUT_SUPPORTED = true;
}

export type Terminal = {
  stdout: Writable;
  stderr: Writable;
};

export function writeDiffToTerminal(
  terminal: Terminal,
  diff: Diff,
  skipSyncMarkers = false,
  terminalRows?: number,
): void {
  // No output if there are no patches
  // 差分がなければ出力しない。
  if (diff.length === 0) {
    return;
  }

  // BSU/ESU wrapping is opt-out to keep main-screen behavior unchanged.
  // Callers pass skipSyncMarkers=true when the terminal doesn't support
  // DEC 2026 (e.g. tmux) AND the cost matters (high-frequency alt-screen).
  // Additionally, only emit BSU/ESU on terminals that actually support
  // DEC 2026 synchronized output. Terminals like Terminal.app silently
  // ignore these sequences, but they add unnecessary bytes to the output
  // buffer and can confuse PTY chunking on slow/legacy terminals.
  // メイン画面の動作を保つため、BSU と ESU で囲むかは明示的に無効化できる。
  // tmux のような DEC 2026 未対応端末で、代替画面の高頻度描画など出力コストが問題になる場合は skipSyncMarkers=true を渡す。
  // 同期出力に対応する端末にだけこれらのシーケンスを出す。
  // ターミナル.app などは無視するが、未対応の端末に出すと無用なバイトが増え、遅い端末や古い端末では疑似端末の出力分割にも影響しうる。
  const useSync = !skipSyncMarkers && SYNC_OUTPUT_SUPPORTED;

  // LogUpdate computes every frame from stylePool.none. The physical terminal
  // is not guaranteed to agree: another stdout writer, a terminal reconnect,
  // or an emulator-specific selective-reset bug can leave SGR attributes such
  // as dim active between frames. Hard-reset at both boundaries so each frame
  // is self-contained and the virtual style state can recover immediately.
  // Keep the resets inside BSU/ESU so synchronized terminals never expose the
  // reset-before-paint intermediate state.
  // LogUpdate は各フレームを stylePool.none の状態から計算する。
  // 実際の端末は、別の標準出力への書き込み、再接続、一部属性の解除に関するエミュレーター固有の不具合などで、薄い表示などの SGR 属性が残ることがある。
  // 両端で完全にリセットしてフレームを独立させ、仮想のスタイル状態がすぐ正常に戻れるようにする。
  // リセットは BSU と ESU の間に置き、同期出力対応端末が描画前の中間状態を見せないようにする。
  let buffer = useSync ? BSU + SGR_RESET : SGR_RESET;

  for (const patch of diff) {
    switch (patch.type) {
      case 'stdout':
        buffer += patch.content;
        break;
      case 'clear':
        if (patch.count > 0) {
          buffer += eraseLines(patch.count);
        }
        break;
      case 'eraseViewport':
        buffer += getEraseViewportSequence(patch.rows);
        break;
      case 'clearTerminal':
        buffer += LINK_END + '\x1b[0m' + getClearTerminalSequence();
        break;
      case 'cursorHide':
        buffer += HIDE_CURSOR;
        break;
      case 'cursorShow':
        buffer += SHOW_CURSOR;
        break;
      case 'cursorMove':
        buffer += cursorMove(
          patch.x,
          terminalRows !== undefined && terminalRows > 1
            ? clampCursorMoveY(patch.y, terminalRows)
            : patch.y,
        );
        break;
      case 'cursorTo':
        buffer += cursorTo(patch.col);
        break;
      case 'carriageReturn':
        buffer += '\r';
        break;
      case 'hyperlink':
        buffer += link(patch.uri);
        break;
      case 'styleStr':
        buffer += patch.str;
        break;
    }
  }

  // Do not leak the final cell's rendition to cursor movement, raw terminal
  // control writes, or the next frame. This is intentionally a hard reset,
  // rather than the selective transitions generated by diffAnsiCodes.
  // 最終セルの表示属性を、カーソル移動、生の端末制御、次のフレームに持ち越さない。
  // diffAnsiCodes が生成する個別の属性の切り替えではなく、意図的に完全なリセットを使う。
  buffer += SGR_RESET;

  // Add synchronized update end and flush buffer
  // 同期更新の終了マーカーを加えてバッファを出力する。
  if (useSync) buffer += ESU;
  terminal.stdout.write(buffer);
}
