// 【補足】このファイルの役割: Markdown 中の表（<table>）を、表計算ソフト風の「拡張テーブル」として
// 描画するコンポーネント。主な機能:
//   - 列ごとの並べ替え（ソート）・値/テキスト/数値フィルター・列の表示切替・列幅変更・列のドラッグ並べ替え
//   - セル範囲選択（マウス/タッチ/キーボード）と選択範囲の合計・平均などの統計表示、クリップボードへのコピー
//     （TSV テキスト / Markdown 表）
//   - 長いセルの全文ダイアログ、表示密度の切替、全画面（展開）表示
// 主な呼び出し元: ./Markdown.tsx の createComponents()。tableMode === 'advanced' のとき react-markdown の
// table 要素をこの EnhancedMarkdownTable に置き換える（ErrorBoundary で包み、例外時や上限超過時は
// PlainMarkdownTable を fallback として表示）。テストは ./EnhancedMarkdownTable.test.tsx。
// 入力は react-markdown が生成した <thead>/<tbody>/<tr>/<td> の React 要素ツリーで、parseTable() が
// それを EnhancedTableData（ヘッダー・行・セルの配列）に変換してから、状態（ソート・フィルター等）を適用して描画する。
// スタイルは ./EnhancedMarkdownTable.module.css（CSS Modules。クラス名がファイル単位でスコープされる）。
import {
  Children,
  Fragment,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ClipboardEvent,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
  type TouchEvent as ReactTouchEvent,
} from 'react';
import { useI18n } from '../../i18n';
import { useInteractionBlocker } from '../../interactionBlockContext';
import { useWebShellPortalRoot } from '../../portalRoot';
import { getShadowAwareActiveElement } from '../../utils/dom';
import {
  warnClipboardWriteFailure,
  writeClipboardText,
} from '../../utils/clipboard';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import {
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from '../ui/popover';
import {
  ArrowDownUpIcon,
  BoltIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
  CopyIcon,
  FilterIcon,
  GripVerticalIcon,
  Maximize2Icon,
  Minimize2Icon,
  MinusIcon,
  PlusIcon,
  Rows3Icon,
  XIcon,
} from 'lucide-react';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '../ui/tooltip';
import styles from './EnhancedMarkdownTable.module.css';
import markdownStyles from './Markdown.module.css';

// 【補足】表関連の React 要素（table/thead/tr/td 等）を表す型。children と style だけを参照する。
// ReactElement<P> はジェネリクスで props の型 P を指定する（Java のジェネリクスと同じ考え方）。
type TableElement = ReactElement<{
  children?: ReactNode;
  style?: CSSProperties;
}>;
// 【補足】カスタムフィルターの演算子。文字列用（含む/等しい/等しくない/前方一致/後方一致）と
// 数値用（>, >=, <, <=, 範囲）。表示密度は標準/コンパクト/ゆったりの 3 種。
type TextFilterOperator =
  | 'contains'
  | 'equals'
  | 'notEquals'
  | 'startsWith'
  | 'endsWith';
type NumberFilterOperator = 'gt' | 'gte' | 'lt' | 'lte' | 'between';
type TableDensity = 'standard' | 'compact' | 'comfortable';

// 【補足】セル 1 個のデータ。content=元の React ノード（リンク・太字等の装飾を保ったまま描画するため）、
// text=空白を正規化したプレーンテキスト（ソート・フィルター・統計用）、rawText=正規化前のテキスト
// （改行を保持。コピーや長文判定に使う）、textAlign=Markdown の列揃え（`:---:` 等）由来の配置。
export interface EnhancedTableCell {
  key: string;
  content: ReactNode;
  text: string;
  rawText?: string;
  isHeader: boolean;
  textAlign?: CSSProperties['textAlign'];
}

export interface EnhancedTableRow {
  key: string;
  cells: EnhancedTableCell[];
}

// 【補足】解析済みの表全体。headers は常に columnCount 個（ヘッダー行が無ければ既定の列名を補う）。
export interface EnhancedTableData {
  headers: EnhancedTableCell[];
  rows: EnhancedTableRow[];
  columnCount: number;
}

// 【補足】以下は UI 状態の型。SortState=ソート対象列と昇順/降順。
// SelectionRange=セル範囲選択（anchor=選択開始セル、focus=現在の端のセル。行・列は「表示順」の位置）。
interface SortState {
  columnIndex: number;
  direction: 'asc' | 'desc';
}

interface SelectionRange {
  anchorRow: number;
  anchorCol: number;
  focusRow: number;
  focusCol: number;
}

// 【補足】選択範囲の統計（件数・空でない件数・数値件数・合計・平均・最小・最大）と表示形式
// （数値/パーセント/通貨。通貨記号付き）。
interface SelectionStatistics {
  selectedCount: number;
  nonEmptyCount: number;
  numericCount: number;
  sum: number;
  average: number;
  min: number;
  max: number;
  format: 'number' | 'percent' | 'currency';
  currencySymbol?: string;
}

// 【補足】列フィルター。selectedValues=値の一覧から選んだ値（チェックボックス）、
// textFilter / numberFilter=カスタム条件。複数指定した場合はすべて満たす行だけ残る（matchesColumnFilter 参照）。
interface ColumnFilter {
  selectedValues?: string[];
  textFilter?: {
    operator: TextFilterOperator;
    value: string;
  };
  numberFilter?: {
    operator: NumberFilterOperator;
    value: string;
    valueTo?: string;
  };
}

interface OpenFilterMenu {
  columnIndex: number;
}

interface ColumnContextMenu {
  left: number;
  top: number;
}

interface ColumnResizeState {
  columnIndex: number;
  startX: number;
  startWidth: number;
}

interface CellDialogState {
  rowKey: string;
  columnIndex: number;
}

interface FilterOption {
  value: string;
  label: string;
  count: number;
}

// 【補足】演算子 → 表示ラベルの i18n キー。`Record<TextFilterOperator, string>` にすることで、
// ユニオン型の全メンバーにキーが定義されていなければコンパイルエラーになる（漏れ防止）。
const TEXT_FILTER_LABEL_KEYS: Record<TextFilterOperator, string> = {
  contains: 'markdownTable.filter.text.contains',
  equals: 'markdownTable.filter.text.equals',
  notEquals: 'markdownTable.filter.text.notEquals',
  startsWith: 'markdownTable.filter.text.startsWith',
  endsWith: 'markdownTable.filter.text.endsWith',
};

const NUMBER_FILTER_LABEL_KEYS: Record<NumberFilterOperator, string> = {
  gt: 'markdownTable.filter.number.gt',
  gte: 'markdownTable.filter.number.gte',
  lt: 'markdownTable.filter.number.lt',
  lte: 'markdownTable.filter.number.lte',
  between: 'markdownTable.filter.number.between',
};

// 【補足】拡張テーブルとして扱う上限（行 500・列 50）。これを超える表は性能上の理由から
// 拡張機能を使わず fallback（通常の表）で描画する（EnhancedMarkdownTable 参照）。
export const MAX_ENHANCED_TABLE_ROWS = 500;
export const MAX_ENHANCED_TABLE_COLUMNS = 50;
// Must stay in sync with --action-column-width in EnhancedMarkdownTable.module.css
// EnhancedMarkdownTable.module.css の --action-column-width と常に一致させること。
// 【補足】以下は列幅（px）・キーボードでの列幅変更幅・列ドラッグ用の独自 MIME タイプ・
// 長文セルと判定する閾値（60 文字超 or 3 行超）・自動スクロールのパラメータなどの定数。
const ACTION_COLUMN_WIDTH = 40;
const DEFAULT_COLUMN_WIDTH = 160;
const COMPACT_COLUMN_WIDTH = 72;
const MIN_COLUMN_WIDTH = 80;
const MAX_COLUMN_WIDTH = 640;
const KEYBOARD_COLUMN_RESIZE_STEP = 16;
const COLUMN_DRAG_MIME = 'application/x-qwen-web-shell-table-column';
const LONG_CELL_TEXT_LENGTH = 60;
const LONG_CELL_LINE_COUNT = 3;
const DENSITY_OPTIONS: TableDensity[] = ['standard', 'compact', 'comfortable'];
const ACTION_COLUMN_STYLE: CSSProperties = {
  width: ACTION_COLUMN_WIDTH,
  minWidth: ACTION_COLUMN_WIDTH,
  maxWidth: ACTION_COLUMN_WIDTH,
};
const AUTO_SCROLL_EDGE = 24;
const AUTO_SCROLL_MIN_STEP = 4;
const AUTO_SCROLL_MAX_STEP = 24;

// 【補足】範囲選択のドラッグ中、ポインタがスクロール領域の端（24px 以内）に入ったときの 1 回あたりの
// スクロール量を計算する。端に近いほど速く（最大 24px）、最低でも 4px 動かす。
function autoScrollStep(distanceIntoEdge: number): number {
  const ratio = Math.min(
    1,
    Math.max(0, 1 - distanceIntoEdge / AUTO_SCROLL_EDGE),
  );
  return Math.max(
    AUTO_SCROLL_MIN_STEP,
    Math.round(ratio * AUTO_SCROLL_MAX_STEP),
  );
}

function clampColumnWidth(width: number): number {
  return Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, width));
}

// 【補足】クリック対象がリンク・ボタン・入力欄など操作可能な要素かを判定する。
// そうした要素の上ではセル範囲選択を開始しない（リンクのクリック等を妨げないため）。
function isInteractiveSelectionTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    Boolean(
      target.closest(
        'a, button, input, textarea, select, [contenteditable="true"]',
      ),
    )
  );
}

function preventMenuTriggerDismiss(
  event: CustomEvent<{ originalEvent: PointerEvent | FocusEvent }>,
  trigger: HTMLButtonElement | null,
) {
  // A closing menu is still mounted when its trigger reopens it.
  // 閉じかけのメニューは、トリガーで再度開かれる時点でまだマウントされている。
  // 【補足】そのため「外側クリックで閉じる」処理がトリガーのクリックにも反応してしまう。
  // イベント経路（composedPath。Shadow DOM 越しでも辿れる）にトリガーが含まれていれば閉じる処理を止める。
  if (trigger && event.detail.originalEvent.composedPath().includes(trigger)) {
    event.preventDefault();
  }
}

// 【補足】Web Shell は Shadow DOM（ホストページの CSS から隔離された DOM サブツリー）内に
// 埋め込まれることがある。その場合、以下 2 つの関数で Radix UI のキーボード操作の不具合を補う。
// handleShadowToolbarMenuKeyDown: メニュー内の ↑↓/Home/End/PageUp/PageDown による項目移動を自前で行う。
function handleShadowToolbarMenuKeyDown(
  event: ReactKeyboardEvent<HTMLDivElement>,
) {
  const menu = event.currentTarget;
  if (
    event.defaultPrevented ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    !(menu.getRootNode() instanceof ShadowRoot) ||
    !['ArrowDown', 'ArrowUp', 'Home', 'End', 'PageUp', 'PageDown'].includes(
      event.key,
    )
  )
    return;
  // Radix's focus search skips items because document.activeElement stays the host.
  // Shadow DOM 内では document.activeElement がホスト要素のままなので、Radix のフォーカス探索が
  // 項目を飛ばしてしまう。そこで Shadow 対応の方法で現在のフォーカス要素を求めて自前で移動する。
  const items = Array.from(
    menu.querySelectorAll<HTMLElement>('[role^="menuitem"]'),
  );
  const current = items.findIndex(
    (item) => item === getShadowAwareActiveElement(menu),
  );
  const next =
    event.key === 'Home' || event.key === 'PageUp'
      ? 0
      : event.key === 'End' || event.key === 'PageDown'
        ? items.length - 1
        : current + (event.key === 'ArrowDown' ? 1 : -1);
  event.preventDefault();
  event.stopPropagation();
  items[Math.max(0, Math.min(items.length - 1, next))]?.focus();
}

// 【補足】Shadow DOM 内のダイアログ/パネルで Tab キーのフォーカストラップ（最後の要素から先頭へ、
// Shift+Tab で先頭から最後へ循環）を自前で実装する。
function handleShadowDialogTab(event: ReactKeyboardEvent<HTMLDivElement>) {
  const panel = event.currentTarget;
  if (
    event.key !== 'Tab' ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.defaultPrevented ||
    !(panel.getRootNode() instanceof ShadowRoot)
  )
    return;
  // Radix checks document.activeElement, which is the shadow host.
  // Radix は document.activeElement を確認するが、Shadow DOM 内ではそれがシャドウホストになってしまう。
  // 【補足】tabIndex >= 0 かつ無効化されておらず、実際に表示されている（getClientRects が空でない）要素を
  // Tab 移動対象とみなす。
  const active = getShadowAwareActiveElement(panel);
  if (!active || !panel.contains(active)) return;
  const tabbable = Array.from(
    panel.querySelectorAll<HTMLElement>(
      'a[href], button, input, select, textarea, [tabindex]',
    ),
  ).filter(
    (element) =>
      element.tabIndex >= 0 &&
      !element.matches(':disabled') &&
      element.getClientRects().length > 0,
  );
  const first = tabbable[0];
  const last = tabbable[tabbable.length - 1];
  if (event.shiftKey ? active === first || active === panel : active === last) {
    event.preventDefault();
    (event.shiftKey ? last : first)?.focus();
  }
}

// 【補足】ブラウザ標準のテキスト選択（ドラッグで文字を選択した状態）があるかどうか。
// ある場合はコピー操作をブラウザ標準に任せる判定などに使う。
function hasNativeSelection(): boolean {
  const selection = document.getSelection();
  return Boolean(selection && !selection.isCollapsed);
}

// 【補足】`node is TableElement` は型ガード（type predicate）。true を返したとき、呼び出し側で
// node の型が TableElement に絞り込まれる（Java の instanceof 後のキャストを関数化したようなもの）。
function isTagElement(node: ReactNode, tag: string): node is TableElement {
  return isValidElement<{ children?: ReactNode }>(node) && node.type === tag;
}

function normalizeText(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function isLongCellText(value: string): boolean {
  return (
    value.length > LONG_CELL_TEXT_LENGTH ||
    value.split(/\r\n|\r|\n/).length > LONG_CELL_LINE_COUNT
  );
}

function densityClassName(density: TableDensity): string {
  switch (density) {
    case 'compact':
      return styles.densityCompact;
    case 'comfortable':
      return styles.densityComfortable;
    case 'standard':
    default:
      return styles.densityStandard;
  }
}

// 【補足】要素から親方向へ辿り、縦スクロール可能（overflow-y が auto/scroll/overlay）な最初の祖先を返す。
// 範囲選択ドラッグ中の自動スクロール対象を見つけるために使う。
function findVerticalScrollContainer(
  element: HTMLElement | null,
): HTMLElement | null {
  let current = element;
  while (current) {
    const overflowY = window.getComputedStyle(current).overflowY;
    if (
      overflowY === 'auto' ||
      overflowY === 'scroll' ||
      overflowY === 'overlay'
    ) {
      return current;
    }
    current = current.parentElement;
  }
  return null;
}

// 【補足】React ノードを再帰的に辿ってプレーンテキストを取り出す（DOM の textContent に相当）。
// 画像は alt テキストを使う。boolean/null/undefined は React では描画されないので空文字。
function getTextContent(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') {
    return '';
  }
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(getTextContent).join('');
  }
  if (isValidElement<{ alt?: string; children?: ReactNode }>(node)) {
    if (node.type === 'img') return node.props.alt ?? '';
    return getTextContent(node.props.children);
  }
  return '';
}

function emptyCell(rowKey: string, columnIndex: number): EnhancedTableCell {
  return {
    key: `${rowKey}-empty-${columnIndex}`,
    content: '',
    text: '',
    rawText: '',
    isHeader: false,
  };
}

// 【補足】<tr> 要素 1 つを EnhancedTableRow に変換する。子要素のうち <td>/<th> だけをセルとして扱う。
// Children.toArray は React の children（単一/配列/null など様々な形）を平坦な配列に正規化する。
function parseRow(rowNode: TableElement, rowKey: string): EnhancedTableRow {
  const cellNodes = Children.toArray(rowNode.props.children).filter(
    (child) => isTagElement(child, 'td') || isTagElement(child, 'th'),
  );
  return {
    key: rowKey,
    cells: cellNodes.map((cellNode, cellIndex) => {
      const rawText = getTextContent(cellNode.props.children);
      return {
        key: `${rowKey}-${cellIndex}`,
        content: cellNode.props.children,
        text: normalizeText(rawText),
        rawText,
        isHeader: cellNode.type === 'th',
        textAlign: cellNode.props.style?.textAlign,
      };
    }),
  };
}

function parseRows(
  sectionNode: TableElement,
  prefix: string,
): EnhancedTableRow[] {
  return Children.toArray(sectionNode.props.children)
    .filter((child) => isTagElement(child, 'tr'))
    .map((rowNode, rowIndex) => parseRow(rowNode, `${prefix}-${rowIndex}`));
}

// 【補足】行のセル数を columnCount に揃える（足りない分は空セルで埋める）。
// Array.from({ length: n }, fn) は長さ n の配列を fn で生成する定番イディオム。
function normalizeRow(
  row: EnhancedTableRow,
  columnCount: number,
): EnhancedTableRow {
  return {
    ...row,
    cells: Array.from(
      { length: columnCount },
      (_, columnIndex) =>
        row.cells[columnIndex] ?? emptyCell(row.key, columnIndex),
    ),
  };
}

// 【補足】<table> の子要素（thead/tbody/tfoot/tr）を解析して EnhancedTableData を作る。
// 手順:
//   1. thead の行はヘッダー行、tbody と tfoot の行は本体行として集める。
//   2. table 直下に tr がある場合、先頭行に th があればヘッダー、無ければすべて本体行とする。
//   3. 最大セル数を列数とし、先頭ヘッダー行の各セルを列見出しにする（無い列は defaultColumnLabel で補う）。
//   4. 本体行のセル数を列数に揃える。
// 各行の key（"head-0-1" 等）は位置から決まり、React のリスト描画やセル選択状態の識別に使われる。
function parseTable(
  children: ReactNode,
  defaultColumnLabel: (columnIndex: number) => string,
): EnhancedTableData {
  const topLevel = Children.toArray(children);
  const headerRows: EnhancedTableRow[] = [];
  const bodyRows: EnhancedTableRow[] = [];
  const directRows: EnhancedTableRow[] = [];

  topLevel.forEach((child, index) => {
    if (isTagElement(child, 'thead')) {
      headerRows.push(...parseRows(child, `head-${index}`));
    } else if (isTagElement(child, 'tbody')) {
      bodyRows.push(...parseRows(child, `body-${index}`));
    } else if (isTagElement(child, 'tfoot')) {
      bodyRows.push(...parseRows(child, `foot-${index}`));
    } else if (isTagElement(child, 'tr')) {
      directRows.push(parseRow(child, `row-${index}`));
    }
  });

  if (directRows.length > 0) {
    const [firstRow, ...restRows] = directRows;
    if (firstRow?.cells.some((cell) => cell.isHeader)) {
      headerRows.push(firstRow);
      bodyRows.push(...restRows);
    } else {
      bodyRows.push(...directRows);
    }
  }

  const allRows = [...headerRows, ...bodyRows];
  const columnCount = Math.max(0, ...allRows.map((row) => row.cells.length));
  const firstHeaderRow = headerRows[0];
  const headers = Array.from({ length: columnCount }, (_, columnIndex) => {
    const cell = firstHeaderRow?.cells[columnIndex];
    if (cell) return cell;
    const label = defaultColumnLabel(columnIndex);
    return {
      key: `header-${columnIndex}`,
      content: label,
      text: label,
      rawText: label,
      isHeader: true,
    };
  });

  return {
    headers,
    rows: bodyRows.map((row) => normalizeRow(row, columnCount)),
    columnCount,
  };
}

// 【補足】セル文字列を数値として解釈する。通貨記号（$€£¥₹）・桁区切りカンマ・空白を除去し、
// 末尾 % はパーセントとして 100 で割った値を返す。数値でなければ null。
// 例: "$1,234.5" → 1234.5、"12%" → 0.12、"abc" → null
function parseNumber(value: string): number | null {
  const trimmed = value.trim();
  const isPercent = trimmed.endsWith('%');
  const numericText = isPercent ? trimmed.slice(0, -1) : trimmed;
  const normalized = numericText.replace(/[$€£¥₹,\s]/g, '');
  if (!/^-?(\d+(\.\d+)?|\.\d+)$/.test(normalized)) return null;
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed)) return null;
  return isPercent ? parsed / 100 : parsed;
}

// 【補足】ソート用の比較関数（負=a が前、正=b が前）。両方数値として解釈できれば数値で比較し、
// そうでなければ localeCompare（数字部分を数値として扱う numeric、大文字小文字やアクセントを無視する
// sensitivity: 'base'）で自然順に比較する。例: "item2" < "item10"。
function compareCellText(a: string, b: string): number {
  const aNumber = parseNumber(a);
  const bNumber = parseNumber(b);
  if (aNumber !== null && bNumber !== null && aNumber !== bNumber) {
    return aNumber - bNumber;
  }
  return a.localeCompare(b, undefined, {
    numeric: true,
    sensitivity: 'base',
  });
}

function getSelectionRowBounds(range: SelectionRange) {
  return {
    minRow: Math.min(range.anchorRow, range.focusRow),
    maxRow: Math.max(range.anchorRow, range.focusRow),
  };
}

// 【補足】選択範囲に含まれる列の「元の列番号」を、現在の表示順（並べ替え・非表示を反映した
// visibleColumnIndexes）に沿って返す。anchor/focus の列が非表示になっていれば空配列。
function getSelectedColumnIndexes(
  range: SelectionRange | null,
  visibleColumnIndexes: number[],
): number[] {
  if (!range) return [];
  const anchorIndex = visibleColumnIndexes.indexOf(range.anchorCol);
  const focusIndex = visibleColumnIndexes.indexOf(range.focusCol);
  if (anchorIndex === -1 || focusIndex === -1) return [];
  const minIndex = Math.min(anchorIndex, focusIndex);
  const maxIndex = Math.max(anchorIndex, focusIndex);
  return visibleColumnIndexes.slice(minIndex, maxIndex + 1);
}

// 【補足】CSV/数式インジェクション対策。コピーした値を表計算ソフトに貼り付けたとき、先頭が
// = + - @ だと数式として実行され得るため、先頭に ' を付けて文字列扱いにする。
// 判定前にゼロ幅文字やソフトハイフン・BOM と先頭空白を除去し、見えない文字での回避を防ぐ。
function sanitizeForClipboard(value: string): string {
  const inspectedValue = value
    .replace(/[\u200B-\u200D\u2060\u00AD\uFEFF]/g, '')
    .trimStart();
  return /^[=+\-@]/.test(inspectedValue) ? `'${value}` : value;
}

// 【補足】TSV（タブ区切り）でコピーするため、セル内の改行・タブを空白に置き換える
// （区切り文字と衝突すると貼り付け先で行・列がずれる）。
function cellClipboardText(cell: EnhancedTableCell | undefined): string {
  return (cell?.rawText ?? cell?.text ?? '').replace(/[\r\n\t]+/g, ' ');
}

function cellReadableText(cell: EnhancedTableCell): string {
  return cell.rawText || cell.text;
}

// 【補足】列幅マップ（列番号 → px）を不変（immutable）に更新する。値が変わらなければ同じオブジェクトを
// 返して再描画を避け、既定幅に戻す場合はキー自体を削除する。React の state は直接書き換えず、
// 新しいオブジェクトを作って set する必要があるため、スプレッド `{ ...current }` でコピーしている。
function applyColumnWidth(
  current: Record<number, number>,
  columnIndex: number,
  nextWidth: number,
): Record<number, number> {
  const currentWidth = current[columnIndex] ?? DEFAULT_COLUMN_WIDTH;
  if (currentWidth === nextWidth) return current;
  if (nextWidth === DEFAULT_COLUMN_WIDTH) {
    const next = { ...current };
    delete next[columnIndex];
    return next;
  }
  return {
    ...current,
    [columnIndex]: nextWidth,
  };
}

// 【補足】選択範囲のセルを TSV テキスト（列はタブ、行は改行区切り）に変換する（Ctrl/Cmd+C 用）。
// rows はフィルター・ソート適用後の表示行で、行番号は表示上の位置。
function getSelectionText(
  range: SelectionRange | null,
  rows: EnhancedTableRow[],
  visibleColumnIndexes: number[],
): string {
  if (!range) return '';
  const { minRow, maxRow } = getSelectionRowBounds(range);
  const selectedColumns = getSelectedColumnIndexes(range, visibleColumnIndexes);
  if (selectedColumns.length === 0) return '';

  const lines: string[] = [];
  for (let rowIndex = minRow; rowIndex <= maxRow; rowIndex++) {
    const row = rows[rowIndex];
    if (!row) continue;
    lines.push(
      selectedColumns
        .map((columnIndex) =>
          sanitizeForClipboard(cellClipboardText(row.cells[columnIndex])),
        )
        .join('\t'),
    );
  }
  return lines.join('\n');
}

// 【補足】現在表示中の表全体（ヘッダー＋表示行、表示列のみ）を TSV テキストに変換する（「表をコピー」用）。
function getVisibleTableText(
  headers: EnhancedTableCell[],
  rows: EnhancedTableRow[],
  visibleColumnIndexes: number[],
): string {
  if (visibleColumnIndexes.length === 0) return '';
  const lines = [
    visibleColumnIndexes
      .map((columnIndex) =>
        sanitizeForClipboard(cellClipboardText(headers[columnIndex])),
      )
      .join('\t'),
    ...rows.map((row) =>
      visibleColumnIndexes
        .map((columnIndex) =>
          sanitizeForClipboard(cellClipboardText(row.cells[columnIndex])),
        )
        .join('\t'),
    ),
  ];
  return lines.join('\n');
}

// 【補足】Markdown 表のセルとして安全な文字列にする。HTML 特殊文字をエスケープし、
// Markdown 記法の記号（\ ` * _ [ ] | ~ $）をバックスラッシュでエスケープ、改行は <br> に置換する
// （`|` が残ると列区切りと誤解釈され、改行が残ると表が壊れるため）。
function markdownCellText(cell: EnhancedTableCell | undefined): string {
  return (cell?.rawText ?? cell?.text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/([\\`*_[\]|~$])/g, '\\$1')
    .replace(/\r\n?|\n/g, '<br>')
    .trim();
}

// 【補足】現在表示中の表を Markdown 表（| a | b | の形式＋区切り行 | --- |）として出力する。
function getVisibleTableMarkdown(
  headers: EnhancedTableCell[],
  rows: EnhancedTableRow[],
  visibleColumnIndexes: number[],
): string {
  if (visibleColumnIndexes.length === 0) return '';
  const renderRow = (cells: string[]) => `| ${cells.join(' | ')} |`;
  return [
    renderRow(
      visibleColumnIndexes.map((columnIndex) =>
        markdownCellText(headers[columnIndex]),
      ),
    ),
    renderRow(visibleColumnIndexes.map(() => '---')),
    ...rows.map((row) =>
      renderRow(
        visibleColumnIndexes.map((columnIndex) =>
          markdownCellText(row.cells[columnIndex]),
        ),
      ),
    ),
  ].join('\n');
}

// 【補足】選択範囲の統計（ステータスバー表示用）を計算する。
//   - selectedCount: 選択セル数、nonEmptyCount: 空でないセル数、numericCount: 数値として解釈できたセル数
//   - sum/average/min/max: 数値セルのみで集計
//   - 表示形式: 数値セルがすべて % 付きなら percent、すべて同じ通貨記号が 1 つだけ付いていれば currency、
//     それ以外は number。通貨記号が混在（$ と € など）したら currency にしない。
function getSelectionStatistics(
  range: SelectionRange | null,
  rows: EnhancedTableRow[],
  visibleColumnIndexes: number[],
): SelectionStatistics | null {
  if (!range) return null;
  const { minRow, maxRow } = getSelectionRowBounds(range);
  const selectedColumns = getSelectedColumnIndexes(range, visibleColumnIndexes);
  if (selectedColumns.length === 0) return null;

  let selectedCount = 0;
  let nonEmptyCount = 0;
  let numericCount = 0;
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  let allPercent = true;
  let allCurrency = true;
  let currencySymbol: string | undefined;

  for (let rowIndex = minRow; rowIndex <= maxRow; rowIndex++) {
    const row = rows[rowIndex];
    if (!row) continue;
    selectedColumns.forEach((columnIndex) => {
      const cell = row.cells[columnIndex];
      if (!cell) return;
      selectedCount += 1;
      const value = cell.text.trim();
      if (!value) return;
      nonEmptyCount += 1;
      const numericValue = parseNumber(value);
      if (numericValue === null) return;

      numericCount += 1;
      sum += numericValue;
      min = Math.min(min, numericValue);
      max = Math.max(max, numericValue);
      allPercent = allPercent && value.endsWith('%');

      const symbols = value.match(/[$€£¥₹]/g);
      const currentSymbol = symbols?.length === 1 ? symbols[0] : undefined;
      if (!currentSymbol) {
        allCurrency = false;
      } else if (currencySymbol === undefined) {
        currencySymbol = currentSymbol;
      } else if (currencySymbol !== currentSymbol) {
        allCurrency = false;
      }
    });
  }

  if (selectedCount === 0) return null;
  const format =
    numericCount > 0 && allPercent
      ? 'percent'
      : numericCount > 0 && allCurrency && currencySymbol
        ? 'currency'
        : 'number';
  return {
    selectedCount,
    nonEmptyCount,
    numericCount,
    sum,
    average: numericCount > 0 ? sum / numericCount : 0,
    min: numericCount > 0 ? min : 0,
    max: numericCount > 0 ? max : 0,
    format,
    currencySymbol,
  };
}

// 【補足】統計値を言語設定に応じて整形する（Intl.NumberFormat はロケール別の桁区切り等を行う標準 API）。
// -0 を 0 に正規化して "-0" 表示を避ける。通貨は記号を前に付け、負数なら記号の前に "-" を置く。
function formatSelectionStatistic(
  value: number,
  statistics: SelectionStatistics,
  language: string,
): string {
  const normalizedValue = Object.is(value, -0) ? 0 : value;
  const locale = language === 'en' ? 'en-US' : language;
  if (statistics.format === 'percent') {
    return new Intl.NumberFormat(locale, {
      style: 'percent',
      maximumFractionDigits: 6,
    }).format(normalizedValue);
  }

  const formatted = new Intl.NumberFormat(locale, {
    maximumFractionDigits: 6,
  }).format(Math.abs(normalizedValue));
  if (statistics.format === 'currency' && statistics.currencySymbol) {
    return `${normalizedValue < 0 ? '-' : ''}${statistics.currencySymbol}${formatted}`;
  }
  return normalizedValue < 0 ? `-${formatted}` : formatted;
}

// 【補足】列の表示順配列 order（元の列番号の並び）で、fromColumn を toColumn の位置へ移動した新しい配列を返す。
// splice で取り出して挿入する。元の配列は変更しない（React の state 更新のため）。
// 例: order=[0,1,2,3], from=0, to=2 → [1,2,0,3]
function moveColumn(order: number[], fromColumn: number, toColumn: number) {
  if (fromColumn === toColumn) return order;
  const fromIndex = order.indexOf(fromColumn);
  const toIndex = order.indexOf(toColumn);
  if (fromIndex === -1 || toIndex === -1) return order;
  const next = [...order];
  const [moved] = next.splice(fromIndex, 1);
  if (moved === undefined) return order;
  next.splice(toIndex, 0, moved);
  return next;
}

function initialColumnOrder(columnCount: number): number[] {
  return Array.from({ length: columnCount }, (_, index) => index);
}

// 【補足】ドラッグ中のデータが本テーブルの列ドラッグ（独自 MIME タイプ）かを判定する。
// 他のドラッグ（ファイルやテキスト）をドロップ対象として扱わないため。
function hasColumnDragData(dataTransfer: DataTransfer): boolean {
  return Array.from(dataTransfer.types).includes(COLUMN_DRAG_MIME);
}

// 【補足】フィルターが実際に絞り込みを行う状態かどうか。selectedValues は undefined なら「全選択（未指定）」、
// 配列なら（空配列でも）有効。テキスト/数値条件は値が空白のみなら無効。
function isFilterActive(filter: ColumnFilter | undefined): boolean {
  if (!filter) return false;
  if (filter.selectedValues !== undefined) return true;
  if (filter.textFilter?.value.trim()) return true;
  if (filter.numberFilter?.value.trim()) return true;
  return false;
}

// 【補足】テキスト条件の判定（大文字小文字を区別しない）。`ColumnFilter['textFilter']` は
// インデックスアクセス型で、ColumnFilter の textFilter プロパティの型を取り出している。
function matchesTextFilter(value: string, filter: ColumnFilter['textFilter']) {
  if (!filter?.value.trim()) return true;
  const cellText = value.toLowerCase();
  const filterText = filter.value.trim().toLowerCase();
  switch (filter.operator) {
    case 'equals':
      return cellText === filterText;
    case 'notEquals':
      return cellText !== filterText;
    case 'startsWith':
      return cellText.startsWith(filterText);
    case 'endsWith':
      return cellText.endsWith(filterText);
    case 'contains':
    default:
      return cellText.includes(filterText);
  }
}

// 【補足】数値条件の判定。セルか条件値が数値として解釈できなければ不一致（false）。
// between は 2 つの値の大小を問わず範囲として扱う（両端を含む）。
function matchesNumberFilter(
  value: string,
  filter: ColumnFilter['numberFilter'],
) {
  if (!filter?.value.trim()) return true;
  const cellNumber = parseNumber(value);
  const filterNumber = parseNumber(filter.value);
  if (cellNumber === null || filterNumber === null) return false;

  switch (filter.operator) {
    case 'gt':
      return cellNumber > filterNumber;
    case 'gte':
      return cellNumber >= filterNumber;
    case 'lt':
      return cellNumber < filterNumber;
    case 'lte':
      return cellNumber <= filterNumber;
    case 'between': {
      const filterNumberTo = parseNumber(filter.valueTo ?? '');
      if (filterNumberTo === null) return false;
      const min = Math.min(filterNumber, filterNumberTo);
      const max = Math.max(filterNumber, filterNumberTo);
      return cellNumber >= min && cellNumber <= max;
    }
    default:
      return true;
  }
}

function matchesColumnFilter(value: string, filter: ColumnFilter): boolean {
  if (
    filter.selectedValues !== undefined &&
    !filter.selectedValues.includes(value)
  ) {
    return false;
  }
  return (
    matchesTextFilter(value, filter.textFilter) &&
    matchesNumberFilter(value, filter.numberFilter)
  );
}

// 【補足】全列のフィルターを AND 条件で適用する。excludeColumnIndex を指定するとその列のフィルターを除外する
// （フィルターメニューで値の候補一覧を作るとき、「自列以外の条件で絞り込んだ行」から候補を出すため。
// 表計算ソフトのオートフィルターと同じ挙動）。
// Object.entries はキーが文字列になるので Number() で列番号に戻している。`as const` はタプル型
// （[number, ColumnFilter]）として推論させるための指定。
function applyFilters(
  rows: EnhancedTableRow[],
  filters: Record<number, ColumnFilter>,
  excludeColumnIndex?: number,
): EnhancedTableRow[] {
  const activeFilters = Object.entries(filters)
    .map(([key, value]) => [Number(key), value] as const)
    .filter(
      ([columnIndex, value]) =>
        columnIndex !== excludeColumnIndex && isFilterActive(value),
    );

  if (activeFilters.length === 0) return rows;
  return rows.filter((row) =>
    activeFilters.every(([columnIndex, filter]) =>
      matchesColumnFilter(row.cells[columnIndex]?.text ?? '', filter),
    ),
  );
}

// 【補足】指定列で行を並べ替える。元の位置 index を保持し、比較結果が等しい場合は元の順序を維持する
// （安定ソート。降順でも同値の行の順序が逆転しないようにする）。
function sortRows(
  rows: EnhancedTableRow[],
  sort: SortState | null,
): EnhancedTableRow[] {
  if (!sort) return rows;
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => {
      const result = compareCellText(
        a.row.cells[sort.columnIndex]?.text ?? '',
        b.row.cells[sort.columnIndex]?.text ?? '',
      );
      const sorted = sort.direction === 'asc' ? result : -result;
      return sorted === 0 ? a.index - b.index : sorted;
    })
    .map(({ row }) => row);
}

// 【補足】値フィルター用に、列内の値ごとの出現数を数えて候補一覧を作る（空文字は blankLabel で表示）。
// Map は Java の HashMap に相当（挿入順を保持する点が異なる）。
function getColumnOptions(
  rows: EnhancedTableRow[],
  columnIndex: number,
  blankLabel: string,
): FilterOption[] {
  const counts = new Map<string, number>();
  rows.forEach((row) => {
    const value = row.cells[columnIndex]?.text ?? '';
    counts.set(value, (counts.get(value) ?? 0) + 1);
  });

  return Array.from(counts.entries())
    .map(([value, count]) => ({
      value,
      label: value || blankLabel,
      count,
    }))
    .sort((a, b) => compareCellText(a.value, b.value));
}

// 【補足】空でないセルの 70% 以上が数値なら「数値列」とみなす。カスタムフィルターの初期種別
// （テキスト条件か数値条件か）を決めるのに使う。
function isMostlyNumericColumn(
  rows: EnhancedTableRow[],
  columnIndex: number,
): boolean {
  let filledCount = 0;
  let numericCount = 0;
  rows.forEach((row) => {
    const value = row.cells[columnIndex]?.text ?? '';
    if (!value) return;
    filledCount += 1;
    if (parseNumber(value) !== null) numericCount += 1;
  });
  return filledCount > 0 && numericCount / filledCount >= 0.7;
}

// 【補足】2 つの配列が（順序を問わず）同じ値の集合かを判定する（重複が無い前提）。
function hasSameValues(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const aSet = new Set(a);
  return b.every((value) => aSet.has(value));
}

// 【補足】フィルターメニューで編集した下書きを、保存用の最小の ColumnFilter に正規化する。
//   - 全候補が選択されている値フィルターは「指定なし」と同じなので保存しない。
//   - テキスト条件は値が空でなければ保存（前後空白を除去）。
//   - 数値条件は値が数値として解釈でき、between なら上限値も数値である場合だけ保存。
//   - 結果として何も有効でなければ undefined（＝その列のフィルター解除）。
function normalizeFilter(
  filter: ColumnFilter,
  allOptionValues: string[],
): ColumnFilter | undefined {
  const next: ColumnFilter = {};
  if (
    filter.selectedValues !== undefined &&
    !hasSameValues(filter.selectedValues, allOptionValues)
  ) {
    next.selectedValues = filter.selectedValues;
  }

  if (filter.textFilter?.value.trim()) {
    next.textFilter = {
      operator: filter.textFilter.operator,
      value: filter.textFilter.value.trim(),
    };
  }

  if (filter.numberFilter?.value.trim()) {
    const value = filter.numberFilter.value.trim();
    const valueTo = filter.numberFilter.valueTo?.trim();
    if (
      parseNumber(value) !== null &&
      (filter.numberFilter.operator !== 'between' ||
        parseNumber(valueTo ?? '') !== null)
    ) {
      next.numberFilter = {
        operator: filter.numberFilter.operator,
        value,
        valueTo,
      };
    }
  }

  return isFilterActive(next) ? next : undefined;
}

// 【補足】フィルターメニューの「値で絞り込む」セクション。検索ボックス、「表示中の候補をすべて選択」
// チェックボックス、候補ごとのチェックボックス（出現数付き）を表示する。候補は最大 500 件まで描画し、
// それを超える場合は件数上限の注記を出す（DOM が肥大化しないため）。
// 状態は親の ColumnFilterMenu が持ち、このコンポーネントはコールバックで変更を通知するだけ
// （React の「状態の持ち上げ（lifting state up）」パターン）。
function ValueFilterSection({
  columnIndex,
  columnName,
  search,
  searchInputRef,
  filteredOptions,
  visibleOptions,
  selectedValues,
  allFilteredSelected,
  onSearchChange,
  onFilteredSelectionChange,
  onToggleValue,
}: {
  columnIndex: number;
  columnName: string;
  search: string;
  searchInputRef: RefObject<HTMLInputElement | null>;
  filteredOptions: FilterOption[];
  visibleOptions: FilterOption[];
  selectedValues: Set<string>;
  allFilteredSelected: boolean;
  onSearchChange: (value: string) => void;
  onFilteredSelectionChange: (selected: boolean) => void;
  onToggleValue: (value: string) => void;
}) {
  const { t } = useI18n();

  return (
    <div className="flex flex-col gap-1.5 border-b px-2.5 py-2">
      <Input
        ref={searchInputRef}
        className="h-7 text-xs"
        value={search}
        onChange={(event) => onSearchChange(event.currentTarget.value)}
        placeholder={t('markdownTable.filter.searchPlaceholder')}
        name={`markdown-table-option-search-${columnIndex}`}
        aria-label={t('markdownTable.filter.searchAria', {
          column: columnName,
        })}
      />
      <Label
        htmlFor={`markdown-table-filter-all-${columnIndex}`}
        className="min-h-7 cursor-pointer gap-2 px-1.5 py-1 text-xs font-normal hover:bg-muted"
      >
        <Checkbox
          id={`markdown-table-filter-all-${columnIndex}`}
          name={`markdown-table-filter-all-${columnIndex}`}
          data-name={`markdown-table-filter-all-${columnIndex}`}
          checked={allFilteredSelected}
          onCheckedChange={(checked) =>
            onFilteredSelectionChange(checked === true)
          }
        />
        <span>{t('markdownTable.filter.selectVisible')}</span>
        <span className="ml-auto text-muted-foreground tabular-nums">
          {filteredOptions.length}
        </span>
      </Label>
      <div className="max-h-[170px] overflow-auto rounded-md border bg-muted/50">
        {visibleOptions.map((option, optionIndex) => (
          <Label
            key={option.value}
            htmlFor={`markdown-table-filter-option-${columnIndex}-${optionIndex}`}
            className="min-h-7 cursor-pointer gap-2 px-1.5 py-1 text-xs font-normal hover:bg-muted"
          >
            <Checkbox
              id={`markdown-table-filter-option-${columnIndex}-${optionIndex}`}
              name={`markdown-table-filter-option-${columnIndex}-${optionIndex}`}
              data-name={`markdown-table-filter-option-${columnIndex}-${optionIndex}`}
              checked={selectedValues.has(option.value)}
              onCheckedChange={() => onToggleValue(option.value)}
            />
            <span className="min-w-0 flex-1 truncate">{option.label}</span>
            <span className="ml-auto text-muted-foreground tabular-nums">
              {option.count}
            </span>
          </Label>
        ))}
        {filteredOptions.length > visibleOptions.length && (
          <div className="p-2 text-center text-muted-foreground">
            {t('markdownTable.filter.optionLimit', {
              count: visibleOptions.length,
            })}
          </div>
        )}
        {filteredOptions.length === 0 && (
          <div className="p-2 text-center text-muted-foreground">
            {t('markdownTable.filter.noOptions')}
          </div>
        )}
      </div>
    </div>
  );
}

// 【補足】フィルターメニューの「カスタム条件」セクション。数値列なら数値演算子（>, >=, <, <=, 範囲）と
// 値入力（範囲なら 2 つ）、それ以外ならテキスト演算子と値入力を表示する。
// 演算子の選択は modal={false} のドロップダウン（親の Popover のフォーカス管理を壊さないため）。
// data-markdown-table-filter-owner は、このドロップダウンがどのフィルターメニューに属するかを示す印で、
// EnhancedTable の「スクロールでフィルターメニューを閉じる」effect が、自メニュー内のスクロールを除外するのに使う。
function CustomFilterSection({
  overlayId,
  columnIndex,
  columnName,
  isNumeric,
  textOperator,
  textValue,
  numberOperator,
  numberValue,
  numberValueTo,
  onTextOperatorChange,
  onTextValueChange,
  onNumberOperatorChange,
  onNumberValueChange,
  onNumberValueToChange,
}: {
  overlayId: string;
  columnIndex: number;
  columnName: string;
  isNumeric: boolean;
  textOperator: TextFilterOperator;
  textValue: string;
  numberOperator: NumberFilterOperator;
  numberValue: string;
  numberValueTo: string;
  onTextOperatorChange: (value: TextFilterOperator) => void;
  onTextValueChange: (value: string) => void;
  onNumberOperatorChange: (value: NumberFilterOperator) => void;
  onNumberValueChange: (value: string) => void;
  onNumberValueToChange: (value: string) => void;
}) {
  const { t } = useI18n();
  const operatorRef = useRef<HTMLButtonElement | null>(null);

  return (
    <div className="flex flex-col gap-1.5 border-b px-2.5 py-2">
      <div className="font-semibold text-muted-foreground">
        {t('markdownTable.filter.custom')}
      </div>
      {isNumeric ? (
        <>
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <Button
                ref={operatorRef}
                variant="outline"
                type="button"
                className="h-7 w-full justify-between text-xs"
                data-name={`markdown-table-number-operator-${columnIndex}`}
                aria-label={t('markdownTable.filter.numberAria', {
                  column: columnName,
                })}
              >
                {t(NUMBER_FILTER_LABEL_KEYS[numberOperator])}
                <ChevronDownIcon aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              data-markdown-table-filter-owner={overlayId}
              className="z-[calc(var(--web-shell-popover-z-index,1000)+1)]"
              onKeyDownCapture={handleShadowToolbarMenuKeyDown}
              onInteractOutside={(event) =>
                preventMenuTriggerDismiss(event, operatorRef.current)
              }
            >
              <DropdownMenuRadioGroup
                value={numberOperator}
                onValueChange={(value) =>
                  onNumberOperatorChange(value as NumberFilterOperator)
                }
              >
                {Object.entries(NUMBER_FILTER_LABEL_KEYS).map(
                  ([value, labelKey]) => (
                    <DropdownMenuRadioItem
                      key={value}
                      value={value}
                      data-value={value}
                      className="text-xs"
                    >
                      {t(labelKey)}
                    </DropdownMenuRadioItem>
                  ),
                )}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <div className="flex gap-1.5">
            <Input
              className="h-7 text-xs"
              value={numberValue}
              onChange={(event) =>
                onNumberValueChange(event.currentTarget.value)
              }
              placeholder={t('markdownTable.filter.numberPlaceholder')}
              name={`markdown-table-number-filter-${columnIndex}`}
            />
            {numberOperator === 'between' && (
              <Input
                className="h-7 text-xs"
                value={numberValueTo}
                onChange={(event) =>
                  onNumberValueToChange(event.currentTarget.value)
                }
                placeholder={t('markdownTable.filter.toPlaceholder')}
                name={`markdown-table-number-filter-to-${columnIndex}`}
              />
            )}
          </div>
        </>
      ) : (
        <>
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <Button
                ref={operatorRef}
                variant="outline"
                type="button"
                className="h-7 w-full justify-between text-xs"
                data-name={`markdown-table-text-operator-${columnIndex}`}
                aria-label={t('markdownTable.filter.textAria', {
                  column: columnName,
                })}
              >
                {t(TEXT_FILTER_LABEL_KEYS[textOperator])}
                <ChevronDownIcon aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              data-markdown-table-filter-owner={overlayId}
              className="z-[calc(var(--web-shell-popover-z-index,1000)+1)]"
              onKeyDownCapture={handleShadowToolbarMenuKeyDown}
              onInteractOutside={(event) =>
                preventMenuTriggerDismiss(event, operatorRef.current)
              }
            >
              <DropdownMenuRadioGroup
                value={textOperator}
                onValueChange={(value) =>
                  onTextOperatorChange(value as TextFilterOperator)
                }
              >
                {Object.entries(TEXT_FILTER_LABEL_KEYS).map(
                  ([value, labelKey]) => (
                    <DropdownMenuRadioItem
                      key={value}
                      value={value}
                      data-value={value}
                      className="text-xs"
                    >
                      {t(labelKey)}
                    </DropdownMenuRadioItem>
                  ),
                )}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <Input
            className="h-7 text-xs"
            value={textValue}
            onChange={(event) => onTextValueChange(event.currentTarget.value)}
            placeholder={t('markdownTable.filter.textPlaceholder')}
            name={`markdown-table-text-filter-${columnIndex}`}
          />
        </>
      )}
    </div>
  );
}

// 【補足】フィルターメニュー下部のボタン（リセット / キャンセル / 適用）。
function FilterMenuFooter({
  onClear,
  onClose,
  onApply,
}: {
  onClear: () => void;
  onClose: () => void;
  onApply: () => void;
}) {
  const { t } = useI18n();

  return (
    <div className="flex items-center gap-1.5 px-2.5 py-2">
      <Button variant="outline" size="sm" type="button" onClick={onClear}>
        {t('markdownTable.filter.reset')}
      </Button>
      <span className="flex-1" />
      <Button variant="outline" size="sm" type="button" onClick={onClose}>
        {t('markdownTable.filter.cancel')}
      </Button>
      <Button size="sm" type="button" onClick={onApply}>
        {t('markdownTable.filter.confirm')}
      </Button>
    </div>
  );
}

// 【補足】列のフィルターメニュー本体（Popover の中身）。現在のフィルターを初期値として下書き state を持ち、
// 「適用」を押すまで表へは反映しない。適用時に normalizeFilter で正規化して onApply を呼ぶ。
// options は「この列以外のフィルターを適用した行」から作った値候補（EnhancedTable 側で計算）。
function ColumnFilterMenu({
  id,
  columnName,
  columnIndex,
  filter,
  isNumeric,
  options,
  onApply,
  onClose,
}: {
  id: string;
  columnName: string;
  columnIndex: number;
  filter?: ColumnFilter;
  isNumeric: boolean;
  options: FilterOption[];
  onApply: (columnIndex: number, filter: ColumnFilter | undefined) => void;
  onClose: () => void;
}) {
  const allOptionValues = useMemo(
    () => options.map((option) => option.value),
    [options],
  );
  const [search, setSearch] = useState('');
  // 【補足】useState に関数を渡すと初回描画時だけ実行される（遅延初期化）。
  // 値フィルター未指定なら全候補を選択済みとして始める。
  const [selectedValues, setSelectedValues] = useState<Set<string>>(
    () => new Set(filter?.selectedValues ?? allOptionValues),
  );
  const [textOperator, setTextOperator] = useState<TextFilterOperator>(
    filter?.textFilter?.operator ?? 'contains',
  );
  const [textValue, setTextValue] = useState(filter?.textFilter?.value ?? '');
  const [numberOperator, setNumberOperator] = useState<NumberFilterOperator>(
    filter?.numberFilter?.operator ?? 'gt',
  );
  const [numberValue, setNumberValue] = useState(
    filter?.numberFilter?.value ?? '',
  );
  const [numberValueTo, setNumberValueTo] = useState(
    filter?.numberFilter?.valueTo ?? '',
  );
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  // 【補足】メニューを開いたら検索ボックスにフォーカスする（依存配列 [] なのでマウント時に 1 回だけ）。
  useEffect(() => {
    searchInputRef.current?.focus();
  }, []);

  const filteredOptions = useMemo(() => {
    const keyword = search.trim().toLowerCase();
    if (!keyword) return options;
    return options.filter((option) =>
      option.label.toLowerCase().includes(keyword),
    );
  }, [options, search]);
  const visibleOptions = filteredOptions.slice(0, 500);
  const allFilteredSelected =
    filteredOptions.length > 0 &&
    filteredOptions.every((option) => selectedValues.has(option.value));

  // 【補足】検索で絞り込まれた候補だけをまとめて選択/解除する。Set を直接変更せず新しい Set を作って
  // set する（同じ参照のままだと React が変更を検知できない）。
  const setFilteredSelection = (selected: boolean) => {
    setSelectedValues((current) => {
      const next = new Set(current);
      filteredOptions.forEach((option) => {
        if (selected) {
          next.add(option.value);
        } else {
          next.delete(option.value);
        }
      });
      return next;
    });
  };

  const toggleValue = (value: string) => {
    setSelectedValues((current) => {
      const next = new Set(current);
      if (next.has(value)) {
        next.delete(value);
      } else {
        next.add(value);
      }
      return next;
    });
  };

  const applyDraft = () => {
    onApply(
      columnIndex,
      normalizeFilter(
        {
          selectedValues: Array.from(selectedValues),
          textFilter: {
            operator: textOperator,
            value: textValue,
          },
          numberFilter: {
            operator: numberOperator,
            value: numberValue,
            valueTo: numberValueTo,
          },
        },
        allOptionValues,
      ),
    );
  };

  const clearFilter = () => {
    onApply(columnIndex, undefined);
  };

  // 【補足】onCloseAutoFocus: メニューを閉じたとき、すでに別の要素（body 以外）にフォーカスが移っていれば
  // Radix がトリガーへフォーカスを戻すのを止める（ユーザーがクリックした先のフォーカスを奪わないため）。
  return (
    <PopoverContent
      id={id}
      onKeyDown={handleShadowDialogTab}
      data-markdown-table-filter-owner={id}
      align="end"
      sideOffset={2}
      collisionPadding={6}
      onCloseAutoFocus={(event) => {
        if (
          document.activeElement &&
          document.activeElement !== document.body
        ) {
          event.preventDefault();
        }
      }}
      className="max-h-[min(430px,calc(100vh-16px))] w-[300px] max-w-[80vw] gap-0 overflow-auto p-0 text-xs"
      role="dialog"
      aria-labelledby={`${id}-title`}
    >
      <PopoverHeader className="border-b px-2.5 py-2">
        <PopoverTitle id={`${id}-title`} className="truncate text-xs font-bold">
          {columnName}
        </PopoverTitle>
      </PopoverHeader>
      <ValueFilterSection
        columnIndex={columnIndex}
        columnName={columnName}
        search={search}
        searchInputRef={searchInputRef}
        filteredOptions={filteredOptions}
        visibleOptions={visibleOptions}
        selectedValues={selectedValues}
        allFilteredSelected={allFilteredSelected}
        onSearchChange={setSearch}
        onFilteredSelectionChange={setFilteredSelection}
        onToggleValue={toggleValue}
      />
      <CustomFilterSection
        overlayId={id}
        columnIndex={columnIndex}
        columnName={columnName}
        isNumeric={isNumeric}
        textOperator={textOperator}
        textValue={textValue}
        numberOperator={numberOperator}
        numberValue={numberValue}
        numberValueTo={numberValueTo}
        onTextOperatorChange={setTextOperator}
        onTextValueChange={setTextValue}
        onNumberOperatorChange={setNumberOperator}
        onNumberValueChange={setNumberValue}
        onNumberValueToChange={setNumberValueTo}
      />
      <FilterMenuFooter
        onClear={clearFilter}
        onClose={onClose}
        onApply={applyDraft}
      />
    </PopoverContent>
  );
}

// 【補足】props: children=react-markdown が渡す <table> の子要素、fallback=拡張表示できない場合の代替描画、
// toolbarExtra=ツールバーに追加する任意の要素（現状 Markdown.tsx からは渡していない）。
interface EnhancedMarkdownTableProps {
  children?: ReactNode;
  fallback?: ReactNode;
  toolbarExtra?: ReactNode;
}

// 【補足】エントリポイント。children を解析し、列が無い場合や行・列数が上限を超える場合は fallback
// （無ければ素の <table>）を返す。それ以外は EnhancedTable で拡張表示する。
// 解析結果は useMemo でキャッシュし、children か翻訳関数 t が変わったときだけ再解析する。
export function EnhancedMarkdownTable({
  children,
  fallback,
  toolbarExtra,
}: EnhancedMarkdownTableProps) {
  const { t } = useI18n();
  const table = useMemo(
    () =>
      parseTable(children, (columnIndex) =>
        t('markdownTable.column', { index: columnIndex + 1 }),
      ),
    [children, t],
  );

  if (table.columnCount === 0)
    return <>{fallback ?? <table>{children}</table>}</>;
  if (
    table.rows.length > MAX_ENHANCED_TABLE_ROWS ||
    table.columnCount > MAX_ENHANCED_TABLE_COLUMNS
  ) {
    return <>{fallback ?? <table>{children}</table>}</>;
  }

  return <EnhancedTable table={table} toolbarExtra={toolbarExtra} />;
}

// 【補足】ツールバーの「列のカスタマイズ」ポップオーバー。2 つのセクションがある:
//   1. 表セクション: 表示順（columnOrder）で列を並べ、チェックで表示/非表示を切り替える。
//      グリップボタンをドラッグして列の順序を入れ替えられる（HTML5 Drag and Drop API）。
//   2. 詳細セクション: 行の詳細表示（行展開時に表示される項目一覧）に含める列を選ぶ。
// 全選択チェックボックスは一部だけ選択されている場合 'indeterminate'（中間状態）を表示する。
function CustomColumnsPopover({
  headers,
  columnOrder,
  hiddenColumns,
  detailColumns,
  onToggleTableColumn,
  onToggleAllTableColumns,
  onToggleDetailColumn,
  onToggleAllDetailColumns,
  onReset,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDrop,
}: {
  headers: EnhancedTableCell[];
  columnOrder: number[];
  hiddenColumns: Set<number>;
  detailColumns: Set<number>;
  onToggleTableColumn: (columnIndex: number) => void;
  onToggleAllTableColumns: (visible: boolean) => void;
  onToggleDetailColumn: (columnIndex: number) => void;
  onToggleAllDetailColumns: (visible: boolean) => void;
  onReset: () => void;
  onDragStart: (
    event: ReactDragEvent<HTMLButtonElement>,
    columnIndex: number,
  ) => void;
  onDragEnd: () => void;
  onDragOver: (event: ReactDragEvent<HTMLElement>) => void;
  onDrop: (event: ReactDragEvent<HTMLElement>, columnIndex: number) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const visibleColumnCount = headers.length - hiddenColumns.size;
  const allTableColumnsVisible = visibleColumnCount === headers.length;
  const allDetailColumnsVisible = detailColumns.size === headers.length;
  const tableColumnsChecked =
    visibleColumnCount === 0
      ? false
      : allTableColumnsVisible
        ? true
        : 'indeterminate';
  const detailColumnsChecked =
    detailColumns.size === 0
      ? false
      : allDetailColumnsVisible
        ? true
        : 'indeterminate';

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className={`${styles.toolbarControl} ${styles.compactToolbarControl}`}
          aria-label={t('markdownTable.customColumns')}
          type="button"
        >
          <BoltIcon />
          <span className={styles.compactToolbarLabel}>
            {t('markdownTable.customColumns')}
          </span>
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        onKeyDown={handleShadowDialogTab}
        className={`${styles.columnsPopover} max-h-[min(520px,calc(100vh-16px))] w-80 max-w-[85vw] gap-0 overflow-auto p-0`}
      >
        <div className="flex items-center gap-3 border-b px-3 py-3">
          <Checkbox
            checked={tableColumnsChecked}
            onCheckedChange={(checked) =>
              onToggleAllTableColumns(checked === true)
            }
            aria-label={t('markdownTable.customColumns.toggleAllTable')}
          />
          <span className="flex-1 text-xs text-muted-foreground">
            {t('markdownTable.customColumns.tableSection')}
          </span>
          <Button variant="ghost" size="sm" type="button" onClick={onReset}>
            {t('markdownTable.customColumns.reset')}
          </Button>
        </div>
        <div className="p-2">
          {columnOrder.map((columnIndex) => {
            const header = headers[columnIndex];
            if (!header) return null;
            const columnName =
              header.text ||
              t('markdownTable.column', { index: columnIndex + 1 });
            return (
              <div
                key={header.key}
                className="flex min-h-9 items-center gap-2 rounded-md px-1.5 hover:bg-muted"
                onDragOver={onDragOver}
                onDrop={(event) => onDrop(event, columnIndex)}
              >
                <button
                  className="flex size-7 shrink-0 cursor-grab items-center justify-center rounded-md text-muted-foreground hover:bg-muted-foreground/10 active:cursor-grabbing"
                  type="button"
                  draggable
                  onDragStart={(event) => onDragStart(event, columnIndex)}
                  onDragEnd={onDragEnd}
                  aria-label={t('markdownTable.moveColumn', {
                    column: columnName,
                  })}
                >
                  <GripVerticalIcon className="size-3.5" />
                </button>
                <Checkbox
                  id={`${id}-table-${columnIndex}`}
                  checked={!hiddenColumns.has(columnIndex)}
                  onCheckedChange={() => onToggleTableColumn(columnIndex)}
                />
                <Label
                  htmlFor={`${id}-table-${columnIndex}`}
                  className="min-w-0 flex-1 cursor-pointer truncate font-normal"
                >
                  {columnName}
                </Label>
              </div>
            );
          })}
        </div>
        <div className="flex items-center gap-3 border-y px-3 py-3">
          <Checkbox
            checked={detailColumnsChecked}
            onCheckedChange={(checked) =>
              onToggleAllDetailColumns(checked === true)
            }
            aria-label={t('markdownTable.customColumns.toggleAllDetails')}
          />
          <span className="text-xs text-muted-foreground">
            {t('markdownTable.customColumns.detailSection')}
          </span>
        </div>
        <div className="p-2">
          {headers.map((header, columnIndex) => {
            const columnName =
              header.text ||
              t('markdownTable.column', { index: columnIndex + 1 });
            return (
              <div
                key={`${header.key}-detail`}
                className="flex min-h-9 items-center gap-2 rounded-md px-1.5 hover:bg-muted"
              >
                <Checkbox
                  id={`${id}-detail-${columnIndex}`}
                  checked={detailColumns.has(columnIndex)}
                  onCheckedChange={() => onToggleDetailColumn(columnIndex)}
                />
                <Label
                  htmlFor={`${id}-detail-${columnIndex}`}
                  className="min-w-0 flex-1 cursor-pointer truncate font-normal"
                >
                  {columnName}
                </Label>
              </div>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}

// 【補足】拡張テーブルの本体コンポーネント（このファイルの大部分）。解析済みデータ table を受け取り、
// ソート・フィルター・列設定・範囲選択・コピー・ダイアログ等の UI 状態をすべてここで管理する。
// 大まかな構成:
//   1. state / ref の宣言（下記）
//   2. 範囲選択ドラッグ・自動スクロール・列幅変更などのイベント処理（useCallback / useEffect）
//   3. 表示用データの導出（フィルター → ソート → 表示列の順、useMemo）
//   4. JSX: ツールバー、<table>（ヘッダー・本体）、ステータスバー（選択統計）、各種ダイアログ/メニュー
// export されているのは、テストや他の描画経路から解析済みデータで直接使えるようにするため【推測】。
export function EnhancedTable({
  table,
  toolbarExtra,
}: {
  table: EnhancedTableData;
  toolbarExtra?: ReactNode;
}) {
  // 【補足】registerInteractionBlocker: 全画面表示などのモーダル的状態の間、アプリ側の他の操作
  // （ショートカット等）を抑止するよう登録する関数（../../interactionBlockContext.ts。App.tsx が Provider を提供。
  // 戻り値は解除関数）。portalRoot: ポータル（Dialog 等）の描画先（../../portalRoot）。
  // tableId: useId() による一意 ID。フィルターメニュー等の DOM id・aria 属性の生成に使う。
  const { language, t } = useI18n();
  const registerInteractionBlocker = useInteractionBlocker();
  const portalRoot = useWebShellPortalRoot();
  const tableId = useId();
  // 【補足】主な UI 状態（state。変わると再描画される）:
  //   fullscreen=全画面表示、sort=ソート、filters=列番号→フィルター、selection=セル範囲選択、
  //   openFilterMenu=開いているフィルターメニューの列、columnContextMenu=列ヘッダーの右クリックメニュー位置、
  //   hiddenColumns=非表示列、detailColumns=行詳細に表示する列（初期値は全列）、columnWidths=列幅、
  //   columnOrder=列の表示順、activeColumn=キーボード操作中などの強調列、freezeFirstColumn=先頭列の固定、
  //   resizingColumn=列幅ドラッグ中の情報、detailRowKey=詳細を展開中の行、cellDialog=全文表示中のセル、
  //   longTextExpanded=長文セルを折り返して全表示するか、density=表示密度、
  //   frozenColumnShadowLeft=固定列の影の位置、isDragging=範囲選択ドラッグ中、
  //   copiedXxx=「コピーしました」表示中フラグ（一定時間後に戻す）。
  const [fullscreen, setFullscreen] = useState(false);
  const [sort, setSort] = useState<SortState | null>(null);
  const [filters, setFilters] = useState<Record<number, ColumnFilter>>({});
  const [selection, setSelection] = useState<SelectionRange | null>(null);
  const [openFilterMenu, setOpenFilterMenu] = useState<OpenFilterMenu | null>(
    null,
  );
  const [columnContextMenu, setColumnContextMenu] =
    useState<ColumnContextMenu | null>(null);
  const [hiddenColumns, setHiddenColumns] = useState<Set<number>>(
    () => new Set(),
  );
  const [detailColumns, setDetailColumns] = useState<Set<number>>(
    () => new Set(initialColumnOrder(table.columnCount)),
  );
  const [columnWidths, setColumnWidths] = useState<Record<number, number>>({});
  const [columnOrder, setColumnOrder] = useState<number[]>(() =>
    initialColumnOrder(table.columnCount),
  );
  const [activeColumn, setActiveColumn] = useState<number | null>(null);
  const [freezeFirstColumn, setFreezeFirstColumn] = useState(false);
  const [resizingColumn, setResizingColumn] =
    useState<ColumnResizeState | null>(null);
  const [detailRowKey, setDetailRowKey] = useState<string | null>(null);
  const [cellDialog, setCellDialog] = useState<CellDialogState | null>(null);
  const [longTextExpanded, setLongTextExpanded] = useState(false);
  const [density, setDensity] = useState<TableDensity>('standard');
  const [frozenColumnShadowLeft, setFrozenColumnShadowLeft] = useState<
    number | null
  >(null);
  const [isDragging, setIsDragging] = useState(false);
  const [copiedVisible, setCopiedVisible] = useState(false);
  const [copiedSelection, setCopiedSelection] = useState(false);
  const [copiedCellDialog, setCopiedCellDialog] = useState(false);
  // 【補足】ref（useRef）は再描画を起こさずに値を保持する入れ物（Java のインスタンスフィールドに近い）。
  //   draggingRef=ドラッグ中かを同期的に判定するためのフラグ（state は次の描画まで更新が反映されない）、
  //   copiedXxxTimerRef / GenRef=「コピーしました」表示を戻すタイマーと世代番号（古い非同期処理の結果を無視）、
  //   mountedRef=アンマウント済みかの判定、scrollPositionRef=全画面切替時のスクロール位置の引き継ぎ、
  //   pendingSelectionRef / selectionFrameRef=requestAnimationFrame で範囲選択更新を 1 フレーム 1 回に間引く、
  //   autoScrollFrameRef / pointerRef=端での自動スクロール、resizeFrameRef / pendingResizeWidthRef=列幅変更の間引き、
  //   draggingColumnRef=ドラッグ中の列番号。
  const draggingRef = useRef(false);
  const copiedVisibleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const copiedSelectionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const copiedCellDialogTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const copiedVisibleGenRef = useRef(0);
  const copiedSelectionGenRef = useRef(0);
  const copiedCellDialogGenRef = useRef(0);
  const mountedRef = useRef(true);
  const [shell, setShell] = useState<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const fullscreenButtonRef = useRef<HTMLButtonElement | null>(null);
  const copyButtonRef = useRef<HTMLButtonElement | null>(null);
  const densityButtonRef = useRef<HTMLButtonElement | null>(null);
  const inlineHeightRef = useRef(0);
  const scrollPositionRef = useRef<{ top: number; left: number } | null>(null);
  // 【補足】コールバック ref: スクロール領域の DOM 要素が生成/差し替えられたときに React から呼ばれる。
  // 全画面表示の切替で要素が作り直されても、保存しておいたスクロール位置を復元する。
  const attachScroller = useCallback((node: HTMLDivElement | null) => {
    containerRef.current = node;
    const position = scrollPositionRef.current;
    if (node && position) {
      node.scrollTop = position.top;
      node.scrollLeft = position.left;
    }
  }, []);
  const frozenHeaderCellRef = useRef<HTMLTableCellElement | null>(null);
  const detailToggleAnchorRef = useRef<{
    element: HTMLElement;
    scrollContainer: HTMLElement | null;
    top: number;
  } | null>(null);
  const columnContextMenuRef = useRef<HTMLDivElement | null>(null);
  const cellDialogRef = useRef<HTMLDivElement | null>(null);
  const cellDialogValueRef = useRef<HTMLDivElement | null>(null);
  const cellDialogFocusReturnRef = useRef<HTMLElement | null>(null);
  const pendingSelectionRef = useRef<{
    rowIndex: number;
    columnIndex: number;
  } | null>(null);
  const selectionFrameRef = useRef(0);
  const autoScrollFrameRef = useRef(0);
  const pointerRef = useRef<{ x: number; y: number } | null>(null);
  const resizeFrameRef = useRef(0);
  const pendingResizeWidthRef = useRef<number | null>(null);
  const draggingColumnRef = useRef<number | null>(null);
  // 【補足】表の構造（列数と見出し文字列）を表すキー。ストリーミングで表の中身が更新された際、
  // 構造が変わったら列設定（順序・幅・フィルター等）をリセットするかどうかの判定に使う（後続の effect 参照）。
  // '\0'（NUL 文字）は見出しに含まれ得ない区切り文字として使っている。
  const tableStructureKey = useMemo(
    () =>
      `${table.columnCount}\0${table.headers.map((header) => header.text).join('\0')}`,
    [table.columnCount, table.headers],
  );
  const tableStructureKeyRef = useRef(tableStructureKey);

  const closeFilterMenu = useCallback(() => {
    setOpenFilterMenu(null);
  }, []);

  // 【補足】「コピーしました」表示を即座に解除する。世代番号を進めることで、待機中のタイマーや
  // 非同期のクリップボード書き込み完了が後から表示を復活させないようにする。
  const resetCopiedVisible = useCallback(() => {
    copiedVisibleGenRef.current += 1;
    if (copiedVisibleTimerRef.current) {
      clearTimeout(copiedVisibleTimerRef.current);
      copiedVisibleTimerRef.current = null;
    }
    setCopiedVisible(false);
  }, []);

  const resetCopiedSelection = useCallback(() => {
    copiedSelectionGenRef.current += 1;
    if (copiedSelectionTimerRef.current) {
      clearTimeout(copiedSelectionTimerRef.current);
      copiedSelectionTimerRef.current = null;
    }
    setCopiedSelection(false);
  }, []);

  // The dialog opens with focus on its own non-editable container, so a
  // select-all keystroke falls through to the document and highlights the whole
  // page instead of the one value the dialog exists to show. Scope it to the
  // value box, which is what a read-only input would do.
  //
  // 日本語
  // セル全文ダイアログは、編集不可の自身のコンテナにフォーカスした状態で開く。そのため「全選択」の
  // キー操作が document まで伝わり、ダイアログが表示すべき 1 つの値ではなくページ全体が選択されてしまう。
  // 読み取り専用の input と同じように、全選択を値表示ボックスの中だけに限定する。
  const handleCellDialogKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      handleShadowDialogTab(event);
      // Cmd/Ctrl+A only. The browser's own select-all is keyed to the physical
      // key, so match `code` as well: on a Cyrillic or Greek layout the A key
      // reports `key === 'ф'` and matching `key` alone would let the keystroke
      // through to the unscoped default. Adding Shift or Alt makes it a
      // different chord that the browser or the host page owns, so those are
      // left alone.
      //
      // 日本語
      // Cmd/Ctrl+A のみを対象とする。ブラウザ標準の全選択は物理キーに紐づいているので `code` も照合する。
      // キリル文字やギリシャ文字の配列では A キーが `key === 'ф'` を返すため、`key` だけで判定すると
      // このキー操作が範囲を限定しない既定動作に素通りしてしまう。Shift や Alt を加えた場合は
      // ブラウザやホストページが扱う別のショートカットになるので、それらには手を出さない。
      const selectsAll =
        (event.metaKey || event.ctrlKey) &&
        !event.shiftKey &&
        !event.altKey &&
        (event.code === 'KeyA' || event.key.toLowerCase() === 'a');
      if (!selectsAll) {
        return;
      }
      const valueNode = cellDialogValueRef.current;
      const selection = document.getSelection();
      if (!valueNode || !selection) {
        return;
      }
      // Engines that follow the Selection spec ignore a range rooted in a
      // ShadowRoot, which is where the value box lives when the Web Shell is
      // embedded with `shadowDom: true` (portals). Consuming the keystroke
      // there would clear the old selection and select nothing, so leave that
      // configuration on the browser default.
      //
      // 日本語
      // Selection 仕様に従うブラウザエンジンは、ShadowRoot を起点とする範囲（Range）を無視する。
      // Web Shell を `shadowDom: true` で埋め込んだ場合（ポータル）、値表示ボックスはまさにそこにある。
      // その状態でキー操作を消費すると、既存の選択が消えるだけで何も選択されないので、
      // その構成ではブラウザの既定動作に任せる。
      if (valueNode.getRootNode() !== valueNode.ownerDocument) {
        return;
      }
      event.preventDefault();
      const range = document.createRange();
      range.selectNodeContents(valueNode);
      selection.removeAllRanges();
      selection.addRange(range);
    },
    [],
  );

  const resetCopiedCellDialog = useCallback(() => {
    copiedCellDialogGenRef.current += 1;
    if (copiedCellDialogTimerRef.current) {
      clearTimeout(copiedCellDialogTimerRef.current);
      copiedCellDialogTimerRef.current = null;
    }
    setCopiedCellDialog(false);
  }, []);

  // 【補足】ドラッグ中に範囲選択の終端（focus）を指定セルまで広げる。pointermove は高頻度で発生するので、
  // 最新の目標セルだけを pendingSelectionRef に保存し、requestAnimationFrame で 1 フレームに 1 回だけ
  // setSelection する（再描画回数を抑える間引き/スロットリング）。
  const extendSelection = useCallback(
    (rowIndex: number, columnIndex: number) => {
      if (!draggingRef.current) return;
      setIsDragging(true);
      pendingSelectionRef.current = { rowIndex, columnIndex };
      if (selectionFrameRef.current) return;
      selectionFrameRef.current = requestAnimationFrame(() => {
        selectionFrameRef.current = 0;
        const pendingSelection = pendingSelectionRef.current;
        pendingSelectionRef.current = null;
        if (!pendingSelection) return;
        setSelection((current) =>
          current
            ? {
                ...current,
                focusRow: pendingSelection.rowIndex,
                focusCol: pendingSelection.columnIndex,
              }
            : current,
        );
      });
    },
    [],
  );

  // 【補足】画面座標 (clientX, clientY) にある本体セルを探し、その行・列番号（data-row-index /
  // data-column-index 属性）を返す。ポインタがスクロール領域や表の外にあっても、座標を
  // 「ヘッダー下〜可視領域内の表本体」の矩形に収めて（clamp）から当たり判定するので、
  // 表の外までドラッグしても端のセルまで選択を伸ばせる。
  // Shadow DOM 内では document.elementFromPoint がシャドウホストしか返さないため、ShadowRoot 側で判定する。
  const findCellAtPoint = useCallback(
    (clientX: number, clientY: number) => {
      const scroller = containerRef.current;
      if (!scroller) return null;
      const rect = scroller.getBoundingClientRect();
      const headerHeight =
        scroller.querySelector('thead')?.getBoundingClientRect().height ?? 0;
      const firstCell = scroller.querySelector<HTMLTableCellElement>(
        'tbody [data-row-index][data-column-index]',
      );
      if (!firstCell) return null;
      const cells =
        firstCell.parentElement!.querySelectorAll<HTMLTableCellElement>(
          '[data-column-index]',
        );
      const left = Math.max(
        0,
        rect.left + 1,
        firstCell.getBoundingClientRect().left + 1,
      );
      const right = Math.min(
        window.innerWidth - 1,
        rect.right - 1,
        rect.left + (scroller.clientWidth || rect.width) - 1,
        cells[cells.length - 1]!.getBoundingClientRect().right - 1,
      );
      const bottom = Math.min(
        window.innerHeight - 1,
        rect.bottom - 1,
        rect.top + (scroller.clientHeight || rect.height) - 1,
      );
      const top = Math.max(0, rect.top + headerHeight + 1);
      if (left > right || top > bottom) return null;
      const x = Math.min(Math.max(clientX, left), right);
      const y = Math.min(Math.max(clientY, top), bottom);
      const root = shell?.getRootNode();
      const hitTestRoot = root instanceof ShadowRoot ? root : document;
      const cell = hitTestRoot
        .elementFromPoint?.(x, y)
        ?.closest<HTMLTableCellElement>('[data-row-index][data-column-index]');
      if (!cell || !scroller.contains(cell)) return null;
      return {
        rowIndex: Number(cell.dataset.rowIndex),
        columnIndex: Number(cell.dataset.columnIndex),
      };
    },
    [shell],
  );

  // 【補足】範囲選択ドラッグ中の自動スクロール（アニメーションフレームごとに実行）。
  // ポインタがスクロール領域の上下左右の端 24px に入っていればその方向へスクロールし、
  // 実際にスクロールできた場合はポインタ下のセルまで選択を広げて次フレームも継続する。
  // スクロールできなくなったら（端に到達）自然に停止する。
  const runAutoScroll = useCallback(() => {
    autoScrollFrameRef.current = 0;
    if (!draggingRef.current) return;
    const scroller = containerRef.current;
    const pointer = pointerRef.current;
    if (scroller && pointer) {
      const rect = scroller.getBoundingClientRect();
      let dx = 0;
      let dy = 0;
      if (pointer.y < rect.top + AUTO_SCROLL_EDGE) {
        dy = -autoScrollStep(pointer.y - rect.top);
      } else if (pointer.y > rect.bottom - AUTO_SCROLL_EDGE) {
        dy = autoScrollStep(rect.bottom - pointer.y);
      }
      if (pointer.x < rect.left + AUTO_SCROLL_EDGE) {
        dx = -autoScrollStep(pointer.x - rect.left);
      } else if (pointer.x > rect.right - AUTO_SCROLL_EDGE) {
        dx = autoScrollStep(rect.right - pointer.x);
      }
      if (dx !== 0 || dy !== 0) {
        const previousTop = scroller.scrollTop;
        const previousLeft = scroller.scrollLeft;
        scroller.scrollTop += dy;
        scroller.scrollLeft += dx;
        if (
          scroller.scrollTop !== previousTop ||
          scroller.scrollLeft !== previousLeft
        ) {
          const cell = findCellAtPoint(pointer.x, pointer.y);
          if (cell) extendSelection(cell.rowIndex, cell.columnIndex);
          autoScrollFrameRef.current = requestAnimationFrame(runAutoScroll);
        }
      }
    }
  }, [extendSelection, findCellAtPoint]);

  const startAutoScroll = useCallback(() => {
    if (autoScrollFrameRef.current) return;
    autoScrollFrameRef.current = requestAnimationFrame(runAutoScroll);
  }, [runAutoScroll]);

  const stopAutoScroll = useCallback(() => {
    if (autoScrollFrameRef.current) {
      cancelAnimationFrame(autoScrollFrameRef.current);
      autoScrollFrameRef.current = 0;
    }
  }, []);

  // 【補足】間引き待ちの範囲選択更新があれば、フレームを待たずに即座に反映する（ドラッグ終了時用）。
  const flushPendingSelection = useCallback(() => {
    if (selectionFrameRef.current) {
      cancelAnimationFrame(selectionFrameRef.current);
      selectionFrameRef.current = 0;
    }
    const pendingSelection = pendingSelectionRef.current;
    pendingSelectionRef.current = null;
    if (!pendingSelection) return;
    setSelection((current) =>
      current
        ? {
            ...current,
            focusRow: pendingSelection.rowIndex,
            focusCol: pendingSelection.columnIndex,
          }
        : current,
    );
  }, []);

  const stopDragging = useCallback(() => {
    flushPendingSelection();
    stopAutoScroll();
    draggingRef.current = false;
    setIsDragging(false);
  }, [flushPendingSelection, stopAutoScroll]);

  // 【補足】ドラッグ終了の検知はウィンドウ全体で行う（表の外でマウスを離したり、ウィンドウが
  // フォーカスを失ったり、タブが非表示になった場合も確実に終了させるため）。クリーンアップで
  // リスナー解除と保留中のアニメーションフレームの取り消しを行う。
  useEffect(() => {
    const stopDraggingWhenHidden = () => {
      if (document.hidden) stopDragging();
    };
    window.addEventListener('mouseup', stopDragging);
    window.addEventListener('blur', stopDragging);
    document.addEventListener('visibilitychange', stopDraggingWhenHidden);
    return () => {
      window.removeEventListener('mouseup', stopDragging);
      window.removeEventListener('blur', stopDragging);
      document.removeEventListener('visibilitychange', stopDraggingWhenHidden);
      stopAutoScroll();
      if (selectionFrameRef.current) {
        cancelAnimationFrame(selectionFrameRef.current);
      }
    };
  }, [stopAutoScroll, stopDragging]);

  // 【補足】ドラッグ中だけポインタ位置（マウス/タッチ）を追跡し、端に近ければ自動スクロールを開始する。
  // touchmove の passive: true は「preventDefault しない」宣言で、スクロール性能を落とさないためのもの。
  useEffect(() => {
    if (!isDragging) return;
    const trackMouse = (event: MouseEvent) => {
      pointerRef.current = { x: event.clientX, y: event.clientY };
      startAutoScroll();
    };
    const trackTouch = (event: TouchEvent) => {
      const touch = event.touches[0];
      if (touch) {
        pointerRef.current = { x: touch.clientX, y: touch.clientY };
        startAutoScroll();
      }
    };
    window.addEventListener('mousemove', trackMouse);
    window.addEventListener('touchmove', trackTouch, { passive: true });
    return () => {
      window.removeEventListener('mousemove', trackMouse);
      window.removeEventListener('touchmove', trackTouch);
    };
  }, [isDragging, startAutoScroll]);

  // 【補足】表の構造（列数・見出し）が変わったら、列番号に依存するすべての UI 状態を初期化する。
  // 例: ストリーミング中に LLM が表の列を追加した場合、古い列番号のフィルターや列幅が別の列に
  // 当たってしまうのを防ぐ。構造が同じ（行の追加・セル内容の更新だけ）なら状態を保持する。
  useEffect(() => {
    if (tableStructureKeyRef.current === tableStructureKey) return;
    tableStructureKeyRef.current = tableStructureKey;
    setSort(null);
    setFilters({});
    setSelection(null);
    setOpenFilterMenu(null);
    setColumnContextMenu(null);
    setHiddenColumns(new Set());
    setDetailColumns(new Set(initialColumnOrder(table.columnCount)));
    setColumnWidths({});
    setColumnOrder(initialColumnOrder(table.columnCount));
    setActiveColumn(null);
    setFreezeFirstColumn(false);
    setResizingColumn(null);
    setDetailRowKey(null);
    setCellDialog(null);
    setLongTextExpanded(false);
    setDensity('standard');
    resetCopiedVisible();
    resetCopiedSelection();
    resetCopiedCellDialog();
    stopAutoScroll();
    draggingRef.current = false;
    draggingColumnRef.current = null;
    setIsDragging(false);
  }, [
    resetCopiedSelection,
    resetCopiedCellDialog,
    resetCopiedVisible,
    stopAutoScroll,
    table.columnCount,
    tableStructureKey,
  ]);

  // 【補足】選択範囲が変わったら「選択をコピーしました」表示を消す（別の範囲についての表示と誤解されないため）。
  useEffect(() => {
    resetCopiedSelection();
  }, [resetCopiedSelection, selection]);

  useEffect(() => {
    // StrictMode simulates an unmount/remount without re-running useRef's
    // initializer, so restore this before clipboard callbacks can run.
    // React の StrictMode（開発時）はアンマウント→再マウントを模擬するが、useRef の初期化子は
    // 再実行しない。そのため、クリップボードのコールバックが走る前にここで true に戻しておく。
    // 【補足】アンマウント時は false にし、各「コピーしました」タイマーを解除する。
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copiedVisibleTimerRef.current) {
        clearTimeout(copiedVisibleTimerRef.current);
        copiedVisibleTimerRef.current = null;
      }
      if (copiedSelectionTimerRef.current) {
        clearTimeout(copiedSelectionTimerRef.current);
        copiedSelectionTimerRef.current = null;
      }
      if (copiedCellDialogTimerRef.current) {
        clearTimeout(copiedCellDialogTimerRef.current);
        copiedCellDialogTimerRef.current = null;
      }
    };
  }, []);

  // 【補足】フィルターメニューが開いている間、ページのスクロールやウィンドウのリサイズで閉じる
  // （Popover の位置が列ヘッダーからずれるのを避けるため）。ただしメニュー自身やその子のドロップダウン
  // （data-markdown-table-filter-owner が一致する要素）内のスクロールでは閉じない。
  // addEventListener の第 3 引数 true はキャプチャフェーズでの登録で、スクロールイベントは
  // バブリングしないため、任意の要素のスクロールを document で拾うにはこれが必要。
  useEffect(() => {
    if (!openFilterMenu) return;
    const filterOwnerId = `${tableId}-filter-${openFilterMenu.columnIndex}`;
    const closeOnScroll = (event: Event) => {
      if (event.target instanceof Element) {
        const owner = event.target.closest(
          '[data-markdown-table-filter-owner]',
        );
        if (
          owner?.getAttribute('data-markdown-table-filter-owner') ===
          filterOwnerId
        ) {
          return;
        }
      }
      setOpenFilterMenu(null);
    };
    const closeOnResize = () => setOpenFilterMenu(null);
    document.addEventListener('scroll', closeOnScroll, true);
    window.addEventListener('resize', closeOnResize);
    return () => {
      document.removeEventListener('scroll', closeOnScroll, true);
      window.removeEventListener('resize', closeOnResize);
    };
  }, [openFilterMenu, tableId]);

  // 【補足】列ヘッダーの右クリックメニューを、メニュー外のクリック・Escape・スクロール・リサイズで閉じる。
  // composedPath() は Shadow DOM の境界を越えたイベント経路を返すので、埋め込み時でも正しく判定できる。
  useEffect(() => {
    if (!columnContextMenu) return;
    const closeMenu = (event: MouseEvent) => {
      const menu = columnContextMenuRef.current;
      if (!menu || !event.composedPath().includes(menu)) {
        setColumnContextMenu(null);
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setColumnContextMenu(null);
      }
    };
    const closeOnScrollOrResize = () => setColumnContextMenu(null);
    document.addEventListener('mousedown', closeMenu);
    document.addEventListener('keydown', closeOnEscape);
    document.addEventListener('scroll', closeOnScrollOrResize, true);
    window.addEventListener('resize', closeOnScrollOrResize);
    return () => {
      document.removeEventListener('mousedown', closeMenu);
      document.removeEventListener('keydown', closeOnEscape);
      document.removeEventListener('scroll', closeOnScrollOrResize, true);
      window.removeEventListener('resize', closeOnScrollOrResize);
    };
  }, [columnContextMenu]);

  // 【補足】表の外（かつ列メニューの外）をクリックするか Escape を押したら、列の強調（activeColumn）を解除する。
  // 他のメニューやダイアログが開いている場合の Escape はそちらを閉じる操作なので無視する。
  useEffect(() => {
    const clearActiveColumnOnOutsideMouseDown = (event: MouseEvent) => {
      const path = event.composedPath();
      const menu = columnContextMenuRef.current;
      if (shell && !path.includes(shell) && (!menu || !path.includes(menu))) {
        setActiveColumn(null);
      }
    };
    const clearActiveColumnOnEscape = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        openFilterMenu ||
        cellDialog ||
        columnContextMenu
      )
        return;
      if (event.key === 'Escape') setActiveColumn(null);
    };
    document.addEventListener('mousedown', clearActiveColumnOnOutsideMouseDown);
    document.addEventListener('keydown', clearActiveColumnOnEscape);
    return () => {
      document.removeEventListener(
        'mousedown',
        clearActiveColumnOnOutsideMouseDown,
      );
      document.removeEventListener('keydown', clearActiveColumnOnEscape);
    };
  }, [cellDialog, columnContextMenu, openFilterMenu, shell]);

  // 【補足】表の外をクリックしたらセル範囲選択を解除する。ただしコピーメニュー（data-copy-menu。
  // ポータルで表の外に描画される）内のクリックは選択を維持する（選択範囲をコピーする操作のため）。
  useEffect(() => {
    if (!selection) return;
    const clearSelectionOnOutsideMouseDown = (event: MouseEvent) => {
      const path = event.composedPath();
      const isCopyMenuClick = path.some(
        (node) =>
          node instanceof Element && node.hasAttribute('data-copy-menu'),
      );
      if (shell && !path.includes(shell) && !isCopyMenuClick) {
        stopDragging();
        setSelection(null);
      }
    };
    document.addEventListener('mousedown', clearSelectionOnOutsideMouseDown);
    return () => {
      document.removeEventListener(
        'mousedown',
        clearSelectionOnOutsideMouseDown,
      );
    };
  }, [selection, shell, stopDragging]);

  // 【補足】表示データの導出パイプライン: 全行 → フィルター（filteredRows）→ ソート（visibleRows）。
  // 選択範囲の行番号などは visibleRows（表示順）上の位置を指す。
  const filteredRows = useMemo(
    () => applyFilters(table.rows, filters),
    [filters, table.rows],
  );
  const visibleRows = useMemo(
    () => sortRows(filteredRows, sort),
    [filteredRows, sort],
  );
  // 【補足】フィルター等で表示行が減り、選択範囲が表示行数の外にはみ出したら選択を解除する。
  useEffect(() => {
    setSelection((current) => {
      if (!current) return current;
      return getSelectionRowBounds(current).maxRow < visibleRows.length
        ? current
        : null;
    });
  }, [visibleRows.length]);
  // 【補足】開いているフィルターメニュー用の値候補。その列自身のフィルターを除いた条件で絞った行から作る。
  const openFilterOptions = useMemo(() => {
    if (!openFilterMenu) return [];
    const columnIndex = openFilterMenu.columnIndex;
    return getColumnOptions(
      applyFilters(table.rows, filters, columnIndex),
      columnIndex,
      t('markdownTable.blank'),
    );
  }, [filters, openFilterMenu, t, table.rows]);
  const numericColumns = useMemo(
    () =>
      table.headers.map((_, columnIndex) =>
        isMostlyNumericColumn(table.rows, columnIndex),
      ),
    [table.headers, table.rows],
  );
  // 【補足】表示する列の元の列番号を表示順に並べたもの（列順 columnOrder から範囲外と非表示列を除く）。
  // 以降の描画・選択・コピーはこの配列を基準にする。detailColumnIndexes は行詳細に出す列（元の列順のまま）。
  const orderedVisibleColumnIndexes = useMemo(
    () =>
      columnOrder
        .filter((index) => index >= 0 && index < table.columnCount)
        .filter((index) => !hiddenColumns.has(index)),
    [columnOrder, hiddenColumns, table.columnCount],
  );
  const detailColumnIndexes = useMemo(
    () =>
      initialColumnOrder(table.columnCount).filter((index) =>
        detailColumns.has(index),
      ),
    [detailColumns, table.columnCount],
  );
  // 【補足】先頭列固定が有効なら、表示上の先頭列を固定列にする（CSS の position: sticky で横スクロール時に残す）。
  // 列幅: 幅を指定した列の合計（fixedVisibleColumnWidth）と、幅未指定（伸縮する）列の数を数える。
  // すべての列に幅が指定されている場合は、余白を埋める空の「フィラー列」を末尾に追加する（hasFillerColumn）。
  const frozenColumnIndex = freezeFirstColumn
    ? orderedVisibleColumnIndexes[0]
    : undefined;
  const fixedVisibleColumnWidth = orderedVisibleColumnIndexes.reduce(
    (total, index) => total + (columnWidths[index] ?? 0),
    0,
  );
  const flexibleColumnCount = orderedVisibleColumnIndexes.filter(
    (index) => columnWidths[index] === undefined,
  ).length;
  const hasFillerColumn = flexibleColumnCount === 0;
  // 【補足】全文ダイアログで表示中のセル。行 key と列番号で現在の表示行から引き直すので、
  // ストリーミングでセルの内容が更新されればダイアログの表示も追従する。
  const currentCellDialogCell = useMemo(() => {
    if (!cellDialog) return null;
    const row = visibleRows.find((item) => item.key === cellDialog.rowKey);
    return row?.cells[cellDialog.columnIndex] ?? null;
  }, [cellDialog, visibleRows]);
  const currentCellDialogText = currentCellDialogCell?.text;
  // 【補足】表示内容（列・行）が変わったら「表をコピーしました」表示を消す。
  useEffect(() => {
    resetCopiedVisible();
  }, [resetCopiedVisible, orderedVisibleColumnIndexes, visibleRows]);

  // 【補足】列幅ドラッグ中の処理。mousemove で「開始時の幅＋移動量」を計算して最小/最大幅に収め、
  // requestAnimationFrame で 1 フレーム 1 回だけ state に反映する。mouseup・ウィンドウのフォーカス喪失・
  // タブ非表示で終了し、最後の幅を確定させる。
  useEffect(() => {
    if (!resizingColumn) return;
    const applyPendingResize = () => {
      const nextWidth = pendingResizeWidthRef.current;
      pendingResizeWidthRef.current = null;
      if (resizeFrameRef.current) {
        cancelAnimationFrame(resizeFrameRef.current);
        resizeFrameRef.current = 0;
      }
      if (nextWidth === null) return;
      setColumnWidths((current) =>
        applyColumnWidth(current, resizingColumn.columnIndex, nextWidth),
      );
    };
    const resizeColumn = (event: MouseEvent) => {
      pendingResizeWidthRef.current = clampColumnWidth(
        resizingColumn.startWidth + event.clientX - resizingColumn.startX,
      );
      if (resizeFrameRef.current) return;
      resizeFrameRef.current = requestAnimationFrame(applyPendingResize);
    };
    const stopResize = () => {
      applyPendingResize();
      setResizingColumn(null);
    };
    const stopResizeWhenHidden = () => {
      if (document.hidden) stopResize();
    };
    window.addEventListener('mousemove', resizeColumn);
    window.addEventListener('mouseup', stopResize);
    window.addEventListener('blur', stopResize);
    document.addEventListener('visibilitychange', stopResizeWhenHidden);
    return () => {
      window.removeEventListener('mousemove', resizeColumn);
      window.removeEventListener('mouseup', stopResize);
      window.removeEventListener('blur', stopResize);
      document.removeEventListener('visibilitychange', stopResizeWhenHidden);
      if (resizeFrameRef.current) {
        cancelAnimationFrame(resizeFrameRef.current);
        resizeFrameRef.current = 0;
      }
      pendingResizeWidthRef.current = null;
    };
  }, [resizingColumn]);

  // 【補足】詳細展開中の行や全文ダイアログのセルが、フィルター等で表示されなくなったら閉じる。
  useEffect(() => {
    if (detailRowKey && !visibleRows.some((row) => row.key === detailRowKey)) {
      setDetailRowKey(null);
    }
    if (
      cellDialog &&
      !visibleRows.some(
        (row) =>
          row.key === cellDialog.rowKey && row.cells[cellDialog.columnIndex],
      )
    ) {
      setCellDialog(null);
    }
  }, [cellDialog, detailRowKey, visibleRows]);

  // 【補足】行詳細の開閉でレイアウトが伸縮しても、クリックした行が画面上で同じ位置に見えるよう
  // スクロール位置を補正する（スクロールアンカリング）。開閉前に記録した行の top と開閉後の top の差分だけ
  // 縦スクロール容器（無ければウィンドウ）をスクロールする。描画前に補正するため useLayoutEffect を使う。
  useLayoutEffect(() => {
    const anchor = detailToggleAnchorRef.current;
    detailToggleAnchorRef.current = null;
    if (!anchor?.element.isConnected) return;
    const offset = anchor.element.getBoundingClientRect().top - anchor.top;
    if (offset === 0) return;
    if (anchor.scrollContainer) {
      anchor.scrollContainer.scrollTop += offset;
    } else {
      window.scrollBy(0, offset);
    }
  }, [detailRowKey]);

  // 【補足】セル全文ダイアログ表示中・全画面表示中は、アプリ側の操作を抑止する登録を行う。
  // registerInteractionBlocker() の戻り値（解除関数）をそのままクリーンアップとして返すので、
  // 状態が解除されたりアンマウントされたりすると自動的に抑止も解除される。
  useEffect(() => {
    if (!cellDialog) return;
    return registerInteractionBlocker();
  }, [cellDialog, registerInteractionBlocker]);

  useEffect(() => {
    if (!fullscreen) return;
    return registerInteractionBlocker();
  }, [fullscreen, registerInteractionBlocker]);

  // 【補足】ダイアログの対象セルや内容が変わったら「コピーしました」表示を消す。
  // また、ダイアログを閉じたときは開く前にフォーカスしていた要素へフォーカスを戻す（アクセシビリティ）。
  useEffect(() => {
    if (!cellDialog) return;
    resetCopiedCellDialog();
  }, [cellDialog, currentCellDialogText, resetCopiedCellDialog]);

  useEffect(() => {
    if (!cellDialog) return;
    return () => {
      const focusReturn = cellDialogFocusReturnRef.current;
      cellDialogFocusReturnRef.current = null;
      if (focusReturn?.isConnected) focusReturn.focus({ preventScroll: true });
    };
  }, [cellDialog]);

  // 【補足】以下はユーザー操作のハンドラ群。行・列の並びが変わる操作では、選択範囲の位置が別のセルを
  // 指してしまうため、まず setSelection(null) で選択を解除するのが共通パターン。
  // setColumnFilter: 列のフィルターを設定（無効なら削除）してメニューを閉じる。
  const setColumnFilter = (
    columnIndex: number,
    nextFilter: ColumnFilter | undefined,
  ) => {
    setSelection(null);
    setFilters((current) => {
      const next = { ...current };
      if (nextFilter && isFilterActive(nextFilter)) {
        next[columnIndex] = nextFilter;
      } else {
        delete next[columnIndex];
      }
      return next;
    });
    closeFilterMenu();
  };

  // 【補足】ソートの切替: 別の列 → 昇順、同じ列の昇順 → 降順、降順 → ソート解除、の 3 段階で循環する。
  const toggleSort = (columnIndex: number) => {
    setSelection(null);
    setActiveColumn(columnIndex);
    setSort((current) => {
      if (current?.columnIndex !== columnIndex) {
        return { columnIndex, direction: 'asc' };
      }
      if (current.direction === 'asc') {
        return { columnIndex, direction: 'desc' };
      }
      return null;
    });
  };

  const setFilterMenuOpen = (columnIndex: number, open: boolean) => {
    if (!open) {
      setOpenFilterMenu((current) =>
        current?.columnIndex === columnIndex ? null : current,
      );
      return;
    }
    setSelection(null);
    setActiveColumn(columnIndex);
    setColumnContextMenu(null);
    setOpenFilterMenu({ columnIndex });
  };

  // 【補足】列の表示/非表示を切り替える。非表示にする列のフィルターとソートは解除する
  // （見えない列の条件で行が絞り込まれたままになると、利用者が原因に気付けないため）。
  const toggleTableColumn = (columnIndex: number) => {
    setSelection(null);
    setActiveColumn((current) => (current === columnIndex ? null : current));
    closeFilterMenu();
    setFilters((current) => {
      const next = { ...current };
      delete next[columnIndex];
      return next;
    });
    setSort((current) =>
      current?.columnIndex === columnIndex ? null : current,
    );
    setHiddenColumns((current) => {
      const next = new Set(current);
      if (next.has(columnIndex)) {
        next.delete(columnIndex);
      } else {
        next.add(columnIndex);
      }
      return next;
    });
  };

  const toggleAllTableColumns = (visible: boolean) => {
    setSelection(null);
    setActiveColumn(null);
    closeFilterMenu();
    if (visible) {
      setHiddenColumns(new Set());
      return;
    }
    setHiddenColumns(new Set(initialColumnOrder(table.columnCount)));
    setFilters({});
    setSort(null);
  };

  const toggleDetailColumn = (columnIndex: number) => {
    setDetailColumns((current) => {
      const next = new Set(current);
      if (next.has(columnIndex)) {
        next.delete(columnIndex);
      } else {
        next.add(columnIndex);
      }
      return next;
    });
  };

  const toggleAllDetailColumns = (visible: boolean) => {
    setDetailColumns(
      visible
        ? new Set(initialColumnOrder(table.columnCount))
        : new Set<number>(),
    );
  };

  const resetColumns = () => {
    setSelection(null);
    setActiveColumn(null);
    closeFilterMenu();
    setColumnOrder(initialColumnOrder(table.columnCount));
    setHiddenColumns(new Set());
    setDetailColumns(new Set(initialColumnOrder(table.columnCount)));
  };

  const toggleFreezeFirstColumnFromMenu = () => {
    setFreezeFirstColumn((current) => !current);
    setColumnContextMenu(null);
  };

  // 【補足】列ヘッダーの右クリックメニュー（「先頭列を固定」）を開く。対象は表示上の先頭列のみ。
  // メニューが画面外にはみ出さないよう、想定サイズ（幅 220 × 高さ 72）で位置を画面内に収める。
  const openColumnContextMenu = (
    event: ReactMouseEvent<HTMLElement>,
    columnIndex: number,
  ) => {
    if (columnIndex !== orderedVisibleColumnIndexes[0]) {
      return;
    }
    event.preventDefault();
    setSelection(null);
    setActiveColumn(columnIndex);
    setOpenFilterMenu(null);
    const menuWidth = 220;
    const menuHeight = 72;
    setColumnContextMenu({
      left: Math.max(
        6,
        Math.min(event.clientX, window.innerWidth - menuWidth - 6),
      ),
      top: Math.max(
        6,
        Math.min(event.clientY, window.innerHeight - menuHeight - 6),
      ),
    });
  };

  // 【補足】行詳細（その行の各列の値を縦に並べた表示）を開閉する。開く前に行の画面上の位置を記録し、
  // 上の useLayoutEffect でスクロール位置を補正する。詳細は同時に 1 行だけ開ける。
  const toggleRowDetail = (rowKey: string, rowElement: HTMLElement | null) => {
    if (detailRowKey !== rowKey && rowElement) {
      detailToggleAnchorRef.current = {
        element: rowElement,
        scrollContainer: findVerticalScrollContainer(
          shell?.parentElement ?? null,
        ),
        top: rowElement.getBoundingClientRect().top,
      };
    }
    setSelection(null);
    setCellDialog(null);
    resetCopiedCellDialog();
    setDetailRowKey((current) => (current === rowKey ? null : rowKey));
  };

  // 【補足】長文セルの全文ダイアログを開く。閉じた後に戻すため、現在のフォーカス要素を記録する
  // （Shadow DOM 対応の getShadowAwareActiveElement を使用）。
  const openCellDialog = (rowKey: string, columnIndex: number) => {
    const activeElement = getShadowAwareActiveElement(shell);
    cellDialogFocusReturnRef.current =
      activeElement instanceof HTMLElement ? activeElement : null;
    setSelection(null);
    setOpenFilterMenu(null);
    setDetailRowKey(null);
    resetCopiedCellDialog();
    setCellDialog({
      rowKey,
      columnIndex,
    });
  };

  const closeCellDialog = () => {
    setCellDialog(null);
    resetCopiedCellDialog();
  };

  // 【補足】ダイアログのセル値をクリップボードにコピーする（数式インジェクション対策済みの値）。
  // writeClipboardText は非同期（Promise）。完了時にアンマウント済み、または世代番号が変わっていれば
  // （その間に別のセルを開いた等）何もしない。成功時は 2 秒間「コピーしました」を表示する。
  // `void` は Promise を意図的に待たないことを示す（lint の floating promise 警告を避ける）。
  const copyCellDialogValue = () => {
    if (currentCellDialogText == null) return;
    const copyGeneration = copiedCellDialogGenRef.current;
    void writeClipboardText(sanitizeForClipboard(currentCellDialogText))
      .then(() => {
        if (!mountedRef.current) return;
        if (copiedCellDialogGenRef.current !== copyGeneration) return;
        if (copiedCellDialogTimerRef.current) {
          clearTimeout(copiedCellDialogTimerRef.current);
        }
        setCopiedCellDialog(true);
        copiedCellDialogTimerRef.current = setTimeout(
          () => setCopiedCellDialog(false),
          2000,
        );
      })
      .catch(warnClipboardWriteFailure);
  };

  // 【補足】セルが選択範囲内かの判定を高速にするため、行範囲と列集合を事前計算しておく
  // （描画時にセルごとに isCellSelected が呼ばれる）。
  const selectionRowBounds = useMemo(
    () => (selection ? getSelectionRowBounds(selection) : null),
    [selection],
  );
  const selectedColumnIndexSet = useMemo(
    () =>
      new Set(getSelectedColumnIndexes(selection, orderedVisibleColumnIndexes)),
    [selection, orderedVisibleColumnIndexes],
  );

  const isCellSelected = (rowIndex: number, columnIndex: number): boolean => {
    if (!selectionRowBounds) return false;
    const { minRow, maxRow } = selectionRowBounds;
    return (
      rowIndex >= minRow &&
      rowIndex <= maxRow &&
      selectedColumnIndexSet.has(columnIndex)
    );
  };

  // 【補足】幅未指定の列の CSS 幅。「(コンテナ幅 − 操作列幅 − 幅指定列の合計) ÷ 伸縮列数」を
  // 最小幅以上にする。100cqw は CSS コンテナクエリ単位（コンテナ幅の 100%）。
  // 例: max(160px, calc((100cqw - 40px - 200px) / 3))
  const flexibleColumnWidth = (
    minWidth: number,
    fixedWidth: number,
    flexibleColumnCount: number,
  ): string =>
    `max(${minWidth}px, calc((100cqw - ${ACTION_COLUMN_WIDTH}px - ${fixedWidth}px) / ${flexibleColumnCount}))`;

  // 【補足】<col> 要素に設定する列幅スタイル。幅指定があればその px、無ければ伸縮幅（コンパクト時は最小幅を小さく）。
  const columnGroupStyle = (columnIndex: number): CSSProperties => {
    const width = columnWidths[columnIndex];
    if (width !== undefined) return { width };
    const minWidth =
      density === 'compact' ? COMPACT_COLUMN_WIDTH : DEFAULT_COLUMN_WIDTH;
    return {
      width: flexibleColumnWidth(
        minWidth,
        fixedVisibleColumnWidth,
        flexibleColumnCount,
      ),
    };
  };

  // 【補足】固定列の右端に表示する影（スクロール時に固定列の境界を示す）の位置を計算する。
  // 列幅や密度の変化に追従するため ResizeObserver（要素サイズの変化を監視する標準 API）で再計算し、
  // 未対応環境ではウィンドウの resize イベントで代用する。
  useLayoutEffect(() => {
    if (!freezeFirstColumn || frozenColumnIndex === undefined) {
      setFrozenColumnShadowLeft(null);
      return;
    }
    const frozenHeader = frozenHeaderCellRef.current;
    if (!shell || !frozenHeader) return;
    const updateShadowPosition = () => {
      const shellRect = shell.getBoundingClientRect();
      const headerRect = frozenHeader.getBoundingClientRect();
      setFrozenColumnShadowLeft(
        Math.max(0, headerRect.right - shellRect.left - shell.clientLeft),
      );
    };
    updateShadowPosition();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', updateShadowPosition);
      return () => window.removeEventListener('resize', updateShadowPosition);
    }
    const resizeObserver = new ResizeObserver(updateShadowPosition);
    resizeObserver.observe(shell);
    resizeObserver.observe(frozenHeader);
    return () => resizeObserver.disconnect();
  }, [
    columnWidths,
    density,
    freezeFirstColumn,
    frozenColumnIndex,
    orderedVisibleColumnIndexes,
    shell,
  ]);

  // 【補足】列幅変更ハンドルの mousedown で幅変更を開始する。現在幅は state の指定値、無ければ実際の描画幅。
  // 以後の mousemove/mouseup は resizingColumn を監視する useEffect（上）が処理する。
  const startColumnResize = (
    event: ReactMouseEvent<HTMLButtonElement>,
    columnIndex: number,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    const headerCell = event.currentTarget.closest('th');
    const renderedWidth = headerCell?.getBoundingClientRect().width;
    setResizingColumn({
      columnIndex,
      startX: event.clientX,
      startWidth:
        columnWidths[columnIndex] ??
        (renderedWidth ? Math.round(renderedWidth) : DEFAULT_COLUMN_WIDTH),
    });
  };

  // 【補足】キーボードでの列幅変更（アクセシビリティ）。列幅ハンドルにフォーカスして ←/→ で 16px ずつ変更する。
  // 修飾キー付きの場合は他のショートカットと衝突しないよう何もしない。
  const resizeColumnWithKeyboard = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    columnIndex: number,
  ) => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey)
      return;

    let delta = 0;
    if (event.key === 'ArrowRight') {
      delta = KEYBOARD_COLUMN_RESIZE_STEP;
    } else if (event.key === 'ArrowLeft') {
      delta = -KEYBOARD_COLUMN_RESIZE_STEP;
    }

    if (delta === 0) return;

    event.preventDefault();
    event.stopPropagation();
    const headerCell = event.currentTarget.closest('th');
    const renderedWidth = headerCell?.getBoundingClientRect().width;
    setColumnWidths((current) => {
      const width =
        current[columnIndex] ??
        (renderedWidth ? Math.round(renderedWidth) : DEFAULT_COLUMN_WIDTH);
      const nextWidth = clampColumnWidth(width + delta);
      return applyColumnWidth(current, columnIndex, nextWidth);
    });
  };

  // 【補足】列のドラッグ＆ドロップによる並べ替え（HTML5 Drag and Drop API）。
  //   startColumnDrag: ドラッグ開始。独自 MIME タイプでデータを載せ、ドラッグ中の列を ref に記録。
  //   dragOverColumn: 本テーブルの列ドラッグの場合だけ preventDefault して「ドロップ可能」にする
  //     （dragover で preventDefault しないとブラウザはドロップを許可しない）。
  //   dropColumn: ドロップ先の列の位置へ移動する（moveColumn）。
  const startColumnDrag = (
    event: ReactDragEvent<HTMLButtonElement>,
    columnIndex: number,
  ) => {
    event.stopPropagation();
    setActiveColumn(columnIndex);
    draggingColumnRef.current = columnIndex;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(COLUMN_DRAG_MIME, String(columnIndex));
  };

  const stopColumnDrag = () => {
    draggingColumnRef.current = null;
  };

  const dragOverColumn = (event: ReactDragEvent<HTMLElement>) => {
    if (
      draggingColumnRef.current === null ||
      !hasColumnDragData(event.dataTransfer)
    ) {
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
  };

  const dropColumn = (
    event: ReactDragEvent<HTMLElement>,
    targetColumnIndex: number,
  ) => {
    const sourceColumnIndex = draggingColumnRef.current;
    stopColumnDrag();
    if (sourceColumnIndex === null || !hasColumnDragData(event.dataTransfer)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    setSelection(null);
    setActiveColumn(sourceColumnIndex);
    setColumnOrder((current) =>
      moveColumn(current, sourceColumnIndex, targetColumnIndex),
    );
  };

  // 【補足】セル範囲選択の開始（マウス/タッチ共通）。開始セルを anchor と focus の両方に設定し、
  // ドラッグ中フラグを立てて自動スクロールの監視を始める。
  const startSelectionAtCell = (
    rowIndex: number,
    columnIndex: number,
    pointer: { x: number; y: number },
  ) => {
    if (openFilterMenu !== null) {
      setOpenFilterMenu(null);
    }
    setActiveColumn(null);
    draggingRef.current = true;
    setIsDragging(true);
    pointerRef.current = pointer;
    startAutoScroll();
    setSelection({
      anchorRow: rowIndex,
      anchorCol: columnIndex,
      focusRow: rowIndex,
      focusCol: columnIndex,
    });
  };

  // 【補足】マウスでの範囲選択開始（左ボタンのみ、リンク等の操作可能な要素上では開始しない）。
  // preventDefault でブラウザ標準のテキスト選択を止め、スクロール領域にフォーカスを移して
  // キーボード操作（コピー等）を受けられるようにする。data-pointer-focus はポインタ操作由来のフォーカスで
  // あることを CSS に伝え、フォーカスリング（:focus-visible の outline）を抑える
  // （EnhancedMarkdownTable.module.css の .scroller[data-pointer-focus]:focus-visible）。
  const startSelection = (
    event: ReactMouseEvent<HTMLTableCellElement>,
    rowIndex: number,
    columnIndex: number,
  ) => {
    if (event.button !== 0 || isInteractiveSelectionTarget(event.target))
      return;
    event.preventDefault();
    const scroller = containerRef.current;
    if (scroller) {
      scroller.focus({ preventScroll: true });
      scroller.dataset.pointerFocus = 'true';
    }
    startSelectionAtCell(rowIndex, columnIndex, {
      x: event.clientX,
      y: event.clientY,
    });
  };

  // 【補足】タッチ位置にあるセルを当たり判定で求める（touchmove の target は開始要素のままなので、
  // 指の現在位置のセルは elementFromPoint で調べる必要がある）。
  const getTouchCell = (
    touch: ReactTouchEvent<HTMLTableCellElement>['touches'][number],
  ) => {
    const root = shell?.getRootNode();
    const hitTestRoot = root instanceof ShadowRoot ? root : document;
    const element = hitTestRoot.elementFromPoint(touch.clientX, touch.clientY);
    const cell = element?.closest<HTMLTableCellElement>(
      '[data-row-index][data-column-index]',
    );
    if (!cell || !shell?.contains(cell)) return null;
    const rowIndex = Number(cell.dataset.rowIndex);
    const columnIndex = Number(cell.dataset.columnIndex);
    if (!Number.isInteger(rowIndex) || !Number.isInteger(columnIndex)) {
      return null;
    }
    return { rowIndex, columnIndex };
  };

  const startTouchSelection = (
    event: ReactTouchEvent<HTMLTableCellElement>,
    rowIndex: number,
    columnIndex: number,
  ) => {
    if (
      event.touches.length !== 1 ||
      isInteractiveSelectionTarget(event.target)
    ) {
      return;
    }
    const touch = event.touches[0]!;
    startSelectionAtCell(rowIndex, columnIndex, {
      x: touch.clientX,
      y: touch.clientY,
    });
  };

  // 【補足】タッチのドラッグで選択を広げる。preventDefault でページのスクロールを止める
  // （React の touchmove ハンドラで preventDefault が有効になるかはブラウザの passive 設定に依存する点に注意【推測】）。
  const extendTouchSelection = (
    event: ReactTouchEvent<HTMLTableCellElement>,
  ) => {
    if (!draggingRef.current || event.touches.length !== 1) return;
    const touch = event.touches[0];
    if (!touch) return;
    const cell = getTouchCell(touch);
    if (!cell) return;
    event.preventDefault();
    extendSelection(cell.rowIndex, cell.columnIndex);
  };

  // 【補足】コピー処理群。copySelection=選択範囲を TSV で、copyVisibleTable=表示中の表全体を TSV で、
  // copyVisibleTableMarkdown=表示中の表全体を Markdown 表でコピーする。いずれも成功時に 2 秒間
  // 「コピーしました」を表示し、世代番号で古い完了通知を無視する（copyCellDialogValue と同じパターン）。
  // 失敗時は warnClipboardWriteFailure（../../utils/clipboard）で警告を出す。
  const copySelection = () => {
    const text = getSelectionText(
      selection,
      visibleRows,
      orderedVisibleColumnIndexes,
    );
    if (!text) return;
    const copyGeneration = copiedSelectionGenRef.current;
    void writeClipboardText(text)
      .then(() => {
        if (!mountedRef.current) return;
        if (copiedSelectionGenRef.current !== copyGeneration) return;
        if (copiedSelectionTimerRef.current) {
          clearTimeout(copiedSelectionTimerRef.current);
        }
        setCopiedSelection(true);
        copiedSelectionTimerRef.current = setTimeout(
          () => setCopiedSelection(false),
          2000,
        );
      })
      .catch(warnClipboardWriteFailure);
  };

  const copyVisible = (text: string) => {
    if (!text) return;
    const copyGeneration = copiedVisibleGenRef.current;
    void writeClipboardText(text)
      .then(() => {
        if (!mountedRef.current) return;
        if (copiedVisibleGenRef.current !== copyGeneration) return;
        if (copiedVisibleTimerRef.current) {
          clearTimeout(copiedVisibleTimerRef.current);
        }
        setCopiedVisible(true);
        copiedVisibleTimerRef.current = setTimeout(
          () => setCopiedVisible(false),
          2000,
        );
      })
      .catch(warnClipboardWriteFailure);
  };

  const copyVisibleTable = () => {
    copyVisible(
      getVisibleTableText(
        table.headers,
        visibleRows,
        orderedVisibleColumnIndexes,
      ),
    );
  };

  const copyVisibleTableMarkdown = () => {
    copyVisible(
      getVisibleTableMarkdown(
        table.headers,
        visibleRows,
        orderedVisibleColumnIndexes,
      ),
    );
  };

  // 【補足】Shadow DOM に埋め込まれている場合、ツールバーのメニュー（コピー/密度）を開いたとき
  // Radix が最初の項目へフォーカスできないので、次フレームで自前でフォーカスする。
  const focusToolbarMenu = (open: boolean, menu: 'copy' | 'density') => {
    if (!open || !(portalRoot?.getRootNode() instanceof ShadowRoot)) return;
    // Run after portal entry, including reopening during its close animation.
    // ポータルへの描画後に実行する（閉じるアニメーション中に再度開いた場合も含む）。
    requestAnimationFrame(() => {
      portalRoot
        .querySelector<HTMLElement>(
          `[data-${menu}-menu="${tableId}"][data-state="open"] [role^="menuitem"]`,
        )
        ?.focus();
    });
  };

  // 【補足】Ctrl/Cmd+C などのネイティブ copy イベントの処理。ブラウザ標準のテキスト選択があれば
  // そちらを優先し、無ければセル範囲選択の TSV をクリップボードデータとして設定する
  // （同期的に setData できるので Clipboard API を使わない）。
  const handleCopy = (event: ClipboardEvent<HTMLDivElement>) => {
    if (hasNativeSelection()) return;
    const text = getSelectionText(
      selection,
      visibleRows,
      orderedVisibleColumnIndexes,
    );
    if (!text) return;
    event.preventDefault();
    event.clipboardData.setData('text/plain', text);
  };

  // 【補足】ツールバー表示用の導出値: 選択統計、有効なフィルター数、長文セルの有無（「長文を展開」ボタンを
  // 出すかどうか）、行数の要約（絞り込み時は「表示数 / 全体数」）。
  const selectionStatistics = useMemo(
    () =>
      getSelectionStatistics(
        selection,
        visibleRows,
        orderedVisibleColumnIndexes,
      ),
    [orderedVisibleColumnIndexes, selection, visibleRows],
  );
  const selectedCount = selectionStatistics?.selectedCount ?? 0;
  const activeFilterCount =
    Object.values(filters).filter(isFilterActive).length;
  const hasLongText = useMemo(
    () =>
      visibleRows.some((row) =>
        orderedVisibleColumnIndexes.some((columnIndex) => {
          const cell = row.cells[columnIndex];
          return cell ? isLongCellText(cellReadableText(cell)) : false;
        }),
      ),
    [orderedVisibleColumnIndexes, visibleRows],
  );
  const rowSummary =
    visibleRows.length === table.rows.length
      ? t('markdownTable.rows', { count: table.rows.length })
      : t('markdownTable.rowsFiltered', {
          visible: visibleRows.length,
          total: table.rows.length,
        });
  // 【補足】セル内容の描画。長文セルは折りたたみ表示（CSS で行数制限）にし、title 属性（ホバー時の
  // ツールチップ）で全文を見られるようにする。cell.content は元の React ノードなのでリンク等も保たれる。
  const renderCellContent = (cell: EnhancedTableCell, expanded: boolean) => {
    const displayText = cellReadableText(cell);
    const isLong = isLongCellText(displayText);
    return (
      <div
        className={`${styles.cellContent} ${
          isLong && !expanded ? styles.cellContentCollapsed : ''
        }`}
        title={isLong && !expanded ? displayText : undefined}
      >
        <div className={styles.cellText}>{cell.content}</div>
      </div>
    );
  };

  // 【補足】行詳細での値の描画。空の値は「（空）」等のプレースホルダーを表示する。
  const renderDetailValue = (cell: EnhancedTableCell, expanded: boolean) => {
    const isEmpty = cell.text.length === 0;
    const displayText = cellReadableText(cell);
    const isLong = isLongCellText(displayText);
    return (
      <div
        className={`${styles.detailValueContent} ${
          isLong && !expanded ? styles.detailValueCollapsed : ''
        } ${isEmpty ? styles.emptyValue : ''}`}
        title={isLong && !expanded ? displayText : undefined}
      >
        <div className={styles.detailValueText}>
          {isEmpty ? t('markdownTable.emptyValue') : cell.content}
        </div>
      </div>
    );
  };

  // 【補足】全画面表示の切替。全画面ではテーブルを Dialog 内に描画し直すので、スクロール位置を保存して
  // 新しいスクロール領域で復元する（attachScroller 参照）。インライン時の高さも記録し、全画面中に
  // 元の場所に置く同じ高さのプレースホルダー（fullscreenPlaceholder）に使う（メッセージ一覧のレイアウトが
  // 崩れてスクロール位置が飛ばないようにするため）。開いているメニューは位置がずれるので閉じる。
  const changeFullscreen = (open: boolean) => {
    if (open)
      inlineHeightRef.current = shell?.getBoundingClientRect().height ?? 0;
    const scroller = containerRef.current;
    if (scroller) {
      scrollPositionRef.current = {
        top: scroller.scrollTop,
        left: scroller.scrollLeft,
      };
    }
    setOpenFilterMenu(null);
    setColumnContextMenu(null);
    setFullscreen(open);
  };
  const fullscreenLabel = t(
    fullscreen ? 'common.exitFullscreen' : 'common.fullscreen',
  );
  // 【補足】テーブル全体（ツールバー＋表＋各種メニュー）の JSX。インライン表示と全画面ダイアログの
  // どちらにも同じ tableContent を置く（後述）。
  //   - ref={setShell}: 外枠の DOM 要素を state に保存（外側クリック判定などで使用）。
  //   - data-selection-copy-table: ./SelectionCopyMenu.tsx が「表内の操作なので、テキスト選択コピーメニューを
  //     出さない」と判定するための印。data-selection-copy-ignore は同メニューの対象から除外する印。
  //   - ツールバー: 全画面ボタン、行数要約、有効フィルター数、選択統計（件数/空でない件数/数値件数と
  //     「TSV でコピー」ボタン。数値セルがあれば合計/平均/最小/最大も）、表示密度メニュー、列のカスタマイズ、
  //     長文の展開/折りたたみ（長文セルがある場合のみ）、表示中の表のコピーメニュー（TSV / Markdown）。
  //     コピー完了は sr-only（視覚的に隠した）role="status" 要素でスクリーンリーダーにも通知する。
  //   - スクロール領域（.scroller）: tabIndex={0} でフォーカス可能にし、onCopy でセル範囲のコピーを処理。
  //   - <colgroup>: 先頭の操作列（行詳細ボタン）＋表示列＋必要ならフィラー列の幅を指定する。
  //   - <thead>: 各列ヘッダーに見出し・フィルターボタン（Popover で ColumnFilterMenu を開く。開いている列だけ
  //     メニューをマウント）・ソートボタン・列幅変更ハンドル（role="separator" で aria-valuenow に現在幅）を置く。
  //     aria-sort で現在のソート状態を支援技術に伝え、右クリックで先頭列固定メニューを開く。
  //   - <tbody>: 行ごとに「行詳細の開閉ボタン」と各セルを描画。セルには data-row-index / data-column-index を付け
  //     （範囲選択の当たり判定に使用）、mousedown/mouseenter/touch で範囲選択、ダブルクリックで全文ダイアログを開く。
  //     行詳細を開いた行の直後には、detailColumnIndexes の列を「見出し: 値」で並べた詳細行を colSpan で挿入する。
  //     Fragment は複数要素（本体行＋詳細行）を余計な DOM を作らずにまとめるための React の仕組み。
  //   - 表示行が 0 件なら「データなし」または「フィルター結果なし」の空状態を表示。
  //   - 固定列の影、列ヘッダーの右クリックメニュー（先頭列の固定/解除）、セル全文ダイアログ
  //     （値の表示・コピー・閉じる。オーバーレイの mousedown で閉じる）。
  const tableContent = (
    <div
      ref={setShell}
      data-selection-copy-table
      className={`${styles.tableShell} ${densityClassName(density)} ${
        freezeFirstColumn ? styles.hasFrozenColumn : ''
      } ${isDragging ? styles.dragging : ''} ${fullscreen ? styles.fullscreenTable : ''}`}
    >
      <TooltipProvider delayDuration={300}>
        <div className={styles.toolbar} data-selection-copy-ignore>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                ref={fullscreenButtonRef}
                className={styles.iconButton}
                type="button"
                onClick={() => changeFullscreen(!fullscreen)}
                aria-label={fullscreenLabel}
              >
                {fullscreen ? <Minimize2Icon /> : <Maximize2Icon />}
              </button>
            </TooltipTrigger>
            <TooltipContent side="top">{fullscreenLabel}</TooltipContent>
          </Tooltip>
          <span className={styles.summary}>{rowSummary}</span>
          {activeFilterCount > 0 && (
            <span className={styles.selection}>
              {t('markdownTable.filtersActive', { count: activeFilterCount })}
            </span>
          )}
          {selectedCount > 0 && selectionStatistics && (
            <div className={styles.selectionStats}>
              <span className={styles.selectionMetric}>
                {t('markdownTable.selection.selected')}{' '}
                <strong className={styles.selectionMetricValue}>
                  {selectionStatistics.selectedCount}
                </strong>
              </span>
              <span className={styles.selectionMetric}>
                {t('markdownTable.selection.nonEmpty')}{' '}
                <strong className={styles.selectionMetricValue}>
                  {selectionStatistics.nonEmptyCount}
                </strong>
              </span>
              <span className={styles.selectionMetric}>
                {t('markdownTable.selection.numeric')}{' '}
                <strong className={styles.selectionMetricValue}>
                  {selectionStatistics.numericCount}
                </strong>
              </span>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="outline"
                    size="xs"
                    className={styles.selectionCopyButton}
                    type="button"
                    onClick={copySelection}
                    aria-label={t('markdownTable.copyTsv')}
                  >
                    {copiedSelection
                      ? t('code.copied')
                      : t('markdownTable.copyTsv')}
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top">
                  {t('markdownTable.copyTsvHint')}
                </TooltipContent>
              </Tooltip>
            </div>
          )}
          {selectionStatistics && selectionStatistics.numericCount > 0 && (
            <div
              className={styles.selectionStatsSecondary}
              role="group"
              aria-label={t('markdownTable.selection.statistics')}
              tabIndex={0}
            >
              <span className={styles.selectionMetric}>
                {t('markdownTable.selection.sum')}{' '}
                <strong className={styles.selectionMetricValue}>
                  {formatSelectionStatistic(
                    selectionStatistics.sum,
                    selectionStatistics,
                    language,
                  )}
                </strong>
              </span>
              <span className={styles.selectionMetric}>
                {t('markdownTable.selection.average')}{' '}
                <strong className={styles.selectionMetricValue}>
                  {formatSelectionStatistic(
                    selectionStatistics.average,
                    selectionStatistics,
                    language,
                  )}
                </strong>
              </span>
              <span className={styles.selectionMetric}>
                {t('markdownTable.selection.min')}{' '}
                <strong className={styles.selectionMetricValue}>
                  {formatSelectionStatistic(
                    selectionStatistics.min,
                    selectionStatistics,
                    language,
                  )}
                </strong>
              </span>
              <span className={styles.selectionMetric}>
                {t('markdownTable.selection.max')}{' '}
                <strong className={styles.selectionMetricValue}>
                  {formatSelectionStatistic(
                    selectionStatistics.max,
                    selectionStatistics,
                    language,
                  )}
                </strong>
              </span>
            </div>
          )}
          <span className={styles.toolbarSpacer} />
          <DropdownMenu
            modal={false}
            onOpenChange={(open) => focusToolbarMenu(open, 'density')}
          >
            <DropdownMenuTrigger asChild>
              <Button
                ref={densityButtonRef}
                variant="ghost"
                size="sm"
                className={`${styles.toolbarControl} ${styles.toolbarMenuTrigger} ${styles.compactToolbarControl}`}
                type="button"
                aria-label={t('markdownTable.densityLabel')}
              >
                <Rows3Icon aria-hidden="true" />
                <span className={styles.compactToolbarLabel}>
                  {t('markdownTable.densityCurrent', {
                    density: t(`markdownTable.density.${density}`),
                  })}
                </span>
                <ChevronDownIcon
                  className={styles.toolbarChevron}
                  aria-hidden="true"
                />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              sideOffset={2}
              collisionPadding={6}
              className={styles.toolbarMenu}
              data-density-menu={tableId}
              aria-label={t('markdownTable.densityLabel')}
              onKeyDownCapture={handleShadowToolbarMenuKeyDown}
              onInteractOutside={(event) =>
                preventMenuTriggerDismiss(event, densityButtonRef.current)
              }
            >
              <DropdownMenuRadioGroup
                value={density}
                onValueChange={(value) => setDensity(value as TableDensity)}
              >
                {DENSITY_OPTIONS.map((option) => (
                  <DropdownMenuRadioItem
                    key={option}
                    value={option}
                    data-value={option}
                  >
                    {t(`markdownTable.density.${option}`)}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <CustomColumnsPopover
            headers={table.headers}
            columnOrder={columnOrder}
            hiddenColumns={hiddenColumns}
            detailColumns={detailColumns}
            onToggleTableColumn={toggleTableColumn}
            onToggleAllTableColumns={toggleAllTableColumns}
            onToggleDetailColumn={toggleDetailColumn}
            onToggleAllDetailColumns={toggleAllDetailColumns}
            onReset={resetColumns}
            onDragStart={startColumnDrag}
            onDragEnd={stopColumnDrag}
            onDragOver={dragOverColumn}
            onDrop={dropColumn}
          />
          {hasLongText && (
            <Button
              variant="ghost"
              size="sm"
              className={`${styles.toolbarControl} ${styles.compactToolbarControl}`}
              type="button"
              aria-label={
                longTextExpanded
                  ? t('markdownTable.collapseLongText')
                  : t('markdownTable.expandLongText')
              }
              onClick={() => setLongTextExpanded((current) => !current)}
            >
              {longTextExpanded ? (
                <ChevronsDownUpIcon aria-hidden="true" />
              ) : (
                <ChevronsUpDownIcon aria-hidden="true" />
              )}
              <span className={styles.compactToolbarLabel}>
                {longTextExpanded
                  ? t('markdownTable.collapseLongText')
                  : t('markdownTable.expandLongText')}
              </span>
            </Button>
          )}
          <DropdownMenu
            modal={false}
            onOpenChange={(open) => focusToolbarMenu(open, 'copy')}
          >
            <DropdownMenuTrigger asChild>
              <Button
                ref={copyButtonRef}
                variant="ghost"
                size="sm"
                className={`${styles.toolbarControl} ${styles.toolbarMenuTrigger} ${styles.compactToolbarControl}`}
                type="button"
                aria-label={t('markdownTable.copyVisible')}
              >
                {copiedVisible ? (
                  <CheckIcon aria-hidden="true" />
                ) : (
                  <CopyIcon aria-hidden="true" />
                )}
                <span className={styles.compactToolbarLabel}>
                  {copiedVisible
                    ? t('code.copied')
                    : t('markdownTable.copyVisible')}
                </span>
                <ChevronDownIcon
                  className={styles.toolbarChevron}
                  aria-hidden="true"
                />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              sideOffset={2}
              collisionPadding={6}
              className={styles.toolbarMenu}
              data-copy-menu={tableId}
              aria-label={t('markdownTable.copyVisible')}
              onKeyDownCapture={handleShadowToolbarMenuKeyDown}
              onInteractOutside={(event) =>
                preventMenuTriggerDismiss(event, copyButtonRef.current)
              }
            >
              <DropdownMenuItem onSelect={() => copyVisibleTable()}>
                {t('markdownTable.copyTsv')}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => copyVisibleTableMarkdown()}>
                {t('markdownTable.copyMarkdown')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <span className="sr-only" role="status" aria-live="polite">
            {copiedVisible ? t('code.copied') : ''}
          </span>
          {toolbarExtra}
        </div>
      </TooltipProvider>
      <div
        ref={attachScroller}
        className={styles.scroller}
        tabIndex={0}
        onBlur={(event) => {
          delete event.currentTarget.dataset.pointerFocus;
        }}
        onCopy={handleCopy}
      >
        <table className={styles.table}>
          <colgroup>
            <col className={styles.actionColumn} style={ACTION_COLUMN_STYLE} />
            {orderedVisibleColumnIndexes.map((columnIndex) => (
              <col
                key={`column-${columnIndex}`}
                style={columnGroupStyle(columnIndex)}
              />
            ))}
            {hasFillerColumn && <col className={styles.fillerColumn} />}
          </colgroup>
          <thead>
            <tr>
              <th
                data-selection-copy-ignore
                className={`${styles.headerCell} ${styles.actionHeaderCell} ${
                  freezeFirstColumn ? styles.stickyActionHeaderCell : ''
                }`}
              >
                <span className="sr-only">{t('markdownTable.actions')}</span>
              </th>
              {orderedVisibleColumnIndexes.map((columnIndex) => {
                const header = table.headers[columnIndex];
                if (!header) return null;
                const isSorted = sort?.columnIndex === columnIndex;
                const isFiltered = isFilterActive(filters[columnIndex]);
                const isMenuOpen = openFilterMenu?.columnIndex === columnIndex;
                const columnName =
                  header.text ||
                  t('markdownTable.column', { index: columnIndex + 1 });
                const sortAriaLabel = isSorted
                  ? t(
                      sort.direction === 'asc'
                        ? 'markdownTable.sortByColumnAsc'
                        : 'markdownTable.sortByColumnDesc',
                      { column: columnName },
                    )
                  : t('markdownTable.sortByColumn', { column: columnName });
                const ariaSort = isSorted
                  ? sort.direction === 'asc'
                    ? 'ascending'
                    : 'descending'
                  : 'none';
                const filterMenuId = `${tableId}-filter-${columnIndex}`;
                const headerAlignStyle = header.textAlign
                  ? { textAlign: header.textAlign }
                  : undefined;
                const isFrozenColumn = frozenColumnIndex === columnIndex;
                const isActiveColumn = activeColumn === columnIndex;
                return (
                  <th
                    key={header.key}
                    ref={isFrozenColumn ? frozenHeaderCellRef : undefined}
                    className={`${styles.headerCell} ${
                      isFrozenColumn ? styles.frozenHeaderCell : ''
                    } ${isActiveColumn ? styles.activeHeaderCell : ''}`}
                    aria-sort={ariaSort}
                    onContextMenu={(event) =>
                      openColumnContextMenu(event, columnIndex)
                    }
                    style={headerAlignStyle}
                    title={columnName}
                  >
                    <div className={styles.headerControls}>
                      <span
                        className={styles.headerText}
                        style={
                          headerAlignStyle
                            ? { ...headerAlignStyle, flex: '1 1 auto' }
                            : undefined
                        }
                      >
                        {header.content}
                      </span>
                      <Popover
                        open={isMenuOpen}
                        onOpenChange={(open) =>
                          setFilterMenuOpen(columnIndex, open)
                        }
                      >
                        <PopoverTrigger asChild>
                          <button
                            className={`${styles.filterTrigger} ${
                              isFiltered ? styles.filterTriggerActive : ''
                            }`}
                            type="button"
                            aria-label={t('markdownTable.filterColumn', {
                              column: columnName,
                            })}
                            aria-controls={
                              isMenuOpen ? filterMenuId : undefined
                            }
                          >
                            <FilterIcon aria-hidden="true" />
                          </button>
                        </PopoverTrigger>
                        {isMenuOpen && (
                          <ColumnFilterMenu
                            key={columnIndex}
                            id={filterMenuId}
                            columnName={columnName}
                            columnIndex={columnIndex}
                            filter={filters[columnIndex]}
                            isNumeric={numericColumns[columnIndex] ?? false}
                            options={openFilterOptions}
                            onApply={setColumnFilter}
                            onClose={closeFilterMenu}
                          />
                        )}
                      </Popover>
                      <button
                        className={styles.sortTrigger}
                        type="button"
                        onClick={() => toggleSort(columnIndex)}
                        aria-label={sortAriaLabel}
                        data-sort-direction={isSorted ? sort.direction : 'none'}
                      >
                        <ArrowDownUpIcon aria-hidden="true" />
                      </button>
                    </div>
                    <button
                      className={styles.resizeHandle}
                      type="button"
                      onMouseDown={(event) =>
                        startColumnResize(event, columnIndex)
                      }
                      onKeyDown={(event) =>
                        resizeColumnWithKeyboard(event, columnIndex)
                      }
                      role="separator"
                      aria-label={t('markdownTable.resizeColumn', {
                        column: columnName,
                      })}
                      aria-orientation="vertical"
                      aria-valuemin={MIN_COLUMN_WIDTH}
                      aria-valuemax={MAX_COLUMN_WIDTH}
                      aria-valuenow={
                        columnWidths[columnIndex] ?? DEFAULT_COLUMN_WIDTH
                      }
                    />
                  </th>
                );
              })}
              {hasFillerColumn && (
                <th className={styles.fillerHeaderCell} aria-hidden="true" />
              )}
            </tr>
          </thead>
          <tbody>
            {visibleRows.map((row, rowIndex) => {
              const detailOpen = detailRowKey === row.key;
              const detailId = `${tableId}-detail-${row.key}`;
              return (
                <Fragment key={row.key}>
                  <tr>
                    <td
                      data-selection-copy-ignore
                      className={`${styles.cell} ${styles.actionCell} ${
                        freezeFirstColumn ? styles.stickyActionCell : ''
                      }`}
                    >
                      <button
                        className={styles.rowDetailButton}
                        type="button"
                        onClick={(event) =>
                          toggleRowDetail(
                            row.key,
                            event.currentTarget.closest('tr'),
                          )
                        }
                        aria-expanded={detailOpen}
                        aria-controls={detailId}
                        aria-label={t(
                          detailOpen
                            ? 'markdownTable.closeRowDetailsAria'
                            : 'markdownTable.rowDetailsAria',
                          { index: rowIndex + 1 },
                        )}
                      >
                        {detailOpen ? (
                          <MinusIcon aria-hidden="true" />
                        ) : (
                          <PlusIcon aria-hidden="true" />
                        )}
                      </button>
                    </td>
                    {orderedVisibleColumnIndexes.map((columnIndex) => {
                      const cell = row.cells[columnIndex];
                      if (!cell) return null;
                      const cellAlignStyle = cell.textAlign
                        ? { textAlign: cell.textAlign }
                        : undefined;
                      const isFrozenColumn = frozenColumnIndex === columnIndex;
                      return (
                        <td
                          key={cell.key}
                          className={`${styles.cell} ${
                            isCellSelected(rowIndex, columnIndex)
                              ? styles.selectedCell
                              : ''
                          } ${isFrozenColumn ? styles.frozenCell : ''}`}
                          style={cellAlignStyle}
                          data-row-index={rowIndex}
                          data-column-index={columnIndex}
                          onMouseDown={(event) =>
                            startSelection(event, rowIndex, columnIndex)
                          }
                          onMouseEnter={() =>
                            extendSelection(rowIndex, columnIndex)
                          }
                          onTouchStart={(event) =>
                            startTouchSelection(event, rowIndex, columnIndex)
                          }
                          onTouchMove={extendTouchSelection}
                          onTouchEnd={stopDragging}
                          onTouchCancel={stopDragging}
                          onDoubleClick={(event) => {
                            if (isInteractiveSelectionTarget(event.target)) {
                              return;
                            }
                            openCellDialog(row.key, columnIndex);
                          }}
                        >
                          {renderCellContent(cell, longTextExpanded)}
                        </td>
                      );
                    })}
                    {hasFillerColumn && (
                      <td className={styles.fillerCell} aria-hidden="true" />
                    )}
                  </tr>
                  {detailOpen && (
                    <tr id={detailId} className={styles.detailRow}>
                      <td
                        data-selection-copy-ignore
                        className={styles.detailCell}
                        colSpan={
                          orderedVisibleColumnIndexes.length +
                          1 +
                          (hasFillerColumn ? 1 : 0)
                        }
                      >
                        <div className={styles.detailPanel}>
                          <span className="sr-only">
                            {t('markdownTable.detailsHeader')}
                          </span>
                          {detailColumnIndexes.map((columnIndex) => {
                            const header = table.headers[columnIndex];
                            const cell = row.cells[columnIndex];
                            if (!header || !cell) return null;
                            return (
                              <div
                                key={`${row.key}-detail-${columnIndex}`}
                                className={styles.detailItem}
                              >
                                <div
                                  className={styles.detailLabel}
                                  title={header.text}
                                >
                                  {header.content}
                                </div>
                                <div className={styles.detailValue}>
                                  {renderDetailValue(cell, longTextExpanded)}
                                </div>
                              </div>
                            );
                          })}
                          {detailColumnIndexes.length === 0 && (
                            <div className={styles.emptyValue}>
                              {t('markdownTable.customColumns.noDetails')}
                            </div>
                          )}
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
        {visibleRows.length === 0 && (
          <div className={styles.emptyState} data-selection-copy-ignore>
            {table.rows.length === 0
              ? t('markdownTable.empty')
              : t('markdownTable.emptyFiltered')}
          </div>
        )}
      </div>
      {freezeFirstColumn && frozenColumnShadowLeft !== null && (
        <div
          className={styles.frozenColumnShadow}
          style={{ left: frozenColumnShadowLeft }}
          aria-hidden="true"
        />
      )}
      {columnContextMenu && orderedVisibleColumnIndexes.length > 0 && (
        <div
          ref={columnContextMenuRef}
          className={styles.columnContextMenu}
          style={{
            left: columnContextMenu.left,
            top: columnContextMenu.top,
          }}
          role="menu"
        >
          <button
            className={styles.columnContextMenuAction}
            type="button"
            role="menuitem"
            onClick={toggleFreezeFirstColumnFromMenu}
          >
            {freezeFirstColumn
              ? t('markdownTable.unfreezeFirstColumn')
              : t('markdownTable.freezeFirstColumn')}
          </button>
        </div>
      )}
      <Dialog
        open={cellDialog !== null && currentCellDialogCell !== null}
        onOpenChange={(open) => {
          if (!open) closeCellDialog();
        }}
      >
        {currentCellDialogCell && (
          <DialogContent
            ref={cellDialogRef}
            className="sm:max-w-lg"
            showCloseButton={false}
            overlayProps={{ onMouseDown: closeCellDialog }}
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              cellDialogRef.current?.focus();
            }}
            onCloseAutoFocus={(event) => event.preventDefault()}
            onKeyDown={handleCellDialogKeyDown}
            tabIndex={-1}
          >
            <DialogClose asChild>
              <Button
                variant="ghost"
                className="absolute top-2 right-2"
                size="icon-sm"
                aria-label={t('markdownTable.close')}
              >
                <XIcon className="size-3.5" strokeWidth={1.5} />
                <span className="sr-only">{t('markdownTable.close')}</span>
              </Button>
            </DialogClose>
            <DialogHeader>
              <DialogTitle>{t('markdownTable.cellDialogTitle')}</DialogTitle>
            </DialogHeader>
            <div
              ref={cellDialogValueRef}
              className="max-h-[200px] min-h-[100px] cursor-text overflow-auto rounded-lg border bg-background/70 p-3 leading-relaxed font-semibold whitespace-pre-wrap break-words select-text"
            >
              {currentCellDialogCell.content}
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={copyCellDialogValue}>
                {copiedCellDialog
                  ? t('code.copied')
                  : t('markdownTable.copyCell')}
              </Button>
              <DialogClose asChild>
                <Button>{t('markdownTable.close')}</Button>
              </DialogClose>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </div>
  );

  // 【補足】最終的な描画。全画面でない時は元の位置に tableContent をそのまま表示し、
  // 全画面の時は元の位置に同じ高さのプレースホルダーを置いて、tableContent を画面全体の DialogContent 内に描画する
  // （同じ JSX を 2 か所のどちらかに置くので、DOM は作り直されるが state は EnhancedTable 側にあるので保たれる）。
  // 全画面を開いたらスクロール領域へ、閉じたら全画面ボタンへフォーカスを移す。Escape は列メニューが開いていれば
  // まずそれを閉じ、全画面は維持する。
  return (
    <Dialog open={fullscreen} onOpenChange={changeFullscreen}>
      {fullscreen ? (
        <div
          className={styles.fullscreenPlaceholder}
          style={{ height: inlineHeightRef.current }}
          aria-hidden="true"
        />
      ) : (
        tableContent
      )}
      <DialogContent
        className={`${markdownStyles.content} top-0 left-0 flex h-dvh w-full max-w-none translate-x-0 translate-y-0 flex-col gap-0 rounded-none p-0 ring-0 sm:max-w-none data-open:animate-none data-closed:animate-none`}
        showCloseButton={false}
        aria-describedby={undefined}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          containerRef.current?.focus({ preventScroll: true });
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          fullscreenButtonRef.current?.focus({ preventScroll: true });
        }}
        onKeyDown={handleShadowDialogTab}
        onEscapeKeyDown={(event) => {
          if (columnContextMenu) {
            event.preventDefault();
            setColumnContextMenu(null);
          }
        }}
      >
        <DialogTitle className="sr-only">{t('common.fullscreen')}</DialogTitle>
        {fullscreen && tableContent}
      </DialogContent>
    </Dialog>
  );
}
