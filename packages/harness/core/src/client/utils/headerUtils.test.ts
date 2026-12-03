/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { setHeaderIfMissing } from './headerUtils.js';

// 【補足】このファイルの役割: headerUtils.ts の setHeaderIfMissing() の単体テスト。
// この関数は request/customRequestBuilder.ts などで「呼び出し元が既にヘッダーを指定していれば
// 上書きしない」ために使われる。HTTP ヘッダー名は大文字小文字を区別しない（case-insensitive）ため、
// 「表記ゆれした同名ヘッダーを重複追加しない」ことが重要な仕様になる。

describe('setHeaderIfMissing', () => {
  // 【補足】ヘッダーが無ければ、指定した名前と値でそのまま追加されることを確認する基本ケース。
  it('writes a missing header', () => {
    const headers: Record<string, string> = {};
    setHeaderIfMissing(headers, 'X-Client-Version', 'dev');
    expect(headers).toEqual({ 'X-Client-Version': 'dev' });
  });

  // 【補足】小文字の 'x-client-version' が既にある状態で 'X-Client-Version' を指定しても、
  // 既存値が保持され新しいキーが増えないことを確認する。これが壊れると同じヘッダーが
  // 2 つ送られ、サーバー側でどちらが採用されるか不定になる。
  it('preserves an existing header regardless of its casing', () => {
    const headers = { 'x-client-version': 'caller-value' };
    setHeaderIfMissing(headers, 'X-Client-Version', 'dev');
    expect(headers).toEqual({ 'x-client-version': 'caller-value' });
  });
});
