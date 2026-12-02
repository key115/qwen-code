/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OpenTUI parity of the ink screen-reader mode (`ui.accessibility.screenReader`,
 * `Config.getScreenReader()`). When enabled, the original ink TUI:
 *
 *  - renders plain text only (ink's `renderNodeToScreenReaderOutput` squashes
 *    text nodes without styles, borders or backgrounds),
 *  - never enters the virtual viewport / alternate screen
 *    (`shouldUseVirtualViewport(...)` → false, `alternateScreen: useVP`),
 *  - has no mouse support at all (OpenTUI boots with `useMouse: true`, so the
 *    parity here is disabling it),
 *  - writes append-only output (`<Static>` content is written exactly once,
 *    the dynamic block only erases its own previous lines),
 *  - skips the redraw optimizer and synchronized-output wrappers
 *    (`startInteractiveUI` gates both on `!config.getScreenReader()`).
 *
 * Pure logic + the append-only writer; the renderer wiring consumes these.
 *
 * 日本語
 * Ink のスクリーンリーダーモード（`ui.accessibility.screenReader`、`Config.getScreenReader()`）の
 * OpenTUI 版。有効時、元の Ink TUI は次のように動作する:
 *
 *  - プレーンテキストのみを描画する（Ink の `renderNodeToScreenReaderOutput` はテキストノードを
 *    スタイル・枠線・背景なしで平坦化する）
 *  - 仮想ビューポート / 代替画面（alternate screen）に入らない
 *    （`shouldUseVirtualViewport(...)` → false、`alternateScreen: useVP`）
 *  - マウスを一切サポートしない（OpenTUI は `useMouse: true` で起動するので、ここでは無効化して揃える）
 *  - 追記のみ（append-only）で出力する（`<Static>` の内容はちょうど 1 回だけ書き、
 *    動的ブロックは自分が直前に書いた行だけを消す）
 *  - 再描画最適化と同期出力（synchronized output）のラッパーを使わない
 *    （`startInteractiveUI` が両方を `!config.getScreenReader()` で制御している）
 *
 * 純粋なロジック + 追記専用ライター。レンダラー側の配線がこれらを利用する。
 *
 * 【補足】このファイルの役割: スクリーンリーダーモードの方針（ScreenReaderPolicy）の決定と、
 * それに基づく OpenTUI レンダラーの設定、および画面描画の代わりに標準出力へテキストを追記する
 * ScreenReaderOutputWriter を提供する。
 * 主な利用元: packages/cli/src/ui/opentui/start-opentui-ui.tsx（ライター生成・ポリシー適用）、
 * packages/cli/src/ui/opentui/screen-reader-presentation.ts。
 * 読み上げソフトは端末に追記された行を順に読むため、画面全体の再描画を避けて「新しい内容だけを追記」
 * することが重要になる。
 */

import wrapAnsi from 'wrap-ansi';
import ansiEscapes from 'ansi-escapes';
import type { CliRendererConfig } from '@opentui/core';
import {
  isInteractiveTerminal,
  shouldUseVirtualViewport,
} from '../utils/terminal-buffer.js';
import { stripAnsi } from './a11y-plain-text.js';

export interface ScreenReaderPolicy {
  /** Whether screen-reader mode is active. （スクリーンリーダーモードが有効か。） */
  enabled: boolean;
  /** Ink parity: squash text nodes, no styles/borders/backgrounds. （Ink と同等: テキストノードを平坦化し、スタイル・枠線・背景を付けない。） */
  plainText: boolean;
  /** Ink parity: static output is written once, never repainted. （Ink と同等: 静的出力は 1 回だけ書き、再描画しない。） */
  appendOnly: boolean;
  /** Ink parity: `shouldUseVirtualViewport` — always false in SR mode. （Ink と同等: `shouldUseVirtualViewport` の結果 — SR モードでは常に false。） */
  virtualViewport: boolean;
  /** Ink parity: no mouse when the screen reader is active. （Ink と同等: スクリーンリーダー有効時はマウスを使わない。） */
  mouse: boolean;
  /** Ink parity: `installSynchronizedOutput` is skipped in SR mode. （Ink と同等: SR モードでは `installSynchronizedOutput` を行わない。） */
  synchronizedOutput: boolean;
  /** Ink parity: `installTerminalRedrawOptimizer` is skipped in SR mode. （Ink と同等: SR モードでは `installTerminalRedrawOptimizer` を行わない。） */
  redrawOptimizer: boolean;
}

export interface ScreenReaderPolicyOptions {
  /** `Config.getScreenReader()` value (CLI flag ?? settings ?? undefined). （`Config.getScreenReader()` の値（CLI フラグ → 設定 → undefined の順）。） */
  screenReader: boolean | undefined;
  /** `settings.merged.ui?.useTerminalBuffer` (defaults to true, as ink). （`settings.merged.ui?.useTerminalBuffer` の値（Ink と同じく既定は true）。） */
  useTerminalBuffer?: boolean | undefined;
  /** Defaults to probing the real terminal, like `startInteractiveUI`. （省略時は `startInteractiveUI` と同様に実際の端末を調べる。） */
  isTTY?: boolean | undefined;
  /** Defaults to `process.env`, like `isInteractiveTerminal`. （省略時は `isInteractiveTerminal` と同様に `process.env` を使う。） */
  env?: Record<string, string | undefined>;
}

/** Parity of the config resolution: the flag defaults to false. （設定解決と同等: フラグの既定値は false。） */
export function isScreenReaderEnabled(
  screenReader: boolean | undefined,
): boolean {
  return screenReader ?? false;
}

/**
 * Resolves the full screen-reader policy. Every flag reproduces the original
 * ink startup logic for the same inputs.
 *
 * 日本語
 * スクリーンリーダーの方針全体を決定する。各フラグは、同じ入力に対する元の Ink の起動ロジックを再現する。
 * 【補足】要点: 有効時はプレーンテキスト・追記専用・マウス無効。同期出力と再描画最適化は
 * 「stdout が TTY かつ SR 無効」のときだけ有効。
 */
export function resolveScreenReaderPolicy(
  options: ScreenReaderPolicyOptions,
): ScreenReaderPolicy {
  const enabled = isScreenReaderEnabled(options.screenReader);
  const interactive = isInteractiveTerminal(
    options.isTTY,
    options.env ?? process.env,
  );
  // Ink gates both installs on process.stdout.isTTY — an omitted isTTY probes
  // the real stdout, never "false".
  // Ink は両方のインストールを process.stdout.isTTY で制御している — isTTY が省略された場合は
  // 実際の stdout を調べるのであって、「false」とはみなさない。
  const stdoutIsTTY = options.isTTY ?? process.stdout.isTTY;
  return {
    enabled,
    plainText: enabled,
    appendOnly: enabled,
    virtualViewport: shouldUseVirtualViewport(
      options.useTerminalBuffer,
      enabled,
      interactive,
    ),
    mouse: !enabled,
    synchronizedOutput: Boolean(stdoutIsTTY) && !enabled,
    redrawOptimizer: Boolean(stdoutIsTTY) && !enabled,
  };
}

/** The subset of OpenTUI renderer options this policy controls. （この方針が制御する OpenTUI レンダラーオプションの部分集合。） */
// 【補足】Pick<T, K> は型 T からプロパティ K だけを取り出したユーティリティ型。
export type ScreenReaderRendererOptions = Pick<
  CliRendererConfig,
  'useMouse' | 'screenMode'
>;

/**
 * Renderer options for `createCliRenderer`. Screen-reader mode keeps the
 * main screen (ink never enters the alternate screen in SR mode); otherwise
 * OpenTUI's own default (`alternate-screen`) is preserved.
 *
 * 日本語
 * `createCliRenderer` 用のレンダラーオプション。スクリーンリーダーモードではメイン画面に留まる
 * （Ink は SR モードで代替画面に入らない）。それ以外は OpenTUI 自身の既定（`alternate-screen`）を保つ。
 */
export function screenReaderRendererOptions(
  policy: ScreenReaderPolicy,
): ScreenReaderRendererOptions {
  return policy.enabled
    ? { useMouse: false, screenMode: 'main-screen' }
    : { useMouse: true, screenMode: 'alternate-screen' };
}

/** Structural view of the OpenTUI renderer's mutable mouse switch. （OpenTUI レンダラーの変更可能なマウス切替を表す構造的な型。） */
// 【補足】TypeScript は構造的型付け（structural typing）なので、useMouse プロパティを持つ任意のオブジェクトが
// このインターフェースを満たす（Java のように implements を宣言する必要はない）。テストでモックしやすい。
export interface MouseToggleableRenderer {
  useMouse: boolean;
}

/** Live-applies the policy to a running renderer (mouse today). （実行中のレンダラーに方針を即時反映する（現状はマウスのみ）。） */
export function applyScreenReaderPolicy(
  renderer: MouseToggleableRenderer,
  policy: ScreenReaderPolicy,
): void {
  renderer.useMouse = policy.mouse;
}

// ---------------------------------------------------------------------------
// Append-only writer — parity of ink's isScreenReaderEnabled render loop
// (ink.js): static output is appended once (erasing the pending dynamic
// block first), dynamic output replaces only its own previous lines, and an
// unchanged dynamic block is not rewritten.
//
// 日本語
// 追記専用ライター — Ink（ink.js）の isScreenReaderEnabled 描画ループと同等: 静的出力は 1 回だけ追記し
// （先に保留中の動的ブロックを消す）、動的出力は自分が直前に書いた行だけを置き換え、
// 変化の無い動的ブロックは書き直さない。
// ---------------------------------------------------------------------------

/**
 * Escape sequence that erases `count` lines ending at the cursor — ink
 * parity via the shared ansi-escapes helper (the trailing cursorLeft is
 * required because EL and CUU preserve the cursor column).
 *
 * 日本語
 * カーソル位置で終わる `count` 行を消すエスケープシーケンス — 共通の ansi-escapes ヘルパーを使って
 * Ink と揃える（EL（行消去）と CUU（カーソル上移動）はカーソルの列位置を保つため、末尾の cursorLeft が必要）。
 */
export function eraseLines(count: number): string {
  return count <= 0 ? '' : ansiEscapes.eraseLines(count);
}

/**
 * Hard-wraps text at `width` display columns, exactly like ink's
 * screen-reader path (`wrapAnsi(output, width, {trim: false, hard: true })`
 * in ink.js): multi-word blocks break at word boundaries and only words
 * wider than the width are severed; CJK glyphs count as 2 columns. Widths
 * <= 0 disable wrapping.
 *
 * 日本語
 * Ink のスクリーンリーダー経路（ink.js の `wrapAnsi(output, width, {trim: false, hard: true })`）と
 * まったく同じように、テキストを表示幅 `width` 列で強制折り返しする: 複数語のブロックは単語境界で区切り、
 * 幅より長い単語だけを途中で切る。CJK 文字は 2 列として数える。幅が 0 以下なら折り返さない。
 */
export function hardWrap(text: string, width: number): string {
  if (width <= 0) return text;
  return wrapAnsi(text, width, { trim: false, hard: true });
}

// 【補足】画面描画の代わりに、write コールバック（実際には stdout への書き込み）でテキストを出力するライター。
// 静的領域（確定した会話履歴）は appendStatic で追記し、動的領域（入力欄や進行中の表示）は
// updateDynamic で「前回書いた行数分を消してから書き直す」。
// constructor(private readonly write, ...) は TypeScript のパラメータープロパティで、
// 引数宣言と同時に同名の private フィールドを定義・代入する（Java ならフィールド宣言+代入が必要）。
export class ScreenReaderOutputWriter {
  private lastDynamic = '';
  private lastDynamicHeight = 0;

  constructor(
    private readonly write: (chunk: string) => void,
    private readonly columns: () => number = () => Number.POSITIVE_INFINITY,
  ) {}

  /**
   * Content crossing this writer is plain-text-only on the main screen, and
   * the writer itself enforces that: shell/tool output legitimately carries
   * captured escape bytes, and without stripping here a malicious model/tool
   * result could execute OSC 52 clipboard writes or title/cursor sequences
   * with no renderer buffer in between. Bare C0 and C1 controls are dropped too,
   * except TAB: it separates words in tool/model output (TSV blocks) and
   * deleting it fuses adjacent tokens — ink's screen-reader renderer keeps
   * tabs.
   *
   * 日本語
   * このライターを通る内容はメイン画面上のプレーンテキストのみであり、ライター自身がそれを強制する:
   * シェルやツールの出力は、取り込んだエスケープバイトを正当に含みうる。ここで除去しないと、悪意ある
   * モデル/ツールの結果が、間にレンダラーのバッファーを挟まずに OSC 52 のクリップボード書き込みや
   * タイトル/カーソル操作のシーケンスを実行できてしまう。単独の C0 / C1 制御文字も除去するが、
   * TAB は例外: ツール/モデル出力（TSV ブロック）で単語を区切っており、消すと隣接するトークンが
   * くっついてしまう — Ink のスクリーンリーダーレンダラーもタブを残す。
   * 【補足】正規表現は 0x00-0x08、0x0B-0x1F、0x7F-0x9F を除去し、TAB（0x09）と改行 LF（0x0A）は残す。
   */
  private sanitize(text: string): string {
    // eslint-disable-next-line no-control-regex
    return stripAnsi(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
  }

  /**
   * Writes static (append-only) content exactly once. Ink erases the pending
   * dynamic block before appending static content and resets its height.
   *
   * 日本語
   * 静的（追記専用）内容をちょうど 1 回だけ書く。Ink は静的内容を追記する前に保留中の動的ブロックを消し、
   * その高さをリセットする。
   */
  appendStatic(text: string): void {
    const clean = hardWrap(this.sanitize(text), this.columns());
    // ink's hasStaticOutput guard skips the write entirely when the
    // sanitized content is empty or exactly '\n': the latter would erase
    // the dynamic block and emit a spurious blank line.
    // Ink の hasStaticOutput ガードと同様に、無害化後の内容が空、またはちょうど '\n' のときは
    // 書き込みを丸ごと省く: 後者だと動的ブロックを消したうえで余計な空行を出してしまう。
    if (clean.length === 0 || clean === '\n') return;
    if (this.lastDynamicHeight > 0) {
      this.write(eraseLines(this.lastDynamicHeight));
    }
    this.lastDynamic = '';
    this.lastDynamicHeight = 0;
    this.write(clean.endsWith('\n') ? clean : `${clean}\n`);
  }

  /**
   * Replaces the dynamic block in place (no append). The text is sanitized
   * and hard-wrapped at the writer's column width; an unchanged block is
   * not rewritten.
   *
   * 日本語
   * 動的ブロックをその場で置き換える（追記しない）。テキストは無害化され、ライターの列幅で強制折り返しされる。
   * 変化の無いブロックは書き直さない。
   * 【補足】lastDynamicHeight（前回出力の行数）を覚えておき、次回はその行数分を eraseLines で消してから書く。
   */
  updateDynamic(text: string): void {
    const output = hardWrap(this.sanitize(text), this.columns());
    if (output === this.lastDynamic) return;
    this.write(eraseLines(this.lastDynamicHeight) + output);
    this.lastDynamic = output;
    this.lastDynamicHeight = output === '' ? 0 : output.split('\n').length;
  }

  /** Clears the current dynamic block (e.g. on unmount). （現在の動的ブロックを消す（例: アンマウント時）。） */
  clearDynamic(): void {
    if (this.lastDynamicHeight > 0) {
      this.write(eraseLines(this.lastDynamicHeight));
    }
    this.lastDynamic = '';
    this.lastDynamicHeight = 0;
  }
}
