/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: workspace-generation.ts の `POST /workspace/generate`
// （プロンプトを受け取り、ACP ブリッジ経由で LLM 生成した結果を SSE でストリーミング返却する
// ルート）の単体テスト。ブリッジの generateWorkspaceContent を非同期ジェネレーター
// （`async *`: yield で値を順に返す非同期関数。Java の Iterator を非同期にしたもの）で差し替え、
// SSE の形式（`event: <type>\ndata: <JSON>`）、未対応時の 501、生成失敗時の error イベント、
// 不正プロンプトの 400 を検証する。本体の呼び出し元は packages/cli/src/serve/server.ts。
import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { AcpSessionBridge } from './acp-session-bridge.js';
import { createMutationGate } from './auth.js';
import { mountWorkspaceGenerationRoutes } from './workspace-generation.js';

// 【補足】トークン設定済み扱い（tokenConfigured: true）の変更系ゲートは素通しになるので、
// 認証を気にせずルートの挙動だけを検証できる。
function buildApp(bridge: AcpSessionBridge) {
  const app = express();
  app.use(express.json());
  mountWorkspaceGenerationRoutes(app, {
    bridge,
    mutate: createMutationGate({ tokenConfigured: true, requireAuth: false }),
    parseClientId: () => undefined,
    safeBody: (req) => req.body as Record<string, unknown>,
  });
  return app;
}

describe('workspace generation route', () => {
  // 【補足】started → delta → done のイベントが、セッションの SSE と同じ封筒（envelope）形式
  // （v:1 を付けた JSON）で順に流れること、接続直後にコメント行 `: connected` が送られることを検証する。
  it('streams the session-compatible generation envelope', async () => {
    const bridge = {
      async *generateWorkspaceContent() {
        yield {
          type: 'started',
          requestId: 'request-1',
          model: 'qwen-plus',
          modelSource: 'fast',
        };
        yield {
          type: 'delta',
          requestId: 'request-1',
          seq: 0,
          text: 'hello',
        };
        yield {
          type: 'done',
          requestId: 'request-1',
          model: 'qwen-plus',
          modelSource: 'fast',
          inputTokens: 2,
          outputTokens: 1,
        };
      },
    } as unknown as AcpSessionBridge;

    const res = await request(buildApp(bridge))
      .post('/workspace/generate')
      .send({ prompt: 'Say hello' });

    expect(res.status).toBe(200);
    expect(res.type).toBe('text/event-stream');
    expect(res.text).toContain(': connected\n\n');
    expect(res.text).toContain(
      'event: started\ndata: {"v":1,"type":"started","requestId":"request-1","model":"qwen-plus","modelSource":"fast"}',
    );
    expect(res.text).toContain(
      'event: delta\ndata: {"v":1,"type":"delta","requestId":"request-1","seq":0,"text":"hello"}',
    );
    expect(res.text).toContain('event: done');
  });

  // 【補足】ブリッジが generateWorkspaceContent を実装していなければ 501 Not Implemented。
  it('returns 501 when the bridge does not support generation', async () => {
    const bridge = {} as AcpSessionBridge;
    const res = await request(buildApp(bridge))
      .post('/workspace/generate')
      .send({ prompt: 'Say hello' });

    expect(res.status).toBe(501);
    expect(res.body.code).toBe('generation_not_supported');
  });

  // 【補足】ストリーム開始後に失敗した場合、HTTP ステータスは既に 200 で送信済みなので変えられない。
  // 代わりに SSE の error イベント（code: generation_failed）で失敗を伝える。
  it('streams an error event when generation fails', async () => {
    const bridge = {
      async *generateWorkspaceContent() {
        yield {
          type: 'started',
          requestId: 'request-1',
          model: 'qwen-plus',
          modelSource: 'fast',
        };
        throw new Error('upstream failed');
      },
    } as unknown as AcpSessionBridge;

    const res = await request(buildApp(bridge))
      .post('/workspace/generate')
      .send({ prompt: 'Say hello' });

    expect(res.status).toBe(200);
    expect(res.text).toContain('event: started');
    expect(res.text).toContain('event: error');
    expect(res.text).toContain('"type":"error"');
    expect(res.text).toContain('"code":"generation_failed"');
  });

  // 【補足】空文字・空白のみ・文字列以外・上限（32 KiB）超過のプロンプトは、ブリッジを呼ぶ前に
  // 400 invalid_prompt で拒否する（無駄な LLM 呼び出しを避ける）。
  it.each([
    { prompt: '' },
    { prompt: '   ' },
    { prompt: 42 },
    { prompt: 'x'.repeat(32 * 1024 + 1) },
  ])('rejects invalid prompts before starting the bridge', async (body) => {
    const generateWorkspaceContent = vi.fn();
    const bridge = {
      generateWorkspaceContent,
    } as unknown as AcpSessionBridge;
    const res = await request(buildApp(bridge))
      .post('/workspace/generate')
      .send(body);

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_prompt');
    expect(generateWorkspaceContent).not.toHaveBeenCalled();
  });
});
