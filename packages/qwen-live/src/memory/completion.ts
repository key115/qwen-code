/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 記憶機能が使う OpenAI 互換 chat/completions への最小限の HTTP クライアント。
// - 呼び出し元: memory/updater.ts の UpdaterClient（セッション終了後の記憶統合）と
//   memory/observer.ts の ObserverClient（画面観察）。
// - ストリーミングは使わず、レスポンス JSON の choices[0].message.content だけを返す。

import type { MemoryConnection } from './config.js';

// 【補足】updater/observer 個別の接続先を決める。baseUrl が未設定なら共有接続（Realtime から導出した
// エンドポイントと API キー）をそのまま使う。baseUrl があれば、apiKeyEnv で指定された環境変数の値を
// API キーにし、apiKeyEnv も無ければ共有の API キーを流用する。
export function resolveCompletionConnection(
  shared: MemoryConnection,
  settings: { baseUrl: string; apiKeyEnv: string },
): MemoryConnection {
  if (!settings.baseUrl) return shared;
  const apiKey = settings.apiKeyEnv
    ? process.env[settings.apiKeyEnv]
    : shared.apiKey;
  return { baseUrl: settings.baseUrl, ...(apiKey ? { apiKey } : {}) };
}

// 【補足】HTTP エラー（status あり）またはレスポンス形式不正（status なし）を表す例外。
export class MemoryCompletionError extends Error {
  constructor(readonly status?: number) {
    super(
      status
        ? `Memory completion HTTP ${status}`
        : 'Invalid memory completion response',
    );
    this.name = 'MemoryCompletionError';
  }
}

// 【補足】ログ用に例外から安全な情報（例外名と HTTP ステータス）だけを取り出す。
// メッセージ本文は API の応答内容を含みうるため記録しない。
export function completionFailureDetails(
  error: unknown,
): Record<string, unknown> {
  return {
    kind: error instanceof Error ? error.name : 'unknown',
    ...(error instanceof MemoryCompletionError && error.status !== undefined
      ? { status: error.status }
      : {}),
  };
}

// 【補足】chat/completions を 1 回呼び出してアシスタントの本文を返す。処理の流れ:
// 1. タイムアウト用の AbortSignal.timeout() と呼び出し元の signal を AbortSignal.any() で合成する
//    （どちらかが中断されれば fetch が中断される）。
// 2. 最大 2 回試行する。1 回目でネットワーク例外、または 429/5xx の場合のみ、中断されていなければ再試行。
//    エラー応答の body は cancel() して接続を解放する。
// 3. body をチャンク単位で読み、合計 1MiB を超えたら打ち切って例外（巨大応答によるメモリ圧迫を防ぐ）。
// 4. JSON を解析し choices[0].message.content が文字列ならそれを、無ければ空文字を返す。
// fetcher 引数はテストでモックの fetch を差し込むための注入点。
export async function complete(
  connection: MemoryConnection,
  body: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<string> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response: Response | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      response = await fetcher(
        `${connection.baseUrl.replace(/\/$/u, '')}/chat/completions`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(connection.apiKey
              ? { Authorization: `Bearer ${connection.apiKey}` }
              : {}),
          },
          body: JSON.stringify(body),
          signal: combined,
        },
      );
    } catch (error) {
      if (attempt === 0 && !combined.aborted) continue;
      throw error;
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (
        attempt === 0 &&
        (response.status === 429 || response.status >= 500) &&
        !combined.aborted
      )
        continue;
      throw new MemoryCompletionError(response.status);
    }
    break;
  }
  if (!response?.body) throw new MemoryCompletionError();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const item = await reader.read();
    if (item.done) break;
    size += item.value.byteLength;
    if (size > 1_048_576) {
      await reader.cancel();
      throw new MemoryCompletionError();
    }
    chunks.push(item.value);
  }
  const decoded = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  if (!isRecord(decoded) || !Array.isArray(decoded['choices']))
    throw new MemoryCompletionError();
  const first: unknown = decoded['choices'][0];
  const message = isRecord(first) ? first['message'] : undefined;
  return isRecord(message) && typeof message['content'] === 'string'
    ? message['content']
    : '';
}

// 【補足】型ガード（戻り値型 `value is ...`）: true を返すと呼び出し側で value が
// Record<string, unknown>（プレーンなオブジェクト）として扱える。配列と null を除外している。
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
