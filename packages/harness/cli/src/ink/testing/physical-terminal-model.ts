/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: テスト専用の「実際の端末」の簡易シミュレーター。Ink が stdout に書き出すバイト列を write() で受け取り、
// 画面の各セル・カーソル位置・スクロールバック（画面外に押し出された履歴行）・背景色の有無を再現する。
// 主な利用箇所（すべてテスト）: packages/harness/cli/src/ink/log-update.test.ts, terminal.test.ts, ink.test.ts,
// 同じディレクトリの physical-terminal-model.test.ts。
// 【補足】目的は「描画処理が利用者のスクロールバック（過去の出力履歴）を壊していないか」を検証すること。
// そのため各行に一意な id を振り、消去や再描画の後も同じ行オブジェクトが残っているか（行の同一性）を比較できるようにしている。
import stringWidth from 'string-width';

// 【補足】端末の 1 行。cells は列ごとの文字（全角文字の 2 セル目は空文字列）、backgrounds は列ごとの背景色の識別子（無ければ undefined）。
type TerminalRow = {
  readonly id: number;
  cells: string[];
  backgrounds: Array<string | undefined>;
};

export type TerminalCursor = {
  readonly x: number;
  readonly y: number;
};

/**
 * Minimal VT model for renderer protocol tests. It intentionally implements
 * only the control sequences emitted by Ink's main-screen paths.
 */
// 描画プロトコルのテスト用の最小限の VT モデル。
// Ink の主画面経路が出力する制御シーケンスだけを意図的に実装する。
// 【補足】状態:
// - active: 現在画面に表示されている rows 行、scrollback: 画面上端から押し出された行の履歴。
// - cursorX / cursorY: 0 始まりのカーソル位置（画面内の座標）。savedCursor は ESC 7 で保存した位置。
// - currentBackground: 直近の SGR で設定された背景色。以降に書く文字・消去したセルに適用される。
// - viewedTopRowId: 利用者がスクロールバックを遡って見ている場合の、表示上端の行 id（端末のスクロール位置を模したもの）。
export class PhysicalTerminalModel {
  private readonly active: TerminalRow[];
  private scrollback: TerminalRow[] = [];
  private nextRowId = 1;
  private cursorX = 0;
  private cursorY = 0;
  private savedCursor: TerminalCursor | undefined;
  private currentBackground: string | undefined;
  private viewedTopRowId: number | undefined;

  // 【補足】`readonly columns: number` のようにコンストラクター引数に修飾子を付けると、同名の公開読み取り専用フィールドになる。
  constructor(
    readonly columns: number,
    readonly rows: number,
  ) {
    if (columns <= 0 || rows <= 0) {
      throw new Error('Terminal dimensions must be positive');
    }
    this.active = Array.from({ length: rows }, () => this.createRow());
  }

  // 【補足】以下の getter（get キーワード、Java の getXxx() をプロパティ風に呼べる構文）はテストの検証用。
  // *Lines は行の文字列（末尾空白を除去）、*RowIds は行の同一性の確認用、*BackgroundMask は背景色のあるセルを '#' で表した文字列。
  get cursor(): TerminalCursor {
    return { x: this.cursorX, y: this.cursorY };
  }

  get activeRowIds(): number[] {
    return this.active.map((row) => row.id);
  }

  get scrollbackRowIds(): number[] {
    return this.scrollback.map((row) => row.id);
  }

  get scrollbackLines(): string[] {
    return this.scrollback.map((row) => row.cells.join('').trimEnd());
  }

  get activeLines(): string[] {
    return this.active.map((row) => row.cells.join('').trimEnd());
  }

  get activeBackgroundMask(): string[] {
    return this.active.map((row) => this.backgroundMask(row));
  }

  get scrollbackBackgroundMask(): string[] {
    return this.scrollback.map((row) => this.backgroundMask(row));
  }

  // 【補足】利用者が見ている画面上端の行 id。見ていた行がスクロールバックの消去（CSI 3J）等で消えた場合は、
  // 実端末と同様に現在の画面先頭の行へ戻る。「見ている位置が勝手に飛ばないか」を検証するために使う。
  get viewedTopIdentity(): number {
    if (
      this.viewedTopRowId !== undefined &&
      this.allRows().some((row) => row.id === this.viewedTopRowId)
    ) {
      return this.viewedTopRowId;
    }
    return this.active[0]!.id;
  }

  scrollViewportToScrollbackRow(index: number): void {
    const row = this.scrollback[index];
    if (!row) {
      throw new Error(`No scrollback row at index ${index}`);
    }
    this.viewedTopRowId = row.id;
  }

  // 【補足】入力を 1 文字ずつ解釈する: ESC はエスケープシーケンスとして消費、CR は行頭へ、LF は改行（最下行ならスクロール）、
  // 印字可能文字はコードポイント単位でセルに書く。その他の制御文字は無視する。
  // 結合絵文字などの書記素クラスターではなくコードポイント単位で扱う簡易実装。
  write(input: string): void {
    for (let index = 0; index < input.length; ) {
      const char = input[index]!;
      if (char === '\x1b') {
        index = this.consumeEscape(input, index);
        continue;
      }
      if (char === '\r') {
        this.cursorX = 0;
        index++;
        continue;
      }
      if (char === '\n') {
        this.lineFeed();
        index++;
        continue;
      }
      if (char >= ' ') {
        const codePoint = input.codePointAt(index);
        if (codePoint === undefined) break;
        const grapheme = String.fromCodePoint(codePoint);
        this.writeChar(grapheme);
        index += grapheme.length;
        continue;
      }
      index++;
    }
  }

  private createRow(): TerminalRow {
    return {
      id: this.nextRowId++,
      cells: Array.from({ length: this.columns }, () => ' '),
      backgrounds: Array.from({ length: this.columns }),
    };
  }

  private allRows(): TerminalRow[] {
    return [...this.scrollback, ...this.active];
  }

  // 【補足】幅 0 の文字（結合文字など）は直前のセルに連結する。幅が残り列に収まらなければ自動折り返し（次の行へ）してから書く。
  // 全角文字（幅 2）は先頭セルに文字、後続セルに空文字列を入れて 2 セルを占有させる。
  private writeChar(char: string): void {
    const width = stringWidth(char);
    if (width === 0) {
      if (this.cursorX > 0) {
        this.active[this.cursorY]!.cells[this.cursorX - 1] += char;
      }
      return;
    }

    if (this.cursorX >= this.columns || this.cursorX + width > this.columns) {
      this.cursorX = 0;
      this.lineFeed();
    }
    const row = this.active[this.cursorY]!;
    row.cells[this.cursorX] = char;
    row.backgrounds[this.cursorX] = this.currentBackground;
    for (let offset = 1; offset < width; offset++) {
      row.cells[this.cursorX + offset] = '';
      row.backgrounds[this.cursorX + offset] = this.currentBackground;
    }
    this.cursorX += width;
  }

  // 【補足】最下行での改行は、先頭行を scrollback に移し、空の新しい行を末尾に足す（実端末のスクロールと同じ挙動）。
  private lineFeed(): void {
    if (this.cursorY + 1 < this.rows) {
      this.cursorY++;
      return;
    }
    this.scrollback.push(this.active.shift()!);
    this.active.push(this.createRow());
  }

  // 【補足】エスケープシーケンスを 1 つ読み飛ばし、次に処理すべき位置を返す。
  // - CSI（ESC [）: 0x40〜0x7E の終端バイトまで読み、applyCsi() に渡す。
  // - OSC（ESC ]）: BEL か ST（ESC \）までを読み飛ばす（ハイパーリンク等は画面に影響しないため無視）。
  // - ESC 7 / ESC 8: カーソル位置の保存/復元（DECSC / DECRC）。
  // それ以外の 2 文字シーケンスは無視する。
  private consumeEscape(input: string, start: number): number {
    const introducer = input[start + 1];
    if (introducer === '[') {
      let end = start + 2;
      while (end < input.length) {
        const code = input.charCodeAt(end);
        if (code >= 0x40 && code <= 0x7e) {
          const body = input.slice(start + 2, end);
          this.applyCsi(body, input[end]!);
          return end + 1;
        }
        end++;
      }
      return input.length;
    }

    if (introducer === ']') {
      let end = start + 2;
      while (end < input.length) {
        if (input[end] === '\x07') return end + 1;
        if (input[end] === '\x1b' && input[end + 1] === '\\') {
          return end + 2;
        }
        end++;
      }
      return input.length;
    }

    if (introducer === '7') {
      this.savedCursor = this.cursor;
      return Math.min(start + 2, input.length);
    }

    if (introducer === '8') {
      if (this.savedCursor) {
        this.cursorX = Math.min(this.columns - 1, this.savedCursor.x);
        this.cursorY = Math.min(this.rows - 1, this.savedCursor.y);
      }
      return Math.min(start + 2, input.length);
    }

    return Math.min(start + 2, input.length);
  }

  // 【補足】対応する CSI コマンド: H/f=カーソル位置指定、A/B/C/D=上下右左へ移動、G=列指定、
  // J=画面消去（0: カーソル以降、2: 画面全体、3: スクロールバックのみ消去）、K=行消去、m=SGR（背景色のみ追跡）。
  // param() はパラメーターが省略・0・不正なときに既定値（多くは 1）を返すヘルパー。座標は 1 始まりなので -1 して 0 始まりに直す。
  private applyCsi(body: string, command: string): void {
    const params = body
      .replace(/^[?>]/, '')
      .split(';')
      .map((value) => (value === '' ? 0 : Number.parseInt(value, 10)));
    const param = (index: number, fallback: number): number => {
      const value = params[index];
      return value === undefined || Number.isNaN(value) || value === 0
        ? fallback
        : value;
    };

    switch (command) {
      case 'H':
      case 'f':
        this.cursorY = Math.min(this.rows - 1, param(0, 1) - 1);
        this.cursorX = Math.min(this.columns - 1, param(1, 1) - 1);
        break;
      case 'A':
        this.cursorY = Math.max(0, this.cursorY - param(0, 1));
        break;
      case 'B':
        this.cursorY = Math.min(
          this.rows - 1,
          this.cursorY + param(0, 1),
        );
        break;
      case 'C':
        this.cursorX = Math.min(
          this.columns - 1,
          this.cursorX + param(0, 1),
        );
        break;
      case 'D':
        this.cursorX = Math.max(0, this.cursorX - param(0, 1));
        break;
      case 'G':
        this.cursorX = Math.min(this.columns - 1, param(0, 1) - 1);
        break;
      case 'J':
        if ((params[0] ?? 0) === 0) {
          this.eraseCells(
            this.active[this.cursorY]!,
            this.cursorX,
            this.columns - 1,
          );
          for (let row = this.cursorY + 1; row < this.rows; row++) {
            this.eraseRow(this.active[row]!);
          }
        } else if (params[0] === 2) {
          for (const row of this.active) this.eraseRow(row);
        } else if (params[0] === 3) {
          this.scrollback = [];
        }
        break;
      case 'K':
        this.eraseLine(params[0] ?? 0);
        break;
      case 'm':
        this.applySgr(params);
        break;
      default:
        break;
    }
  }

  private eraseRow(row: TerminalRow): void {
    this.eraseCells(row, 0, this.columns - 1);
  }

  private eraseLine(mode: number): void {
    const row = this.active[this.cursorY]!;
    if (mode === 1) {
      this.eraseCells(row, 0, this.cursorX);
    } else if (mode === 2) {
      this.eraseRow(row);
    } else {
      this.eraseCells(row, this.cursorX, this.columns - 1);
    }
  }

  private eraseCells(row: TerminalRow, start: number, end: number): void {
    const from = Math.max(0, start);
    const to = Math.min(this.columns - 1, end);
    for (let index = from; index <= to; index++) {
      row.cells[index] = ' ';
      row.backgrounds[index] = this.currentBackground;
    }
  }

  // 【補足】文字色や太字は無視し、背景色だけを 'ansi-41' / 'indexed-N' / 'rgb-R-G-B' のような識別子で記録する。
  // 0（全リセット）と 49（既定の背景色）で背景色なしに戻す。
  private applySgr(params: number[]): void {
    for (let index = 0; index < params.length; index++) {
      const code = params[index] ?? 0;
      if (code === 0 || code === 49) {
        this.currentBackground = undefined;
      } else if (
        (code >= 40 && code <= 47) ||
        (code >= 100 && code <= 107)
      ) {
        this.currentBackground = `ansi-${code}`;
      } else if (code === 48) {
        const colorMode = params[index + 1];
        if (colorMode === 5 && params[index + 2] !== undefined) {
          this.currentBackground = `indexed-${params[index + 2]}`;
          index += 2;
        } else if (
          colorMode === 2 &&
          params[index + 2] !== undefined &&
          params[index + 3] !== undefined &&
          params[index + 4] !== undefined
        ) {
          this.currentBackground =
            `rgb-${params[index + 2]}-${params[index + 3]}-${params[index + 4]}`;
          index += 4;
        }
      }
    }
  }

  private backgroundMask(row: TerminalRow): string {
    return row.backgrounds
      .map((background) => (background === undefined ? ' ' : '#'))
      .join('')
      .trimEnd();
  }
}
