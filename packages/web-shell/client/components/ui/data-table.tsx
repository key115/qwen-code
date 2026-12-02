// 【補足】このファイルの役割: TanStack Table（@tanstack/react-table。ヘッドレスな表データ管理ライブラリ）の
// テーブルインスタンスを受け取り、table.tsx の部品で描画する汎用データテーブル（DataTable）と
// ページ送り UI（DataTablePagination）を提供する。
// TanStack Table はソート・ページング・選択などの「状態とロジック」だけを持ち、見た目はこのファイルが担当する。
// 独自機能: 列ごとのメタ情報（DataTableColumnMeta）による幅制御、空き幅の比例配分（fluid レイアウト）、
// 左右の列固定（sticky）とスクロール位置に応じた影、セル内容の省略表示とツールチップ。
// 主な呼び出し元: client/components/SessionOverviewPanel.tsx、client/components/workspaces/WorkspacesOverviewPanel.tsx
// （列定義の meta に width / fluidWeight / stopRowClick などを指定している）。
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ComponentProps, CSSProperties, ReactNode } from 'react';
import {
  flexRender,
  type Row,
  type Table as TanStackTable,
} from '@tanstack/react-table';

import { cn } from '@/lib/utils';
import { Button } from './button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from './select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from './table';
import { Tooltip, TooltipContent, TooltipTrigger } from './tooltip';

// 【補足】列定義（ColumnDef）の meta に載せる、このテーブル独自の列設定。
// - headerClassName: ヘッダーセルに追加するクラス。
// - width: 最小幅（px）。fluid レイアウト時はこれを基準に余り幅が加算される。
// - fixedWidth: true なら余り幅を配分せず width 固定。
// - fluidWeight: 余り幅を配分するときの重み（省略時は width を重みとして使う。0 なら配分しない）。
// - fixed / fixedOffset / fixedEdge: 左右への列固定（position: sticky）、固定位置のオフセット、
//   固定列群の端（影を描く列）かどうか。
// - stopRowClick: セルのクリックを行クリック（onRowClick）へ伝播させない（行内ボタン等の列で使う）。
// - truncate: 内容を 1 行に省略表示するか（関数なら行ごとに判定）。既定は省略する。
// - tooltip: 行データからツールチップ内容を作る関数。
// `<TData = unknown>` は既定値付きの型パラメータ（Java のジェネリクスには無い機能）。
export interface DataTableColumnMeta<TData = unknown> {
  headerClassName?: string;
  width?: number;
  fixedWidth?: boolean;
  fluidWeight?: number;
  fixed?: 'left' | 'right';
  fixedOffset?: number;
  fixedEdge?: boolean;
  stopRowClick?: boolean;
  truncate?: boolean | ((row: TData) => boolean);
  tooltip?: (row: TData) => ReactNode;
}

// 【補足】TanStack Table の columnDef.meta は unknown 型なので、DataTableColumnMeta として扱うためのヘルパー。
// meta が未指定なら空オブジェクトを返す。`as` は型アサーション（実行時チェックは無く、Java のキャストと違い例外も出ない）。
function columnMeta<TData = unknown>(column: {
  columnDef: { meta?: unknown };
}): DataTableColumnMeta<TData> {
  return (column.columnDef.meta ?? {}) as DataTableColumnMeta<TData>;
}

// 【補足】固定列（sticky）用のクラスを組み立てる。固定列でない、または固定が無効（fixedEnabled=false）なら undefined。
// 固定列はスクロールした本文の上に重なるため、背景色を不透明にし z-index を上げる（ヘッダーはさらに上）。
// 行ホバー/選択時の背景色も通常セルと揃える。fixedEdge の列には after 疑似要素で影を描き、
// 対応する側にスクロール済みの内容が隠れているとき（showLeftShadow/showRightShadow）だけ影を表示する。
function fixedClassName<TData>(
  meta: DataTableColumnMeta<TData>,
  header: boolean,
  showLeftShadow: boolean,
  showRightShadow: boolean,
  fixedEnabled: boolean,
): string | undefined {
  if (!meta.fixed || !fixedEnabled) return undefined;
  const showShadow =
    meta.fixedEdge &&
    (meta.fixed === 'left' ? showLeftShadow : showRightShadow);
  return cn(
    'sticky bg-background transition-colors',
    header
      ? 'z-20'
      : 'z-10 group-hover:bg-[color-mix(in_srgb,var(--muted)_50%,var(--background))] group-data-[state=selected]:bg-muted',
    meta.fixedEdge &&
      "after:pointer-events-none after:absolute after:top-0 after:-bottom-px after:w-[30px] after:content-[''] after:transition-shadow",
    meta.fixedEdge &&
      (meta.fixed === 'left' ? 'after:left-full' : 'after:right-full'),
    showShadow &&
      (meta.fixed === 'left'
        ? 'after:shadow-[inset_10px_0_8px_-8px_var(--border)]'
        : 'after:shadow-[inset_-10px_0_8px_-8px_var(--border)]'),
  );
}

// 【補足】<col> 要素やセルに設定する幅スタイルを返す。minWidth は常に meta.width（最小幅）、
// maxWidth は fluid レイアウトかつ固定幅でない列なら無制限（'none'）にして余り幅で広がれるようにする。
function columnWidthStyle<TData>(
  meta: DataTableColumnMeta<TData>,
  fluidLayout: boolean,
  availableWidth: number,
  minimumWidth: number,
  fluidWeight: number,
): CSSProperties | undefined {
  const width = resolvedColumnWidth(
    meta,
    fluidLayout,
    availableWidth,
    minimumWidth,
    fluidWeight,
  );
  if (width === undefined || meta.width === undefined) return undefined;
  return {
    width,
    minWidth: meta.width,
    maxWidth: fluidLayout && !meta.fixedWidth ? 'none' : meta.width,
  };
}

// 【補足】列の実際の幅（px）を計算する。fluid レイアウトでない・固定幅・重み合計 0 のときは width そのまま。
// fluid のときは「余り幅 = availableWidth - 全列の最小幅合計」を各列の重みの比率で按分して width に加える。
// 例: 余り 200px、重み合計 100 で自列の重みが 25 なら、width + 50px。
function resolvedColumnWidth<TData>(
  meta: DataTableColumnMeta<TData>,
  fluidLayout: boolean,
  availableWidth: number,
  minimumWidth: number,
  fluidWeight: number,
): number | undefined {
  if (meta.width === undefined) return undefined;
  if (!fluidLayout || meta.fixedWidth || fluidWeight === 0) return meta.width;
  const weight = meta.fluidWeight ?? meta.width;
  return (
    meta.width +
    Math.max(0, availableWidth - minimumWidth) * (weight / fluidWeight)
  );
}

// 【補足】セル（th/td）用のスタイル。幅スタイルに加え、固定列なら left/right の sticky 位置を設定する。
// style[meta.fixed] は fixed が 'left' なら style.left、'right' なら style.right への代入になる。
// 何も設定が無ければ undefined を返し、不要な style 属性を出さない。
function columnStyle<TData>(
  meta: DataTableColumnMeta<TData>,
  fluidLayout: boolean,
  availableWidth: number,
  minimumWidth: number,
  fluidWeight: number,
  fixedOffset?: number,
  fixedEnabled = true,
): CSSProperties | undefined {
  const style =
    columnWidthStyle(
      meta,
      fluidLayout,
      availableWidth,
      minimumWidth,
      fluidWeight,
    ) ?? {};
  if (meta.fixed && fixedEnabled) {
    style[meta.fixed] = fixedOffset ?? meta.fixedOffset ?? 0;
  }
  return Object.keys(style).length > 0 ? style : undefined;
}

// 【補足】汎用データテーブル本体。引数:
// - table: useReactTable() で作成した TanStack Table インスタンス（行・列・ソート・選択などの状態を保持）。
// - emptyContent: 行が 0 件のときに表示する内容。
// - onRowClick: 行クリック時のコールバック。
// - rowClassName: 行に付けるクラス（文字列、または行ごとに計算する関数）。
// 残りの props は外側の div に渡す。`Omit<T, K>` は型 T からプロパティ K を除く型ユーティリティで、
// このコンポーネントが自前で設定する children / onClick / onScrollCapture / ref を利用側に上書きさせないため。
export function DataTable<TData>({
  table,
  className,
  emptyContent,
  onRowClick,
  rowClassName,
  ...props
}: Omit<
  ComponentProps<'div'>,
  'children' | 'onClick' | 'onScrollCapture' | 'ref'
> & {
  table: TanStackTable<TData>;
  emptyContent?: ReactNode;
  onRowClick?: (row: Row<TData>) => void;
  rowClassName?: string | ((row: Row<TData>) => string | undefined);
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  // 【補足】ここから描画ごとの幅計算。表示中の列について、最小幅合計（minimum）と
  // 余り幅を配分する重みの合計（fluidWeight）を集計する。
  const rowCount = table.getRowModel().rows.length;
  const visibleColumns = table.getVisibleLeafColumns();
  const widthMetrics = visibleColumns.reduce(
    (metrics, column) => {
      const meta = columnMeta(column);
      metrics.minimum += meta.width ?? 0;
      if (!meta.fixedWidth && meta.width !== undefined) {
        metrics.fluidWeight += meta.fluidWeight ?? meta.width;
      }
      return metrics;
    },
    { minimum: 0, fluidWeight: 0 },
  );
  // 【補足】fluidLayout: コンテナ幅が最小幅合計以上なら true（列を広げて全幅に合わせる）。
  // false なら minWidth を設定して横スクロールさせる（'scroll' レイアウト）。
  // availableWidth: スクロールコンテナの表示幅。fixedShadows: 左右の固定列に影を出すかどうか。
  const [fluidLayout, setFluidLayout] = useState(false);
  const [availableWidth, setAvailableWidth] = useState(0);
  const [fixedShadows, setFixedShadows] = useState({
    left: false,
    right: false,
  });
  // 【補足】余り幅の配分は、全列に width が指定されている場合だけ行う（幅未指定の列があると按分できないため）。
  const distributeFluidWidth =
    fluidLayout &&
    visibleColumns.every(
      (column) => columnMeta<TData>(column).width !== undefined,
    );
  const resolvedWidths = new Map(
    visibleColumns.map((column) => [
      column.id,
      resolvedColumnWidth(
        columnMeta<TData>(column),
        distributeFluidWidth,
        availableWidth,
        widthMetrics.minimum,
        widthMetrics.fluidWeight,
      ) ?? 0,
    ]),
  );
  // 【補足】左固定列は左から順に、右固定列は右から順に幅を積み上げて sticky のオフセット（left/right の値）を求める。
  // meta.fixedOffset が明示されていればそれを優先する。
  const fixedOffsets = new Map<string, number>();
  let leftOffset = 0;
  for (const column of visibleColumns) {
    const meta = columnMeta<TData>(column);
    if (meta.fixed !== 'left') continue;
    const offset = meta.fixedOffset ?? leftOffset;
    fixedOffsets.set(column.id, offset);
    leftOffset = Math.max(
      leftOffset,
      offset + (resolvedWidths.get(column.id) ?? 0),
    );
  }
  let rightOffset = 0;
  for (const column of [...visibleColumns].reverse()) {
    const meta = columnMeta<TData>(column);
    if (meta.fixed !== 'right') continue;
    const offset = meta.fixedOffset ?? rightOffset;
    fixedOffsets.set(column.id, offset);
    rightOffset = Math.max(
      rightOffset,
      offset + (resolvedWidths.get(column.id) ?? 0),
    );
  }
  const leftFixedWidth = visibleColumns.reduce(
    (width, column) =>
      columnMeta<TData>(column).fixed === 'left'
        ? width + (resolvedWidths.get(column.id) ?? 0)
        : width,
    0,
  );
  const rightFixedWidth = visibleColumns.reduce(
    (width, column) =>
      columnMeta<TData>(column).fixed === 'right'
        ? width + (resolvedWidths.get(column.id) ?? 0)
        : width,
    0,
  );
  // 【補足】右固定は、表示幅が左右の固定列の合計より広いときだけ有効にする
  // （狭い画面で固定列同士が重なり本文が見えなくなるのを防ぐ）。幅未計測（0）の初回描画では有効扱い。
  const pinRightColumns =
    availableWidth === 0 || availableWidth > leftFixedWidth + rightFixedWidth;

  // 【補足】スクロールコンテナの寸法とスクロール位置からレイアウト状態を更新する。
  // 左影: 左へスクロール済み（scrollLeft > 0）。右影: 右側にまだ隠れた内容がある（1px は丸め誤差の許容）。
  // setFixedShadows は値が変わらないときに同じオブジェクトを返し、不要な再レンダリングを避ける。
  // useCallback は依存配列（widthMetrics.minimum）が変わらない限り同じ関数インスタンスを返すメモ化フック。
  const updateLayout = useCallback(
    (scroller: HTMLElement) => {
      setAvailableWidth(scroller.clientWidth);
      setFluidLayout(scroller.clientWidth >= widthMetrics.minimum);
      const next = {
        left: scroller.scrollLeft > 0,
        right:
          scroller.scrollLeft + scroller.clientWidth < scroller.scrollWidth - 1,
      };
      setFixedShadows((current) =>
        current.left === next.left && current.right === next.right
          ? current
          : next,
      );
    },
    [widthMetrics.minimum],
  );

  // 【補足】マウント時と行数変化時に、table.tsx の Table が描画するスクロールコンテナ
  // （data-slot="table-container"）を探してレイアウトを計測する。ResizeObserver でコンテナと表本体のサイズ変化を監視し、
  // 変化のたびに再計算する。ResizeObserver が無い環境（一部のテスト環境など）では初回計測のみ。
  // 戻り値の関数はクリーンアップ（アンマウント時・依存変化時に監視を解除）。
  useEffect(() => {
    const viewport = viewportRef.current;
    const scroller = viewport?.querySelector<HTMLElement>(
      '[data-slot="table-container"]',
    );
    if (!viewport || !scroller) return;
    const update = () => updateLayout(scroller);
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(update);
    observer.observe(scroller);
    const renderedTable = scroller.querySelector('[data-slot="table"]');
    if (renderedTable) observer.observe(renderedTable);
    return () => observer.disconnect();
  }, [rowCount, updateLayout]);

  // 【補足】描画構造の説明（JSX 内にはコメントを置かない方針のためここに記載）:
  // - onScrollCapture: キャプチャフェーズでスクロールを捕捉し、内部コンテナの横スクロール時に影の表示を更新する。
  // - <colgroup>/<col>: table-layout: fixed と組み合わせて列幅を決める。
  // - ヘッダー: ソート状態を aria-sort（ascending/descending）で支援技術に伝える。
  //   header.isPlaceholder はグループヘッダーで空になる位置。flexRender は列定義の header/cell
  //   （文字列・関数・コンポーネントのいずれか）を描画する TanStack のヘルパー。
  // - 本文: 0 件かつ emptyContent 指定時は全列結合のセルで表示。選択行は data-state="selected"。
  // - セル: tooltip 指定があれば Tooltip で包み、幅制約付きで省略表示する列は min-w-0 truncate の div で包む。
  //   stopRowClick の列は stopPropagation() で行クリックへの伝播を止める。
  return (
    <div
      {...props}
      ref={viewportRef}
      data-slot="data-table-viewport"
      className={cn('overflow-hidden rounded-md border', className)}
      onScrollCapture={(event) => {
        const target = event.target as HTMLElement;
        if (target.dataset.slot === 'table-container') {
          updateLayout(target);
        }
      }}
    >
      <Table
        data-layout={fluidLayout ? 'fluid' : 'scroll'}
        style={{
          minWidth: fluidLayout ? undefined : widthMetrics.minimum,
          tableLayout: 'fixed',
        }}
      >
        <colgroup>
          {table.getVisibleLeafColumns().map((column) => (
            <col
              key={column.id}
              style={columnWidthStyle(
                columnMeta<TData>(column),
                distributeFluidWidth,
                availableWidth,
                widthMetrics.minimum,
                widthMetrics.fluidWeight,
              )}
            />
          ))}
        </colgroup>
        <TableHeader>
          {table.getHeaderGroups().map((headerGroup) => (
            <TableRow key={headerGroup.id}>
              {headerGroup.headers.map((header) => {
                const meta = columnMeta(header.column);
                const sorted = header.column.getIsSorted();
                return (
                  <TableHead
                    key={header.id}
                    aria-sort={
                      sorted === 'asc'
                        ? 'ascending'
                        : sorted === 'desc'
                          ? 'descending'
                          : undefined
                    }
                    className={cn(
                      meta.headerClassName,
                      fixedClassName(
                        meta,
                        true,
                        fixedShadows.left,
                        fixedShadows.right,
                        meta.fixed !== 'right' || pinRightColumns,
                      ),
                    )}
                    style={columnStyle(
                      meta,
                      distributeFluidWidth,
                      availableWidth,
                      widthMetrics.minimum,
                      widthMetrics.fluidWeight,
                      fixedOffsets.get(header.column.id),
                      meta.fixed !== 'right' || pinRightColumns,
                    )}
                  >
                    {header.isPlaceholder
                      ? null
                      : flexRender(
                          header.column.columnDef.header,
                          header.getContext(),
                        )}
                  </TableHead>
                );
              })}
            </TableRow>
          ))}
        </TableHeader>
        <TableBody>
          {rowCount === 0 && emptyContent !== undefined && (
            <TableRow
              data-slot="data-table-empty"
              className="hover:bg-transparent"
            >
              <TableCell
                colSpan={table.getVisibleLeafColumns().length}
                className="h-24 text-center text-muted-foreground"
              >
                {emptyContent}
              </TableCell>
            </TableRow>
          )}
          {table.getRowModel().rows.map((row) => (
            <TableRow
              key={row.id}
              className={cn(
                'group',
                typeof rowClassName === 'function'
                  ? rowClassName(row)
                  : rowClassName,
              )}
              data-state={row.getIsSelected() ? 'selected' : undefined}
              onClick={onRowClick ? () => onRowClick(row) : undefined}
            >
              {row.getVisibleCells().map((cell) => {
                const meta = columnMeta<TData>(cell.column);
                const tooltip = meta.tooltip?.(row.original);
                const content = flexRender(
                  cell.column.columnDef.cell,
                  cell.getContext(),
                );
                const truncate =
                  typeof meta.truncate === 'function'
                    ? meta.truncate(row.original)
                    : meta.truncate !== false;
                const constrained =
                  meta.width !== undefined && !meta.fixedWidth && truncate;
                return (
                  <TableCell
                    key={cell.id}
                    className={cn(
                      fixedClassName(
                        meta,
                        false,
                        fixedShadows.left,
                        fixedShadows.right,
                        meta.fixed !== 'right' || pinRightColumns,
                      ),
                    )}
                    style={columnStyle(
                      meta,
                      distributeFluidWidth,
                      availableWidth,
                      widthMetrics.minimum,
                      widthMetrics.fluidWeight,
                      fixedOffsets.get(cell.column.id),
                      meta.fixed !== 'right' || pinRightColumns,
                    )}
                    onClick={
                      meta.stopRowClick
                        ? (event) => event.stopPropagation()
                        : undefined
                    }
                  >
                    {tooltip !== undefined && tooltip !== null ? (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <div
                            className={cn(constrained && 'min-w-0 truncate')}
                          >
                            {content}
                          </div>
                        </TooltipTrigger>
                        <TooltipContent>{tooltip}</TooltipContent>
                      </Tooltip>
                    ) : constrained ? (
                      <div className="min-w-0 truncate">{content}</div>
                    ) : (
                      content
                    )}
                  </TableCell>
                );
              })}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

// 【補足】ページ送り UI。1 ページあたりの行数選択（Select）、前へ/次へボタン、現在ページ表示から成る。
// labels で表示文言を受け取るのは、利用側で i18n（多言語化）した文言を渡すため。
// page は (現在ページ番号 1 始まり, 総ページ数) から表示内容を作る関数。
// 行数変更時は onPageSizeChange（設定の永続化などに使う【推測】）を呼んでから table.setPageSize() を呼ぶ。
// `onPageSizeChange?.(x)` はオプショナルチェーン呼び出しで、未指定（undefined）なら何もしない。
export function DataTablePagination<TData>({
  table,
  pageSizes,
  labels,
  onPageSizeChange,
}: {
  table: TanStackTable<TData>;
  pageSizes: readonly number[];
  labels: {
    rowsPerPage: string;
    previous: ReactNode;
    next: ReactNode;
    page: (current: number, total: number) => ReactNode;
  };
  onPageSizeChange?: (pageSize: number) => void;
}) {
  return (
    <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
      <span className="text-xs text-muted-foreground">
        {labels.rowsPerPage}
      </span>
      <Select
        value={String(table.getState().pagination.pageSize)}
        onValueChange={(value) => {
          const pageSize = Number(value);
          onPageSizeChange?.(pageSize);
          table.setPageSize(pageSize);
        }}
      >
        <SelectTrigger
          size="sm"
          className="w-20 text-xs"
          aria-label={labels.rowsPerPage}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {pageSizes.map((pageSize) => (
            <SelectItem key={pageSize} value={String(pageSize)}>
              {pageSize}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={!table.getCanPreviousPage()}
        onClick={() => table.previousPage()}
      >
        {labels.previous}
      </Button>
      <span className="text-xs text-muted-foreground">
        {labels.page(
          table.getState().pagination.pageIndex + 1,
          table.getPageCount(),
        )}
      </span>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={!table.getCanNextPage()}
        onClick={() => table.nextPage()}
      >
        {labels.next}
      </Button>
    </div>
  );
}
