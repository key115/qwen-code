/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import { withHttpServer } from '../../test-utils/http-server.js';
import { customProviderRequest } from './request.js';

// 【補足】このファイルの役割: request.ts の customProviderRequest() のテスト。
// customProviderRequest は、ユーザーが設定したサードパーティ（カスタム）プロバイダーへ
// 共通の送信パイプライン（outbound pipeline）経由で HTTP リクエストを送る関数。
// 呼び出し元の例: permissions/permission-modes/auto/auto-classifier.ts（自動権限判定の LLM 呼び出し）。
// withHttpServer（test-utils/http-server.ts）は 127.0.0.1 の空きポートに一時 HTTP サーバーを立て、
// コールバック終了後に閉じるテスト用ヘルパー。外部ネットワークに出ずに実際の HTTP 送信を検証できる。

describe('customProviderRequest', () => {
  // 【補足】検証内容: 呼び出し側が組んだヘッダー（Authorization 等）はそのまま届き、
  // 自社クライアント識別用ヘッダー（cosy-clienttype / cosy-version / cosy-machineos）は付与されないこと。
  // サードパーティのホストに自社の識別情報や認証情報を漏らさないためのセキュリティ上の確認。
  // また、サーバーが 400 を返しても例外にせず Response としてそのまま返すことも確認する。
  it('keeps the third-party destination and headers without Qoder identity', async () => {
    let receivedHeaders: IncomingMessage['headers'] | undefined;
    await withHttpServer(
      (request, response) => {
        receivedHeaders = request.headers;
        request.resume();
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end('{"error":"bad request"}');
      },
      async (baseUrl) => {
        const response = await customProviderRequest(
          `${baseUrl}/images/generations`,
          {
            method: 'POST',
            headers: {
              Authorization: 'Bearer custom-provider-secret',
              'Content-Type': 'application/json',
            },
            body: '{}',
          },
          {
            operation: 'customProvider.image.generate',
            requestId: 'image-request-1',
            requestTimeoutMs: 600_000,
            bodyIdleTimeoutMs: 600_000,
          },
        );

        // 第三方状态原样交给 provider 适配器判定，本函数不翻译。
        // （訳）サードパーティの HTTP ステータスはそのままプロバイダーアダプターに渡して判断させる。この関数では変換しない。
        expect(response.status).toBe(400);
        expect(receivedHeaders?.['authorization']).toBe(
          'Bearer custom-provider-secret',
        );
        expect(receivedHeaders?.['cosy-clienttype']).toBeUndefined();
        expect(receivedHeaders?.['cosy-version']).toBeUndefined();
        expect(receivedHeaders?.['cosy-machineos']).toBeUndefined();
      },
    );
  });

  // 【補足】検証内容: 呼び出し側の中断シグナル（AbortSignal）が効くこと。
  // サーバーは 5 秒間応答しない（unref() でテストプロセスの終了を妨げないようにしている）。
  // 送信直後に controller.abort() すると、Promise が reject されることを確認する。
  // singleAttempt: true はリトライを無効化する指定で、中断後に再送されないようにしている。
  it('honours the caller abort signal', async () => {
    await withHttpServer(
      (request, response) => {
        request.resume();
        setTimeout(() => response.end('{}'), 5_000).unref?.();
      },
      async (baseUrl) => {
        const controller = new AbortController();
        const pending = customProviderRequest(
          `${baseUrl}/v1/systemone`,
          { method: 'POST', body: '{}', signal: controller.signal },
          {
            operation: 'judgment.typesafe',
            requestId: 'judgment-request-1',
            requestTimeoutMs: 10_000,
            singleAttempt: true,
          },
        );
        controller.abort();

        await expect(pending).rejects.toThrow();
      },
    );
  });
});
