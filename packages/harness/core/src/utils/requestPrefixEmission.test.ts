/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ENV_EXPOSE_REQUEST_PREFIX_DIAGNOSTICS,
  emitModelRequestPrefix,
} from './diagnosticInterceptors.js';
import { sessionLogger } from './sessionLogger.js';

// 【補足】このファイルの役割: diagnosticInterceptors.ts の emitModelRequestPrefix() のテスト。
// core/model-request-execution.ts がモデル呼び出しのたびにこれを呼び、環境変数
// ENV_EXPOSE_REQUEST_PREFIX_DIAGNOSTICS が '1' のときだけ、プロンプトの指紋
// （requestPrefixFacts）を sessionLogger に 'model.request.prefix' イベントとして記録する。
// sessionLogger はモックにして、記録内容と「記録失敗が推論処理に波及しないこと」を検証する。

// Core setup imports diagnostics transitively before this file's mocks.
// （訳）core のテストセットアップが、このファイルのモックより先に diagnostics を間接的に import してしまう。
// 【補足】そのため vi.hoisted（モック定義より前に実行される）でモジュールキャッシュをリセットし、
// 以降の import が下の vi.mock 版 sessionLogger を使うようにしている。
vi.hoisted(() => vi.resetModules());
vi.mock('./sessionLogger.js', () => ({
  sessionLogger: { event: vi.fn() },
  normalizeDiagnosticValue: vi.fn(),
  summarizeDiagnosticText: vi.fn(),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.mocked(sessionLogger.event).mockReset();
});

describe('request prefix emission', () => {
  const input = {
    sessionId: 'session-id',
    requestId: 'request-id',
    prompt: {
      messages: [{ role: 'user' as const, content: 'private-prompt' }],
    },
  };

  // 【補足】環境変数が '0' なら記録しない（明示的なオプトインが必要）。'1' なら
  // セッション ID・リクエスト ID 付きで記録し、プロンプト本文は含めない。
  it('requires explicit opt-in and logs only fingerprints with request identity', () => {
    vi.stubEnv(ENV_EXPOSE_REQUEST_PREFIX_DIAGNOSTICS, '0');
    emitModelRequestPrefix(input);
    expect(sessionLogger.event).not.toHaveBeenCalled();
    vi.stubEnv(ENV_EXPOSE_REQUEST_PREFIX_DIAGNOSTICS, '1');
    emitModelRequestPrefix(input);
    expect(sessionLogger.event).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'model.request.prefix',
        ids: { session_id: 'session-id', request_id: 'request-id' },
      }),
    );
    expect(
      JSON.stringify(vi.mocked(sessionLogger.event).mock.calls),
    ).not.toContain('private-prompt');
  });

  // 【補足】ログ書き込みが例外を投げても emitModelRequestPrefix は例外を外へ出さない
  // （診断のせいで LLM 推論が失敗しては本末転倒なため）。
  it('does not propagate diagnostic failures into inference', () => {
    vi.stubEnv(ENV_EXPOSE_REQUEST_PREFIX_DIAGNOSTICS, '1');
    vi.mocked(sessionLogger.event).mockImplementation(() => {
      throw new Error('write failed');
    });
    expect(() => emitModelRequestPrefix(input)).not.toThrow();
  });
});
