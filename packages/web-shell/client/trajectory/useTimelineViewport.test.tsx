// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import { act, useLayoutEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { TimelineModel } from './buildTimeline';
import {
  useTimelineViewport,
  type TimelineViewportController,
} from './useTimelineViewport';

// 【補足】このファイルの役割: trajectory/useTimelineViewport.ts の useTimelineViewport() フックを検証する。
// タイムライン（client/components/artifacts/TrajectoryOverview.tsx 等）のズーム・スクロールで表示している
// 範囲（viewport: start〜end）を管理するフック。
// - applyViewport(next): 表示範囲を更新する（undefined でズーム解除＝全体表示）
// - currentView(): React の再描画を待たずに、最新の表示範囲を同期的に返す（マウスホイールイベントが
//   描画より速く連続して届いても、前回の値を基準に正しく計算できるようにするため。内部では useRef で保持）
// - モデル（タイムラインのデータ）が別のオブジェクトに変わったら、古いズームは即座に無効にする
// 【補足】Fixture は検証用のコンポーネントで、フックの戻り値を外側の変数 control に書き出し、表示範囲を
// data-start / data-end 属性に出す。Child は子コンポーネントの useLayoutEffect から currentView() を読み、
// 同じ描画の中で子が見る値も新しいモデルに追従していることを確かめるためのもの。

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLElement;
let control: TimelineViewportController;
let childView: { start: number; length: number };
function Child({
  viewportControl,
}: {
  viewportControl: TimelineViewportController;
}) {
  useLayoutEffect(() => {
    childView = viewportControl.currentView();
  }, [viewportControl]);
  return null;
}
function Fixture({ model }: { model?: TimelineModel }) {
  control = useTimelineViewport(model);
  return (
    <div data-start={control.viewport?.start} data-end={control.viewport?.end}>
      <Child viewportControl={control} />
    </div>
  );
}
function mount(model?: TimelineModel) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(<Fixture model={model} />));
}
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});
const model: TimelineModel = {
  spans: [],
  turnMarks: [],
  mode: 'clock',
  total: 4500,
  activeMs: 2100,
  originMs: 0,
  droppedRows: 0,
};
describe('useTimelineViewport', () => {
  // 【補足】1 つの act の中（＝まだ React が再描画していない間）で applyViewport を 2 回呼んでも、2 回目は
  // currentView() で 1 回目の結果を基準にでき（800→900 にずらす）、最終的な描画結果も同じ 900〜1700 になる。
  it('commits synchronous updates before React renders and exposes the same final viewport', () => {
    mount(model);
    act(() => {
      control.applyViewport({ start: 800, end: 1600 });
      expect(control.currentView()).toEqual({ start: 800, length: 800 });
      const previous = control.currentView();
      control.applyViewport({
        start: previous.start + 100,
        end: previous.start + previous.length + 100,
      });
      expect(control.currentView()).toEqual({ start: 900, length: 800 });
    });
    expect(control.viewport).toEqual({ start: 900, end: 1700 });
    expect(container.firstElementChild?.getAttribute('data-start')).toBe('900');
  });
  // 【補足】同じモデルで再描画してもズームは保たれる。別のモデル（total が 9000 の新しいスナップショット）に変わると、
  // その描画の時点ですぐにズームが無効になり、全体表示（0〜9000）に戻る。子の useLayoutEffect から見ても同じ。
  it('preserves zoom for unchanged model and immediately expires it for another snapshot', () => {
    mount(model);
    act(() => control.applyViewport({ start: 800, end: 1600 }));
    act(() => root.render(<Fixture model={model} />));
    expect(control.viewport).toEqual({ start: 800, end: 1600 });
    act(() => root.render(<Fixture model={{ ...model, total: 9000 }} />));
    expect(control.viewport).toBeUndefined();
    expect(control.currentView()).toEqual({ start: 0, length: 9000 });
    expect(childView).toEqual({ start: 0, length: 9000 });
  });
  // 【補足】applyViewport(undefined) でズームを解除すると、描画用の viewport と同期的な currentView() の両方が全体表示に戻る。
  it('resets both rendered viewport and the synchronous view', () => {
    mount(model);
    act(() => control.applyViewport({ start: 800, end: 1600 }));
    act(() => control.applyViewport(undefined));
    expect(control.viewport).toBeUndefined();
    expect(control.currentView()).toEqual({ start: 0, length: 4500 });
  });
});
