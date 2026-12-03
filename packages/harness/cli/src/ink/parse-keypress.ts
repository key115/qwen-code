/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

/**
 * Keyboard input parser - converts terminal input to key events
 *
 * Uses the termio tokenizer for escape sequence boundary detection,
 * then interprets sequences as keypresses.
 */
// 端末入力をキーイベントに変換する。
// termio のトークナイザーでエスケープシーケンスの境界を見つけ、そのシーケンスをキー入力として解釈する。

// 【補足】このファイルの役割: raw モードの stdin から届くバイト列を、キー入力・貼り付け・マウス操作・
// 端末からの応答（問い合わせへの返信）に分類・解析するパーサー。
// - 入口は parseMultipleKeypresses()。ink/components/App.tsx の processInput() が stdin の data ごと、
//   および未完了シーケンスを確定させるフラッシュ時（input = null、約 50ms のタイマー）に呼ぶ。
// - 結果の ParsedInput[] は App.tsx で InputEvent などに変換され、useInput（hooks/use-input.ts）や
//   ui/contexts/KeypressContext.tsx のキー処理へ配られる。
// - 状態（KeyParseState）は関数の外（App.tsx の keyParseState）に保持し、呼び出しごとに新しい状態を返す
//   「状態を引数と戻り値で受け渡す」設計（純粋関数に近い）。
// 【補足】端末入力の難しさ: Esc キー単体（\x1b）と矢印キー（\x1b[A）などのエスケープシーケンスは先頭が同じで、
// しかもネットワーク越し（SSH）では途中で分割されて届くことがある。そのため不完全な末尾を保持して次の入力とつなげ、
// 一定時間続きが来なければフラッシュして確定させる。

import { Buffer } from 'buffer';
import { PASTE_END, PASTE_START } from './termio/csi.js';
import { createTokenizer, type Tokenizer } from './termio/tokenize.js';

// eslint-disable-next-line no-control-regex
const META_KEY_CODE_RE = /^(?:\x1b)([a-zA-Z0-9])$/;

// eslint-disable-next-line no-control-regex
const FN_KEY_RE =
  // eslint-disable-next-line no-control-regex
  /^(?:\x1b+)(O|N|\[|\[\[)(?:(\d+)(?:;(\d+))?([~^$])|(?:1;)?(\d+)?([a-zA-Z]))/;

// CSI u (kitty keyboard protocol): ESC [ codepoint [; modifier] u
// Example: ESC[13;2u = Shift+Enter, ESC[27u = Escape (no modifiers)
// Modifier is optional - when absent, defaults to 1 (no modifiers)
//
// Extended Kitty format uses colon sub-fields within params:
//   ESC [ keycode:alternate ; modifier:event_type u
// Example: ESC[57404:53;129:1u = numpad 5 with NumLock on
// We capture the full param groups (including colons) and extract
// the primary (first) value from each in the parsing code.
// Kitty キーボードプロトコルの CSI u は、コードポイントと省略可能な修飾値でキーを表す。
// 例に示すように Shift+Enter や Esc を区別できる。
// 修飾値の既定は 1 で、修飾キーなしを示す。
// 拡張形式ではキーコードと代替値、修飾値とイベント種別をそれぞれコロンで区切る。
// 例は NumLock が有効なテンキーの 5。
// 解析時にはコロンを含む各パラメーター全体を取得し、それぞれの最初の値を使う。
// eslint-disable-next-line no-control-regex
const CSI_U_RE = /^\x1b\[(\d+(?::\d+)*)(?:;(\d+(?::\d+)*))?u/;

// xterm modifyOtherKeys: ESC [ 27 ; modifier ; keycode ~
// Example: ESC[27;2;13~ = Shift+Enter. Emitted by Ghostty/tmux/xterm when
// modifyOtherKeys=2 is active or via user keybinds, typically over SSH where
// TERM sniffing misses Ghostty and we never push Kitty keyboard mode.
// Note param order is reversed vs CSI u (modifier first, keycode second).
// xterm の modifyOtherKeys は修飾値、キーコードの順に受け取る。
// CSI u とは順序が逆。
// 例は Shift+Enter。
// Ghostty、tmux、xterm は modifyOtherKeys=2 が有効なとき、または独自のキー割り当てを通じてこの形式を送る。
// たとえば SSH 経由で TERM から Ghostty を判別できず、Kitty キーボードモードを有効にしない場合に現れる。
// eslint-disable-next-line no-control-regex
const MODIFY_OTHER_KEYS_RE = /^\x1b\[27;(\d+);(\d+)~/;

// -- Terminal response patterns (inbound sequences from the terminal itself) --
// DECRPM: CSI ? Ps ; Pm $ y  — response to DECRQM (request mode)
// 端末自身が返す応答シーケンスのパターン。
// DECRPM はモードを問い合わせる DECRQM への応答。
// eslint-disable-next-line no-control-regex
const DECRPM_RE = /^\x1b\[\?(\d+);(\d+)\$y$/;
// DA1: CSI ? Ps ; ... c  — primary device attributes response
// DA1 は端末の主デバイス属性を返す応答。
// eslint-disable-next-line no-control-regex
const DA1_RE = /^\x1b\[\?([\d;]*)c$/;
// DA2: CSI > Ps ; ... c  — secondary device attributes response
// DA2 は端末の副デバイス属性を返す応答。
// eslint-disable-next-line no-control-regex
const DA2_RE = /^\x1b\[>([\d;]*)c$/;
// Kitty keyboard flags: CSI ? flags u  — response to CSI ? u query
// (private ? marker distinguishes from CSI u key events)
// Kitty のキーボードフラグを返す応答。
// 問い合わせへの応答を示す ? により、CSI u のキーイベントと区別できる。
// eslint-disable-next-line no-control-regex
const KITTY_FLAGS_RE = /^\x1b\[\?(\d+)u$/;
// DECXCPR cursor position: CSI ? row ; col R
// The ? marker disambiguates from modified F3 keys (Shift+F3 = CSI 1;2 R,
// Ctrl+F3 = CSI 1;5 R, etc.) — plain CSI row;col R is genuinely ambiguous.
// DECXCPR は行と列でカーソル位置を返す。
// ? があるため Shift+F3 や Ctrl+F3 などの修飾付き F3 と区別できる。
// ? のない形式では、この2つを確実に識別できない。
// eslint-disable-next-line no-control-regex
const CURSOR_POSITION_RE = /^\x1b\[\?(\d+);(\d+)R$/;
// OSC response: OSC code ; data (BEL|ST)
// OSC の応答はコードとデータを含み、BEL または ST で終わる。
// eslint-disable-next-line no-control-regex
const OSC_RESPONSE_RE = /^\x1b\](\d+);(.*?)(?:\x07|\x1b\\)$/s;
// XTVERSION: DCS > | name ST  — terminal name/version string (answer to CSI > 0 q).
// xterm.js replies "xterm.js(X.Y.Z)"; Ghostty, kitty, iTerm2, etc. reply with
// their own name. Unlike TERM_PROGRAM, this survives SSH since the query/reply
// goes through the pty, not the environment.
// XTVERSION は端末名とバージョンを返す。
// xterm.js は xterm.js(X.Y.Z) を、Ghostty、kitty、iTerm2 などはそれぞれの端末名を返す。
// 環境変数 TERM_PROGRAM と違い、問い合わせと応答が疑似端末を通るので SSH 越しにも使える。
// eslint-disable-next-line no-control-regex
const XTVERSION_RE = /^\x1bP>\|(.*?)(?:\x07|\x1b\\)$/s;
// SGR mouse event: CSI < button ; col ; row M (press) or m (release)
// Button codes: 64=wheel-up, 65=wheel-down (0x40 | wheel-bit).
// Button 32=left-drag (0x20 | motion-bit). Plain 0/1/2 = left/mid/right click.
// SGR 形式のマウスイベントはボタン、列、行を持ち、末尾の M が押下、m が解放を表す。
// 64 と 65 はホイールの上・下、32 は左ボタンを押したままのドラッグ。
// 0、1、2 は順に左、中、右のクリック。
// eslint-disable-next-line no-control-regex
const SGR_MOUSE_RE = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/;
// C0 controls that cannot appear inside an OSC/DCS string payload. BEL (0x07)
// and ESC (0x1b) are excluded because they terminate it.
// OSC や DCS のデータ部分には含まれない C0 制御文字。
// BEL と ESC は終端に使うので、この集合から外す。
// eslint-disable-next-line no-control-regex
const NON_STRING_PAYLOAD_RE = /[\x00-\x06\x08-\x1a\x1c-\x1f]/;

/**
 * Can `chunk` be the continuation of an OSC/DCS string payload?
 *
 * Guards the reassembly below. A chunk that starts with a control or keyboard
 * escape sequence is user input, so it is delivered separately while the head
 * remains pending. Once printable response data has started, embedded controls
 * and key sequences are separated by `extractEmbeddedInput`.
 */
// chunk が直前の OSC または DCS の応答データの続きとして扱えるかを調べる。
// 先頭が制御文字やキー入力のエスケープシーケンスなら、応答の前半を保留したままユーザー入力だけを別に渡す。
// 印字可能な応答データが始まった後に混ざった制御文字やキーシーケンスは extractEmbeddedInput で分離する。
function isStringResponseContinuation(chunk: string): boolean {
  if (!chunk) return true;
  if (NON_STRING_PAYLOAD_RE.test(chunk[0])) return false;
  return (
    chunk[0] !== '\x1b' ||
    chunk.charCodeAt(1) === 0x5c /* ESC \ = ST（ESC とバックスラッシュの組み合わせは文字列終端 ST を表す。） */
  );
}

/** Return the payload offset for terminal string responses we can sanitize. */
// ここで入力を取り除ける端末の文字列応答について、データ部分の開始位置を返す。
function getStringResponsePayloadOffset(sequence: string): number | undefined {
  return sequence.startsWith('\x1b]') || sequence.startsWith('\x1bP')
    ? 2
    : undefined;
}

/** Remove interleaved keyboard input from an OSC/DCS response token. */
// OSC または DCS の応答トークンに混ざったキー入力を取り除く。
function extractEmbeddedInput(sequence: string, payloadOffset: number): {
  responseSequence: string;
  inputs: string[];
} {
  let responseSequence = sequence.slice(0, payloadOffset);
  const inputs: string[] = [];
  let i = payloadOffset;
  while (i < sequence.length) {
    const char = sequence[i];
    if (NON_STRING_PAYLOAD_RE.test(char)) {
      inputs.push(char);
      i++;
      continue;
    }
    if (char === '\x1b') {
      if (i === sequence.length - 1) {
        responseSequence += char;
        i++;
        continue;
      }
      if (sequence[i + 1] === '\\') {
        responseSequence += '\x1b\\';
        i += 2;
        continue;
      }

      const keyTokenizer = createTokenizer({ x10Mouse: true });
      const [keyToken] = keyTokenizer.feed(sequence.slice(i));
      if (keyToken?.type === 'sequence') {
        inputs.push(keyToken.value);
        i += keyToken.value.length;
        continue;
      }
    }
    responseSequence += char;
    i++;
  }
  return { responseSequence, inputs };
}

/**
 * Max chunks a pending response head may be carried across before giving up.
 * Two carries reassemble a reply split three ways, which is beyond what an SSH
 * hop realistically does to a 25-byte OSC reply. The cap matters because a
 * terminal that starts a reply and never terminates it would otherwise remain
 * pending forever. Interleaved controls and key sequences are delivered while
 * the head is carried, and each still consumes one carry slot.
 */
// 応答の前半を何チャンク先まで持ち越すかの上限。
// 2回の持ち越しで3分割された応答を復元できる。
// 25バイトの OSC 応答が SSH 経由でそこまで分割されることは実際には考えにくい。
// 上限がないと、端末が応答を最後まで送らなかったとき保留が続いてしまう。
// 途中の制御文字やキーシーケンスはすぐに渡すが、それぞれ持ち越し1回に数える。
// 【補足】例: 背景色の問い合わせ応答 `ESC ] 11;rgb:2828/2c2c/3434 ESC \` が SSH 越しに
// `ESC ] 11;r` と `gb:2828/...` に分かれて届いた場合、前半を保留して後半とつなげ直す。
const MAX_PENDING_RESPONSE_CHUNKS = 2;
/** Max length of a carried-over response head (OSC replies are tiny). */
// 次に持ち越す応答の前半の長さの上限。
// OSC 応答はごく短い。
const MAX_PENDING_RESPONSE_LENGTH = 512;

// 【補足】括弧付き貼り付け（bracketed paste: ESC[200~ … ESC[201~）で受け取った内容を、
// isPasted: true の 1 つのキーイベントにまとめる。利用側はこれを見て「入力」ではなく「貼り付け」として扱える。
function createPasteKey(content: string): ParsedKey {
  return {
    kind: 'key',
    name: '',
    fn: false,
    ctrl: false,
    meta: false,
    shift: false,
    option: false,
    super: false,
    sequence: content,
    raw: content,
    isPasted: true,
  };
}

/**
 * A response sequence received from the terminal (not a keypress).
 * Emitted in answer to queries like DECRQM, DA1, OSC 11, etc.
 */
// DECRQM、DA1、OSC 11 などの問い合わせに対して端末から返る応答シーケンス。
// キー入力とは区別する。
export type TerminalResponse =
  /** DECRPM: answer to DECRQM (request DEC private mode status) */
  // DECRPM は DEC のプライベートモードの状態を問い合わせる DECRQM への応答。
  | { type: 'decrpm'; mode: number; status: number }
  /** DA1: primary device attributes (used as a universal sentinel) */
  // DA1 は主デバイス属性。
  // 端末に共通する目印として使う。
  | { type: 'da1'; params: number[] }
  /** DA2: secondary device attributes (terminal version info) */
  // DA2 は端末のバージョン情報を含む副デバイス属性。
  | { type: 'da2'; params: number[] }
  /** Kitty keyboard protocol: current flags (answer to CSI ? u) */
  // Kitty キーボードプロトコルの現在のフラグを返す応答。
  | { type: 'kittyKeyboard'; flags: number }
  /** DSR: cursor position report (answer to CSI 6 n) */
  // DSR は CSI 6 n に応じてカーソル位置を報告する。
  | { type: 'cursorPosition'; row: number; col: number }
  /** OSC response: generic operating-system-command reply (e.g. OSC 11 bg color) */
  // OSC は汎用のオペレーティングシステムコマンドへの応答。
  // たとえば OSC 11 は背景色を返す。
  | { type: 'osc'; code: number; data: string }
  /** XTVERSION: terminal name/version string (answer to CSI > 0 q).
   *  Example values: "xterm.js(5.5.0)", "ghostty 1.2.0", "iTerm2 3.6". */
  // XTVERSION は CSI > 0 q に対して端末名とバージョンの文字列を返す。
  // 応答例は「xterm.js(5.5.0)」「ghostty 1.2.0」「iTerm2 3.6」。
  | { type: 'xtversion'; name: string };

/**
 * Try to recognize a sequence token as a terminal response.
 * Returns null if the sequence is not a known response pattern
 * (i.e. it should be treated as a keypress).
 *
 * These patterns are syntactically distinguishable from keyboard input —
 * no physical key produces CSI ? ... c or CSI ? ... $ y, so they can be
 * safely parsed out of the input stream at any time.
 */
// シーケンストークンが既知の端末応答ならその内容を返し、該当しなければ null を返してキー入力として扱う。
// これらの応答はキー入力と構文で区別できる。
// 実際のキーを押しても原文に挙げた CSI シーケンスは発生しないため、いつでも入力ストリームから分離できる。
// 【補足】`m[1]!` の `!` は非 null アサーション（TypeScript に「ここは undefined ではない」と伝える）。
// 正規表現が一致した時点でキャプチャグループの存在が保証されているため使っている。
function parseTerminalResponse(s: string): TerminalResponse | null {
  // CSI-prefixed responses
  // CSI で始まる応答。
  if (s.startsWith('\x1b[')) {
    let m: RegExpExecArray | null;

    if ((m = DECRPM_RE.exec(s))) {
      return {
        type: 'decrpm',
        mode: parseInt(m[1]!, 10),
        status: parseInt(m[2]!, 10),
      };
    }

    if ((m = DA1_RE.exec(s))) {
      return { type: 'da1', params: splitNumericParams(m[1]!) };
    }

    if ((m = DA2_RE.exec(s))) {
      return { type: 'da2', params: splitNumericParams(m[1]!) };
    }

    if ((m = KITTY_FLAGS_RE.exec(s))) {
      return { type: 'kittyKeyboard', flags: parseInt(m[1]!, 10) };
    }

    if ((m = CURSOR_POSITION_RE.exec(s))) {
      return {
        type: 'cursorPosition',
        row: parseInt(m[1]!, 10),
        col: parseInt(m[2]!, 10),
      };
    }

    return null;
  }

  // OSC responses (e.g. OSC 11 ; rgb:... for bg color query)
  // OSC の応答。
  // たとえば OSC 11 による背景色の問い合わせには RGB 値が返る。
  if (s.startsWith('\x1b]')) {
    const m = OSC_RESPONSE_RE.exec(s);
    if (m) {
      return { type: 'osc', code: parseInt(m[1]!, 10), data: m[2]! };
    }
  }

  // DCS responses (e.g. XTVERSION: DCS > | name ST)
  // DCS の応答。
  // たとえば XTVERSION は端末名を返す。
  if (s.startsWith('\x1bP')) {
    const m = XTVERSION_RE.exec(s);
    if (m) {
      return { type: 'xtversion', name: m[1]! };
    }
  }

  return null;
}

function splitNumericParams(params: string): number[] {
  if (!params) return [];
  return params.split(';').map((p) => parseInt(p, 10));
}

// 【補足】呼び出しをまたいで引き継ぐパーサーの状態。
// - mode: 通常入力中か、括弧付き貼り付けの途中（IN_PASTE）か。
// - incomplete: トークナイザーが保持している未完了のシーケンス（App.tsx はこれが空でなければフラッシュタイマーを設定する）。
// - pasteBuffer: 貼り付け途中の内容の蓄積。
export type KeyParseState = {
  mode: 'NORMAL' | 'IN_PASTE';
  incomplete: string;
  pasteBuffer: string;
  /**
   * Head of an expected OSC/DCS terminal response that a flush cut in half.
   * Re-prepended to the next chunk so the reply is recognized as a response
   * instead of leaking into the prompt as text.
   */
  // 受信を待っている OSC や DCS の端末応答のうち、途中でフラッシュされた前半。
  // 次のチャンクの先頭に戻すことで、応答の文字がプロンプトに漏れず、端末応答として認識される。
  pendingResponse?: string;
  /** How many chunks `pendingResponse` has already been carried across. */
  // pendingResponse をこれまで何チャンクにわたって持ち越したか。
  pendingResponseChunks?: number;
  // Internal tokenizer instance
  // 内部で使用するトークナイザー。
  _tokenizer?: Tokenizer;
};

export const INITIAL_STATE: KeyParseState = {
  mode: 'NORMAL',
  incomplete: '',
  pasteBuffer: '',
};

// 【補足】Buffer（バイト列）または文字列の入力を文字列にそろえる。
// 1 バイトだけで最上位ビットが立った入力は、古い端末が「Meta＋キー」を 8 ビット目で表す方式とみなし、
// 128 を引いて ESC を前置した形（ESC＋キー）に変換する。
function inputToString(input: Buffer | string): string {
  if (Buffer.isBuffer(input)) {
    if (input[0]! > 127 && input[1] === undefined) {
      (input[0] as unknown as number) -= 128;
      return '\x1b' + String(input);
    } else {
      return String(input);
    }
  } else if (input !== undefined && typeof input !== 'string') {
    return String(input);
  } else if (!input) {
    return '';
  } else {
    return input;
  }
}

// 【補足】入力 1 チャンクを解析し、[解析結果の配列, 新しい状態] のタプルを返す（分割代入で受け取る）。
// 引数:
//   - prevState: 前回の戻り値の状態（初回は INITIAL_STATE）。
//   - input: 受信データ。null はフラッシュ（保留中の未完了シーケンスを確定させる）を意味する。
//   - isExpectedResponsePrefix: App.tsx から terminal-querier の expectsResponsePrefix() が渡され、
//     未完了の OSC/DCS が「こちらが問い合わせ中の応答の先頭」かどうかを判定する。
// 処理の流れ:
//   1. 前回保留した応答の前半（pendingResponse）があれば、今回の入力とつなげ直す（または解放してキー入力扱い）。
//   2. トークナイザーでシーケンス（ESC で始まるもの）とテキストに分割する。
//   3. 貼り付け開始/終了の印で貼り付けモードを切り替え、その間の内容は pasteBuffer に溜める。
//   4. それ以外のシーケンスは「端末応答」→「マウス」→「キー」の順に解釈する。
//   5. ESC が欠けて届いたマウス/CSI u の残骸は ESC を付け直して解釈する。
//   6. 新しい状態を組み立てて返す。
export function parseMultipleKeypresses(
  prevState: KeyParseState,
  input: Buffer | string | null = '',
  isExpectedResponsePrefix: (sequence: string) => boolean = () => false,
): [ParsedInput[], KeyParseState] {
  const isFlush = input === null;
  let inputString = isFlush ? '' : inputToString(input);

  // Reassemble a terminal response whose head was already flushed. The tail
  // arrives here as plain text (`gb:2828/2c2c/3434 ESC \`), so without this it
  // lands in the prompt as user input.
  // 前半がすでにフラッシュされた端末応答を組み直す。
  // 後半は通常の文字列として届くため、この処理がないとユーザー入力としてプロンプトに入ってしまう。
  let pendingResponse = prevState.pendingResponse ?? '';
  let pendingResponseChunks = prevState.pendingResponseChunks ?? 0;
  let releasedPendingInput = '';
  if (!isFlush && pendingResponse) {
    if (!isExpectedResponsePrefix(pendingResponse)) {
      releasedPendingInput = pendingResponse;
      pendingResponse = '';
      pendingResponseChunks = 0;
    } else {
      const withinCarryLimit =
        pendingResponseChunks < MAX_PENDING_RESPONSE_CHUNKS;
      const isContinuation = isStringResponseContinuation(inputString);
      if (
        withinCarryLimit &&
        isContinuation &&
        pendingResponse.length + inputString.length <=
          MAX_PENDING_RESPONSE_LENGTH
      ) {
        inputString = pendingResponse + inputString;
        pendingResponseChunks++;
        pendingResponse = '';
      } else if (withinCarryLimit && !isContinuation) {
        // A user key can arrive between response chunks. Deliver it now, but
        // retain the response head so the following tail is still recognized.
        // 応答チャンクの間にユーザーのキー入力が届くことがある。
        // キーはすぐに渡すが、後続部分を元の応答として認識できるよう、応答の前半は保持する。
        pendingResponseChunks++;
      } else {
        releasedPendingInput = pendingResponse;
        pendingResponseChunks = 0;
        pendingResponse = '';
      }
    }
  }

  // Get or create tokenizer
  // トークナイザーを取得し、なければ作成する。
  const tokenizer = prevState._tokenizer ?? createTokenizer({ x10Mouse: true });

  // Tokenize the input
  // 入力をトークンに分割する。
  const tokens = isFlush ? tokenizer.flush() : tokenizer.feed(inputString);

  // Convert tokens to parsed keys, handling paste mode
  // 貼り付けモードを考慮しながら、トークンを解析済みのキーに変換する。
  const keys: ParsedInput[] = releasedPendingInput
    ? [parseKeypress(releasedPendingInput)]
    : [];
  let inPaste = prevState.mode === 'IN_PASTE';
  let pasteBuffer = prevState.pasteBuffer;

  for (const token of tokens) {
    if (token.type === 'sequence') {
      if (token.value === PASTE_START) {
        inPaste = true;
        pasteBuffer = '';
      } else if (token.value === PASTE_END) {
        // Always emit a paste key, even for empty pastes. This allows
        // downstream handlers to detect empty pastes (e.g., for clipboard
        // image handling on macOS). The paste content may be empty string.
        // 貼り付け内容が空文字列でも、必ず貼り付けキーを通知する。
        // macOS のクリップボード画像処理など、後段のハンドラーが空の貼り付けを検出できるようにするため。
        keys.push(createPasteKey(pasteBuffer));
        inPaste = false;
        pasteBuffer = '';
      } else if (inPaste) {
        // Sequences inside paste are treated as literal text
        // 貼り付けの範囲内のシーケンスは、文字列のまま扱う。
        pasteBuffer += token.value;
      } else {
        const stringResponsePayloadOffset = getStringResponsePayloadOffset(
          token.value,
        );
        const stringSequence =
          stringResponsePayloadOffset !== undefined
            ? extractEmbeddedInput(token.value, stringResponsePayloadOffset)
            : { responseSequence: token.value, inputs: [] };
        const response = parseTerminalResponse(stringSequence.responseSequence);
        if (response) {
          for (const embeddedInput of stringSequence.inputs) {
            keys.push(parseKeypress(embeddedInput));
          }
          keys.push({
            kind: 'response',
            sequence: stringSequence.responseSequence,
            response,
          });
        } else if (
          isFlush &&
          stringResponsePayloadOffset !== undefined &&
          isExpectedResponsePrefix(stringSequence.responseSequence)
        ) {
          // Unterminated terminal response: App's 50ms incomplete-sequence
          // timer fired between the head and the tail of the reply (routine
          // over SSH). Emitting it as a keypress is what put
          // `11;rgb:2828/2c2c/3434` in the prompt — carry the head over to
          // the next chunk instead. The terminal querier confirms that this
          // prefix belongs to an outstanding request, avoiding ambiguity with
          // user input such as Alt+] followed by digits.
          // `incomplete` is empty afterwards, so App stops re-arming the
          // flush timer and nothing spins.
          // 終端が届いていない端末応答。
          // SSH でよくあるように、応答の前半と後半の間で App の未完了シーケンス用の 50 ミリ秒タイマーが発火した。
          // ここでキー入力として通知すると背景色の応答がプロンプトに入るため、前半を次のチャンクまで持ち越す。
          // 端末への問い合わせ側で、受信待ちの要求に属する接頭辞か確認し、Alt+] の直後に数字を打った場合などと区別する。
          // 処理後は incomplete が空になり、App はフラッシュのタイマーを再設定しない。
          for (const embeddedInput of stringSequence.inputs) {
            keys.push(parseKeypress(embeddedInput));
          }
          if (
            stringSequence.responseSequence.length <=
            MAX_PENDING_RESPONSE_LENGTH
          ) {
            pendingResponse = stringSequence.responseSequence;
          }
        } else {
          const mouse = parseMouseEvent(token.value);
          if (mouse) {
            keys.push(mouse);
          } else {
            keys.push(parseKeypress(token.value));
          }
        }
      }
    } else if (token.type === 'text') {
      if (inPaste) {
        pasteBuffer += token.value;
      } else if (
        /^\[<\d+;\d+;\d+[Mm]$/.test(token.value) ||
        /^\[M[\x60-\x7f][\x20-\uffff]{2}$/.test(token.value)
      ) {
        // Orphaned SGR/X10 mouse tail (fullscreen only — mouse tracking is off
        // otherwise). A heavy render blocked the event loop past App's 50ms
        // flush timer, so the buffered ESC was flushed as a lone Escape and
        // the continuation `[<btn;col;rowM` arrived as text. Re-synthesize
        // with the ESC prefix so the scroll event still fires instead of
        // leaking into the prompt. The spurious Escape is gone; App.tsx's
        // readableLength check prevents it. The X10 Cb slot is narrowed to
        // the wheel range [\x60-\x7f] (0x40|modifiers + 32) — a full [\x20-]
        // range would match typed input like `[MAX]` batched into one read
        // and silently drop it as a phantom click. Click/drag orphans leak
        // as visible garbage instead; deletable garbage beats silent loss.
        // 先頭の ESC が欠けた SGR または X10 のマウス入力を、マウス追跡が有効な全画面表示でだけ扱う。
        // 重い描画でイベントループが App の 50 ミリ秒タイマーを越えて止まると、ESC と後続の文字列が別々に届く。
        // ESC を付け直してスクロールを復元し、プロンプトへの混入を防ぐ。
        // 余分な Esc は App.tsx の readableLength 判定で防ぐ。
        // X10 の Cb はホイールの範囲に限定する。
        // 広く取りすぎると、一度に届いた [MAX] などの手入力をクリックと誤認して捨てる。
        // 欠けたクリックやドラッグが文字として残る場合は、入力を黙って失うより、見える文字を削除できる方を優先する。
        const resynthesized = '\x1b' + token.value;
        const mouse = parseMouseEvent(resynthesized);
        keys.push(mouse ?? parseKeypress(resynthesized));
      } else if (/^\[\d+(?::\d+)*(?:;\d+(?::\d+)*)?u$/.test(token.value)) {
        // Orphaned CSI u tail — same flush-race as SGR mouse above. The
        // tokenizer flushed the buffered ESC as a lone Escape, and the
        // continuation `[57411;129u` or `[57404:53;129:1u` arrived as text.
        // Re-synthesize with the ESC prefix so it parses as a proper CSI u
        // keypress instead of leaking raw text like `;129u` into the prompt.
        // 先頭の ESC が欠けた CSI u も、上の SGR マウスと同じタイミングの競合で生じる。
        // トークナイザーが ESC だけを先に通知すると、原文の例のように後続が文字列として届く。
        // ESC を付け直して CSI u のキー入力として解析し、生の文字がプロンプトに入るのを防ぐ。
        const resynthesized = '\x1b' + token.value;
        keys.push(parseKeypress(resynthesized));
      } else {
        if (token.value === '\r\n') {
          keys.push(parseKeypress('\r'));
        } else {
          keys.push(parseKeypress(token.value));
        }
      }
    }
  }

  // If flushing and still in paste mode, emit content once and always leave
  // paste mode. An empty unterminated paste must not re-arm forever.
  // フラッシュ時にまだ貼り付けモードなら、内容を一度だけ通知して必ずモードを抜ける。
  // 空で終端のない貼り付けでタイマーを繰り返し設定してはいけない。
  if (isFlush && inPaste) {
    if (pasteBuffer) {
      keys.push(createPasteKey(pasteBuffer));
    }
    inPaste = false;
    pasteBuffer = '';
  }

  // Build new state
  // 更新後の状態を組み立てる。
  const incomplete = tokenizer.buffer();
  const newState: KeyParseState = {
    mode: inPaste ? 'IN_PASTE' : 'NORMAL',
    incomplete,
    pasteBuffer,
    pendingResponse,
    // Keep the carry count while the reply is still in flight — stashed here
    // or buffered in the tokenizer after a re-prepend — so the limit actually
    // bites. Reset once the stream is clean so the next reply starts fresh.
    // 応答を保留している間は、ここに保存していても先頭に戻してトークナイザーに保持していても、持ち越し回数を引き継いで上限を守る。
    // 未処理の入力がなくなれば回数をリセットし、次の応答を最初から数える。
    pendingResponseChunks:
      pendingResponse || incomplete ? pendingResponseChunks : 0,
    _tokenizer: tokenizer,
  };

  return [keys, newState];
}

// 【補足】レガシーなエスケープシーケンス（ESC を除いた部分）からキー名への対応表。
// `Record<string, string>` は「キーも値も文字列のオブジェクト」の型で、Java の Map<String, String> に近い。
// 同じキー（例: f1）でも端末の種類によって送るシーケンスが異なるため、複数の表記を登録している。
const keyName: Record<string, string> = {
  /* xterm/gnome ESC O letter */
  // xterm と GNOME の、ESC O に英字が続く形式。
  OP: 'f1',
  OQ: 'f2',
  OR: 'f3',
  OS: 'f4',
  /* Application keypad mode (numpad digits 0-9) */
  // アプリケーションキーパッドモードでのテンキーの数字 0～9。
  Op: '0',
  Oq: '1',
  Or: '2',
  Os: '3',
  Ot: '4',
  Ou: '5',
  Ov: '6',
  Ow: '7',
  Ox: '8',
  Oy: '9',
  /* Application keypad mode (numpad operators) */
  // アプリケーションキーパッドモードでのテンキーの演算子。
  Oj: '*',
  Ok: '+',
  Ol: ',',
  Om: '-',
  On: '.',
  Oo: '/',
  OM: 'return',
  /* xterm/rxvt ESC [ number ~ */
  // xterm と rxvt の、ESC [ に数値と ~ が続く形式。
  '[11~': 'f1',
  '[12~': 'f2',
  '[13~': 'f3',
  '[14~': 'f4',
  /* from Cygwin and used in libuv */
  // Cygwin に由来し、libuv でも使われる。
  '[[A': 'f1',
  '[[B': 'f2',
  '[[C': 'f3',
  '[[D': 'f4',
  '[[E': 'f5',
  /* common */
  // 共通の割り当て。
  '[15~': 'f5',
  '[17~': 'f6',
  '[18~': 'f7',
  '[19~': 'f8',
  '[20~': 'f9',
  '[21~': 'f10',
  '[23~': 'f11',
  '[24~': 'f12',
  /* xterm ESC [ letter */
  // xterm の、ESC [ に英字が続く形式。
  '[A': 'up',
  '[B': 'down',
  '[C': 'right',
  '[D': 'left',
  '[E': 'clear',
  '[F': 'end',
  '[H': 'home',
  /* xterm/gnome ESC O letter */
  // xterm と GNOME の、ESC O に英字が続く形式。
  OA: 'up',
  OB: 'down',
  OC: 'right',
  OD: 'left',
  OE: 'clear',
  OF: 'end',
  OH: 'home',
  /* xterm/rxvt ESC [ number ~ */
  // xterm と rxvt の、ESC [ に数値と ~ が続く形式。
  '[1~': 'home',
  '[2~': 'insert',
  '[3~': 'delete',
  '[4~': 'end',
  '[5~': 'pageup',
  '[6~': 'pagedown',
  /* putty */
  '[[5~': 'pageup',
  '[[6~': 'pagedown',
  /* rxvt */
  '[7~': 'home',
  '[8~': 'end',
  /* rxvt keys with modifiers */
  // rxvt の修飾キー付き入力。
  '[a': 'up',
  '[b': 'down',
  '[c': 'right',
  '[d': 'left',
  '[e': 'clear',

  '[2$': 'insert',
  '[3$': 'delete',
  '[5$': 'pageup',
  '[6$': 'pagedown',
  '[7$': 'home',
  '[8$': 'end',

  Oa: 'up',
  Ob: 'down',
  Oc: 'right',
  Od: 'left',
  Oe: 'clear',

  '[2^': 'insert',
  '[3^': 'delete',
  '[5^': 'pageup',
  '[6^': 'pagedown',
  '[7^': 'home',
  '[8^': 'end',
  /* misc. */
  // その他のキー。
  '[Z': 'tab',
};

// 【補足】「文字入力ではない特殊キー」の名前一覧。ink/events/input-event.ts と ui/contexts/KeypressContext.tsx が、
// キー名を入力文字列として扱ってよいか（例: Ctrl 付きのとき）を判定するのに使う。
export const nonAlphanumericKeys = [
  // Filter out single-character values (digits, operators from numpad) since
  // those are printable characters that should produce input
  // テンキーの数字や演算子のように1文字だけの値は一覧から除く。
  // これらは入力文字として扱う必要がある。
  ...Object.values(keyName).filter((v) => v.length > 1),
  // escape and backspace are assigned directly in parseKeypress (not via the
  // keyName map), so the spread above misses them. Without these, ctrl+escape
  // via Kitty/modifyOtherKeys leaks the literal word "escape" as input text
  // (input-event.ts:58 assigns keypress.name when ctrl is set).
  // escape と backspace は keyName の表を経由せず parseKeypress が直接割り当てるため、上の展開だけでは漏れる。
  // ここに加えないと、Kitty や modifyOtherKeys での Ctrl+Esc が escape という文字列を入力してしまう。
  // Ctrl が有効なとき、input-event.ts の58行目が keypress.name を入力文字列に使うため。
  'escape',
  'backspace',
  'wheelup',
  'wheeldown',
  'mouse',
  // Kitty keyboard protocol functional keys (F13-F35) not in keyName map
  // keyName の表にない Kitty キーボードプロトコルのファンクションキー F13～F35。
  'f13',
  'f14',
  'f15',
  'f16',
  'f17',
  'f18',
  'f19',
  'f20',
  'f21',
  'f22',
  'f23',
  'f24',
  'f25',
  'f26',
  'f27',
  'f28',
  'f29',
  'f30',
  'f31',
  'f32',
  'f33',
  'f34',
  'f35',
];

// 【補足】rxvt 系端末は Shift / Ctrl 付きの矢印キーなどを専用のシーケンス（小文字や $ / ^ 終端）で送るため、
// 修飾値のパラメーターではなくシーケンス自体から Shift / Ctrl を判定する。
const isShiftKey = (code: string): boolean => {
  return [
    '[a',
    '[b',
    '[c',
    '[d',
    '[e',
    '[2$',
    '[3$',
    '[5$',
    '[6$',
    '[7$',
    '[8$',
    '[Z',
  ].includes(code);
};

const isCtrlKey = (code: string): boolean => {
  return [
    'Oa',
    'Ob',
    'Oc',
    'Od',
    'Oe',
    '[2^',
    '[3^',
    '[5^',
    '[6^',
    '[7^',
    '[8^',
  ].includes(code);
};

/**
 * Decode XTerm-style modifier value to individual flags.
 * Modifier encoding: 1 + (shift ? 1 : 0) + (alt ? 2 : 0) + (ctrl ? 4 : 0) + (super ? 8 : 0)
 *
 * Note: `meta` here means Alt/Option (bit 2). `super` is a distinct
 * modifier (bit 8, i.e. Cmd on macOS / Win key). Most legacy terminal
 * sequences can't express super — it only arrives via kitty keyboard
 * protocol (CSI u) or xterm modifyOtherKeys.
 */
// XTerm 形式の修飾値を各フラグに分ける。
// 基準値 1 に、Shift は 1、Alt は 2、Ctrl は 4、Super は 8 を加える。
// ここで meta は Alt または Option を表す。
// super は独立した値で、macOS の Command や Windows キーに当たる。
// 古い端末シーケンスの多くは super を表現できず、Kitty の CSI u または xterm の modifyOtherKeys でのみ届く。
function decodeModifier(modifier: number): {
  shift: boolean;
  meta: boolean;
  ctrl: boolean;
  super: boolean;
} {
  const m = modifier - 1;
  return {
    shift: !!(m & 1),
    meta: !!(m & 2),
    ctrl: !!(m & 4),
    super: !!(m & 8),
  };
}

/**
 * Is `keycode` a printable text character rather than a functional key?
 *
 * Kitty keyboard protocol keycodes are the Unicode codepoint of the produced
 * character for text keys. Only ASCII (32–126) used to be decoded; anything
 * above 126 fell through as an unmapped functional key and was swallowed, so
 * a CJK character arriving as CSI u (e.g. ESC[19968u for U+4E00) could not
 * be restored as insertable text.
 */
// `keycode` が機能キーではなく表示可能な文字を表すかどうか。
// Kitty キーボードプロトコルでは、文字キーのキーコードは生成される文字の Unicode コードポイントそのもの。
// 以前は ASCII（32～126）だけをデコードし、126 を超える値は未対応の機能キーとして捨てていたため、
// CSI u で届いた CJK 文字（例: U+4E00「一」の ESC[19968u）を挿入可能な文字として復元できなかった。
function isPrintableTextCodepoint(keycode: number): boolean {
  // C0 controls and DEL
  // C0 制御文字と DEL。
  if (keycode < 32 || keycode === 127) return false;
  // C1 controls
  // C1 制御文字も表示できない。
  if (keycode >= 128 && keycode <= 159) return false;
  // Lone surrogates are not valid text
  // ペアになっていないサロゲートは有効なテキストではない。
  if (keycode >= 0xd800 && keycode <= 0xdfff) return false;
  if (keycode > 0x10ffff) return false;
  // Kitty functional keys live in the low Private Use Area (57344–57498);
  // those are matched explicitly above, and the rest of the block must stay
  // unmapped rather than decode to an invisible PUA character.
  // Kitty の機能キーには私用領域の下位（57344～57498）が割り当てられている。
  // 上で明示したキー以外は未割り当てのままにし、見えない私用文字としてデコードしない。
  if (keycode >= 57344 && keycode <= 57498) return false;
  return true;
}

/**
 * Map keycode to key name for modifyOtherKeys/CSI u sequences.
 * Handles both ASCII keycodes and Kitty keyboard protocol functional keys.
 *
 * Numpad codepoints are from Unicode Private Use Area, defined at:
 * https://sw.kovidgoyal.net/kitty/keyboard-protocol/#functional-key-definitions
 */
// modifyOtherKeys と CSI u のキーコードからキー名を求める。
// ASCII のキーコードと Kitty の機能キーの両方に対応する。
// テンキーの定義はリンク先の Kitty 仕様にあり、Unicode の私用領域を使う。
// 【補足】戻り値 undefined は「名前のないキー」で、ロックキーや修飾キー単独の押下などを
// 入力文字として扱わず握りつぶす（swallow）ために使う。
function keycodeToName(keycode: number): string | undefined {
  switch (keycode) {
    case 9:
      return 'tab';
    case 13:
      return 'return';
    case 27:
      return 'escape';
    case 32:
      return 'space';
    case 127:
      return 'backspace';
    // Kitty keyboard protocol numpad keys (KP_0 through KP_9)
    // Kitty キーボードプロトコルのテンキーの数字。
    // KP_0 から KP_9 まで。
    case 57399:
      return '0';
    case 57400:
      return '1';
    case 57401:
      return '2';
    case 57402:
      return '3';
    case 57403:
      return '4';
    case 57404:
      return '5';
    case 57405:
      return '6';
    case 57406:
      return '7';
    case 57407:
      return '8';
    case 57408:
      return '9';
    case 57409: // KP_DECIMAL（テンキーの小数点）
      return '.';
    case 57410: // KP_DIVIDE（テンキーの割り算）
      return '/';
    case 57411: // KP_MULTIPLY（テンキーの掛け算）
      return '*';
    case 57412: // KP_SUBTRACT（テンキーの引き算）
      return '-';
    case 57413: // KP_ADD（テンキーの足し算）
      return '+';
    case 57414: // KP_ENTER（テンキーの Enter）
      return 'return';
    case 57415: // KP_EQUAL（テンキーのイコール）
      return '=';
    // Kitty KP navigation and separator keys
    // Kitty のテンキーの移動キーと区切りキー。
    case 57416: // KP_SEPARATOR (typically comma on numpad)（テンキーの区切りキー。通常はカンマ。）
      return ',';
    case 57417: // KP_LEFT（テンキーの左）
      return 'left';
    case 57418: // KP_RIGHT（テンキーの右）
      return 'right';
    case 57419: // KP_UP（テンキーの上）
      return 'up';
    case 57420: // KP_DOWN（テンキーの下）
      return 'down';
    case 57421: // KP_PAGE_UP（テンキーの PageUp）
      return 'pageup';
    case 57422: // KP_PAGE_DOWN（テンキーの PageDown）
      return 'pagedown';
    case 57423: // KP_HOME（テンキーの Home）
      return 'home';
    case 57424: // KP_END（テンキーの End）
      return 'end';
    case 57425: // KP_INSERT（テンキーの Insert）
      return 'insert';
    case 57426: // KP_DELETE（テンキーの Delete）
      return 'delete';
    case 57427: // KP_BEGIN (numpad 5 without NumLock)（NumLock が無効なときのテンキーの 5。）
      return 'clear';
    // Lock keys, Print Screen, Pause, Menu — swallow (no text output)
    // ロックキー、Print Screen、Pause、Menu は入力文字を生成しないので、ここで消費する。
    case 57358: // CAPS_LOCK（Caps Lock キー）
    case 57359: // SCROLL_LOCK（Scroll Lock キー）
    case 57360: // NUM_LOCK（Num Lock キー）
    case 57361: // PRINT_SCREEN（Print Screen キー）
    case 57362: // PAUSE（Pause キー）
    case 57363: // MENU（メニューキー）
      return undefined;
    // Function keys F13-F35
    // ファンクションキー F13～F35。
    case 57376:
      return 'f13';
    case 57377:
      return 'f14';
    case 57378:
      return 'f15';
    case 57379:
      return 'f16';
    case 57380:
      return 'f17';
    case 57381:
      return 'f18';
    case 57382:
      return 'f19';
    case 57383:
      return 'f20';
    case 57384:
      return 'f21';
    case 57385:
      return 'f22';
    case 57386:
      return 'f23';
    case 57387:
      return 'f24';
    case 57388:
      return 'f25';
    case 57389:
      return 'f26';
    case 57390:
      return 'f27';
    case 57391:
      return 'f28';
    case 57392:
      return 'f29';
    case 57393:
      return 'f30';
    case 57394:
      return 'f31';
    case 57395:
      return 'f32';
    case 57396:
      return 'f33';
    case 57397:
      return 'f34';
    case 57398:
      return 'f35';
    // Modifier-only keys — swallow (no text output). These fire when a
    // modifier key is pressed/released alone under Kitty keyboard protocol
    // with report-all-keys or report-associated-text flags.
    // 単独の修飾キー入力は文字を生成しないので、ここで消費する。
    // Kitty の report-all-keys または report-associated-text フラグを有効にすると、修飾キーだけを押したり離したりしたときにも通知される。
    case 57428: // LEFT_SHIFT（左側の Shift）
    case 57429: // LEFT_CONTROL（左側の Ctrl）
    case 57430: // LEFT_ALT（左側の Alt）
    case 57431: // LEFT_SUPER（左側の Super）
    case 57432: // LEFT_HYPER（左側の Hyper）
    case 57433: // LEFT_META（左側の Meta）
    case 57434: // RIGHT_SHIFT（右側の Shift）
    case 57435: // RIGHT_CONTROL（右側の Ctrl）
    case 57436: // RIGHT_ALT（右側の Alt）
    case 57437: // RIGHT_SUPER（右側の Super）
    case 57438: // RIGHT_HYPER（右側の Hyper）
    case 57439: // RIGHT_META（右側の Meta）
      return undefined;
    default:
      // Printable ASCII characters
      // 表示可能な ASCII 文字
      if (keycode >= 32 && keycode <= 126) {
        return String.fromCharCode(keycode).toLowerCase();
      }
      // Printable non-ASCII text codepoints (CJK, accented letters, emoji, …).
      // Returned as-is — unlike ASCII letters there is no lowercase base form
      // for the CSI u encoding to normalize to.
      // 漢字などの CJK 文字、アクセント付き文字、絵文字など、印字可能な非 ASCII のコードポイントはそのまま返す。
      // CSI u 形式の ASCII 英字のように小文字に正規化しない。
      if (isPrintableTextCodepoint(keycode)) {
        return String.fromCodePoint(keycode);
      }
      return undefined;
  }
}

// 【補足】解析済みのキー入力 1 件。kind: 'key' が判別子。
// name はキー名（'up'、'return'、'a' など）、ctrl / meta（Alt/Option）/ shift / super は修飾キー、
// sequence / raw は受信した生の文字列、isPasted は貼り付けで受け取った内容か、を表す。
export type ParsedKey = {
  kind: 'key';
  fn: boolean;
  name: string | undefined;
  ctrl: boolean;
  meta: boolean;
  shift: boolean;
  option: boolean;
  super: boolean;
  sequence: string | undefined;
  raw: string | undefined;
  code?: string;
  isPasted: boolean;
};

/** A terminal response sequence (DECRPM, DA1, OSC reply, etc.) parsed
 *  out of the input stream. Not user input — consumers should dispatch
 *  to a response handler. */
// 入力ストリームから取り出した端末応答。
// DECRPM、DA1、OSC の応答などが該当する。
// 利用側はキー入力として扱わず、応答ハンドラーに渡す。
export type ParsedResponse = {
  kind: 'response';
  /** Raw escape sequence bytes, for debugging/logging */
  // デバッグやログ記録に使う、エスケープシーケンスの生バイト。
  sequence: string;
  response: TerminalResponse;
};

/** SGR mouse event with coordinates. Emitted for clicks, drags, and
 *  releases (wheel events remain ParsedKey). col/row are 1-indexed
 *  from the terminal sequence (CSI < btn;col;row M/m). */
// 座標付きの SGR マウスイベント。
// クリック、ドラッグ、解放を表す。
// ホイールは引き続き ParsedKey で扱う。
// 列と行は端末シーケンスと同じく 1 から数える。
export type ParsedMouse = {
  kind: 'mouse';
  /** Raw SGR button code. Low 2 bits = button (0=left,1=mid,2=right),
   *  bit 5 (0x20) = drag/motion, bit 6 (0x40) = wheel. */
  // SGR の生のボタンコード。
  // 下位 2 ビットがボタンを示し、0 が左、1 が中、2 が右。
  // ビット 5（0x20）はドラッグや移動、ビット 6（0x40）はホイール。
  button: number;
  /** 'press' for M terminator, 'release' for m terminator */
  // 終端が M なら press、m なら release。
  action: 'press' | 'release';
  /** 1-indexed column (from terminal) */
  // 端末から受け取った、1 から始まる列番号。
  col: number;
  /** 1-indexed row (from terminal) */
  // 端末から受け取った、1 から始まる行番号。
  row: number;
  sequence: string;
};

/** Everything that can come out of the input parser: a user keypress/paste,
 *  a mouse click/drag event, or a terminal response to a query we sent. */
// 入力パーサーが返す全種類。
// ユーザーのキー入力や貼り付け、マウスのクリックやドラッグ、こちらからの問い合わせに対する端末応答。
export type ParsedInput = ParsedKey | ParsedMouse | ParsedResponse;

/**
 * Parse an SGR mouse event sequence into a ParsedMouse, or null if not a
 * mouse event or if it's a wheel event (wheel stays as ParsedKey for the
 * keybinding system). Button bit 0x40 = wheel, bit 0x20 = drag/motion.
 */
// SGR マウスシーケンスを ParsedMouse に変換する。
// マウス以外とホイールは null を返す。
// ホイールはキー割り当てで処理するため ParsedKey として残す。
// ボタンの 0x40 はホイール、0x20 はドラッグや移動を表す。
function parseMouseEvent(s: string): ParsedMouse | null {
  const match = SGR_MOUSE_RE.exec(s);
  if (!match) return null;
  const button = parseInt(match[1]!, 10);
  // Wheel events (bit 6 set, low bits 0/1 for up/down) stay as ParsedKey
  // so the keybinding system can route them to scroll handlers.
  // ビット 6 が立つホイールイベントは ParsedKey のままにし、キー割り当てを介してスクロールハンドラーに渡す。
  // 下位ビットの 0 と 1 が上と下を示す。
  if ((button & 0x40) !== 0) return null;
  return {
    kind: 'mouse',
    button,
    action: match[4] === 'M' ? 'press' : 'release',
    col: parseInt(match[2]!, 10),
    row: parseInt(match[3]!, 10),
    sequence: s,
  };
}

// 【補足】シーケンス（またはテキスト）1 つを ParsedKey に変換する。判定の優先順位:
//   1. Kitty の CSI u → 2. xterm modifyOtherKeys → 3. SGR マウスのホイール → 4. X10 マウス
//   → 5. 単一の制御文字・ASCII 文字（Enter、Tab、Backspace、Ctrl+英字など）→ 6. ESC＋英数字（Alt+キー）
//   → 7. レガシーなファンクションキー（FN_KEY_RE と keyName 表）。
// 新しいプロトコルほど情報が正確なので先に判定する。
function parseKeypress(s: string = ''): ParsedKey {
  let parts;

  const key: ParsedKey = {
    kind: 'key',
    name: '',
    fn: false,
    ctrl: false,
    meta: false,
    shift: false,
    option: false,
    super: false,
    sequence: s,
    raw: s,
    isPasted: false,
  };

  key.sequence = key.sequence || s || key.name;

  // Handle CSI u (kitty keyboard protocol): ESC [ codepoint [; modifier] u
  // Example: ESC[13;2u = Shift+Enter, ESC[27u = Escape (no modifiers)
  // Extended Kitty format: ESC[keycode:alternate;modifier:event_type u
  // Example: ESC[57404:53;129:1u = numpad 5 with NumLock (modifier 129 = 1+128)
  // Kitty キーボードプロトコルの CSI u を処理する。
  // 例は Shift+Enter と修飾キーなしの Esc。
  // 拡張形式には代替キーコードとイベント種別も入る。
  // 最後の例は NumLock が有効なテンキーの 5 で、修飾値 129 は 1 と 128 の和。
  let match: RegExpExecArray | null;
  if ((match = CSI_U_RE.exec(s))) {
    // Extract primary value from colon-separated sub-fields
    // e.g., "57404:53" → 57404 (keycode), "129:1" → 129 (modifier)
    // コロンで区切られた各グループの先頭を取る。
    // 例ではキーコードを 57404、修飾値を 129 として取り出す。
    const codepointStr = match[1]!.split(':')[0]!;
    const codepoint = parseInt(codepointStr, 10);
    // Modifier defaults to 1 (no modifiers) when not present.
    // Strip colon sub-fields (event_type) from modifier param too.
    // 修飾値を省略した場合の既定は 1 で、修飾キーなしを示す。
    // 修飾値についてもコロンの後のイベント種別を除く。
    const modifierStr = match[2] ? match[2].split(':')[0]! : '1';
    let modifier = parseInt(modifierStr, 10);
    // Strip the NumLock bit (bit 7, value 128). Kitty encodes NumLock state
    // in modifier bit 7: NumLock ON → modifier += 128. e.g., no other mods +
    // NumLock = 1 + 128 = 129. This bit is informational only — we don't want
    // it to pollute shift/ctrl/meta/super detection.
    // NumLock を示すビット 7（128）を取り除く。
    // Kitty は NumLock が有効な場合に修飾値に 128 を加えるので、ほかに修飾がなければ 129 になる。
    // この値は状態を示すだけで、Shift、Ctrl、Meta、Super の検出には影響させない。
    modifier = modifier & ~128;
    // Also strip Caps Lock bit (bit 6, value 64) for the same reason.
    // 同じ理由で、Caps Lock を示すビット 6（64）も取り除く。
    modifier = modifier & ~64;
    const mods = decodeModifier(modifier);
    const name = keycodeToName(codepoint);
    return {
      kind: 'key',
      name,
      fn: false,
      ctrl: mods.ctrl,
      meta: mods.meta,
      shift: mods.shift,
      option: false,
      super: mods.super,
      sequence: s,
      raw: s,
      isPasted: false,
    };
  }

  // Handle xterm modifyOtherKeys: ESC [ 27 ; modifier ; keycode ~
  // Must run before FN_KEY_RE — FN_KEY_RE only allows 2 params before ~ and
  // would leave the tail as garbage if it partially matched.
  // xterm の modifyOtherKeys を処理する。
  // FN_KEY_RE は ~ の前にパラメーターを2つまでしか受け取らず、部分一致すると末尾の不要な文字が残るため、そちらより先に処理する。
  if ((match = MODIFY_OTHER_KEYS_RE.exec(s))) {
    const mods = decodeModifier(parseInt(match[1]!, 10));
    const name = keycodeToName(parseInt(match[2]!, 10));
    return {
      kind: 'key',
      name,
      fn: false,
      ctrl: mods.ctrl,
      meta: mods.meta,
      shift: mods.shift,
      option: false,
      super: mods.super,
      sequence: s,
      raw: s,
      isPasted: false,
    };
  }

  // SGR mouse wheel events. Click/drag/release events are handled
  // earlier by parseMouseEvent and emitted as ParsedMouse, so they
  // never reach here. Mask with 0x43 (bits 6+1+0) to check wheel-flag
  // + direction while ignoring modifier bits (Shift=0x04, Meta=0x08,
  // Ctrl=0x10) — modified wheel events (e.g. Ctrl+scroll, button=80)
  // should still be recognized as wheelup/wheeldown.
  // SGR のホイール操作を扱う。
  // クリック、ドラッグ、解放は先に parseMouseEvent が ParsedMouse として通知するため、ここには来ない。
  // 0x43 でビット 6、1、0 を取り出し、修飾キーのビット（Shift は 0x04、Meta は 0x08、Ctrl は 0x10）を除いてホイールと方向を判定する。
  // Ctrl を押したスクロール（ボタン値 80）なども上下のホイールとして認識できる。
  if ((match = SGR_MOUSE_RE.exec(s))) {
    const button = parseInt(match[1]!, 10);
    if ((button & 0x43) === 0x40) return createNavKey(s, 'wheelup', false);
    if ((button & 0x43) === 0x41) return createNavKey(s, 'wheeldown', false);
    // Shouldn't reach here (parseMouseEvent catches non-wheel) but be safe
    // ホイール以外は parseMouseEvent が処理するため通常は届かないが、念のため扱う。
    return createNavKey(s, 'mouse', false);
  }

  // X10 mouse: CSI M + 3 raw bytes (Cb+32, Cx+32, Cy+32). Terminals that
  // ignore DECSET 1006 (SGR) but honor 1000/1002 emit this legacy encoding.
  // Button bits match SGR: 0x40 = wheel, low bit = direction. Non-wheel
  // X10 events (clicks/drags) are swallowed here — we only enable mouse
  // tracking in alt-screen and only need wheel for ScrollBox.
  // X10 マウスは CSI M の後にボタン、列、行をそれぞれ 32 加算した生バイトで送る。
  // DECSET 1006 の SGR 形式を受け付けず、1000 や 1002 に応じる端末で使われる旧形式。
  // ボタンのビットは SGR と共通で、0x40 がホイール、下位ビットが方向を示す。
  // マウス追跡を有効にするのは代替画面だけで、ScrollBox が必要とするのはホイールなので、X10 のクリックやドラッグはここで消費する。
  if (s.length === 6 && s.startsWith('\x1b[M')) {
    const button = s.charCodeAt(3) - 32;
    if ((button & 0x43) === 0x40) return createNavKey(s, 'wheelup', false);
    if ((button & 0x43) === 0x41) return createNavKey(s, 'wheeldown', false);
    return createNavKey(s, 'mouse', false);
  }

  // The ESC-prefixed variants are how a terminal without kitty keyboard protocol
  // or modifyOtherKeys encodes Alt+<key> ("meta sends escape"). Terminal.app with
  // "Use Option as Meta key" sends ESC CR for Option+Enter, and terminals whose
  // Enter emits CRLF send ESC CR LF. Without these, the sequence matches nothing
  // below (META_KEY_CODE_RE only covers ESC+alphanumeric) and falls through as a
  // nameless, insertable key — which the coalesced-submit path then sends as a
  // message. Bare CRLF is already normalized to CR before parseKeypress sees it.
  //
  // ESC TAB is deliberately NOT handled here: naming it would make Option+Tab a
  // real {name:'tab', alt:true}, and handlers that test `key.name === 'tab'`
  // without checking modifiers (ghost-text acceptance in InputPrompt, the
  // ModelDialog persist toggle, several dialogs) would start firing on it.
  // Kitty キーボードプロトコルや modifyOtherKeys のない端末では、Alt とほかのキーの組み合わせを ESC 付きで表す。
  // Option を Meta として使う設定のターミナル.app では、Option+Enter が ESC＋CR になる。
  // Enter が CRLF の端末では ESC＋CR＋LF が届く。
  // これらを拾わないと、下の META_KEY_CODE_RE は ESC と英数字だけを対象にするので、名前のない挿入可能なキーとして扱われ、まとめて届いた入力を送信する経路に入ってしまう。
  // 単独の CRLF は parseKeypress より前に CR に正規化される。
  // ESC＋Tab はここで名前を付けない。
  // Alt 付きの tab にすると、修飾キーを調べずキー名だけを見る InputPrompt の補完候補の確定、ModelDialog の永続化切り替えなどが Option+Tab で発動するため。
  if (s === '\r' || s === '\x1b\r' || s === '\x1b\r\n') {
    key.name = 'return';
    key.meta = s.charAt(0) === '\x1b';
    if (!key.meta) {
      key.raw = undefined;
    }
  } else if (s === '\n' || s === '\x1b\n') {
    key.name = 'enter';
    key.meta = s.charAt(0) === '\x1b';
  } else if (s === '\t') {
    key.name = 'tab';
  } else if (s === '\b' || s === '\x1b\b') {
    key.name = 'backspace';
    key.meta = s.charAt(0) === '\x1b';
  } else if (s === '\x7f' || s === '\x1b\x7f') {
    key.name = 'backspace';
    key.meta = s.charAt(0) === '\x1b';
  } else if (s === '\x1b' || s === '\x1b\x1b') {
    key.name = 'escape';
    key.meta = s.length === 2;
  } else if (s === ' ' || s === '\x1b ') {
    key.name = 'space';
    key.meta = s.length === 2;
  } else if (s === '\x1f') {
    key.name = '_';
    key.ctrl = true;
  } else if (s <= '\x1a' && s.length === 1) {
    // 【補足】Ctrl+A～Ctrl+Z は 0x01～0x1a の制御文字として届くので、'a' からの相対位置でキー名に戻す。
    key.name = String.fromCharCode(s.charCodeAt(0) + 'a'.charCodeAt(0) - 1);
    key.ctrl = true;
  } else if (s.length === 1 && s >= '0' && s <= '9') {
    key.name = 'number';
  } else if (s.length === 1 && s >= 'a' && s <= 'z') {
    key.name = s;
  } else if (s.length === 1 && s >= 'A' && s <= 'Z') {
    key.name = s.toLowerCase();
    key.shift = true;
  } else if (s.length === 1 && s >= '!' && s <= '~') {
    // Legacy terminal input does not carry modifier metadata for printable
    // punctuation. Preserve the emitted character as the key name so
    // punctuation shortcuts (for example `?`) can still be matched.
    // 従来の端末では、印字可能な句読点や記号に修飾キーのメタデータが付かない。
    // ? などのショートカットを照合できるよう、端末が送った文字をキー名として残す。
    key.name = s;
  } else if ((parts = META_KEY_CODE_RE.exec(s))) {
    key.name = parts[1]!.toLowerCase();
    key.meta = true;
    key.shift = /^[A-Z]$/.test(parts[1]!);
  } else if ((parts = FN_KEY_RE.exec(s))) {
    const segs = [...s];

    if (segs[0] === '\u001b' && segs[1] === '\u001b') {
      key.option = true;
    }

    const code = [parts[1], parts[2], parts[4], parts[6]]
      .filter(Boolean)
      .join('');

    // 【補足】parts[3] / parts[5] は実際には文字列（例: '5'）だが `as number` で型だけ数値扱いにしている。
    // JavaScript の `-` 演算子は文字列を数値に暗黙変換するので、'5' - 1 は 4 になり期待どおり動く。
    const modifier = ((parts[3] || parts[5] || 1) as number) - 1;

    key.ctrl = !!(modifier & 4);
    key.meta = !!(modifier & 2);
    key.super = !!(modifier & 8);
    key.shift = !!(modifier & 1);
    key.code = code;

    key.name = keyName[code];
    key.shift = isShiftKey(code) || key.shift;
    key.ctrl = isCtrlKey(code) || key.ctrl;
  }

  // iTerm in natural text editing mode
  // iTerm のナチュラルテキスト編集モード。
  if (key.raw === '\x1Bb') {
    key.meta = true;
    key.name = 'left';
  } else if (key.raw === '\x1Bf') {
    key.meta = true;
    key.name = 'right';
  }

  switch (s) {
    case '\u001b[1~':
      return createNavKey(s, 'home', false);
    case '\u001b[4~':
      return createNavKey(s, 'end', false);
    case '\u001b[5~':
      return createNavKey(s, 'pageup', false);
    case '\u001b[6~':
      return createNavKey(s, 'pagedown', false);
    case '\u001b[1;5D':
      return createNavKey(s, 'left', true);
    case '\u001b[1;5C':
      return createNavKey(s, 'right', true);
  }

  return key;
}

// 【補足】名前と Ctrl の有無だけを指定した、修飾なしのナビゲーション系キー（Home、ホイールなど）を作る補助関数。
function createNavKey(s: string, name: string, ctrl: boolean): ParsedKey {
  return {
    kind: 'key',
    name,
    ctrl,
    meta: false,
    shift: false,
    option: false,
    super: false,
    fn: false,
    sequence: s,
    raw: s,
    isPasted: false,
  };
}
