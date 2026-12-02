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
 * OSC (Operating System Command) Types and Parser
 */
// OSC（オペレーティングシステムコマンド）の型とパーサー。

import { env } from '../stubs/env.js';
import { BEL, ESC, ESC_TYPE, SEP } from './ansi.js';
import type { Action, Color, TabStatusAction } from './types.js';

export const OSC_PREFIX = ESC + String.fromCharCode(ESC_TYPE.OSC);

/** String Terminator (ESC \) - alternative to BEL for terminating OSC */
// 文字列終端の ST（ESC とバックスラッシュ）。
// OSC を終えるときに BEL に代えて使える。
export const ST = ESC + '\\';

/** Generate an OSC sequence: ESC ] p1;p2;...;pN <terminator>
 * Uses ST terminator for Kitty (avoids beeps), BEL for others */
// OSC シーケンスを生成する。
// Kitty ではビープ音を避けるため終端に ST を使い、それ以外では BEL を使う。
export function osc(...parts: (string | number)[]): string {
  const terminator = env.terminal === 'kitty' ? ST : BEL;
  return `${OSC_PREFIX}${parts.join(SEP)}${terminator}`;
}

/**
 * Wrap an escape sequence for terminal multiplexer passthrough.
 * tmux and GNU screen intercept escape sequences; DCS passthrough
 * tunnels them to the outer terminal unmodified.
 *
 * tmux 3.3+ gates this behind `allow-passthrough` (default off). When off,
 * tmux silently drops the whole DCS — no junk, no worse than unwrapped OSC.
 * Users who want passthrough set it in their .tmux.conf; we don't mutate it.
 *
 * Do NOT wrap BEL: raw \x07 triggers tmux's bell-action (window flag);
 * wrapped \x07 is opaque DCS payload and tmux never sees the bell.
 */
// 端末マルチプレクサーを通過できるよう、エスケープシーケンスを包む。
// tmux と GNU screen はシーケンスを途中で受け取るが、DCS の通過機能を使えば内容を変えず外側の端末まで渡せる。
// tmux 3.3 以降では既定で無効の allow-passthrough で制御する。
// 無効時は DCS 全体を黙って捨てるため、包まない OSC より不要な表示が出ることはない。
// 必要ならユーザーが .tmux.conf を設定し、ここからは書き換えない。
// 生の BEL は tmux のベル動作でウィンドウに印を付けるため、包まない。
// DCS 内に入れると tmux はベルとして認識できない。
export function wrapForMultiplexer(sequence: string): string {
  if (process.env['TMUX']) {
    const escaped = sequence.replaceAll('\x1b', '\x1b\x1b');
    return `\x1bPtmux;${escaped}\x1b\\`;
  }
  if (process.env['STY']) {
    return `\x1bP${sequence}\x1b\\`;
  }
  return sequence;
}



/**
 * OSC command numbers
 */
// OSC コマンド番号
export const OSC = {
  SET_TITLE_AND_ICON: 0,
  SET_ICON: 1,
  SET_TITLE: 2,
  SET_COLOR: 4,
  SET_CWD: 7,
  HYPERLINK: 8,
  ITERM2: 9, // iTerm2 proprietary sequences（iTerm2 専用のシーケンス。）
  SET_FG_COLOR: 10,
  SET_BG_COLOR: 11,
  SET_CURSOR_COLOR: 12,
  CLIPBOARD: 52,
  KITTY: 99, // Kitty notification protocol（Kitty の通知プロトコル。）
  RESET_COLOR: 104,
  RESET_FG_COLOR: 110,
  RESET_BG_COLOR: 111,
  RESET_CURSOR_COLOR: 112,
  SEMANTIC_PROMPT: 133,
  GHOSTTY: 777, // Ghostty notification protocol（Ghostty の通知プロトコル。）
  PROGRAM_STATUS: 7501, // Program Status Protocol（プログラム状態を通知するプロトコル。）
  TAB_STATUS: 21337, // Tab status extension（タブ状態の拡張。）
} as const;

/**
 * Parse an OSC sequence into an action
 *
 * @param content - The sequence content (without ESC ] and terminator)
 */
// 開始の ESC ] と終端を除いた内容を受け取り、OSC シーケンスを操作に変換する。
export function parseOSC(content: string): Action | null {
  const semicolonIdx = content.indexOf(';');
  const command = semicolonIdx >= 0 ? content.slice(0, semicolonIdx) : content;
  const data = semicolonIdx >= 0 ? content.slice(semicolonIdx + 1) : '';

  const commandNum = parseInt(command, 10);

  // Window/icon title
  // ウィンドウとアイコンのタイトル。
  if (commandNum === OSC.SET_TITLE_AND_ICON) {
    return { type: 'title', action: { type: 'both', title: data } };
  }
  if (commandNum === OSC.SET_ICON) {
    return { type: 'title', action: { type: 'iconName', name: data } };
  }
  if (commandNum === OSC.SET_TITLE) {
    return { type: 'title', action: { type: 'windowTitle', title: data } };
  }

  // Hyperlinks (OSC 8)
  // ハイパーリンク (OSC 8)
  if (commandNum === OSC.HYPERLINK) {
    const parts = data.split(';');
    const paramsStr = parts[0] ?? '';
    const url = parts.slice(1).join(';');

    if (url === '') {
      return { type: 'link', action: { type: 'end' } };
    }

    const params: Record<string, string> = {};
    if (paramsStr) {
      for (const pair of paramsStr.split(':')) {
        const eqIdx = pair.indexOf('=');
        if (eqIdx >= 0) {
          params[pair.slice(0, eqIdx)] = pair.slice(eqIdx + 1);
        }
      }
    }

    return {
      type: 'link',
      action: {
        type: 'start',
        url,
        params: Object.keys(params).length > 0 ? params : undefined,
      },
    };
  }

  // Tab status (OSC 21337)
  // タブの状態を表す OSC 21337。
  if (commandNum === OSC.TAB_STATUS) {
    return { type: 'tabStatus', action: parseTabStatus(data) };
  }

  return { type: 'unknown', sequence: `\x1b]${content}` };
}

/**
 * Parse an XParseColor-style color spec into an RGB Color.
 * Accepts `#RRGGBB` and `rgb:R/G/B` (1–4 hex digits per component, scaled
 * to 8-bit). Returns null on parse failure.
 */
// XParseColor 形式の色指定を RGB 値に変換する。
// #RRGGBB と rgb:R/G/B に対応し、後者は成分ごとに1～4桁の16進数を8ビットに換算する。
// 解析できなければ null を返す。
export function parseOscColor(spec: string): Color | null {
  const hex = spec.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
  if (hex) {
    return {
      type: 'rgb',
      r: parseInt(hex[1]!, 16),
      g: parseInt(hex[2]!, 16),
      b: parseInt(hex[3]!, 16),
    };
  }
  const rgb = spec.match(
    /^rgb:([0-9a-f]{1,4})\/([0-9a-f]{1,4})\/([0-9a-f]{1,4})$/i,
  );
  if (rgb) {
    // XParseColor: N hex digits → value / (16^N - 1), scale to 0-255
    // XParseColor では、N 桁の16進数の値を 16 の N 乗から1を引いた数で割り、0～255 に換算する。
    const scale = (s: string) =>
      Math.round((parseInt(s, 16) / (16 ** s.length - 1)) * 255);
    return {
      type: 'rgb',
      r: scale(rgb[1]!),
      g: scale(rgb[2]!),
      b: scale(rgb[3]!),
    };
  }
  return null;
}

/**
 * Parse OSC 21337 payload: `key=value;key=value;...` with `\;` and `\\`
 * escapes inside values. Bare key or `key=` clears that field; unknown
 * keys are ignored.
 */
// OSC 21337 のキーと値の列を解析する。
// 値内ではセミコロンとバックスラッシュをエスケープできる。
// キーだけ、または等号の後が空ならそのフィールドを消去し、未知のキーは無視する。
function parseTabStatus(data: string): TabStatusAction {
  const action: TabStatusAction = {};
  for (const [key, value] of splitTabStatusPairs(data)) {
    switch (key) {
      case 'indicator':
        action.indicator = value === '' ? null : parseOscColor(value);
        break;
      case 'status':
        action.status = value === '' ? null : value;
        break;
      case 'status-color':
        action.statusColor = value === '' ? null : parseOscColor(value);
        break;
    }
  }
  return action;
}

/** Split `k=v;k=v` honoring `\;` and `\\` escapes. Yields [key, unescapedValue]. */
// エスケープされたセミコロンとバックスラッシュを考慮してキーと値の列を分割し、キーとエスケープを解除した値を順に返す。
function* splitTabStatusPairs(data: string): Generator<[string, string]> {
  let key = '';
  let val = '';
  let inVal = false;
  let esc = false;
  for (const c of data) {
    if (esc) {
      if (inVal) val += c;
      else key += c;
      esc = false;
    } else if (c === '\\') {
      esc = true;
    } else if (c === ';') {
      yield [key, val];
      key = '';
      val = '';
      inVal = false;
    } else if (c === '=' && !inVal) {
      inVal = true;
    } else if (inVal) {
      val += c;
    } else {
      key += c;
    }
  }
  if (key || inVal) yield [key, val];
}

// Output generators
// 出力シーケンスの生成。

/** Start a hyperlink (OSC 8). Auto-assigns an id= param derived from the URL
 *  so terminals group wrapped lines of the same link together (the spec says
 *  cells with matching URI *and* nonempty id are joined; without an id each
 *  wrapped line is a separate link — inconsistent hover, partial tooltips).
 *  Empty url = close sequence (empty params per spec). */
// OSC 8 でハイパーリンクを開始する。
// 折り返した複数行を1本のリンクにまとめるため、URL から求めた id= を自動で付ける。
// 仕様では URI と空でない ID が両方一致するセルをまとめる。
// ID がないと行ごとに別のリンクとなり、マウスを当てたときの表示がそろわず、ツールチップも一部分だけになる。
// 空の URL は終了を示し、仕様に合わせてパラメーターは空にする。
export function link(url: string, params?: Record<string, string>): string {
  if (!url) return LINK_END;
  const p = { id: osc8Id(url), ...params };
  const paramStr = Object.entries(p)
    .map(([k, v]) => `${k}=${v}`)
    .join(':');
  return osc(OSC.HYPERLINK, paramStr, url);
}

function osc8Id(url: string): string {
  let h = 0;
  for (let i = 0; i < url.length; i++)
    h = ((h << 5) - h + url.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

/** End a hyperlink (OSC 8) */
// OSC 8 のハイパーリンクを閉じる。
export const LINK_END = osc(OSC.HYPERLINK, '', '');

// iTerm2 OSC 9 subcommands
// iTerm2 の OSC 9 サブコマンド。

/** iTerm2 OSC 9 subcommand numbers */
// iTerm2 の OSC 9 サブコマンドの番号。
export const ITERM2 = {
  NOTIFY: 0,
  BADGE: 2,
  PROGRESS: 4,
} as const;

/** Progress operation codes (for use with ITERM2.PROGRESS) */
// ITERM2.PROGRESS とともに使う進捗操作コード。
export const PROGRESS = {
  CLEAR: 0,
  SET: 1,
  ERROR: 2,
  INDETERMINATE: 3,
} as const;

/**
 * Clear iTerm2 progress bar sequence (OSC 9;4;0;BEL)
 * Uses BEL terminator since this is for cleanup (not runtime notification)
 * and we want to ensure it's always sent regardless of terminal type.
 */
// iTerm2 の進捗バーを消去するシーケンス。
// 動作中の通知ではなく終了処理に使い、端末の種類によらず送るため、終端には BEL を使う。
export const CLEAR_ITERM2_PROGRESS = `${OSC_PREFIX}${OSC.ITERM2};${ITERM2.PROGRESS};${PROGRESS.CLEAR};${BEL}`;


/** Clear all three OSC 21337 tab-status fields. Used on exit. */
// 終了時に OSC 21337 のタブ状態の3フィールドをすべて消去する。
export const CLEAR_TAB_STATUS = osc(
  OSC.TAB_STATUS,
  'indicator=;status=;status-color=',
);

/**
 * Gate for emitting OSC 21337 (tab-status indicator). Ant-only while the
 * spec is unstable. Terminals that don't recognize it discard silently, so
 * emission is safe unconditionally — we don't gate on terminal detection
 * since support is expected across several terminals.
 *
 * Callers must wrap output with wrapForMultiplexer() so tmux/screen
 * DCS-passthrough carries the sequence to the outer terminal.
 */
// タブの状態を示す OSC 21337 を送るかの判定。
// 仕様が安定するまでは Ant に限る。
// 未知の端末は黙って破棄し、将来複数の端末での対応を見込むため、端末の種類で送信を制限しない。
// tmux や screen の DCS 通過機能で外側の端末へ届くよう、呼び出し側は wrapForMultiplexer() で包む。
export function supportsTabStatus(): boolean {
  return process.env['USER_TYPE'] === 'ant';
}
