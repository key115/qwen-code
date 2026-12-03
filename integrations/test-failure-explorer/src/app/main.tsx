/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { App, applyDocumentTheme } from '@modelcontextprotocol/ext-apps';
import { createRoot } from 'react-dom/client';
import {
  readQueryData,
  readToolData,
  showSchema,
  type ShowData,
  type ReportQuery,
  type QueryData,
} from '../app-contract.js';
import { ReportApp } from './App.js';
import { analysisRequestText, type SendAnalysis } from './analysis-request.js';
import './styles.css';

// 【補足】このファイルの役割: MCP App（MCP ホストが iframe 内に表示する対話型 UI）のエントリポイント。
// ビルド時に index.html と共に 1 枚の app.html へバンドルされ、mcp.ts の registerAppResource() が配信する。
// 1. ext-apps の App でホストと接続（postMessage ベースの通信）
// 2. ホストから test_report_show のツール結果（toolresult イベント）を受け取り、showSchema で検証して表示
// 3. ページ送り・詳細表示時は app.callServerTool() で test_report_query をサーバーに直接呼び出す
// 4. 利用者が選んだ失敗の分析依頼を app.sendMessage() で会話に投稿する
// 描画は React の ReportApp（App.tsx）が担い、このファイルは接続状態の管理と関数の受け渡しを行う。
//
// 【補足】モジュールスコープの変数で状態を持ち、変化のたびに render() で ReportApp を描き直す:
// - report: 表示中のデータ、query / sendAnalysis: UI に渡す関数（接続・ホスト機能が無ければ undefined）
// - connected / stopped: 接続中か / 破棄済みか、notice: 利用者向けの状態メッセージ
// - knownFailureIds: これまでに受信した失敗項目の ID（分析依頼で送ってよい ID の許可リスト）
// - lifetime: 接続終了・破棄時に中断する AbortController（送信中のメッセージも止める）
// strict: true は ext-apps のプロトコル検証を厳格にする指定【推測】、autoResize は内容に合わせて
// iframe の高さを自動調整する指定。
const app = new App(
  { name: 'test-failure-explorer', version: '1.0.0' },
  {},
  { strict: true, autoResize: true },
);
const root = createRoot(globalThis.document.getElementById('root')!);
let report: ShowData | undefined;
let query:
  | ((input: ReportQuery, signal: AbortSignal) => Promise<QueryData>)
  | undefined;
let connected = false;
let stopped = false;
let notice = 'Connecting to the report host…';
let sendAnalysis: SendAnalysis | undefined;
let knownFailureIds = new Set<string>();
const lifetime = new AbortController();

// 【補足】report があれば ReportApp を、無ければ状態メッセージを描画する。
// - key に reportId とビューの digest（固定なら 'fixed'）を入れ、別レポート・別ビューに切り替わったら
//   React がコンポーネントを作り直して内部状態（フィルターや選択）をリセットするようにしている
// - query はホストが serverTools（UI からのツール呼び出し）に対応しているときだけ渡す
// - sendAnalysis はホストが message.text（会話へのテキスト投稿）に対応しているときだけ渡す
// 渡されなかった機能は App.tsx 側で無効化され、保存済みの証拠表示だけになる。
function render() {
  if (stopped) return;
  root.render(
    report ? (
      <ReportApp
        key={`${report.reportId}:${report.viewResolution.mode === 'generated' ? report.viewResolution.digest : 'fixed'}`}
        report={report}
        query={
          connected && app.getHostCapabilities()?.serverTools
            ? query
            : undefined
        }
        sendAnalysis={
          connected && app.getHostCapabilities()?.message?.text
            ? sendAnalysis
            : undefined
        }
        connectionNotice={notice}
      />
    ) : (
      <p role="status">{notice || 'Waiting for a saved report…'}</p>
    ),
  );
}

// 【補足】ホストのテーマ（ライト/ダーク）を document に反映する。
function theme() {
  const current = app.getHostContext()?.theme;
  if (current) applyDocumentTheme(current);
}

// 【補足】ホストがツール結果を UI に届けたときの処理。
// 1. readToolData → showSchema で検証（失敗なら notice にエラーを表示）
// 2. 別レポートなら許可 ID の集合をリセットし、最初のページに含まれる失敗 ID を登録
// 3. このレポート専用の query 関数を作る。結果は readQueryData で要求との一致を確認し、
//    一覧に出てきた失敗 ID も許可集合に追加する
// 4. sendAnalysis 関数を作る。送信直前に「停止していない・接続中・同じレポート表示中・
//    ホストが対応・中断されていない・全 ID が受信済みの失敗 ID」をすべて確認する
//    （UI 上で見たことのない ID を勝手に送らせないため）。送信は 2 分でタイムアウトし、
//    呼び出し元の signal と lifetime のどちらが中断されても止まる（AbortSignal.any）
// reportId / failures はクロージャで捕捉されるので、後で report が差し替わっても古い関数は古い ID を使う。
app.addEventListener('toolresult', (result) => {
  try {
    const parsed = showSchema.safeParse(readToolData(result));
    if (!parsed.success)
      throw new Error(
        'Unsupported or invalid saved report. Show this report again from the conversation.',
      );
    if (report?.reportId !== parsed.data.reportId) knownFailureIds = new Set();
    report = parsed.data;
    const reportId = report.reportId;
    const failures = knownFailureIds;
    for (const item of report.firstPage?.items ?? []) {
      if (item.status === 'failed') failures.add(item.itemId);
    }
    query = async (input, signal) => {
      const result = readQueryData(
        readToolData(
          await app.callServerTool(
            {
              name: 'test_report_query',
              arguments: { reportId, query: input },
            },
            { signal },
          ),
        ),
        reportId,
        input,
      );
      if (result.kind === 'list') {
        for (const item of result.items) {
          if (item.status === 'failed') failures.add(item.itemId);
        }
      }
      return result;
    };
    sendAnalysis = async (failureIds, signal) => {
      if (
        stopped ||
        !connected ||
        report?.reportId !== reportId ||
        !app.getHostCapabilities()?.message?.text ||
        signal.aborted ||
        failureIds.some((id) => !failures.has(id))
      ) {
        throw new Error(
          'This report request is unavailable. Check the host and original conversation.',
        );
      }
      return app.sendMessage(
        {
          role: 'user',
          content: [
            { type: 'text', text: analysisRequestText(reportId, failureIds) },
          ],
        },
        {
          signal: AbortSignal.any([signal, lifetime.signal]),
          timeout: 120_000,
        },
      );
    };
    notice = '';
  } catch (error) {
    notice =
      error instanceof Error
        ? error.message
        : 'The saved report is unavailable.';
  }
  render();
});
// 【補足】hostcontextchanged: ホストのテーマ等が変わったら theme() で再適用する。
// onclose: ホストとの接続が閉じたら、表示は残したまま操作系を無効化（connected=false）し、
// 進行中の送信を中断して再接続方法を案内する。onteardown（ホストが UI を破棄する）では
// 以降の描画を止めて React ツリーをアンマウントする。
app.addEventListener('hostcontextchanged', theme);
app.onclose = () => {
  connected = false;
  lifetime.abort();
  notice =
    'Connection closed. Saved report evidence is still shown; reopen this card to reconnect.';
  render();
};
app.onteardown = async () => {
  stopped = true;
  connected = false;
  lifetime.abort();
  root.unmount();
  return {};
};
render();
// 【補足】初回描画（"Connecting…" 表示）の後にホストへ接続する。接続後に破棄済みでなければ
// connected=true にしてテーマを適用し再描画する。接続失敗時は会話内のテキスト結果を使うよう案内する。
app
  .connect()
  .then(() => {
    if (stopped || lifetime.signal.aborted) return;
    connected = true;
    if (notice === 'Connecting to the report host…') notice = '';
    theme();
    render();
  })
  .catch(() => {
    notice =
      'Unable to connect to the report host. Use the text result in the conversation.';
    render();
  });
