/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { WorkspaceGenerationClosedError } from '../workspace-registry.js';
import { installFinalErrorHandler } from './error-handlers.js';

// 【補足】このファイルの役割: ./error-handlers.ts の installFinalErrorHandler()
// （packages/cli/src/serve/server.ts が全ルート登録の最後に呼ぶキャッチオールのエラーハンドラー）の単体テスト。
// 本物の Express アプリを組み立て、supertest でメモリ上の HTTP リクエストを送り、
// エラーの種類ごとに「どのステータス・どのボディに変換されるか」を確認する。

describe('installFinalErrorHandler', () => {
  // 【補足】URIError でも status/statusCode=400 の印が付いていない（＝ルート decode 由来ではない）
  // ものは、汎用の 500 として扱われ、内部メッセージ 'unmarked' はクライアントに漏れないことを確認する。
  it('returns 500 for an unmarked URIError', async () => {
    const app = express();
    app.get('/error', () => {
      throw new URIError('unmarked');
    });
    installFinalErrorHandler(app);

    const res = await request(app).get('/error');

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Internal server error' });
  });

  // 【補足】`%ZZ` は不正なパーセントエンコーディング。Express がルートパラメータ :workspace を
  // decode する際に status=400 付きの URIError を投げるので、500 ではなく 400 invalid_request になることを確認する。
  it('returns 400 invalid_request for malformed route parameter encoding', async () => {
    const app = express();
    app.get('/workspaces/:workspace/acp', (_req, res) => res.sendStatus(204));
    installFinalErrorHandler(app);

    const res = await request(app).get('/workspaces/%ZZ/acp');

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: 'Malformed URL encoding',
      code: 'invalid_request',
    });
  });

  // 【補足】ワークスペースランタイムの世代（generation）が閉じた（再起動・削除中など）ときの
  // WorkspaceGenerationClosedError は、sendGenerationClosedError() 経由で Retry-After: 1 付きの 503
  // （workspace_runtime_unavailable）になる。クライアントが少し待って再試行できる一時的な失敗として扱う意図。
  it('returns a retryable 503 when a workspace generation closes', async () => {
    const app = express();
    app.get('/error', () => {
      throw new WorkspaceGenerationClosedError();
    });
    installFinalErrorHandler(app);

    const res = await request(app).get('/error');

    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('1');
    expect(res.body).toEqual({
      error: 'Workspace runtime is not active.',
      code: 'workspace_runtime_unavailable',
    });
  });
});
