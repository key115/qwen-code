/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// HTTP client pieces for the DashScope Batch API, used by the agent-prepared
// workflow (batch-workflow.ts). One fetch wrapper carries the
// HTTP status on every failure so callers can tell a definite provider
// refusal (4xx) from an ambiguous one (5xx or a dropped socket after the
// provider accepted the work) — the two need opposite recovery behaviour.
// エージェントが用意する Batch ワークフロー（batch-workflow.ts）用の DashScope Batch API の HTTP クライアント。
// 共通の fetch 処理で失敗時の HTTP ステータスを伝える。
// プロバイダーによる明確な拒否（4xx）と、受理後にソケットが切れた場合や 5xx など成否不明の場合では復旧方法が正反対なので、両者を区別できるようにする。

// 【補足】このファイルの役割: OpenAI 互換の Batch API（/files と /batches）を呼ぶ薄い HTTP クライアント。
// - 唯一の利用元は batch-workflow.ts（submit / collect / cancel / retry などの処理）。
// - 接続先とキーは BatchEndpoint（batch.ts で定義: apiKey, baseUrl, model）で受け取る。
// - 失敗時は status 付きの BatchApiError を投げ、呼び出し側が 4xx（確実な拒否）と 5xx・切断（成否不明）を区別する。
// - Node.js 標準の fetch / FormData / Blob（Web API 互換）を使っており、外部 HTTP ライブラリには依存しない。
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { BatchEndpoint, BatchJob } from './batch.js';

// 【補足】バッチジョブの終端状態（これ以上変化しない状態）の集合。batch-workflow.ts でポーリングを終えるかの判定に使う。
export const SETTLED_STATUSES = new Set([
  'completed',
  'failed',
  'expired',
  'cancelled',
]);

// Provider ceilings for one batch input file, checked locally so an
// out-of-range file is refused before it is uploaded rather than after — the
// upload is the slow, billable half of the mistake. These are the numbers the
// user doc states (docs/users/features/batch.md); if the provider raises them,
// both move together. The provider's documents disagree on the line limit
// (1 MB vs 6 MB), so the lower one is enforced.
// バッチ入力ファイル1つに対するプロバイダー側の上限。
// 時間も料金もかかるアップロードの前にローカルで検証する。
// docs/users/features/batch.md と同じ数値なので、プロバイダーが上限を引き上げたら両方を更新する。
// 1行あたりの上限はプロバイダーの資料に1 MB と6 MB の両方の記述があるため、小さい方を採用する。
export const MAX_REQUESTS_PER_FILE = 50_000;
export const MAX_FILE_BYTES = 500 * 1024 * 1024;
export const MAX_LINE_BYTES = 1024 * 1024;
// `completion_window` bounds, in hours: the provider offers 24h to 14d.
// completion_window の下限と上限を時間で表す。
// プロバイダーが用意しているのは24時間から14日まで。
const MIN_WINDOW_HOURS = 24;
const MAX_WINDOW_HOURS = 14 * 24;

/**
 * Reject a completion window the provider does not offer, before anything is
 * uploaded. Forwarding it verbatim costs a full upload to learn that `12h` is
 * not a window.
 */
// プロバイダーが提供しない完了期限はアップロード前に拒否する。
// たとえば 12h をそのまま渡すと、受け付けられないと分かるまでにファイル全体を送る費用がかかる。
export function assertValidWindow(window: string): void {
  const match = /^(\d+)([hd])$/.exec(window);
  if (!match) {
    throw new Error(
      `completionWindow must be a number followed by h or d, e.g. 24h or 7d; got "${window}".`,
    );
  }
  const hours = Number(match[1]) * (match[2] === 'd' ? 24 : 1);
  if (hours < MIN_WINDOW_HOURS || hours > MAX_WINDOW_HOURS) {
    throw new Error(
      `completionWindow must be between 24h and 14d; got "${window}".`,
    );
  }
}

// 【補足】標準の Error に任意の HTTP ステータスを足した型。interface で Error を拡張し、
// batchRequest() 内で `error.status = ...` と後付けする（Java のように専用の例外クラスを作らない軽量な書き方）。
export interface BatchApiError extends Error {
  status?: number;
}

// Every request below carries the API key. The routes this client builds are
// all of these shapes; anything else — an id from argv, a task ledger or a
// provider response that smuggled in `/`, `..` or `?` — would send the key to
// another path on the host, so it is refused before sending, whichever
// caller assembled it.
// 以下のリクエストはすべて API キーを伴う。
// このクライアントが生成するルートの形だけを許可し、引数、台帳、プロバイダーの応答に由来する ID に余分なパスやクエリの区切りが入っても、同じホストの別のパスへキーを送らないよう、呼び出し元を問わず送信前に拒否する。
const BATCH_ROUTE =
  /^\/(?:batches|files)(?:\/[A-Za-z0-9][A-Za-z0-9._-]*(?:\/(?:cancel|content))?)?(?:\?[A-Za-z0-9_=&.-]*)?$/;

// 【補足】全リクエスト共通の入口。手順: 1) ルートを BATCH_ROUTE で検証 → 2) Authorization: Bearer ヘッダーを付けて fetch →
// 3) 2xx 以外なら本文の先頭 500 文字を含む BatchApiError を投げる。
// ヘッダーは `{ Authorization, ...init.headers }` の順で合成するので、呼び出し側が同名ヘッダーを渡すと上書きできる。
export async function batchRequest(
  ep: BatchEndpoint,
  route: string,
  init: RequestInit = {},
): Promise<Response> {
  if (!BATCH_ROUTE.test(route)) {
    throw new Error(`refusing a request outside the Batch API paths: ${route}`);
  }
  const res = await fetch(`${ep.baseUrl}${route}`, {
    ...init,
    headers: { Authorization: `Bearer ${ep.apiKey}`, ...(init.headers ?? {}) },
  });
  if (!res.ok) {
    const detail = (await res.text()).slice(0, 500);
    const error: BatchApiError = new Error(
      `${init.method ?? 'GET'} ${route} -> HTTP ${res.status}: ${detail}`,
    );
    error.status = res.status;
    throw error;
  }
  return res;
}

/** Upload an already-assembled JSONL payload as a batch input file. */
// 組み立て済みの JSONL データをバッチ入力ファイルとしてアップロードする。
export async function uploadBatchJsonl(
  ep: BatchEndpoint,
  jsonl: string,
  filename: string,
): Promise<{ id: string }> {
  const form = new FormData();
  form.append('purpose', 'batch');
  form.append('file', new Blob([jsonl]), filename);
  return (await (
    await batchRequest(ep, '/files', { method: 'POST', body: form })
  ).json()) as { id: string };
}

// 【補足】アップロード済みファイル ID を入力としてバッチジョブを作成する。エンドポイントは常に /v1/chat/completions。
// `as BatchJob` は型アサーションで、応答 JSON の形を検証せずにその型として扱う（実行時チェックは行わない）。
export async function createBatchJob(
  ep: BatchEndpoint,
  inputFileId: string,
  completionWindow: string,
): Promise<BatchJob> {
  return (await (
    await batchRequest(ep, '/batches', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        input_file_id: inputFileId,
        endpoint: '/v1/chat/completions',
        completion_window: completionWindow,
      }),
    })
  ).json()) as BatchJob;
}

// 【補足】ジョブの現在状態を 1 件取得する（ポーリング用）。
export const getBatchJob = async (ep: BatchEndpoint, id: string) =>
  (await (await batchRequest(ep, `/batches/${id}`)).json()) as BatchJob;

// 【補足】ジョブの取り消しを要求する。取り消しは非同期で即座には確定しないため、batch-workflow.ts の cancelLocked() は
// 返った状態を表示し、確定後に collect で部分的な結果を回収するよう案内する。
export async function cancelBatchJob(
  ep: BatchEndpoint,
  id: string,
): Promise<BatchJob> {
  return (await (
    await batchRequest(ep, `/batches/${id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
  ).json()) as BatchJob;
}

/** Page through the account's recent batches (used to reconcile an
 * ambiguous create: the job may exist even though its id never reached us). */
// アカウントの最近のバッチをページごとに取得する。
// 作成結果が不明なときは ID が届かなくてもジョブは存在し得るので、その照合に使う。
export async function listBatchJobs(
  ep: BatchEndpoint,
  limit = 100,
): Promise<BatchJob[]> {
  const jobs: BatchJob[] = [];
  let after: string | undefined;
  // 【補足】カーソル方式のページング。has_more が false になるか、空ページか、最後の ID が取れなくなるまで
  // `after=<最後のジョブ ID>` を付けて次のページを読む。`for (;;)` は Java と同じ無限ループ。
  for (;;) {
    const query = after ? `?limit=${limit}&after=${after}` : `?limit=${limit}`;
    const page = (await (
      await batchRequest(ep, `/batches${query}`)
    ).json()) as { data?: BatchJob[]; has_more?: boolean };
    jobs.push(...(page.data ?? []));
    if (!page.has_more || page.data === undefined || page.data.length === 0) {
      return jobs;
    }
    after = page.data[page.data.length - 1]?.id;
    if (!after) return jobs;
  }
}

/**
 * Download one remote file to `target`, staging under `.part` and renaming
 * only once the body is fully consumed: a download cut short would otherwise
 * leave a truncated file under the exact name a complete one has — and its
 * last line can still be valid JSON, so nothing about it announces that the
 * paid result is short.
 */
// リモートファイル1つを target にダウンロードする。
// まず .part に書き、本文を最後まで読み切ってから名前を変更する。
// 途中で切れたファイルでも最終行が有効な JSON の場合があり、完成品の名前で残すと課金済みの結果が欠けていることを見分けられない。
export async function downloadRemoteFile(
  ep: BatchEndpoint,
  fileId: string,
  target: string,
): Promise<void> {
  const res = await batchRequest(ep, `/files/${fileId}/content`);
  if (!res.body) throw new Error(`empty response for ${fileId}`);
  // 【補足】fetch の res.body は Web Streams 形式なので Readable.fromWeb() で Node.js のストリームに変換し、
  // pipeline() で書き込みストリームへ流す（バックプレッシャーとエラー伝播を自動処理）。
  // mode: 0o600 は所有者のみ読み書き可能なファイル権限（【推測】結果に機密が含まれうるため）。
  const partial = `${target}.part`;
  try {
    await pipeline(
      Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]),
      fs.createWriteStream(partial, { mode: 0o600 }),
    );
  } catch (error) {
    fs.rmSync(partial, { force: true });
    throw error;
  }
  fs.renameSync(partial, target);
}

/** Deletion is best-effort by contract: callers report failures and move on
 * because the downloaded results are already safe locally. */
// 削除は可能な範囲で行う。
// ダウンロードした結果はローカルに保存済みなので、呼び出し側は失敗を報告して次へ進む。
export async function deleteRemoteFile(
  ep: BatchEndpoint,
  fileId: string,
): Promise<void> {
  await batchRequest(ep, `/files/${fileId}`, { method: 'DELETE' });
}
