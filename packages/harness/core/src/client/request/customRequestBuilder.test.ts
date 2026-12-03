/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  CustomRequest,
  type CreateCustomRequestOptions,
} from './customRequest.js';
import { CustomRequestBuilder } from './customRequestBuilder.js';

// 【補足】このファイルの役割: customRequestBuilder.ts の CustomRequestBuilder（CustomRequest をメソッドチェーンで組み立てる
// Builder パターンのクラス。inferenceSse.ts などが使う）の単体テスト。
// 既定値・必須項目の検証・HTTP メソッド設定・コンストラクター直接生成との一致・ヘッダーの大文字小文字の扱い・
// 生成物同士が状態を共有しないこと（防御的コピー）を確認する。テスト名は中国語なので各テストの直前に日本語で意味を補う。
//
// 【補足】url はクエリ文字列付きの完全 URL。クエリまで含めて加工されずに保持されるかを見るための値。
const url = 'https://provider.test/v1/messages?beta=1';

describe('CustomRequestBuilder', () => {
  // 【補足】テスト名の意味:「既定では GET・非ストリーミングのリクエストを作り、完全 URL はそのまま保持する」。
  // origin（スキーム+ホスト）は URL から導出され、ヘッダーは空、その他の任意項目は未設定になる。
  it('默认构建 GET 非流式请求，完整 URL 原样保留', () => {
    const request = CustomRequestBuilder.builder().url(url).build();

    expect(request).toBeInstanceOf(CustomRequest);
    expect(request.url).toBe(url);
    expect(request.origin).toBe('https://provider.test');
    expect(request.protocol).toBe('http');
    expect(request.method).toBe('GET');
    expect(request.headers).toEqual({});
    expect(request.streamResponse).toBe(false);
    expect(request.body).toBeUndefined();
    expect(request.signal).toBeUndefined();
    expect(request.proxy).toBeUndefined();
    expect(request.ip).toBeUndefined();
  });

  // 【補足】テスト名の意味:「URL が無ければ構築を拒否する」。未指定・空文字のどちらも、クラス名を含むエラーになる。
  it('缺少 URL 时拒绝构建', () => {
    expect(() => CustomRequestBuilder.builder().build()).toThrow(
      'CustomRequestBuilder',
    );
    expect(() => CustomRequestBuilder.builder().url('').build()).toThrow(
      'CustomRequestBuilder',
    );
  });

  // 【補足】テスト名の意味:「<メソッド名> は HTTP メソッドを設定し、完全 URL も受け取れる」。
  // `builder()[verb](url)` はメソッド名を文字列で指定して呼ぶ書き方（Java のリフレクションに近いが、型安全に検査される）。
  // `as const` によって verb が 'get' | 'post' | ... のリテラル型になり、存在するメソッド名であることが保証される。
  it.each([
    ['get', 'GET'],
    ['post', 'POST'],
    ['put', 'PUT'],
    ['delete', 'DELETE'],
    ['patch', 'PATCH'],
  ] as const)('%s 设置 HTTP 方法并接受完整 URL', (verb, method) => {
    const request = CustomRequestBuilder.builder()[verb](url).build();
    expect(request.url).toBe(url);
    expect(request.method).toBe(method);
  });

  // 【補足】テスト名の意味:「URL を渡さずにメソッド（post() 等）を呼んだ場合は、設定済みの URL を保持する」。
  it('不传 URL 的方法调用保留已配置的 URL', () => {
    const request = CustomRequestBuilder.builder().url(url).post().build();
    expect(request.url).toBe(url);
    expect(request.method).toBe('POST');
  });

  // 【補足】テスト名の意味:「チェーンで指定したオプションは、CreateCustomRequestOptions で直接構築した結果と一致する」。
  // 同じ設定を 2 通りで作り、options に含まれる全フィールドを 1 つずつ比較する（ビルダーが値を落としたり変えたりしないことの確認）。
  // timeout(200) が requestTimeoutMs、stream() が streamResponse: true に対応する。signal と body は同一参照であることも確認する。
  it('链式选项与 CreateCustomRequestOptions 的直接构造结果一致', () => {
    const signal = new AbortController().signal;
    const options: CreateCustomRequestOptions = {
      url,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"model":"test"}',
      signal,
      proxy: 'http://proxy.test:8080',
      connectTimeoutMs: 0,
      responseHeadersTimeoutMs: 100,
      requestTimeoutMs: 200,
      bodyIdleTimeoutMs: 300,
      streamResponse: true,
    };
    const built = CustomRequestBuilder.builder()
      .url(url)
      .method(options.method)
      .headers(options.headers)
      .body(options.body!)
      .signal(signal)
      .proxy(options.proxy!)
      .connectTimeout(0)
      .responseHeadersTimeout(100)
      .timeout(200)
      .bodyIdleTimeout(300)
      .stream()
      .build();
    const direct = new CustomRequest(options);

    for (const field of Object.keys(options) as Array<
      keyof CreateCustomRequestOptions
    >) {
      expect(built[field]).toEqual(direct[field]);
    }
    expect(built.signal).toBe(signal);
    expect(built.body).toBe(options.body);
  });

  // 【補足】テスト名の意味:「単一・一括どちらのヘッダー設定も、大文字小文字を区別しない規則で上書きする」。
  // HTTP ヘッダー名は大文字小文字を区別しないため、Authorization / authorization / AUTHORIZATION は同じヘッダーとして扱い、
  // 最後に設定した値（とその表記）だけが残る。重複して送ると認証情報が二重になる等の不具合につながる。
  it('单个和批量标头设置均按大小写不敏感规则覆盖', () => {
    const request = CustomRequestBuilder.builder()
      .url(url)
      .headers({ Authorization: 'first', 'x-request-id': 'id' })
      .header('authorization', 'second')
      .headers({ AUTHORIZATION: 'third' })
      .build();

    expect(request.headers).toEqual({
      AUTHORIZATION: 'third',
      'x-request-id': 'id',
    });
  });

  // 【補足】テスト名の意味:「入力したヘッダーオブジェクト・Builder・各回に構築したリクエストは互いに影響しない」。
  // JavaScript のオブジェクトは参照渡しなので、コピーせずに保持すると呼び出し元や別リクエストの変更が伝染する。
  // 呼び出し元の headers を後から変更・Builder を変更・構築済みリクエストを変更しても、それぞれ独立していることを確認する。
  it('输入标头、Builder 和各次构建的请求互不影响', () => {
    const headers = { 'x-request-id': 'original' };
    const builder = CustomRequestBuilder.builder().url(url).headers(headers);
    const first = builder.build();
    headers['x-request-id'] = 'caller';
    builder.header('x-request-id', 'builder');
    const second = builder.build();
    first.setHeader('x-request-id', 'request');
    first.setProxy('http://proxy.test:8080');

    expect(first.headers['x-request-id']).toBe('request');
    expect(second.headers['x-request-id']).toBe('builder');
    expect(builder.build().headers['x-request-id']).toBe('builder');
    expect(headers['x-request-id']).toBe('caller');
    expect(second.proxy).toBeUndefined();
  });

  // 【補足】テスト名の意味:「呼び出し側の中断シグナル（AbortSignal）を後から解除できる」（signal(undefined) で未設定に戻る）。
  it('可以清除调用方取消信号', () => {
    const request = CustomRequestBuilder.builder()
      .url(url)
      .signal(new AbortController().signal)
      .signal(undefined)
      .build();

    expect(request.signal).toBeUndefined();
  });
});
