// @vitest-environment jsdom
import { useMemo, type ReactNode } from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import {
  type ColumnDef,
  getCoreRowModel,
  useReactTable,
} from '@tanstack/react-table';
import { describe, expect, it } from 'vitest';

import { DataTable, type DataTableColumnMeta } from './data-table';

// 【補足】このファイルの役割: ./data-table.tsx（TanStack Table を使った共通テーブル部品）の
// 列幅計算と列固定（sticky）の挙動を検証する。
// 列ごとの meta（DataTableColumnMeta）で指定する主な項目:
// - width: 最小幅（px）。fixedWidth: true なら余り幅を配分せず固定。
// - fluidWeight: コンテナに余り幅があるとき、その幅を按分する重み（省略時は width が重み）。
// - fixed: 'left' / 'right' で左右に固定（横スクロールしても見え続ける列）。
// 各 Harness コンポーネントは、テストごとに異なる列定義でテーブルを組み立てる小さなテスト用部品。
// `satisfies DataTableColumnMeta` は「型を変えずに、その型の条件を満たすかだけをコンパイル時に検査する」TS 構文。

// 【補足】act() を使うテスト環境だと React に伝えて警告を抑える。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

interface Item {
  sized: string;
  automatic: string;
}

// 【補足】width 指定あり（200px）の列と、幅指定なしの列が混在するテーブル。
// TanStack Table の useReactTable はフックなので、コンポーネント内で呼ぶ必要がある（そのための Harness）。
// columns を useMemo で固定しないと描画ごとに新しい配列になり、テーブルが再計算され続ける。
function TableHarness() {
  const columns = useMemo<ColumnDef<Item>[]>(
    () => [
      {
        accessorKey: 'sized',
        header: 'Sized',
        meta: { width: 200 } satisfies DataTableColumnMeta,
      },
      { accessorKey: 'automatic', header: 'Automatic' },
    ],
    [],
  );
  const table = useReactTable({
    data: [{ sized: 'Sized', automatic: 'Automatic' }],
    columns,
    getCoreRowModel: getCoreRowModel(),
  });
  return <DataTable table={table} />;
}

// 【補足】左固定列 2 つ（1 列目は伸縮可・2 列目は fixedWidth）＋伸縮可能な通常列 1 つ。
// 1 列目の幅が余り幅で伸びたとき、2 列目の固定位置（left）がそれに追従するかを見るための構成。
function FixedTableHarness() {
  const columns = useMemo<ColumnDef<Item>[]>(
    () => [
      {
        accessorKey: 'sized',
        header: 'First',
        meta: {
          fixed: 'left',
          width: 100,
          fluidWeight: 1,
        } satisfies DataTableColumnMeta,
      },
      {
        accessorKey: 'automatic',
        header: 'Second',
        meta: {
          fixed: 'left',
          fixedWidth: true,
          width: 100,
        } satisfies DataTableColumnMeta,
      },
      {
        id: 'remaining',
        header: 'Remaining',
        cell: () => 'Remaining',
        meta: { width: 100, fluidWeight: 1 } satisfies DataTableColumnMeta,
      },
    ],
    [],
  );
  const table = useReactTable({
    data: [{ sized: 'First', automatic: 'Second' }],
    columns,
    getCoreRowModel: getCoreRowModel(),
  });
  return <DataTable table={table} />;
}

// 【補足】同じ最小幅 100px で、余り幅の重みが 1 : 3 の 2 列。
function FluidWeightTableHarness() {
  const columns = useMemo<ColumnDef<Item>[]>(
    () => [
      {
        accessorKey: 'sized',
        header: 'One',
        meta: { width: 100, fluidWeight: 1 } satisfies DataTableColumnMeta,
      },
      {
        accessorKey: 'automatic',
        header: 'Three',
        meta: { width: 100, fluidWeight: 3 } satisfies DataTableColumnMeta,
      },
    ],
    [],
  );
  const table = useReactTable({
    data: [{ sized: 'One', automatic: 'Three' }],
    columns,
    getCoreRowModel: getCoreRowModel(),
  });
  return <DataTable table={table} />;
}

// 【補足】左固定 200px・右固定 200px の間に通常列を挟んだ構成。狭い幅で描画し、
// 左右の固定領域が重なりそうなときの挙動を見る。
function NarrowFixedTableHarness() {
  const columns = useMemo<ColumnDef<Item>[]>(
    () => [
      {
        accessorKey: 'sized',
        header: 'Left',
        meta: {
          fixed: 'left',
          fixedWidth: true,
          width: 200,
        } satisfies DataTableColumnMeta,
      },
      {
        accessorKey: 'automatic',
        header: 'Middle',
        meta: { width: 100 } satisfies DataTableColumnMeta,
      },
      {
        id: 'right',
        header: 'Right',
        cell: () => 'Right',
        meta: {
          fixed: 'right',
          fixedWidth: true,
          width: 200,
        } satisfies DataTableColumnMeta,
      },
    ],
    [],
  );
  const table = useReactTable({
    data: [{ sized: 'Left', automatic: 'Middle' }],
    columns,
    getCoreRowModel: getCoreRowModel(),
  });
  return <DataTable table={table} />;
}

// 【補足】指定した表示幅でテーブルを描画するヘルパー。jsdom には実レイアウトが無いため次の手順で再現する:
// 1. ResizeObserver を、コールバックを捕まえるだけの偽クラスに差し替える。
// 2. 描画後、スクロールコンテナ（data-slot="table-container"）の clientWidth/scrollWidth を
//    指定幅に上書きする（Object.defineProperties で読み取り専用プロパティを差し替える）。
// 3. 捕まえたコールバックを手動で呼び、「サイズが変わった」と部品に通知して幅計算を走らせる。
// 戻り値の cleanup でアンマウントと ResizeObserver の復元を行う（各テストの finally で呼ぶ）。
function renderAtWidth(element: ReactNode, width: number) {
  let resize: ResizeObserverCallback = () => undefined;
  const originalResizeObserver = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(callback: ResizeObserverCallback) {
      resize = callback;
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  } as typeof ResizeObserver;
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(element));
  const scroller = container.querySelector(
    '[data-slot="table-container"]',
  ) as HTMLElement;
  Object.defineProperties(scroller, {
    clientWidth: { configurable: true, value: width },
    scrollWidth: { configurable: true, value: width },
  });
  act(() => resize([], {} as ResizeObserver));
  return {
    container,
    cleanup: () => {
      act(() => root.unmount());
      container.remove();
      globalThis.ResizeObserver = originalResizeObserver;
    },
  };
}

describe('DataTable', () => {
  // 【補足】横スクロール用コンテナは縦方向をスクロールさせない（overflow-y-hidden）こと。
  // 縦スクロールは外側（ページや親パネル）に任せ、スクロール領域の入れ子を避ける。
  it('keeps vertical scrolling outside the horizontal table scroller', () => {
    const { container, cleanup } = renderAtWidth(<TableHarness />, 600);
    try {
      expect(
        container.querySelector('[data-slot="table-container"]')?.className,
      ).toContain('overflow-y-hidden');
    } finally {
      cleanup();
    }
  });

  // 【補足】幅未指定の列が 1 つでもあると按分は行わず、指定列は 200px のまま、
  // 残りの幅はブラウザの自動レイアウトで幅未指定の列に任せる（style.width が空）。
  it('leaves remaining fluid width to columns without an explicit width', () => {
    const { container, cleanup } = renderAtWidth(<TableHarness />, 600);
    try {
      const columns = container.querySelectorAll('col');
      expect(columns[0]!.style.width).toBe('200px');
      expect(columns[1]!.style.width).toBe('');
    } finally {
      cleanup();
    }
  });

  // 【補足】計算例: 最小幅合計 300px、表示幅 600px → 余り 300px。重みは 1 列目 1・3 列目 1
  // （2 列目は fixedWidth なので配分対象外）→ 各 +150px。1 列目は 250px、2 列目は 100px のまま。
  // 2 列目の left は「前にある固定列の実際の幅」= 250px でなければならない（width の 100px ではない）。
  it('offsets fixed columns by the resolved width of preceding columns', () => {
    const { container, cleanup } = renderAtWidth(<FixedTableHarness />, 600);
    try {
      const headers = container.querySelectorAll('th');
      expect(headers[0]!.style.width).toBe('250px');
      expect(headers[1]!.style.width).toBe('100px');
      expect(headers[1]!.style.left).toBe('250px');
    } finally {
      cleanup();
    }
  });

  // 【補足】計算例: 余り 600 - 200 = 400px を 1 : 3 で按分 → +100 / +300 → 200px / 400px。
  it('distributes extra width by fluidWeight', () => {
    const { container, cleanup } = renderAtWidth(
      <FluidWeightTableHarness />,
      600,
    );
    try {
      const headers = container.querySelectorAll('th');
      expect(headers[0]!.style.width).toBe('200px');
      expect(headers[1]!.style.width).toBe('400px');
    } finally {
      cleanup();
    }
  });

  // 【補足】表示幅 350px < 左固定 200 + 右固定 200 = 400px なので、右固定を解除（sticky を外す）する。
  // 解除しないと左右の固定列が重なり、本文も見えなくなる。左固定は維持される（left = 0px）。
  it('unpins right columns before fixed regions overlap', () => {
    const { container, cleanup } = renderAtWidth(
      <NarrowFixedTableHarness />,
      350,
    );
    try {
      const headers = container.querySelectorAll('th');
      expect(headers[0]!.className).toContain('sticky');
      expect(headers[0]!.style.left).toBe('0px');
      expect(headers[2]!.className).not.toContain('sticky');
      expect(headers[2]!.style.right).toBe('');
      const cells = container.querySelectorAll('td');
      expect(cells[2]!.className).not.toContain('sticky');
      expect(cells[2]!.style.right).toBe('');
    } finally {
      cleanup();
    }
  });
});
