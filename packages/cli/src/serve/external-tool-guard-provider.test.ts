/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  EXTERNAL_TOOL_GUARD_PROTOCOL_VERSION,
  RequiredExternalToolGuard,
} from './external-tool-guard-provider.js';

// 【補足】このファイルの役割: external-tool-guard-provider.ts の RequiredExternalToolGuard
// （ツール実行前に外部のガードサーバーへ HTTP で「許可してよいか」を問い合わせるクライアント）のテスト。
// 本物のガードの代わりに、127.0.0.1 の空きポートで偽のガードサーバー（startFakeGuard）を
// 実際に起動し、実 HTTP 通信で次のことを検証する:
// 1. ハンドシェイク（/v1/handshake）→ 判定要求（/v1/prepare）の正常フローと Bearer 認証
// 2. 拒否理由の扱い、ログ偽装に使える制御文字の拒否
// 3. 応答の厳密な検証（nonce/requestId の不一致、未知フィールド、壊れた JSON、Content-Type）
// 4. サイズ上限・タイムアウト・接続断（いずれもリトライしない）
// 5. エンドポイント/トークン/タイムアウト設定値の検証（ループバック以外は拒否）
// セキュリティ境界なので「おかしければ許可しない（フェイルクローズ）」が一貫した方針。

// 【補足】偽ガードサーバーが受信したリクエストの記録（パス・Authorization ヘッダー・JSON 本文）。
interface RecordedRequest {
  path: string;
  authorization?: string;
  body: Record<string, unknown>;
}

// 【補足】起動中の偽サーバー一覧。afterEach で全部閉じ、ポートやイベントループを残さないようにする。
const openServers = new Set<http.Server>();

// 【補足】偽のガードサーバーを起動するヘルパー。
// 1. node:http でサーバーを作り、リクエスト本文をチャンク（Buffer）で受け取って連結・JSON 解析する。
// 2. 受信内容を requests に記録し、テストごとに渡された respond コールバックで応答を組み立てる。
// 3. listen(0) で OS に空きポートを割り当てさせ、そのアドレスを endpoint として返す。
async function startFakeGuard(
  respond: (request: RecordedRequest, response: http.ServerResponse) => void,
): Promise<{ endpoint: string; requests: RecordedRequest[] }> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const recorded: RecordedRequest = {
        path: request.url ?? '',
        authorization: request.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<
          string,
          unknown
        >,
      };
      requests.push(recorded);
      respond(recorded, response);
    });
  });
  openServers.add(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    endpoint: `http://127.0.0.1:${address.port}`,
    requests,
  };
}

// 【補足】200 OK + application/json で JSON を返す応答ヘルパー。
function sendJson(response: http.ServerResponse, value: unknown): void {
  response.statusCode = 200;
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify(value));
}

// 【補足】各テスト後に全偽サーバーを close し、完了を待ってから一覧を空にする。
afterEach(async () => {
  await Promise.all(
    [...openServers].map(
      (server) => new Promise<void>((resolve) => server.close(() => resolve())),
    ),
  );
  openServers.clear();
});

describe('RequiredExternalToolGuard', () => {
  // 【補足】正常系: initialize() でハンドシェイクを 1 回、prepare() で判定要求を 1 回だけ送り、
  // 両方に `Bearer <token>` が付くこと、判定要求の本文にセッション/プロンプト/ツール呼び出しの
  // 識別子とツール名・引数が入ることを検証する。偽サーバーは受け取った nonce / requestId を
  // そのまま返す（＝正しく対応付いた応答）。
  it('performs one authenticated handshake and one correlated allow request', async () => {
    const fake = await startFakeGuard((request, response) => {
      if (request.path === '/v1/handshake') {
        sendJson(response, {
          protocolVersion: EXTERNAL_TOOL_GUARD_PROTOCOL_VERSION,
          nonce: request.body['nonce'],
          capabilities: { prepare: true },
        });
        return;
      }
      sendJson(response, {
        protocolVersion: EXTERNAL_TOOL_GUARD_PROTOCOL_VERSION,
        requestId: request.body['requestId'],
        allowed: true,
      });
    });
    const provider = new RequiredExternalToolGuard({
      endpoint: fake.endpoint,
      token: 'local-secret',
    });

    await provider.initialize();
    await expect(
      provider.prepare({
        sessionId: 'session-1',
        promptId: 'prompt-1',
        toolCallId: 'call-1',
        toolName: 'run_shell_command',
        arguments: { command: 'pwd' },
      }),
    ).resolves.toEqual({ allowed: true });

    expect(fake.requests).toHaveLength(2);
    expect(fake.requests.map((request) => request.path)).toEqual([
      '/v1/handshake',
      '/v1/prepare',
    ]);
    expect(
      fake.requests.every(
        (request) => request.authorization === 'Bearer local-secret',
      ),
    ).toBe(true);
    expect(fake.requests[1]?.body).toMatchObject({
      sessionId: 'session-1',
      promptId: 'prompt-1',
      toolCallId: 'call-1',
      toolName: 'run_shell_command',
      arguments: { command: 'pwd' },
    });
  });

  // 【補足】ガードが明示的に拒否（allowed: false）した場合、その理由（reason）を含めて
  // そのまま呼び出し元に返すことを検証する。理由はユーザーに表示される。
  it('preserves a validated explicit denial', async () => {
    const fake = await startFakeGuard((request, response) => {
      sendJson(
        response,
        request.path === '/v1/handshake'
          ? {
              protocolVersion: 1,
              nonce: request.body['nonce'],
              capabilities: { prepare: true },
            }
          : {
              protocolVersion: 1,
              requestId: request.body['requestId'],
              allowed: false,
              reason: 'Change ticket is not approved',
            },
      );
    });
    const provider = new RequiredExternalToolGuard({
      endpoint: fake.endpoint,
      token: 'secret',
    });
    await provider.initialize();

    await expect(
      provider.prepare({
        sessionId: 'session-1',
        promptId: 'prompt-1',
        toolCallId: 'call-1',
        toolName: 'write_file',
        arguments: { path: '/tmp/x' },
      }),
    ).resolves.toEqual({
      allowed: false,
      reason: 'Change ticket is not approved',
    });
  });

  // 【補足】拒否理由に改行（\r\n）や行区切り文字（U+2028）が含まれていたら例外にすることを検証する。
  // そのまま表示・ログ出力すると偽のログ行を差し込める（ログインジェクション）ため。
  // it.each は配列の各要素でテストを繰り返す（JUnit の @ParameterizedTest に相当）。
  it.each(['denied\r\nforged-log-line', 'denied\u2028forged-log-line'])(
    'rejects denial reasons containing control characters',
    async (unsafeReason) => {
      const fake = await startFakeGuard((request, response) => {
        sendJson(
          response,
          request.path === '/v1/handshake'
            ? {
                protocolVersion: 1,
                nonce: request.body['nonce'],
                capabilities: { prepare: true },
              }
            : {
                protocolVersion: 1,
                requestId: request.body['requestId'],
                allowed: false,
                reason: unsafeReason,
              },
        );
      });
      const provider = new RequiredExternalToolGuard({
        endpoint: fake.endpoint,
        token: 'secret',
      });
      await provider.initialize();

      await expect(
        provider.prepare({
          sessionId: 'session-1',
          promptId: 'prompt-1',
          toolCallId: 'call-1',
          toolName: 'write_file',
          arguments: {},
        }),
      ).rejects.toThrow('unsafe reason');
    },
  );

  // 【補足】ハンドシェイク応答の nonce が送ったものと一致しなければ「非互換」として
  // initialize() が失敗し、判定要求は送られない（リクエストは 1 件だけ）ことを検証する。
  // nonce の往復で、本当に対応するガードサーバーと通信していることを確かめている。
  it('rejects an incompatible handshake before prepare is available', async () => {
    const fake = await startFakeGuard((request, response) => {
      sendJson(response, {
        protocolVersion: 1,
        nonce: `${String(request.body['nonce'])}-wrong`,
        capabilities: { prepare: true },
      });
    });
    const provider = new RequiredExternalToolGuard({
      endpoint: fake.endpoint,
      token: 'secret',
    });

    await expect(provider.initialize()).rejects.toThrow('incompatible');
    expect(fake.requests).toHaveLength(1);
  });

  // 【補足】判定応答の requestId が要求と違う、または未知のフィールドがある場合は
  // 「不正な応答」として例外にする（allowed: true でも許可しない）ことを検証する。
  it('rejects a prepare reply with a mismatched request id or unknown field', async () => {
    const fake = await startFakeGuard((request, response) => {
      sendJson(
        response,
        request.path === '/v1/handshake'
          ? {
              protocolVersion: 1,
              nonce: request.body['nonce'],
              capabilities: { prepare: true },
            }
          : {
              protocolVersion: 1,
              requestId: 'different-request',
              allowed: true,
              extra: true,
            },
      );
    });
    const provider = new RequiredExternalToolGuard({
      endpoint: fake.endpoint,
      token: 'secret',
    });
    await provider.initialize();

    await expect(
      provider.prepare({
        sessionId: 'session-1',
        promptId: 'prompt-1',
        toolCallId: 'call-1',
        toolName: 'write_file',
        arguments: {},
      }),
    ).rejects.toThrow('invalid');
  });

  // 【補足】1 回目は壊れた JSON（'{'）、2 回目は JSON に似ているが違う Content-Type
  // （application/jsonly）を返し、どちらも例外になることを検証する。prepareCount で応答を切り替えている。
  it('rejects malformed JSON and JSON-like content types', async () => {
    let prepareCount = 0;
    const fake = await startFakeGuard((request, response) => {
      if (request.path === '/v1/handshake') {
        sendJson(response, {
          protocolVersion: 1,
          nonce: request.body['nonce'],
          capabilities: { prepare: true },
        });
        return;
      }
      prepareCount++;
      response.statusCode = 200;
      response.setHeader(
        'content-type',
        prepareCount === 1 ? 'application/json' : 'application/jsonly',
      );
      response.end(
        prepareCount === 1
          ? '{'
          : JSON.stringify({
              protocolVersion: 1,
              requestId: request.body['requestId'],
              allowed: true,
            }),
      );
    });
    const provider = new RequiredExternalToolGuard({
      endpoint: fake.endpoint,
      token: 'secret',
    });
    await provider.initialize();
    const request = {
      sessionId: 'session-1',
      promptId: 'prompt-1',
      toolCallId: 'call-1',
      toolName: 'write_file',
      arguments: {},
    };

    await expect(provider.prepare(request)).rejects.toThrow('malformed JSON');
    await expect(provider.prepare(request)).rejects.toThrow(
      'non-JSON content type',
    );
  });

  // 【補足】応答本文が上限（64KiB）を超えたら、JSON 解析する前に打ち切って例外にすることを検証する。
  // 巨大な応答でメモリを使い果たされるのを防ぐ。
  it('bounds response bodies before parsing', async () => {
    const fake = await startFakeGuard((request, response) => {
      if (request.path === '/v1/handshake') {
        sendJson(response, {
          protocolVersion: 1,
          nonce: request.body['nonce'],
          capabilities: { prepare: true },
        });
        return;
      }
      response.statusCode = 200;
      response.setHeader('content-type', 'application/json');
      response.end(' '.repeat(64 * 1024 + 1));
    });
    const provider = new RequiredExternalToolGuard({
      endpoint: fake.endpoint,
      token: 'secret',
    });
    await provider.initialize();

    await expect(
      provider.prepare({
        sessionId: 'session-1',
        promptId: 'prompt-1',
        toolCallId: 'call-1',
        toolName: 'write_file',
        arguments: {},
      }),
    ).rejects.toThrow('size limit');
  });

  // 【補足】送信する要求本文（ツール引数を含む）が上限を超えたら、HTTP 要求を開く前に
  // 例外にすることを検証する（偽サーバーに届くのはハンドシェイクの 1 件だけ）。
  it('bounds request bodies before opening a prepare request', async () => {
    const fake = await startFakeGuard((request, response) => {
      sendJson(response, {
        protocolVersion: 1,
        nonce: request.body['nonce'],
        capabilities: { prepare: true },
      });
    });
    const provider = new RequiredExternalToolGuard({
      endpoint: fake.endpoint,
      token: 'secret',
    });
    await provider.initialize();

    await expect(
      provider.prepare({
        sessionId: 'session-1',
        promptId: 'prompt-1',
        toolCallId: 'call-1',
        toolName: 'write_file',
        arguments: { content: 'x'.repeat(1024 * 1024) },
      }),
    ).rejects.toThrow('request exceeds the size limit');
    expect(fake.requests).toHaveLength(1);
  });

  // 【補足】エンドポイントに 'localhost' を指定しても、名前解決に頼らず数値のループバック
  // アドレスに固定して接続できることを検証する（DNS 等で別ホストに向けられるのを防ぐ）。
  it('pins localhost to the numeric loopback transport', async () => {
    const fake = await startFakeGuard((request, response) => {
      sendJson(response, {
        protocolVersion: 1,
        nonce: request.body['nonce'],
        capabilities: { prepare: true },
      });
    });
    const provider = new RequiredExternalToolGuard({
      endpoint: fake.endpoint.replace('127.0.0.1', 'localhost'),
      token: 'secret',
    });

    await expect(provider.initialize()).resolves.toBeUndefined();
    expect(fake.requests).toHaveLength(1);
  });

  // 【補足】判定要求に応答が返らない場合、timeoutMs でタイムアウトし、リトライせず
  // （/v1/prepare は 1 件のみ）失敗することを検証する。ツール実行の可否判定を
  // 勝手に再送すると、ガード側で二重処理が起きうるため。
  it('times out without retrying', async () => {
    const fake = await startFakeGuard((request, response) => {
      if (request.path === '/v1/handshake') {
        sendJson(response, {
          protocolVersion: 1,
          nonce: request.body['nonce'],
          capabilities: { prepare: true },
        });
      }
      // Intentionally leave prepare open until the client timeout.
      // クライアントがタイムアウトするまで、prepare には意図的に応答しない。
    });
    const provider = new RequiredExternalToolGuard({
      endpoint: fake.endpoint,
      token: 'secret',
      timeoutMs: 100,
    });
    await provider.initialize();

    await expect(
      provider.prepare({
        sessionId: 'session-1',
        promptId: 'prompt-1',
        toolCallId: 'call-1',
        toolName: 'write_file',
        arguments: {},
      }),
    ).rejects.toThrow('timed out');
    expect(
      fake.requests.filter((request) => request.path === '/v1/prepare'),
    ).toHaveLength(1);
  });

  // 【補足】タイムアウト用タイマーに unref() が呼ばれることを検証する。unref() したタイマーは
  // それだけではイベントループを生かし続けないので、保留中の要求があってもプロセスの終了を妨げない。
  // setTimeout をスパイ（vi.spyOn）して、指定した遅延値 timeoutMs で作られたタイマーの
  // unref を監視している。本物の setTimeout は nativeSetTimeout として呼び続けるので動作は変わらない。
  it('unrefs the request timeout timer so a pending request cannot hold the event loop', async () => {
    const timeoutMs = 4321;
    const fake = await startFakeGuard((request, response) => {
      sendJson(response, {
        protocolVersion: EXTERNAL_TOOL_GUARD_PROTOCOL_VERSION,
        nonce: request.body['nonce'],
        capabilities: { prepare: true },
      });
    });

    const unrefSpies: MockInstance[] = [];
    const nativeSetTimeout = globalThis.setTimeout;
    const setTimeoutSpy = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation(((
        callback: (...args: unknown[]) => void,
        delay?: number,
        ...args: unknown[]
      ) => {
        const timer = nativeSetTimeout(callback, delay, ...args);
        if (delay === timeoutMs) {
          unrefSpies.push(vi.spyOn(timer, 'unref'));
        }
        return timer;
      }) as typeof setTimeout);

    try {
      const provider = new RequiredExternalToolGuard({
        endpoint: fake.endpoint,
        token: 'secret',
        timeoutMs,
      });
      await provider.initialize();
    } finally {
      setTimeoutSpy.mockRestore();
    }

    expect(unrefSpies).toHaveLength(1);
    expect(unrefSpies[0]).toHaveBeenCalledOnce();
  });

  // 【補足】サーバー側で接続を強制切断（response.destroy()）した場合、リトライせずに失敗することを検証する。
  it('fails a broken connection without retrying', async () => {
    const fake = await startFakeGuard((_request, response) => {
      response.destroy();
    });
    const provider = new RequiredExternalToolGuard({
      endpoint: fake.endpoint,
      token: 'secret',
    });

    await expect(provider.initialize()).rejects.toThrow(/failed|aborted/);
    expect(fake.requests).toHaveLength(1);
  });

  // 【補足】ループバック以外のホスト、パス付き URL、認証情報入り URL、http 以外のスキームは
  // コンストラクタの時点で拒否することを検証する。ツール引数（ファイル内容やコマンド）を
  // 外部ホストへ送ってしまう事故を防ぐため。
  it.each([
    'http://example.com',
    'http://127.0.0.1:8787/base',
    'http://user:secret@127.0.0.1:8787',
    'file:///tmp/guard.sock',
  ])('rejects unsafe endpoint %s', (endpoint) => {
    expect(
      () =>
        new RequiredExternalToolGuard({
          endpoint,
          token: 'secret',
        }),
    ).toThrow('loopback');
  });

  // 【補足】空のトークンや制御文字入りのトークンを拒否することを検証する。
  // 制御文字があると Authorization ヘッダーに別のヘッダー行を差し込める（ヘッダーインジェクション）ため。
  it.each(['', 'secret\r\nforged', 'secret\u2028forged'])(
    'rejects an unsafe provider token',
    (token) => {
      expect(
        () =>
          new RequiredExternalToolGuard({
            endpoint: 'http://127.0.0.1:8787',
            token,
          }),
      ).toThrow(/non-blank token without control characters/);
    },
  );

  // 【補足】設定ファイル等から型の違う値（数値の endpoint、オブジェクトの token、文字列の timeoutMs）が
  // 渡されても、曖昧に動かずどの項目が不正かを示す例外を投げることを検証する。
  // `as never` は型チェックをわざと回避して不正な値を渡すためのキャスト。
  it('rejects non-string provider inputs deterministically', () => {
    expect(
      () =>
        new RequiredExternalToolGuard({
          endpoint: 42,
          token: 'secret',
        } as never),
    ).toThrow(/endpoint/);
    expect(
      () =>
        new RequiredExternalToolGuard({
          endpoint: 'http://127.0.0.1:8787',
          token: {},
        } as never),
    ).toThrow(/TOKEN/);
    expect(
      () =>
        new RequiredExternalToolGuard({
          endpoint: 'http://127.0.0.1:8787',
          token: 'secret',
          timeoutMs: '3000',
        } as never),
    ).toThrow(/timeout/);
  });
});
