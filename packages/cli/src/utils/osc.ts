/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OSC (Operating System Command) escape sequence utilities for terminal
 * notifications, tab status indicators, and multiplexer passthrough.
 *
 * 日本語
 * 端末の通知、タブの状態表示、マルチプレクサーのパススルー向けの
 * OSC（Operating System Command）エスケープシーケンス用ユーティリティ。
 */

// ── Escape sequence primitives ──────────────────────────────────────
//
// 日本語
// ── エスケープシーケンスの基本要素 ──────────────────────────────────────

export const ESC = '\x1b';
export const BEL = '\x07';
/** String Terminator — used by Kitty instead of BEL （文字列終端。Kitty では BEL の代わりに使う。） */
export const ST = ESC + '\\';
export const OSC_PREFIX = ESC + ']';
const SEP = ';';

// ── OSC type codes ──────────────────────────────────────────────────
//
// 日本語
// ── OSC の種別コード ──────────────────────────────────────────────────

export const OSC = {
  /** iTerm2 notification / progress （iTerm2 の通知と進捗） */
  ITERM2: 9,
  /** Kitty desktop notification protocol （Kitty のデスクトップ通知プロトコル） */
  KITTY: 99,
  /** Ghostty / cmux notification （Ghostty と cmux の通知） */
  GHOSTTY: 777,
  /** Program status protocol (idle / working / blocked / done / error) （プログラムの状態プロトコル（idle / working / blocked / done / error）） */
  PROGRAM_STATUS: 7501,
} as const;

// ── Terminal type detection ─────────────────────────────────────────
//
// 日本語
// ── 端末種別の検出 ─────────────────────────────────────────

export type TerminalType =
  | 'iTerm.app'
  | 'kitty'
  | 'ghostty'
  | 'Apple_Terminal'
  | 'unknown';

/**
 * Detect the current terminal emulator from environment variables.
 *
 * Strategy: check TERM_PROGRAM first (identifies the actual emulator),
 * then fall back to TERM (describes capabilities, but Ghostty/Kitty set
 * distinctive TERM values when TERM_PROGRAM is absent — e.g. over SSH
 * or inside multiplexers), and finally check terminal-specific env vars.
 *
 * 日本語
 * 環境変数から現在の端末エミュレーターを検出する。
 * 最初に、エミュレーターそのものを識別できる TERM_PROGRAM を確認する。
 * 次に端末の機能を表す TERM を確認する。Ghostty と Kitty は、SSH 経由やマルチプレクサー内などで
 * TERM_PROGRAM がなくても特徴的な値を設定する。最後に端末固有の環境変数を確認する。
 */
export function detectTerminal(): TerminalType {
  // 1. TERM_PROGRAM — most reliable for identifying the emulator
  //
  // 日本語
  // 1. TERM_PROGRAM。エミュレーターを最も確実に識別できる。
  const termProgram = process.env['TERM_PROGRAM'];
  switch (termProgram) {
    case 'iTerm.app':
      return 'iTerm.app';
    case 'kitty':
      return 'kitty';
    case 'ghostty':
      return 'ghostty';
    case 'Apple_Terminal':
      return 'Apple_Terminal';
    default:
      break;
  }

  // 2. TERM — Ghostty and Kitty set distinctive TERM values even when
  //    TERM_PROGRAM is absent (SSH sessions, multiplexers)
  //
  // 日本語
  // 2. TERM。Ghostty と Kitty は、SSH セッションやマルチプレクサー内などで
  // TERM_PROGRAM がなくても、特徴的な TERM を設定する。
  if (process.env['TERM'] === 'xterm-ghostty') {
    return 'ghostty';
  }
  if (process.env['TERM']?.includes('kitty')) {
    return 'kitty';
  }

  // 3. Terminal-specific env vars as last resort
  //
  // 日本語
  // 3. 最後に端末固有の環境変数を確認する。
  if (process.env['KITTY_WINDOW_ID']) return 'kitty';

  return 'unknown';
}

// ── Sanitization ───────────────────────────────────────────────────
//
// 日本語
// ── 制御文字の除去 ───────────────────────────────────────────────────

/**
 * Strip control characters that could break out of an OSC payload.
 * Removes ESC (\x1b), BEL (\x07), ST (ESC + \), and other C0/C1
 * control bytes that terminals interpret as sequence boundaries.
 * Preserves HT (\t), LF (\n), and CR (\r) which are safe in payloads.
 *
 * 日本語
 * OSC のペイロードを途中で終了させ得る制御文字を取り除く。
 * ESC (\x1b)、BEL (\x07)、ST (ESC + \)、および端末がシーケンスの境界と
 * 解釈するほかの C0/C1 制御バイトを削除する。
 * ペイロード内で安全な HT (\t)、LF (\n)、CR (\r) は保持する。
 */
export function sanitizeOscPayload(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x80-\x9f]/g, '');
}

// ── Core OSC builders ───────────────────────────────────────────────
//
// 日本語
// ── OSC シーケンスの組み立て ───────────────────────────────────────────────

/**
 * Build an OSC escape sequence from parts.
 *
 * Terminator selection:
 * - Kitty prefers ST (`ESC \`), but ST inside a GNU screen DCS wrapper
 *   would prematurely terminate the outer DCS. So when `STY` is set
 *   (screen session), we fall back to BEL even for Kitty.
 * - All other terminals always use BEL.
 *
 * All string parts are sanitized to prevent control character injection.
 *
 * 日本語
 * 各要素から OSC のエスケープシーケンスを組み立てる。
 * 終端文字の選び方
 * - Kitty は ST（`ESC \`）を優先するが、GNU screen の DCS ラッパー内で ST を使うと
 *   外側の DCS が途中で終わる。そのため、`STY` が設定された screen セッションでは
 *   Kitty でも BEL に切り替える。
 * - ほかの端末では常に BEL を使う。
 * 制御文字が埋め込まれないよう、すべての文字列要素から該当する文字を取り除く。
 */
export function osc(...parts: Array<string | number>): string {
  const isKitty = detectTerminal() === 'kitty';
  const inScreen = !!process.env['STY'];
  // Use ST for Kitty except inside screen where ST conflicts with DCS wrapper
  //
  // 日本語
  // Kitty では ST を使う。ただし screen 内では ST が DCS ラッパーと衝突するため除く。
  const terminator = isKitty && !inScreen ? ST : BEL;
  const sanitized = parts.map((p) =>
    typeof p === 'string' ? sanitizeOscPayload(p) : p,
  );
  return `${OSC_PREFIX}${sanitized.join(SEP)}${terminator}`;
}

/**
 * Wrap an OSC sequence for tmux / screen passthrough (DCS-passthrough, with
 * ESC doubling under tmux). Re-exported from `@qwen-code/qwen-code-core`, the
 * single source of truth for this helper — core-side emitters need it too —
 * so this package's existing importers keep resolving unchanged.
 *
 * 日本語
 * tmux と screen のパススルー用に OSC シーケンスを包む。DCS パススルーを用い、
 * tmux では ESC を 2 つ重ねる。core 側の出力処理にも必要なので、
 * 実装元の `@qwen-code/qwen-code-core` から再エクスポートする。
 * このパッケージの既存のインポートはそのまま解決できる。
 */
export { wrapForMultiplexer } from '@qwen-code/qwen-code-core';

// ── Encoding helpers ───────────────────────────────────────────────
//
// 日本語
// ── エンコード用ヘルパー ───────────────────────────────────────────────

/**
 * Base64-encode a UTF-8 string for Kitty OSC 99 payloads.
 * Kitty requires `e=1` (base64) encoding to safely transport arbitrary
 * UTF-8 text without delimiter/control-character conflicts.
 *
 * 日本語
 * Kitty の OSC 99 ペイロード用に UTF-8 文字列を Base64 でエンコードする。
 * Kitty は、区切り文字や制御文字と衝突せず任意の UTF-8 テキストを送信するために
 * `e=1`（Base64）を要求する。
 */
export function encodeKittyPayload(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

// ── Notification helpers ────────────────────────────────────────────
//
// 日本語
// ── 通知用ヘルパー ────────────────────────────────────────────

/**
 * iTerm2 notification via OSC 9.
 * Format: `\e]9;\n\n<title>:\n<message>\a`
 *
 * 日本語
 * OSC 9 を使った iTerm2 の通知。
 * 形式は `\e]9;\n\n<title>:\n<message>\a`。
 */
export function oscITerm2Notify(title: string, message: string): string {
  const displayString = title ? `${title}:\n${message}` : message;
  // The \n\n prefix signals iTerm2 to show a system notification
  // rather than just a tab badge/growl.
  //
  // 日本語
  // \n\n の接頭辞は、タブのバッジや Growl の表示だけでなく、
  // iTerm2 にシステム通知を表示するよう伝える。
  return osc(OSC.ITERM2, `\n\n${displayString}`);
}

/**
 * Kitty desktop notification via OSC 99 (three-step protocol).
 * Returns an array of sequences that must be written in order.
 *
 * Payloads are base64-encoded (`e=1`) as required by the Kitty
 * notification protocol to safely transport UTF-8 text.
 *
 *
 * 日本語
 * OSC 99 による Kitty のデスクトップ通知。3 段階のプロトコル。
 * 順番に書き込む必要があるシーケンスの配列を返す。
 * Kitty の通知プロトコルの要件に従い、UTF-8 テキストを安全に送れるよう、
 * ペイロードは Base64（`e=1`）でエンコードする。
 * @see https://sw.kovidgoyal.net/kitty/desktop-notifications/
 */
export function oscKittyNotify(
  title: string,
  message: string,
  id: number,
): string[] {
  return [
    osc(OSC.KITTY, `i=${id}:d=0:p=title:e=1`, encodeKittyPayload(title)),
    osc(OSC.KITTY, `i=${id}:p=body:e=1`, encodeKittyPayload(message)),
    osc(OSC.KITTY, `i=${id}:d=1:a=focus`, ''),
  ];
}

/**
 * Ghostty / cmux notification via OSC 777.
 * Format: `\e]777;notify;<title>;<message>\a`
 *
 * 日本語
 * OSC 777 による Ghostty と cmux の通知。
 * 形式は `\e]777;notify;<title>;<message>\a`。
 */
export function oscGhosttyNotify(title: string, message: string): string {
  return osc(OSC.GHOSTTY, 'notify', title, message);
}

// ── Program status (OSC 7501) ───────────────────────────────────────
//
// 日本語
// ── プログラムの状態（OSC 7501）───────────────────────────────────────

/**
 * States a program may report. `clear` is not a state: it deletes the
 * record instead.
 *
 * 日本語
 * プログラムが通知できる状態。`clear` は状態を通知せず、レコードを削除する。
 * @see https://www.superlogical.com/rex/docs/build/program-status
 */
export type ProgramState = 'idle' | 'working' | 'blocked' | 'done' | 'error';
export type ProgramBlockedKind = 'permission' | 'question' | 'auth';

export interface ProgramStatus {
  state: ProgramState;
  /** Only meaningful for `blocked`. （`blocked` のときだけ意味を持つ。） */
  kind?: ProgramBlockedKind;
  /** One line of human-readable text, base64-encoded on the wire. （人が読める 1 行のテキスト。送信時は Base64 でエンコードする。） */
  msg?: string;
}

/** Stable machine identifier terminals use to group and pick an icon. （端末がグループ化やアイコンの選択に使う固定の識別子。） */
export const PROGRAM_STATUS_APP = 'qwen-code';

/**
 * Spec limit for the decoded `msg` value. Its base64 form is at most 2732
 * bytes, the spec limit for the encoded value, so this bounds both.
 *
 * 日本語
 * デコード後の `msg` に対する仕様上の上限。この制限に収めれば Base64 形式も、
 */
const PROGRAM_STATUS_MAX_MSG_BYTES = 2048;

/**
 * Encode a `msg` value: control characters (including newlines, which the
 * spec forbids after decoding) are replaced with spaces, and the text is shortened by
 * whole code points until it fits the spec limit.
 *
 * 日本語
 * エンコード後の仕様上の上限である 2732 バイトを超えない。
 */
function encodeProgramStatusMsg(msg: string): string {
  // eslint-disable-next-line no-control-regex
  let text = msg.replace(/[\x00-\x1f\x7f\x80-\x9f\u2028\u2029]/g, ' ').trim();
  while (Buffer.byteLength(text, 'utf8') > PROGRAM_STATUS_MAX_MSG_BYTES) {
    text = Array.from(text).slice(0, -16).join('');
  }
  return Buffer.from(text, 'utf8').toString('base64');
}

/**
 * Build an OSC 7501 report for the root record.
 *
 * Every report replaces the whole record, so `app` is always included.
 * Values use only `[A-Za-z0-9_.,+/=-]`, which needs no escaping, so the
 * sequence is assembled directly rather than through `osc()`. It is never
 * wrapped for tmux passthrough: the outer terminal cannot tell which pane
 * a passed-through report came from, so tmux has to support it natively.
 *
 * 日本語
 * `msg` の値をエンコードする。制御文字は空白に置き換える。仕様でデコード後の
 * 改行も禁止されているため、改行も対象になる。仕様の上限に収まるまで、
 * コードポイント単位でテキストを短くする。
 */
export function oscProgramStatus(status: ProgramStatus): string {
  const pairs = [`state=${status.state}`];
  if (status.state === 'blocked' && status.kind) {
    pairs.push(`kind=${status.kind}`);
  }
  pairs.push(`app=${PROGRAM_STATUS_APP}`);
  if (status.msg) {
    const encoded = encodeProgramStatusMsg(status.msg);
    if (encoded) pairs.push(`msg=${encoded}`);
  }
  return `${OSC_PREFIX}${OSC.PROGRAM_STATUS}${SEP}${pairs.join(':')}${ST}`;
}

/** Delete the root record (and, per the spec, any child records). （ルートレコード用の OSC 7501 通知を組み立てる。  通知のたびにレコード全体を置き換えるため、`app` を必ず含める。 値にはエスケープ不要な `[A-Za-z0-9_.,+/=-]` のみを使うので、`osc()` を通さず直接組み立てる。 tmux のパススルー用には包まない。外側の端末は、パススルーした通知の発信元ペインを 識別できないため、tmux 自体が対応する必要がある。） */
export function oscProgramStatusClear(): string {
  return `${OSC_PREFIX}${OSC.PROGRAM_STATUS}${SEP}state=clear${ST}`;
}

/**
 * Generate a random Kitty notification ID.
 *
 * 日本語
 * ランダムな Kitty の通知 ID を生成する。
 */
export function generateKittyId(): number {
  return Math.floor(Math.random() * 2 ** 31);
}
