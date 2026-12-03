/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import type { DaemonTransport } from '../../src/daemon/DaemonTransport.js';

// 【補足】このファイルの役割: DaemonClient の音声入力（Voice）ヘルパーのユニットテスト。
// 対象は workspaceVoice（設定取得）/ setWorkspaceVoice（設定変更）/ transcribeWorkspaceVoice
// （録音した音声バイナリを送って文字起こし＝ASR を得る）。
// - 既定ワークスペース用は `/workspace/voice...`、workspaceById()/workspaceByCwd() で得た
//   ワークスペース限定クライアントからは `/workspaces/<エンコード済みID>/voice...` に送られる。
// - 音声バイナリは ACP トランスポート（JSON ベースのルート変換）では運べないため、
//   transcribe は常に REST の fetch で送る（実装: DaemonClient.ts の voiceTranscriptionRequest、
//   fetchWithTimeout(..., 'rest')）。
// - 文字起こしは時間がかかるので、クライアント既定のタイムアウトではなく専用の既定値
//   （VOICE_TRANSCRIPTION_DEFAULT_TIMEOUT_MS）か opts.timeoutMs が使われる。

// 【補足】fetch に渡されたリクエストの記録用。signal は中断シグナル（AbortSignal）で、タイムアウト検証に使う。

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: BodyInit | null;
  signal?: AbortSignal | null;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

// 【補足】リクエストを calls に記録し、応答は引数 reply 関数で決める fetch モック。
// reply にリクエストを渡すので、URL に応じて返す JSON を切り替えられる。
function recordingFetch(
  reply: (req: CapturedRequest) => Response | Promise<Response>,
): { fetch: typeof globalThis.fetch; calls: CapturedRequest[] } {
  const calls: CapturedRequest[] = [];
  const fetchImpl = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const headers: Record<string, string> = {};
      if (init?.headers) {
        const h = new Headers(init.headers);
        h.forEach((v, k) => (headers[k.toLowerCase()] = v));
      }
      const captured = {
        url,
        method: init?.method ?? 'GET',
        headers,
        body: init?.body ?? null,
        signal: init?.signal ?? null,
      };
      calls.push(captured);
      return reply(captured);
    },
  ) as unknown as typeof globalThis.fetch;
  return { fetch: fetchImpl, calls };
}

describe('DaemonClient voice helpers', () => {
  // 【補足】既定ワークスペースの音声設定を GET /workspace/voice で取得し、ボディをそのまま返すこと。
  it('GETs workspace voice status', async () => {
    const body = {
      v: 1,
      workspaceCwd: '/work',
      enabled: false,
      mode: 'hold',
      language: '',
      voiceModel: null,
      availableVoiceModels: [],
    };
    const { fetch, calls } = recordingFetch(() => jsonResponse(200, body));
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await expect(client.workspaceVoice()).resolves.toEqual(body);
    expect(calls[0]?.url).toBe('http://daemon/workspace/voice');
    expect(calls[0]?.method).toBe('GET');
  });

  // 【補足】設定変更が JSON ボディの POST で送られ、クライアント ID ヘッダーが付くこと。
  // mode の 'hold' / 'tap' は押している間だけ録音するか、タップで開始・停止するかの違い【推測】。
  it('POSTs workspace voice settings with client identity', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(200, {
        v: 1,
        workspaceCwd: '/work',
        enabled: true,
        mode: 'tap',
        language: 'english',
        voiceModel: 'qwen3-asr-flash',
        availableVoiceModels: [],
      }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await client.setWorkspaceVoice(
      { enabled: true, mode: 'tap', language: 'english' },
      'client-1',
    );

    expect(calls[0]?.url).toBe('http://daemon/workspace/voice');
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.headers['content-type']).toBe('application/json');
    expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    expect(JSON.parse(String(calls[0]?.body))).toEqual({
      enabled: true,
      mode: 'tap',
      language: 'english',
    });
  });

  // 【補足】音声は JSON 化せず Uint8Array をそのままボディにし（toBe で同一オブジェクトを確認）、
  // Content-Type に音声の MIME タイプ（audio/wav）を使うこと。
  // voiceModel 指定時はクエリ文字列 `?voiceModel=...` として付くこと。
  it('POSTs binary voice audio with content type and optional voice model', async () => {
    const response = {
      v: 1,
      text: 'hello',
      model: 'qwen3-asr-flash',
      transport: 'qwen-asr-chat',
    };
    const { fetch, calls } = recordingFetch(() => jsonResponse(200, response));
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const audio = new Uint8Array([1, 2, 3]);

    await expect(
      client.transcribeWorkspaceVoice(audio, {
        mimeType: 'audio/wav',
        voiceModel: 'qwen3-asr-flash',
        clientId: 'client-1',
      }),
    ).resolves.toEqual(response);

    expect(calls[0]?.url).toBe(
      'http://daemon/workspace/voice/transcribe?voiceModel=qwen3-asr-flash',
    );
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.headers['content-type']).toBe('audio/wav');
    expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    expect(calls[0]?.body).toBe(audio);
  });

  // 【補足】workspaceByCwd() 経由では cwd が encodeURIComponent 相当でパスに埋め込まれること
  // （'/' → %2F、空白 → %20）。一方クエリの voiceModel は URLSearchParams で '+' にエンコードされる
  // （パスとクエリでは空白のエンコード規則が異なる点に注意）。
  it('uses the encoded workspace selector for qualified Voice requests', async () => {
    const status = {
      v: 1,
      workspaceCwd: '/work with space',
      enabled: true,
      mode: 'hold',
      language: '',
      voiceModel: 'qwen3-asr-flash',
      availableVoiceModels: [],
    };
    const transcription = {
      v: 1,
      text: 'hello',
      model: 'qwen3-asr-flash',
      transport: 'qwen-asr-chat',
    };
    const { fetch, calls } = recordingFetch((request) =>
      request.url.includes('/transcribe')
        ? jsonResponse(200, transcription)
        : jsonResponse(200, status),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const workspace = client.workspaceByCwd('/work with space');

    await expect(workspace.workspaceVoice('client-1')).resolves.toEqual(status);
    await expect(
      workspace.setWorkspaceVoice({ enabled: true }, 'client-2'),
    ).resolves.toEqual(status);
    await expect(
      workspace.transcribeWorkspaceVoice(new Uint8Array([1, 2]), {
        mimeType: 'audio/wav',
        voiceModel: 'qwen3 asr',
        clientId: 'client-3',
      }),
    ).resolves.toEqual(transcription);

    expect(calls.map((call) => call.url)).toEqual([
      'http://daemon/workspaces/%2Fwork%20with%20space/voice',
      'http://daemon/workspaces/%2Fwork%20with%20space/voice',
      'http://daemon/workspaces/%2Fwork%20with%20space/voice/transcribe?voiceModel=qwen3+asr',
    ]);
    expect(calls[1]?.headers['x-qwen-client-id']).toBe('client-2');
    expect(calls[2]?.headers['content-type']).toBe('audio/wav');
    expect(calls[2]?.headers['x-qwen-client-id']).toBe('client-3');
  });

  // 【補足】opts.timeoutMs（25ms）を指定すると、その時間経過で fetch の AbortSignal が中断されること。
  // 手順:
  //   1. vi.useFakeTimers() で時間を仮想化する（実際に待たずに時間を進められる）。
  //   2. モック fetch は abort されるまで永遠に解決しない Promise を返す。
  //   3. advanceTimersByTimeAsync(25) で 25ms 進め、タイムアウト処理を発火させる。
  //   4. signal.aborted が true になっていることを確認する。
  // result.catch(() => undefined) は reject を未処理の Promise 拒否にしないための受け皿。
  // finally で実時間タイマーに戻し、後続テストへの影響を防ぐ。
  it('applies a custom timeout to qualified Voice transcription', async () => {
    vi.useFakeTimers();
    try {
      let requestSignal: AbortSignal | null | undefined;
      const fetch = vi.fn(
        async (_input: RequestInfo | URL, init?: RequestInit) => {
          requestSignal = init?.signal;
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => reject(init.signal?.reason),
              { once: true },
            );
          });
        },
      ) as unknown as typeof globalThis.fetch;
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const result = client
        .workspaceById('secondary-id')
        .transcribeWorkspaceVoice(new Uint8Array([1]), {
          mimeType: 'audio/wav',
          timeoutMs: 25,
        });
      const settled = result.catch(() => undefined);

      await vi.advanceTimersByTimeAsync(25);
      await settled;

      expect(requestSignal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】ACP トランスポート（acp-http）が設定されていても、音声バイナリ送信は
  // トランスポートの fetch を使わず REST の fetch を使うこと。トランスポート側 fetch は
  // 呼ばれたら例外を投げるので、誤ってそちらへ流れればテストが失敗する。
  it('uses the REST endpoint for binary voice audio when ACP transport is configured', async () => {
    const response = {
      v: 1,
      text: 'hello',
      model: 'qwen3-asr-flash',
      transport: 'qwen-asr-chat',
    };
    const { fetch, calls } = recordingFetch(() => jsonResponse(200, response));
    const acpTransport: DaemonTransport = {
      type: 'acp-http',
      supportsReplay: false,
      connected: true,
      fetch: vi.fn(async () => {
        throw new Error('ACP transport cannot carry binary voice bodies');
      }),
      subscribeEvents: vi.fn(() => emptyAsyncEvents()),
      dispose: vi.fn(),
    };
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch,
      transport: acpTransport,
    });

    await expect(
      client.transcribeWorkspaceVoice(new Uint8Array([1, 2, 3]), {
        mimeType: 'audio/wav',
      }),
    ).resolves.toEqual(response);

    expect(acpTransport.fetch).not.toHaveBeenCalled();
    expect(calls[0]?.url).toBe('http://daemon/workspace/voice/transcribe');
    expect(calls[0]?.method).toBe('POST');
  });

  // 【補足】ワークスペース限定（workspaceById）の Voice API は、取得・設定・文字起こしの全てが
  // ACP のルート変換を通らず REST で送られること。【推測】ACP 側のルート表に
  // /workspaces/<id>/voice 系の対応がないため。
  it('uses REST for every qualified Voice method when ACP transport is configured', async () => {
    const status = {
      v: 1,
      workspaceCwd: '/secondary',
      enabled: false,
      mode: 'hold',
      language: '',
      voiceModel: null,
      availableVoiceModels: [],
    };
    const transcription = {
      v: 1,
      text: 'hello',
      model: 'qwen3-asr-flash',
      transport: 'qwen-asr-chat',
    };
    const { fetch, calls } = recordingFetch((request) =>
      jsonResponse(
        200,
        request.url.endsWith('/transcribe') ? transcription : status,
      ),
    );
    const acpTransport: DaemonTransport = {
      type: 'acp-http',
      supportsReplay: false,
      connected: true,
      fetch: vi.fn(async () => {
        throw new Error('qualified Voice must not use ACP route mapping');
      }),
      subscribeEvents: vi.fn(() => emptyAsyncEvents()),
      dispose: vi.fn(),
    };
    const workspace = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch,
      transport: acpTransport,
    }).workspaceById('secondary-id');

    await expect(workspace.workspaceVoice()).resolves.toEqual(status);
    await expect(
      workspace.setWorkspaceVoice({ enabled: false }),
    ).resolves.toEqual(status);
    await expect(
      workspace.transcribeWorkspaceVoice(new Uint8Array([1]), {
        mimeType: 'audio/wav',
      }),
    ).resolves.toEqual(transcription);

    expect(acpTransport.fetch).not.toHaveBeenCalled();
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      'GET http://daemon/workspaces/secondary-id/voice',
      'POST http://daemon/workspaces/secondary-id/voice',
      'POST http://daemon/workspaces/secondary-id/voice/transcribe',
    ]);
  });

  // 【補足】クライアント全体の fetchTimeoutMs を 1ms と極端に短くしても、文字起こしは
  // 専用の長いタイムアウトが適用されるので 20ms 後の応答を正常に受け取れること。
  // 長い音声の ASR が一般 API の短いタイムアウトで打ち切られるのを防ぐための仕様。
  it('allows voice transcription to run longer than the client default timeout', async () => {
    const response = {
      v: 1,
      text: 'hello',
      model: 'qwen3-asr-flash',
      transport: 'qwen-asr-chat',
    };
    const fetch = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(
              init.signal!.reason ?? new DOMException('aborted', 'AbortError'),
            );
          });
          setTimeout(() => resolve(jsonResponse(200, response)), 20);
        }),
    ) as unknown as typeof globalThis.fetch;
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch,
      fetchTimeoutMs: 1,
    });

    await expect(
      client.transcribeWorkspaceVoice(new Uint8Array([1, 2, 3]), {
        mimeType: 'audio/wav',
      }),
    ).resolves.toEqual(response);
  });
});

// 【補足】イベントを 1 つも出さずに終わる非同期ジェネレーター。スタブ transport の subscribeEvents 用。
async function* emptyAsyncEvents() {
  yield* [];
}
