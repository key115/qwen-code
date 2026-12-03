/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  applyAuthentication,
  readBoundedBody,
  type FetchLike,
} from './request-engine.js';
import { isValidMemoryContent } from './write-profile.js';
import type {
  RememberProvider,
  RememberResult,
  WriteDialectV1,
  WriteRuntimeConfiguration,
} from './types.js';

// 【補足】このファイルの役割: 書き込みダイアレクトに従って記憶作成リクエストを 1 回だけ送り、
// 応答を RememberResult（stored / accepted / failed / unknown）に分類する。
// write-main.ts で生成され、write-mcp.ts の context_remember から呼ばれる。
// 重要な方針: 「送信前の失敗」は failed、「送信後に結果が確定できない」ものはすべて unknown。
// 書き込みは非冪等なので、少しでも保存された可能性があれば unknown にして自動リトライさせない。

// 【補足】書き込み関数を作って返す。返された関数の手順:
//   1. 送信前の準備（内容の検証、キャンセル確認、URL・ヘッダー・本文の組み立て）。ここでの失敗は failed
//   2. 本文は { messages: [{ role: 'user', content }], infer: false, user_id / agent_id / app_id }。
//      infer: false は Mem0 側の LLM による要約・抽出をさせず、承認された文言をそのまま保存する指定
//   3. 呼び出し元の signal と設定の timeoutMs を合成した中断シグナルで送信（リダイレクトは追従しない）
//   4. 2xx 以外・本文の読み込み失敗・JSON 不正は unknown（サーバー側で保存済みの可能性がある）
//   5. parseRememberResponse() で応答を分類
export function createWriteRequestEngine(
  runtime: WriteRuntimeConfiguration,
  fetcher: FetchLike = fetch,
): RememberProvider {
  return async ({ content, signal }) => {
    let url: URL;
    let init: RequestInit;
    try {
      if (!isValidMemoryContent(content) || signal.aborted)
        return { status: 'failed' };
      url = new URL(runtime.instance.endpoint.origin);
      url.pathname = `${runtime.instance.endpoint.basePath.replace(/\/$/u, '')}${runtime.dialect.create.path}`;
      const headers = new Headers({
        accept: 'application/json',
        'content-type': 'application/json',
      });
      applyAuthentication(headers, runtime);
      const body: Record<string, unknown> = {
        messages: [{ role: 'user', content }],
        infer: false,
      };
      const scope = runtime.instance.scope;
      if (scope.userId !== undefined) body['user_id'] = scope.userId;
      if (scope.agentId !== undefined) body['agent_id'] = scope.agentId;
      if (scope.appId !== undefined) body['app_id'] = scope.appId;
      init = {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        redirect: 'manual',
        signal: AbortSignal.any([
          signal,
          AbortSignal.timeout(runtime.instance.timeoutMs),
        ]),
      };
    } catch {
      return { status: 'failed' };
    }

    try {
      const response = await fetcher(url, init);
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return { status: 'unknown' };
      }
      const value: unknown = JSON.parse(await readBoundedBody(response));
      return parseRememberResponse(value, runtime.dialect);
    } catch {
      return { status: 'unknown' };
    }
  };
}

// 【補足】書き込み応答を分類する。手順:
//   1. 応答がオブジェクトなら、まず全体レベルのフィールドを確認:
//      - error / errors がある、または event が 'ADD' 以外 → unknown
//      - event_id があるのに識別子として不正 → unknown
//      - status が PENDING → completion が 'records-or-event' で event_id があれば accepted、なければ unknown
//      - status が SUCCEEDED 以外の値 → unknown
//      - status が SUCCEEDED で results が無く event_id がある（records-or-event のとき） → accepted
//   2. collection 設定に従ってレコード配列を取り出す（root-array / root-object / results）
//   3. レコードがちょうど 1 件でなければ unknown（0 件や複数件は「1 件追加した」と確認できない）
//   4. そのレコードにエラーや SUCCEEDED 以外の status、ADD 以外の event があれば unknown
//   5. idField の値が妥当な識別子なら stored（memoryId 付き）、そうでなければ unknown
// 例: { "results": [{ "id": "abc-123", "event": "ADD" }] } → { status: 'stored', memoryId: 'abc-123' }
function parseRememberResponse(
  value: unknown,
  dialect: WriteDialectV1,
): RememberResult {
  if (isRecord(value)) {
    if (
      hasError(value) ||
      (value['event'] !== undefined && value['event'] !== 'ADD')
    ) {
      return { status: 'unknown' };
    }
    const status = value['status'];
    const operationId = value['event_id'];
    if (operationId !== undefined && !isIdentifier(operationId))
      return { status: 'unknown' };
    if (status === 'PENDING') {
      return dialect.response.completion === 'records-or-event' &&
        isIdentifier(operationId)
        ? { status: 'accepted', providerOperationId: operationId }
        : { status: 'unknown' };
    }
    if (status !== undefined && status !== 'SUCCEEDED')
      return { status: 'unknown' };
    if (
      status === 'SUCCEEDED' &&
      dialect.response.completion === 'records-or-event' &&
      value['results'] === undefined &&
      isIdentifier(operationId)
    )
      return { status: 'accepted', providerOperationId: operationId };
  }

  const collection =
    dialect.response.collection === 'root-array'
      ? value
      : dialect.response.collection === 'root-object'
        ? [value]
        : isRecord(value)
          ? value['results']
          : undefined;
  if (!Array.isArray(collection) || collection.length !== 1)
    return { status: 'unknown' };
  const record: unknown = collection[0];
  if (!isRecord(record) || hasError(record)) return { status: 'unknown' };
  if (
    (record['status'] !== undefined && record['status'] !== 'SUCCEEDED') ||
    (record['event'] !== undefined && record['event'] !== 'ADD')
  )
    return { status: 'unknown' };
  const id = record[dialect.response.idField];
  return isIdentifier(id)
    ? { status: 'stored', memoryId: id }
    : { status: 'unknown' };
}

// 【補足】ID として妥当か: 1〜256 文字の ASCII 英数字・ドット・アンダースコア・コロン・ハイフン。
// 削除ツールの ID 制約（delete-profile.ts の isMemoryId()）とほぼ同じで、保存した ID をそのまま削除に使える。
function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,256}$/.test(value);
}

// 【補足】error / errors フィールドが null 以外の値を持っていればエラー応答とみなす。
function hasError(value: Record<string, unknown>): boolean {
  return ['error', 'errors'].some(
    (key) => value[key] !== undefined && value[key] !== null,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
