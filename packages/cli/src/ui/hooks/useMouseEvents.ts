/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 *
 * Inspired by gemini-cli's MouseContext (Google LLC, Apache-2.0): enable SGR
 * mouse mode while at least one subscriber is active, parse mouse sequences
 * out of the KeypressContext pipeline, call each handler, restore on cleanup.
 */

// 【補足】このファイルの役割（上のヘッダー内の説明の訳を兼ねる）: gemini-cli の MouseContext（Google LLC、Apache-2.0）に
// 着想を得たもの。少なくとも 1 つの購読者が有効な間は SGR マウスモードを有効にし、KeypressContext の処理パイプラインから
// マウスのエスケープシーケンスを解析して各ハンドラを呼び、終了処理で端末を元に戻す。
// 主な呼び出し元: ui/components/shared/ScrollableList.tsx（ホイールスクロール）、
// ui/components/shared/TextInputMouseController.tsx、RowMouseController.tsx、ui/components/HistoryItemDisplay.tsx（クリック・ホバー）。
// 端末のマウスモードはプロセス全体で共有される資源なので、モジュールスコープの参照カウント（mouseModeRefs）で
// 有効化／無効化を管理する（最後の購読者が抜けたら無効化、プロセス終了時にも必ず無効化）。
import { useContext, useEffect, useRef, useCallback } from 'react';
import { useStdin, useStdout } from 'ink';
import {
  enableMouseEvents,
  disableMouseEvents,
  type MouseEvent,
  type MouseTracking,
} from '../utils/mouse.js';
import { useKeypressContext } from '../contexts/KeypressContext.js';
import { SettingsContext } from '../contexts/SettingsContext.js';
import { useVirtualViewport } from '../contexts/VirtualViewportContext.js';
import { useMouseTrackingEnabled } from './use-mouse-tracking-enabled.js';

export type MouseHandler = (event: MouseEvent) => void;

export interface MouseEventsOptions {
  /** Subscribe + enable SGR mouse mode only while this is true. （これが true の間だけ購読し、SGR マウスモードを有効にする。） */
  isActive: boolean;
  /**
   * Tracking level to request. `'button'` (?1002h) reports press/drag/release;
   * `'any'` (?1003h) additionally reports bare motion, needed for hover. The
   * effective terminal level is the highest any active subscriber requests.
   *
   * 日本語
   * 要求する追跡レベル。`'button'`（?1002h）はボタンの押下／ドラッグ／解放を報告する。
   * `'any'`（?1003h）はそれに加えて、ホバーに必要な単なる移動も報告する。
   * 端末に実際に設定されるレベルは、有効な購読者が要求する中で最も高いもの。
   */
  tracking?: MouseTracking;
  /**
   * Opt out of the VP gate. By default mouse tracking is enabled only in VP
   * mode (`ui.useTerminalBuffer`), so non-VP keeps native terminal scrollback.
   * Set true for surfaces that own the wheel regardless — e.g. the VP viewport
   * (ScrollableList) — where there is no main-screen native scrollback to
   * protect.
   *
   * 日本語
   * VP ゲートを無効にする。既定ではマウス追跡は VP モード（仮想ビューポート。`ui.useTerminalBuffer`）でのみ有効になり、
   * VP 以外では端末本来のスクロールバックが維持される。VP ビューポート（ScrollableList）のように、
   * 保護すべきメイン画面のスクロールバックがなく、いずれにせよホイールを自分で扱う表示面では true にする。
   */
  bypassVpGate?: boolean;
}

// Per-terminal reference counts, split by tracking level. The effective level
// is the highest requested: any active subscriber asking for 'any' (hover)
// upgrades the terminal to ?1003h; otherwise ?1002h. `active` records what is
// currently enabled on the terminal so a level switch disables the old mode
// before enabling the new one (1002 and 1003 are mutually exclusive).
//
// 日本語
// 端末ごとの参照カウントを追跡レベル別に持つ。実際のレベルは要求の中で最も高いもの: 有効な購読者のうち
// 1 つでも 'any'（ホバー）を求めれば端末を ?1003h に引き上げ、そうでなければ ?1002h にする。`active` は端末で
// 現在有効になっているモードを記録し、レベルを切り替えるときに新しいモードを有効にする前に古いモードを無効にする
// （1002 と 1003 は排他的）。
type MouseModeEntry = {
  button: number;
  any: number;
  active: MouseTracking | null;
};

const mouseModeRefs = new Map<NodeJS.WriteStream, MouseModeEntry>();

function effectiveTracking(entry: MouseModeEntry): MouseTracking | null {
  if (entry.any > 0) return 'any';
  if (entry.button > 0) return 'button';
  return null;
}

// Bring the terminal's enabled mode in line with the desired effective level,
// writing escape sequences only when the level actually changes.
//
// 日本語
// 端末で有効になっているモードを、望ましい実効レベルに合わせる。レベルが実際に変わるときだけエスケープシーケンスを書き込む。
function reconcileMouseMode(
  stdout: NodeJS.WriteStream,
  entry: MouseModeEntry,
): void {
  const desired = effectiveTracking(entry);
  if (desired === entry.active) return;
  if (entry.active) disableMouseEvents(stdout, entry.active);
  if (desired) enableMouseEvents(stdout, desired);
  entry.active = desired;
}

// 【補足】プロセス終了（'exit' イベント）時に呼ばれ、すべての端末でマウスモードを無効にする。
// これがないと、CLI 終了後もシェル上でマウス操作がエスケープシーケンスとして表示されてしまう。
const disableAllMouseModes = () => {
  for (const [stdout, entry] of mouseModeRefs) {
    if (entry.active) disableMouseEvents(stdout, entry.active);
  }
  mouseModeRefs.clear();
};

// 【補足】acquire / release は参照カウントの増減。最初の取得時に exit リスナーを登録し、
// すべて解放されたら登録を外す（リスナーの重複登録やリークを防ぐ）。
function acquireMouseMode(
  stdout: NodeJS.WriteStream,
  tracking: MouseTracking,
): void {
  let entry = mouseModeRefs.get(stdout);
  if (!entry) {
    if (mouseModeRefs.size === 0) {
      process.on('exit', disableAllMouseModes);
    }
    entry = { button: 0, any: 0, active: null };
    mouseModeRefs.set(stdout, entry);
  }
  entry[tracking] += 1;
  reconcileMouseMode(stdout, entry);
}

function releaseMouseMode(
  stdout: NodeJS.WriteStream,
  tracking: MouseTracking,
): void {
  const entry = mouseModeRefs.get(stdout);
  if (!entry) return;

  entry[tracking] = Math.max(0, entry[tracking] - 1);
  reconcileMouseMode(stdout, entry);

  if (entry.button === 0 && entry.any === 0) {
    mouseModeRefs.delete(stdout);
    if (mouseModeRefs.size === 0) {
      process.removeListener('exit', disableAllMouseModes);
    }
  }
}

/**
 * Subscribes to SGR mouse events while `isActive` is true.
 *
 * On activation: enables SGR mouse tracking at the requested `tracking` level
 * (`'button'` → `?1002h`, `'any'` → `?1003h` for hover) plus `?1006h` for SGR
 * coordinates. KeypressContext's readline pipeline receives the SGR fragments,
 * reconstructs the full sequence, parses it, and forwards the parsed
 * MouseEvent to subscribers registered via `subscribeMouse`. On cleanup (or
 * when `isActive` flips false): disables the mode to restore the terminal.
 * Reference counts are shared per terminal across all subscribers; the
 * effective level is the highest any active subscriber requests.
 *
 * Earlier versions used ink's `useInput` to receive mouse events, but
 * readline's `emitKeypressEvents` drains stdin in flowing mode before
 * ink's `readable` + `stdin.read()` reader can consume it — useInput
 * never fires when KeypressContext is active. The current approach routes
 * mouse events through the same readline pipeline as keyboard input.
 *
 * The handler is stored in a ref so callers don't need to memoize it.
 *
 * 日本語
 * `isActive` が true の間、SGR マウスイベントを購読する。
 *
 * 有効化時: 要求された `tracking` レベル（`'button'` → `?1002h`、ホバー用の `'any'` → `?1003h`）で SGR マウス追跡を
 * 有効にし、加えて SGR 座標形式のために `?1006h` を有効にする。KeypressContext の readline パイプラインが SGR の断片を
 * 受け取り、完全なシーケンスに組み立て直して解析し、解析済みの MouseEvent を `subscribeMouse` で登録された購読者に渡す。
 * 終了処理時（または `isActive` が false になったとき）: モードを無効にして端末を元に戻す。
 * 参照カウントは端末ごとに全購読者で共有され、実効レベルは有効な購読者が要求する中で最も高いもの。
 *
 * 以前のバージョンでは ink の `useInput` でマウスイベントを受け取っていたが、readline の `emitKeypressEvents` が
 * flowing モードで stdin を読み切ってしまい、ink の `readable` + `stdin.read()` による読み取りが消費する前に
 * データがなくなる — KeypressContext が有効だと useInput は決して発火しない。現在の方式では、
 * マウスイベントをキーボード入力と同じ readline パイプラインに通している。
 *
 * ハンドラは ref に保持するので、呼び出し側でメモ化（useCallback）する必要はない。
 */
export function useMouseEvents(
  handler: MouseHandler,
  { isActive, tracking = 'button', bypassVpGate = false }: MouseEventsOptions,
): void {
  const { isRawModeSupported } = useStdin();
  const { stdout } = useStdout();
  const { subscribeMouse, unsubscribeMouse } = useKeypressContext();

  // VP gate: enabling SGR mouse tracking (?1002h) makes the host terminal stop
  // doing native scrollback on the wheel. That is only acceptable when the app
  // itself owns the wheel — i.e. in VP mode (ScrollableList) or on an
  // alternate-screen surface (a modal) that has no native scrollback to begin
  // with. On the non-VP main screen, holding mouse tracking just hijacks the
  // wheel (Terminal.app diverts it away from scrollback), so by DEFAULT mouse
  // tracking is denied outside VP. Surfaces that legitimately consume the wheel
  // pass `bypassVpGate` to opt in. This keeps the non-VP main screen scrollable
  // no matter how many click/hover subscribers are added later.
  //
  // 日本語
  // VP ゲート: SGR マウス追跡（?1002h）を有効にすると、ホスト端末はホイールでの本来のスクロールバックをやめてしまう。
  // これが許されるのは、アプリ自身がホイールを扱う場合 — つまり VP モード（ScrollableList）か、そもそも本来の
  // スクロールバックを持たない代替画面（alternate screen）上の表示面（モーダル）の場合だけである。VP ではないメイン画面で
  // マウス追跡を保持すると、ホイールを乗っ取るだけになる（Terminal.app はホイールをスクロールバックからそらしてしまう）。
  // そのため「既定では」VP 以外でマウス追跡を拒否する。正当にホイールを消費する表示面は `bypassVpGate` を渡して参加する。
  // これにより、後でクリック／ホバーの購読者がいくつ追加されても、VP 以外のメイン画面はスクロール可能なままになる。
  const settings = useContext(SettingsContext);
  const isVpMode = useVirtualViewport(settings?.merged.ui?.useTerminalBuffer);
  const vpGateOpen = isVpMode || bypassVpGate;

  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  // Respect the ui.mouseTracking setting: when explicitly disabled, skip SGR
  // mouse tracking so the terminal can handle right-click context menus and
  // OSC 8 hyperlink clicks natively. Defaults to true when unset.
  //
  // 日本語
  // ui.mouseTracking 設定に従う: 明示的に無効にされていれば SGR マウス追跡を行わず、右クリックのコンテキストメニューや
  // OSC 8 ハイパーリンクのクリックを端末本来の機能で扱えるようにする。未設定時の既定値は true。
  const mouseTrackingEnabled = useMouseTrackingEnabled();

  // Never write SGR mouse-mode escapes (?1002h ?1006h) unless stdout is a TTY.
  // `isRawModeSupported` only reflects stdin; with stdout piped/redirected
  // (`qwen | tee log`) an active, raw-mode-capable surface — e.g. the non-TTY
  // focused ScrollableList (`bypassVpGate`) — would otherwise emit
  // raw control bytes into the captured output. Mirrors the repo-wide
  // `process.stdout.isTTY` convention so the non-TTY fallback stays byte-clean.
  //
  // 日本語
  // stdout が TTY でない限り、SGR マウスモードのエスケープ（?1002h ?1006h）は決して書き込まない。
  // `isRawModeSupported` は stdin の状態しか反映しない。stdout がパイプ／リダイレクトされている場合（`qwen | tee log`）、
  // 有効で raw モード対応の表示面 — 例えば非 TTY でフォーカスされた ScrollableList（`bypassVpGate`）— が、
  // 生の制御バイトを取得した出力に書き込んでしまう。リポジトリ全体の `process.stdout.isTTY` の慣例に合わせ、
  // 非 TTY のフォールバックでは余計なバイトを出さないようにする。
  // 【補足】マウス追跡が有効になるのは 5 条件（isActive、raw モード対応、VP ゲート、設定、stdout が TTY）をすべて満たすときだけ。
  const enabled =
    isActive &&
    isRawModeSupported &&
    vpGateOpen &&
    mouseTrackingEnabled &&
    Boolean(stdout.isTTY);

  // Synchronous guard: the subscription effect cleanup runs after paint, so a
  // mouse event dispatched between re-render and cleanup would still reach the
  // handler. The ref keeps the callback in lockstep with the computed flag.
  //
  // 日本語
  // 同期的なガード: 購読用 effect のクリーンアップは描画後に実行されるため、再レンダリングからクリーンアップまでの間に
  // 配信されたマウスイベントはまだハンドラに届いてしまう。ref により、コールバックを計算済みのフラグと常に一致させる。
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  useEffect(() => {
    if (!enabled) return;

    acquireMouseMode(stdout, tracking);

    return () => {
      releaseMouseMode(stdout, tracking);
    };
  }, [enabled, stdout, tracking]);

  const mouseCallback = useCallback((event: MouseEvent) => {
    if (!enabledRef.current) return;
    handlerRef.current(event);
  }, []);

  useEffect(() => {
    if (!enabled) return;

    subscribeMouse(mouseCallback);
    return () => unsubscribeMouse(mouseCallback);
  }, [enabled, subscribeMouse, unsubscribeMouse, mouseCallback]);
}
