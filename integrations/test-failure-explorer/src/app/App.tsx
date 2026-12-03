/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import type {
  DetailData,
  ItemHeader,
  ListData,
  QueryData,
  ReportQuery,
  ShowData,
} from '../app-contract.js';
import { analysisRequestText, type SendAnalysis } from './analysis-request.js';

// 【補足】このファイルの役割: 失敗エクスプローラー UI の本体である React コンポーネント ReportApp。
// app/main.tsx から、検証済みの表示データ（ShowData）と、サーバー問い合わせ関数 query・
// 分析依頼送信関数 sendAnalysis（ホストが対応していなければ undefined）を props で受け取って描画する。
// 主な機能:
// - 失敗/全アサーション/ファイルエラーの一覧（検索・ステータス絞り込み・ページ送り）
// - 選択した項目の詳細（diagnostics/path/title を分割読み込み）
// - LLM 生成ビュー（ViewSpec）があればそのセクション構成で表示、無ければ固定レイアウト
// - 失敗を最大 20 件選んで分析依頼を会話に送る（または依頼文を手動コピー）
// query が無い（ホスト非対応・切断）場合も、保存済みの最初のページと初期詳細だけで読み取り専用表示できる。
//
// 【補足】型エイリアス: Query は main.tsx が作る問い合わせ関数の型。`ListData['collection']` のような
// インデックスアクセス型で、既存の型から特定プロパティの型だけを取り出している。
// Filters は一覧の現在の絞り込み条件、DetailPage は詳細の現在のページと「前へ」用の過去 offset 履歴。
type Query = (query: ReportQuery, signal: AbortSignal) => Promise<QueryData>;
type Collection = ListData['collection'];
type Status = ItemHeader['status'];
type Field = DetailData['field'];
type Filters = {
  collection: Collection;
  text: string;
  status?: Status;
  failureIds?: string[];
};
type DetailPage = { data: DetailData; previousOffsets: number[] };

const statuses: Status[] = [
  'failed',
  'passed',
  'skipped',
  'pending',
  'todo',
  'disabled',
];
const collections: Array<{ value: Collection; label: string }> = [
  { value: 'failures', label: 'Failures' },
  { value: 'assertions', label: 'Assertions' },
  { value: 'file-errors', label: 'File errors' },
];
const fields: Field[] = ['diagnostics', 'path', 'title'];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'The query is unavailable.';
}

// 【補足】React の関数コンポーネント。引数は props を分割代入で受け取っている
// （Java のクラスベース UI と違い、関数が呼ばれるたびに描画内容を返し、状態は useState フックで保持する）。
export function ReportApp({
  report,
  query,
  connectionNotice,
  sendAnalysis,
}: {
  report: ShowData;
  query?: Query;
  connectionNotice?: string;
  sendAnalysis?: SendAnalysis;
}) {
  // 【補足】生成ビュー（mode: 'generated'）なら view を使い、その中の failure-list / evidence セクションの
  // 設定（初期フィルター・初期表示する失敗 ID）を初期状態に反映する。
  const { summary } = report;
  const view =
    report.viewResolution.mode === 'generated' ? report.view : undefined;
  const listSection = view?.sections.find(
    (section) => section.kind === 'failure-list',
  );
  const evidenceSection = view?.sections.find(
    (section) => section.kind === 'evidence',
  );
  const initialText = listSection?.initialTextFilter ?? '';
  const initialDetail = report.initialDetail;
  const initialFailureId = evidenceSection?.initialFailureId;
  // 【補足】状態（useState）の一覧:
  // - filters: 実際に適用中の絞り込み、draftText / draftStatus: フォームに入力中で未適用の値
  // - page / listOffset / listHistory: 表示中の一覧ページ、その offset、「前へ」用の過去 offset のスタック
  // - listBusy / listError: 一覧の読み込み中フラグとエラー
  // - item / field / detailPages: 詳細表示中の項目、選択中フィールド、フィールドごとの取得済みページ
  // - detailRetry: 詳細取得失敗時に「再試行」で使う引数、detailOpen: 詳細ペインを開いているか
  // - selectedIds / analysisStatus: 分析依頼用に選択した ID と送信状態
  // 【補足】useRef は再描画をまたいで値を保持するが、変更しても再描画しない箱（Java のフィールドに近い）。
  // *Request の ref は「世代番号（generation）+ AbortController」で、古いリクエストの結果を捨てるために使う。
  const [filters, setFilters] = useState<Filters>({
    collection: 'failures',
    text: initialText,
  });
  const [draftText, setDraftText] = useState(initialText);
  const [draftStatus, setDraftStatus] = useState<Status | 'all'>('all');
  const [page, setPage] = useState(report.firstPage);
  const [listOffset, setListOffset] = useState(0);
  const [listHistory, setListHistory] = useState<number[]>([]);
  const [listBusy, setListBusy] = useState(false);
  const [listError, setListError] = useState<string>();
  const [item, setItem] = useState<ItemHeader | undefined>(initialDetail?.item);
  const [field, setField] = useState<Field>('diagnostics');
  const [detailPages, setDetailPages] = useState<
    Partial<Record<Field, DetailPage>>
  >(
    initialDetail
      ? { diagnostics: { data: initialDetail, previousOffsets: [] } }
      : {},
  );
  const [detailBusy, setDetailBusy] = useState(false);
  const [detailError, setDetailError] = useState<string>();
  const [detailRetry, setDetailRetry] = useState({
    offset: 0,
    previousOffsets: [] as number[],
  });
  const [detailOpen, setDetailOpen] = useState(Boolean(initialDetail));
  const initialEvidenceRequested = useRef(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [analysisStatus, setAnalysisStatus] = useState<{
    state: 'idle' | 'pending' | 'accepted' | 'unconfirmed';
    text: string;
  }>({ state: 'idle', text: '' });
  const analysisRequest = useRef<{
    generation: number;
    controller?: AbortController;
  }>({ generation: 0 });
  const listRequest = useRef<{
    generation: number;
    controller?: AbortController;
  }>({ generation: 0 });
  const detailRequest = useRef<{
    generation: number;
    controller?: AbortController;
  }>({ generation: 0 });
  const listHeading = useRef<HTMLHeadingElement>(null);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const requestText = useRef<HTMLTextAreaElement>(null);
  const wasDetailOpen = useRef(false);

  // 【補足】useEffect(fn, []) はマウント時に 1 回実行され、戻り値の関数がアンマウント時に呼ばれる。
  // ここではアンマウント時に世代番号を進め、進行中の一覧・詳細・分析依頼をすべて中断する
  // （画面が消えた後に setState が呼ばれるのを防ぐ）。
  useEffect(() => {
    const list = listRequest.current;
    const detail = detailRequest.current;
    const analysis = analysisRequest.current;
    return () => {
      list.generation += 1;
      detail.generation += 1;
      list.controller?.abort();
      detail.controller?.abort();
      analysis.generation += 1;
      analysis.controller?.abort();
    };
  }, []);

  useEffect(() => {
    // 【補足】query が無くなった（切断・ホスト非対応）ら、進行中の問い合わせを止め、一覧の状態を
    // 保存済みの最初のページと初期フィルターに戻す（以降はサーバーに問い合わせられないため）。
    // 生成ビューなら詳細も初期状態（保存済み initialDetail）に戻す。
    if (!query) {
      listRequest.current.generation += 1;
      detailRequest.current.generation += 1;
      listRequest.current.controller?.abort();
      detailRequest.current.controller?.abort();
      setListBusy(false);
      setDetailBusy(false);
      setPage(report.firstPage);
      setFilters({ collection: 'failures', text: initialText });
      setDraftText(initialText);
      setDraftStatus('all');
      setListOffset(0);
      setListHistory([]);
      setListError(undefined);
      if (view) {
        setItem(initialDetail?.item);
        setField('diagnostics');
        setDetailPages(
          initialDetail
            ? { diagnostics: { data: initialDetail, previousOffsets: [] } }
            : {},
        );
        setDetailOpen(Boolean(initialDetail));
        setDetailError(undefined);
      }
    }
  }, [query, report.firstPage, initialText, initialDetail, view]);

  useEffect(() => {
    // 【補足】分析依頼の送信中に sendAnalysis が無くなった（切断など）場合、送信を中断し、
    // 「受理されたかは不明」と表示する（二重送信を避けるため、会話を確認するよう促す）。
    const current = analysisRequest.current;
    if (!sendAnalysis && current.controller) {
      current.generation += 1;
      current.controller.abort();
      current.controller = undefined;
      setAnalysisStatus({
        state: 'unconfirmed',
        text: 'Connection lost. Acceptance is unknown; check the host review and original conversation before sending again.',
      });
    }
  }, [sendAnalysis]);

  useEffect(() => {
    // 【補足】アクセシビリティ: 詳細を開いたら詳細見出しへ、閉じたら一覧見出しへキーボードフォーカスを移す。
    if (detailOpen) detailHeading.current?.focus();
    else if (wasDetailOpen.current) listHeading.current?.focus();
    wasDetailOpen.current = detailOpen;
  }, [detailOpen, item?.itemId]);

  // 【補足】一覧を取得する。「最新のリクエストだけを反映する」ための定番パターン:
  // 1. 前のリクエストを abort し、世代番号を 1 進めて自分の番号を覚える
  // 2. 画面状態（フィルター・offset・履歴）を先に更新し、読み込み中表示にする
  // 3. 応答が返ったとき、世代番号が変わっていれば（後から別のリクエストが来た）結果を捨てる
  // finally でも世代が同じときだけ busy を解除する。query が無ければ何もしない。
  async function loadList(
    nextFilters: Filters,
    offset: number,
    previousOffsets: number[],
  ) {
    if (!query) return;
    const current = listRequest.current;
    current.controller?.abort();
    const controller = new AbortController();
    const generation = ++current.generation;
    current.controller = controller;
    setFilters(nextFilters);
    setListOffset(offset);
    setListHistory(previousOffsets);
    setListBusy(true);
    setListError(undefined);
    setPage(undefined);
    setDetailOpen(false);
    if (view) listHeading.current?.focus();
    try {
      const result = await query(
        { kind: 'list', ...nextFilters, offset, limit: 25 },
        controller.signal,
      );
      if (generation !== current.generation || controller.signal.aborted)
        return;
      if (result.kind !== 'list') throw new Error('Unexpected list response.');
      setPage(result);
    } catch (error) {
      if (generation !== current.generation || controller.signal.aborted)
        return;
      setListError(errorMessage(error));
    } finally {
      if (generation === current.generation) setListBusy(false);
    }
  }

  // 【補足】詳細（1 項目の 1 フィールドの、offset から始まる断片）を取得する。仕組みは loadList と同じ。
  // 取得結果はフィールドごとに detailPages に保存するので、フィールドを切り替えて戻っても再取得しない。
  // useCallback は関数の同一性を保つフック。依存（query）が変わらない限り同じ関数を返すので、
  // 下の useEffect の依存配列に入れても無限ループにならない。
  const loadDetail = useCallback(
    async (
      itemId: string,
      nextField: Field,
      offset: number,
      previousOffsets: number[],
    ) => {
      if (!query) return;
      const current = detailRequest.current;
      current.controller?.abort();
      const controller = new AbortController();
      const generation = ++current.generation;
      current.controller = controller;
      setDetailBusy(true);
      setDetailError(undefined);
      setDetailRetry({ offset, previousOffsets });
      try {
        const result = await query(
          { kind: 'detail', itemId, field: nextField, offset },
          controller.signal,
        );
        if (generation !== current.generation || controller.signal.aborted)
          return;
        if (result.kind !== 'detail')
          throw new Error('Unexpected detail response.');
        setItem(result.item);
        setDetailPages((previous) => ({
          ...previous,
          [nextField]: { data: result, previousOffsets },
        }));
      } catch (error) {
        if (generation !== current.generation || controller.signal.aborted)
          return;
        setDetailError(errorMessage(error));
      } finally {
        if (generation === current.generation) setDetailBusy(false);
      }
    },
    [query],
  );

  // 【補足】生成ビューで initialFailureId が指定されたが保存データに initialDetail が無い場合
  // （結果サイズの都合で省かれた場合など）、接続後に 1 回だけ詳細を取りに行く。
  useEffect(() => {
    if (
      !query ||
      !initialFailureId ||
      initialDetail ||
      initialEvidenceRequested.current
    )
      return;
    initialEvidenceRequested.current = true;
    setDetailOpen(true);
    void loadDetail(initialFailureId, 'diagnostics', 0, []);
  }, [query, initialFailureId, initialDetail, loadDetail]);

  // 【補足】一覧の項目をクリックしたとき: 詳細を開き、別項目なら diagnostics から読み込み直す。
  function openItem(nextItem: ItemHeader) {
    setDetailOpen(true);
    if (item?.itemId === nextItem.itemId) return;
    setItem(nextItem);
    setField('diagnostics');
    setDetailPages({});
    void loadDetail(nextItem.itemId, 'diagnostics', 0, []);
  }

  // 【補足】詳細フィールドを切り替える。進行中の詳細取得は破棄し、未取得のフィールドだけ読み込む。
  function changeField(nextField: Field) {
    detailRequest.current.generation += 1;
    detailRequest.current.controller?.abort();
    setDetailBusy(false);
    setDetailError(undefined);
    setField(nextField);
    if (item && !detailPages[nextField]) {
      void loadDetail(item.itemId, nextField, 0, []);
    }
  }

  // 【補足】一覧の種類（failures/assertions/file-errors）を切り替える。テキストと仮説グループの
  // failureIds 絞り込みは維持し、ステータスは種類によって有効な値が違うためリセットする。
  function changeCollection(collection: Collection) {
    setDraftText(filters.text);
    setDraftStatus('all');
    void loadList(
      {
        collection,
        text: filters.text,
        ...(filters.failureIds ? { failureIds: filters.failureIds } : {}),
      },
      0,
      [],
    );
  }

  // 【補足】選択した失敗の分析依頼を送る。送信中は二重送信しない。ホスト側で利用者の承認が必要なため、
  // 送信直後は「ホストで確認してください」と表示する。結果の state:
  // - accepted: ホストが受理した（分析の完了ではない）
  // - unconfirmed: エラー・タイムアウト・中断などで受理されたか不明
  // どの場合も「会話を確認してから再送して」と案内し、重複依頼を避ける。
  async function requestAnalysis() {
    const current = analysisRequest.current;
    if (!sendAnalysis || current.controller || selectedIds.length === 0) return;
    const controller = new AbortController();
    const generation = ++current.generation;
    current.controller = controller;
    setAnalysisStatus({
      state: 'pending',
      text: 'Review this request in the host. Analysis starts only after host approval and acceptance.',
    });
    try {
      const result = await sendAnalysis([...selectedIds], controller.signal);
      if (generation !== current.generation || controller.signal.aborted)
        return;
      setAnalysisStatus(
        result.isError
          ? {
              state: 'unconfirmed',
              text: 'The host did not confirm acceptance. Check the host review and original conversation before sending again.',
            }
          : {
              state: 'accepted',
              text: 'The daemon accepted the last request. Follow the original conversation for analysis; this does not confirm completion.',
            },
      );
    } catch {
      if (generation !== current.generation || controller.signal.aborted)
        return;
      setAnalysisStatus({
        state: 'unconfirmed',
        text: 'Acceptance is unknown. The request may have timed out or lost its connection; check the host review and original conversation before sending again.',
      });
    } finally {
      if (generation === current.generation) current.controller = undefined;
    }
  }

  // 【補足】送信中の依頼を中断する。既にホストへ届いている可能性があるため状態は「不明」とする。
  function cancelAnalysis() {
    const current = analysisRequest.current;
    if (!current.controller) return;
    current.generation += 1;
    current.controller.abort();
    current.controller = undefined;
    setAnalysisStatus({
      state: 'unconfirmed',
      text: 'Cancellation requested. Acceptance is unknown; check the host review and original conversation before sending again.',
    });
  }

  // 【補足】ここから描画用の値を計算する。total は選択中の種類の総数（computed の値）、
  // availableStatuses は種類ごとに選べるステータス（report-query.ts のサーバー側チェックと同じ制約）、
  // emptyMessage は 0 件時の説明、selectionText は手動コピー用の依頼文。
  const total =
    filters.collection === 'failures'
      ? summary.computed.failures
      : filters.collection === 'assertions'
        ? summary.computed.assertions
        : summary.computed.fileErrors;
  const currentDetail = detailPages[field];
  const availableStatuses =
    filters.collection === 'failures'
      ? statuses.filter((status) => status === 'failed')
      : filters.collection === 'file-errors'
        ? statuses.filter(
            (status) => status === 'failed' || status === 'passed',
          )
        : statuses;
  const emptyMessage =
    filters.text || filters.status || filters.failureIds
      ? 'No matches for these filters.'
      : summary.computed.assertions === 0 && summary.computed.fileErrors === 0
        ? 'This report contains no assertion or file-error entries.'
        : filters.collection === 'failures'
          ? 'No failed entries were recorded in this report.'
          : `No ${filters.collection} entries were recorded in this report.`;
  const selectionText =
    selectedIds.length > 0
      ? analysisRequestText(report.reportId, selectedIds)
      : '';

  // 【補足】以下は画面の部品を JSX 要素として変数に入れたもの（固定ビューと生成ビューで使い回すため）:
  // - computedCounts: 中身から数え直した件数、statusCounts: ステータス別件数
  // - reportedCounts: レポートが申告した件数（折りたたみ）、integrityWarnings: 整合性警告
  // - controls: 種類切り替え・検索フォーム（入力中の値は送信ボタンで初めて適用される）
  const computedCounts = (
    <div className="computed-counts">
      <span className="eyebrow">Computed</span>
      <span>
        <strong>{summary.computed.fileEntries}</strong> file entries
      </span>
      <span>
        <strong>{summary.computed.assertions}</strong> assertions
      </span>
      <span>
        <strong>{summary.computed.fileErrors}</strong> file errors
      </span>
    </div>
  );
  const statusCounts = (
    <div className="status-counts">
      {statuses.map((status) => (
        <span key={status} className={`status-count status-${status}`}>
          <strong>{summary.computed.statuses[status]}</strong> {status}
        </span>
      ))}
    </div>
  );
  const reportedCounts = (
    <details className="reported-counts">
      <summary>
        Reported: {summary.reported.numTotalTestSuites} suites ·{' '}
        {summary.reported.numTotalTests} tests · report.success:{' '}
        {String(summary.reported.success)}
      </summary>
      <p>
        Suites: {summary.reported.numPassedTestSuites} passed,{' '}
        {summary.reported.numFailedTestSuites} failed,{' '}
        {summary.reported.numPendingTestSuites} pending. Tests:{' '}
        {summary.reported.numPassedTests} passed,{' '}
        {summary.reported.numFailedTests} failed,{' '}
        {summary.reported.numPendingTests} pending,{' '}
        {summary.reported.numTodoTests} todo.
      </p>
    </details>
  );
  const integrityWarnings = summary.consistencyWarningCount > 0 && (
    <details className="warnings">
      <summary>{summary.consistencyWarningCount} consistency warnings</summary>
      <ul>
        {summary.consistencyWarnings.map((warning, index) => (
          <li key={index}>
            {warning.text}
            {warning.truncated ? '…' : ''}
          </li>
        ))}
      </ul>
      {summary.consistencyWarningCount > summary.consistencyWarnings.length && (
        <p>
          Only the first {summary.consistencyWarnings.length} warnings are
          shown.
        </p>
      )}
    </details>
  );
  const controls = (
    <>
      <nav className="collections" aria-label="Entry collection">
        {collections.map(({ value, label }) => (
          <button
            key={value}
            type="button"
            aria-pressed={filters.collection === value}
            disabled={!query}
            onClick={() => changeCollection(value)}
          >
            {label}
          </button>
        ))}
      </nav>
      <form
        className="filters"
        onSubmit={(event) => {
          event.preventDefault();
          void loadList(
            {
              collection: filters.collection,
              ...(filters.failureIds ? { failureIds: filters.failureIds } : {}),
              text: draftText,
              ...(draftStatus === 'all' ? {} : { status: draftStatus }),
            },
            0,
            [],
          );
        }}
      >
        <label className="search-label">
          <span className="sr-only">Search the whole report</span>
          <input
            type="search"
            placeholder="Literal search across this report"
            maxLength={512}
            value={draftText}
            disabled={!query}
            onChange={(event) => setDraftText(event.currentTarget.value)}
          />
        </label>
        <label>
          <span className="sr-only">Entry status</span>
          <select
            value={draftStatus}
            disabled={!query}
            onChange={(event) =>
              setDraftStatus(event.currentTarget.value as Status | 'all')
            }
          >
            <option value="all">All statuses</option>
            {availableStatuses.map((status) => (
              <option key={status} value={status}>
                {status}
              </option>
            ))}
          </select>
        </label>
        <button type="submit" disabled={!query}>
          Search
        </button>
      </form>
      <p className="search-scope">
        Case-sensitive literal text · Entire snapshot, including diagnostics
      </p>
      {filters.failureIds && (
        <p className="group-filter" role="status">
          Group filter: {filters.failureIds.length} referenced failures.
          Collection, text and status filters still apply.
        </p>
      )}
    </>
  );

  // 【補足】一覧の各項目を描画する。チェックボックスは失敗項目のみ選択可能で、最大 20 件。
  // 生成ビューの failure-list に columns 指定があればその列だけを表示し、無ければ title と path を表示する。
  // query が無い場合も、既に詳細を表示中の項目のボタンだけは押せる。
  function renderEntries(items: ItemHeader[]) {
    return (
      <ul className="entry-list">
        {items.map((entry) => (
          <li key={entry.itemId} data-active={item?.itemId === entry.itemId}>
            <input
              type="checkbox"
              aria-label={`Select ${entry.itemId}`}
              checked={selectedIds.includes(entry.itemId)}
              disabled={
                analysisStatus.state === 'pending' ||
                entry.status !== 'failed' ||
                (selectedIds.length >= 20 &&
                  !selectedIds.includes(entry.itemId))
              }
              onChange={(event) => {
                const checked = event.currentTarget.checked;
                setSelectedIds((previous) => {
                  if (!checked)
                    return previous.filter((id) => id !== entry.itemId);
                  if (previous.length >= 20 || previous.includes(entry.itemId))
                    return previous;
                  return [...previous, entry.itemId];
                });
              }}
            />
            <button
              type="button"
              className="entry-button"
              aria-pressed={item?.itemId === entry.itemId}
              disabled={!query && item?.itemId !== entry.itemId}
              onClick={() => openItem(entry)}
            >
              {listSection ? (
                listSection.columns.map((column) => (
                  <span
                    key={column}
                    data-column={column}
                    className={
                      column === 'status'
                        ? `entry-status status-${entry.status}`
                        : `entry-${column}`
                    }
                  >
                    {column === 'path' || column === 'title' ? (
                      <>
                        {entry[column].text ||
                          (column === 'title' ? '(untitled)' : '')}
                        {entry[column].truncated ? '…' : ''}
                      </>
                    ) : column === 'duration' ? (
                      entry.duration === null ? (
                        'Duration unknown'
                      ) : (
                        `${entry.duration} ms`
                      )
                    ) : (
                      entry.status
                    )}
                  </span>
                ))
              ) : (
                <>
                  <span className="entry-title">
                    {entry.title.text || '(untitled)'}
                    {entry.title.truncated ? '…' : ''}
                  </span>
                  <span className="entry-path">
                    {entry.path.text}
                    {entry.path.truncated ? '…' : ''}
                  </span>
                </>
              )}
              <span className="entry-meta">
                <code>{entry.itemId}</code>
                {!listSection && (
                  <span className={`entry-status status-${entry.status}`}>
                    {entry.status}
                  </span>
                )}
                {entry.kind === 'file-error' && <span>file error</span>}
              </span>
            </button>
          </li>
        ))}
      </ul>
    );
  }

  // 【補足】一覧ペイン。読み込み中・エラー（再試行ボタン）・最初のページ無し（読み込みボタン）・0 件の
  // 各状態を表示し、groupBy が 'file' なら itemId の "f<番号>" 部分でファイルごとにまとめて表示する
  // （Map で順序を保ってグループ化）。下部の Previous/Next は listHistory スタックで前ページへ戻る。
  const listPane = (
    <section
      className="list-pane"
      aria-label="Report entries"
      aria-busy={listBusy}
    >
      <div className="pane-heading">
        <h2 ref={listHeading} tabIndex={-1}>
          Entries
        </h2>
        <span>
          {total} in report
          {view && page ? ` · ${page.returnedCount} on this page` : ''}
        </span>
      </div>
      <div className="entries-scroll">
        {listBusy && (
          <p className="empty-state" role="status">
            Loading entries…
          </p>
        )}
        {listError && (
          <div className="query-error" role="alert">
            <p>Entries unavailable: {listError}</p>
            <button
              type="button"
              disabled={!query}
              onClick={() => void loadList(filters, listOffset, listHistory)}
            >
              Retry entries
            </button>
          </div>
        )}
        {!listBusy && !listError && !page && (
          <div className="empty-state">
            <p>The saved result does not include a first page.</p>
            <button
              type="button"
              disabled={!query}
              onClick={() => void loadList(filters, 0, [])}
            >
              Load entries
            </button>
          </div>
        )}
        {page?.items.length === 0 && (
          <p className="empty-state">{emptyMessage}</p>
        )}
        {page &&
          page.items.length > 0 &&
          (listSection?.groupBy === 'file'
            ? Array.from(
                page.items.reduce((groups, entry) => {
                  const fileId = entry.itemId.split(':')[0];
                  const items = groups.get(fileId) ?? [];
                  items.push(entry);
                  groups.set(fileId, items);
                  return groups;
                }, new Map<string, ItemHeader[]>()),
              ).map(([fileId, items]) => (
                <section
                  className="file-group"
                  key={fileId}
                  aria-label={`File ${fileId}`}
                >
                  <div className="file-group-heading">
                    <span>
                      <code>{fileId}</code>
                      {listSection.columns.includes('path') && (
                        <>
                          {' '}
                          · {items[0].path.text}
                          {items[0].path.truncated ? '…' : ''}
                        </>
                      )}
                    </span>
                    <span>{items.length} on this page</span>
                  </div>
                  {renderEntries(items)}
                </section>
              ))
            : renderEntries(page.items))}
      </div>
      <div className="pagination">
        <span aria-live="polite">
          {page
            ? `${page.returnedCount ? page.offset + 1 : 0}–${page.offset + page.returnedCount} of ${page.matchedCount} matched`
            : `${total} total entries`}
        </span>
        <button
          type="button"
          aria-label="Previous entries"
          disabled={!query || listBusy || listHistory.length === 0}
          onClick={() =>
            void loadList(
              filters,
              listHistory.at(-1) ?? 0,
              listHistory.slice(0, -1),
            )
          }
        >
          Previous
        </button>
        <button
          type="button"
          aria-label="Next entries"
          disabled={!query || listBusy || !page || page.nextOffset === null}
          onClick={() => {
            if (page?.nextOffset != null)
              void loadList(filters, page.nextOffset, [
                ...listHistory,
                page.offset,
              ]);
          }}
        >
          Next
        </button>
      </div>
    </section>
  );
  // 【補足】詳細ペイン。テキストは terminal-safe 化済みのプレーンテキストを <pre> で表示する
  // （React は文字列を自動エスケープするので、レポート内の HTML が実行されることはない）。
  // Previous/Next は previousOffsets スタックと nextOffset で断片を行き来する。
  // 項目未選択時は、生成ビューの initialFailureId があればその読み込みボタンを出す。
  const detailPane = (
    <section
      className="detail-pane"
      aria-label="Entry details"
      aria-busy={detailBusy}
    >
      <div className="pane-heading">
        <button
          className="back-to-list"
          type="button"
          onClick={() => setDetailOpen(false)}
        >
          Back to entries
        </button>
        <h2 ref={detailHeading} tabIndex={-1}>
          {item?.itemId ?? initialFailureId ?? 'Details'}
        </h2>
        {item && (
          <span className={`entry-status status-${item.status}`}>
            {item.status}
          </span>
        )}
      </div>
      {item ? (
        <>
          <p className="detail-title">
            {item.title.text || '(untitled)'}
            {item.title.truncated ? '…' : ''}
          </p>
          <p className="detail-location">
            {item.duration === null
              ? 'Duration unknown'
              : `${item.duration} ms`}
            {item.location
              ? ` · Line ${item.location.line}, column ${item.location.column}`
              : ' · Location unknown'}
          </p>
          <nav className="detail-fields" aria-label="Detail field">
            {fields.map((value) => (
              <button
                type="button"
                key={value}
                aria-pressed={field === value}
                disabled={!query && !detailPages[value]}
                onClick={() => changeField(value)}
              >
                {value}
              </button>
            ))}
          </nav>
          <div className="detail-scroll">
            {detailBusy ? (
              <p className="empty-state" role="status">
                Loading {field}…
              </p>
            ) : detailError ? (
              <div className="query-error" role="alert">
                <p>Detail unavailable: {detailError}</p>
                <button
                  type="button"
                  disabled={!query}
                  onClick={() =>
                    void loadDetail(
                      item.itemId,
                      field,
                      detailRetry.offset,
                      detailRetry.previousOffsets,
                    )
                  }
                >
                  Retry detail
                </button>
              </div>
            ) : currentDetail ? (
              currentDetail.data.text ? (
                <pre>{currentDetail.data.text}</pre>
              ) : (
                <p className="empty-state">
                  No {field} was recorded for this entry.
                </p>
              )
            ) : (
              <p className="empty-state">
                Details are unavailable in this saved result.
              </p>
            )}
          </div>
          <div className="pagination detail-pagination">
            <span>
              {currentDetail
                ? `${currentDetail.data.offset}–${currentDetail.data.offset + currentDetail.data.text.length} / ${currentDetail.data.totalLength} chars`
                : 'Terminal-safe plain text'}
            </span>
            <button
              type="button"
              aria-label="Previous detail fragment"
              disabled={
                !query || detailBusy || !currentDetail?.previousOffsets.length
              }
              onClick={() => {
                if (currentDetail)
                  void loadDetail(
                    item.itemId,
                    field,
                    currentDetail.previousOffsets.at(-1) ?? 0,
                    currentDetail.previousOffsets.slice(0, -1),
                  );
              }}
            >
              Previous
            </button>
            <button
              type="button"
              aria-label="Next detail fragment"
              disabled={
                !query ||
                detailBusy ||
                !currentDetail ||
                currentDetail.data.nextOffset === null
              }
              onClick={() => {
                if (currentDetail?.data.nextOffset != null)
                  void loadDetail(
                    item.itemId,
                    field,
                    currentDetail.data.nextOffset,
                    [
                      ...currentDetail.previousOffsets,
                      currentDetail.data.offset,
                    ],
                  );
              }}
            >
              Next
            </button>
          </div>
        </>
      ) : (
        <div className="empty-state">
          {detailBusy ? (
            <p role="status">Loading initial evidence…</p>
          ) : detailError ? (
            <p role="alert">Detail unavailable: {detailError}</p>
          ) : (
            <p>
              {initialFailureId
                ? 'The saved result does not include the initial evidence.'
                : 'Choose an entry to inspect its diagnostics, full path and title.'}
            </p>
          )}
          {initialFailureId && (
            <button
              type="button"
              disabled={!query || detailBusy}
              onClick={() =>
                void loadDetail(initialFailureId, 'diagnostics', 0, [])
              }
            >
              {detailError ? 'Retry initial evidence' : 'Load initial evidence'}
            </button>
          )}
        </div>
      )}
    </section>
  );

  // 【補足】全体レイアウト:
  // 1. ヘッダー: 取り込み元パス・SHA-256 先頭 12 桁・取り込み日時と、出所情報（終了コード等は不明）を常に表示
  // 2. 固定ビューなら件数サマリー、生成ビューなら警告だけを上部に表示。接続状態や固定ビューへの
  //    フォールバック理由（reason）も表示する
  // 3. 生成ビュー: ViewSpec のセクション順に描画（モデルの提案であることを明示）。「All failures」で
  //    絞り込みを解除でき、仮説グループのボタンでそのグループの failureIds に一覧を絞り込める。
  //    evidence セクションが無い場合は、failure-list の直後に詳細ペインを出す
  // 4. 固定ビュー: 検索コントロール + 一覧ペイン + 詳細ペイン
  // 5. フッター: 選択件数、選択解除・分析依頼・取消ボタンと、手動コピー用の依頼文
  return (
    <main className="explorer" aria-label="Test failure explorer">
      <header className="report-header">
        <div className="heading-line">
          <h1>Test failure explorer</h1>
        </div>
        <div className="source-line">
          <span
            className="source-path"
            title={summary.source.relativePath.text}
          >
            {summary.source.relativePath.text}
            {summary.source.relativePath.truncated ? '…' : ''}
          </span>
          <code title={summary.source.sha256}>
            {summary.source.sha256.slice(0, 12)}
          </code>
          <time dateTime={summary.importedAt}>{summary.importedAt}</time>
        </div>
        <p className="provenance">
          Report only · Process exit {summary.provenance.processExitCode} · Run
          completeness {summary.provenance.runCompleteness} · Tested commit{' '}
          {summary.provenance.testedCommit} · Unhandled errors{' '}
          {summary.provenance.unhandledErrors}
        </p>
      </header>

      {!view && (
        <section className="report-summary" aria-label="Report counts">
          {computedCounts}
          {statusCounts}
          {reportedCounts}
          {integrityWarnings}
        </section>
      )}
      {view && integrityWarnings}

      {(connectionNotice || !query) && (
        <p className="connection-notice" role="status">
          {connectionNotice ||
            'Read-only saved result. This host cannot query report details.'}
        </p>
      )}

      {report.viewResolution.mode === 'fixed' &&
        report.viewResolution.reason && (
          <p className="connection-notice" role="status">
            Fixed report view: {report.viewResolution.reason}.
          </p>
        )}

      {view ? (
        <>
          <div className="view-toolbar">
            <p>Generated view · Layout and hypotheses are model suggestions.</p>
            <button
              type="button"
              disabled={!query}
              onClick={() => {
                setDraftText('');
                setDraftStatus('all');
                void loadList({ collection: 'failures', text: '' }, 0, []);
              }}
            >
              All failures ({summary.computed.failures})
            </button>
          </div>
          <div className="generated-sections">
            {view.sections.map((section) => (
              <Fragment key={section.kind}>
                <section
                  data-view-section={section.kind}
                  className={`view-section view-${section.kind}`}
                  aria-label={
                    section.kind === 'hypothesis-groups'
                      ? 'Model hypotheses'
                      : undefined
                  }
                >
                  {section.kind === 'summary' && (
                    <div className="report-summary">
                      {computedCounts}
                      {reportedCounts}
                    </div>
                  )}
                  {section.kind === 'status-counts' && (
                    <div className="report-summary">
                      <h2>Assertion statuses</h2>
                      {statusCounts}
                    </div>
                  )}
                  {section.kind === 'failure-list' && (
                    <>
                      {controls}
                      {listPane}
                    </>
                  )}
                  {section.kind === 'evidence' && detailPane}
                  {section.kind === 'hypothesis-groups' && (
                    <div className="hypothesis-groups">
                      <h2>Model hypotheses</h2>
                      <p className="hypothesis-notice">
                        Diagnostic suggestions, not confirmed causes. Covers{' '}
                        {
                          new Set(
                            section.groups.flatMap((group) => group.failureIds),
                          ).size
                        }{' '}
                        / {summary.computed.failures} failed entries (unique).
                      </p>
                      <ul>
                        {section.groups.map((group, index) => (
                          <li key={index}>
                            <h3>{group.label}</h3>
                            <p>{group.hypothesis}</p>
                            <p className="hypothesis-references">
                              <code>{group.failureIds.join(', ')}</code>
                            </p>
                            <button
                              type="button"
                              aria-label={`View group ${group.label}`}
                              disabled={!query}
                              onClick={() => {
                                setDraftText(filters.text);
                                setDraftStatus(filters.status ?? 'all');
                                void loadList(
                                  { ...filters, failureIds: group.failureIds },
                                  0,
                                  [],
                                );
                              }}
                            >
                              View {group.failureIds.length} referenced failures
                            </button>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </section>
                {section.kind === 'failure-list' &&
                  !evidenceSection &&
                  detailOpen && (
                    <section className="view-section view-evidence">
                      {detailPane}
                    </section>
                  )}
              </Fragment>
            ))}
          </div>
        </>
      ) : (
        <>
          {controls}
          <div className="workspace" data-detail-open={detailOpen}>
            {listPane}
            {detailPane}
          </div>
        </>
      )}

      <footer className="selection">
        <div className="selection-heading">
          <span aria-live="polite">
            {selectedIds.length} / 20 failures selected
          </span>
          {selectedIds.length > 0 && (
            <>
              <button
                type="button"
                disabled={analysisStatus.state === 'pending'}
                onClick={() => setSelectedIds([])}
              >
                Clear selection
              </button>
              {sendAnalysis && (
                <button
                  type="button"
                  disabled={analysisStatus.state === 'pending'}
                  onClick={() => void requestAnalysis()}
                >
                  Review selected failures
                </button>
              )}
              {analysisStatus.state === 'pending' && (
                <button type="button" onClick={cancelAnalysis}>
                  Cancel request
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  requestText.current?.focus();
                  requestText.current?.select();
                }}
              >
                Select request text
              </button>
            </>
          )}
        </div>
        {analysisStatus.text && (
          <p className="analysis-status" role="status">
            {analysisStatus.text}
          </p>
        )}
        {selectedIds.length > 0 && (
          <label className="copy-request">
            <span>Copy this request manually into the conversation.</span>
            <textarea
              ref={requestText}
              aria-label="Analysis request"
              readOnly
              value={selectionText}
              rows={2}
              spellCheck={false}
            />
          </label>
        )}
      </footer>
    </main>
  );
}
