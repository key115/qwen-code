/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { redactProxyCredentials } from './runtimeFetchOptions.js';
// 【補足】このファイルの役割: OpenAI Responses API の HTTP エラー応答を表す例外クラスを定義する。
// 応答本文（JSON エンベロープ）から error.message/code/type/param やリクエスト ID などを抽出し、
// API キーやプロキシ認証情報を伏せ字（<redacted>）にしたうえで診断用メッセージを組み立てる。
// 生成元: packages/core/src/core/openaiResponsesContentGenerator/responses-pipeline.ts（HTTP 非 2xx 応答時）。
// 判定側: packages/core/src/utils/retry.ts（retryWithBackoff のリトライ可否・待ち時間判定）、
// packages/core/src/core/llm-chat.ts（instanceof でエラー種別を判定）。

// 【補足】Error を継承した独自例外。Java の `class X extends RuntimeException` に相当する。
// readonly フィールドは Java の final フィールドに近い（再代入不可）。
// `?:` の付いたフィールドはオプショナル（undefined になり得る）。
export class ResponsesHttpError extends Error {
  readonly headers: Headers;
  readonly requestId?: string;
  readonly code?: string;
  readonly type?: string;
  readonly param?: string;
  readonly error?: Record<string, string>;

  // 【補足】引数:
  // - status: HTTP ステータスコード。`readonly status` とコンストラクタ引数に修飾子を付けると、
  //   同名の readonly フィールドが自動で宣言・代入される（TypeScript のパラメータプロパティ）。
  // - body: 応答本文（生の文字列）
  // - responseHeaders: 応答ヘッダー。`Pick<Headers, 'get'>` は「get メソッドだけを持つ型」で、
  //   本物の Headers でなくてもテスト用のスタブを渡せる。
  // - secrets: メッセージ中から伏せ字にすべき秘密値（API キー、Authorization ヘッダーなど）
  constructor(
    readonly status: number,
    body: string,
    responseHeaders?: Pick<Headers, 'get'>,
    secrets: ReadonlyArray<string | undefined> = [],
  ) {
    // 【補足】文字列からプロキシ URL の認証情報と、渡された秘密値をすべて '<redacted>' に置換する。
    // split(secret).join(...) は「全出現箇所の置換」をする定番の書き方（正規表現エスケープが不要）。
    const sanitize = (value: string): string => {
      let text = redactProxyCredentials(value);
      for (const secret of secrets) {
        if (secret) text = text.split(secret).join('<redacted>');
      }
      return text;
    };
    // 【補足】リトライ判定に必要なヘッダーだけを新しい Headers に（伏せ字処理して）コピーする。
    // retry-after / retry-after-ms は待ち時間、x-should-retry はサーバーからのリトライ可否指示。
    const headers = new Headers();
    for (const name of [
      'x-request-id',
      'retry-after',
      'retry-after-ms',
      'x-should-retry',
    ]) {
      const value = responseHeaders?.get(name);
      if (value) headers.set(name, sanitize(value));
    }
    // 【補足】本文を JSON として解釈できれば、そのオブジェクトをエンベロープとして使う。
    let envelope: Record<string, unknown> | undefined;
    try {
      envelope = record(JSON.parse(body));
    } catch {
      // Non-JSON errors retain the existing bounded excerpt. （JSON でないエラーは従来どおり、長さを制限した本文の抜粋をそのまま使う）
    }
    // 【補足】エラー詳細の場所は 2 通りに対応する:
    // 1. 標準形式: { error: { message, code, ... } }
    // 2. ゲートウェイ経由の形式: { routify_response: { error_detail: { error: {...} }, request_id, trace_id, model_name } }
    // 【推測】routify_response はプロバイダー側の API ゲートウェイが包む独自エンベロープ。
    const gateway = record(envelope?.['routify_response']);
    const upstream =
      record(envelope?.['error']) ??
      record(record(gateway?.['error_detail'])?.['error']);
    // 【補足】message/code/type/param のうち文字列または数値のものだけを、伏せ字処理して文字列で保持する。
    const error: Record<string, string> = {};
    for (const name of ['message', 'code', 'type', 'param']) {
      const value = upstream?.[name];
      if (typeof value === 'string' || typeof value === 'number') {
        error[name] = sanitize(String(value));
      }
    }
    // 【補足】リクエスト ID はヘッダー x-request-id を優先し、無ければゲートウェイ本文の request_id を使う。
    // `!`（非 null アサーション）は「ここでは null/undefined ではない」とコンパイラに伝える構文。
    const requestId =
      headers.get('x-request-id') ??
      (string(gateway?.['request_id'])
        ? sanitize(String(gateway!['request_id']))
        : undefined);
    // 【補足】`...(cond ? { key } : {})` は、条件を満たすときだけキーをオブジェクトに含める定番の書き方。
    const diagnostic = {
      ...(Object.keys(error).length ? { error } : {}),
      ...(requestId ? { request_id: requestId } : {}),
      ...(string(gateway?.['trace_id'])
        ? { trace_id: sanitize(String(gateway!['trace_id'])) }
        : {}),
      ...(string(gateway?.['model_name'])
        ? { model_name: sanitize(String(gateway!['model_name'])) }
        : {}),
    };
    // 【補足】構造化されたエラーが取れた場合は診断 JSON を、取れなかった場合は本文先頭 500 文字を
    // エラーメッセージに使う。後者の場合のみ request_id を末尾に追記する。
    // TypeScript では super() 呼び出しより前に this を使えないため、メッセージ組み立てを先に済ませている。
    const excerpt = Object.keys(error).length
      ? JSON.stringify(diagnostic)
      : sanitize(body).substring(0, 500);
    super(
      `Responses API error ${status}: ${excerpt}` +
        (!Object.keys(error).length && requestId
          ? ` (request_id: ${requestId})`
          : ''),
    );
    this.name = 'ResponsesHttpError';
    this.headers = headers;
    this.requestId = requestId;
    this.error = Object.keys(error).length ? error : undefined;
    this.code = error['code'];
    this.type = error['type'];
    this.param = error['param'];
  }

  // 【補足】このエラーをリトライすべきかを返す。判定順:
  // 1. サーバーが x-should-retry ヘッダーで true/false を明示していればそれに従う
  // 2. 408（タイムアウト）、409（競合）、429（レート制限）、5xx はリトライ対象
  // 3. 設定で追加指定されたステータスコード（extraRetryErrorCodes）もリトライ対象
  // 呼び出し元: packages/core/src/utils/retry.ts のリトライ判定。
  shouldRetry(extraRetryErrorCodes?: readonly number[]): boolean {
    const directive = this.headers.get('x-should-retry');
    if (directive === 'true') return true;
    if (directive === 'false') return false;
    return (
      this.status === 408 ||
      this.status === 409 ||
      this.status === 429 ||
      (this.status >= 500 && this.status < 600) ||
      (extraRetryErrorCodes?.includes(this.status) ?? false)
    );
  }
}

// 【補足】値が「配列でないプレーンなオブジェクト」ならそのまま返し、それ以外は undefined を返す小さなヘルパー。
// unknown 型の JSON 値を安全に辿るために使う。
function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

// 【補足】値が空でない文字列ならそれを返し、それ以外は undefined を返すヘルパー。
function string(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}
