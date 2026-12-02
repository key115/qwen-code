/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import { nonAlphanumericKeys, type ParsedKey } from '../parse-keypress.js';
import { Event } from './event.js';

export type Key = {
  upArrow: boolean;
  downArrow: boolean;
  leftArrow: boolean;
  rightArrow: boolean;
  pageDown: boolean;
  pageUp: boolean;
  wheelUp: boolean;
  wheelDown: boolean;
  home: boolean;
  end: boolean;
  return: boolean;
  escape: boolean;
  ctrl: boolean;
  shift: boolean;
  fn: boolean;
  tab: boolean;
  backspace: boolean;
  delete: boolean;
  meta: boolean;
  super: boolean;
};

function parseKey(keypress: ParsedKey): [Key, string] {
  const key: Key = {
    upArrow: keypress.name === 'up',
    downArrow: keypress.name === 'down',
    leftArrow: keypress.name === 'left',
    rightArrow: keypress.name === 'right',
    pageDown: keypress.name === 'pagedown',
    pageUp: keypress.name === 'pageup',
    wheelUp: keypress.name === 'wheelup',
    wheelDown: keypress.name === 'wheeldown',
    home: keypress.name === 'home',
    end: keypress.name === 'end',
    return: keypress.name === 'return',
    escape: keypress.name === 'escape',
    fn: keypress.fn,
    ctrl: keypress.ctrl,
    shift: keypress.shift,
    tab: keypress.name === 'tab',
    backspace: keypress.name === 'backspace',
    delete: keypress.name === 'delete',
    // `parseKeypress` parses \u001B\u001B[A (meta + up arrow) as meta = false
    // but with option = true, so we need to take this into account here
    // to avoid breaking changes in Ink.
    // TODO(vadimdemedes): consider removing this in the next major version.
    // parseKeypress は Meta と上矢印の組み合わせを meta=false、option=true として解析する。
    // Ink の互換性を保つためここで考慮する。
    // 次のメジャーバージョンでこの処理の削除を検討する。
    meta: keypress.meta || keypress.name === 'escape' || keypress.option,
    // Super (Cmd on macOS / Win key) — only arrives via kitty keyboard
    // protocol CSI u sequences. Distinct from meta (Alt/Option) so
    // bindings like cmd+c can be expressed separately from opt+c.
    // Super（macOS の Cmd、Windows キー）は Kitty キーボードプロトコルの CSI u でのみ届く。
    // cmd+c と opt+c などを別々に割り当てられるよう、Alt/Option を表す meta と区別する。
    super: keypress.super,
  };

  let input = keypress.ctrl ? keypress.name : keypress.sequence;

  // Handle undefined input case
  // 入力が未定義の場合を扱う。
  if (input === undefined) {
    input = '';
  }

  // When ctrl is set, keypress.name for space is the literal word "space".
  // Convert to actual space character for consistency with the CSI u branch
  // (which maps 'space' → ' '). Without this, ctrl+space leaks the literal
  // word "space" into text input.
  // Ctrl が押されると空白の keypress.name は文字列 space になる。
  // CSI u の処理と同じく実際の空白 1 文字に変換し、Ctrl+Space で入力欄に space という単語が入るのを防ぐ。
  if (keypress.ctrl && input === 'space') {
    input = ' ';
  }

  // Suppress unrecognized escape sequences that were parsed as function keys
  // (matched by FN_KEY_RE) but have no name in the keyName map.
  // Examples: ESC[25~ (F13/Right Alt on Windows), ESC[26~ (F14), etc.
  // Without this, the ESC prefix is stripped below and the remainder (e.g.,
  // "[25~") leaks into the input as literal text.
  // FN_KEY_RE に一致してファンクションキーと解析されても、keyName の表に名前がないエスケープシーケンスは入力しない。
  // たとえば Windows の F13/右 Alt や F14 のシーケンスで、後続処理が ESC だけを取り除き、残りがテキストとして入力されるのを防ぐ。
  if (keypress.code && !keypress.name) {
    input = '';
  }

  // Suppress ESC-less SGR mouse fragments. When a heavy React commit blocks
  // the event loop past App's 50ms NORMAL_TIMEOUT flush, a CSI split across
  // stdin chunks gets its buffered ESC flushed as a lone Escape key, and the
  // continuation arrives as a text token with name='' — which falls through
  // all of parseKeypress's ESC-anchored regexes and the nonAlphanumericKeys
  // clear below (name is falsy). The fragment then leaks into the prompt as
  // literal `[<64;74;16M`. This is the same defensive sink as the F13 guard
  // above; the underlying tokenizer-flush race is upstream of this layer.
  // ESC が欠けた SGR マウスイベントの断片を捨てる。
  // 負荷の高い React コミットが App の NORMAL_TIMEOUT（50 ミリ秒）より長くイベントループを塞ぐと、標準入力で分割された CSI の先頭の ESC が単独の Escape として先に処理されることがある。
  // 後半は名前が空のテキストとして届き、ESC を前提とする正規表現にも非英数字キーの除去にも一致せず、プロンプトに残ってしまう。
  // ここでは F13 と同じく入力を防ぐ。
  // 原因となるトークン化と強制出力の競合はこの層より前にある。
  if (!keypress.name && /^\[<\d+;\d+;\d+[Mm]/.test(input)) {
    input = '';
  }

  // Suppress orphaned CSI u fragments. Same tokenizer-flush race as SGR mouse
  // above: ESC flushed as lone Escape, tail like `[57411;129u` or partial
  // `;129u` or `129u` arrives as text. parseMultipleKeypresses re-synthesizes
  // full `[digits;digits u` patterns, but partial tails (e.g. `;129u` when the
  // `[57411` part was in a prior chunk) can still slip through. Catch and
  // suppress any remaining digit/semicolon/colon fragments ending in `u`.
  // 先頭が欠けた CSI u の断片を除く。
  // SGR マウスイベントと同じ競合で ESC だけが Escape として処理され、残りの全部または一部がテキストになることがある。
  // parseMultipleKeypresses は完全な形の並びを復元できるが、先頭の数字が前のチャンクに入った部分列は残り得る。
  // 数字、セミコロン、コロンから成り u で終わる残りの断片をここで除く。
  if (/^[\[;\d:]*\d+u$/.test(input) && !keypress.name) {
    input = '';
  }

  // Strip meta if it's still remaining after `parseKeypress`
  // TODO(vadimdemedes): remove this in the next major version.
  // parseKeypress の後に meta が残っていれば取り除く。
  // 次のメジャーバージョンでこの処理を削除する予定。
  if (input.startsWith('\u001B')) {
    input = input.slice(1);
  }

  // Track whether we've already processed this as a special sequence
  // that converted input to the key name (CSI u or application keypad mode).
  // For these, we don't want to clear input with nonAlphanumericKeys check.
  // CSI u またはアプリケーションキーパッドの特殊シーケンスとして、すでに入力をキー名へ変換したか覚えておく。
  // 変換済みなら後続の nonAlphanumericKeys 判定で入力を消去しない。
  let processedAsSpecialSequence = false;

  // Handle CSI u sequences (Kitty keyboard protocol): after stripping ESC,
  // we're left with "[codepoint;modifieru" (e.g., "[98;3u" for Alt+b).
  // Use the parsed key name instead for input handling. Require digit or
  // `;` after [ — real CSI u always has the form `[<digits>…u`, plus the
  // empty-keycode variant `[;<modifier>u` that Windows Terminal emits for
  // numpad keys with NumLock when no kitty keycode is mapped. A bare
  // startsWith('[') would false-match X10 mouse at row 85 (Cy = 85+32 = 'u'),
  // leaking the literal text "mouse" into the prompt via processedAsSpecialSequence.
  // Kitty の CSI u は ESC を除いたコードポイントと修飾キーの列を、解析済みのキー名に変換して扱う。
  // 開き角括弧の次に数字かセミコロンを要求する。
  // 通常は数字が続き、Windows Terminal が NumLock 有効のテンキーで対応する Kitty のキーコードを持たない場合はキーコードが空になる。
  // 開き角括弧だけで判定すると、第 85 行の X10 マウス入力も末尾の座標が u（85+32）になるため誤認し、プロンプトに mouse という文字列が入る。
  if (/^\[[\d;]/.test(input) && input.endsWith('u')) {
    if (!keypress.name) {
      // Unmapped Kitty functional key (Caps Lock 57358, F13–F35, KP nav,
      // bare modifiers, etc.) — keycodeToName() returned undefined. Swallow
      // so the raw "[57358u" doesn't leak into the prompt. See #38781.
      // Caps Lock（57358）、F13～F35、テンキーの移動キー、修飾キー単独など、Kitty の機能キーに対応する名前がなく keycodeToName() が undefined を返した場合。
      // 生のキーシーケンスをプロンプトに入れないよう捨てる。
      // issue 38781 参照。
      input = '';
    } else {
      // 'space' → ' '; 'escape' → '' (key.escape carries it;
      // processedAsSpecialSequence bypasses the nonAlphanumericKeys
      // clear below, so we must handle it explicitly here);
      // otherwise use key name.
      // space は空白 1 文字、escape は空文字列、それ以外はキー名にする。
      // Escape は key.escape で伝わり、processedAsSpecialSequence により後続の非英数字キーの消去を通らないため、ここで明示的に処理する。
      input =
        keypress.name === 'space'
          ? ' '
          : keypress.name === 'escape'
            ? ''
            : keypress.name;
    }
    processedAsSpecialSequence = true;
  }

  // Handle xterm modifyOtherKeys sequences: after stripping ESC, we're left
  // with "[27;modifier;keycode~" (e.g., "[27;3;98~" for Alt+b). Same
  // extraction as CSI u — without this, printable-char keycodes (single-letter
  // names) skip the nonAlphanumericKeys clear and leak "[27;..." as input.
  // xterm の modifyOtherKeys シーケンスも、ESC を除いた修飾キーとキーコードの列から CSI u と同様に入力を抽出する。
  // 省略すると、名前が 1 文字の表示可能なキーは非英数字キーの消去を通らず、シーケンスの残りが入力される。
  if (input.startsWith('[27;') && input.endsWith('~')) {
    if (!keypress.name) {
      // Unmapped modifyOtherKeys keycode — swallow for consistency with
      // the CSI u handler above. Practically untriggerable today (xterm
      // modifyOtherKeys only sends ASCII keycodes, all mapped), but
      // guards against future terminal behavior.
      // 未対応の modifyOtherKeys キーコードは CSI u と同様に捨てる。
      // 現在の xterm が送るのは対応済みの ASCII キーコードだけなので通常は該当しないが、将来の端末の動作にも備える。
      input = '';
    } else {
      input =
        keypress.name === 'space'
          ? ' '
          : keypress.name === 'escape'
            ? ''
            : keypress.name;
    }
    processedAsSpecialSequence = true;
  }

  // Handle application keypad mode sequences: after stripping ESC,
  // we're left with "O<letter>" (e.g., "Op" for numpad 0, "Oy" for numpad 9).
  // Use the parsed key name (the digit character) for input handling.
  // アプリケーションキーパッドモードでは ESC の後に O と 1 文字が続く（テンキー 0 は Op、9 は Oy）。
  // 解析後のキー名に当たる数字を入力に使う。
  if (
    input.startsWith('O') &&
    input.length === 2 &&
    keypress.name &&
    keypress.name.length === 1
  ) {
    input = keypress.name;
    processedAsSpecialSequence = true;
  }

  // Clear input for non-alphanumeric keys (arrows, function keys, etc.)
  // Skip this for CSI u and application keypad mode sequences since
  // those were already converted to their proper input characters.
  // 矢印やファンクションキーなど、英数字以外のキーの入力を消す。
  // CSI u とアプリケーションキーパッドのシーケンスはすでに正しい文字に変換したため対象外とする。
  if (
    !processedAsSpecialSequence &&
    keypress.name &&
    nonAlphanumericKeys.includes(keypress.name)
  ) {
    input = '';
  }

  // Set shift=true for uppercase letters (A-Z)
  // Must check it's actually a letter, not just any char unchanged by toUpperCase
  // A～Z の大文字なら shift=true にする。
  // toUpperCase で変わらないというだけでは英字以外も該当するため、実際に英字かを確かめる。
  if (
    input.length === 1 &&
    typeof input[0] === 'string' &&
    input[0] >= 'A' &&
    input[0] <= 'Z'
  ) {
    key.shift = true;
  }

  return [key, input];
}

export class InputEvent extends Event {
  readonly keypress: ParsedKey;
  readonly key: Key;
  readonly input: string;

  constructor(keypress: ParsedKey) {
    super();
    const [key, input] = parseKey(keypress);

    this.keypress = keypress;
    this.key = key;
    this.input = input;
  }
}
