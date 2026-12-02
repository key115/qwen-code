import { useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ChevronLeftIcon, ChevronRightIcon, DownloadIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs';
import { extractErrorDetail } from '../../utils/errorDetail';
import {
  downloadWorkspaceFile,
  readWorkspaceFileAsBlob,
} from './artifactUtils';
import type { ArtifactWorkspaceActions } from './useArtifactWorkspaceTarget';
import ExcelWorker from './excel-preview.worker?worker&inline';
import {
  excelColumnLabel,
  MAX_EXCEL_PREVIEW_BYTES,
  MAX_EXCEL_PREVIEW_CELLS,
  type ExcelPreviewCell,
  type ExcelPreviewResult,
  type ExcelPreviewWorkbookInfo,
  type ExcelPreviewSheet,
} from './excel-preview-types';

// 【補足】このファイルの役割: Excel ブック（.xlsx 等）を右パネルでプレビュー表示する。
// 重い解析処理は Web Worker（./excel-preview.worker.ts。メインスレッドと別スレッドで動く JS）に任せ、
// UI がフリーズしないようにしている。`?worker&inline` は Vite のインポート指定で、Worker を
// バンドルにインライン埋め込みしたコンストラクタとして読み込む。
// メッセージのやり取り: 'load'（ブック全体を渡す → 'loaded' でシート名一覧が返る）、
// 'sheet'（シート番号を指定 → そのシートのセル内容が返る）、失敗時は 'error'。
// 主な呼び出し元: ./ArtifactPanel.tsx の WorkspaceFilePreview（React.lazy で遅延読み込み）。

// 【補足】シートタブは一度に最大 50 個まで表示し、それ以上は左右ボタンで 50 個単位に切り替える。

const MAX_VISIBLE_SHEET_TABS = 50;

// 【補足】props は DocxPreview と同じ形: data（添付 Blob）があればそれを、無ければ workspaceActions で
// workspacePath を読む。artifactVersion の変化や「再試行」（attempt）で再読込する。
export default function SpreadsheetPreview({
  workspacePath,
  workspaceActions,
  data,
  artifactVersion,
}: {
  workspacePath: string;
  workspaceActions?: ArtifactWorkspaceActions;
  data?: Blob;
  artifactVersion?: string;
}) {
  const { t } = useI18n();
  const [workbook, setWorkbook] = useState<ExcelPreviewWorkbookInfo>();
  const [selectedSheet, setSelectedSheet] = useState<{
    index: number;
    sheet: ExcelPreviewSheet;
  }>();
  const [error, setError] = useState<string>();
  const [downloadUrl, setDownloadUrl] = useState<string>();
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [sheetIndex, setSheetIndex] = useState(0);
  // 【補足】workerRef: 現在の Worker。requestedSheetRef: 最後に要求したシート番号（古い応答を捨てる判定に使う）。
  // sheetTimeoutRef: シート読み込みのタイムアウト。ownerRef: 読み込み世代（ダウンロード結果の破棄判定用）。
  // focusSheetTabRef: キーボード操作でシートを切り替えたとき、新しいタブへフォーカスを移すかどうか。
  const workerRef = useRef<Worker | undefined>(undefined);
  const requestedSheetRef = useRef<number | undefined>(undefined);
  const sheetTimeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const ownerRef = useRef<object | undefined>(undefined);
  const sheetTabsRef = useRef<HTMLDivElement>(null);
  const focusSheetTabRef = useRef(false);
  // 【補足】選択シートが変わったら、アクティブなタブを見える位置までスクロールし、
  // キーボード操作による切り替えならフォーカスも移す。
  useEffect(() => {
    const active = sheetTabsRef.current?.querySelector<HTMLButtonElement>(
      '[data-state="active"]',
    );
    active?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (focusSheetTabRef.current) {
      focusSheetTabRef.current = false;
      active?.focus();
    }
  }, [sheetIndex]);
  // 【補足】ブック本体の読み込み effect。処理の流れ:
  // 1. 状態をすべてリセット。
  // 2. Blob を取得（上限サイズを stat で事前確認）し、ダウンロード用 blob: URL を作る。
  // 3. Worker を生成して ArrayBuffer を「転送（transfer）」で渡す（postMessage の第 2 引数。
  //    コピーせず所有権を移すので大きなデータでも速い）。30 秒でタイムアウト。
  // 4. 'loaded' でブック情報を保存、シート応答は要求中のシート番号と一致するときだけ採用する。
  // クリーンアップで Worker を terminate し、blob: URL を解放する。
  useEffect(() => {
    const owner = {};
    ownerRef.current = owner;
    let cancelled = false;
    let failed = false;
    let worker: Worker | undefined;
    let loadTimeout: ReturnType<typeof setTimeout> | undefined;
    let url: string | undefined;
    setWorkbook(undefined);
    setError(undefined);
    setDownloadUrl(undefined);
    setDownloading(false);
    setDownloadError(undefined);
    setSheetIndex(0);
    setSelectedSheet(undefined);
    requestedSheetRef.current = undefined;
    const fail = (message: string) => {
      if (cancelled || failed) return;
      failed = true;
      worker?.terminate();
      clearTimeout(loadTimeout);
      setError(message);
    };
    const load = async () => {
      const blob =
        data ??
        (await readWorkspaceFileAsBlob(
          workspaceActions!.readFileBytes,
          workspacePath,
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          {
            statFile: async (path) => {
              const stat = await workspaceActions!.stat(path);
              if (stat.sizeBytes > MAX_EXCEL_PREVIEW_BYTES)
                throw new Error(t('excel.tooLarge'));
              return stat;
            },
            isCancelled: () => cancelled,
            maxBytes: MAX_EXCEL_PREVIEW_BYTES,
          },
        ));
      if (cancelled) return;
      url = URL.createObjectURL(blob);
      setDownloadUrl(url);
      if (blob.size > MAX_EXCEL_PREVIEW_BYTES) {
        fail(t('excel.tooLarge'));
        return;
      }
      const bytes = await blob.arrayBuffer();
      if (cancelled) return;
      worker = new ExcelWorker();
      workerRef.current = worker;
      worker.onmessage = (event: MessageEvent<ExcelPreviewResult>) => {
        if (cancelled || failed) return;
        const result = event.data;
        if (result.type === 'error') {
          fail(t('excel.invalid'));
        } else if (result.type === 'loaded') {
          clearTimeout(loadTimeout);
          setWorkbook(result.workbook);
        } else if (result.index === requestedSheetRef.current) {
          clearTimeout(sheetTimeoutRef.current);
          setSelectedSheet({ index: result.index, sheet: result.sheet });
        }
      };
      worker.onerror = () => fail(t('excel.invalid'));
      loadTimeout = setTimeout(() => fail(t('excel.timeout')), 30000);
      worker.postMessage({ type: 'load', data: bytes }, [bytes]);
    };
    void load().catch((reason: unknown) => fail(extractErrorDetail(reason)));
    return () => {
      cancelled = true;
      ownerRef.current = undefined;
      worker?.terminate();
      clearTimeout(loadTimeout);
      if (workerRef.current === worker) workerRef.current = undefined;
      if (url) URL.revokeObjectURL(url);
    };
  }, [data, workspacePath, workspaceActions, artifactVersion, attempt, t]);

  // 【補足】ブック読み込み後またはシート切り替え時に、選択シートの内容を Worker に要求する。
  // 30 秒応答が無ければ Worker を止めてタイムアウトエラーにする。
  useEffect(() => {
    const worker = workerRef.current;
    if (!workbook?.sheetNames.length || !worker || error) return;
    requestedSheetRef.current = sheetIndex;
    setSelectedSheet(undefined);
    const timeout = setTimeout(() => {
      requestedSheetRef.current = undefined;
      worker.terminate();
      setError(t('excel.timeout'));
    }, 30000);
    sheetTimeoutRef.current = timeout;
    worker.postMessage({ type: 'sheet', index: sheetIndex });
    return () => clearTimeout(timeout);
  }, [workbook, sheetIndex, error, t]);

  const sheet =
    selectedSheet?.index === sheetIndex ? selectedSheet.sheet : undefined;

  // 【補足】表示中のシートタブ範囲（50 個単位のページ）。例: sheetIndex=73 なら 50〜99 番を表示。
  const sheetTabStart =
    Math.floor(sheetIndex / MAX_VISIBLE_SHEET_TABS) * MAX_VISIBLE_SHEET_TABS;
  const sheetTabEnd = Math.min(
    sheetTabStart + MAX_VISIBLE_SHEET_TABS,
    workbook?.sheetNames.length ?? 0,
  );

  return (
    <Tabs
      value={String(sheetIndex)}
      onValueChange={(value) => setSheetIndex(Number(value))}
      data-web-shell-excel-preview
      className="h-full min-h-0 min-w-0 flex-1 gap-0 bg-background text-foreground"
    >
      <div className="flex min-w-0 items-end gap-2 border-b border-border">
        {workbook && workbook.sheetNames.length > MAX_VISIBLE_SHEET_TABS && (
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6 shrink-0"
            aria-label={t('excel.previousWorksheets')}
            disabled={!!error || sheetTabStart === 0}
            onClick={() => setSheetIndex(sheetTabStart - 1)}
          >
            <ChevronLeftIcon />
          </Button>
        )}
        {workbook && workbook.sheetNames.length > 0 ? (
          <TabsList
            ref={sheetTabsRef}
            variant="line"
            aria-label={t('excel.worksheet')}
            className="-mb-px min-w-0 flex-1 justify-start gap-1 overflow-x-auto p-0 group-data-horizontal/tabs:h-6"
            onKeyDownCapture={(event) => {
              if (error) return;
              const next =
                event.key === 'ArrowRight'
                  ? Math.min(sheetIndex + 1, workbook.sheetNames.length - 1)
                  : event.key === 'ArrowLeft'
                    ? Math.max(sheetIndex - 1, 0)
                    : event.key === 'Home'
                      ? 0
                      : event.key === 'End'
                        ? workbook.sheetNames.length - 1
                        : undefined;
              if (next !== undefined) {
                event.preventDefault();
                if (next !== sheetIndex) {
                  focusSheetTabRef.current = true;
                  setSheetIndex(next);
                }
              }
            }}
          >
            {workbook.sheetNames
              .slice(sheetTabStart, sheetTabEnd)
              .map((name, offset) => (
                <TabsTrigger
                  key={sheetTabStart + offset}
                  value={String(sheetTabStart + offset)}
                  title={name}
                  disabled={!!error}
                  className="h-6 max-w-48 flex-none rounded-none rounded-t-lg border-border bg-muted/40 px-4 py-0 text-xs font-normal text-foreground after:hidden data-[state=active]:border-b-background data-[state=active]:bg-background data-[state=active]:text-[var(--agent-blue-400)] dark:data-[state=active]:text-[var(--agent-blue-400)]"
                >
                  <span className="truncate">{name}</span>
                </TabsTrigger>
              ))}
          </TabsList>
        ) : (
          <span className="flex-1" />
        )}
        {workbook && workbook.sheetNames.length > MAX_VISIBLE_SHEET_TABS && (
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6 shrink-0"
            aria-label={t('excel.nextWorksheets')}
            disabled={!!error || sheetTabEnd === workbook.sheetNames.length}
            onClick={() => setSheetIndex(sheetTabEnd)}
          >
            <ChevronRightIcon />
          </Button>
        )}
        {downloadUrl ? (
          <Button variant="ghost" size="sm" asChild>
            <a
              href={downloadUrl}
              download={workspacePath.split(/[/\\]/).pop()}
              onClick={(event) => {
                event.stopPropagation();
                setDownloadError(undefined);
              }}
            >
              <DownloadIcon />
              {t('common.download')}
            </a>
          </Button>
        ) : (
          workspaceActions && (
            <Button
              variant="ghost"
              size="sm"
              disabled={downloading}
              onClick={() => {
                const owner = ownerRef.current;
                setDownloading(true);
                setDownloadError(undefined);
                void downloadWorkspaceFile(
                  workspaceActions,
                  workspacePath,
                  undefined,
                  () => ownerRef.current !== owner,
                )
                  .catch((reason: unknown) => {
                    if (ownerRef.current === owner)
                      setDownloadError(extractErrorDetail(reason));
                  })
                  .finally(() => {
                    if (ownerRef.current === owner) setDownloading(false);
                  });
              }}
            >
              <DownloadIcon />
              {t('common.download')}
            </Button>
          )
        )}
      </div>
      {downloadError && (
        <p role="status" className="px-3 py-2 text-xs text-destructive">
          {downloadError}
        </p>
      )}
      <TabsContent
        value={String(sheetIndex)}
        className="flex min-h-0 flex-1 flex-col pt-2"
      >
        {!error && sheet?.truncated && (
          <p
            role="status"
            className="border-b border-border px-3 py-2 text-xs text-muted-foreground"
          >
            {t('excel.truncated', {
              cells: MAX_EXCEL_PREVIEW_CELLS.toLocaleString(),
            })}
          </p>
        )}
        {error ? (
          <div role="alert" className="space-y-3 p-4 text-sm">
            <p>{error}</p>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setAttempt((value) => value + 1)}
            >
              {t('common.retry')}
            </Button>
          </div>
        ) : !workbook || (workbook.sheetNames.length > 0 && !sheet) ? (
          <div role="status" className="p-4 text-sm text-muted-foreground">
            {t('common.loading')}
          </div>
        ) : !sheet?.rows.length || !sheet.columns ? (
          <div className="p-4 text-sm text-muted-foreground">
            {t('excel.empty')}
          </div>
        ) : (
          <SpreadsheetTable key={sheetIndex} sheet={sheet} />
        )}
      </TabsContent>
    </Tabs>
  );
}

// 【補足】1 シート分の表。@tanstack/react-virtual の useVirtualizer で行を仮想化し、スクロール位置付近の
// 行（前後 overscan 5 行）だけを描画する。上下の空行（aria-hidden の tr）の高さで、描画していない行の分の
// スクロール量を確保する。行の高さは 29px と見積もり、実測（measureElement）で補正する。
// gutterWidth は行番号列の幅（行数の桁数に合わせる）。
function SpreadsheetTable({ sheet }: { sheet: ExcelPreviewSheet }) {
  const { t } = useI18n();
  const gutterWidth = `max(56px, calc(${String(sheet.rows.length).length}ch + 0.5rem + 1px))`;
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: sheet.rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 29,
    paddingStart: 29,
    overscan: 5,
  });
  const rows = virtualizer.getVirtualItems();
  const start = rows[0]?.index ?? 0;
  const end = (rows.at(-1)?.index ?? -1) + 1;
  const merged = useMemo(() => {
    const cells = new Map<
      string,
      { rowSpan: number; colSpan: number; cell: ExcelPreviewCell | null } | null
    >();
    // Keep merged content visible when its original master is outside the mounted rows.
    // 日本語: 結合セルの本来の左上セル（master）が描画中の行範囲外にあっても、結合内容が見えるようにする。
    // 【補足】キー `行:列` → null は「結合に含まれるので描画しない」、オブジェクトは「この位置に
    // rowSpan/colSpan 付きで描画する」を意味する。結合範囲を描画中の行範囲 [start, end) に切り詰め、
    // 範囲内の最上行に元の左上セルの内容を表示する。
    for (const merge of sheet.merges) {
      const top = Math.max(start, merge.top);
      const bottom = Math.min(end - 1, merge.bottom);
      const right = Math.min(sheet.columns - 1, merge.right);
      for (let r = top; r <= bottom; r++) {
        for (let c = merge.left; c <= right; c++) cells.set(`${r}:${c}`, null);
      }
      if (top <= bottom)
        cells.set(`${top}:${merge.left}`, {
          rowSpan: bottom - top + 1,
          colSpan: right - merge.left + 1,
          cell: sheet.rows[merge.top]?.[merge.left] ?? null,
        });
    }
    return cells;
  }, [sheet, start, end]);

  return (
    <div
      ref={scrollRef}
      data-web-shell-excel-scroll
      className="min-h-0 flex-1 overflow-auto border-t border-border [overflow-anchor:none]"
      tabIndex={0}
      role="region"
      aria-label={sheet.name}
    >
      <table
        aria-label={sheet.name}
        aria-rowcount={sheet.rows.length + 1}
        className="min-w-full table-fixed border-separate border-spacing-0 text-sm tabular-nums"
        style={{ width: `calc(${gutterWidth} + ${sheet.columns * 160}px)` }}
      >
        <colgroup>
          <col style={{ width: gutterWidth }} />
          {Array.from({ length: sheet.columns }, (_, c) => (
            <col key={c} />
          ))}
        </colgroup>
        <thead className="sticky top-0 z-20 bg-muted">
          <tr aria-rowindex={1}>
            <th
              className="sticky left-0 z-10 border-b border-r border-border bg-muted px-2 py-1"
              aria-label={t('excel.row')}
            />
            {Array.from({ length: sheet.columns }, (_, c) => (
              <th
                key={c}
                scope="col"
                className="border-b border-r border-border px-2 py-1 font-normal"
              >
                {excelColumnLabel(c)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          <tr aria-hidden="true">
            <td
              colSpan={sheet.columns + 1}
              style={{
                height: Math.max(0, (rows[0]?.start ?? 29) - 29),
                padding: 0,
                border: 0,
              }}
            />
          </tr>
          {rows.map((virtualRow) => {
            const r = virtualRow.index;
            return (
              <tr
                key={virtualRow.key}
                data-index={r}
                ref={virtualizer.measureElement}
                aria-rowindex={r + 2}
              >
                <th
                  scope="row"
                  className="sticky left-0 z-10 border-b border-r border-border bg-muted whitespace-nowrap px-1 py-1 text-right font-normal text-muted-foreground"
                >
                  {r + 1}
                </th>
                {sheet.rows[r]!.map((value, c) => {
                  const merge = merged.get(`${r}:${c}`);
                  if (merge === null) return null;
                  const cell = merge?.cell ?? value;
                  return (
                    <td
                      key={c}
                      rowSpan={merge?.rowSpan}
                      colSpan={merge?.colSpan}
                      title={cell?.formula ? `=${cell.formula}` : cell?.text}
                      style={{
                        ...cell?.style,
                        // Workbook colors need a white canvas, independent of the shell theme.
                        // 日本語: ブックの色指定は白い背景が前提なので、シェルのテーマ（ダーク等）に関係なく白地・黒字を既定にする。
                        color: cell?.style.color ?? '#000000',
                        backgroundColor:
                          cell?.style.backgroundColor ?? '#ffffff',
                      }}
                      className="border-b border-r border-border px-2 py-1 align-top whitespace-pre-wrap break-words"
                    >
                      {cell?.uncalculated ? (
                        <span>
                          ={cell.formula} ({t('excel.notCalculated')})
                        </span>
                      ) : (
                        cell?.text
                      )}
                    </td>
                  );
                })}
              </tr>
            );
          })}
          <tr aria-hidden="true">
            <td
              colSpan={sheet.columns + 1}
              style={{
                height: Math.max(
                  0,
                  virtualizer.getTotalSize() - (rows.at(-1)?.end ?? 29),
                ),
                padding: 0,
                border: 0,
              }}
            />
          </tr>
        </tbody>
      </table>
    </div>
  );
}
