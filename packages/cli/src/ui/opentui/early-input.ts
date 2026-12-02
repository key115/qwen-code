/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Early-input injection for the OpenTUI entry (ink parity).
 *
 * `gemini.tsx` starts `startEarlyInputCapture()` during startup so keystrokes
 * typed while the CLI boots are not lost. The ink branch drains the buffer
 * with `stopAndGetCapturedInput()` and feeds it to the keypress provider as
 * `initialCapturedInput` (`startInteractiveUI.tsx:172-176`). The OpenTUI
 * branch never drained it, so captured input sat in the buffer forever and
 * was never injected. This module drains the buffer and hands the text to
 * the composer.
 *
 * 日本語
 * OpenTUI エントリー向けの「起動前入力（early input）」の注入（ink 版と同等の挙動）。
 *
 * `gemini.tsx` は起動処理中に `startEarlyInputCapture()` を開始し、CLI の起動中に
 * 打たれたキー入力が失われないようにしている。ink 側の分岐は
 * `stopAndGetCapturedInput()` でバッファを取り出し、キー入力プロバイダーに
 * `initialCapturedInput` として渡す（`startInteractiveUI.tsx:172-176`）。
 * OpenTUI 側の分岐はこのバッファを取り出しておらず、捕捉された入力は
 * バッファに残ったまま注入されることがなかった。このモジュールがバッファを
 * 取り出し、そのテキストを入力欄（composer）に渡す。
 */

// 【補足】このファイルの役割: 起動中に捕捉した生の端末入力バイト列を、入力欄に入れられる
// テキストへ変換（decodeCapturedInput）し、入力欄が用意できた時点で注入する。
// 呼び出し元: start-opentui-ui.tsx が drainCapturedInputAsText() でバッファを 1 回だけ取り出し、
// armCapturedInputInjection() で注入を予約する。opentui-app-shell.tsx も injectCapturedInput() を使う。
// 捕捉処理本体は packages/cli/src/utils/earlyInputCapture.ts にある。

import { stopAndGetCapturedInput } from '../../utils/earlyInputCapture.js';

/**
 * Decodes a captured startup-input buffer into composer text. The capture
 * filter already drops terminal response sequences; what remains is user
 * input. Control bytes that are not meaningful as composer text (e.g. raw
 * `\r`, `\x03`, arrow-key escapes) are stripped — the goal is to recover
 * typed characters, not to replay editing keys. Newlines (`\n`) are kept.
 *
 * 日本語
 * 起動時に捕捉した入力バッファを入力欄用のテキストへデコードする。捕捉時の
 * フィルターが端末の応答シーケンス（terminal response）を既に除外しているので、
 * 残っているのはユーザー入力である。入力欄のテキストとして意味を持たない制御バイト
 * （生の `\r`、`\x03`、矢印キーのエスケープ等）は取り除く。目的は打たれた文字を
 * 復元することであり、編集キーを再生することではない。改行（`\n`）は残す。
 */
export function decodeCapturedInput(buffer: Buffer): string {
  if (buffer.length === 0) return '';
  const text = buffer.toString('utf8');
  // Keep printable characters, spaces and newlines; drop other control
  // characters (and the ESC sequences they may lead) so stray Ctrl+C /
  // carriage-return / escape bytes don't corrupt the composer.
  //
  // 日本語
  // 印字可能文字・空白・改行は残し、それ以外の制御文字（およびそれが先頭になる
  // ESC シーケンス）を落とす。紛れ込んだ Ctrl+C / 復帰（CR）/ エスケープのバイトで
  // 入力欄が壊れないようにするため。
  // 【補足】置換の順序が重要: 先に CSI・SS3 のシーケンス全体を消し、最後に単独の C0 制御文字を消す。
  // 逆順だと ESC だけが消えて "[A" や "OP" のような残骸が入力欄に漏れる。
  /* eslint-disable no-control-regex -- stripping C0 control bytes is the point. */
  return (
    text
      // Full ECMA-48 CSI production (parameter bytes incl. ':' for kitty
      // CSI-u, intermediate bytes, any final @-~): arrows, editing keys
      // like Delete/Home/PgDn ('~' final), function keys, modifier forms.
      // ECMA-48 の CSI 生成規則の全体（kitty の CSI-u 用の ':' を含むパラメータバイト、
      // 中間バイト、@〜~ の任意の終端バイト）: 矢印キー、Delete/Home/PgDn のような
      // 編集キー（終端 '~'）、ファンクションキー、修飾キー付きの形式。
      .replace(/\u001B\[[0-9:;<=>?]*[ -/]*[@-~]/g, '')
      // SS3 function-key sequences (F1-F4 etc., ESC O + final) survive the
      // capture filter as user input (classifyEscapeSequence preserves them);
      // strip the whole sequence here or the C0 pass below removes the bare
      // ESC and leaks the O+letter payload into the composer.
      // SS3 形式のファンクションキーシーケンス（F1〜F4 等、ESC O + 終端文字）は
      // ユーザー入力として捕捉フィルターを通過する（classifyEscapeSequence が保持するため）。
      // ここでシーケンス全体を除去しないと、後段の C0 除去で ESC だけが消え、
      // 'O' + 英字の部分が入力欄に漏れてしまう。
      .replace(/\u001BO[A-Za-z]/g, '')
      // A replayed partial tail (ESC [ parameters without a final byte,
      // or ESC O without the SS3 final byte) would leak '[…' or a bare
      // 'O' into the composer once the C0 pass drops the ESC.
      // 途中で切れた末尾（終端バイトの無い ESC [ パラメータや、SS3 終端の無い ESC O）が
      // 残っていると、C0 除去で ESC が消えた後に '[…' や単独の 'O' が入力欄に漏れる。
      // 【補足】これらの 2 つの正規表現は末尾アンカー `$` 付きで、バッファの最後で切れた断片だけを対象にする。
      .replace(/\u001B\[[0-9:;<=>?]*[ -/]*$/, '')
      .replace(/\u001BO$/, '')
      .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '')
  );
  /* eslint-enable no-control-regex */
}

/**
 * Drains the early-capture buffer exactly once and decodes it to text.
 * Returns an empty string when nothing was captured.
 *
 * 日本語
 * 起動時捕捉バッファを 1 回だけ取り出して（drain）テキストにデコードする。
 * 何も捕捉されていなければ空文字列を返す。
 * 【補足】stopAndGetCapturedInput() は捕捉を停止してバッファを返すため、2 回目以降は空になる。
 * start-opentui-ui.tsx の起動処理から呼ばれる。
 */
export function drainCapturedInputAsText(): string {
  return decodeCapturedInput(stopAndGetCapturedInput());
}

/**
 * Injects captured startup input into a composer handle once it is attached.
 * The composer may not exist on the very first effect tick (the input prompt
 * attaches its handle in an effect), so this polls briefly until the handle
 * is present or the attempt budget is exhausted. Returns a disposer.
 *
 * 日本語
 * 入力欄のハンドルが接続されたら、捕捉済みの起動時入力を注入する。
 * 入力欄は最初の effect の時点ではまだ存在しない場合がある（入力プロンプトは
 * 自身の effect 内でハンドルを接続するため）ので、ハンドルが現れるか試行回数の
 * 上限に達するまで短い間隔でポーリングする。後始末用の関数（disposer）を返す。
 * 【補足】既定は 25ms 間隔 × 最大 40 回（約 1 秒）。setTimeoutFn/clearTimeoutFn はテストで
 * 疑似タイマーを差し込むための注入口。onDelivered/onExhausted は armCapturedInputInjection() が
 * 成功・失敗を知るためのコールバック。返り値の関数を呼ぶと以降の試行は行われない。
 */
export function injectCapturedInput(
  getText: () => { setText: (t: string) => void } | null,
  text: string,
  opts: {
    intervalMs?: number;
    maxAttempts?: number;
    setTimeoutFn?: (fn: () => void, ms: number) => unknown;
    clearTimeoutFn?: (handle: unknown) => void;
    onDelivered?: () => void;
    onExhausted?: () => void;
  } = {},
): () => void {
  if (text.length === 0) return () => {};
  const intervalMs = opts.intervalMs ?? 25;
  const maxAttempts = opts.maxAttempts ?? 40;
  const setTimeoutFn =
    opts.setTimeoutFn ??
    ((fn: () => void, ms: number): unknown => setTimeout(fn, ms));
  const clearTimeoutFn =
    opts.clearTimeoutFn ??
    ((handle: unknown): void =>
      clearTimeout(handle as ReturnType<typeof setTimeout>));

  let attempts = 0;
  let timer: unknown = null;
  let disposed = false;

  const attempt = () => {
    if (disposed) return;
    const handle = getText();
    if (handle) {
      handle.setText(text);
      opts.onDelivered?.();
      return;
    }
    attempts += 1;
    if (attempts >= maxAttempts) {
      opts.onExhausted?.();
      return;
    }
    timer = setTimeoutFn(attempt, intervalMs);
  };

  // Run the first attempt asynchronously so the composer's own mount effect
  // (which attaches the handle) gets a chance to run first.
  // 最初の試行も非同期に実行し、ハンドルを接続する入力欄自身のマウント effect が
  // 先に実行される機会を与える。
  timer = setTimeoutFn(attempt, intervalMs);

  return () => {
    disposed = true;
    if (timer !== null) clearTimeoutFn(timer);
  };
}

/**
 * Arms the injection and keeps re-arming until the text is actually
 * delivered: a boot dialog can keep the composer unmounted for longer than
 * one attempt budget, and the capture buffer is already drained, so a
 * one-shot injection would silently drop the text (R6-3). At most one
 * poller is live at any time; the pending text is cleared only after a
 * successful setText. Returns a disposer that cancels the live poller and
 * any scheduled re-arm.
 *
 * 日本語
 * 注入を予約（arm）し、テキストが実際に届くまで再予約を続ける。起動時のダイアログ
 * （フォルダ信頼確認など）が 1 回分の試行上限より長く入力欄を未マウントのままに
 * することがあり、しかも捕捉バッファは既に取り出し済みなので、1 回限りの注入では
 * テキストが黙って失われてしまう（R6-3）。同時に動くポーラー（poller）は常に高々 1 つで、
 * 保留中のテキストは setText が成功した後にのみクリアされる。動作中のポーラーと
 * 予約済みの再予約をキャンセルする disposer を返す。
 * 【補足】流れ: arm() → injectCapturedInput() が上限まで試行 → 失敗なら onExhausted で
 * retryDelayMs（既定 250ms）後に arm() を再実行 → 成功（onDelivered）で pending=null となり終了。
 * start-opentui-ui.tsx の useEffect から呼ばれ、アンマウント時に disposer が呼ばれる。
 */
export function armCapturedInputInjection(
  getText: () => { setText: (t: string) => void } | null,
  text: string,
  opts: {
    intervalMs?: number;
    maxAttempts?: number;
    retryDelayMs?: number;
    setTimeoutFn?: (fn: () => void, ms: number) => unknown;
    clearTimeoutFn?: (handle: unknown) => void;
  } = {},
): () => void {
  if (text.length === 0) return () => {};
  const retryDelayMs = opts.retryDelayMs ?? 250;
  const setTimeoutFn =
    opts.setTimeoutFn ??
    ((fn: () => void, ms: number): unknown => setTimeout(fn, ms));
  const clearTimeoutFn =
    opts.clearTimeoutFn ??
    ((handle: unknown): void =>
      clearTimeout(handle as ReturnType<typeof setTimeout>));

  let pending: string | null = text;
  let disposed = false;
  let pollerDisposer: (() => void) | null = null;
  let retryTimer: unknown = null;

  const arm = (): void => {
    if (disposed) return;
    const pendingText = pending;
    if (pendingText === null) return;
    pollerDisposer = injectCapturedInput(getText, pendingText, {
      intervalMs: opts.intervalMs,
      maxAttempts: opts.maxAttempts,
      setTimeoutFn: opts.setTimeoutFn,
      clearTimeoutFn: opts.clearTimeoutFn,
      onDelivered: () => {
        pending = null;
      },
      onExhausted: () => {
        if (disposed) return;
        retryTimer = setTimeoutFn(arm, retryDelayMs);
      },
    });
  };

  arm();

  return () => {
    disposed = true;
    pollerDisposer?.();
    if (retryTimer !== null) clearTimeoutFn(retryTimer);
  };
}
