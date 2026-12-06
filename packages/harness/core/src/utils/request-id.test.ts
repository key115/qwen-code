/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { REQUEST_ID_HEADER, resolveClientRequestId } from './request-id.js';

// 【補足】このファイルの役割: request-id.ts の resolveClientRequestId() のテスト。
// この関数は API リクエスト前に呼ばれ、宛先が "openapi" 系（endpointType が 'openapi'、
// またはホスト名に 'openapi' を含む）の場合だけ X-Request-ID ヘッダーを付与・正規化する
// （ヘッダー名は大文字小文字を統一し、値は大文字化）。それ以外の宛先ではヘッダーを触らない。
// サーバー側ログとクライアント側ログを同じ ID で突き合わせるための仕組み。
// index.ts から公開されており、パッケージ外の呼び出し元から使われる。
describe('resolveClientRequestId', () => {
  // 【補足】呼び出し元が渡した requestId は大文字化され、headers オブジェクトにも直接書き込まれる（引数を破壊的に変更）。
  it('uppercases and injects X-Request-ID for openapi endpoint types', () => {
    const headers: Record<string, string> = {};

    const requestId = resolveClientRequestId({
      endpointType: 'openapi',
      url: 'https://api.example.com/api/v1/test',
      requestId: 'client-request-123',
      headers,
    });

    expect(requestId).toBe('CLIENT-REQUEST-123');
    expect(headers[REQUEST_ID_HEADER]).toBe('CLIENT-REQUEST-123');
  });

  // 【補足】endpointType が openapi でなくてもホスト名で判定される。requestId 未指定なら
  // 大文字の UUID が自動生成される（正規表現で UUID 形式を確認）。
  it('injects X-Request-ID for non-openapi endpoint types sent to openapi hosts', () => {
    const headers: Record<string, string> = {};

    const requestId = resolveClientRequestId({
      endpointType: 'unmanaged',
      url: 'https://test-openapi.example.com/api/v1/remote/environments',
      headers,
    });

    expect(requestId).toMatch(
      /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/,
    );
    expect(headers[REQUEST_ID_HEADER]).toBe(requestId);
  });

  // 【補足】既に小文字の 'x-request-id' がある場合、その値を引き継いで正式名 'X-Request-ID' に
  // 付け替え、古いキーは削除する（同じヘッダーが二重送信されるのを防ぐ）。
  it('canonicalizes an existing x-request-id header on openapi requests', () => {
    const headers: Record<string, string> = {
      'x-request-id': 'existing-request-id',
    };

    const requestId = resolveClientRequestId({
      endpointType: 'openapi',
      url: 'https://openapi.example.com/api/v1/test',
      headers,
    });

    expect(requestId).toBe('EXISTING-REQUEST-ID');
    expect(headers[REQUEST_ID_HEADER]).toBe('EXISTING-REQUEST-ID');
    expect(headers).not.toHaveProperty('x-request-id');
  });

  // 【補足】openapi 以外の宛先では requestId をそのまま（大文字化せず）返し、ヘッダーも追加しない。
  it('does not inject headers for non-openapi requests', () => {
    const headers: Record<string, string> = {};

    const requestId = resolveClientRequestId({
      endpointType: 'center',
      url: 'https://center.example.com/api/v1/test',
      requestId: 'center-request-id',
      headers,
    });

    expect(requestId).toBe('center-request-id');
    expect(headers).not.toHaveProperty(REQUEST_ID_HEADER);
  });
});
