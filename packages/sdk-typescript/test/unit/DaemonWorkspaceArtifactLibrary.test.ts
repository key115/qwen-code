/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  DaemonClient,
  DaemonHttpError,
} from '../../src/daemon/DaemonClient.js';
import { SseFramingError } from '../../src/daemon/sse.js';
import type { DaemonWorkspaceArtifactLibraryStreamEvent } from '../../src/daemon/types.js';

// 【補足】このファイルの役割: ワークスペース単位のクライアント（WorkspaceDaemonClient）の
// artifactLibrary() / artifactLibraryStream()（packages/sdk-typescript/src/daemon/DaemonClient.ts）の単体テスト。
// 「アーティファクトライブラリ」は、ワークスペース内の各セッションが作成した成果物
// （レポート、ファイル等の artifact）をセッション横断で一覧する API。
// - artifactLibrary(): 一覧全体を 1 回の JSON 応答（エンベロープ）で取得する。
// - artifactLibraryStream(): 同じ内容を SSE（Server-Sent Events）でセッションごとに逐次受け取る。
// fetch をモックし、URL・ヘッダー・SSE パース結果・エラー変換を検証する。

// 【補足】テスト用に、与えた文字列チャンクを順に流して閉じる ReadableStream（Web Streams API）を作る。
// 実サーバーの SSE レスポンスボディを模擬するためのもの。
// TextEncoder で文字列を UTF-8 のバイト列（Uint8Array）に変換して enqueue する。
function createSseStream(
  chunks: readonly string[],
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

describe('WorkspaceDaemonClient artifactLibrary', () => {
  // 【補足】JSON 版の取得を検証する。
  // 1. workspaceByCwd('/work/proj') でワークスペースをパス指定すると、URL では %2F にエンコードされること。
  // 2. token は Authorization: Bearer ヘッダー、clientId は X-Qwen-Client-Id ヘッダーとして送られること。
  // 3. 応答のエンベロープ（sessions と errors）が欠落なく返ること。
  //    特に errors 内の snapshotSize / maxBytes / retryable などの追加フィールドが
  //    SDK 側で捨てられないことを確認している（UI がサイズ超過の詳細や再試行可否を表示するため）。
  // 【補足】`1 as const` はリテラル型 1 として扱わせる TypeScript の指定（number に広がらないようにする）。
  it('requests JSON GET /workspaces/:workspace/artifact-library and parses the envelope result', async () => {
    const payload = {
      v: 1 as const,
      sessions: [
        {
          v: 1 as const,
          sessionId: 'sess-1',
          generatedAt: '2026-11-21T10:00:00.000Z',
          limits: { maxArtifacts: 100 },
          session: {
            displayName: 'Audit run',
            createdAt: '2026-11-21T09:00:00.000Z',
            archiveState: 'active' as const,
            sourceType: 'cli',
          },
          artifacts: [
            {
              id: 'art-1',
              title: 'report.md',
              kind: 'document',
              storage: 'workspace',
              workspacePath: 'docs/report.md',
              status: 'available',
              source: 'tool',
              createdAt: '2026-11-21T09:30:00.000Z',
              updatedAt: '2026-11-21T09:45:00.000Z',
            },
          ],
        },
      ],
      errors: [
        {
          sessionId: 'sess-bad',
          status: 413,
          code: 'transcript_too_large',
          message: 'Transcript exceeds size limit.',
          snapshotSize: 300,
          maxBytes: 200,
          dimension: 'artifact_library',
          measuredBytes: 300,
          retryable: true,
        },
      ],
    };
    const fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      token: 'tok-1',
      fetch,
    });

    const result = await client
      .workspaceByCwd('/work/proj')
      .artifactLibrary({ clientId: 'c-1' });

    expect(result).toEqual(payload);
    expect(result.errors[0]).toMatchObject({
      snapshotSize: 300,
      maxBytes: 200,
      dimension: 'artifact_library',
      measuredBytes: 300,
      retryable: true,
    });
    expect(fetch).toHaveBeenCalledWith(
      'http://daemon/workspaces/%2Fwork%2Fproj/artifact-library',
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer tok-1',
          'X-Qwen-Client-Id': 'c-1',
        }),
      }),
    );
  });

  // 【補足】ストリーム版を検証する。SSE の各フレーム（"event: 名前" と "data: JSON" の組、空行区切り）が
  // { type: イベント名, ...data } の形のオブジェクトに変換されて順に yield されることを確認する。
  // 先頭の ': heartbeat' は SSE のコメント行（接続維持用）で、イベントとしては出力されないことも暗に検証している。
  // また、リクエストに Accept: text/event-stream が付き、JSON 版と同じ URL を使うこと（内容交渉で切り替える）も確認する。
  it('streams start, session, session_error, complete, and error events with Accept: text/event-stream', async () => {
    const sseBody = [
      ': heartbeat\n\n',
      'event: start\ndata: {"v":1,"total":3}\n\n',
      'event: session\ndata: {"v":1,"sessionId":"sess-archived","generatedAt":"2026-11-21T10:00:00.000Z","limits":{"maxArtifacts":100},"session":{"createdAt":"2026-11-20T00:00:00.000Z","archiveState":"archived","sourceType":"web"},"artifacts":[]}\n\n',
      'event: session_error\ndata: {"v":1,"sessionId":"sess-err","status":413,"code":"transcript_too_large","message":"Too large"}\n\n',
      'event: complete\ndata: {"v":1,"total":3,"succeeded":1,"failed":1,"skipped":1}\n\n',
      'event: error\ndata: {"v":1,"status":503,"code":"workspace_runtime_unavailable","message":"Runtime unavailable"}\n\n',
    ];
    const fetch = vi.fn().mockResolvedValue(
      new Response(createSseStream(sseBody), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    // 【補足】for await...of は非同期ジェネレーター（AsyncGenerator）から値を 1 つずつ待って取り出す構文。
    const events: DaemonWorkspaceArtifactLibraryStreamEvent[] = [];
    for await (const event of client
      .workspaceById('ws-1')
      .artifactLibraryStream()) {
      events.push(event);
    }

    expect(fetch).toHaveBeenCalledWith(
      'http://daemon/workspaces/ws-1/artifact-library',
      expect.objectContaining({
        headers: expect.objectContaining({
          Accept: 'text/event-stream',
        }),
      }),
    );
    expect(events).toEqual([
      { type: 'start', v: 1, total: 3 },
      {
        type: 'session',
        v: 1,
        sessionId: 'sess-archived',
        generatedAt: '2026-11-21T10:00:00.000Z',
        limits: { maxArtifacts: 100 },
        session: {
          createdAt: '2026-11-20T00:00:00.000Z',
          archiveState: 'archived',
          sourceType: 'web',
        },
        artifacts: [],
      },
      {
        type: 'session_error',
        v: 1,
        sessionId: 'sess-err',
        status: 413,
        code: 'transcript_too_large',
        message: 'Too large',
      },
      {
        type: 'complete',
        v: 1,
        total: 3,
        succeeded: 1,
        failed: 1,
        skipped: 1,
      },
      {
        type: 'error',
        v: 1,
        status: 503,
        code: 'workspace_runtime_unavailable',
        message: 'Runtime unavailable',
      },
    ]);
  });

  // 【補足】ストリームを要求したのに Content-Type が application/json で返ってきた場合（古いデーモンや
  // プロキシの誤動作など）、黙って空として扱わず SseFramingError で失敗させることを検証する。
  it('rejects a non-SSE 200 response on artifactLibraryStream with SseFramingError', async () => {
    const fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ v: 1, sessions: [], errors: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await expect(async () => {
      for await (const _ of client
        .workspaceById('ws-1')
        .artifactLibraryStream()) {
        // unreachable
        // （ここには到達しない）
      }
    }).rejects.toThrow(SseFramingError);
  });

  // 【補足】ストリーム開始前（SSE ヘッダー送出前）のエラー応答が DaemonHttpError に変換されることを検証する。
  // - 1 回目の fetch: 503 + SSE 接続数上限。Retry-After ヘッダーの値が err.retryAfter に入ること。
  // - 2 回目の fetch: 409 + アーティファクトライブラリ利用不可（JSON 版 artifactLibrary() で確認）。
  // mockResolvedValueOnce を連ねると、呼び出し順に異なるレスポンスを返せる。
  // 呼び出し側はこの status / body.code / retryAfter を見て、待って再試行するかエラー表示するかを決める。
  it('maps pre-stream 503 sse_connection_limit_exceeded and 409 artifact_library_unavailable to DaemonHttpError', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: 'SSE connection limit exceeded',
            code: 'sse_connection_limit_exceeded',
          }),
          {
            status: 503,
            headers: {
              'Content-Type': 'application/json',
              'Retry-After': '5',
            },
          },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: 'Artifact library is unavailable',
            code: 'artifact_library_unavailable',
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await expect(async () => {
      for await (const _ of client
        .workspaceById('ws-1')
        .artifactLibraryStream()) {
        // unreachable
        // （ここには到達しない）
      }
    }).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof DaemonHttpError &&
        err.status === 503 &&
        err.retryAfter === '5' &&
        (err.body as { code?: string })?.code ===
          'sse_connection_limit_exceeded'
      );
    });

    await expect(
      client.workspaceById('ws-1').artifactLibrary(),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof DaemonHttpError &&
        err.status === 409 &&
        (err.body as { code?: string })?.code === 'artifact_library_unavailable'
      );
    });
  });
});
