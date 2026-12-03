// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { SvgLineChart } from './SvgLineChart';

// 【補足】このファイルの役割: 依存ライブラリを使わず SVG で折れ線グラフを描く SvgLineChart.tsx の
// コンポーネントテスト。SVG の path 要素の `d` 属性（M=moveto で始点へ移動、L=lineto で線を引く）や
// 末尾の点（circle）、凡例テキスト（最新値・ピーク値）を検査して、系列データが正しく描画されるかを確かめる。
// 【推測】使用箇所はメモリ使用量などを時系列表示する診断系ダイアログ。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

// 【補足】コンテナ div を body に追加して React ルートを作りレンダリングする共通ヘルパー。
function render(ui: React.ReactElement) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(ui));
  return container;
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
});

describe('SvgLineChart', () => {
  // 【補足】値が入った 1 系列で、折れ線 path・最新値・ピーク値・末尾の点が描かれることを検証。
  it('renders a polyline path, current value, peak, and end dot for a populated series', () => {
    const el = render(
      <SvgLineChart
        series={[
          { label: 'RSS', values: [10, 20, 15, 30], color: 'var(--primary)' },
        ]}
        format={(v) => `${v}mb`}
      />,
    );
    const paths = el.querySelectorAll('path');
    expect(paths.length).toBe(1);
    const d = paths[0].getAttribute('d') ?? '';
    expect(d.startsWith('M')).toBe(true); // moveto on the first point （最初の点へ moveto）
    expect(d).toContain('L'); // lineto for the rest （残りの点へは lineto）
    // legend shows the latest value and the peak
    // 凡例には最新値とピーク値が表示される
    expect(el.textContent).toContain('30mb');
    expect(el.textContent).toContain('peak 30mb');
    // one current-value dot on the last point
    // 最後の点に現在値を示すドットが 1 つ
    expect(el.querySelectorAll('circle').length).toBe(1);
  });

  // 【補足】複数系列が 1 つの軸を共有し、系列ごとに path と点が描かれ、凡例にラベルが出ることを検証。
  it('draws multiple series sharing one axis', () => {
    const el = render(
      <SvgLineChart
        series={[
          { label: 'in', values: [0, 100], color: 'var(--a)' },
          { label: 'out', values: [0, 20], color: 'var(--b)' },
        ]}
      />,
    );
    expect(el.querySelectorAll('path').length).toBe(2);
    expect(el.querySelectorAll('circle').length).toBe(2);
    expect(el.textContent).toContain('in');
    expect(el.textContent).toContain('out');
  });

  // 【補足】空配列の系列でも例外にならず、空の path・点なし・ピーク表示なしになる境界ケースを検証。
  it('renders no line and no peak for an empty series', () => {
    const el = render(
      <SvgLineChart series={[{ label: 'x', values: [], color: 'var(--a)' }]} />,
    );
    expect(el.querySelector('path')?.getAttribute('d')).toBe('');
    expect(el.querySelectorAll('circle').length).toBe(0);
    expect(el.textContent).not.toContain('peak');
  });

  // 【補足】1 点だけの系列は x 座標を決める区間がない（0 除算になりうる）ため、横幅中央に置いて点を描くことを検証。
  it('places a single-point series mid-width so its dot still renders', () => {
    const el = render(
      <SvgLineChart
        series={[{ label: 'x', values: [42], color: 'var(--a)' }]}
      />,
    );
    // one moveto point, no line segment, but a visible dot
    // moveto の点が 1 つだけで線分はないが、ドットは表示される
    const d = el.querySelector('path')?.getAttribute('d') ?? '';
    expect(d.startsWith('M')).toBe(true);
    expect(d).not.toContain('L');
    expect(el.querySelectorAll('circle').length).toBe(1);
  });
});
