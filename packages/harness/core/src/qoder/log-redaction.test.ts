/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デバッグログに出す文字列から秘密情報を伏せ字にする
// redactTextForDebug（./log-redaction.ts）のテスト。
// provider/impl/customModelProviderConfigLog.ts や sessionModelSelector.ts がエラーメッセージ等を
// ログ出力する前にこの関数を通す。これが無いとトークンやマシン識別子がログファイルに残ってしまう。
import { describe, expect, it } from 'vitest';

import { redactTextForDebug } from './log-redaction.js';

describe('qoder log redaction', () => {
  // 【補足】JSON 内の機密フィールド（access_token、machineCode）と "Bearer <token>" 形式の値が
  // [redacted] に置換され、機密でない message はそのまま残ることを確認する。
  // 元の値（abc / xyz / token-123）が結果に一切含まれないことも併せて検証している。
  it('redacts bearer tokens and sensitive JSON fields', () => {
    const redacted = redactTextForDebug(
      '{"access_token":"abc","message":"bad","machineCode":"xyz"} Bearer token-123',
    );

    expect(redacted).toContain('"access_token":"[redacted]"');
    expect(redacted).toContain('"machineCode":"[redacted]"');
    expect(redacted).toContain('Bearer [redacted]');
    expect(redacted).toContain('"message":"bad"');
    expect(redacted).not.toContain('abc');
    expect(redacted).not.toContain('xyz');
    expect(redacted).not.toContain('token-123');
  });
});
