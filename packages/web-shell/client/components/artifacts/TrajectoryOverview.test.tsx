// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import {
  TrajectoryOverview,
  exactPercent,
  formatClockTime,
  formatWindowTime,
  type TrajectoryOverviewProps,
} from './TrajectoryOverview';
import type {
  TimelineModel,
  TimelineSpan,
} from '../../trajectory/buildTimeline';
import type { TrajectoryRow } from '../../trajectory/types';
import { useTimelineViewport } from '../../trajectory/useTimelineViewport';

// 【補足】このファイルの役割: TrajectoryOverview.tsx（軌跡パネル上部の概観ストリップ。LLM リクエスト・ツール・
// サブエージェントの実行区間＝スパンを時間軸上に横棒で描く。TrajectoryPanel.tsx から描画される）の DOM テスト。
// 主な検証対象:
//   - スパンの配置（全体に対する % 位置・幅）、レーン、失敗・ターン開始の印、選択中の行の強調
//   - 左ドラッグによる時間範囲の選択・クリア、右クリック、キャンセル
//   - ズーム（ホイール・ボタン）とパン（横スワイプ・右ドラッグ）、表示範囲の読み上げ
//   - 「アクティブ時間（active）/ 実時刻（clock）」モードの切り替えと時刻表示
//   - formatWindowTime / exactPercent / formatClockTime の書式
// jsdom はレイアウトを計算しないため、getBoundingClientRect を差し替えてトラックの位置・幅を与え、
// ポインターやホイールのイベントを直接 dispatch して操作を再現する。
// 【補足】IS_REACT_ACT_ENVIRONMENT を true にすると、React が act() の外での状態更新を警告するテスト環境として動く。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】描画したルートとコンテナを記録し、afterEach でアンマウント・削除する（テスト間の汚染防止）。
const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted) {
    act(() => root.unmount());
    container.remove();
  }
  mounted.length = 0;
});

/** Render the last mounted overview again with new props, same root. （最後に描画した概観ストリップを、同じルートのまま新しい props で再描画する） */
let rerender: (props: Partial<TrajectoryOverviewProps>) => void = () => {};

// 【補足】新しいルートに概観ストリップを描画し、rerender が「このルートへ props を変えて再描画」するよう差し替える。
function render(props: Partial<TrajectoryOverviewProps>): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  rerender = (next) => draw(root, next);
  draw(root, props);
  return container;
}

// 【補足】実際の表示範囲（viewport）フック useTimelineViewport（trajectory/useTimelineViewport.ts）を使って
// TrajectoryOverview を包むラッパー。ズーム状態をフックに持たせ、本番に近い組み合わせで検証する。
// 各コールバックは既定で何もしない関数で、テストが props で上書きする。describe はスパンの title（説明文）を作る関数。
function ControlledOverview(props: Partial<TrajectoryOverviewProps>) {
  const viewportControl = useTimelineViewport(props.model);
  return (
    <TrajectoryOverview
      model={undefined}
      viewportControl={viewportControl}
      onSelect={() => {}}
      onRangeChange={() => {}}
      onModeChange={() => {}}
      describe={(span) => `about ${span.rowKey}`}
      {...props}
    />
  );
}

// 【補足】act() 内で I18nProvider（英語）付きで描画する。act で包むと、描画とそれに伴う effect が完了してから戻る。
function draw(root: Root, props: Partial<TrajectoryOverviewProps>) {
  act(() => {
    root.render(
      <I18nProvider language="en">
        <ControlledOverview {...props} />
      </I18nProvider>,
    );
  });
}

// 【補足】スパンが参照するダミーの行。`as unknown as TrajectoryRow` は必須項目を省くための二段キャスト。
const ROW = { kind: 'message', key: 'x' } as unknown as TrajectoryRow;

// 【補足】スパン（TimelineSpan）のフィクスチャ。over で一部の項目（rowKey / lane / start / end / ttftEnd / error）を上書きする。
function span(over: Partial<TimelineSpan>): TimelineSpan {
  return {
    rowKey: 'r',
    row: ROW,
    lane: 0,
    start: 0,
    end: 100,
    error: false,
    ...over,
  };
}

// 【補足】アクティブ時間（active）モードの基本モデル。合計 2000ms に 3 本のスパン:
//   req（レーン 0、0–1000ms、最初のトークン 400ms）、tool（レーン 1、1000–1500ms）、sub（レーン 2、1500–2000ms、失敗）。
// ターン 2 の開始が 1500ms。
const MODEL: TimelineModel = {
  spans: [
    span({ rowKey: 'req', lane: 0, start: 0, end: 1000, ttftEnd: 400 }),
    span({ rowKey: 'tool', lane: 1, start: 1000, end: 1500 }),
    span({ rowKey: 'sub', lane: 2, start: 1500, end: 2000, error: true }),
  ],
  turnMarks: [{ turnIndex: 2, at: 1500 }],
  mode: 'active',
  total: 2000,
  activeMs: 2000,
  originMs: 0,
  droppedRows: 0,
};

/** Where the clock-mode fixture starts, as a local wall-clock moment. （実時刻モード用フィクスチャの開始時刻。ローカル時刻の瞬間として表す） */
const ORIGIN = new Date(2026, 8, 24, 14, 5, 6).getTime();

/**
 * Two turns a minute apart, on a real-time axis: a request and its tool, then
 * nearly a minute of nothing, then a failed subagent request.
 *
 * 日本語
 * 1 分間隔の 2 つのターンを実時間軸で表したもの: リクエストとそのツール、続いて 1 分近く何もない時間、
 * そして失敗したサブエージェントのリクエスト。
 * 【補足】実時刻（clock）モード用。activeMs（実際に動いていた時間）は 1750ms だが、total（経過）は 60,500ms。
 */
const CLOCK_MODEL: TimelineModel = {
  spans: [
    span({ rowKey: 'req', lane: 0, start: 0, end: 1000, ttftEnd: 400 }),
    span({ rowKey: 'tool', lane: 1, start: 1000, end: 1250 }),
    span({
      rowKey: 'sub',
      lane: 2,
      start: 60_000,
      end: 60_500,
      error: true,
    }),
  ],
  turnMarks: [{ turnIndex: 2, at: 60_000 }],
  mode: 'clock',
  total: 60_500,
  activeMs: 1750,
  originMs: ORIGIN,
  droppedRows: 0,
};

/** The clock reading a test expects, spelt out apart from the code. （テストが期待する時計の表示。実装とは別に組み立てたもの） */
// 【補足】実装とは独立に Intl.DateTimeFormat で「HH:MM:SS(.小数)」を組み立てる。digits は小数秒の桁数。
// hourCycle: 'h23' で 0〜23 時表記にする（真夜中を 24 と表示しないため）。
function clockReading(epochMs: number, digits: 0 | 1 | 2 | 3): string {
  return new Intl.DateTimeFormat('en', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    ...(digits > 0 ? { fractionalSecondDigits: digits } : {}),
  }).format(epochMs);
}

/** Track geometry the pointer maths reads; jsdom lays nothing out. （ポインター位置の計算が読むトラックの寸法。jsdom は何もレイアウトしないので固定値を与える） */
const PLOT_LEFT = 50;
const PLOT_WIDTH = 400;

/**
 * jsdom has no PointerEvent, and React only reads the native event's type, so
 * a MouseEvent of the pointer type reaches `onPointer*` with the fields set.
 *
 * 日本語
 * jsdom には PointerEvent が無く、React はネイティブイベントの type しか見ないので、ポインター用の type を持つ
 * MouseEvent なら、必要なフィールドを設定したまま `onPointer*` ハンドラーに届く。
 * 【補足】pointerId は MouseEvent に無いので Object.defineProperty で後から付ける（ポインターキャプチャ等で使われる）。
 * button は 0 = 左ボタン、2 = 右ボタン。
 */
function pointer(
  target: Element,
  type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel',
  clientX: number,
  button = 0,
) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX,
    button,
  });
  Object.defineProperty(event, 'pointerId', { value: 1 });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

// 【補足】プロット領域（トラック）要素を取得し、getBoundingClientRect を固定値（左 50px・幅 400px）を返すよう差し替える。
// 実装はこの矩形からポインター位置を時間に換算する。`as DOMRect` は必要なプロパティだけのオブジェクトを DOMRect として扱う型アサーション。
function plotOf(container: HTMLElement): HTMLElement {
  const plot = container.querySelector<HTMLElement>(
    '[data-testid="trajectory-plot"]',
  )!;
  plot.getBoundingClientRect = () =>
    ({
      left: PLOT_LEFT,
      width: PLOT_WIDTH,
      top: 0,
      height: 48,
      right: PLOT_LEFT + PLOT_WIDTH,
      bottom: 48,
      x: PLOT_LEFT,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect;
  return plot;
}

/** Client x of a point `fraction` of the way along the track. （トラックの左端から割合 `fraction` の位置のクライアント X 座標） */
const at = (fraction: number) => PLOT_LEFT + fraction * PLOT_WIDTH;

/** A wheel turn over the track; returns the event to read `defaultPrevented`. （トラック上でホイールを回す。`defaultPrevented` を読めるようイベントを返す） */
function wheel(
  target: Element,
  clientX: number,
  delta: {
    deltaX?: number;
    deltaY?: number;
    deltaMode?: number;
    ctrlKey?: boolean;
  },
): WheelEvent {
  const event = new WheelEvent('wheel', {
    bubbles: true,
    cancelable: true,
    clientX,
    ctrlKey: delta.ctrlKey ?? false,
    deltaX: delta.deltaX ?? 0,
    deltaY: delta.deltaY ?? 0,
    deltaMode: delta.deltaMode ?? 0,
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

// 【補足】ズームで伸縮する描画レイヤー（ドメイン層）要素を取得する。
function domainOf(container: HTMLElement): HTMLElement {
  return container.querySelector<HTMLElement>(
    '[data-testid="trajectory-domain"]',
  )!;
}

// 【補足】ドメイン層の left / width（トラック幅に対する %）とズーム中かどうかを返す。ズームとパンの結果をこれで検査する。
// 例: 幅 182.212% はトラックに全体の約 55% だけが見えている状態、left が負なら左側が画面外にある。
const layer = (container: HTMLElement) => {
  const domain = domainOf(container);
  return {
    left: domain.style.left,
    width: domain.style.width,
    zoomed: domain.dataset['zoomed'] === 'true',
  };
};

// 【補足】ズームイン / ズームアウト / リセットのボタンを取得するヘルパー。
const button = (container: HTMLElement, name: 'in' | 'out' | 'reset') =>
  container.querySelector<HTMLButtonElement>(
    `[data-testid="trajectory-zoom-${name}"]`,
  )!;

// 【補足】overviewOf は概観ストリップの外枠、spansOf は描画されたスパン要素の配列を返す。
const overviewOf = (container: HTMLElement) =>
  container.querySelector<HTMLElement>('[data-testid="trajectory-overview"]');
const spansOf = (container: HTMLElement) =>
  Array.from(
    container.querySelectorAll<HTMLElement>('[data-testid="trajectory-span"]'),
  );

describe('TrajectoryOverview', () => {
  // 【補足】読み込み中・描画対象なし（notice）・描画ありのどの状態でも、同じクラスの外枠を描画することの検証。
  // 外枠の高さが固定なので、状態が切り替わっても下の一覧がずれない（レイアウトシフト防止）。
  it('keeps the same box whether it is loading, has nothing to draw, or draws', () => {
    // The box is what holds the rows below it still, so every state must
    // render it — with the same class, which is where its fixed height lives.
    // 外枠が下の行を動かさずに保つ役目を持つので、どの状態でもそれを描画しなければならない。
    // しかも同じクラスで（固定の高さはそのクラスに定義されている）。
    const loading = overviewOf(render({}));
    const notice = overviewOf(render({ notice: 'Nothing timed.' }));
    const drawn = overviewOf(render({ model: MODEL }));

    for (const box of [loading, notice, drawn]) expect(box).not.toBeNull();
    expect(
      new Set([loading, notice, drawn].map((box) => box!.className)).size,
    ).toBe(1);
    expect(notice!.textContent).toBe('Nothing timed.');
    expect(spansOf(notice!.parentElement!)).toHaveLength(0);
  });

  // 【補足】スパンの位置・幅がアクティブ時間全体（2000ms）に対する割合で CSS 変数（--left / --width）に入り、
  // 最初のトークンまでの位置（--ttft）はスパン自身の長さに対する割合（400 / 1000 = 40%）であることの検証。
  it('places each span by its share of the active time', () => {
    const [req, tool, sub] = spansOf(render({ model: MODEL }));

    expect(req!.style.getPropertyValue('--left')).toBe('0%');
    expect(req!.style.getPropertyValue('--width')).toBe('50%');
    expect(req!.style.getPropertyValue('--ttft')).toBe('40%');
    expect(tool!.style.getPropertyValue('--left')).toBe('50%');
    expect(tool!.style.getPropertyValue('--width')).toBe('25%');
    expect(tool!.style.getPropertyValue('--ttft')).toBe('');
    expect(sub!.style.getPropertyValue('--left')).toBe('75%');
  });

  // 【補足】スパンがレーン（data-lane）ごとに配置され、TTFT 付き・失敗の印と、ターン開始マーク（1500ms → 75%）が付くことの検証。
  it('puts spans on their lanes and marks failures and turn starts', () => {
    const container = render({ model: MODEL });
    const [req, tool, sub] = spansOf(container);

    expect([req, tool, sub].map((el) => el!.dataset['lane'])).toEqual([
      '0',
      '1',
      '2',
    ]);
    expect(req!.dataset['ttft']).toBe('true');
    expect(sub!.dataset['error']).toBe('true');
    expect(tool!.dataset['error']).toBeUndefined();
    const marks = container.querySelectorAll<HTMLElement>(
      '[data-testid="trajectory-turn-mark"]',
    );
    expect(marks).toHaveLength(1);
    expect(marks[0]!.style.getPropertyValue('--left')).toBe('75%');
  });

  // 【補足】表示する時間はセッションを開いていた時間ではなく、実際に何かが動いていた時間（アクティブ時間 2.0s）であり、
  // 支援技術向けの aria-label にもレコード数とともに含まれることの検証。
  it('says how long things were running, not how long the session was open', () => {
    const container = render({ model: MODEL });
    expect(
      container.querySelector('[data-testid="trajectory-overview-busy"]')
        ?.textContent,
    ).toBe('2.0s active');
    expect(overviewOf(container)!.getAttribute('aria-label')).toBe(
      'Timeline of 3 timed records, 2.0s of activity',
    );
  });

  // 【補足】選択中の行のスパンだけが data-current で強調され、スパンをクリック（押して離す）すると onSelect が呼ばれることの検証。
  it('highlights the selected row and selects a clicked span', () => {
    const onSelect = vi.fn();
    const container = render({ model: MODEL, selectedKey: 'tool', onSelect });
    const spans = spansOf(container);

    expect(spans.filter((el) => el.dataset['current'] === 'true')).toEqual([
      spans[1],
    ]);
    pointer(spans[2]!, 'pointerdown', at(0.8));
    pointer(plotOf(container), 'pointerup', at(0.8));
    expect(onSelect).toHaveBeenCalledWith('sub');
  });

  describe('time selection', () => {
    // 【補足】トラック上の左ドラッグが、モデルの時間（ms）に換算した範囲になることの検証。
    // 25% → 55% でも 55% → 25% でも、同じ { start: 500, end: 1100 } になる（向きに依らず小さい方が start）。
    it('turns a drag into a range in the model domain, either way round', () => {
      for (const [from, to] of [
        [0.25, 0.55],
        [0.55, 0.25],
      ] as const) {
        const onRangeChange = vi.fn();
        const container = render({ model: MODEL, onRangeChange });
        const plot = plotOf(container);
        pointer(plot, 'pointerdown', at(from));
        pointer(plot, 'pointermove', at(to));
        pointer(plot, 'pointerup', at(to));
        expect(onRangeChange).toHaveBeenCalledTimes(1);
        expect(onRangeChange).toHaveBeenCalledWith({ start: 500, end: 1100 });
      }
    });

    // 【補足】ほとんど動かなかった（3px）押下はドラッグではなく、その下のスパンのクリックとして扱うことの検証（手ぶれ対策のしきい値）。
    it('treats a press that barely moved as a click on the span under it', () => {
      const onSelect = vi.fn();
      const onRangeChange = vi.fn();
      const container = render({ model: MODEL, onSelect, onRangeChange });
      const plot = plotOf(container);
      pointer(spansOf(container)[1]!, 'pointerdown', at(0.6));
      pointer(plot, 'pointermove', at(0.6) + 3);
      pointer(plot, 'pointerup', at(0.6) + 3);
      expect(onSelect).toHaveBeenCalledWith('tool');
      expect(onRangeChange).not.toHaveBeenCalled();
    });

    // 【補足】スパンの上から始めても十分動けばドラッグ（範囲選択 1200–1800ms）として扱い、スパンは選択しないことの検証。
    it('selects nothing when a drag starts on a span', () => {
      const onSelect = vi.fn();
      const onRangeChange = vi.fn();
      const container = render({ model: MODEL, onSelect, onRangeChange });
      const plot = plotOf(container);
      pointer(spansOf(container)[1]!, 'pointerdown', at(0.6));
      pointer(plot, 'pointermove', at(0.9));
      pointer(plot, 'pointerup', at(0.9));
      expect(onSelect).not.toHaveBeenCalled();
      expect(onRangeChange).toHaveBeenCalledWith({ start: 1200, end: 1800 });
    });

    // 【補足】範囲選択中に何も無い所をクリックすると、範囲を解除（onRangeChange(undefined)）することの検証。
    it('clears the range on a click on empty track', () => {
      const onRangeChange = vi.fn();
      const container = render({
        model: MODEL,
        range: { start: 0, end: 500 },
        onRangeChange,
      });
      const plot = plotOf(container);
      pointer(plot, 'pointerdown', at(0.3));
      pointer(plot, 'pointerup', at(0.3));
      expect(onRangeChange).toHaveBeenCalledWith(undefined);
    });

    // 【補足】ドラッグ中は下書き（data-draft）の範囲帯を描き、離した後は親が持つ range prop の値だけを描くことの検証。
    it('draws the drag while it is under way and the committed range after', () => {
      const container = render({ model: MODEL });
      const plot = plotOf(container);
      const band = () =>
        container.querySelector<HTMLElement>(
          '[data-testid="trajectory-range"]',
        );
      expect(band()).toBeNull();
      pointer(plot, 'pointerdown', at(0.1));
      pointer(plot, 'pointermove', at(0.4));
      expect(band()!.dataset['draft']).toBe('true');
      expect(band()!.style.getPropertyValue('--left')).toBe('10%');
      expect(band()!.style.getPropertyValue('--width')).toBe('30%');
      pointer(plot, 'pointerup', at(0.4));
      // The parent holds no range here, so nothing is left drawn.
      // ここでは親が範囲を保持していないので、何も描画されずに残らない。
      expect(band()).toBeNull();
    });

    // 【補足】確定済みの範囲（range prop: 500–1500ms）を、下書きではない帯（25% から幅 50%）として描くことの検証。
    it('draws a committed range from its prop', () => {
      const container = render({
        model: MODEL,
        range: { start: 500, end: 1500 },
      });
      const band = container.querySelector<HTMLElement>(
        '[data-testid="trajectory-range"]',
      )!;
      expect(band.dataset['draft']).toBeUndefined();
      expect(band.style.getPropertyValue('--left')).toBe('25%');
      expect(band.style.getPropertyValue('--width')).toBe('50%');
    });

    // 【補足】範囲外のスパンを薄く表示（data-dimmed）するが、選択中の行は範囲外でも薄くしないことの検証。
    it('fades what ran outside the range, but never the selected row', () => {
      const container = render({
        model: MODEL,
        range: { start: 1600, end: 1900 },
        selectedKey: 'req',
      });
      const dimmed = spansOf(container).map((el) => el.dataset['dimmed']);
      // req is outside but selected; tool is outside; sub is inside.
      // req は範囲外だが選択中、tool は範囲外、sub は範囲内。
      expect(dimmed).toEqual([undefined, 'true', undefined]);
    });

    // 【補足】範囲が無ければどのスパンも薄くしないことの検証。
    it('fades nothing without a range', () => {
      const container = render({ model: MODEL });
      expect(spansOf(container).filter((el) => el.dataset['dimmed'])).toEqual(
        [],
      );
    });

    // 【補足】トラックの両端からはみ出したドラッグは、トラックの範囲（0–2000ms）に切り詰めることの検証。
    it('clamps a drag that runs off either end to the track', () => {
      const onRangeChange = vi.fn();
      const container = render({ model: MODEL, onRangeChange });
      const plot = plotOf(container);
      pointer(plot, 'pointerdown', PLOT_LEFT - 50);
      pointer(plot, 'pointermove', PLOT_LEFT + PLOT_WIDTH + 100);
      pointer(plot, 'pointerup', PLOT_LEFT + PLOT_WIDTH + 100);
      expect(onRangeChange).toHaveBeenCalledWith({ start: 0, end: 2000 });
    });

    // 【補足】右クリック（button=2）で範囲を解除し、ブラウザのコンテキストメニューは preventDefault で出さないことの検証。
    // メニューイベント自体では解除せず、動かずに離したときに 1 回だけ解除する。
    it('clears on a right click and keeps the browser menu away', () => {
      const onRangeChange = vi.fn();
      const container = render({
        model: MODEL,
        range: { start: 0, end: 500 },
        onRangeChange,
      });
      const plot = plotOf(container);
      // Linux and macOS raise the menu on the press, before the release.
      // Linux と macOS は、離す前の押した時点でメニューを出す。
      pointer(plot, 'pointerdown', at(0.5), 2);
      const menu = new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        plot.dispatchEvent(menu);
      });
      expect(menu.defaultPrevented).toBe(true);
      // The menu event itself clears nothing; the release that did not move
      // does, once.
      // メニューイベント自体は何も解除しない。動かずに離したときに、1 回だけ解除する。
      expect(onRangeChange).not.toHaveBeenCalled();
      pointer(plot, 'pointerup', at(0.5), 2);
      expect(onRangeChange).toHaveBeenCalledTimes(1);
      expect(onRangeChange).toHaveBeenCalledWith(undefined);
    });

    // 【補足】ブラウザが押下をキャンセル（pointercancel: タッチのスクロール開始など）した場合は、範囲を確定せず下書きも消すことの検証。
    it('commits nothing when the press is cancelled', () => {
      const onRangeChange = vi.fn();
      const container = render({ model: MODEL, onRangeChange });
      const plot = plotOf(container);
      pointer(plot, 'pointerdown', at(0.1));
      pointer(plot, 'pointermove', at(0.5));
      pointer(plot, 'pointercancel', at(0.5));
      pointer(plot, 'pointerup', at(0.5));
      expect(onRangeChange).not.toHaveBeenCalled();
      expect(
        container.querySelector('[data-testid="trajectory-range"]'),
      ).toBeNull();
    });

    // 【補足】選択中の範囲（500ms〜1.5s）が aria-label で支援技術に伝わることの検証。
    it('names the selected stretch to assistive technology', () => {
      const container = render({
        model: MODEL,
        range: { start: 500, end: 1500 },
      });
      expect(overviewOf(container)!.getAttribute('aria-label')).toBe(
        'Timeline of 3 timed records, 2.0s of activity, 500ms to 1.5s selected',
      );
    });
  });

  // 【補足】同じレーンで同時に始まった短いスパンを、長いスパンの上（--stack が大きい）に重ねることの検証。
  it('stacks a short call above a long one it runs beside', () => {
    // A 37 ms shell call and a 12.7 s delegation started within a millisecond
    // of each other in a recorded session; drawn in time order, the long bar
    // covered the short one entirely.
    // 記録されたセッションで、37ms のシェル呼び出しと 12.7 秒の委譲（サブエージェント）が 1ms 以内に始まっていた。
    // 時間順に描くと、長いバーが短いバーを完全に覆い隠していた。
    const [long, short] = spansOf(
      render({
        model: {
          ...MODEL,
          spans: [
            span({ rowKey: 'agent', lane: 1, start: 0, end: 1800 }),
            span({ rowKey: 'echo', lane: 1, start: 0, end: 10 }),
          ],
          turnMarks: [],
          total: 2000,
        },
      }),
    );
    expect(Number(short!.style.getPropertyValue('--stack'))).toBeGreaterThan(
      Number(long!.style.getPropertyValue('--stack')),
    );
  });

  // 【補足】各スパンの title（ホバー時の説明）が、props の describe 関数（一覧表と共通の説明）で作られることの検証。
  it('names each span through the table', () => {
    const [req] = spansOf(render({ model: MODEL }));
    expect(req!.title).toBe('about req');
  });

  // 【補足】合計時間 0 のタイムラインでも 0 除算（NaN / Infinity）にならず、0% として描くことの検証。
  it('draws a timeline of zero length without dividing by it', () => {
    const [only] = spansOf(
      render({
        model: {
          ...MODEL,
          spans: [span({ start: 0, end: 0 })],
          turnMarks: [],
          total: 0,
        },
      }),
    );
    expect(only!.style.getPropertyValue('--left')).toBe('0%');
    expect(only!.style.getPropertyValue('--width')).toBe('0%');
  });
  // 【補足】表示範囲（viewport）＝ズームとパンの検証群。ズーム倍率は exp(ホイール量 × 係数) で決まり、
  // 期待値は実装とは独立に手計算した値をそのまま書いている（式が変わったら失敗で気付けるように）。
  describe('viewport', () => {
    // MODEL spans 2000 ms. A wheel of -400 px at the middle zooms by
    // exp(-0.6): 1097.62 ms in view, from 451.19 to 1548.81 ms. These numbers
    // were worked out apart from the code, and are written out here so a
    // change to the formula shows up as a failure rather than a new answer.
    // MODEL は 2000ms にわたる。中央で -400px のホイールを回すと exp(-0.6) 倍にズームし、
    // 451.19ms から 1548.81ms までの 1097.62ms が見える。これらの数値はコードとは独立に計算したもので、
    // 式が変わったときに「新しい答え」ではなく「失敗」として表れるよう、ここに書き出している。
    const zoomedMiddle = (container: HTMLElement) =>
      wheel(plotOf(container), at(0.5), { deltaY: -400 });

    // 【補足】ズーム前は全体が収まる（left 0%・幅 100%・非ズーム）ことの検証。
    it('draws the whole run in the track until it is zoomed', () => {
      const container = render({ model: MODEL });
      expect(layer(container)).toEqual({
        left: '0%',
        width: '100%',
        zoomed: false,
      });
    });

    // 【補足】ホイールでポインター位置を中心にズームし、preventDefault でページのスクロールを止めることの検証。
    it('zooms around the pointer and keeps the page from scrolling', () => {
      const container = render({ model: MODEL });
      const event = zoomedMiddle(container);
      expect(event.defaultPrevented).toBe(true);
      expect(layer(container)).toEqual({
        left: '-41.106%',
        width: '182.212%',
        zoomed: true,
      });
    });

    // 【補足】ズームの前後でポインター直下の時刻（500ms）が動かないことを、ズーム後のドラッグ開始位置の時刻で確かめる検証。
    it('keeps the point under the pointer where it was', () => {
      const onRangeChange = vi.fn();
      const container = render({ model: MODEL, onRangeChange });
      const plot = plotOf(container);
      wheel(plot, at(0.25), { deltaY: -400 });
      // 500 ms was under the pointer before the zoom; it must still be.
      // ズーム前にポインターの下にあったのは 500ms。ズーム後もそうでなければならない。
      pointer(plot, 'pointerdown', at(0.25));
      pointer(plot, 'pointermove', at(0.25) + 20);
      pointer(plot, 'pointerup', at(0.25) + 20);
      expect(onRangeChange.mock.calls[0]![0].start).toBeCloseTo(500, 9);
    });

    // 【補足】行単位（deltaMode=1）のホイールを、それに相当するピクセル量（-25 行 = -400px）として扱うことの検証。
    it('reads a wheel that counts in lines as the pixels it stands for', () => {
      const container = render({ model: MODEL });
      wheel(plotOf(container), at(0.5), { deltaY: -25, deltaMode: 1 });
      expect(layer(container).width).toBe('182.212%');
    });

    // 【補足】ページ単位（deltaMode=2）のホイールを、1 ページ = トラック幅 400px として扱うことの検証。
    it('reads a wheel that counts in pages as a track width each', () => {
      const container = render({ model: MODEL });
      // One page is the 400px track: the same zoom as -400px.
      // 1 ページは 400px のトラック: -400px と同じズームになる。
      wheel(plotOf(container), at(0.5), { deltaY: -1, deltaMode: 2 });
      expect(layer(container).width).toBe('182.212%');
    });

    // 【補足】ピンチ操作や Ctrl + ホイール（ctrlKey=true）はブラウザのページ拡大に任せ、ズームも preventDefault もしないことの検証。
    it('leaves a pinch and Ctrl with the wheel to the browser', () => {
      const container = render({ model: MODEL });
      const event = wheel(plotOf(container), at(0.5), {
        deltaY: -400,
        ctrlKey: true,
      });
      expect(event.defaultPrevented).toBe(false);
      expect(layer(container).zoomed).toBe(false);
    });

    // 【補足】大きくズームアウトすると全体表示に戻り、それ以上のズームアウト方向のホイールはページのスクロールに任せることの検証。
    it('goes back to the whole run, and then lets the page scroll', () => {
      const container = render({ model: MODEL });
      zoomedMiddle(container);
      wheel(plotOf(container), at(0.5), { deltaY: 2000 });
      expect(layer(container)).toEqual({
        left: '0%',
        width: '100%',
        zoomed: false,
      });
      const again = wheel(plotOf(container), at(0.5), { deltaY: 100 });
      expect(again.defaultPrevented).toBe(false);
    });

    // 【補足】終端付近でズームアウトして表示範囲が全体の終わりを超える場合、範囲を全体の内側に押し戻すことの検証。
    it('keeps a zoom out near the end of the run inside the run', () => {
      const container = render({ model: MODEL });
      const plot = plotOf(container);
      // In at 90%: 812.14–1909.76 ms. Out by exp(0.3) around 10% would reach
      // 2255 ms, past the end, so the stretch is pushed back to finish there.
      // 90% の位置でズームイン: 812.14–1909.76ms。10% の位置で exp(0.3) 倍ズームアウトすると 2255ms に達し
      // 終端を超えるので、表示範囲は終端で終わるよう押し戻される。
      wheel(plot, at(0.9), { deltaY: -400 });
      wheel(plot, at(0.1), { deltaY: 200 });
      expect(layer(container)).toEqual({
        left: '-34.986%',
        width: '134.986%',
        zoomed: true,
      });
    });

    // 【補足】最小の表示幅（20ms。2000ms の全体に対して 10000%）で止まり、ズームインボタンが無効表示になることの検証。
    it('stops at the narrowest stretch', () => {
      const container = render({ model: MODEL });
      wheel(plotOf(container), at(0.5), { deltaY: -100_000 });
      expect(layer(container).width).toBe('10000%');
      expect(button(container, 'in').getAttribute('aria-disabled')).toBe(
        'true',
      );
    });

    // 【補足】長い実行（1 時間）では最小表示幅を全体の 1/5000（720ms、幅 500000%）にし、ブラウザのレイアウト上限内に収めることの検証。
    it('stops a long run at a 5000th of its length, inside layout limits', () => {
      // One hour: at a 20ms floor the layer would be 180,000 track widths,
      // past what browsers lay out.
      // 1 時間: 20ms を下限にするとレイヤーはトラック幅の 180,000 倍になり、ブラウザがレイアウトできる範囲を超える。
      const container = render({
        model: {
          ...MODEL,
          spans: [span({ rowKey: 'only', start: 0, end: 3_600_000 })],
          turnMarks: [],
          total: 3_600_000,
        },
      });
      wheel(plotOf(container), at(0.5), { deltaY: -100_000 });
      expect(layer(container).width).toBe('500000%');
      expect(button(container, 'in').getAttribute('aria-disabled')).toBe(
        'true',
      );
    });

    // 【補足】ズーム中は横スワイプ（deltaX）で左右に移動（パン）し、全体の終端で止まる（left -82.212%）ことの検証。
    it('pans a zoomed strip sideways, up to the end of the run', () => {
      const container = render({ model: MODEL });
      zoomedMiddle(container);
      const event = wheel(plotOf(container), at(0.5), { deltaX: 100_000 });
      expect(event.defaultPrevented).toBe(true);
      expect(layer(container).left).toBe('-82.212%');
    });

    // 【補足】ズームしていない（移動できる余地が無い）ときは横スワイプを横取りせず、ブラウザに任せることの検証。
    it('leaves a sideways swipe alone when there is nowhere to pan', () => {
      const container = render({ model: MODEL });
      const event = wheel(plotOf(container), at(0.5), { deltaX: 300 });
      expect(event.defaultPrevented).toBe(false);
      expect(layer(container).zoomed).toBe(false);
    });

    // 【補足】ズーム中の右ドラッグでパンし（ドラッグ中は data-panning）、範囲選択には影響しないことの検証。
    it('pans with the right button and leaves the selection alone', () => {
      const onRangeChange = vi.fn();
      const container = render({
        model: MODEL,
        range: { start: 0, end: 500 },
        onRangeChange,
      });
      const plot = plotOf(container);
      zoomedMiddle(container);
      // Dragging left by a quarter of the track brings later time into view.
      // トラックの 1/4 だけ左へドラッグすると、より後の時刻が見えるようになる。
      pointer(plot, 'pointerdown', at(0.5), 2);
      pointer(plot, 'pointermove', at(0.25), 2);
      expect(plot.dataset['panning']).toBe('true');
      pointer(plot, 'pointerup', at(0.25), 2);
      expect(layer(container).left).toBe('-66.106%');
      expect(plot.dataset['panning']).toBeUndefined();
      expect(onRangeChange).not.toHaveBeenCalled();
    });

    // 【補足】全体表示（パンの余地なし）での右ボタンの小さなぶれ（6px）はパンではなく右クリックとみなし、範囲を解除することの検証。
    it('still clears on a right click that wobbled, where there is nothing to pan', () => {
      const onRangeChange = vi.fn();
      const container = render({ model: MODEL, onRangeChange });
      const plot = plotOf(container);
      // 6px of travel: past the drag threshold, but at the whole run nothing
      // can move, so this was a right click.
      // 6px の移動: ドラッグのしきい値は超えるが、全体表示では何も動かせないので、これは右クリックだった。
      pointer(plot, 'pointerdown', at(0.5), 2);
      pointer(plot, 'pointermove', at(0.5) + 6, 2);
      expect(plot.dataset['panning']).toBeUndefined();
      pointer(plot, 'pointerup', at(0.5) + 6, 2);
      expect(layer(container).zoomed).toBe(false);
      expect(onRangeChange).toHaveBeenCalledTimes(1);
      expect(onRangeChange).toHaveBeenCalledWith(undefined);
    });

    // 【補足】表示が先頭に固定されていて、右ドラッグの方向にこれ以上移動できない場合も、右クリックとして範囲を解除することの検証。
    it('still clears on a right drag against the end the view is pinned to', () => {
      const onRangeChange = vi.fn();
      const container = render({ model: MODEL, onRangeChange });
      const plot = plotOf(container);
      // Zoomed at the very start: dragging right asks for earlier time, and
      // there is none.
      // 先頭でズームしている: 右へドラッグするとより前の時刻を求めることになるが、それは存在しない。
      wheel(plot, at(0), { deltaY: -400 });
      expect(layer(container).left).toBe('0%');
      pointer(plot, 'pointerdown', at(0.3), 2);
      pointer(plot, 'pointermove', at(0.6), 2);
      pointer(plot, 'pointerup', at(0.6), 2);
      expect(layer(container).left).toBe('0%');
      expect(onRangeChange).toHaveBeenCalledWith(undefined);
    });

    // 【補足】左ボタンの押下中に右ボタンが押されても無視し、左ドラッグの範囲選択（200–800ms）だけを確定することの検証。
    it('ignores the other button while one press is under way', () => {
      const onRangeChange = vi.fn();
      const container = render({ model: MODEL, onRangeChange });
      const plot = plotOf(container);
      pointer(plot, 'pointerdown', at(0.1));
      pointer(plot, 'pointerdown', at(0.5), 2);
      pointer(plot, 'pointermove', at(0.4));
      pointer(plot, 'pointerup', at(0.4));
      expect(onRangeChange).toHaveBeenCalledTimes(1);
      expect(onRangeChange).toHaveBeenCalledWith({ start: 200, end: 800 });
    });

    // 【補足】範囲選択のドラッグ中はホイールでズームしないことの検証（座標の基準が途中で変わるのを防ぐ）。
    it('does not zoom under a drag in progress', () => {
      const container = render({ model: MODEL });
      const plot = plotOf(container);
      pointer(plot, 'pointerdown', at(0.1));
      pointer(plot, 'pointermove', at(0.4));
      const event = wheel(plot, at(0.4), { deltaY: -400 });
      expect(event.defaultPrevented).toBe(false);
      expect(layer(container).zoomed).toBe(false);
    });

    // 【補足】右ドラッグでパン中もホイールでズームしないことの検証。
    it('does not zoom under a right-button pan either', () => {
      const container = render({ model: MODEL });
      const plot = plotOf(container);
      zoomedMiddle(container);
      pointer(plot, 'pointerdown', at(0.5), 2);
      pointer(plot, 'pointermove', at(0.25), 2);
      const event = wheel(plot, at(0.25), { deltaY: -400 });
      expect(event.defaultPrevented).toBe(false);
      expect(layer(container).width).toBe('182.212%');
    });

    // 【補足】ブラウザがパンをキャンセル（pointercancel）したらパン状態を解除し、ホイールズームが再び効くことの検証。
    it('lets go of a pan the browser cancelled', () => {
      const container = render({ model: MODEL });
      const plot = plotOf(container);
      zoomedMiddle(container);
      pointer(plot, 'pointerdown', at(0.5), 2);
      pointer(plot, 'pointermove', at(0.25), 2);
      pointer(plot, 'pointercancel', at(0.25), 2);
      expect(plot.dataset['panning']).toBeUndefined();
      // Nothing is left holding the strip: the wheel zooms again.
      // ストリップを掴んだままのものは残っていない: ホイールで再びズームできる。
      const event = wheel(plot, at(0.5), { deltaY: -400 });
      expect(event.defaultPrevented).toBe(true);
    });

    // 【補足】左ドラッグ中に右ボタンが押された（コンテキストメニューイベントだけが届く）場合、ドラッグを破棄して
    // 下書きを消し、離したときは範囲の解除として 1 回だけ通知することの検証。
    it('abandons a drag when the right button is pressed during it', () => {
      const onRangeChange = vi.fn();
      const container = render({ model: MODEL, onRangeChange });
      const plot = plotOf(container);
      pointer(plot, 'pointerdown', at(0.1));
      pointer(plot, 'pointermove', at(0.4));
      // A browser raises only the menu event for a second button pressed
      // while the first is held.
      // 最初のボタンを押したまま 2 つ目のボタンを押すと、ブラウザはメニューイベントだけを発生させる。
      const menu = new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        plot.dispatchEvent(menu);
      });
      expect(
        container.querySelector('[data-testid="trajectory-range"]'),
      ).toBeNull();
      pointer(plot, 'pointerup', at(0.4));
      expect(onRangeChange).toHaveBeenCalledTimes(1);
      expect(onRangeChange).toHaveBeenCalledWith(undefined);
    });

    // 【補足】ズーム中のドラッグは、見えている範囲（451.19–1548.81ms）を基準に時刻へ換算することの検証
    // （20% → 670.713ms、60% → 1109.762ms）。
    it('selects time through the zoom', () => {
      const onRangeChange = vi.fn();
      const container = render({ model: MODEL, onRangeChange });
      const plot = plotOf(container);
      zoomedMiddle(container);
      pointer(plot, 'pointerdown', at(0.2));
      pointer(plot, 'pointermove', at(0.6));
      pointer(plot, 'pointerup', at(0.6));
      const range = onRangeChange.mock.calls[0]![0];
      expect(range.start).toBeCloseTo(670.713, 3);
      expect(range.end).toBeCloseTo(1109.762, 3);
    });

    // 【補足】ズーム中にトラック外へはみ出したドラッグは、全体ではなく見えている範囲の両端（451.188–1548.812ms）で止まることの検証。
    it('stops a drag at the edges of what is in view', () => {
      const onRangeChange = vi.fn();
      const container = render({ model: MODEL, onRangeChange });
      const plot = plotOf(container);
      zoomedMiddle(container);
      pointer(plot, 'pointerdown', PLOT_LEFT - 50);
      pointer(plot, 'pointermove', PLOT_LEFT + PLOT_WIDTH + 50);
      pointer(plot, 'pointerup', PLOT_LEFT + PLOT_WIDTH + 50);
      const range = onRangeChange.mock.calls[0]![0];
      expect(range.start).toBeCloseTo(451.188, 3);
      expect(range.end).toBeCloseTo(1548.812, 3);
    });

    // 【補足】ズームボタンは見えている範囲の中央を中心にホイール 1 段分（exp(-0.18)）だけズームし、
    // ズームアウトボタンで全体表示に戻ることの検証。
    it('zooms from the buttons around the middle of what is in view', () => {
      const container = render({ model: MODEL });
      act(() => button(container, 'in').click());
      // One wheel notch: exp(-0.18), 1670.54 ms centred on 1000 ms.
      // ホイール 1 段分: exp(-0.18) 倍で、1000ms を中心に 1670.54ms。
      expect(layer(container)).toEqual({
        left: '-9.861%',
        width: '119.722%',
        zoomed: true,
      });
      act(() => button(container, 'out').click());
      expect(layer(container).zoomed).toBe(false);
    });

    // 【補足】ズームボタンの中心は全体の中央ではなく、現在見えている範囲の中央であることの検証。
    it('zooms from the buttons around where the view is, not the run', () => {
      const container = render({ model: MODEL });
      // In at 90%: 812.14–1909.76 ms, centred on 1360.95 ms. The button then
      // narrows to 916.81 ms about that centre: 902.54–1819.36 ms.
      // 90% の位置でズームイン: 812.14–1909.76ms で中心は 1360.95ms。続いてボタンが
      // その中心のまわり 916.81ms に狭める: 902.54–1819.36ms。
      wheel(plotOf(container), at(0.9), { deltaY: -400 });
      act(() => button(container, 'in').click());
      expect(layer(container)).toEqual({
        left: '-98.444%',
        width: '218.147%',
        zoomed: true,
      });
    });

    // 【補足】ズームアウト・リセットはズーム前は aria-disabled="true"（無効に見せる）だが、disabled 属性は付けないことの検証。
    // disabled にするとフォーカスできず支援技術から見つけにくくなるため、aria-disabled で状態だけを伝える。ズーム後はリセットで全体に戻る。
    it('offers reset and zoom out only once zoomed, without disabling them', () => {
      const container = render({ model: MODEL });
      for (const name of ['out', 'reset'] as const) {
        expect(button(container, name).getAttribute('aria-disabled')).toBe(
          'true',
        );
        expect(button(container, name).disabled).toBe(false);
      }
      zoomedMiddle(container);
      expect(button(container, 'reset').getAttribute('aria-disabled')).toBe(
        null,
      );
      act(() => button(container, 'reset').click());
      expect(layer(container).zoomed).toBe(false);
    });

    // 【補足】ズームボタンが aria-hidden の中に置かれず、aria-label を持ち、外枠が role="group" であることの検証（アクセシビリティ）。
    it('keeps the buttons where assistive technology can reach them', () => {
      const container = render({ model: MODEL });
      for (const name of ['in', 'out', 'reset'] as const) {
        const el = button(container, name);
        expect(el.closest('[aria-hidden="true"]')).toBeNull();
        expect(el.getAttribute('aria-label')).toBeTruthy();
      }
      expect(overviewOf(container)!.getAttribute('role')).toBe('group');
    });

    // 【補足】ズーム中は表示範囲の始点（451ms）と「全体 2.0s のうち 1.5s まで」を表示し、aria-label にも範囲を含めることの検証。
    it('says which stretch is in view', () => {
      const container = render({ model: MODEL });
      zoomedMiddle(container);
      expect(
        container.querySelector('[data-testid="trajectory-overview-from"]')!
          .textContent,
      ).toBe('451ms');
      expect(
        container.querySelector('[data-testid="trajectory-overview-busy"]')!
          .textContent,
      ).toBe('1.5s of 2.0s');
      expect(overviewOf(container)!.getAttribute('aria-label')).toBe(
        'Timeline of 3 timed records, 2.0s of activity, zoomed to 451ms–1.5s',
      );
    });

    // 【補足】role="status"（ライブリージョン: 内容の変化をスクリーンリーダーが読み上げる）の要素で、ズーム時だけ表示範囲を
    // 読み上げ、全体表示では空にすることの検証。
    it('says a zoom out loud, and nothing at the whole run', () => {
      const container = render({ model: MODEL });
      const status = container.querySelector<HTMLElement>(
        '[data-testid="trajectory-zoom-status"]',
      )!;
      expect(status.getAttribute('role')).toBe('status');
      expect(status.closest('[aria-hidden="true"]')).toBeNull();
      expect(status.textContent).toBe('');
      act(() => button(container, 'in').click());
      // 164.73–1835.27 ms: a 1.7s window, shown to a tenth of a second.
      // 164.73–1835.27ms: 1.7 秒の表示範囲なので、0.1 秒単位で表示する。
      expect(status.textContent).toBe('Showing 165ms–1.8s of 2.0s');
    });

    // 【補足】狭い表示範囲（20ms）では両端が区別できるよう、ミリ秒単位の精度（1.010s）で表示することの検証。
    it('names the two ends of a narrow window apart', () => {
      const container = render({ model: MODEL });
      // The 20ms floor about the middle: 990–1010 ms.
      // 中央のまわりの下限 20ms: 990–1010ms。
      wheel(plotOf(container), at(0.5), { deltaY: -100_000 });
      expect(
        container.querySelector('[data-testid="trajectory-overview-from"]')!
          .textContent,
      ).toBe('990ms');
      expect(
        container.querySelector('[data-testid="trajectory-overview-busy"]')!
          .textContent,
      ).toBe('1.010s of 2.0s');
    });

    // 【補足】一覧など別の場所で選択された行が表示範囲外なら、ズームを保ったまま見える位置へ移動することの検証。
    // 範囲内の行の選択では何も動かさない。
    it('brings a row selected elsewhere into view', () => {
      const container = render({ model: MODEL });
      // Zoomed on the start of the run, 0–1097.62 ms.
      // 全体の先頭にズーム: 0–1097.62ms。
      wheel(plotOf(container), at(0), { deltaY: -400 });
      // A selection inside the view moves nothing.
      // 表示範囲内の選択では何も動かない。
      rerender({ model: MODEL, selectedKey: 'req' });
      expect(layer(container).left).toBe('0%');
      // 'sub' runs 1500–2000 ms, past the view: it slides as far as the run
      // allows, which leaves the span inside.
      // 'sub' は 1500–2000ms で表示範囲外: 全体が許す限りスライドし、その結果スパンが範囲内に入る。
      rerender({ model: MODEL, selectedKey: 'sub' });
      expect(layer(container)).toEqual({
        left: '-82.212%',
        width: '182.212%',
        zoomed: true,
      });
    });

    // 【補足】長さ 0 の実行でも、表示範囲の計算で 0 除算をせず全体表示になることの検証。
    it('draws a run of no length without dividing by it', () => {
      const container = render({
        model: {
          ...MODEL,
          spans: [span({ start: 0, end: 0 })],
          turnMarks: [],
          total: 0,
        },
      });
      expect(layer(container)).toEqual({
        left: '0%',
        width: '100%',
        zoomed: false,
      });
    });

    // 【補足】レイヤーを大きく引き伸ばしても位置がずれないよう、スパン位置の % を小数 8 桁まで保持することの検証。
    it('places spans exactly, however far the layer is stretched', () => {
      const container = render({
        model: {
          ...MODEL,
          spans: [span({ rowKey: 'x', start: 1_234_567, end: 1_234_600 })],
          turnMarks: [],
          total: 3_600_000,
        },
      });
      // 34.293527777…%; rounded to three places it was hundreds of pixels
      // off at full zoom.
      // 34.293527777…%。小数 3 桁に丸めると、最大ズーム時に数百ピクセルずれていた。
      expect(spansOf(container)[0]!.style.getPropertyValue('--left')).toBe(
        '34.29352778%',
      );
    });

    // 【補足】ズームしてもスパン自身の位置・幅は全体に対する % のまま（伸縮はレイヤー側で行う）ことの検証。
    it('leaves each span placed in percent of the whole run', () => {
      const container = render({ model: MODEL });
      zoomedMiddle(container);
      const [req] = spansOf(container);
      expect(req!.style.getPropertyValue('--left')).toBe('0%');
      expect(req!.style.getPropertyValue('--width')).toBe('50%');
    });

    // 【補足】モデルが読み込み直された（新しいオブジェクトになった）らズームを解除することの検証。
    it('lets the zoom go when the run is read again', () => {
      const container = render({ model: MODEL });
      zoomedMiddle(container);
      expect(layer(container).zoomed).toBe(true);
      rerender({ model: { ...MODEL } });
      expect(layer(container).zoomed).toBe(false);
    });
  });

  // 【補足】formatWindowTime（時刻を表示範囲の幅に応じた精度で整形する関数）の単体テスト群。
  describe('formatWindowTime', () => {
    // 【補足】精度は数値の大きさではなく表示範囲の幅で決まることの検証（狭い範囲ほど細かい桁、1 分以上は分・時間表記を併用）。
    it('follows the window, not the size of the number', () => {
      expect(formatWindowTime(451.19, 1097)).toBe('451ms');
      expect(formatWindowTime(1548.8, 1097)).toBe('1.5s');
      expect(formatWindowTime(1010, 20)).toBe('1.010s');
      expect(formatWindowTime(1505, 500)).toBe('1.51s');
      expect(formatWindowTime(1_018_490, 500)).toBe('16m 58.49s');
      expect(formatWindowTime(3_723_004, 20)).toBe('1h 2m 3.004s');
    });

    // 【補足】丸めで「1m 60.0s」のような表記にならず、繰り上げて「2m 0.0s」にすることの検証。
    it('never prints sixty seconds', () => {
      expect(formatWindowTime(119_970, 5000)).toBe('2m 0.0s');
    });

    // 【補足】1 分以上の表示範囲では、日常的な書式（1m 30s）に戻ることの検証。
    it('falls back to the everyday format for windows of a minute or more', () => {
      expect(formatWindowTime(90_000, 60_000)).toBe('1m 30s');
    });
  });

  // 【補足】exactPercent（CSS 用の % 文字列を作る関数）の検証。精度は保ちつつ末尾の 0 を削り、
  // 1e-7 のような指数表記（CSS では解釈できない）を使わず、-0 も 0% にする。
  describe('exactPercent', () => {
    it('keeps precision, drops trailing zeros, and never uses exponents', () => {
      expect(exactPercent(50)).toBe('50%');
      expect(exactPercent(-0)).toBe('0%');
      expect(exactPercent(1e-7)).toBe('0.0000001%');
      expect(exactPercent(100 / 3)).toBe('33.33333333%');
    });
  });

  // 【補足】実時刻（clock）モード（待ち時間も含めて実際の時刻で並べる表示）の検証群。CLOCK_MODEL を使う。
  describe('real time', () => {
    const modeSwitch = (container: HTMLElement) =>
      container.querySelector<HTMLButtonElement>(
        '[data-testid="trajectory-mode-clock"]',
      )!;
    const text = (container: HTMLElement, id: string) =>
      container.querySelector(`[data-testid="${id}"]`)!.textContent;

    // 【補足】モード切り替えはトグルボタン（aria-pressed で押下状態）として提供され、aria-label を持ち、
    // 支援技術から到達できる位置にあることの検証。clock モデルでは押下状態になる。
    it('offers the switch as a pressed state, where assistive technology can reach it', () => {
      const active = render({ model: MODEL });
      expect(modeSwitch(active).getAttribute('aria-pressed')).toBe('false');
      expect(modeSwitch(active).getAttribute('aria-label')).toBe(
        'Real time, idle included',
      );
      expect(modeSwitch(active).closest('[aria-hidden="true"]')).toBeNull();

      const clock = render({ model: CLOCK_MODEL });
      expect(modeSwitch(clock).getAttribute('aria-pressed')).toBe('true');
    });

    // 【補足】切り替えボタンで onModeChange が 'clock' / 'active' で呼ばれることの検証。モード自体は親が持ち、model で反映される。
    it('selects either time mode', () => {
      const onModeChange = vi.fn();
      const container = render({ model: MODEL, onModeChange });
      act(() => modeSwitch(container).click());
      expect(onModeChange).toHaveBeenLastCalledWith('clock');

      rerender({ model: CLOCK_MODEL, onModeChange });
      act(() =>
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="trajectory-mode-active"]',
          )!
          .click(),
      );
      expect(onModeChange).toHaveBeenLastCalledWith('active');
    });

    // 【補足】実時刻モードでは軸の始点を時計の時刻で示し、経過時間（1m）とアクティブ時間（1.8s）を分けて表示することの検証。
    it('reads the axis as clock times, and says elapsed and active apart', () => {
      const container = render({ model: CLOCK_MODEL });
      // A minute in view: whole seconds.
      // 1 分が見えている: 秒単位（小数なし）。
      expect(text(container, 'trajectory-overview-from')).toBe(
        clockReading(ORIGIN, 0),
      );
      expect(text(container, 'trajectory-overview-busy')).toBe(
        '1m elapsed, 1.8s active',
      );
      expect(overviewOf(container)!.getAttribute('aria-label')).toBe(
        'Timeline of 3 timed records over 1m, 1.8s of activity',
      );
    });

    // 【補足】アクティブ時間モードの軸表示（始点 0・「2.0s active」）は従来どおりであることの検証。
    it('keeps the active axis as it was', () => {
      const container = render({ model: MODEL });
      expect(text(container, 'trajectory-overview-from')).toBe('0');
      expect(text(container, 'trajectory-overview-busy')).toBe('2.0s active');
    });

    // 【補足】実時刻モードでズームした範囲の両端を、範囲幅に応じた小数桁（ここではミリ秒 3 桁）の時刻で表示することの検証。
    it('names both ends of a zoomed window as clock times', () => {
      const container = render({ model: CLOCK_MODEL });
      // The 20ms floor about the middle of the minute: 30 240–30 260 ms.
      // 1 分の中央のまわりの下限 20ms: 30,240–30,260ms。
      wheel(plotOf(container), at(0.5), { deltaY: -100_000 });
      expect(text(container, 'trajectory-overview-from')).toBe(
        clockReading(ORIGIN + 30_240, 3),
      );
      expect(text(container, 'trajectory-overview-busy')).toBe(
        clockReading(ORIGIN + 30_260, 3),
      );
    });

    // 【補足】実時刻モードでは選択範囲も aria-label で時計の時刻として読み上げることの検証。
    it('names a selected stretch as clock times', () => {
      const container = render({
        model: CLOCK_MODEL,
        range: { start: 0, end: 1250 },
      });
      expect(overviewOf(container)!.getAttribute('aria-label')).toBe(
        'Timeline of 3 timed records over 1m, 1.8s of activity' +
          `, ${clockReading(ORIGIN, 1)} to ${clockReading(ORIGIN + 1250, 1)} selected`,
      );
    });

    // 【補足】モードが変わる（モデルが差し替わる）とズームを解除することの検証（時間軸の意味が変わるため）。
    it('drops the zoom when the mode changes', () => {
      const container = render({ model: MODEL });
      wheel(plotOf(container), at(0.5), { deltaY: -400 });
      expect(layer(container).zoomed).toBe(true);
      rerender({ model: CLOCK_MODEL });
      expect(layer(container).zoomed).toBe(false);
    });

    // 【補足】モード切り替えをライブリージョンで読み上げ（「実時刻を表示」「アクティブ時間のみ表示」）、
    // その後のズームでは時刻付きの範囲を読み上げることの検証。
    it('says the switch out loud, and a later zoom after it', () => {
      const container = render({ model: MODEL });
      const status = () => text(container, 'trajectory-zoom-status');
      wheel(plotOf(container), at(0.5), { deltaY: -400 });
      expect(status()).toMatch(/^Showing /);

      act(() => modeSwitch(container).click());
      rerender({ model: CLOCK_MODEL });
      expect(status()).toBe('Showing real time, idle included');

      act(() => button(container, 'in').click());
      expect(status()).toMatch(/^Showing \d{2}:\d{2}:\d{2}/);

      act(() => modeSwitch(container).click());
      rerender({ model: MODEL });
      expect(status()).toBe('Showing active time only');
    });

    // 【補足】長い実時間の中の短いスパン（60,500ms 中の 250ms）も、丸めずに正確な % で配置することの検証。
    it('places a short call in a long stretch of real time exactly', () => {
      const [, tool] = spansOf(render({ model: CLOCK_MODEL }));
      // 250 ms of 60 500.
      // 60,500ms のうちの 250ms。
      expect(tool!.style.getPropertyValue('--width')).toBe('0.41322314%');
      expect(tool!.style.getPropertyValue('--left')).toBe('1.65289256%');
    });
  });

  // 【補足】formatClockTime（実時刻を表示範囲の幅に応じた小数桁で整形する関数）の単体テスト群。
  describe('formatClockTime', () => {
    // 【補足】表示範囲が狭いほど小数秒の桁数を増やす（60 秒 → 0 桁、5 秒 → 1 桁、0.5 秒 → 2 桁、50ms → 3 桁）ことの検証。
    it('shows as many fractional digits as the window needs', () => {
      const at = ORIGIN + 1234;
      expect(formatClockTime(at, 60_000, 'en')).toBe(clockReading(at, 0));
      expect(formatClockTime(at, 5_000, 'en')).toBe(clockReading(at, 1));
      expect(formatClockTime(at, 500, 'en')).toBe(clockReading(at, 2));
      expect(formatClockTime(at, 50, 'en')).toBe(clockReading(at, 3));
      expect(formatClockTime(at, 50, 'en')).toMatch(
        /^\d{2}:\d{2}:\d{2}\.\d{3}$/,
      );
    });

    // 【補足】午前 0 時台を「24」ではなく「00」と表示することの検証（ロケールによっては 24 時表記になるため）。
    it('reads the first hour after midnight as 00, not 24', () => {
      const midnight = new Date(2026, 8, 24, 0, 5, 6).getTime();
      expect(formatClockTime(midnight, 60_000, 'en')).toBe('00:05:06');
    });
  });
});
