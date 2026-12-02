/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 端末の標準入力（stdin）から届く生バイト列を解析し、アプリ共通の
// キーイベント（Key）とマウスイベント（SGR マウス）に変換して購読者へ配信する、入力処理の中核。
// - Provider: ui/startInteractiveUI.tsx が <KeypressProvider kittyProtocolEnabled=... pasteWorkaround=...>
//   でアプリ全体を包む（pasteWorkaround は Windows または Node < 20 のとき true）。
// - 購読側: hooks/useKeypress.ts（各コンポーネントのキー処理）、hooks/useMouseEvents.ts（マウス）、
//   Footer.tsx（貼り付け進捗 pasteProgress の表示）、InputPrompt.tsx（pasteWorkaround の参照）。
// 主な処理:
//   1. stdin を raw モードにし、Node の readline.emitKeypressEvents で基本的なキー解析を行う。
//   2. readline が扱えない Kitty キーボードプロトコル（CSI-u）、xterm modifyOtherKeys、
//      ブラケットペースト（bracketed paste: ESC[200~ … ESC[201~）、SGR マウス、ドラッグ&ドロップされた
//      ファイルパス、「\ + Enter」による改行などを独自に組み立てる。
//   3. 解析済みの Key を broadcast() で全購読者に同期的に配る（Pub/Sub パターン）。
// 端末からの入力はチャンク単位で分断されて届くため、バッファリングとタイムアウトによる
// 「途中まで届いたシーケンス」の組み立て直しが多数登場する点がこのファイルの難所。

import type { Config } from '@qwen-code/qwen-code-core';
import {
  KittySequenceOverflowEvent,
  logKittySequenceOverflow,
  createDebugLogger,
} from '@qwen-code/qwen-code-core';
import { useStdin } from 'ink';
import type React from 'react';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { noteInteraction } from '../../utils/housekeeping/lastInteractionAt.js';
import {
  parseSGRMouseEvent,
  MAX_SGR_MOUSE_SEQUENCE_LENGTH,
  type MouseEvent as SgrMouseEvent,
} from '../utils/mouse.js';
import {
  BACKSLASH_ENTER_DETECTION_WINDOW_MS,
  CHAR_CODE_ESC,
  KITTY_CTRL_C,
  KITTY_KEYCODE_BACKSPACE,
  KITTY_KEYCODE_ENTER,
  KITTY_KEYCODE_NUMPAD_ENTER,
  KITTY_KEYCODE_TAB,
  MAX_KITTY_SEQUENCE_LENGTH,
  KITTY_MODIFIER_BASE,
  KITTY_MODIFIER_EVENT_TYPES_OFFSET,
  MODIFIER_SHIFT_BIT,
  MODIFIER_ALT_BIT,
  MODIFIER_CTRL_BIT,
  MODIFIER_SUPER_BIT,
} from '../utils/platformConstants.js';
import { clipboardHasImage } from '../utils/clipboardUtils.js';

import { FOCUS_IN, FOCUS_OUT } from '../hooks/useFocus.js';

// 【補足】ESC（0x1B）。端末のエスケープシーケンスはすべてこの文字で始まる。
const ESC = '\u001B';
// On macOS, when the terminal's Option key is in its default "compose
// character" mode (Terminal.app, iTerm2 "Normal", VS Code without
// macOptionIsMeta), Option+<key> is delivered to the app as a bare glyph with
// no modifier metadata — so there is no way to tell Option was held. Terminals
// that speak the Kitty keyboard protocol (e.g. Ghostty, WezTerm) instead report
// a real Alt event, which is why those shortcuts already work there. We rewrite
// each lone glyph to its synthetic Alt equivalent so the shortcuts work
// everywhere without requiring users to reconfigure their terminal. See
// handleKeypress for where this is applied.
//
// 日本語
// macOS では、端末の Option キーが既定の「合成文字（compose character）」モードのとき
// （Terminal.app、iTerm2 の "Normal"、macOptionIsMeta なしの VS Code）、Option+<キー> は修飾キー情報を
// 持たない単独の記号（グリフ）としてアプリに届くため、Option が押されていたかを判別できない。
// Kitty キーボードプロトコルを話す端末（例: Ghostty、WezTerm）は代わりに本物の Alt イベントを報告するので、
// そこではこれらのショートカットが既に動く。ここでは単独のグリフを対応する合成 Alt イベントに書き換え、
// ユーザーに端末設定を変えてもらわなくてもどこでもショートカットが動くようにする。
// 適用箇所は handleKeypress を参照。
const OPTION_COMPOSED_GLYPHS: Record<string, string> = {
  '†': 't', // Option+t → "expand thinking" （Option+t →「思考を展開」）
  '√': 'v', // Option+v → paste clipboard image （Option+v → クリップボード画像を貼り付け）
};
// 【補足】ブラケットペーストの開始・終了マーカー。端末はペースト内容をこの 2 つで挟んで送ってくるため、
// アプリは「打鍵」と「貼り付け」を区別できる（貼り付け中の改行で誤送信しない等）。
export const PASTE_MODE_PREFIX = `${ESC}[200~`;
export const PASTE_MODE_SUFFIX = `${ESC}[201~`;
export const DRAG_COMPLETION_TIMEOUT_MS = 100; // Broadcast full path after 100ms if no more input （追加入力が 100ms 無ければ、ドラッグされたパス全体を配信する）
// Kitty sequence timeout: 200ms balances between:
// - Too short: prematurely clear valid sequences during slow input
// - Too long: delayed recovery from interrupted sequences (e.g., IME interruptions)
// Based on empirical testing with IME input patterns in VS Code integrated terminal.
//
// 日本語
// Kitty シーケンスのタイムアウト: 200ms は次の 2 点のバランスを取った値。
// - 短すぎる場合: 入力が遅いときに、正しいシーケンスを途中で破棄してしまう
// - 長すぎる場合: 中断されたシーケンス（例: IME による割り込み）からの回復が遅れる
// VS Code 統合ターミナルでの IME 入力パターンを使った経験的なテストに基づく。
export const KITTY_SEQUENCE_TIMEOUT_MS = 200;

// Paste idle timeout: auto-recovers from a stuck bracketed-paste mode
// when `paste-end` (`ESC[201~`) never arrives. Without this safety net, a
// lost paste-end marker leaves `isPaste = true` forever, every subsequent
// keystroke (including Ctrl+C) is silently buffered, and the only way to
// recover is to kill the terminal. 1000ms is long enough to cover slow
// chunked pastes on cold terminals yet short enough that users don't
// perceive the recovery as a hang.
//
// 日本語
// ペーストのアイドルタイムアウト: `paste-end`（`ESC[201~`）が届かず、ブラケットペーストモードから
// 抜けられなくなった状態から自動回復する。この安全策が無いと、ペースト終了マーカーが失われた時点で
// `isPaste = true` のままになり、以後のすべての打鍵（Ctrl+C を含む）が黙ってバッファに溜められ、
// 端末を強制終了するしか回復手段がなくなる。1000ms は、起動直後の遅い端末での分割された遅いペーストを
// カバーできる程度に長く、かつユーザーが回復処理を「固まった」と感じない程度に短い値。
export const PASTE_IDLE_TIMEOUT_MS = 1000;
export const SINGLE_QUOTE = "'";
export const DOUBLE_QUOTE = '"';

// Kitty keypad private-use keycodes (0xE000-0xE026)
// Reference: https://sw.kovidgoyal.net/kitty/keyboard-protocol/#functional-key-definitions
// Kitty プロトコルにおけるテンキー（keypad）の私用領域キーコード（0xE000-0xE026）
// 参考: https://sw.kovidgoyal.net/kitty/keyboard-protocol/#functional-key-definitions
// 【補足】ここは印字可能なテンキー（数字・演算子）→ 文字の対応表。
const KITTY_KEYPAD_PRINTABLE_KEYCODE_TO_CHAR: Record<number, string> = {
  57399: '0',
  57400: '1',
  57401: '2',
  57402: '3',
  57403: '4',
  57404: '5',
  57405: '6',
  57406: '7',
  57407: '8',
  57408: '9',
  57409: '.',
  57410: '/',
  57411: '*',
  57412: '-',
  57413: '+',
  // 57414 is keypad Enter - handled separately via CSI~ sequence
  // 57414 はテンキーの Enter。CSI~ シーケンスとして別途処理する
  57415: '=',
  57416: ',',
};

// 【補足】テンキー側の機能キー（NumLock オフ時の矢印や PageUp など）→ キー名の対応表。
const KITTY_KEYPAD_FUNCTIONAL_KEYCODE_TO_NAME: Record<number, string> = {
  57417: 'left',
  57418: 'right',
  57419: 'up',
  57420: 'down',
  57421: 'pageup',
  57422: 'pagedown',
  57423: 'home',
  57424: 'end',
  57425: 'insert',
  57426: 'delete',
};

// 【補足】アプリ全体で使うキーイベントの表現。Node の readline が返す keypress オブジェクトとほぼ同形。
// - name: 'return'、'up'、'a' などのキー名（ペーストでは '' や 'paste-start' 等）
// - ctrl / meta / shift: 修飾キー。meta は Alt/Option と、Kitty の Super（Cmd）も含む
// - paste: ブラケットペーストで届いた貼り付けテキストなら true（sequence に全文が入る）
// - sequence: 端末から届いた生の文字列
// - kittyProtocol: Kitty 形式（またはそれ相当の独自解析）で解釈されたイベントなら true
// - pasteImage / clipboardImageUnavailable: クリップボード画像の貼り付け要求とその可否
export interface Key {
  name: string;
  ctrl: boolean;
  meta: boolean;
  shift: boolean;
  paste: boolean;
  sequence: string;
  kittyProtocol?: boolean;
  pasteImage?: boolean;
  clipboardImageUnavailable?: boolean;
}

export type KeypressHandler = (key: Key) => void;
export type MouseHandler = (event: SgrMouseEvent) => void;

// 【補足】大きなペーストの受信中に UI へ進捗（受信済みバイト数）を表示するための状態。
export interface PasteProgress {
  active: boolean;
  receivedBytes: number;
}

// 【補足】Context が提供する値。購読の登録・解除はハンドラ関数そのもの（参照）をキーに行う
// （Java のリスナー登録 addListener/removeListener と同じ考え方）。
interface KeypressContextValue {
  subscribe: (handler: KeypressHandler) => void;
  unsubscribe: (handler: KeypressHandler) => void;
  subscribeMouse: (handler: MouseHandler) => void;
  unsubscribeMouse: (handler: MouseHandler) => void;
  pasteWorkaround: boolean;
  pasteProgress: PasteProgress;
}

const KeypressContext = createContext<KeypressContextValue | undefined>(
  undefined,
);
const debugLogger = createDebugLogger('KEYPRESS');

export function useKeypressContext() {
  const context = useContext(KeypressContext);
  if (!context) {
    throw new Error(
      'useKeypressContext must be used within a KeypressProvider',
    );
  }
  return context;
}

// 【補足】引数:
// - kittyProtocolEnabled: 起動時の検出（kittyProtocolDetector）で Kitty プロトコルが有効になったか
// - pasteWorkaround: true なら readline の前段に PassThrough ストリームを挟む「パススルーモード」で動く
// - config: テレメトリ（Kitty シーケンスのオーバーフロー記録）用
// - debugKeystrokeLogging: 設定 general.debugKeystrokeLogging。打鍵をデバッグログへ出す
// - initialCapturedInput: React 描画前に stdin から読み取って退避しておいた入力（起動直後の取りこぼし防止）
export function KeypressProvider({
  children,
  kittyProtocolEnabled,
  pasteWorkaround = false,
  config,
  debugKeystrokeLogging,
  initialCapturedInput,
}: {
  children?: React.ReactNode;
  kittyProtocolEnabled: boolean;
  pasteWorkaround?: boolean;
  config?: Config;
  debugKeystrokeLogging?: boolean;
  initialCapturedInput?: Buffer;
}) {
  const { stdin, setRawMode } = useStdin();
  // 【補足】購読者の集合は ref に置き、再レンダリングでも同じ Set を使い続ける（state にしないのは、
  // 購読の増減で Provider 配下全体が再レンダリングされるのを避けるため）。
  const subscribers = useRef<Set<KeypressHandler>>(new Set()).current;
  const mouseSubscribers = useRef<Set<MouseHandler>>(new Set()).current;
  const [pasteProgress, setPasteProgress] = useState<PasteProgress>({
    active: false,
    receivedBytes: 0,
  });

  const subscribe = useCallback(
    (handler: KeypressHandler) => {
      subscribers.add(handler);
    },
    [subscribers],
  );

  const unsubscribe = useCallback(
    (handler: KeypressHandler) => {
      subscribers.delete(handler);
    },
    [subscribers],
  );

  const subscribeMouse = useCallback(
    (handler: MouseHandler) => {
      mouseSubscribers.add(handler);
    },
    [mouseSubscribers],
  );

  const unsubscribeMouse = useCallback(
    (handler: MouseHandler) => {
      mouseSubscribers.delete(handler);
    },
    [mouseSubscribers],
  );

  // 【補足】以降の useEffect がこのファイルの本体。stdin のリスナー登録・各種パーサ・タイマーを
  // すべてこのクロージャ内のローカル変数で管理し、クリーンアップ関数で解除する。
  // 依存配列が変わる（例: kittyProtocolEnabled の変化）と、全体が作り直される。
  useEffect(() => {
    // 【補足】raw モード: 端末の行バッファリングとエコーを無効化し、1 打鍵ごとにバイトを受け取る。
    setRawMode(true);

    // Use pre-drained captured input passed from outside React.
    // Draining happens before render() so StrictMode's mount/cleanup/remount
    // always reads from the stable prop reference, not the (already empty) module buffer.
    // React の外から渡された、事前に吸い出し済みの入力を使う。
    // 吸い出しは render() より前に行われるため、StrictMode のマウント→クリーンアップ→再マウントでも、
    // （既に空になった）モジュール側のバッファではなく、常に安定した prop の参照から読める。
    const capturedInput = initialCapturedInput ?? Buffer.alloc(0);

    const keypressStream = new PassThrough();
    let usePassthrough = false;
    // Use passthrough mode when pasteWorkaround is enabled,
    // pasteWorkaround が有効ならパススルーモードを使う
    // 【補足】パススルーモード: stdin のデータを PassThrough ストリーム経由で readline に渡し、
    // ペーストマーカーの処理を readline の keypress レベル（下の状態機械）で行う。
    // 非パススルーモード（通常）: handleStdinData で生バイトの段階でマーカーを処理する。
    if (pasteWorkaround) {
      usePassthrough = true;
    }

    // Keypress-level bracketed-paste state machine. In the production
    // non-passthrough path, paste markers are intercepted at the raw stdin
    // level (handleStdinData) and never reach readline, so this machinery
    // only runs in passthrough mode (pasteWorkaround / Windows / Node < 20).
    // It is kept separate from the raw path; the two should eventually be
    // collapsed.
    // keypress レベルのブラケットペースト状態機械。本番の非パススルー経路では、ペーストマーカーは
    // 生の stdin レベル（handleStdinData）で横取りされ readline には届かないため、この仕組みは
    // パススルーモード（pasteWorkaround / Windows / Node < 20）でのみ動く。
    // 生バイト経路とは分けてあり、いずれは 2 つを統合すべきもの。
    let isPaste = false;
    let pasteChunks: string[] = [];
    // Set to true when paste mode is ended by something other than a
    // received paste-end event (idle timeout or Ctrl+C escape). The next
    // real paste-end event that arrives — if any — is then a stale echo
    // and must be swallowed instead of producing a spurious empty paste.
    // ペーストモードが、paste-end イベントの受信以外の理由（アイドルタイムアウトや Ctrl+C による脱出）で
    // 終了したときに true になる。その後に本物の paste-end イベントが届いた場合、それは古いエコーなので
    // 偽の空ペーストを生まないよう飲み込まなければならない。
    let pasteAlreadyFlushed = false;
    let pasteIdleTimeout: NodeJS.Timeout | null = null;
    let lastPasteChunkAt = 0;
    // 【補足】以下は各種の「組み立て途中」バッファとタイマー:
    // - kittySequenceBufferRef: 途中まで届いた Kitty/CSI シーケンス
    // - backslashTimeout / waitingForEnterAfterBackslash: 「\ の直後に Enter」を改行入力とみなす検出
    // - rawDataBuffer / rawFlushTimeout: 生バイト経路でのペーストマーカー検出用バッファ
    // - swallowingSgrMouse / sgrMouseBuffer / sgrMouseTimeout: readline に分解された SGR マウス列の再構成
    const kittySequenceBufferRef = { current: '' };
    let kittySequenceTimeout: NodeJS.Timeout | null = null;
    let backslashTimeout: NodeJS.Timeout | null = null;
    let waitingForEnterAfterBackslash = false;
    let rawDataBuffer = Buffer.alloc(0);
    let rawFlushTimeout: NodeJS.Timeout | null = null;
    let swallowingSgrMouse = false;
    let sgrMouseBuffer = '';
    let sgrMouseTimeout: NodeJS.Timeout | null = null;

    // Abandon any in-progress SGR mouse reassembly: clear the swallow flag, the
    // partial buffer, and the reassembly timeout. Shared by every branch that
    // bails out of mouse parsing (bracketed-paste takeover, ctrl+c, teardown).
    // 進行中の SGR マウス列の再構成を破棄する: 飲み込みフラグ、部分バッファ、再構成タイムアウトをクリアする。
    // マウス解析から抜けるすべての分岐（ブラケットペーストによる横取り、Ctrl+C、終了処理）で共用する。
    const resetSgrMouse = () => {
      swallowingSgrMouse = false;
      sgrMouseBuffer = '';
      if (sgrMouseTimeout) {
        clearTimeout(sgrMouseTimeout);
        sgrMouseTimeout = null;
      }
    };

    const updateKittyBuffer = (value: string) => {
      kittySequenceBufferRef.current = value;
    };

    const clearKittyTimeout = () => {
      if (kittySequenceTimeout) {
        clearTimeout(kittySequenceTimeout);
        kittySequenceTimeout = null;
      }
    };

    // 【補足】Kitty バッファに未完成のシーケンスが残ったまま KITTY_SEQUENCE_TIMEOUT_MS 経過したら、
    // 解析できる部分だけ救済して配信し、残りを捨てる（入力が詰まったままになるのを防ぐ）。
    const startKittyTimeout = () => {
      clearKittyTimeout();
      kittySequenceTimeout = setTimeout(() => {
        if (kittySequenceBufferRef.current) {
          // Before discarding, try to salvage any parseable sequences
          // that may have been missed (e.g., due to chunked input).
          // 破棄する前に、取りこぼした可能性のある解析可能なシーケンス
          // （例: 入力が分割されて届いた場合）を救済する。
          while (kittySequenceBufferRef.current) {
            const parsed = parseKittyPrefix(kittySequenceBufferRef.current);
            if (parsed) {
              kittySequenceBufferRef.current =
                kittySequenceBufferRef.current.slice(parsed.length);
              broadcast(parsed.key);
              continue;
            }
            const plain = parsePlainTextPrefix(kittySequenceBufferRef.current);
            if (plain) {
              kittySequenceBufferRef.current =
                kittySequenceBufferRef.current.slice(plain.length);
              broadcast(plain.key);
              continue;
            }
            break;
          }
          // Clear any remaining unparseable content
          // 残った解析不能な内容をクリアする
          if (kittySequenceBufferRef.current) {
            if (debugKeystrokeLogging) {
              debugLogger.debug(
                '[DEBUG] Kitty buffer timeout, clearing:',
                kittySequenceBufferRef.current,
              );
            }
            kittySequenceBufferRef.current = '';
          }
        }
      }, KITTY_SEQUENCE_TIMEOUT_MS);
    };

    const clearKittyBufferAndTimeout = () => {
      clearKittyTimeout();
      kittySequenceBufferRef.current = '';
    };

    const clearPasteIdleTimeout = () => {
      if (pasteIdleTimeout) {
        clearTimeout(pasteIdleTimeout);
        pasteIdleTimeout = null;
      }
    };

    // Force-flush a paste that has gone too long without its paste-end
    // marker. Rather than dropping whatever the user typed, broadcast the
    // buffered content as a regular paste event and reset state so the
    // next keystroke is handled normally.
    // paste-end マーカーが来ないまま長時間経ったペーストを強制的に吐き出す。ユーザーが入力した内容を
    // 捨てるのではなく、バッファ済みの内容を通常のペーストイベントとして配信し、状態をリセットして
    // 次の打鍵が普通に処理されるようにする。
    const forceFlushStuckPaste = () => {
      clearPasteIdleTimeout();
      // Nothing to recover from: not in paste mode AND no buffered content.
      // We still run when either condition is true — e.g. isPaste=true with
      // an empty buffer (need to clear the flag) or isPaste=false with stale
      // buffered content (e.g. after a race between Ctrl+C and the timer).
      // 回復すべきものが無い: ペーストモードでなく、かつバッファも空。
      // どちらか一方でも当てはまれば処理を続ける。例: isPaste=true でバッファが空（フラグを下ろす必要がある）、
      // あるいは isPaste=false で古いバッファ内容が残っている（例: Ctrl+C とタイマーの競合の後）。
      if (!isPaste && pasteChunks.length === 0) return;
      const buffered = pasteChunks.join('');
      isPaste = false;
      pasteChunks = [];
      pasteAlreadyFlushed = true;
      if (buffered.length > 0) {
        broadcast({
          name: '',
          ctrl: false,
          meta: false,
          shift: false,
          paste: true,
          sequence: buffered,
        });
      }
    };

    // Idle-timeout callback: flush only if the paste has actually been idle
    // for PASTE_IDLE_TIMEOUT_MS, otherwise reschedule for the remaining time.
    // With startPasteIdleTimeout (records the last chunk time, arms a single
    // timer) this detects a stuck paste ~1s after the last received character
    // WITHOUT a per-character clearTimeout/setTimeout pair — so a slow paste
    // (< 1000 chars delivered > 1s apart, e.g. high-latency SSH or tmux
    // rate-limiting) keeps pushing lastPasteChunkAt forward and the timer
    // reschedules instead of flushing partial content prematurely.
    // アイドルタイムアウトのコールバック: ペーストが本当に PASTE_IDLE_TIMEOUT_MS の間アイドルだった
    // 場合のみ吐き出し、そうでなければ残り時間で再スケジュールする。
    // startPasteIdleTimeout（最後のチャンク受信時刻を記録し、タイマーを 1 つだけ仕掛ける）と組み合わせることで、
    // 1 文字ごとに clearTimeout/setTimeout を繰り返すことなく、最後の文字の受信から約 1 秒で詰まったペーストを
    // 検出できる。そのため遅いペースト（1000 文字未満が 1 秒以上の間隔で届く。例: 高遅延の SSH や tmux の
    // 流量制限）では lastPasteChunkAt が前に進み続け、部分的な内容を早まって吐き出さずにタイマーが再設定される。
    const onPasteIdleTimeout = () => {
      const idleFor = Date.now() - lastPasteChunkAt;
      if (idleFor >= PASTE_IDLE_TIMEOUT_MS) {
        forceFlushStuckPaste();
      } else {
        pasteIdleTimeout = setTimeout(
          onPasteIdleTimeout,
          PASTE_IDLE_TIMEOUT_MS - idleFor,
        );
      }
    };

    const startPasteIdleTimeout = () => {
      lastPasteChunkAt = Date.now();
      if (pasteIdleTimeout) return;
      pasteIdleTimeout = setTimeout(onPasteIdleTimeout, PASTE_IDLE_TIMEOUT_MS);
    };

    // 【補足】印字可能な 1 文字から Key を作る。空白は 'space'、英字は小文字化した名前にする
    // （readline の命名規則に合わせ、キーバインド判定 keyMatchers で同じように扱えるようにするため）。
    const createPrintableKey = (char: string): Key => {
      const printableName =
        char === ' '
          ? 'space'
          : /^[A-Za-z]$/.test(char)
            ? char.toLowerCase()
            : char;

      return {
        name: printableName,
        ctrl: false,
        meta: false,
        shift: false,
        paste: false,
        sequence: char,
        kittyProtocol: true,
      };
    };

    // Parse a single complete kitty sequence from the start (prefix) of the
    // buffer and return both the Key and the number of characters consumed.
    // This lets us "peel off" one complete event when multiple sequences arrive
    // in a single chunk, preventing buffer overflow and fragmentation.
    // Parse a single complete kitty/parameterized/legacy sequence from the start
    // of the buffer and return both the parsed Key and the number of characters
    // consumed. This enables peel-and-continue parsing for batched input.
    // バッファの先頭（プレフィックス）から完全な Kitty シーケンスを 1 つだけ解析し、Key と消費した文字数の
    // 両方を返す。これにより、1 つのチャンクに複数のシーケンスが届いたときに完全なイベントを 1 つずつ
    // 「剥がす」ことができ、バッファのオーバーフローや断片化を防げる。
    // （上下 2 つのコメントは同趣旨: Kitty／パラメータ付き／レガシー形式のシーケンスを先頭から 1 つ解析し、
    // Key と消費文字数を返すことで、まとめて届いた入力を「剥がして続ける」方式で解析できる。）
    // 【補足】戻り値 null は「先頭が既知の完全なシーケンスではない」ことを示す（未完成か未知の形式）。
    const parseKittyPrefix = (
      buffer: string,
    ): { key: Key; length: number } | null => {
      // In older terminals ESC [ Z was used as Cursor Backward Tabulation (CBT)
      // In newer terminals the same functionality of key combination for moving
      // backward through focusable elements is Shift+Tab, hence we will
      // map ESC [ Z to Shift+Tab
      // 0) Reverse Tab (legacy): ESC [ Z
      //    Treat as Shift+Tab for UI purposes.
      //    Regex parts:
      //    ^     - start of buffer
      //    ESC [ - CSI introducer
      //    Z     - legacy reverse tab
      // 古い端末では ESC [ Z はカーソル後退タブ（CBT: Cursor Backward Tabulation）として使われていた。
      // 新しい端末では、フォーカス可能な要素を逆方向にたどる同等の操作は Shift+Tab なので、
      // ESC [ Z を Shift+Tab に対応付ける。
      // 0) 逆タブ（レガシー）: ESC [ Z
      //    UI 上は Shift+Tab として扱う。
      //    正規表現の各部:
      //    ^     - バッファの先頭
      //    ESC [ - CSI（Control Sequence Introducer）の開始
      //    Z     - レガシーな逆タブ
      const revTabLegacy = new RegExp(`^${ESC}\\[Z`);
      let m = buffer.match(revTabLegacy);
      if (m) {
        return {
          key: {
            name: 'tab',
            ctrl: false,
            meta: false,
            shift: true,
            paste: false,
            sequence: buffer.slice(0, m[0].length),
            kittyProtocol: true,
          },
          length: m[0].length,
        };
      }

      // 1) Reverse Tab (parameterized): ESC [ 1 ; <mods> Z
      //    Parameterized reverse Tab: ESC [ 1 ; <mods> Z
      // 1) 逆タブ（パラメータ付き）: ESC [ 1 ; <修飾キー> Z
      // 【補足】<mods> は「1 + 修飾ビット」（Shift=1, Alt=2, Ctrl=4, Super=8）。イベント種別付きの
      // 大きな値なら KITTY_MODIFIER_EVENT_TYPES_OFFSET を引いて正規化する。
      const revTabParam = new RegExp(`^${ESC}\\[1;(\\d+)Z`);
      m = buffer.match(revTabParam);
      if (m) {
        let mods = parseInt(m[1], 10);
        if (mods >= KITTY_MODIFIER_EVENT_TYPES_OFFSET) {
          mods -= KITTY_MODIFIER_EVENT_TYPES_OFFSET;
        }
        const bits = mods - KITTY_MODIFIER_BASE;
        // Fold the Super (Command) bit into `alt` so it surfaces as `meta`,
        // matching the CSI-u path.
        // Super（Command）ビットを `alt` に畳み込み、`meta` として表に出す（CSI-u 経路と揃える）。
        const alt =
          (bits & MODIFIER_ALT_BIT) === MODIFIER_ALT_BIT ||
          (bits & MODIFIER_SUPER_BIT) === MODIFIER_SUPER_BIT;
        const ctrl = (bits & MODIFIER_CTRL_BIT) === MODIFIER_CTRL_BIT;
        return {
          key: {
            name: 'tab',
            ctrl,
            meta: alt,
            // Reverse tab implies Shift behavior; force shift regardless of mods
            // 逆タブは Shift の挙動を意味するので、修飾キーにかかわらず shift を強制する
            shift: true,
            paste: false,
            sequence: buffer.slice(0, m[0].length),
            kittyProtocol: true,
          },
          length: m[0].length,
        };
      }

      // 2) Parameterized functional: ESC [ 1 ; <mods> (A|B|C|D|H|F|P|Q|R|S)
      // 2) Parameterized functional: ESC [ 1 ; <mods> (A|B|C|D|H|F|P|Q|R|S)
      //    Arrows, Home/End, F1–F4 with modifiers encoded in <mods>.
      // 2) パラメータ付き機能キー: ESC [ 1 ; <修飾キー> (A|B|C|D|H|F|P|Q|R|S)
      //    修飾キーが <mods> にエンコードされた矢印キー、Home/End、F1〜F4。
      const arrowPrefix = new RegExp(`^${ESC}\\[1;(\\d+)([ABCDHFPQSR])`);
      m = buffer.match(arrowPrefix);
      if (m) {
        let mods = parseInt(m[1], 10);
        if (mods >= KITTY_MODIFIER_EVENT_TYPES_OFFSET) {
          mods -= KITTY_MODIFIER_EVENT_TYPES_OFFSET;
        }
        const bits = mods - KITTY_MODIFIER_BASE;
        const shift = (bits & MODIFIER_SHIFT_BIT) === MODIFIER_SHIFT_BIT;
        // Fold the Super (Command) bit into `alt` so it surfaces as `meta`,
        // matching the CSI-u path above.
        // Super（Command）ビットを `alt` に畳み込み、`meta` として表に出す（上の CSI-u 経路と揃える）。
        // 【注意: 実装との差異】「上の CSI-u 経路」とあるが、CSI-u の解析（3)）は実際にはこの下にある。
        const alt =
          (bits & MODIFIER_ALT_BIT) === MODIFIER_ALT_BIT ||
          (bits & MODIFIER_SUPER_BIT) === MODIFIER_SUPER_BIT;
        const ctrl = (bits & MODIFIER_CTRL_BIT) === MODIFIER_CTRL_BIT;
        const sym = m[2];
        const symbolToName: { [k: string]: string } = {
          A: 'up',
          B: 'down',
          C: 'right',
          D: 'left',
          H: 'home',
          F: 'end',
          P: 'f1',
          Q: 'f2',
          R: 'f3',
          S: 'f4',
        };
        const name = symbolToName[sym] || '';
        if (!name) return null;
        return {
          key: {
            name,
            ctrl,
            meta: alt,
            shift,
            paste: false,
            sequence: buffer.slice(0, m[0].length),
            kittyProtocol: true,
          },
          length: m[0].length,
        };
      }

      // 3) CSI-u form: ESC [ <code>[:<shifted>][:<base>] ; <mods>[:<event>] [; <text>] (u|~)
      // 3) CSI-u and tilde-coded functional keys with optional kitty extensions:
      //    Full kitty format: ESC [ code:shifted:base ; mods:event ; text u
      //    'u' terminator: Kitty CSI-u; '~' terminator: tilde-coded function keys.
      //    The colon-separated fields (shifted key, base key, event type, text)
      //    are optional extensions that some terminals send.
      // 3) CSI-u 形式: ESC [ <code>[:<shifted>][:<base>] ; <mods>[:<event>] [; <text>] (u|~)
      // 3) CSI-u およびチルダ符号化の機能キー（Kitty 拡張は任意）:
      //    Kitty の完全形式: ESC [ code:shifted:base ; mods:event ; text u
      //    終端 'u': Kitty の CSI-u。終端 '~': チルダ符号化の機能キー。
      //    コロン区切りのフィールド（Shift 後のキー、基本キー、イベント種別、テキスト）は、
      //    一部の端末が送ってくる任意の拡張。
      // 【補足】正規表現のキャプチャ: m[1]=キーコード、m[2]=修飾キー、m[3]=第 3 パラメータ、m[4]=終端文字。
      const csiUPrefix = new RegExp(
        `^${ESC}\\[(\\d+)(?::\\d+)*(?:;(\\d+)(?::\\d+)*)?(?:;(\\d+))?([u~])`,
      );
      m = buffer.match(csiUPrefix);
      if (m) {
        let keyCode = parseInt(m[1], 10);
        let modifiers = m[2] ? parseInt(m[2], 10) : KITTY_MODIFIER_BASE;
        if (modifiers >= KITTY_MODIFIER_EVENT_TYPES_OFFSET) {
          modifiers -= KITTY_MODIFIER_EVENT_TYPES_OFFSET;
        }
        const modifierBits = modifiers - KITTY_MODIFIER_BASE;
        const shift =
          (modifierBits & MODIFIER_SHIFT_BIT) === MODIFIER_SHIFT_BIT;
        // The rest of the codebase models the macOS Command / Windows Super key
        // as `meta` (see keyMatchers, where a binding's `command` maps to
        // key.meta), so fold the Kitty Super bit into `alt` — which feeds the
        // emitted `meta` flag — instead of dropping it. Otherwise a Super-only
        // combo such as Cmd+C parses as a bare printable key and the character
        // leaks into text input (the terminal performs the copy itself).
        // コードベースの他の部分は macOS の Command / Windows の Super キーを `meta` として扱う
        // （keyMatchers 参照。バインディングの `command` は key.meta に対応する）。そのため Kitty の Super ビットを
        // 捨てずに `alt`（出力される `meta` フラグの元）へ畳み込む。そうしないと Cmd+C のような Super のみの
        // 組み合わせが修飾なしの印字可能キーとして解析され、その文字がテキスト入力に漏れてしまう
        // （コピー自体は端末が行う）。
        const alt =
          (modifierBits & MODIFIER_ALT_BIT) === MODIFIER_ALT_BIT ||
          (modifierBits & MODIFIER_SUPER_BIT) === MODIFIER_SUPER_BIT;
        const ctrl = (modifierBits & MODIFIER_CTRL_BIT) === MODIFIER_CTRL_BIT;
        const terminator = m[4];

        // xterm "modifyOtherKeys" (formatOtherKeys=0): ESC [ 27 ; <mods> ; <key> ~
        // Here the leading 27 is a fixed marker, not the key — the real key code
        // is the third parameter. Terminals such as Ghostty emit this form for
        // modified keys (e.g. Shift+Enter → ESC [ 27 ; 2 ; 13 ~) when the Kitty
        // protocol is not active, so decode the third parameter as the key code
        // rather than mistaking the marker 27 for Escape.
        // xterm の "modifyOtherKeys"（formatOtherKeys=0）: ESC [ 27 ; <修飾キー> ; <キー> ~
        // ここで先頭の 27 は固定のマーカーでキーではなく、本当のキーコードは第 3 パラメータ。
        // Ghostty などの端末は、Kitty プロトコルが無効なときに修飾付きのキーをこの形式で送る
        // （例: Shift+Enter → ESC [ 27 ; 2 ; 13 ~）。そこでマーカーの 27 を Escape と誤認せず、
        // 第 3 パラメータをキーコードとして解釈する。
        if (keyCode === CHAR_CODE_ESC && terminator === '~' && m[3]) {
          keyCode = parseInt(m[3], 10);
        }

        // Tilde-coded functional keys (Delete, Insert, PageUp/Down, Home/End)
        // チルダ符号化の機能キー（Delete、Insert、PageUp/Down、Home/End）
        if (terminator === '~') {
          let name: string | null = null;
          switch (keyCode) {
            case 1:
              name = 'home';
              break;
            case 2:
              name = 'insert';
              break;
            case 3:
              name = 'delete';
              break;
            case 4:
              name = 'end';
              break;
            case 5:
              name = 'pageup';
              break;
            case 6:
              name = 'pagedown';
              break;
            default:
              break;
          }
          if (name) {
            return {
              key: {
                name,
                ctrl,
                meta: alt,
                shift,
                paste: false,
                sequence: buffer.slice(0, m[0].length),
                kittyProtocol: true,
              },
              length: m[0].length,
            };
          }
        }

        // 【補足】Kitty が CSI-u で送る特殊キー（Esc、Tab、Backspace、Enter、テンキー Enter）の対応表。
        // `{ [key: number]: string }` はインデックスシグネチャ（Java の Map<Integer, String> 的なオブジェクト型）。
        const kittyKeyCodeToName: { [key: number]: string } = {
          [CHAR_CODE_ESC]: 'escape',
          [KITTY_KEYCODE_TAB]: 'tab',
          [KITTY_KEYCODE_BACKSPACE]: 'backspace',
          [KITTY_KEYCODE_ENTER]: 'return',
          [KITTY_KEYCODE_NUMPAD_ENTER]: 'return',
        };

        const name = kittyKeyCodeToName[keyCode];
        if (name) {
          return {
            key: {
              name,
              ctrl,
              meta: alt,
              shift,
              paste: false,
              sequence: buffer.slice(0, m[0].length),
              kittyProtocol: true,
            },
            length: m[0].length,
          };
        }

        // 【補足】Ctrl なしのテンキー印字文字は、通常の文字入力として扱う（sequence も文字そのものにする）。
        if (!ctrl) {
          const keypadChar = KITTY_KEYPAD_PRINTABLE_KEYCODE_TO_CHAR[keyCode];
          if (keypadChar) {
            return {
              key: {
                name: keypadChar,
                ctrl: false,
                meta: alt,
                shift,
                paste: false,
                sequence: keypadChar,
                kittyProtocol: true,
              },
              length: m[0].length,
            };
          }
        }

        const keypadName = KITTY_KEYPAD_FUNCTIONAL_KEYCODE_TO_NAME[keyCode];
        if (keypadName) {
          return {
            key: {
              name: keypadName,
              ctrl,
              meta: alt,
              shift,
              paste: false,
              sequence: buffer.slice(0, m[0].length),
              kittyProtocol: true,
            },
            length: m[0].length,
          };
        }

        // Printable CSI-u keys (including space) should behave like regular
        // character input so downstream text inputs receive the literal char.
        // Kitty uses the Unicode private use area for some functional keys
        // such as keypad events, so exclude that range from generic printable
        // conversion and handle mapped keys explicitly above.
        // 印字可能な CSI-u キー（スペースを含む）は、通常の文字入力と同じように振る舞わせ、
        // 下流のテキスト入力がその文字自体を受け取れるようにする。Kitty はテンキーイベントなど一部の
        // 機能キーに Unicode の私用領域（PUA）を使うため、その範囲は汎用の印字可能変換から除外し、
        // 対応付け済みのキーは上で明示的に処理する。
        // 【補足】127 は DEL（Backspace 相当）なので除外。0x10ffff は Unicode の最大コードポイント。
        if (
          terminator === 'u' &&
          !ctrl &&
          keyCode >= 32 &&
          keyCode !== 127 &&
          keyCode <= 0x10ffff &&
          !(keyCode >= 0xe000 && keyCode <= 0xf8ff)
        ) {
          return {
            key: {
              ...createPrintableKey(String.fromCodePoint(keyCode)),
              meta: alt,
              shift,
            },
            length: m[0].length,
          };
        }

        // Ctrl+letters
        // Ctrl+英字（a〜z）の組み合わせを処理する
        if (
          ctrl &&
          keyCode >= 'a'.charCodeAt(0) &&
          keyCode <= 'z'.charCodeAt(0)
        ) {
          const letter = String.fromCharCode(keyCode);
          return {
            key: {
              name: letter,
              ctrl: true,
              meta: alt,
              shift,
              paste: false,
              sequence: buffer.slice(0, m[0].length),
              kittyProtocol: true,
            },
            length: m[0].length,
          };
        }
      }

      // 4) Legacy function keys (no parameters): ESC [ (A|B|C|D|H|F)
      //    Arrows + Home/End without modifiers.
      // 4) レガシーな機能キー（パラメータなし）: ESC [ (A|B|C|D|H|F)
      //    修飾キーなしの矢印キーと Home/End。
      // 【補足】`nameMap[sym]!` の `!` は非 null アサーション。正規表現で A-F に限定済みなので必ず存在する。
      const legacyFuncKey = new RegExp(`^${ESC}\\[([ABCDHF])`);
      m = buffer.match(legacyFuncKey);
      if (m) {
        const sym = m[1];
        const nameMap: { [key: string]: string } = {
          A: 'up',
          B: 'down',
          C: 'right',
          D: 'left',
          H: 'home',
          F: 'end',
        };
        const name = nameMap[sym]!;
        return {
          key: {
            name,
            ctrl: false,
            meta: false,
            shift: false,
            paste: false,
            sequence: buffer.slice(0, m[0].length),
            kittyProtocol: true,
          },
          length: m[0].length,
        };
      }

      return null;
    };

    // 【補足】バッファ先頭の CSI シーケンス（ESC [ ...）の長さを ECMA-48 の規則で判定する。
    // 戻り値: 完成していればその長さ / 0 = CSI として不正な文字が出現した / null = CSI でない、またはまだ未完成。
    // 0x40〜0x7E が終端バイト（final byte）、0x20〜0x3F がパラメータ・中間バイト。
    const getCompleteCsiSequenceLength = (buffer: string): number | null => {
      if (!buffer.startsWith(`${ESC}[`)) {
        return null;
      }

      for (let i = 2; i < buffer.length; i++) {
        const code = buffer.charCodeAt(i);
        if (code >= 0x40 && code <= 0x7e) {
          return i + 1;
        }
        if (code < 0x20 || code > 0x3f) {
          return 0;
        }
      }

      return null;
    };

    // 【補足】ESC で始まらないバッファの先頭 1 文字を印字可能キーとして取り出す。
    // Array.from(buffer) はコードポイント単位で分割するので、サロゲートペア（絵文字など）も 1 文字として扱える
    // （そのため length は 2 になりうる）。
    const parsePlainTextPrefix = (
      buffer: string,
    ): { key: Key; length: number } | null => {
      if (!buffer || buffer.startsWith(ESC)) {
        return null;
      }

      const [char] = Array.from(buffer);
      if (!char) {
        return null;
      }

      return {
        key: createPrintableKey(char),
        length: char.length,
      };
    };

    const broadcast = (key: Key) => {
      // Mark interaction so background housekeeping can defer work when the
      // user is actively typing. Pre-filters above (DA1/DA2/Kitty queries,
      // FOCUS_IN/OUT) early-return before reaching broadcast, so terminal
      // protocol noise does not count as user activity.
      // ユーザーが入力中であることを記録し、バックグラウンドの後片付け処理が作業を後回しにできるようにする。
      // 上流の事前フィルタ（DA1/DA2/Kitty の問い合わせ応答、FOCUS_IN/OUT）は broadcast に到達する前に
      // return するので、端末プロトコル由来のノイズはユーザー操作として数えられない。
      // 【補足】購読者は登録順に同期的に呼ばれる。
      noteInteraction();
      for (const handler of subscribers) {
        handler(key);
      }
    };

    // Matches terminal query responses (DA1, DA2, Kitty protocol query)
    // that may arrive late from startup detection in kittyProtocolDetector.
    // These are never valid user input.
    // 端末の問い合わせ応答（DA1、DA2、Kitty プロトコルの問い合わせ）にマッチする。これらは
    // kittyProtocolDetector による起動時の検出から遅れて届くことがあり、決して有効なユーザー入力ではない。
    // eslint-disable-next-line no-control-regex
    const TERMINAL_RESPONSE_RE = /^\x1b\[[?>][\d;]*[uc]$/;

    // 【補足】readline の 'keypress' イベントのハンドラ。ここから先が、readline が解析した 1 キーごとに
    // 順に適用されるフィルタ／変換の連鎖（端末応答の除外 → フォーカス通知の除外 → SGR マウス再構成 →
    // ペースト → Kitty バッファ → 各種の特殊キー処理 → broadcast）。
    const handleKeypress = async (_: unknown, key: Key) => {
      if (TERMINAL_RESPONSE_RE.test(key.sequence)) {
        return;
      }
      if (key.sequence === FOCUS_IN || key.sequence === FOCUS_OUT) {
        return;
      }

      // SGR mouse sequences (\x1b[<...M or \x1b[<...m): readline's CSI
      // parser treats `<` as a final byte, splitting the sequence into
      // \x1b[< followed by individual character events. We buffer the
      // fragments, reconstruct the full sequence, parse it, and forward
      // to registered mouse handlers.
      //
      // While a bracketed paste is in progress, never reconstruct or dispatch
      // SGR mouse events: pasted content can embed `\x1b[<0;col;rowM`, and
      // delivering that as a real click would let a paste choose dialog
      // options or move the cursor. Let those bytes fall through to the paste
      // buffer instead, and discard any half-built mouse fragment.
      //
      // 日本語
      // SGR マウスシーケンス（\x1b[<...M または \x1b[<...m）: readline の CSI パーサは `<` を終端バイトとして
      // 扱うため、シーケンスが \x1b[< と個々の文字イベントに分割されてしまう。そこで断片をバッファに溜め、
      // 完全なシーケンスを再構成して解析し、登録済みのマウスハンドラへ転送する。
      //
      // ブラケットペースト中は、SGR マウスイベントの再構成・配信を決して行わない。貼り付け内容には
      // `\x1b[<0;col;rowM` が埋め込まれていることがあり、それを本物のクリックとして配信すると、
      // ペーストがダイアログの選択肢を選んだりカーソルを動かしたりできてしまう。そうしたバイトは
      // ペーストバッファへ流し、組み立て途中のマウス断片は破棄する。
      if (isPaste) {
        // resetSgrMouse() is idempotent (a no-op when nothing is in flight),
        // so call it unconditionally — matching the other reset call sites.
        // resetSgrMouse() は冪等（進行中のものが無ければ何もしない）なので、
        // 他のリセット呼び出し箇所と同様に無条件で呼ぶ。
        resetSgrMouse();
      } else if (swallowingSgrMouse) {
        if (key.ctrl && key.name === 'c') {
          resetSgrMouse();
        } else if (key.name === 'paste-start') {
          // Bracketed paste takes priority over a half-built SGR mouse
          // fragment. If a paste begins mid-reassembly (e.g. a mouse-move
          // `\x1b[<…` arrived without its terminating `M`, then paste-start),
          // we must NOT swallow paste-start into sgrMouseBuffer — doing so
          // would skip the paste-start handler below, leave `isPaste` false,
          // and let an SGR sequence embedded in the pasted content be
          // reconstructed into a real click. Discard the fragment and fall
          // through so the paste-start handler sets `isPaste = true`.
          // ブラケットペーストは、組み立て途中の SGR マウス断片より優先される。再構成の途中でペーストが
          // 始まった場合（例: 終端の `M` を伴わずにマウス移動の `\x1b[<…` が届き、その後に paste-start）、
          // paste-start を sgrMouseBuffer に飲み込んではならない。そうすると下の paste-start ハンドラが
          // スキップされ、`isPaste` が false のままになり、貼り付け内容に埋め込まれた SGR シーケンスが
          // 本物のクリックとして再構成されてしまう。断片を破棄して処理を続け、paste-start ハンドラに
          // `isPaste = true` を設定させる。
          resetSgrMouse();
        } else {
          sgrMouseBuffer += key.sequence;
          if (key.name === 'm' || key.sequence === 'M') {
            swallowingSgrMouse = false;
            if (sgrMouseTimeout) {
              clearTimeout(sgrMouseTimeout);
              sgrMouseTimeout = null;
            }
            const parsed = parseSGRMouseEvent(sgrMouseBuffer);
            if (parsed) {
              for (const handler of mouseSubscribers) {
                handler(parsed.event);
              }
            }
            sgrMouseBuffer = '';
          } else if (sgrMouseBuffer.length >= MAX_SGR_MOUSE_SEQUENCE_LENGTH) {
            // A malformed `\x1b[<` (e.g. from subprocess output) without a
            // terminator would otherwise swallow every subsequent keystroke
            // until the 200ms timeout fires. Mirror the 50-byte cap in
            // isIncompleteMouseSequence: bail out early so the next keystroke
            // is handled normally instead of being buffered and discarded.
            // 終端を持たない不正な `\x1b[<`（例: サブプロセスの出力に由来するもの）があると、200ms の
            // タイムアウトが発火するまで後続の打鍵がすべて飲み込まれてしまう。isIncompleteMouseSequence の
            // 50 バイト上限と揃え、早めに抜けることで、次の打鍵がバッファされて捨てられるのではなく
            // 普通に処理されるようにする。
            resetSgrMouse();
          }
          return;
        }
      }
      // 【補足】readline が切り出した `ESC [ <` を受け取ったら SGR マウス列の開始とみなし、
      // 以降の文字を終端（M/m）まで飲み込むモードに入る。タイムアウトで中途半端な状態は自動解除される。
      if (!isPaste && key.sequence === `${ESC}[<`) {
        swallowingSgrMouse = true;
        sgrMouseBuffer = `${ESC}[<`;
        if (sgrMouseTimeout) {
          clearTimeout(sgrMouseTimeout);
        }
        sgrMouseTimeout = setTimeout(() => {
          swallowingSgrMouse = false;
          sgrMouseBuffer = '';
          sgrMouseTimeout = null;
        }, KITTY_SEQUENCE_TIMEOUT_MS);
        return;
      }

      // Ctrl+C is an always-available escape hatch. It MUST be processed
      // before the `isPaste` branch below, otherwise a stuck paste mode
      // (paste-start without paste-end) silently buffers every key —
      // including Ctrl+C itself — and the user has no way to recover
      // without killing the terminal.
      // Ctrl+C は常に使える非常口。下の `isPaste` 分岐より前に処理しなければならない。さもないと、
      // 詰まったペーストモード（paste-start の後に paste-end が来ない）がすべてのキー（Ctrl+C 自身を含む）を
      // 黙ってバッファに溜めてしまい、ユーザーは端末を強制終了する以外に回復手段がなくなる。
      // 【補足】`ESC + KITTY_CTRL_C` は Kitty 形式で届いた Ctrl+C。readline 形式の Key に正規化して配信する。
      const isCtrlCKey =
        (key.ctrl && key.name === 'c') ||
        key.sequence === `${ESC}${KITTY_CTRL_C}`;
      if (isCtrlCKey) {
        if (isPaste || pasteChunks.length > 0) {
          isPaste = false;
          pasteChunks = [];
          pasteAlreadyFlushed = true;
          clearPasteIdleTimeout();
        }
        if (kittySequenceBufferRef.current && debugKeystrokeLogging) {
          debugLogger.debug(
            '[DEBUG] Kitty buffer cleared on Ctrl+C:',
            kittySequenceBufferRef.current,
          );
        }
        clearKittyBufferAndTimeout();
        if (key.sequence === `${ESC}${KITTY_CTRL_C}`) {
          broadcast({
            name: 'c',
            ctrl: true,
            meta: false,
            shift: false,
            paste: false,
            sequence: key.sequence,
            kittyProtocol: true,
          });
        } else {
          broadcast(key);
        }
        return;
      }

      // 【補足】以下はパススルーモードでのペースト状態機械（paste-start / paste-end は readline が
      // ブラケットペーストのマーカーを認識して生成するキー名）。
      if (key.name === 'paste-start') {
        isPaste = true;
        pasteAlreadyFlushed = false;
        startPasteIdleTimeout();
        return;
      }
      if (key.name === 'paste-end') {
        clearPasteIdleTimeout();
        // A stale paste-end may arrive after we force-flushed the paste
        // via the idle timeout or Ctrl+C escape — swallow it so we don't
        // broadcast a spurious empty/image paste event.
        // アイドルタイムアウトや Ctrl+C による脱出でペーストを強制的に吐き出した後に、古い paste-end が
        // 届くことがある。偽の空ペースト／画像ペーストイベントを配信しないよう飲み込む。
        if (pasteAlreadyFlushed) {
          // Reset for the next paste cycle.
          // 次のペーストのためにリセットする。
          pasteAlreadyFlushed = false;
          isPaste = false;
          pasteChunks = [];
          return;
        }
        isPaste = false;
        const buffered = pasteChunks.join('');
        pasteChunks = [];
        if (buffered.length > 0) {
          broadcast({
            name: '',
            ctrl: false,
            meta: false,
            shift: false,
            paste: true,
            sequence: buffered,
          });
        } else {
          // 【補足】空のペースト = テキスト以外（画像など）を貼り付けた可能性がある。クリップボードに画像が
          // あるかを非同期に確認し（clipboardUtils.ts。OS のコマンドを呼ぶ）、pasteImage フラグ付きで配信する。
          // 確認手段が使えない環境ではコールバックで clipboardImageUnavailable が立つ。
          // このため handleKeypress は async 関数になっている。
          let clipboardImageUnavailable = false;
          const hasImage = await clipboardHasImage(() => {
            clipboardImageUnavailable = true;
          });
          broadcast({
            name: '',
            ctrl: false,
            meta: false,
            shift: false,
            paste: true,
            pasteImage: hasImage,
            clipboardImageUnavailable,
            sequence: buffered,
          });
        }
        return;
      }

      if (isPaste) {
        pasteChunks.push(key.sequence);
        // Record the chunk time on every character so the idle timer stays
        // armed ~1s past the latest character. startPasteIdleTimeout arms a
        // single timer (rescheduled by onPasteIdleTimeout based on actual idle
        // time), so this is a cheap timestamp write — no per-character
        // clearTimeout/setTimeout — yet a slow paste is never flushed early.
        // 文字ごとにチャンク時刻を記録し、アイドルタイマーが最新の文字から約 1 秒後まで有効であり続けるようにする。
        // startPasteIdleTimeout はタイマーを 1 つだけ仕掛ける（実際のアイドル時間に基づいて onPasteIdleTimeout が
        // 再スケジュールする）ので、これは安価なタイムスタンプ書き込みにすぎない。文字ごとの
        // clearTimeout/setTimeout は発生せず、それでいて遅いペーストが早まって吐き出されることもない。
        startPasteIdleTimeout();
        return;
      }

      // Note: We no longer treat quotes specially for drag-and-drop detection.
      // Modern terminals use bracketed paste mode (PASTE_MODE_PREFIX) for file drops,
      // which is handled above. This prevents input lag on quote keystrokes.
      // 注: ドラッグ&ドロップ検出のために引用符を特別扱いすることはもうしない。
      // 最近の端末はファイルのドロップにブラケットペーストモード（PASTE_MODE_PREFIX）を使い、
      // それは上で処理済み。これにより引用符の打鍵時の入力遅延を防いでいる。
      // 【補足】そのため冒頭で export している DRAG_COMPLETION_TIMEOUT_MS / SINGLE_QUOTE / DOUBLE_QUOTE は
      // このファイル内では使われておらず、KeypressContext.test.tsx からのみ参照されている。

      // 【補足】「\ を入力した直後（BACKSLASH_ENTER_DETECTION_WINDOW_MS = 5ms 以内）に Enter」が届いた場合、
      // Shift+Enter（送信せず改行）として扱う。Shift+Enter を区別して送れない端末向けに、端末側の設定で
      // Shift+Enter を「\ + Enter」に割り当てる運用を想定した仕組み【推測】。
      // 5ms 以内に Enter が来なければ、\ は普通の文字として遅れて配信される。

      if (key.name === 'return' && waitingForEnterAfterBackslash) {
        if (backslashTimeout) {
          clearTimeout(backslashTimeout);
          backslashTimeout = null;
        }
        waitingForEnterAfterBackslash = false;
        broadcast({
          ...key,
          shift: true,
          sequence: '\r', // Corrected escaping for newline （改行のエスケープを修正済み）
        });
        return;
      }

      if (key.sequence === '\\' && !key.name) {
        // Corrected escaping for backslash
        // バックスラッシュのエスケープを修正済み
        waitingForEnterAfterBackslash = true;
        backslashTimeout = setTimeout(() => {
          waitingForEnterAfterBackslash = false;
          backslashTimeout = null;
          broadcast(key);
        }, BACKSLASH_ENTER_DETECTION_WINDOW_MS);
        return;
      }

      // 【補足】\ の後に Enter 以外が来た: 保留していた \ を先に配信してから、今のキーの処理を続ける。
      if (waitingForEnterAfterBackslash && key.name !== 'return') {
        if (backslashTimeout) {
          clearTimeout(backslashTimeout);
          backslashTimeout = null;
        }
        waitingForEnterAfterBackslash = false;
        broadcast({
          name: '',
          sequence: '\\',
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
        });
      }

      if (['up', 'down', 'left', 'right'].includes(key.name)) {
        broadcast(key);
        return;
      }

      // Ctrl+C is handled earlier, above the paste-state branches, so
      // that it remains an escape hatch even when paste mode is stuck.
      // Ctrl+C はペースト状態の分岐より上で先に処理しているので、ペーストモードが詰まっても非常口として機能し続ける。

      // Reassemble xterm modifyOtherKeys sequences (ESC [ 27 ; … ~) even when
      // the Kitty protocol was not negotiated. readline shreds them into a
      // partial CSI event plus stray digit/`~` keypresses, so without buffering
      // the tail (e.g. "13~") leaks as literal input. Terminals like Ghostty
      // emit this form for Shift/Ctrl/Alt+Enter by default, and parseKittyPrefix
      // decodes it. Only the 27-marker prefix opts in, so ordinary keys that
      // readline already parses cleanly are left untouched.
      // Kitty プロトコルがネゴシエートされていなくても、xterm の modifyOtherKeys シーケンス（ESC [ 27 ; … ~）を
      // 再構成する。readline はこれを不完全な CSI イベントと、ばらばらの数字や `~` のキー入力に分解してしまうため、
      // 残りの部分（例: "13~"）をバッファしないと文字としてそのまま入力に漏れる。Ghostty のような端末は
      // Shift/Ctrl/Alt+Enter に既定でこの形式を使い、parseKittyPrefix がそれを解読する。27 マーカーで始まる
      // ものだけを対象にするので、readline が既にきれいに解析できる通常のキーには手を付けない。
      const isModifyOtherKeysSequence =
        key.sequence?.startsWith(`${ESC}[27`) ?? false;

      // 【補足】Kitty バッファリングの対象: Kitty が有効、または既にバッファに途中のシーケンスがある、
      // または modifyOtherKeys 形式。ペーストやフォーカス通知のマーカーはバッファに入れない。
      if (
        kittyProtocolEnabled ||
        kittySequenceBufferRef.current ||
        isModifyOtherKeysSequence
      ) {
        if (
          kittySequenceBufferRef.current ||
          (key.sequence.startsWith(`${ESC}[`) &&
            !key.sequence.startsWith(PASTE_MODE_PREFIX) &&
            !key.sequence.startsWith(PASTE_MODE_SUFFIX) &&
            !key.sequence.startsWith(FOCUS_IN) &&
            !key.sequence.startsWith(FOCUS_OUT))
        ) {
          updateKittyBuffer(kittySequenceBufferRef.current + key.sequence);
          startKittyTimeout();

          if (debugKeystrokeLogging) {
            debugLogger.debug(
              '[DEBUG] Kitty buffer accumulating:',
              kittySequenceBufferRef.current,
            );
          }

          // Try to peel off as many complete sequences as are available at the
          // start of the buffer. This handles batched inputs cleanly. If the
          // prefix is incomplete or invalid, skip to the next CSI introducer
          // (ESC[) so that a following valid sequence can still be parsed.
          // バッファの先頭から、完成しているシーケンスをできるだけ多く剥がし取る。これでまとめて届いた入力を
          // きれいに処理できる。先頭が未完成または不正な場合は、次の CSI 開始（ESC[）まで読み飛ばし、
          // 後続の正しいシーケンスを引き続き解析できるようにする。
          // 【補足】ループ内の試行順: (a) 既知のキーとして解析 → (b) 未対応だが完成した CSI は捨てる →
          // (c) ESC で始まらない普通の文字を救済 → (d) 次の ESC[ まで読み飛ばす → どれも無理なら待機。
          let bufferedInputHandled = false;
          while (kittySequenceBufferRef.current) {
            const parsed = parseKittyPrefix(kittySequenceBufferRef.current);
            if (parsed) {
              if (debugKeystrokeLogging) {
                const parsedSequence = kittySequenceBufferRef.current.slice(
                  0,
                  parsed.length,
                );
                if (kittySequenceBufferRef.current.length > parsed.length) {
                  debugLogger.debug(
                    '[DEBUG] Kitty sequence parsed successfully (prefix):',
                    parsedSequence,
                  );
                } else {
                  debugLogger.debug(
                    '[DEBUG] Kitty sequence parsed successfully:',
                    parsedSequence,
                  );
                }
              }
              // Consume the parsed prefix and broadcast it.
              // 解析できたプレフィックスを消費して配信する。
              updateKittyBuffer(
                kittySequenceBufferRef.current.slice(parsed.length),
              );
              if (!kittySequenceBufferRef.current) {
                clearKittyTimeout();
              }
              broadcast(parsed.key);
              bufferedInputHandled = true;
              continue;
            }

            const completeUnsupportedCsiLength = getCompleteCsiSequenceLength(
              kittySequenceBufferRef.current,
            );
            if (completeUnsupportedCsiLength) {
              if (debugKeystrokeLogging) {
                debugLogger.debug(
                  '[DEBUG] Dropping unsupported complete CSI sequence:',
                  kittySequenceBufferRef.current.slice(
                    0,
                    completeUnsupportedCsiLength,
                  ),
                );
              }
              updateKittyBuffer(
                kittySequenceBufferRef.current.slice(
                  completeUnsupportedCsiLength,
                ),
              );
              if (!kittySequenceBufferRef.current) {
                clearKittyTimeout();
              }
              bufferedInputHandled = true;
              continue;
            }

            const plainTextPrefix = parsePlainTextPrefix(
              kittySequenceBufferRef.current,
            );
            if (plainTextPrefix) {
              if (debugKeystrokeLogging) {
                debugLogger.debug(
                  '[DEBUG] Recovered plain text after kitty sequence:',
                  plainTextPrefix.key.sequence,
                );
              }
              updateKittyBuffer(
                kittySequenceBufferRef.current.slice(plainTextPrefix.length),
              );
              if (!kittySequenceBufferRef.current) {
                clearKittyTimeout();
              }
              broadcast(plainTextPrefix.key);
              bufferedInputHandled = true;
              continue;
            }

            // Look for the next potential CSI start beyond index 0
            // インデックス 0 より後ろにある、次の CSI 開始候補を探す
            const nextStart = kittySequenceBufferRef.current.indexOf(
              `${ESC}[`,
              1,
            );
            if (nextStart > 0) {
              if (debugKeystrokeLogging) {
                debugLogger.debug(
                  '[DEBUG] Skipping incomplete/invalid CSI prefix:',
                  kittySequenceBufferRef.current.slice(0, nextStart),
                );
              }
              updateKittyBuffer(
                kittySequenceBufferRef.current.slice(nextStart),
              );
              if (!kittySequenceBufferRef.current) {
                clearKittyTimeout();
              }
              bufferedInputHandled = true;
              continue;
            }
            break;
          }
          // 【補足】何か 1 つでも処理できたら、このキーの処理は終わり（残りは次の入力かタイムアウトで処理）。
          // 何も処理できなかった場合は、バッファ長が上限 MAX_KITTY_SEQUENCE_LENGTH を超えていなければ
          // 続きを待つ（return）。超えていたらテレメトリに記録してバッファを捨て、現在のキーを通常処理に回す。
          if (bufferedInputHandled) return;

          if (config?.getDebugMode() || debugKeystrokeLogging) {
            const codes = Array.from(kittySequenceBufferRef.current).map(
              (ch: string) => ch.charCodeAt(0),
            );
            debugLogger.warn('Kitty sequence buffer has char codes:', codes);
          }

          if (
            kittySequenceBufferRef.current.length > MAX_KITTY_SEQUENCE_LENGTH
          ) {
            if (debugKeystrokeLogging) {
              debugLogger.debug(
                '[DEBUG] Kitty buffer overflow, clearing:',
                kittySequenceBufferRef.current,
              );
            }
            if (config) {
              const event = new KittySequenceOverflowEvent(
                kittySequenceBufferRef.current.length,
                kittySequenceBufferRef.current,
              );
              logKittySequenceOverflow(config, event);
            }
            clearKittyBufferAndTimeout();
          } else {
            return;
          }
        }
      }

      // 【補足】ESC + CR は多くの端末で Alt(Option)+Enter として送られるため、meta を立てる。
      if (key.name === 'return' && key.sequence === `${ESC}\r`) {
        key.meta = true;
      }

      // macOS "Option as compose character" terminals turn Option+<key> into a
      // bare glyph with no modifier metadata. Rewrite it to a synthetic Alt so
      // the shortcut fires; the meta flag also stops the glyph from being
      // inserted into the input buffer (the text buffer skips printable input
      // when meta/ctrl is set), so it looks exactly like Alt was pressed.
      // macOS の「Option を合成文字として使う」端末では、Option+<キー> が修飾キー情報を持たない単独のグリフになる。
      // これを合成の Alt に書き換えてショートカットを発火させる。meta フラグにより、そのグリフが入力バッファへ
      // 挿入されることも防がれる（テキストバッファは meta/ctrl が立っていると印字可能な入力を無視する）ので、
      // Alt が押されたのとまったく同じに見える。
      // 【補足】Object.hasOwn を使うのは、'constructor' など Object.prototype 由来のキーに誤マッチしないため。
      const composedKeyName = Object.hasOwn(
        OPTION_COMPOSED_GLYPHS,
        key.sequence,
      )
        ? OPTION_COMPOSED_GLYPHS[key.sequence]
        : undefined;
      if (process.platform === 'darwin' && !isPaste && composedKeyName) {
        key.name = composedKeyName;
        key.meta = true;
      }

      broadcast({ ...key, paste: isPaste });
    };

    const clearRawFlushTimeout = () => {
      if (rawFlushTimeout) {
        clearTimeout(rawFlushTimeout);
        rawFlushTimeout = null;
      }
    };

    // 【補足】パススルーモードで、生バイト段階で見つけたペーストマーカーを handleKeypress の
    // 状態機械に渡すための疑似キーイベントを作る。
    const createPasteKeyEvent = (
      name: 'paste-start' | 'paste-end' | '' = '',
      sequence: string = '',
    ): Key => ({
      name,
      ctrl: false,
      meta: false,
      shift: false,
      paste: false,
      sequence,
    });

    // 【補足】ブラケットペーストに対応しない端末（主に Windows）向けのヒューリスティック:
    // 1 チャンク内に CR（改行）やタブが「文字と一緒に」含まれていたら、人の打鍵ではなく貼り付けとみなす。
    // 単独の Enter（2 バイト以下で CR を含む）は除外する。
    const shouldFlushRawDataAsPaste = (data: Buffer) => {
      // ANSI escape sequences (SGR mouse events, cursor keys) must reach
      // readline for proper parsing. Wrapping them in synthetic paste events
      // causes handleKeypress's isPaste guard to discard SGR mouse data,
      // breaking wheel scrolling on Windows where \r from Enter commonly
      // shares a stdin chunk with a subsequent mouse event.
      // ANSI エスケープシーケンス（SGR マウスイベント、カーソルキー）は、正しく解析されるよう readline に
      // 届かなければならない。それらを合成のペーストイベントで包むと、handleKeypress の isPaste ガードが
      // SGR マウスのデータを捨ててしまい、Windows でホイールスクロールが壊れる（Windows では Enter による \r が、
      // 後続のマウスイベントと同じ stdin チャンクに入ることがよくある）。
      if (data.includes(0x1b)) return false;

      const hasReturn = data.includes(0x0d);
      const hasEmbeddedTab = data.length > 1 && data.includes(0x09);
      const isSingleReturn = data.length <= 2 && hasReturn;

      return !isSingleReturn && (hasReturn || hasEmbeddedTab);
    };

    // 【補足】パススルーモードでの生バッファ処理:
    //   1. バッファ内のペースト開始／終了マーカーを先頭から順に探し、マーカーより前のデータは
    //      keypressStream（→ readline）へ書き、マーカー自体は paste-start / paste-end の疑似キーとして処理する。
    //   2. 残りがペースト中なら readline へそのまま流す。ペースト中でなくヒューリスティックで貼り付けと
    //      判定された場合は、paste-start / paste-end で挟んで流す。
    const flushRawBuffer = () => {
      if (!rawDataBuffer.length) {
        return;
      }

      const pasteModePrefixBuffer = Buffer.from(PASTE_MODE_PREFIX);
      const pasteModeSuffixBuffer = Buffer.from(PASTE_MODE_SUFFIX);
      const data = rawDataBuffer;
      let cursor = 0;

      while (cursor < data.length) {
        const prefixPos = data.indexOf(pasteModePrefixBuffer, cursor);
        const suffixPos = data.indexOf(pasteModeSuffixBuffer, cursor);
        const hasPrefix =
          prefixPos !== -1 &&
          prefixPos + pasteModePrefixBuffer.length <= data.length;
        const hasSuffix =
          suffixPos !== -1 &&
          suffixPos + pasteModeSuffixBuffer.length <= data.length;

        let markerPos = -1;
        let markerLength = 0;
        let markerType: 'prefix' | 'suffix' | null = null;

        if (hasPrefix && (!hasSuffix || prefixPos < suffixPos)) {
          markerPos = prefixPos;
          markerLength = pasteModePrefixBuffer.length;
          markerType = 'prefix';
        } else if (hasSuffix) {
          markerPos = suffixPos;
          markerLength = pasteModeSuffixBuffer.length;
          markerType = 'suffix';
        }

        if (markerPos === -1) {
          break;
        }

        const nextData = data.slice(cursor, markerPos);
        if (nextData.length > 0) {
          keypressStream.write(nextData);
        }
        if (markerType === 'prefix') {
          handleKeypress(undefined, createPasteKeyEvent('paste-start'));
        } else if (markerType === 'suffix') {
          handleKeypress(undefined, createPasteKeyEvent('paste-end'));
        }
        cursor = markerPos + markerLength;
      }

      rawDataBuffer = data.slice(cursor);

      if (rawDataBuffer.length === 0) {
        return;
      }

      if (isPaste || !shouldFlushRawDataAsPaste(rawDataBuffer)) {
        keypressStream.write(rawDataBuffer);
      } else {
        // Flush raw data buffer as a paste event
        // 生データのバッファをペーストイベントとして吐き出す
        handleKeypress(undefined, createPasteKeyEvent('paste-start'));
        keypressStream.write(rawDataBuffer);
        handleKeypress(undefined, createPasteKeyEvent('paste-end'));
      }

      rawDataBuffer = Buffer.alloc(0);
      clearRawFlushTimeout();
    };

    // 【補足】パススルーモードでの stdin 'data' リスナー。
    const handleRawKeypress = (_data: Buffer) => {
      const data = Buffer.isBuffer(_data) ? _data : Buffer.from(_data, 'utf8');

      // Buffer the incoming data
      // 届いたデータをバッファに溜める
      rawDataBuffer = Buffer.concat([rawDataBuffer, data]);

      clearRawFlushTimeout();

      // On some Windows terminals, during a paste, the terminal might send a
      // single return character chunk. In this case, we need to wait a time period
      // to know if it is part of a paste or just a return character.
      // 一部の Windows 端末では、ペースト中に改行文字だけのチャンクが送られることがある。この場合、
      // それがペーストの一部なのか単なる Enter なのかを知るために、一定時間（100ms）待つ必要がある。
      const isReturnChar =
        rawDataBuffer.length <= 2 && rawDataBuffer.includes(0x0d);
      if (isReturnChar) {
        rawFlushTimeout = setTimeout(flushRawBuffer, 100);
      } else {
        flushRawBuffer();
      }
    };

    // Intercept raw stdin data to extract bracketed paste content BEFORE it
    // reaches readline. Without this, readline fires a keypress event for
    // every single character inside a paste (260K chars → 260K events),
    // blocking the main thread for seconds. By scanning for paste markers
    // at the raw data level, we broadcast the entire paste as one event and
    // only forward non-paste bytes to readline.
    // 生の stdin データを readline に届く「前」に横取りし、ブラケットペーストの内容を取り出す。これが無いと、
    // readline はペースト内の 1 文字ごとに keypress イベントを発火させ（26 万文字 → 26 万イベント）、
    // メインスレッドを数秒間ブロックしてしまう。生データの段階でペーストマーカーを走査することで、
    // ペースト全体を 1 つのイベントとして配信し、ペースト以外のバイトだけを readline に転送する。
    const pasteModePrefixBuf = Buffer.from(PASTE_MODE_PREFIX);
    const pasteModeSuffixBuf = Buffer.from(PASTE_MODE_SUFFIX);

    function partialMarkerTailLength(
      chunk: Buffer,
      marker: Buffer,
      minLen: number = 2,
    ): number {
      // Default minLen=2 skips lone ESC (0x1b) which starts ALL ANSI
      // sequences. In the paste-accumulating path, use minLen=1 since
      // ESC there is most likely the start of paste-end, not a keypress.
      // 既定の minLen=2 は単独の ESC（0x1b）を対象外にする。ESC はすべての ANSI シーケンスの先頭だから。
      // ペーストを溜めている経路では minLen=1 を使う。そこでの ESC は、打鍵よりも paste-end の先頭である
      // 可能性が高いため。
      // 【補足】戻り値: chunk の末尾が marker の先頭部分（途中まで）と一致する最長の長さ。0 なら不一致。
      // チャンクの境目でマーカーが分断された場合に、その末尾を次のチャンクまで保留するために使う。
      const maxCheck = Math.min(chunk.length, marker.length - 1);
      for (let len = maxCheck; len >= minLen; len--) {
        const tail = chunk.subarray(chunk.length - len);
        if (marker.subarray(0, len).equals(tail)) {
          return len;
        }
      }
      return 0;
    }
    // 【補足】非パススルーモード（通常）でのペースト受信状態:
    // - rawStdinTail: チャンク末尾で保留した、マーカーの一部かもしれないバイト
    // - rawPasteAccumulating: ペースト本文を受信中か
    // - rawPasteChunks / rawPasteReceivedBytes: 受信済みの本文とバイト数（進捗表示用）
    // - rawPasteIdleTimeout: paste-end が来ない場合の強制吐き出しタイマー
    let rawStdinTail = Buffer.alloc(0);
    let rawPasteAccumulating = false;
    let rawPasteChunks: Buffer[] = [];
    let rawPasteReceivedBytes = 0;
    let rawPasteIdleTimeout: NodeJS.Timeout | null = null;

    const clearRawPasteIdleTimeout = () => {
      if (rawPasteIdleTimeout) {
        clearTimeout(rawPasteIdleTimeout);
        rawPasteIdleTimeout = null;
      }
    };

    const forceFlushRawPaste = () => {
      clearRawPasteIdleTimeout();
      if (
        !rawPasteAccumulating &&
        rawPasteChunks.length === 0 &&
        rawStdinTail.length === 0
      )
        return;
      // Append any held-back partial paste-end marker: since paste-end never
      // arrived, those bytes are legitimate paste content, not a marker.
      // 保留していた paste-end マーカーの断片を末尾に追加する。paste-end は結局届かなかったので、
      // それらのバイトはマーカーではなく正当なペースト内容である。
      if (rawStdinTail.length > 0) {
        rawPasteChunks.push(rawStdinTail);
        rawStdinTail = Buffer.alloc(0);
      }
      const content = Buffer.concat(rawPasteChunks);
      rawPasteChunks = [];
      rawPasteAccumulating = false;
      // pasteAlreadyFlushed is set inside broadcastPasteFromRaw.
      // pasteAlreadyFlushed は broadcastPasteFromRaw の中で設定される。
      broadcastPasteFromRaw(content);
    };

    const startRawPasteIdleTimeout = () => {
      clearRawPasteIdleTimeout();
      rawPasteIdleTimeout = setTimeout(
        forceFlushRawPaste,
        PASTE_IDLE_TIMEOUT_MS,
      );
    };

    const broadcastPasteFromRaw = (content: Buffer) => {
      // Mark flushed so a stale paste-end marker leaking through to the
      // keypress-level handler is swallowed instead of broadcasting a
      // second (duplicate) paste event. Covers all call sites.
      // 吐き出し済みとして印を付け、keypress レベルのハンドラへ漏れてきた古い paste-end マーカーが、
      // 2 回目の（重複した）ペーストイベントを配信せずに飲み込まれるようにする。すべての呼び出し箇所をカバーする。
      pasteAlreadyFlushed = true;
      setPasteProgress({ active: false, receivedBytes: 0 });
      const text = content.toString('utf-8');
      if (text.length > 0) {
        broadcast({
          name: '',
          ctrl: false,
          meta: false,
          shift: false,
          paste: true,
          sequence: text,
        });
      } else {
        // Empty paste — check for clipboard image (async, but fine here).
        // Mirror the keypress-level paste-end path: surface whether the
        // native clipboard module was unavailable.
        // 空のペースト — クリップボード画像の有無を確認する（非同期だが、ここではそれで問題ない）。
        // keypress レベルの paste-end 経路と同様に、ネイティブのクリップボードモジュールが使えなかったかを伝える。
        // 【補足】`void` は Promise を意図的に待たない（fire-and-forget）ことを示し、lint の警告を抑える。
        let clipboardImageUnavailable = false;
        void clipboardHasImage(() => {
          clipboardImageUnavailable = true;
        }).then((hasImage) => {
          broadcast({
            name: '',
            ctrl: false,
            meta: false,
            shift: false,
            paste: true,
            pasteImage: hasImage,
            clipboardImageUnavailable,
            sequence: '',
          });
        });
      }
    };

    // 【補足】非パススルーモード（通常経路）での stdin 'data' リスナー。チャンクを走査する状態機械:
    //   - ペースト受信中: paste-end を探す。見つかれば本文をまとめて 1 回で配信し、その後ろの処理を続ける。
    //     見つからなければ本文を溜め（進捗を更新）、末尾の paste-end の断片らしきバイトは保留する。
    //   - 通常時: paste-start を探す。見つかればその前のバイトを readline へ流してから受信モードに入る。
    //     見つからなければ全体を readline へ流す（末尾の paste-start の断片らしきバイトは保留）。
    const handleStdinData = (data: Buffer) => {
      const raw = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
      const buf =
        rawStdinTail.length > 0 ? Buffer.concat([rawStdinTail, raw]) : raw;
      rawStdinTail = Buffer.alloc(0);
      let cursor = 0;

      while (cursor < buf.length) {
        if (rawPasteAccumulating) {
          // Bracketed paste carries verbatim content, so we must NOT scan
          // for control chars like Ctrl+C (0x03) here — they can legitimately
          // appear in pasted text. A paste that never receives its paste-end
          // marker is recovered by the idle timeout below.
          // ブラケットペーストは内容をそのまま運ぶので、ここで Ctrl+C（0x03）のような制御文字を探しては
          // ならない。それらは貼り付けテキストに正当に含まれうる。paste-end マーカーが届かないペーストは、
          // 下のアイドルタイムアウトで回復する。
          const suffixIdx = buf.indexOf(pasteModeSuffixBuf, cursor);

          if (suffixIdx === -1) {
            // No paste-end in this chunk. Check for partial suffix at
            // the tail that might complete in the next chunk.
            // このチャンクに paste-end は無い。末尾に、次のチャンクで完成するかもしれない
            // paste-end の断片が無いか確認する。
            const remaining = buf.subarray(cursor);
            const tailLen = partialMarkerTailLength(
              remaining,
              pasteModeSuffixBuf,
              1,
            );
            const contentEnd = remaining.length - tailLen;
            if (contentEnd > 0) {
              const chunk = remaining.subarray(0, contentEnd);
              rawPasteChunks.push(chunk);
              rawPasteReceivedBytes += chunk.length;
              setPasteProgress((prev) => ({
                ...prev,
                receivedBytes: rawPasteReceivedBytes,
              }));
            }
            if (tailLen > 0) {
              rawStdinTail = Buffer.from(remaining.subarray(contentEnd));
            }
            startRawPasteIdleTimeout();
            cursor = buf.length;
          } else {
            // Found paste-end — accumulate up to it, broadcast, continue
            // paste-end を発見 — そこまでを溜めて配信し、続きを処理する
            clearRawPasteIdleTimeout();
            if (suffixIdx > cursor) {
              rawPasteChunks.push(buf.subarray(cursor, suffixIdx));
            }
            const pasteContent = Buffer.concat(rawPasteChunks);
            rawPasteChunks = [];
            rawPasteAccumulating = false;
            broadcastPasteFromRaw(pasteContent);
            cursor = suffixIdx + pasteModeSuffixBuf.length;
          }
        } else {
          const prefixIdx = buf.indexOf(pasteModePrefixBuf, cursor);
          if (prefixIdx === -1) {
            // No paste-start found. Check if the chunk ends with a
            // partial prefix marker that might complete in the next chunk.
            // paste-start は見つからなかった。チャンクの末尾が、次のチャンクで完成するかもしれない
            // paste-start の断片で終わっていないか確認する。
            const remaining = buf.subarray(cursor);
            if (remaining.length > 0) {
              // minLen defaults to 2, so a lone trailing ESC (0x1b) is NOT
              // held back: holding it would delay every real Esc keypress that
              // lands at a read boundary (common) just to catch the rare case of
              // the OS splitting the paste-start as "\x1b" | "[200~...". In
              // that rare case the paste-start is missed and leaks to readline
              // (see the split-after-ESC regression test). The suffix path passes
              // minLen=1 because a trailing ESC there is most likely paste-end.
              // minLen の既定値は 2 なので、末尾の単独 ESC（0x1b）は保留「しない」。保留すると、読み取りの
              // 境目に来た本物の Esc 打鍵（よくある）がすべて遅延してしまう。それは OS が paste-start を
              // "\x1b" | "[200~..." と分割するまれなケースを捕まえるためだけの代償としては大きすぎる。
              // そのまれなケースでは paste-start を取りこぼし、readline へ漏れる（split-after-ESC の
              // 回帰テストを参照）。paste-end 側の経路では、末尾の ESC は paste-end である可能性が高いので
              // minLen=1 を渡す。
              const tailLen = partialMarkerTailLength(
                remaining,
                pasteModePrefixBuf,
              );
              if (tailLen > 0) {
                const safe = remaining.subarray(0, remaining.length - tailLen);
                if (safe.length > 0) keypressStream.write(safe);
                rawStdinTail = Buffer.from(
                  remaining.subarray(remaining.length - tailLen),
                );
              } else {
                keypressStream.write(remaining);
              }
            }
            cursor = buf.length;
          } else {
            // Found paste-start — forward data before it, then start accumulating
            // paste-start を発見 — その前のデータを転送してから、本文の蓄積を開始する
            if (prefixIdx > cursor) {
              keypressStream.write(buf.subarray(cursor, prefixIdx));
            }
            rawPasteAccumulating = true;
            rawPasteChunks = [];
            rawPasteReceivedBytes = 0;
            startRawPasteIdleTimeout();
            setPasteProgress({
              active: true,
              receivedBytes: 0,
            });
            cursor = prefixIdx + pasteModePrefixBuf.length;
          }
        }
      }
    };

    // 【補足】readline の準備。どちらのモードでも stdin を直接 readline に渡さず、PassThrough ストリーム
    // （keypressStream）を間に挟む。escapeCodeTimeout: 0 は、単独の ESC を待たずに即座に確定させる設定。
    // readline.emitKeypressEvents により、ストリームに 'keypress' イベントが発行されるようになる。
    let rl: readline.Interface;

    if (usePassthrough) {
      rl = readline.createInterface({
        input: keypressStream,
        escapeCodeTimeout: 0,
      });
      readline.emitKeypressEvents(keypressStream, rl);
      keypressStream.on('keypress', handleKeypress);
      stdin.on('data', handleRawKeypress);
    } else {
      // Route stdin through keypressStream so we can intercept bracketed
      // paste markers at the raw data level. Without this, readline fires
      // one keypress event per character for the entire paste content
      // (260K chars → 260K events), blocking the main thread for seconds.
      // handleStdinData strips out paste regions and broadcasts them
      // directly; only non-paste bytes reach readline via keypressStream.
      // stdin を keypressStream 経由にすることで、ブラケットペーストのマーカーを生データの段階で横取りできる。
      // これが無いと、readline はペースト内容全体について 1 文字ごとに keypress イベントを発火させ
      // （26 万文字 → 26 万イベント）、メインスレッドを数秒間ブロックする。handleStdinData はペースト部分を
      // 取り除いて直接配信し、ペースト以外のバイトだけが keypressStream 経由で readline に届く。
      rl = readline.createInterface({
        input: keypressStream,
        escapeCodeTimeout: 0,
      });
      readline.emitKeypressEvents(keypressStream, rl);
      keypressStream.on('keypress', handleKeypress);
      // Test-only: mocks emit keypress directly on stdin; in production,
      // all keypresses arrive via keypressStream.
      // テスト専用: モックは stdin 上で直接 keypress を発行する。本番では、すべての keypress は
      // keypressStream 経由で届く。
      stdin.on('keypress', handleKeypress);
      stdin.on('data', handleStdinData);
    }

    // Startup optimization: replay captured input if available
    // 起動の最適化: 退避しておいた入力があれば再生する
    // 【補足】CLI 起動中（React の描画前）にユーザーが打った文字を失わないための仕組み。
    let replayPending = false;
    if (capturedInput.length > 0) {
      debugLogger.debug(
        `Replaying ${capturedInput.length} bytes of captured input`,
      );
      // Process in next event loop tick to ensure subscribers are ready.
      // Emit on stdin so the registered 'data' listener handles the replay:
      // handleRawKeypress in passthrough mode, handleStdinData otherwise
      // (which strips bracketed-paste regions before forwarding the remaining
      // bytes to readline via keypressStream).
      // 購読者の準備が整うよう、次のイベントループの tick で処理する。
      // 登録済みの 'data' リスナーが再生を処理するよう stdin 上で発行する: パススルーモードでは
      // handleRawKeypress、それ以外では handleStdinData（ブラケットペースト部分を取り除いてから、残りの
      // バイトを keypressStream 経由で readline へ転送する）。
      // 【補足】setImmediate は I/O イベント処理の後に実行される。replayPending により、実行前に
      // クリーンアップ（StrictMode の再マウントなど）された場合は二重再生しない。
      replayPending = true;
      setImmediate(() => {
        if (!replayPending) return;
        try {
          stdin.emit('data', capturedInput);
        } catch (err) {
          debugLogger.error('Failed to replay captured input:', err);
        }
      });
    }

    // 【補足】クリーンアップ: リスナー解除、readline のクローズ、raw モード解除、全タイマーの停止。
    // 最後に、受信途中のペーストがあれば失わないよう配信してから終える。
    return () => {
      replayPending = false;
      if (usePassthrough) {
        keypressStream.removeListener('keypress', handleKeypress);
        stdin.removeListener('data', handleRawKeypress);
      } else {
        keypressStream.removeListener('keypress', handleKeypress);
        stdin.removeListener('keypress', handleKeypress);
        stdin.removeListener('data', handleStdinData);
      }

      rl.close();

      setRawMode(false);

      if (backslashTimeout) {
        clearTimeout(backslashTimeout);
        backslashTimeout = null;
      }

      clearKittyBufferAndTimeout();
      clearPasteIdleTimeout();
      clearRawPasteIdleTimeout();

      resetSgrMouse();

      if (rawFlushTimeout) {
        clearTimeout(rawFlushTimeout);
        rawFlushTimeout = null;
      }

      // Flush any pending paste data to avoid data loss on exit.
      // 終了時のデータ損失を避けるため、保留中のペーストデータを吐き出す。
      if (rawPasteAccumulating || rawPasteChunks.length > 0) {
        // Reuses the tail-append + broadcast logic so held-back partial
        // paste-end bytes aren't dropped on teardown.
        // 末尾の追加と配信のロジックを再利用し、保留していた paste-end の断片バイトが
        // 終了処理で捨てられないようにする。
        forceFlushRawPaste();
      } else if (isPaste) {
        const buffered = pasteChunks.join('');
        if (buffered.length > 0) {
          broadcast({
            name: '',
            ctrl: false,
            meta: false,
            shift: false,
            paste: true,
            sequence: buffered,
          });
        }
        pasteChunks = [];
      }
    };
  }, [
    stdin,
    setRawMode,
    kittyProtocolEnabled,
    debugKeystrokeLogging,
    pasteWorkaround,
    config,
    subscribers,
    mouseSubscribers,
    initialCapturedInput,
  ]);

  // 【補足】value は毎回新しいオブジェクトになるため、Provider 配下の useKeypressContext 利用者は
  // KeypressProvider の再レンダリング（主に pasteProgress の更新）ごとに再レンダリングされる。
  return (
    <KeypressContext.Provider
      value={{
        subscribe,
        unsubscribe,
        subscribeMouse,
        unsubscribeMouse,
        pasteWorkaround,
        pasteProgress,
      }}
    >
      {children}
    </KeypressContext.Provider>
  );
}
