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
 * Query the terminal and await responses without timeouts.
 *
 * Terminal queries (DECRQM, DA1, OSC 11, etc.) share the stdin stream
 * with keyboard input. Response sequences are syntactically
 * distinguishable from key events, so the input parser recognizes them
 * and dispatches them here.
 *
 * To avoid timeouts, each query batch is terminated by a DA1 sentinel
 * (CSI c) — every terminal since VT100 responds to DA1, and terminals
 * answer queries in order. So: if your query's response arrives before
 * DA1's, the terminal supports it; if DA1 arrives first, it doesn't.
 *
 * Usage:
 *   const [sync, grapheme] = await Promise.all([
 *     querier.send(decrqm(2026)),
 *     querier.send(decrqm(2027)),
 *     querier.flush(),
 *   ])
 *   // sync and grapheme are DECRPM responses or undefined if unsupported
 */
// タイムアウトを使わず端末へ問い合わせ、応答を待つ。
// DECRQM、DA1、OSC 11 などの応答とキーボード入力は同じ stdin を使うが、シーケンスの構文で区別できるので、入力パーサーが応答をここに渡す。
// 各問い合わせの組の最後に DA1 を送って目印にする。
// VT100 以降の端末は DA1 に応答し、問い合わせへの応答も順番どおり届く。
// DA1 より先に返事があれば対応し、先に DA1 が到着すれば非対応と分かる。
// 原文の例は2つの DEC モードを問い合わせ、対応していれば DECRPM、非対応なら undefined を得る。
//
// 【補足】このファイルの役割: 端末への「問い合わせ（query）」の生成関数群と、応答を待ち合わせる TerminalQuerier クラス。
// 主な利用箇所:
// - packages/harness/cli/src/ink/components/App.tsx（TerminalQuerier を生成し、起動時に xtversion / programStatus を問い合わせ、
//   入力パース結果のうち応答（kind: 'response'）を onResponse() に渡す）
// - packages/harness/cli/src/ui/contexts/TerminalContext.tsx（oscColor(11) で背景色を問い合わせ、購読者へ通知する）
// 【補足】使用例の流れ（Promise.all で並行に待つ）:
// 1. send() が問い合わせを stdout に書き、キューに「応答待ち」を積む。
// 2. flush() が DA1（ESC [ c）を書き、キューに「目印（sentinel）」を積む。
// 3. 端末は受け取った順に応答する。対応している問い合わせには応答し、非対応のものは黙って無視する。
// 4. DA1 の応答が届いた時点で、まだ応答の無い問い合わせを undefined（非対応）で解決する。

import type { TerminalResponse } from './parse-keypress.js';
import { csi } from './termio/csi.js';
import { osc } from './termio/osc.js';
import { PROGRAM_STATUS_QUERY } from './termio/programStatus.js';

/** A terminal query: an outbound request sequence paired with a matcher
 *  that recognizes the expected inbound response. Built by `decrqm()`,
 *  `oscColor()`, `kittyKeyboard()`, etc. */
// 端末への問い合わせは、送信用シーケンスと、期待する応答を識別する判定関数の組。
// decrqm()、oscColor()、kittyKeyboard() などが生成する。
// 【補足】`T extends TerminalResponse = TerminalResponse` はジェネリクスの上限境界と既定型（Java の <T extends X> に既定値が付いた形）。
// match の戻り値型 `r is T` は型ガード（type guard）で、true を返すと呼び出し側で r が T 型に絞り込まれる。
export type TerminalQuery<T extends TerminalResponse = TerminalResponse> = {
  /** Escape sequence to write to stdout */
  // 標準出力に書くエスケープシーケンス。
  request: string;
  /** Prefix of a string response that may be split across reads. */
  // 複数回の読み取りに分かれる場合がある文字列応答の先頭部分。
  responsePrefix?: string;
  /** Recognizes the expected response in the inbound stream */
  // 受信ストリームから期待する応答を識別する。
  match: (r: TerminalResponse) => r is T;
};

// 【補足】Extract<Union, 条件> はユニオン型 TerminalResponse から type が一致するメンバーだけを取り出すユーティリティ型。
// TerminalResponse は parse-keypress.ts で定義された判別可能ユニオン（discriminated union、type フィールドで種類を区別）。
type DecrpmResponse = Extract<TerminalResponse, { type: 'decrpm' }>;
type Da1Response = Extract<TerminalResponse, { type: 'da1' }>;
type Da2Response = Extract<TerminalResponse, { type: 'da2' }>;
type KittyResponse = Extract<TerminalResponse, { type: 'kittyKeyboard' }>;
type CursorPosResponse = Extract<TerminalResponse, { type: 'cursorPosition' }>;
type OscResponse = Extract<TerminalResponse, { type: 'osc' }>;
type XtversionResponse = Extract<TerminalResponse, { type: 'xtversion' }>;

// -- Query builders --
// 問い合わせの生成関数。

/** DECRQM: request DEC private mode status (CSI ? mode $ p).
 *  Terminal replies with DECRPM (CSI ? mode ; status $ y) or ignores. */
// DECRQM は DEC プライベートモードの状態を問い合わせる。
// 端末が対応していれば DECRPM を返し、そうでなければ無視する。
export function decrqm(mode: number): TerminalQuery<DecrpmResponse> {
  return {
    request: csi(`?${mode}$p`),
    match: (r): r is DecrpmResponse => r.type === 'decrpm' && r.mode === mode,
  };
}

/** Primary Device Attributes query (CSI c). Every terminal answers this —
 *  used internally by flush() as a universal sentinel. Call directly if
 *  you want the DA1 params. */
// 主デバイス属性の問い合わせ DA1。
// どの端末も応答するため flush() が終端の共通の目印として使う。
// DA1 のパラメーター自体が必要なら直接呼べる。
export function da1(): TerminalQuery<Da1Response> {
  return {
    request: csi('c'),
    match: (r): r is Da1Response => r.type === 'da1',
  };
}

/** Secondary Device Attributes query (CSI > c). Returns terminal version. */
// 副デバイス属性を問い合わせ、端末のバージョンを得る。
export function da2(): TerminalQuery<Da2Response> {
  return {
    request: csi('>c'),
    match: (r): r is Da2Response => r.type === 'da2',
  };
}

/** Query current Kitty keyboard protocol flags (CSI ? u).
 *  Terminal replies with CSI ? flags u or ignores. */
// Kitty キーボードプロトコルの現在のフラグを問い合わせる。
// 対応端末はフラグを CSI で返し、非対応なら無視する。
export function kittyKeyboard(): TerminalQuery<KittyResponse> {
  return {
    request: csi('?u'),
    match: (r): r is KittyResponse => r.type === 'kittyKeyboard',
  };
}

/** DECXCPR: request cursor position with DEC-private marker (CSI ? 6 n).
 *  Terminal replies with CSI ? row ; col R. The `?` marker is critical —
 *  the plain DSR form (CSI 6 n → CSI row;col R) is ambiguous with
 *  modified F3 keys (Shift+F3 = CSI 1;2 R, etc.). */
// DECXCPR は DEC 専用の ? マーカー付きでカーソル位置を問い合わせ、同じ印付きで行と列を受け取る。
// 通常の DSR だと応答の構文が Shift+F3 などの修飾付き F3 と重なるため、この印が必要。
export function cursorPosition(): TerminalQuery<CursorPosResponse> {
  return {
    request: csi('?6n'),
    match: (r): r is CursorPosResponse => r.type === 'cursorPosition',
  };
}

/** OSC dynamic color query (e.g. OSC 11 for bg color, OSC 10 for fg).
 *  The `?` data slot asks the terminal to reply with the current value. */
// OSC の動的な色の問い合わせ。
// たとえば背景色は OSC 11、前景色は OSC 10 を使う。
// データ部分に ? を置くと、端末が現在値を返す。
export function oscColor(code: number): TerminalQuery<OscResponse> {
  return {
    request: osc(code, '?'),
    responsePrefix: `\x1b]${code};`,
    match: (r): r is OscResponse => r.type === 'osc' && r.code === code,
  };
}

/** XTVERSION: request terminal name/version (CSI > 0 q).
 *  Terminal replies with DCS > | name ST (e.g. "xterm.js(5.5.0)") or ignores.
 *  This survives SSH — the query goes through the pty, not the environment,
 *  so it identifies the *client* terminal even when TERM_PROGRAM isn't
 *  forwarded. Used to detect xterm.js for wheel-scroll compensation. */
// XTVERSION は端末名とバージョンを問い合わせ、対応端末は DCS で名前を返す。
// 非対応なら無視する。
// 環境変数ではなく疑似端末を通るため、SSH が TERM_PROGRAM を転送していなくてもクライアント側の端末を特定できる。
// ホイールスクロールの補正に必要な xterm.js の検出で使う。
export function xtversion(): TerminalQuery<XtversionResponse> {
  return {
    request: csi('>0q'),
    responsePrefix: '\x1bP>|',
    match: (r): r is XtversionResponse => r.type === 'xtversion',
  };
}

/** OSC 7501 Program Status probe (OSC 7501 ; ? ST). A supporting terminal
 *  replies with OSC 7501 ; ? [: states=... : kinds=...] ST. */
// OSC 7501 によるプログラム状態プロトコルの問い合わせ。
// 対応端末は states や kinds の情報を含めうる OSC 7501 の応答を返す。
export function programStatus(): TerminalQuery<OscResponse> {
  return {
    request: PROGRAM_STATUS_QUERY,
    responsePrefix: '\x1b]7501;',
    match: (r): r is OscResponse =>
      r.type === 'osc' && r.code === 7501 && r.data.startsWith('?'),
  };
}

// -- Querier --
// 問い合わせの送受信処理。

/** Sentinel request sequence (DA1). Kept internal; flush() writes it. */
// 終端の目印として送る DA1。
// 内部に保持し、flush() が書き出す。
const SENTINEL = csi('c');

// 【補足】キューの要素。'query' は send() による応答待ち、'sentinel' は flush() による DA1 の目印。
// kind フィールドで判別するユニオン型なので、`p.kind === 'query'` の判定後は p.match などに安全にアクセスできる。
type Pending =
  | {
      kind: 'query';
      responsePrefix?: string;
      match: (r: TerminalResponse) => boolean;
      resolve: (r: TerminalResponse | undefined) => void;
    }
  | { kind: 'sentinel'; resolve: () => void };

export class TerminalQuerier {
  /**
   * Interleaved queue of queries and sentinels in send order. Terminals
   * respond in order, so each flush() barrier only drains queries queued
   * before it — concurrent batches from independent callers stay isolated.
   */
  // 問い合わせと終端の目印を送信順に並べるキュー。
  // 端末が同じ順で応答するので、各 flush() ではその目印より前の問い合わせだけを完了させ、別の呼び出し側が同時に送った組と混ざらない。
  private queue: Pending[] = [];

  // 【補足】`private stdout` のように引数にアクセス修飾子を付けると、同名のフィールド宣言と代入を省略できる（パラメータープロパティ）。
  constructor(private stdout: NodeJS.WriteStream) {}

  /**
   * Send a query and wait for its response.
   *
   * Resolves with the response when `query.match` matches an incoming
   * TerminalResponse, or with `undefined` when a flush() sentinel arrives
   * before any matching response (meaning the terminal ignored the query).
   *
   * Never rejects; never times out on its own. If you never call flush()
   * and the terminal doesn't respond, the promise remains pending.
   */
  // 問い合わせを送って応答を待つ。
  // 到着した TerminalResponse が query.match に一致すればその応答を返す。
  // 先に flush() の目印が届けば、端末が問い合わせを無視したので undefined を返す。
  // 拒否も自動タイムアウトもなく、flush() を呼ばず端末も応答しなければ Promise は保留のまま。
  send<T extends TerminalResponse>(
    query: TerminalQuery<T>,
  ): Promise<T | undefined> {
    return new Promise((resolve) => {
      this.queue.push({
        kind: 'query',
        responsePrefix: query.responsePrefix,
        match: query.match,
        resolve: (r) => resolve(r as T | undefined),
      });
      this.stdout.write(query.request);
    });
  }

  /** Whether an incomplete OSC/DCS prefix belongs to an outstanding query. */
  // 未完了の OSC や DCS の先頭部分が、応答待ちの問い合わせに属するかを調べる。
  // 【補足】OSC / DCS の応答は長く、stdin の 1 回の読み取りで途中までしか届かないことがある。
  // App.tsx の processInput() が parse-keypress.ts の parseMultipleKeypresses() にこの関数を渡し、
  // 「未完了のシーケンスを応答の途中として次の読み取りまで保留すべきか（キー入力として扱わないか）」の判定に使う。
  // sequence.length > 2 は、ESC ] や ESC P だけの短い断片では判定しないための条件。
  expectsResponsePrefix(sequence: string): boolean {
    return this.queue.some(
      (pending) =>
        pending.kind === 'query' &&
        pending.responsePrefix !== undefined &&
        sequence.length > 2 &&
        (pending.responsePrefix.startsWith(sequence) ||
          sequence.startsWith(pending.responsePrefix)),
    );
  }

  /**
   * Send the DA1 sentinel. Resolves when DA1's response arrives.
   *
   * As a side effect, all queries still pending when DA1 arrives are
   * resolved with `undefined` (terminal didn't respond → doesn't support
   * the query). This is the barrier that makes send() timeout-free.
   *
   * Safe to call with no pending queries — still waits for a round-trip.
   */
  // 目印の DA1 を送り、その応答が来ると完了する。
  // 到着時にまだ応答のない先行の問い合わせは非対応とみなして undefined で解決する。
  // この区切りにより send() はタイムアウトを必要としない。
  // 問い合わせが保留されていなくても呼ぶことができ、その場合も1往復を待つ。
  flush(): Promise<void> {
    return new Promise((resolve) => {
      this.queue.push({ kind: 'sentinel', resolve });
      this.stdout.write(SENTINEL);
    });
  }

  /**
   * Dispatch a response parsed from stdin. Called by App.tsx's
   * processKeysInBatch for every `kind: 'response'` item.
   *
   * Matching strategy:
   * - First, try to match a pending query (FIFO, first match wins).
   *   This lets callers send(da1()) explicitly if they want the DA1
   *   params — a separate DA1 write means the terminal sends TWO DA1
   *   responses. The first matches the explicit query; the second
   *   (unmatched) fires the sentinel.
   * - Otherwise, if this is a DA1, fire the FIRST pending sentinel:
   *   resolve any queries queued before that sentinel with undefined
   *   (the terminal answered DA1 without answering them → unsupported)
   *   and signal its flush() completion. Only draining up to the first
   *   sentinel keeps later batches intact when multiple callers have
   *   concurrent queries in flight.
   * - Unsolicited responses (no match, no sentinel) are silently dropped.
   */
  // App.tsx の processKeysInBatch が、stdin で解析した応答ごとに呼ぶ。
  // まず保留中の問い合わせを先着順に調べ、最初に一致したものを完了する。
  // DA1 の値を明示的に send(da1()) で求めた場合は DA1 が2つ送られるので、最初の応答はその問い合わせ、次は終端の目印に対応する。
  // 一致する問い合わせがなく応答が DA1 なら、最初の保留中の目印を処理する。
  // その手前までの未応答の問い合わせを非対応として undefined で解決し、対応する flush() に完了を通知する。
  // 後ろにある別の問い合わせの組には触れない。
  // 一致する問い合わせも目印もない、要求していない応答は通知せず破棄する。
  onResponse(r: TerminalResponse): void {
    // 【補足】1. 応答に一致する問い合わせがあればキューから取り除いて解決する。
    const idx = this.queue.findIndex((p) => p.kind === 'query' && p.match(r));
    if (idx !== -1) {
      const [q] = this.queue.splice(idx, 1);
      if (q?.kind === 'query') q.resolve(r);
      return;
    }

    // 【補足】2. 一致しない DA1 は目印への応答とみなす。キュー先頭から最初の目印までを取り出し（splice）、
    //    問い合わせは undefined で、目印は resolve() で完了させる。
    if (r.type === 'da1') {
      const s = this.queue.findIndex((p) => p.kind === 'sentinel');
      if (s === -1) return;
      for (const p of this.queue.splice(0, s + 1)) {
        if (p.kind === 'query') p.resolve(undefined);
        else p.resolve();
      }
    }
  }
}
