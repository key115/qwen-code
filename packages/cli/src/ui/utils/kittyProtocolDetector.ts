/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 端末が Kitty キーボードプロトコル（Shift+Enter や Ctrl+数字などの修飾キー付き入力を
// 区別して送れる拡張仕様）に対応しているかを起動時に検出し、対応していれば有効化する。
// 呼び出し元: packages/cli/src/llm.tsx（起動時の検出）、packages/cli/src/ui/startInteractiveUI.tsx
// （代替画面へのフラグ再 push と、終了時の無効化）。
// 【補足】モジュールレベルの変数で状態を保持する（プロセス全体で 1 つのシングルトン的な状態）。
// - detectionComplete: 検出処理が完了したか（2 回目以降は結果を再利用）
// - protocolSupported: 端末が対応しているか
// - protocolEnabled: 現在プロトコルを有効化（push）しているか
let detectionComplete = false;
let protocolSupported = false;
let protocolEnabled = false;

// Progressive-enhancement flag stack control (per screen buffer):
//   push (enable) / pop (disable). See
//   https://sw.kovidgoyal.net/kitty/keyboard-protocol/
//
// 日本語
// プログレッシブ・エンハンスメントのフラグスタック制御（画面バッファごと）:
//   push（有効化）/ pop（無効化）。上記 URL を参照。
// 【補足】`ESC [ > 1 u` はフラグ 1（エスケープコードの曖昧さ解消）をスタックに積み、`ESC [ < u` で取り除く。
const KITTY_KEYBOARD_PUSH = '\x1b[>1u';
const KITTY_KEYBOARD_POP = '\x1b[<u';

function enableProtocol(): void {
  process.stdout.write(KITTY_KEYBOARD_PUSH);
  protocolEnabled = true;
}

/**
 * Detects Kitty keyboard protocol support.
 * Definitive document about this protocol lives at https://sw.kovidgoyal.net/kitty/keyboard-protocol/
 * This function should be called once at app startup.
 *
 * 日本語
 * Kitty キーボードプロトコルへの対応を検出する。このプロトコルの正式な文書は上記 URL にある。
 * この関数はアプリ起動時に 1 回呼ぶこと。
 * 【補足】検出手順:
 * 1. stdin/stdout が TTY でなければ非対応として終了
 * 2. stdin を raw モード（キー入力を 1 文字ずつ、加工せずに受け取る）にする
 * 3. 端末に 2 つの問い合わせを送る: `ESC [ ? u`（プログレッシブ・エンハンスメントの現在のフラグ）と
 *    `ESC [ c`（デバイス属性。ほぼすべての端末が応答する）
 * 4. 応答に `ESC [ ? ... u` が含まれれば Kitty 対応の可能性があるので待ち時間を 1 秒に延長
 * 5. デバイス属性の応答 `ESC [ ? ... c` が届いた時点で判定を確定。その前に u 応答があれば対応とみなして有効化
 * 6. 応答が無いままタイムアウトしたら非対応。遅れて届く応答が入力に漏れないよう 100ms だけ読み捨てる
 * 戻り値の Promise は対応可否（boolean）で解決する。
 */
export async function detectAndEnableKittyProtocol(): Promise<boolean> {
  if (detectionComplete) {
    return protocolSupported;
  }

  return new Promise((resolve) => {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      detectionComplete = true;
      resolve(false);
      return;
    }

    const originalRawMode = process.stdin.isRaw;
    if (!originalRawMode) {
      process.stdin.setRawMode(true);
    }

    let responseBuffer = '';
    let progressiveEnhancementReceived = false;
    let timeoutId: NodeJS.Timeout | undefined;

    const onTimeout = () => {
      timeoutId = undefined;
      process.stdin.removeListener('data', handleData);

      // Keep a drain handler briefly to consume any late-arriving terminal
      // responses that would otherwise leak into the application input.
      // 遅れて届く端末の応答がアプリの入力に漏れないよう、しばらくの間それらを読み捨てるハンドラーを残す。
      const drainHandler = () => {};
      process.stdin.on('data', drainHandler);

      setTimeout(() => {
        process.stdin.removeListener('data', drainHandler);
        if (!originalRawMode) {
          process.stdin.setRawMode(false);
        }
        detectionComplete = true;
        resolve(false);
      }, 100);
    };

    const handleData = (data: Buffer) => {
      if (timeoutId === undefined) {
        // Race condition. We have already timed out.
        // 競合状態。すでにタイムアウトしている。
        return;
      }
      responseBuffer += data.toString();

      // Check for progressive enhancement response (CSI ? <flags> u)
      // プログレッシブ・エンハンスメントの応答（CSI ? <flags> u）を確認する
      if (responseBuffer.includes('\x1b[?') && responseBuffer.includes('u')) {
        progressiveEnhancementReceived = true;
        // Give more time to get the full set of kitty responses if we have an
        // indication the terminal probably supports kitty and we just need to
        // wait a bit longer for a response.
        // 端末がおそらく Kitty に対応しているという兆候があり、あとは応答を少し長く待てばよい場合は、
        // Kitty の応答一式を受け取れるよう待ち時間を延ばす。
        clearTimeout(timeoutId);
        timeoutId = setTimeout(onTimeout, 1000);
      }

      // Check for device attributes response (CSI ? <attrs> c)
      // デバイス属性の応答（CSI ? <attrs> c）を確認する
      if (responseBuffer.includes('\x1b[?') && responseBuffer.includes('c')) {
        clearTimeout(timeoutId);
        timeoutId = undefined;
        process.stdin.removeListener('data', handleData);

        if (!originalRawMode) {
          process.stdin.setRawMode(false);
        }

        if (progressiveEnhancementReceived) {
          // Enable the protocol
          // プロトコルを有効化する
          protocolSupported = true;
          enableProtocol();

          // Last-resort fallback: if the process exits without running
          // the async cleanup chain (e.g. direct process.exit() call),
          // the 'exit' event still fires synchronously and restores the
          // terminal. Signal-based teardown is handled by the main
          // installInteractiveSignalHandlers() → runExitCleanup() →
          // disableKittyProtocol() path, which runs *after* Ink leaves
          // the alternate screen so the pop lands on the correct buffer.
          //
          // 日本語
          // 最後の手段のフォールバック: プロセスが非同期の後片付け処理を実行せずに終了した場合
          // （例: process.exit() の直接呼び出し）でも、'exit' イベントは同期的に発火して端末を復元する。
          // シグナルによる終了処理は、メインの installInteractiveSignalHandlers() → runExitCleanup() →
          // disableKittyProtocol() の経路で扱われ、これは Ink が代替画面を抜けた「後」に実行されるので、
          // pop は正しい画面バッファに適用される。
          process.on('exit', disableProtocol);
        }

        detectionComplete = true;
        resolve(protocolSupported);
      }
    };

    process.stdin.on('data', handleData);

    // Send queries
    // 問い合わせを送る
    process.stdout.write('\x1b[?u'); // Query progressive enhancement （プログレッシブ・エンハンスメントの問い合わせ）
    process.stdout.write('\x1b[c'); // Query device attributes （デバイス属性の問い合わせ）

    // Timeout after 200ms
    // When a iterm2 terminal does not have focus this can take over 90s on a
    // fast macbook so we need a somewhat longer threshold than would be ideal.
    //
    // 日本語
    // 200ms でタイムアウトする。
    // iTerm2 の端末がフォーカスを持っていないと、高速な MacBook でも応答に 90s 以上かかることがあるため、
    // 理想よりやや長めのしきい値が必要である。
    // 【注意: 実装との差異】タイムアウトは 200ms なので、「90s」は文脈上「90ms」の誤記と思われる【推測】。
    timeoutId = setTimeout(onTimeout, 200);
  });
}

// 【補足】有効化している場合だけフラグを pop して無効化する（二重 pop を防ぐため protocolEnabled で管理）。
function disableProtocol() {
  if (protocolEnabled) {
    process.stdout.write(KITTY_KEYBOARD_POP);
    protocolEnabled = false;
  }
}

/**
 * Re-pushes the Kitty keyboard progressive-enhancement flags onto the screen
 * buffer that is current at call time.
 *
 * The flags are pushed once at startup (during detection) on the main screen,
 * but the Kitty spec tracks them per screen buffer. When the app switches to
 * the alternate screen (VP mode / `alternateScreen: true`), that screen's flag
 * stack is empty, so modified keys such as Shift+Enter are reported without
 * their modifier — Shift+Enter degrades to a bare Enter or an orphaned Escape.
 * Callers must invoke this only after the alternate screen has been entered.
 *
 * No-op unless the protocol was detected as supported, so it is safe to call
 * unconditionally on the VP startup path.
 *
 * 日本語
 * 呼び出し時点で現在の画面バッファに、Kitty キーボードのプログレッシブ・エンハンスメントのフラグを再度 push する。
 *
 * フラグは起動時（検出中）にメイン画面へ 1 回 push されるが、Kitty の仕様ではフラグを画面バッファごとに管理する。
 * アプリが代替画面（VP モード / `alternateScreen: true`）に切り替わると、その画面のフラグスタックは空なので、
 * Shift+Enter のような修飾キー付きのキーが修飾なしで報告されてしまう — Shift+Enter が単なる Enter や
 * 孤立した Escape に劣化する。呼び出し側は、代替画面に入った後にだけこれを呼ぶこと。
 *
 * プロトコルが対応と検出されていなければ何もしないので、VP の起動経路で無条件に呼んでも安全。
 * 【補足】呼び出し元: packages/cli/src/ui/startInteractiveUI.tsx。
 */
export function pushKittyProtocolFlags(): void {
  if (protocolSupported) {
    enableProtocol();
  }
}

/**
 * Explicitly disables the Kitty keyboard protocol. Should be called during
 * application cleanup before process.exit() to ensure the terminal is restored
 * even if the 'exit' event handler does not fire in time (e.g. on SIGKILL).
 *
 * 日本語
 * Kitty キーボードプロトコルを明示的に無効化する。'exit' イベントのハンドラーが間に合わない場合
 * （例: SIGKILL）でも端末が確実に復元されるよう、アプリの後片付け中、process.exit() の前に呼ぶこと。
 * 【補足】【推測】SIGKILL ではどの処理も実行されないので、実際には「exit ハンドラーより前に確実に呼ぶ」ための保険という意味合い。
 */
export function disableKittyProtocol(): void {
  disableProtocol();
}

// 【補足】現在の有効化状態/対応状態を返すゲッター。参照元: packages/cli/src/ui/hooks/useKittyKeyboardProtocol.ts、ui/utils/terminalSetup.ts など。
export function isKittyProtocolEnabled(): boolean {
  return protocolEnabled;
}

export function isKittyProtocolSupported(): boolean {
  return protocolSupported;
}
