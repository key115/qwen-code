/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { Maximize2Icon, XIcon, ZoomInIcon, ZoomOutIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { formatDuration } from '../messages/StatsMessage';
import type {
  TimelineMode,
  TimelineModel,
  TimelineSpan,
} from '../../trajectory/buildTimeline';
import {
  rowKeysInRange,
  type TimelineRange,
} from '../../trajectory/timelineRange';
import type {
  TimelineViewport as Viewport,
  TimelineViewportController,
} from '../../trajectory/useTimelineViewport';
import styles from './TrajectoryOverview.module.css';

// 【補足】このファイルの役割: 軌跡（trajectory）パネル上部の「概観ストリップ（overview strip）」。
// LLM リクエスト・ツール・サブエージェントの 3 レーンに各スパン（実行区間）を横棒で描き、時間軸を表示する。
// 主な操作:
// - 左クリック: スパンを選択（onSelect）。何も無い所をクリックすると時間範囲の選択を解除。
// - 左ドラッグ: 時間範囲を選択（onRangeChange）。一覧はその範囲の行だけに絞られる。
// - ホイール: ポインター位置を中心にズーム。横スワイプや右ドラッグ: ズーム中の表示範囲を左右に移動（パン）。
// - 「アクティブ時間（active）/ 実時刻（clock）」の切り替えボタンとズームボタン。
// 描画モデル（TimelineModel）は ../../trajectory/buildTimeline.ts、表示範囲（viewport）の状態は
// ../../trajectory/useTimelineViewport.ts が持つ。主な呼び出し元: ./TrajectoryPanel.tsx（<TrajectoryOverview ... />）。

/**
 * The strip's height, which never changes. It sits above the table as a flex
 * sibling of the scrolled rows, so any change in its height would move every
 * row the reader is looking at. Loading, empty and drawn states all fill the
 * same box.
 *
 * 日本語
 * ストリップの高さ（不変）。表の上に、スクロールする行の flex の兄弟要素として置かれるため、高さが変わると
 * 読み手が見ているすべての行が動いてしまう。読み込み中・空・描画済みのどの状態も同じ箱を埋める。
 */
export const OVERVIEW_HEIGHT = 64;

/**
 * How far the pointer has to travel before a press becomes a drag. Below it
 * the press is a click, which selects the span under it — a hand that wobbles
 * a pixel while clicking a 3px bar must not turn the click into a range.
 *
 * 日本語
 * 押下がドラッグとみなされるまでにポインターが動く必要のある距離（px）。これ未満ならクリックとして
 * 下にあるスパンを選択する。3px の棒をクリックするときに手が 1px ぶれても範囲選択にしてはならない。
 */
export const DRAG_THRESHOLD_PX = 4;

/** The narrowest stretch of time the strip will zoom to, in ms. （ストリップがズームできる最小の時間幅。ミリ秒） */
const MIN_VIEWPORT_MS = 20;

/**
 * The most the strip will magnify, as a ratio of the whole run to the stretch
 * in view. The drawn layer is this many track widths wide at the limit, and
 * browsers stop laying out boxes a few tens of millions of pixels wide:
 * Chromium clamps at 2^25 px and Firefox near 1.8e7 px, after which the layer
 * collapses and the strip goes blank. 5000 × a wide 1800px track is 9e6 px,
 * inside both, and a 720ms window on a one-hour run still shows one request.
 *
 * 日本語
 * ストリップの最大拡大率（全体の長さ ÷ 表示中の幅）。上限では描画レイヤーがトラック幅のこの倍数の幅になるが、
 * ブラウザーは数千万 px 幅のボックスをレイアウトできない（Chromium は 2^25 px、Firefox は約 1.8e7 px で
 * 打ち切り、レイヤーが潰れてストリップが真っ白になる）。5000 × 広めの 1800px トラック = 9e6 px なら
 * どちらの範囲内にも収まり、1 時間の実行でも 720ms の窓で 1 リクエストを表示できる。
 */
const MAX_ZOOM_RATIO = 5000;

/**
 * Zoom per pixel of wheel travel: the visible length is multiplied by
 * `exp(deltaY × this)`, so equal wheel travel is an equal zoom ratio whatever
 * the current zoom. One notch of a common mouse wheel (120px) is about 1.2×.
 *
 * 日本語
 * ホイール移動量 1px あたりのズーム量。表示幅に `exp(deltaY × この値)` を掛けるので、現在のズームに
 * 関係なく同じホイール量なら同じ倍率になる。一般的なマウスホイール 1 ノッチ（120px）で約 1.2 倍。
 */
const ZOOM_PER_WHEEL_PX = 0.0015;

/** One wheel notch, which is what the zoom buttons step by. （ホイール 1 ノッチ分。ズームボタンはこの量ずつ拡大縮小する） */
const WHEEL_NOTCH_PX = 120;

/**
 * A viewport this close to the whole run is the whole run. Without it,
 * zooming back out would leave a viewport a rounding error short of the
 * domain, and the reset button and the axis would keep saying "zoomed".
 *
 * 日本語
 * 全体にこれだけ近い表示範囲は「全体」とみなす。これが無いとズームアウトし直したときに丸め誤差分だけ
 * 全体より短い範囲が残り、リセットボタンと軸がいつまでも「ズーム中」と表示してしまう。
 */
const WHOLE_RUN_FRACTION = 0.999;

// 【補足】TrajectoryOverview の props。model が undefined の間は notice（読み込み中・データ無しなど）を表示する。
// viewportControl はズーム・パンの状態（親の useTimelineViewport が保持し、表とも共有する）。
export interface TrajectoryOverviewProps {
  model: TimelineModel | undefined;
  viewportControl: TimelineViewportController;
  /** Shown inside the box when there is no model to draw. （描画するモデルが無いときに箱の中に表示する文言） */
  notice?: string;
  selectedKey?: string;
  onSelect: (rowKey: string) => void;
  /** Hover text for one span; the table owns how a row is named. （スパンのホバー文言。行の呼び方は表側が決める） */
  describe: (span: TimelineSpan) => string;
  /** The committed time selection, in the model's domain. （確定済みの時間範囲選択。モデルの領域（domain）上の値） */
  range?: TimelineRange;
  /**
   * A drag commits a range; a click on empty track, a right click, or any
   * other way of clearing it reports `undefined`.
   *
   * 日本語
   * ドラッグで範囲を確定する。空のトラックのクリック、右クリック、その他の解除操作では `undefined` を通知する。
   */
  onRangeChange: (range: TimelineRange | undefined) => void;
  /**
   * Ask for the other way of laying out time. The mode in force is the
   * model's own, so the strip can never draw one mode under the other's label.
   *
   * 日本語
   * もう一方の時間配置モードを要求する。有効なモードはモデル自身が持つので、あるモードの描画に
   * もう一方のモードのラベルが付くことは起こり得ない。
   */
  onModeChange: (mode: TimelineMode) => void;
}

/** One press on the track, from pointerdown until it is released. （トラック上の 1 回の押下。pointerdown から離されるまで） */
interface Gesture {
  pointerId: number | undefined;
  anchorX: number;
  /** Where the press landed, in domain ms. （押下した位置。領域上のミリ秒） */
  anchorMs: number;
  /** The span pressed on, if any — the one a click selects. （押下したスパン（あれば）。クリック時に選択されるもの） */
  spanKey: string | undefined;
  dragging: boolean;
}

/** A right-button press that pans a zoomed strip, or clears when it did not move. （右ボタンの押下。ズーム中のストリップをパンし、動かなかった場合は選択を解除する） */
interface Pan {
  pointerId: number | undefined;
  anchorX: number;
  /** The viewport when the press began; the pan is measured from it. （押下開始時の表示範囲。パン量はここから測る） */
  start: number;
  length: number;
  /**
   * The view actually moved. Pointer travel alone is not a pan: at the whole
   * run, or pinned against an end of it, a drag moves nothing, and a right
   * click with a wobbling hand must still clear as a right click.
   *
   * 日本語
   * 表示が実際に動いたか。ポインターが動いただけではパンではない: 全体表示中や端に張り付いている時は
   * ドラッグしても何も動かず、手がぶれた右クリックも右クリックとして解除しなければならない。
   */
  panned: boolean;
}

// 【補足】値を 0〜1 の範囲に収める。
function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/**
 * The shortest stretch the strip will show of a run `total` ms long: 20ms, or
 * a 5000th of the run on runs long enough that 20ms would pass the layout
 * limit. Never more than the run itself.
 *
 * 日本語
 * 長さ `total` ms の実行についてストリップが表示する最短の幅: 20ms。ただし 20ms ではレイアウト上限を
 * 超えるほど長い実行では全体の 5000 分の 1。実行全体より長くはならない。
 */
function narrowestLength(total: number): number {
  return Math.min(total, Math.max(MIN_VIEWPORT_MS, total / MAX_ZOOM_RATIO));
}

/**
 * A viewport of `length` placed so domain point `anchorMs` stays at
 * `fraction` of the strip's width, clamped to the domain. `undefined` means
 * the whole run: the length reached it, or there is no domain to zoom.
 *
 * The length is clamped before the start is placed, so a zoom that hits its
 * limit still keeps the anchor where it was rather than drifting.
 *
 * 日本語
 * 長さ `length` の表示範囲を、領域上の点 `anchorMs` がストリップ幅の `fraction` の位置に留まるように
 * 配置し、領域内に収める。`undefined` は全体表示を意味する（長さが全体に達したか、ズームする領域が無い）。
 *
 * 開始位置を決める前に長さを制限するので、上限に達したズームでも基準点がずれずに元の位置に留まる。
 * 【補足】例: total=1000, anchorMs=500, fraction=0.5, length=100 なら { start: 450, end: 550 }。
 */
function placeViewport(
  total: number,
  anchorMs: number,
  fraction: number,
  length: number,
): Viewport | undefined {
  if (!(total > 0)) return undefined;
  const len = Math.min(total, Math.max(narrowestLength(total), length));
  if (len >= total * WHOLE_RUN_FRACTION) return undefined;
  const start = Math.min(total - len, Math.max(0, anchorMs - fraction * len));
  return { start, end: start + len };
}

/**
 * Wheel travel in pixels. A mouse in Firefox reports lines, and a few
 * devices report pages; left as they come, one notch of those would be
 * treated as a pixel and barely zoom at all.
 *
 * 日本語
 * ホイール移動量を px に換算する。Firefox のマウスは行単位（deltaMode=1）、一部のデバイスはページ単位
 * （deltaMode=2）で報告するため、そのままだと 1 ノッチが 1px 扱いになりほとんどズームしない。
 */
function wheelPixels(delta: number, mode: number, pageWidth: number): number {
  if (mode === 1) return delta * 16;
  if (mode === 2) return delta * pageWidth;
  return delta;
}

/** Percentages as CSS lengths, rounded so tests can name them exactly. （パーセントを CSS の長さにする。テストで正確に指定できるよう丸める） */
export function percent(value: number): string {
  return `${Number(value.toFixed(3))}%`;
}

/**
 * Percentages of the whole run, for what is drawn inside the zoomable layer.
 *
 * Not rounded like `percent`: these resolve against the layer, which is up to
 * `MAX_ZOOM_RATIO` track widths wide, so any rounding is magnified by the zoom
 * — three decimals was 75px on a long run at the limit, enough to draw a span
 * over the time of its neighbour. Eight decimals is under a thousandth of a
 * pixel at the limit, and fixed notation keeps tiny values from printing as
 * `1e-7`, which CSS would reject.
 *
 * 日本語
 * ズーム可能なレイヤー内に描くもののための、実行全体に対するパーセント。
 *
 * `percent` のようには丸めない: これらはトラック幅の最大 `MAX_ZOOM_RATIO` 倍の幅を持つレイヤーに対して
 * 解決されるため、丸め誤差がズーム倍率で拡大される（小数 3 桁だと長い実行の上限ズームで 75px になり、
 * スパンが隣のスパンの時間に重なって描かれるほど）。小数 8 桁なら上限でも 1/1000 px 未満で、
 * 固定小数表記にすることで極小値が CSS で受け付けられない `1e-7` のように出力されるのを防ぐ。
 */
export function exactPercent(value: number): string {
  const fixed = value.toFixed(8).replace(/\.?0+$/, '');
  return `${fixed === '-0' ? '0' : fixed}%`;
}

/**
 * A point on the axis, as precise as the stretch in view needs.
 *
 * `formatDuration` rounds to a tenth of a second under a minute and to whole
 * seconds above it, which is right for a run's total but not for the ends of
 * a 20ms window: both ends would print the same. The precision here follows
 * the window instead, about a tenth of its length.
 *
 * 日本語
 * 軸上の 1 点を、表示中の幅に必要なだけの精度で表す。
 *
 * `formatDuration` は 1 分未満を 0.1 秒、それ以上を秒単位に丸める。実行全体の合計には適切だが、
 * 20ms の窓の両端だと同じ表示になってしまう。そこでここでは窓の長さに合わせ、その約 1/10 の精度にする。
 */
export function formatWindowTime(ms: number, windowMs: number): string {
  if (windowMs >= 60_000) return formatDuration(ms);
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const decimals =
    windowMs >= 10_000 ? 0 : windowMs >= 1_000 ? 1 : windowMs >= 100 ? 2 : 3;
  // Rounded once, at the precision shown, so 59.97s never prints as "60.0s".
  // （表示精度で一度だけ丸めるので、59.97s が "60.0s" と表示されることはない）
  const unit = 10 ** (3 - decimals);
  const rounded = Math.round(ms / unit) * unit;
  if (rounded < 60_000) return `${(rounded / 1000).toFixed(decimals)}s`;
  const hours = Math.floor(rounded / 3_600_000);
  const minutes = Math.floor((rounded % 3_600_000) / 60_000);
  const seconds = ((rounded % 60_000) / 1000).toFixed(decimals);
  return `${hours > 0 ? `${hours}h ` : ''}${minutes}m ${seconds}s`;
}

/**
 * A moment on a real-time axis, as a local clock reading with as many
 * fractional digits as the stretch in view needs: whole seconds for ten
 * seconds and more, then one digit per tenfold narrower window, down to
 * milliseconds.
 *
 * 日本語
 * 実時刻軸上の瞬間を、表示中の幅に必要な桁数の小数秒を持つローカル時刻で表す: 窓が 10 秒以上なら秒単位、
 * 窓が 10 分の 1 狭くなるごとに 1 桁ずつ増やし、最大ミリ秒まで。
 */
export function formatClockTime(
  epochMs: number,
  windowMs: number,
  language: string,
): string {
  const digits =
    windowMs >= 10_000 ? 0 : windowMs >= 1_000 ? 1 : windowMs >= 100 ? 2 : 3;
  return new Intl.DateTimeFormat(language, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    ...(digits > 0 ? { fractionalSecondDigits: digits as 1 | 2 | 3 } : {}),
  }).format(epochMs);
}

/** A point on the axis, as the model's mode names one. （モデルのモードに応じた軸上の 1 点の表記。clock なら時刻、active なら経過時間） */
export function formatTimelinePoint(
  model: Pick<TimelineModel, 'mode' | 'originMs'> | undefined,
  ms: number,
  windowMs: number,
  language: string,
): string {
  return model?.mode === 'clock'
    ? formatClockTime(model.originMs + ms, windowMs, language)
    : formatWindowTime(ms, windowMs);
}

// 【補足】スパン 1 本のスタイル。CSS カスタムプロパティ（--left, --width, --stack, --ttft）で位置・幅・
// 重なり順・TTFT（最初のトークンまで）の区切り位置を渡し、実際の描画は CSS 側が行う。
function spanStyle(span: TimelineSpan, total: number): CSSProperties {
  const length = span.end - span.start;
  const share = total > 0 ? length / total : 0;
  const style: Record<string, string> = {
    '--left': exactPercent(total > 0 ? (span.start / total) * 100 : 0),
    '--width': exactPercent(share * 100),
    // Calls running side by side share a lane, and a long one drawn after a
    // short one would cover it completely. Shorter spans stack higher, so
    // every one stays visible and clickable.
    // （並行して動く呼び出しは同じレーンを共有し、短いスパンの後に描いた長いスパンが短い方を完全に覆ってしまう。
    // 短いスパンほど上に重ねることで、すべてが見えてクリックできる状態を保つ）
    '--stack': String(1 + Math.round((1 - share) * 1000)),
  };
  if (span.ttftEnd !== undefined && length > 0) {
    style['--ttft'] = exactPercent(
      ((span.ttftEnd - span.start) / length) * 100,
    );
  }
  return style as CSSProperties;
}

// 【補足】概観ストリップ本体。ポインター操作は ref（gestureRef / panRef）で追跡し、ドラッグ中の範囲だけを
// state（draft）に持って再描画する。ズーム・パンは viewportControl.applyViewport で親に確定させる。
export function TrajectoryOverview({
  model,
  viewportControl,
  notice,
  selectedKey,
  onSelect,
  describe,
  range,
  onRangeChange,
  onModeChange,
}: TrajectoryOverviewProps) {
  const { t, language } = useI18n();
  const clock = model?.mode === 'clock';
  // What the status line says after the reader's last action. A switch of
  // mode lays the axis out afresh and drops any zoom, so it is the switch that
  // has to be said, not the zoom going away.
  //
  // 日本語
  // 読み手の直前の操作の後に状態行（読み上げ）が何を言うか。モード切り替えは軸を新たに配置し直してズームも
  // 解除するので、伝えるべきはズーム解除ではなく切り替えのほうである。
  const [lastAction, setLastAction] = useState<'zoom' | 'mode' | undefined>(
    undefined,
  );
  const busy = model ? formatDuration(model.total) : undefined;
  const plotRef = useRef<HTMLDivElement | null>(null);
  const gestureRef = useRef<Gesture | null>(null);
  const panRef = useRef<Pan | null>(null);
  const [draft, setDraft] = useState<TimelineRange | undefined>(undefined);
  const [panning, setPanning] = useState(false);
  const total = model?.total ?? 0;

  const {
    viewport,
    currentView,
    applyViewport: commitViewport,
  } = viewportControl;
  const vStart = viewport?.start ?? 0;
  const vLength = viewport ? viewport.end - viewport.start : total;
  // 【補足】イベントリスナー内から最新の model を読むための ref（古いクロージャーの値を使わないため）。
  const modelRef = useRef(model);
  useLayoutEffect(() => {
    modelRef.current = model;
  }, [model]);
  const applyViewport = useCallback(
    (next: Viewport | undefined) => {
      setLastAction('zoom');
      commitViewport(next);
    },
    [commitViewport],
  );

  /** Where along the track a pointer is, clamped to the track's ends. （トラック上でのポインター位置（0〜1）。両端で制限する） */
  const fractionAt = useCallback((clientX: number): number => {
    const rect = plotRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return 0;
    return clamp01((clientX - rect.left) / rect.width);
  }, []);

  /** The domain point under a pointer, through the current viewport. （現在の表示範囲を通して見た、ポインター下の領域上の点（ms）） */
  const msAt = useCallback(
    (clientX: number): number => {
      const { start, length } = currentView();
      return start + fractionAt(clientX) * length;
    },
    [currentView, fractionAt],
  );

  const rangeBetween = (a: number, b: number): TimelineRange => ({
    start: Math.min(a, b),
    end: Math.max(a, b),
  });

  /**
   * Scale the visible length by `factor` around a domain point that stays at
   * `fraction` of the width. Reports whether anything changed, so a wheel that
   * could not zoom further is left to scroll the page.
   *
   * 日本語
   * 幅の `fraction` の位置に留まる領域上の点を中心に、表示幅を `factor` 倍にする。変化があったかを返すので、
   * それ以上ズームできないホイール操作はページのスクロールに任せられる。
   */
  const zoomBy = useCallback(
    (factor: number, anchorMs: number, fraction: number): boolean => {
      const whole = modelRef.current?.total ?? 0;
      const { start, length } = currentView();
      const next = placeViewport(whole, anchorMs, fraction, length * factor);
      const nextStart = next?.start ?? 0;
      const nextLength = next ? next.end - next.start : whole;
      if (nextStart === start && nextLength === length) return false;
      applyViewport(next);
      return true;
    },
    [applyViewport, currentView],
  );

  /** Slide a zoomed viewport by `deltaMs`; the whole run does not slide. （ズーム中の表示範囲を `deltaMs` だけずらす。全体表示はずらせない） */
  const panBy = useCallback(
    (fromStart: number, length: number, deltaMs: number): boolean => {
      const whole = modelRef.current?.total ?? 0;
      // At the whole run the clamp pins the start at 0, which is no change.
      // （全体表示では制限により開始位置が 0 に固定されるので、変化なしとなる）
      const start = Math.min(whole - length, Math.max(0, fromStart + deltaMs));
      if (start === currentView().start) return false;
      applyViewport({ start, end: start + length });
      return true;
    },
    [applyViewport, currentView],
  );

  const hasModel = model !== undefined;
  useEffect(() => {
    const plot = plotRef.current;
    if (!plot) return;
    // Attached by hand: React's own wheel listener is passive, and a wheel
    // that zooms the strip must not also scroll the page under it.
    // （手動で登録する: React 自身の wheel リスナーは passive で preventDefault できず、ストリップを
    // ズームしたホイール操作で下のページまでスクロールしてはならないため）
    const onWheel = (event: WheelEvent) => {
      // A pinch on a trackpad, and Ctrl with the wheel, are the browser's page
      // zoom. Someone enlarging the page must get the page enlarged, not the
      // strip under their pointer.
      // （トラックパッドのピンチや Ctrl+ホイールはブラウザーのページズーム。ページを拡大したい人には、
      // ポインター下のストリップではなくページを拡大させる）
      if (event.ctrlKey) return;
      if (gestureRef.current || panRef.current) return;
      const width = plot.getBoundingClientRect().width;
      const dx = wheelPixels(event.deltaX, event.deltaMode, width);
      const dy = wheelPixels(event.deltaY, event.deltaMode, width);
      let changed = false;
      if (Math.abs(dx) > Math.abs(dy)) {
        // A sideways swipe on a trackpad pans, once there is anywhere to go.
        // （トラックパッドの横スワイプは、移動できる余地があればパンする）
        const { start, length } = currentView();
        changed = width > 0 && panBy(start, length, (dx / width) * length);
      } else if (dy !== 0) {
        const fraction = fractionAt(event.clientX);
        changed = zoomBy(
          Math.exp(dy * ZOOM_PER_WHEEL_PX),
          msAt(event.clientX),
          fraction,
        );
      }
      if (changed) event.preventDefault();
    };
    plot.addEventListener('wheel', onWheel, { passive: false });
    return () => plot.removeEventListener('wheel', onWheel);
  }, [hasModel, currentView, fractionAt, msAt, panBy, zoomBy]);

  // A row selected in the table, or from the keyboard, may be one the zoomed
  // strip is not showing. Its span is the strip's only record of where that
  // row sits in the run, so the view slides to take it in — only when it is
  // out of view, the way the table scrolls, so that stepping through spans
  // already in view never moves the strip under the reader.
  //
  // 日本語
  // 表やキーボードで選ばれた行が、ズーム中のストリップに映っていないことがある。その行が実行のどこに
  // あるかをストリップ上で示すのはスパンだけなので、表示範囲をずらしてそれを含める。ただし表のスクロールと
  // 同様に範囲外のときだけにし、既に見えているスパンをたどる間にストリップが勝手に動かないようにする。
  // 【補足】ずらす先は、スパンが左側にあればその開始の少し手前、右側にあればその終了が少し内側に来る位置
  // （表示幅の 10% の余白）。
  useEffect(() => {
    if (selectedKey === undefined || model === undefined) return;
    const span = model.spans.find(
      (candidate) => candidate.rowKey === selectedKey,
    );
    if (!span) return;
    const { start, length } = currentView();
    if (length >= model.total) return;
    const end = start + length;
    if (span.end >= start && span.start <= end) return;
    const margin = length * 0.1;
    const target =
      span.end < start ? span.start - margin : span.end - length + margin;
    panBy(start, length, target - start);
  }, [selectedKey, model, currentView, panBy]);

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    // One press at a time: a right press during a left drag, or the other way
    // round, is ignored rather than allowed to steal the capture.
    // （押下は一度に 1 つ: 左ドラッグ中の右押下やその逆は、ポインターキャプチャーを奪わせずに無視する）
    // 【補足】button: 0=左、2=右。右はパン用、左はクリック選択または範囲ドラッグ用の状態を ref に記録する。
    if (gestureRef.current || panRef.current) return;
    if (event.button === 2) {
      const { start, length } = currentView();
      panRef.current = {
        pointerId: event.pointerId,
        anchorX: event.clientX,
        start,
        length,
        panned: false,
      };
      const element = event.currentTarget;
      if (typeof element.setPointerCapture === 'function') {
        element.setPointerCapture(event.pointerId);
      }
      return;
    }
    if (event.button !== 0) return;
    const target = event.target instanceof Element ? event.target : null;
    const spanKey =
      target?.closest<HTMLElement>('[data-row-key]')?.dataset['rowKey'];
    gestureRef.current = {
      pointerId: event.pointerId,
      anchorX: event.clientX,
      anchorMs: msAt(event.clientX),
      spanKey,
      dragging: false,
    };
    // Captured, so a drag that leaves the strip keeps reporting to it and its
    // release is not lost to whatever is under the pointer by then. A captured
    // release is aimed at the track, not the span it started on — which is why
    // the span is remembered here.
    //
    // 日本語
    // ポインターをキャプチャーすることで、ストリップの外に出たドラッグもストリップへ通知され続け、離した
    // イベントがその時ポインター下にある別の要素に奪われない。キャプチャー中の pointerup の対象は開始時の
    // スパンではなくトラックになるため、ここでスパンを記録しておく。
    const element = event.currentTarget;
    if (typeof element.setPointerCapture === 'function') {
      element.setPointerCapture(event.pointerId);
    }
    event.preventDefault();
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const pan = panRef.current;
    if (pan && pan.pointerId === event.pointerId) {
      const dx = event.clientX - pan.anchorX;
      // Below the drag threshold a right press is still a click.
      // （ドラッグ閾値未満なら右押下はまだクリック扱い）
      if (!pan.panned && Math.abs(dx) < DRAG_THRESHOLD_PX) return;
      const width = plotRef.current?.getBoundingClientRect().width ?? 0;
      // Dragging right brings earlier time into view.
      // （右へドラッグすると、より前の時間が見えるようになる）
      if (
        width > 0 &&
        panBy(pan.start, pan.length, (-dx / width) * pan.length) &&
        !pan.panned
      ) {
        pan.panned = true;
        setPanning(true);
      }
      return;
    }
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    if (
      !gesture.dragging &&
      Math.abs(event.clientX - gesture.anchorX) >= DRAG_THRESHOLD_PX
    ) {
      gesture.dragging = true;
    }
    if (gesture.dragging) {
      setDraft(rangeBetween(gesture.anchorMs, msAt(event.clientX)));
    }
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const pan = panRef.current;
    if (pan && pan.pointerId === event.pointerId) {
      panRef.current = null;
      setPanning(false);
      // A right press that moved the view was a pan, and leaves the selection
      // alone. Any other — still, or travelling where nothing could move —
      // was a right click, and clears it as a right click always has.
      // （表示を動かした右押下はパンなので選択はそのまま。それ以外（静止、または何も動かせない状態での移動）は
      // 右クリックであり、従来どおり選択を解除する）
      if (!pan.panned) onRangeChange(undefined);
      return;
    }
    // 【補足】左押下の終了: ドラッグなら範囲を確定、スパン上のクリックなら選択、空白のクリックなら範囲解除。
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    gestureRef.current = null;
    setDraft(undefined);
    if (gesture.dragging) {
      onRangeChange(rangeBetween(gesture.anchorMs, msAt(event.clientX)));
    } else if (gesture.spanKey !== undefined) {
      onSelect(gesture.spanKey);
    } else {
      onRangeChange(undefined);
    }
  };

  /** The press ended without a release of its own; commit nothing. （押下が自身の pointerup 無しに終わった（pointercancel など）。何も確定しない） */
  const abandon = () => {
    gestureRef.current = null;
    panRef.current = null;
    setDraft(undefined);
    setPanning(false);
  };

  // The browser's menu is kept away here, and a plain right click is left to
  // the right button's release, which knows whether the press panned: on Linux
  // and macOS the menu event fires on the press, before anyone can tell.
  //
  // A right press during a left drag is different. A second button pressed
  // while one is held raises no pointerdown or pointerup of its own, only this
  // menu event, so this is the one place that can hear a right click meant to
  // abandon the drag.
  //
  // 日本語
  // ここではブラウザーのコンテキストメニューを出さず、単純な右クリックは右ボタンの pointerup に任せる
  // （そこでパンしたかどうかが分かる。Linux と macOS では、判断できる前の押下時点でメニューイベントが発生する）。
  //
  // 左ドラッグ中の右押下は別扱い。ボタンを押したまま 2 つ目のボタンを押しても pointerdown / pointerup は
  // 発生せずこのメニューイベントだけが来るので、ドラッグを取りやめるための右クリックを検知できるのはここだけ。
  const onContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (gestureRef.current) {
      abandon();
      onRangeChange(undefined);
    }
  };

  const zoomed = viewport !== undefined;
  const atNarrowest = vLength <= narrowestLength(total);
  const centre = vStart + vLength / 2;
  const notch = Math.exp(WHEEL_NOTCH_PX * ZOOM_PER_WHEEL_PX);
  // Written as real properties, not custom ones: a custom property inherits,
  // so changing it restyles every span below on every frame of a pan, which
  // measured at a third of the frame time with a thousand spans. These
  // resolve against the fixed-width track, so rounding them is harmless.
  //
  // 日本語
  // カスタムプロパティではなく通常のプロパティ（left / width）で書く: カスタムプロパティは継承されるため、
  // 変更するとパンの毎フレームで配下のすべてのスパンのスタイルが再計算され、スパン 1000 本で
  // フレーム時間の 1/3 を消費すると計測された。これらは固定幅のトラックに対して解決されるので丸めても問題ない。
  // 【補足】レイヤー（domain）は left = -(表示開始 / 表示幅)、width = 全体 / 表示幅 の割合で置かれ、
  // ズーム・パンはこのレイヤーを動かし伸ばすだけで実現する。
  const domainStyle: CSSProperties = {
    left: percent(vLength > 0 ? -(vStart / vLength) * 100 : 0),
    width: percent(vLength > 0 ? (total / vLength) * 100 : 100),
  };
  const pointAt = (ms: number, windowMs: number): string =>
    formatTimelinePoint(model, ms, windowMs, language);
  const windowFrom = pointAt(vStart, vLength);
  const windowTo = pointAt(vStart + vLength, vLength);
  const elapsed = busy;
  const activeText = model ? formatDuration(model.activeMs) : undefined;

  // 【補足】表示する範囲選択はドラッグ中の draft を優先する。inside は範囲内の行キー集合で、範囲外のスパンを
  // 薄く表示（data-dimmed）するのに使う。
  const shown = draft ?? range;
  const inside = useMemo(
    () => (model && shown ? rowKeysInRange(model, shown) : undefined),
    [model, shown],
  );

  // 【補足】下の JSX 内の英語コメントの訳:
  // - 描画レイヤー部分: 「描くものはすべてこのレイヤーに入れ、実行全体に対するパーセントで配置する。
  //   ズームとパンはレイヤーを移動・伸縮するだけなので、スパンを 1 本も再配置しなくてよい」。
  // - 状態読み上げ部分: 「軸は支援技術から隠しており、グループ名はフォーカスが入ったときにしか読まれない
  //   （押したボタンで既に入っている）。そこでズーム先の範囲はここで控えめ（polite）に読み上げ、
  //   全体表示では何も言わない」。
  return (
    <div
      className={styles.overview}
      data-testid="trajectory-overview"
      {...(model
        ? {
            // A group rather than an image: the zoom buttons live inside it,
            // and an image's children are hidden from assistive technology.
            // （role は image ではなく group: 内部にズームボタンがあり、image の子要素は支援技術から隠されるため）
            role: 'group',
            'aria-label':
              (clock
                ? t('trajectory.clock.label', {
                    spans: model.spans.length,
                    elapsed: elapsed ?? '',
                    active: activeText ?? '',
                  })
                : t('trajectory.overview.label', {
                    spans: model.spans.length,
                    busy: busy ?? '',
                  })) +
              (range
                ? t('trajectory.range.aria', {
                    from: clock
                      ? pointAt(range.start, range.end - range.start)
                      : formatDuration(range.start),
                    to: clock
                      ? pointAt(range.end, range.end - range.start)
                      : formatDuration(range.end),
                  })
                : '') +
              (viewport
                ? t('trajectory.zoom.aria', { from: windowFrom, to: windowTo })
                : ''),
          }
        : {})}
    >
      {model ? (
        <>
          <div className={styles.labels} aria-hidden="true">
            <span>{t('trajectory.overview.lane.requests')}</span>
            <span>{t('trajectory.overview.lane.tools')}</span>
            <span>{t('trajectory.overview.lane.subagents')}</span>
          </div>
          <div
            ref={plotRef}
            className={styles.plot}
            aria-hidden="true"
            data-testid="trajectory-plot"
            data-from={viewport?.start ?? 0}
            data-to={viewport?.end ?? model?.total ?? 0}
            data-panning={panning ? 'true' : undefined}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={abandon}
            onContextMenu={onContextMenu}
          >
            {/* Everything drawn sits in this layer, placed in percent of the
                whole run. Zooming and panning move and stretch the layer, so
                not one span has to be placed again. */}
            <div
              className={styles.domain}
              data-testid="trajectory-domain"
              data-zoomed={zoomed ? 'true' : undefined}
              style={domainStyle}
            >
              {shown && (
                <div
                  className={styles.selection}
                  data-testid="trajectory-range"
                  data-draft={draft ? 'true' : undefined}
                  style={
                    {
                      '--left': exactPercent(
                        total > 0 ? (shown.start / total) * 100 : 0,
                      ),
                      '--width': exactPercent(
                        total > 0
                          ? ((shown.end - shown.start) / total) * 100
                          : 0,
                      ),
                    } as CSSProperties
                  }
                />
              )}
              {model.turnMarks.map((mark) => (
                <span
                  key={mark.turnIndex}
                  className={styles.turnMark}
                  data-testid="trajectory-turn-mark"
                  style={
                    {
                      '--left': exactPercent(
                        model.total > 0 ? (mark.at / model.total) * 100 : 0,
                      ),
                    } as CSSProperties
                  }
                />
              ))}
              {model.spans.map((span) => (
                <span
                  key={span.rowKey}
                  className={styles.span}
                  data-testid="trajectory-span"
                  data-row-key={span.rowKey}
                  data-lane={span.lane}
                  data-error={span.error ? 'true' : undefined}
                  data-ttft={span.ttftEnd !== undefined ? 'true' : undefined}
                  data-current={
                    span.rowKey === selectedKey ? 'true' : undefined
                  }
                  data-dimmed={
                    inside &&
                    !inside.has(span.rowKey) &&
                    span.rowKey !== selectedKey
                      ? 'true'
                      : undefined
                  }
                  title={describe(span)}
                  style={spanStyle(span, model.total)}
                />
              ))}
            </div>
          </div>
          <div className={styles.axis}>
            <span aria-hidden="true" data-testid="trajectory-overview-from">
              {clock || vStart > 0 ? windowFrom : '0'}
            </span>
            <span className={styles.axisEnd}>
              <span aria-hidden="true" data-testid="trajectory-overview-busy">
                {clock
                  ? zoomed
                    ? windowTo
                    : t('trajectory.clock.window', {
                        elapsed: elapsed ?? '',
                        active: activeText ?? '',
                      })
                  : zoomed
                    ? t('trajectory.zoom.window', {
                        to: windowTo,
                        busy: busy ?? '',
                      })
                    : t('trajectory.overview.busy', { duration: busy ?? '' })}
              </span>
            </span>
          </div>
          <div className={styles.controls}>
            <div
              className={styles.modeGroup}
              role="group"
              aria-label={t('trajectory.mode.group')}
            >
              <button
                type="button"
                className={styles.modeButton}
                data-testid="trajectory-mode-active"
                aria-pressed={!clock}
                aria-label={t('trajectory.mode.active')}
                title={t('trajectory.mode.active')}
                onClick={() => {
                  setLastAction('mode');
                  onModeChange('active');
                }}
              >
                {t('trajectory.mode.active.short')}
              </button>
              <button
                type="button"
                className={styles.modeButton}
                data-testid="trajectory-mode-clock"
                aria-pressed={clock}
                aria-label={t('trajectory.mode.clock')}
                title={t('trajectory.mode.clock')}
                onClick={() => {
                  setLastAction('mode');
                  onModeChange('clock');
                }}
              >
                {t('trajectory.mode.clock.short')}
              </button>
            </div>
            <div className={styles.zoomGroup}>
              <button
                type="button"
                className={styles.zoomButton}
                data-testid="trajectory-zoom-in"
                aria-label={t('trajectory.zoom.in')}
                title={t('trajectory.zoom.in')}
                aria-disabled={atNarrowest ? true : undefined}
                onClick={() => {
                  zoomBy(1 / notch, centre, 0.5);
                }}
              >
                <ZoomInIcon size={10} strokeWidth={1.8} aria-hidden="true" />
              </button>
              <button
                type="button"
                className={styles.zoomButton}
                data-testid="trajectory-zoom-out"
                aria-label={t('trajectory.zoom.out')}
                title={t('trajectory.zoom.out')}
                aria-disabled={zoomed ? undefined : true}
                onClick={() => {
                  zoomBy(notch, centre, 0.5);
                }}
              >
                <ZoomOutIcon size={10} strokeWidth={1.8} aria-hidden="true" />
              </button>
              <button
                type="button"
                className={styles.zoomButton}
                data-testid="trajectory-zoom-reset"
                aria-label={t('trajectory.zoom.reset')}
                title={t('trajectory.zoom.reset')}
                aria-disabled={zoomed ? undefined : true}
                onClick={() => {
                  if (zoomed) applyViewport(undefined);
                }}
              >
                <Maximize2Icon size={10} strokeWidth={1.8} aria-hidden="true" />
              </button>
            </div>
          </div>
          <div className={styles.legend}>
            <span>
              <i className={styles.ttftKey} />
              {t('trajectory.legend.ttft')}
            </span>
            <span>
              <i className={styles.afterKey} />
              {t('trajectory.legend.after')}
            </span>
            <span>
              <i className={styles.errorKey} aria-hidden="true">
                <XIcon size={11} strokeWidth={2.5} />
              </i>
              {t('trajectory.legend.error')}
            </span>
          </div>
          {/* The axis is hidden from assistive technology, and the group's
              name is read only when focus enters it — which it already has,
              on the button just pressed. So the stretch a zoom lands on is
              said here, politely, and said nothing about at the whole run. */}
          <span
            className={styles.srOnly}
            role="status"
            data-testid="trajectory-zoom-status"
          >
            {lastAction === 'mode'
              ? t(
                  clock
                    ? 'trajectory.clock.status'
                    : 'trajectory.active.status',
                )
              : zoomed
                ? t('trajectory.zoom.status', {
                    from: windowFrom,
                    to: windowTo,
                    busy: busy ?? '',
                  })
                : ''}
          </span>
        </>
      ) : notice ? (
        <div className={styles.notice} role="status">
          {notice}
        </div>
      ) : null}
    </div>
  );
}
