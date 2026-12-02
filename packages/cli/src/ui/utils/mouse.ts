/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 *
 * Adapted from gemini-cli (Google LLC, Apache-2.0):
 * packages/cli/src/ui/utils/mouse.ts + utils/input.ts. Trimmed to the
 * subset the virtual-viewport scroll path needs (SGR + X11 parsing,
 * incomplete-sequence detection, enable/disable helpers).
 */

// 【補足】このファイルの役割: 端末から標準入力に届くマウスイベントのエスケープシーケンスを解析し、
// MouseEvent オブジェクトに変換する。また、端末のマウス追跡モードを有効／無効にするシーケンスを出力する。
// （ヘッダーの訳: gemini-cli の mouse.ts と utils/input.ts を元に、仮想ビューポートのスクロールに必要な
// 部分（SGR / X11 形式の解析、未完了シーケンスの検出、有効化・無効化ヘルパー）だけに絞ったもの。）
// 主な利用箇所: ui/contexts/KeypressContext.tsx（parseSGRMouseEvent と MAX_SGR_MOUSE_SEQUENCE_LENGTH で
// キー入力ストリームから SGR マウスシーケンスを切り出す）、
// ui/hooks/useMouseEvents.ts（追跡モードの切り替えとイベント配信）。MouseEvent 型は多数のコンポーネントが参照する。
// 【補足】2 種類の形式:
//   - SGR（拡張）形式: ESC [ < ボタン ; 列 ; 行 M（押下）/ m（解放）。数値が 10 進文字列なので大きな座標も表せる
//   - X11（旧）形式: ESC [ M の後に 3 バイト（ボタン・列・行にそれぞれ 32 を足した文字）。223 列を超えると表せない

// `\x1b` text escape rather than the raw 0x1B byte — the byte form is
// fragile against transports that silently strip control chars (terminal
// copies, some code-review viewers, certain linters). A previous draft
// had the raw byte and was caught by review.
//
// 日本語
// 生の 0x1B バイトではなく `\x1b` というテキストのエスケープ表記を使う。バイトそのものは、制御文字を
// 黙って取り除いてしまう経路（端末からのコピー、一部のコードレビュー用ビューア、特定のリンター）に
// 弱いため。以前の草稿では生のバイトを使っており、レビューで指摘された。
const ESC = '\x1b';

// 【補足】各形式のシーケンスの先頭部分（接頭辞）。このファイル内の couldBeMouseSequence 等で使う。
export const SGR_EVENT_PREFIX = `${ESC}[<`;
export const X11_EVENT_PREFIX = `${ESC}[M`;

/**
 * Upper bound on an SGR mouse sequence's length while still incomplete. SGR
 * sequences (`\x1b[<btn;col;rowM`) are short; once a buffer exceeds this
 * without a terminator it is treated as garbage and abandoned so it doesn't
 * swallow real input. Shared by isIncompleteMouseSequence and the SGR
 * reassembly buffer in KeypressContext.
 *
 * 日本語
 * 未完了状態の SGR マウスシーケンスの長さの上限。SGR シーケンス（`\x1b[<btn;col;rowM`）は短いため、
 * 終端文字が来ないままバッファがこの長さを超えたら、ゴミとみなして破棄する。そうしないと本物の
 * 入力まで飲み込んでしまう。isIncompleteMouseSequence と、KeypressContext 内の SGR 再組み立て用
 * バッファの両方で共有する。
 */
export const MAX_SGR_MOUSE_SEQUENCE_LENGTH = 50;

// 【補足】シーケンス解析用の正規表現。SGR はボタン・列・行の 3 つの数値と終端（M=押下 / m=解放）を、
// X11 は ESC [ M の後の任意の 3 文字をキャプチャする（[\s\S] は改行を含む任意の 1 文字）。
// 下の eslint-disable は、正規表現中の制御文字 \x1b に対する lint 警告を抑止するもの。
// eslint-disable-next-line no-control-regex
export const SGR_MOUSE_REGEX = /^\x1b\[<(\d+);(\d+);(\d+)([mM])/;
// eslint-disable-next-line no-control-regex
export const X11_MOUSE_REGEX = /^\x1b\[M([\s\S]{3})/;

// 【補足】解析後のイベント名（文字列リテラルのユニオン型）。move はボタンを押したままの移動（ドラッグ）
// またはホバー（'any' 追跡モード時）。
export type MouseEventName =
  | 'left-press'
  | 'left-release'
  | 'right-press'
  | 'right-release'
  | 'middle-press'
  | 'middle-release'
  | 'scroll-up'
  | 'scroll-down'
  | 'scroll-left'
  | 'scroll-right'
  | 'move';

// 【補足】マウスイベント。col / row は 1 始まりの端末座標（左上が 1,1）。shift / meta / ctrl は
// 同時に押されていた修飾キー、button は押された（または解放された）ボタン。
// DOM の MouseEvent とは別物（同名だが端末用の独自型）。
export interface MouseEvent {
  name: MouseEventName;
  col: number;
  row: number;
  shift: boolean;
  meta: boolean;
  ctrl: boolean;
  button: 'left' | 'middle' | 'right' | 'none';
}

// 【補足】SGR のボタンコード（ビットフィールド）からイベント名を決める。ビットの意味:
//   - 下位 2 ビット（& 3）: 0=左, 1=中, 2=右, 3=なし
//   - 4: Shift, 8: Meta(Alt), 16: Ctrl（修飾キー）
//   - 32: 移動（motion）
//   - 64: ホイール（下位ビット 0=上, 1=下。66/67 は横スクロール）
// `as MouseEventName` は型アサーション（テンプレートリテラルの結果を string ではなくユニオン型として扱わせる）。
function getEventName(
  buttonCode: number,
  isRelease: boolean,
): MouseEventName | null {
  const isMove = (buttonCode & 32) !== 0;
  if (buttonCode === 66) return 'scroll-left';
  if (buttonCode === 67) return 'scroll-right';
  if ((buttonCode & 64) === 64) {
    return (buttonCode & 1) === 0 ? 'scroll-up' : 'scroll-down';
  }
  if (isMove) return 'move';
  const button = buttonCode & 3;
  const type = isRelease ? 'release' : 'press';
  switch (button) {
    case 0:
      return `left-${type}` as MouseEventName;
    case 1:
      return `middle-${type}` as MouseEventName;
    case 2:
      return `right-${type}` as MouseEventName;
    default:
      return null;
  }
}

function buttonFromCode(code: number): MouseEvent['button'] {
  switch (code & 3) {
    case 0:
      return 'left';
    case 1:
      return 'middle';
    case 2:
      return 'right';
    default:
      return 'none';
  }
}

// 【補足】バッファ先頭の SGR マウスシーケンスを解析する。戻り値の length は消費した文字数で、
// 呼び出し側はその分だけバッファを進めて残りの入力を処理する。解析できなければ null。
export function parseSGRMouseEvent(
  buffer: string,
): { event: MouseEvent; length: number } | null {
  const match = buffer.match(SGR_MOUSE_REGEX);
  if (!match) return null;
  const buttonCode = parseInt(match[1], 10);
  const col = parseInt(match[2], 10);
  const row = parseInt(match[3], 10);
  const isRelease = match[4] === 'm';
  const name = getEventName(buttonCode, isRelease);
  if (!name) return null;
  return {
    event: {
      name,
      col,
      row,
      shift: (buttonCode & 4) !== 0,
      meta: (buttonCode & 8) !== 0,
      ctrl: (buttonCode & 16) !== 0,
      button: buttonFromCode(buttonCode),
    },
    length: match[0].length,
  };
}

// 【補足】バッファ先頭の X11 形式マウスシーケンスを解析する。3 文字それぞれの文字コードから 32 を
// 引いてボタン・列・行を得る。X11 形式には横スクロールの判定は無い。
export function parseX11MouseEvent(
  buffer: string,
): { event: MouseEvent; length: number } | null {
  const match = buffer.match(X11_MOUSE_REGEX);
  if (!match) return null;
  const b = match[1].charCodeAt(0) - 32;
  const col = match[1].charCodeAt(1) - 32;
  const row = match[1].charCodeAt(2) - 32;
  const shift = (b & 4) !== 0;
  const meta = (b & 8) !== 0;
  const ctrl = (b & 16) !== 0;
  const isMove = (b & 32) !== 0;
  const isWheel = (b & 64) !== 0;
  let name: MouseEventName | null = null;
  if (isWheel) {
    name = (b & 1) === 0 ? 'scroll-up' : 'scroll-down';
  } else if (isMove) {
    name = 'move';
  } else {
    const button = b & 3;
    // X11 reports a single release code (3) without specifying which
    // button. Map to 'left-release' as a best-effort guess; callers that
    // only care about scroll/drag won't be affected.
    //
    // 日本語
    // X11 はどのボタンかを示さずに、単一の解放コード（3）を報告する。ベストエフォートの推測として
    // 'left-release' に対応付ける。スクロールやドラッグだけを扱う呼び出し側には影響しない。
    if (button === 3) {
      name = 'left-release';
    } else if (button === 0) {
      name = 'left-press';
    } else if (button === 1) {
      name = 'middle-press';
    } else if (button === 2) {
      name = 'right-press';
    }
  }
  if (!name) return null;
  let button = buttonFromCode(b);
  if (name === 'left-release' && button === 'none') button = 'left';
  return {
    event: { name, col, row, shift, meta, ctrl, button },
    length: match[0].length,
  };
}

// 【補足】SGR 形式 → X11 形式の順で解析を試す。
export function parseMouseEvent(
  buffer: string,
): { event: MouseEvent; length: number } | null {
  return parseSGRMouseEvent(buffer) || parseX11MouseEvent(buffer);
}

// 【補足】バッファがマウスシーケンス（の途中）になり得るか。"ESC" や "ESC [" のように接頭辞の
// 途中であるか、接頭辞で始まっていれば true。
function couldBeMouseSequence(buffer: string): boolean {
  if (buffer.length === 0) return true;
  if (
    SGR_EVENT_PREFIX.startsWith(buffer) ||
    buffer.startsWith(SGR_EVENT_PREFIX)
  )
    return true;
  if (
    X11_EVENT_PREFIX.startsWith(buffer) ||
    buffer.startsWith(X11_EVENT_PREFIX)
  )
    return true;
  return false;
}

// 【補足】バッファが「マウスシーケンスの途中まで届いた状態」かを判定する。端末からの入力は
// 複数のチャンクに分かれて届くことがあるため、true の間は呼び出し側が続きを待ってバッファに溜める
// 想定。既に完全なシーケンスなら false（解析すればよい）、マウスと無関係な入力も false。
// 【補足】基準コミット時点で本体コードからの呼び出しは無く、mouse.test.ts からのみ使われている
// （KeypressContext は MAX_SGR_MOUSE_SEQUENCE_LENGTH を使った独自の再組み立て処理を持つ）。
export function isIncompleteMouseSequence(buffer: string): boolean {
  if (!couldBeMouseSequence(buffer)) return false;
  if (parseMouseEvent(buffer)) return false;
  if (buffer.startsWith(X11_EVENT_PREFIX)) {
    return buffer.length < X11_EVENT_PREFIX.length + 3;
  }
  if (buffer.startsWith(SGR_EVENT_PREFIX)) {
    // SGR ends with 'm' or 'M'. Cap the length to fail garbage early.
    // SGR は 'm' か 'M' で終わる。長さに上限を設け、ゴミは早めに失敗させる。
    return (
      !/[mM]/.test(buffer) && buffer.length < MAX_SGR_MOUSE_SEQUENCE_LENGTH
    );
  }
  // Prefix of the prefix (e.g. "ESC" or "ESC [")
  // 接頭辞のさらに途中の状態（例: "ESC" や "ESC ["）
  return true;
}

/**
 * Mouse tracking level:
 * - `'button'` (`?1002h`): button-event tracking — presses, releases, wheel,
 *   and motion *while a button is held down* (drag). Does NOT report bare
 *   hover. This is the cheaper mode used by scroll/drag consumers.
 * - `'any'` (`?1003h`): any-event tracking — everything `'button'` reports
 *   plus bare pointer motion (hover) with no button down. Required for
 *   hover highlighting; the cost is a continuous stream of motion events and
 *   suppression of the terminal's native click-drag text selection (holding
 *   Shift/Option lets the user select text regardless).
 *
 * `?1006h` = SGR extended coordinates (handles cols/rows beyond 223), enabled
 * for both levels. Modes are sent together — most terminals ignore unknown
 * modes silently. 1002 and 1003 are mutually exclusive on the terminal, so
 * switching levels must disable the old one (see useMouseEvents).
 *
 * 日本語
 * マウス追跡のレベル:
 * - `'button'`（`?1002h`）: ボタンイベント追跡。押下・解放・ホイールと、*ボタンを押している間の*
 *   移動（ドラッグ）を報告する。単なるホバーは報告しない。スクロール／ドラッグ用途で使う軽いモード。
 * - `'any'`（`?1003h`）: 全イベント追跡。`'button'` の報告内容に加えて、ボタンを押していない
 *   ポインタ移動（ホバー）も報告する。ホバー時のハイライトに必要。代償として移動イベントが
 *   絶え間なく流れ、端末本来のクリック＆ドラッグによるテキスト選択が効かなくなる
 *   （Shift / Option を押しながらなら選択できる）。
 *
 * `?1006h` は SGR 拡張座標（223 を超える列・行も扱える）で、どちらのレベルでも有効にする。
 * モードはまとめて送る（多くの端末は未知のモードを黙って無視する）。端末上で 1002 と 1003 は
 * 排他的なので、レベルを切り替える際は古い方を無効化しなければならない（useMouseEvents を参照）。
 */
export type MouseTracking = 'button' | 'any';

// 【補足】追跡レベルごとの有効化／無効化シーケンス（DEC プライベートモード。h=有効, l=無効）。
// 無効化は有効化と逆順（1006 → 1002/1003）で送っている。
const ENABLE_SGR_MOUSE: Record<MouseTracking, string> = {
  button: '\x1b[?1002h\x1b[?1006h',
  any: '\x1b[?1003h\x1b[?1006h',
};
const DISABLE_SGR_MOUSE: Record<MouseTracking, string> = {
  button: '\x1b[?1006l\x1b[?1002l',
  any: '\x1b[?1006l\x1b[?1003l',
};

// 【補足】標準出力にシーケンスを書き込み、端末のマウス報告を開始／停止する。停止し忘れると、
// CLI 終了後もシェルにマウスのエスケープシーケンスが流れ込むため、終了時の無効化が重要。
export function enableMouseEvents(
  stdout: NodeJS.WriteStream,
  tracking: MouseTracking = 'button',
): void {
  stdout.write(ENABLE_SGR_MOUSE[tracking]);
}

export function disableMouseEvents(
  stdout: NodeJS.WriteStream,
  tracking: MouseTracking = 'button',
): void {
  stdout.write(DISABLE_SGR_MOUSE[tracking]);
}
