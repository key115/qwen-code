// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: TrajectoryWaterfallCell.tsx（トラジェクトリ表の各行に描く
// ウォーターフォールバー）の単体テスト。React 19 の createRoot で jsdom 上に直接描画し、
// 出力された DOM の style（left/width の %）と data-* 属性を検証する。
// 検証の観点は「共有ビューポート（viewport）座標への変換」「表示範囲での切り詰め（clip）」
// 「範囲外は描かない」「0 ms や欠損データでも NaN/Infinity を出さない」の 4 点。
// 実際の呼び出し元は TrajectoryPanel.tsx の行描画。

import { afterEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ComponentProps } from 'react';
import type { TimelineSpan } from '../../trajectory/buildTimeline';
import type { TrajectoryRow } from '../../trajectory/types';
import { TrajectoryWaterfallCell } from './TrajectoryWaterfallCell';

// 【補足】IS_REACT_ACT_ENVIRONMENT=true は「このテストは act() で更新を包む環境だ」と React に
// 伝えるフラグ。無いと act() 使用時に警告が出る。mounted は描画したルートを覚えておき、
// afterEach で unmount と DOM 除去を行ってテスト間の干渉を防ぐ。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const mounted: Array<{ root: Root; container: HTMLElement }> = [];
afterEach(() => {
  mounted.forEach(({ root, container }) => {
    act(() => root.unmount());
    container.remove();
  });
  mounted.length = 0;
});
// 【補足】ヘルパー:
// - draw: props を渡してセルを 1 つ描画し、コンテナ要素を返す。
//   ComponentProps<typeof X> は「コンポーネント X の props 型」を取り出す型ユーティリティ。
// - span: start/end（と任意の TTFT 終端）だけを変えたテスト用 TimelineSpan を作る。
//   row は検証に関係しないので `as TrajectoryRow` で最小限のオブジェクトを型だけ合わせている。
// - bar: 描画されたバー要素（data-testid="trajectory-waterfall-span"）を取得する。無ければ null。
function draw(props: ComponentProps<typeof TrajectoryWaterfallCell>) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  act(() => root.render(<TrajectoryWaterfallCell {...props} />));
  return container;
}
function span(start: number, end: number, ttftEnd?: number): TimelineSpan {
  return {
    rowKey: 'tool:A',
    row: { kind: 'tool' } as TrajectoryRow,
    start,
    end,
    lane: 1,
    error: false,
    ttftEnd,
  };
}
function bar(container: HTMLElement) {
  return container.querySelector<HTMLElement>(
    '[data-testid="trajectory-waterfall-span"]',
  );
}
// 【補足】各 it は、位置計算（% 変換）・切り詰め・非表示条件・退化ケースをそれぞれ 1 観点ずつ検証する。
describe('TrajectoryWaterfallCell', () => {
  // 【補足】並行して重なり合う 2 つのツール呼び出しが、同じ viewport（800〜1600、幅 800）を
  // 基準に配置されることを確認する。A=800〜1400 → left 0%・width 75%、
  // B=1000〜1600 → left 25%・width 75%。total（4500）ではなく viewport 基準で計算される点が要点で、
  // 行ごとに別基準で描くと縦に並べたときに時間軸がずれてしまう。
  it('draws overlapping tools in the same shared viewport coordinates', () => {
    const viewport = { start: 800, end: 1600 };
    const a = bar(draw({ span: span(800, 1400), total: 4500, viewport }));
    const b = bar(draw({ span: span(1000, 1600), total: 4500, viewport }));
    expect(a?.style.left).toBe('0%');
    expect(a?.style.width).toBe('75%');
    expect(b?.style.left).toBe('25%');
    expect(b?.style.width).toBe('75%');
  });
  // 【補足】viewport（500〜900）の外にはみ出す部分が切り詰められることを確認する。
  // - バー 0〜1000 → 500〜900 に切り詰められ width 100%。
  // - TTFT 終端 700 → バー内 (700-500)/(900-500) = 50%（TTFT 幅はバー幅に対する比率）。
  // - 選択範囲 range 400〜800 → 500〜800 に切り詰められ 300/400 = 75%。
  it('clips TTFT and the committed time range to the viewport', () => {
    const container = draw({
      span: span(0, 1000, 700),
      total: 4500,
      viewport: { start: 500, end: 900 },
      range: { start: 400, end: 800 },
    });
    expect(bar(container)?.style.width).toBe('100%');
    expect(
      container.querySelector<HTMLElement>(
        '[data-testid="trajectory-waterfall-ttft"]',
      )?.style.width,
    ).toBe('50%');
    expect(
      container.querySelector<HTMLElement>(
        '[data-testid="trajectory-waterfall-range"]',
      )?.style.width,
    ).toBe('75%');
  });
  // 【補足】viewport より前に終わる区間（0〜100）はバー自体を描かないこと、
  // また区間は見えていても TTFT（100）が viewport 開始（500）より前に終わっていれば
  // TTFT 部分を描かないことを確認する（幅 0 や負の幅の要素を残さないため）。
  it('does not draw an offscreen span or TTFT that ended before the viewport', () => {
    expect(
      bar(
        draw({
          span: span(0, 100),
          total: 1000,
          viewport: { start: 500, end: 900 },
        }),
      ),
    ).toBeNull();
    const container = draw({
      span: span(0, 1000, 100),
      total: 1000,
      viewport: { start: 500, end: 900 },
    });
    expect(
      container.querySelector('[data-testid="trajectory-waterfall-ttft"]'),
    ).toBeNull();
  });
  // 【補足】total=0 かつ区間長 0 という退化ケースで、0 除算による NaN/Infinity が
  // style に出ないこと（点表示 data-zero、left 0%）と、このセルが aria-hidden の装飾で
  // フォーカス可能な要素（button や tabindex）を持たないこと（キーボード操作の邪魔をしない）を確認する。
  it('keeps zero timing finite and has no focusable controls', () => {
    const container = draw({ span: span(0, 0), total: 0 });
    expect(bar(container)?.dataset.zero).toBe('true');
    expect(bar(container)?.style.left).toBe('0%');
    expect(container.innerHTML).not.toMatch(/NaN|Infinity/);
    expect(container.querySelector('button,[tabindex]')).toBeNull();
  });
  // 【補足】タイムライン末尾（1000）ちょうどにある長さ 0 のマーカーが、範囲外扱いで消えずに
  // left 100% で描かれ、data-at-end が付くこと（CSS で右端の内側に収めるための目印）を確認する。
  it('retains the last zero-duration marker inside the right edge', () => {
    const container = draw({ span: span(1000, 1000), total: 1000 });
    expect(bar(container)?.dataset.atEnd).toBe('true');
    expect(bar(container)?.style.left).toBe('100%');
  });
  // 【補足】span が無い（タイミング情報が欠損した）行では、推測でバーを作らず '—' だけを表示することを確認する。
  it('shows no invented bar for missing timing', () => {
    const container = draw({ total: 1000 });
    expect(container.textContent).toBe('—');
    expect(bar(container)).toBeNull();
  });
});
