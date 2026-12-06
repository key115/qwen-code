/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { format } from 'node:util';
import { buildApiErrorDetails } from '../protocol/provider/qoder-api-error.js';
import { redactServerErrorText } from './serverErrorRedaction.js';

// 【補足】このファイルの役割: serverErrorRedaction.ts の redactServerErrorText() のテスト。
// サーバーのエラー応答本文には API キーやトークンが紛れ込むことがあるため、それらを '[redacted]' に
// 伏字化（redaction）してからエラー情報やログに載せる。protocol/provider/qoder-api-error.ts の
// buildApiErrorDetails() が内部で使い、エラーメタデータ（message / body）を作る。
// describe 名（中国語）の訳: サーバーエラーをメタデータとログの入口で伏字化する。
describe('服务端错误在元数据及日志入口脱敏', () => {
  // 【補足】秘密値を、文字列内・配列・入れ子オブジェクト・JSON 文字列として二重エンコードされた中など、
  // さまざまな位置に埋め込んだ応答本文を用意する。
  const secrets = ['sk-live-1234567890abcdef', 'tk-abc', 'tk-def', 'ak-xyz'];
  const body = JSON.stringify({
    code: 'CREDENTIAL_LEAK',
    message: 'Invalid token sk-live-1234567890abcdef in request',
    details: {
      api_key: secrets[0],
      tokens: secrets.slice(1, 3),
      nested: {
        secret: JSON.stringify({ token: secrets[0], api_key: secrets[3] }),
      },
      encoded: JSON.stringify({ api_key: secrets[3] }),
      rows: [{ password: 'synthetic-password' }],
    },
  });

  // 【補足】テスト名の訳: エラーメタデータとオブジェクトの整形出力に元の資格情報が含まれない。
  // util.format（console.log と同じ整形）でエラーを文字列化しても秘密値が出ないことまで確認する。
  // tokens のような機密キー配下は、配列ごと '[redacted]' に置き換わる。
  it('错误元数据及对象格式化输出不含原凭据', () => {
    const details = buildApiErrorDetails({ statusCode: 400, body });
    expect(details.code).toBe('CREDENTIAL_LEAK');
    const output = format(
      Object.assign(new Error('request failed'), { qoderApiError: details }),
    );
    for (const secret of [...secrets, 'synthetic-password']) {
      expect(details.message).not.toContain(secret);
      expect(details.body).not.toContain(secret);
      expect(output).not.toContain(secret);
    }
    expect(JSON.parse(details.body!).details.tokens).toBe('[redacted]');
  });

  // 【補足】テスト名の訳: 通常の業務 JSON は元の書式を保つ（秘密が無ければ空白も含め一切変更しない）。
  it('普通业务 JSON 保留原始格式', () => {
    const message = ' { "code": 401, "msg": "令牌已过期", "success": false } ';
    expect(redactServerErrorText(message)).toBe(message);
  });

  // 【補足】テスト名の訳: 多重エンコードや過度に深い内容でも資格情報は漏れない。
  // 再帰の深さ上限に達した場合も、秘密を素通しせず伏字化側に倒すことを確認する。
  it('多次编码与过深内容不会泄漏凭据', () => {
    let value = JSON.stringify({ token: 'synthetic-secret' });
    for (let i = 0; i < 3; i++) value = JSON.stringify(value);
    expect(redactServerErrorText(value)).not.toContain('synthetic-secret');
    let nested: unknown = { token: 'synthetic-secret' };
    for (let i = 0; i < 20; i++) nested = { child: nested };
    expect(redactServerErrorText(JSON.stringify(nested))).not.toContain(
      'synthetic-secret',
    );
  });
});
