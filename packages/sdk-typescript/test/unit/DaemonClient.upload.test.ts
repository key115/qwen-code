/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import {
  DaemonClient,
  DaemonHttpError,
} from '../../src/daemon/DaemonClient.js';
import type { DaemonTransport } from '../../src/daemon/DaemonTransport.js';

// 【補足】このファイルの役割: DaemonClient.uploadWorkspaceFile()（ワークスペースへのファイルアップロード、
// POST /file/upload?path=...）のユニットテスト。
// アップロードには 2 つの送信経路があり、両方の挙動を揃えることがテストの主眼:
//   1. fetch 経路: onProgress を指定しない通常のアップロード。
//   2. XMLHttpRequest（XHR）経路: onProgress（進捗コールバック）を指定したとき。fetch では
//      アップロードの送信進捗を取得できないため、ブラウザの XHR の upload.onprogress を使う。
// - どちらの経路でも、生バイト（application/octet-stream）送信、413 などのエラーボディ保持、
//   2xx でも不正なボディなら同じラベル付きエラー、中断（AbortSignal）とタイムアウトの扱いが一致すること。
// - ACP トランスポート設定時でもバイナリは REST で直接送る（transport.restFetch を使う）。
// - 主な利用者: packages/web-shell のファイル添付/アップロード UI。
// - Node.js のテスト環境には XMLHttpRequest が無いので、vi.stubGlobal で偽物（FakeXMLHttpRequest）を
//   グローバルに差し込んで XHR 経路を検証する。

// 【補足】指定ステータスで JSON を返す Response を作る小さなヘルパー。

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

// 【補足】fetch モックが記録するリクエスト内容。body は送信されたバイト列（Uint8Array/Blob）そのもの。
interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  signal?: AbortSignal | null;
}

// 【補足】リクエストを calls に記録し、応答は reply 関数で返す fetch モック。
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
      const captured: CapturedRequest = {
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

describe('uploadWorkspaceFile', () => {
  // 【補足】アップロード成功時にデーモンが返す結果のサンプル（保存先パス・サイズ・SHA-256 ハッシュ）。
  const uploadResult = {
    kind: 'file_upload',
    path: 'blob.bin',
    sizeBytes: 4,
    hash: `sha256:${'d'.repeat(64)}`,
  };

  // 【補足】基本形: POST・パスはクエリ文字列・Content-Type は application/octet-stream・
  // クライアント ID ヘッダー付きで送られ、レスポンス JSON がそのまま返ること。
  it('POSTs octet-stream bytes with the path in the query string', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(201, uploadResult),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await expect(
      client.uploadWorkspaceFile(
        { path: 'blob.bin', data: new Uint8Array([1, 2, 3, 4]) },
        'client-1',
      ),
    ).resolves.toEqual(uploadResult);
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.url).toBe('http://daemon/file/upload?path=blob.bin');
    expect(calls[0]?.headers['content-type']).toBe('application/octet-stream');
    expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
  });

  // 【補足】ACP トランスポート（acp-http）にはアップロード用ルートが無い（404 を返すスタブ）ため、
  // トランスポートが提供する restFetch（REST 直送用の fetch）が使われ、transport.fetch は
  // 呼ばれないことを確認する。
  it('uses direct REST when an ACP transport is configured', async () => {
    const { fetch: restFetch, calls } = recordingFetch(() =>
      jsonResponse(201, uploadResult),
    );
    const transportFetch = vi.fn(async () =>
      jsonResponse(404, { error: 'ACP route not found' }),
    );
    const transport: DaemonTransport = {
      type: 'acp-http',
      supportsReplay: true,
      connected: true,
      restFetch,
      fetch: transportFetch,
      async *subscribeEvents() {},
      dispose() {},
    };
    const client = new DaemonClient({ baseUrl: 'http://daemon', transport });

    await expect(
      client.uploadWorkspaceFile({
        path: 'blob.bin',
        data: new Uint8Array([1]),
      }),
    ).resolves.toEqual(uploadResult);
    expect(calls[0]?.url).toBe('http://daemon/file/upload?path=blob.bin');
    expect(transportFetch).not.toHaveBeenCalled();
  });

  // 【補足】&, +, =, #, 空白, 非 ASCII 文字, % を含むパスが一度だけ正しくエンコードされること。
  // 二重エンコード（%25 になる）や未エンコード（& でパラメータが分断される）があると、
  // デーモン側で別のパスに保存されてしまうため検証している。
  it('URL-encodes the path query parameter exactly once', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(201, uploadResult),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await client.uploadWorkspaceFile({
      path: 'a&b+c=d #1 数据 %b.txt',
      data: new Uint8Array([0]),
    });
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe('/file/upload');
    expect(url.searchParams.get('path')).toBe('a&b+c=d #1 数据 %b.txt');
  });

  // 【補足】Uint8Array をコピーや変換をせずそのままボディに渡すこと（toBe は同一参照の比較）。
  it('sends the raw bytes as the request body', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(201, uploadResult),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const data = new Uint8Array([7, 8, 9]);
    await client.uploadWorkspaceFile({ path: 'a.bin', data });
    expect(calls[0]?.body).toBe(data);
  });

  // 【補足】Blob（ブラウザの File も Blob の一種）も変換せずにそのまま送ること。
  it('sends Blob bodies untouched on the fetch path', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(201, uploadResult),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const data = new Blob(['blob-bytes']);
    await client.uploadWorkspaceFile({ path: 'a.bin', data });
    expect(calls[0]?.body).toBe(data);
  });

  // 【補足】成功ステータスでも、レスポンスに path が無ければ不正応答としてエラーにすること。
  it('rejects a 2xx fetch response whose JSON body is missing path', async () => {
    const { fetch } = recordingFetch(() => jsonResponse(200, {}));
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await expect(
      client.uploadWorkspaceFile({
        path: 'a.bin',
        data: new Uint8Array([1]),
      }),
    ).rejects.toThrow(/invalid upload response body/);
  });

  it('rejects a non-JSON 2xx fetch body with the same labeled error as XHR', async () => {
    // Proxy/captive-portal interstitials answer 200 + HTML; both transports
    // must reject with the labeled error (not a bare SyntaxError on fetch).
    //
    // 日本語
    // プロキシやキャプティブポータル（公衆 Wi-Fi のログイン画面など）の割り込みページは
    // 200 + HTML で応答してくる。どちらの送信経路でも、ラベル付きのエラーで reject しなければならない
    // （fetch 側で素の SyntaxError（JSON パース失敗）がそのまま漏れてはいけない）。
    const { fetch } = recordingFetch(
      () => new Response('<html>interstitial</html>', { status: 200 }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await expect(
      client.uploadWorkspaceFile({
        path: 'a.bin',
        data: new Uint8Array([1]),
      }),
    ).rejects.toThrow(/invalid upload response body/);
  });

  // 【補足】workspaceByCwd() 経由では `/workspaces/<エンコード済み cwd>/file/upload` に送られること。
  it('uses the workspace-qualified route via workspaceByCwd', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(201, uploadResult),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await client
      .workspaceByCwd('/repo')
      .uploadWorkspaceFile({ path: 'a.bin', data: new Uint8Array([9]) });
    expect(calls[0]?.url).toBe(
      'http://daemon/workspaces/%2Frepo/file/upload?path=a.bin',
    );
  });

  // 【補足】413（Payload Too Large）のとき、DaemonHttpError に status とレスポンスボディ
  // （errorKind / maxBytes など）が保持されること。UI が「最大 50 MiB」等を表示するのに使う。
  // `.catch((e) => e)` は reject された値を resolve 値に変換して、エラーオブジェクトを直接検査するための書き方。
  it('preserves the upload 413 error body', async () => {
    const body = {
      errorKind: 'file_too_large',
      error: 'Request body too large (max 50 MiB)',
      status: 413,
      maxBytes: 52428800,
    };
    const { fetch } = recordingFetch(() => jsonResponse(413, body));
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const err = await client
      .uploadWorkspaceFile({ path: 'big.bin', data: new Uint8Array(1) })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DaemonHttpError);
    expect((err as DaemonHttpError).status).toBe(413);
    expect((err as DaemonHttpError).body).toEqual(body);
  });

  // 【補足】onProgress 指定時は XHR が必須。XHR が無い環境（Node.js など）では、
  // 進捗なしの fetch に黙って切り替えるのではなく、送信前にエラーにする（calls が 0 件）。
  it('fails before sending when progress is requested without XMLHttpRequest', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(201, uploadResult),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await expect(
      client.uploadWorkspaceFile({
        path: 'a.bin',
        data: new Uint8Array([1]),
        onProgress: () => {},
      }),
    ).rejects.toThrow(/XMLHttpRequest/);
    expect(calls).toHaveLength(0);
  });

  // 【補足】呼び出し側の AbortSignal が fetch にそのまま渡されること（キャンセル可能であることの保証）。
  it('forwards the abort signal to the request', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(201, uploadResult),
    );
    // `fetchTimeoutMs: 0` (the upload production config) skips the timeout
    // signal composition, so the captured signal is exactly the caller's —
    // a dropped `req.signal` would surface as `null` here.
    // （訳）`fetchTimeoutMs: 0`（アップロードの本番設定）ではタイムアウト用シグナルとの合成
    // （AbortSignal.any）が行われないので、記録されるシグナルは呼び出し側のものと完全に同一になる。
    // もし `req.signal` が渡し忘れられていれば、ここで `null` として現れる。
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch,
      fetchTimeoutMs: 0,
    });
    const ctrl = new AbortController();
    await client.uploadWorkspaceFile({
      path: 'a.bin',
      data: new Uint8Array([1]),
      signal: ctrl.signal,
    });
    expect(calls[0]?.signal).toBe(ctrl.signal);
  });

  // 【補足】timeoutMs を省略したアップロードには、クライアント全体の fetchTimeoutMs（25ms）が適用され、
  // 時間切れで TimeoutError になること。フェイクタイマーで 25ms 進めて確認する。
  it(
    'inherits the client timeout when timeoutMs is omitted',
    // The mock fetch settles only via the abort signal; under the exact
    // regression this test guards (no timeout armed, no signal composed)
    // nothing would abort and the promise would hang into the package
    // testTimeout. A per-test budget fails that shape fast.
    // （訳）モック fetch は中断シグナル経由でしか完了しない。このテストが防ぐ退行
    // （タイムアウト未設定・シグナル未合成）が起きると何も中断されず、Promise はパッケージ全体の
    // testTimeout まで待ち続けてしまう。テスト個別の制限時間（5 秒）を設けて素早く失敗させる。
    { timeout: 5_000 },
    async () => {
      vi.useFakeTimers();
      try {
        const fetch = vi.fn(
          async (_input: RequestInfo | URL, init?: RequestInit) =>
            await new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener(
                'abort',
                () => reject(init.signal?.reason),
                { once: true },
              );
            }),
        ) as unknown as typeof globalThis.fetch;
        const client = new DaemonClient({
          baseUrl: 'http://daemon',
          fetch,
          fetchTimeoutMs: 25,
        });
        const result = client
          .uploadWorkspaceFile({
            path: 'a.bin',
            data: new Uint8Array([1]),
          })
          .catch((error: unknown) => error);

        await vi.advanceTimersByTimeAsync(25);
        await expect(result).resolves.toMatchObject({ name: 'TimeoutError' });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // 【補足】timeoutMs: 0 は「タイムアウトなし」の意味。大きなファイルの長時間アップロード向け。
  // タイムアウト用シグナルが作られないので、記録される signal は null になる。
  it('allows timeoutMs 0 to disable the client timeout', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(201, uploadResult),
    );
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch,
      fetchTimeoutMs: 25,
    });
    await client.uploadWorkspaceFile({
      path: 'a.bin',
      data: new Uint8Array([1]),
      timeoutMs: 0,
    });
    expect(calls[0]?.signal).toBeNull();
  });

  // 【補足】XHR 経路で timeoutMs（17ms）が xhr.timeout に設定され、XHR の ontimeout 発火時に
  // fetch 経路と同じ名前の TimeoutError になること。偽 XHR は send() 直後に ontimeout を呼ぶ。
  it('applies an explicit timeout to progress uploads', async () => {
    class FakeXMLHttpRequest {
      static latest: FakeXMLHttpRequest | undefined;
      timeout = 0;
      status = 0;
      responseText = '';
      upload = { onprogress: null as ((event: ProgressEvent) => void) | null };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      ontimeout: (() => void) | null = null;
      onabort: (() => void) | null = null;

      constructor() {
        FakeXMLHttpRequest.latest = this;
      }

      open = vi.fn();
      setRequestHeader = vi.fn();
      abort() {
        this.onabort?.();
      }
      send() {
        this.ontimeout?.();
      }
    }

    vi.stubGlobal('XMLHttpRequest', FakeXMLHttpRequest);
    try {
      const client = new DaemonClient({ baseUrl: 'http://daemon' });
      const error = await client
        .uploadWorkspaceFile({
          path: 'a.bin',
          data: new Uint8Array([1]),
          timeoutMs: 17,
          onProgress: () => {},
        })
        .catch((caught: unknown) => caught);

      expect(FakeXMLHttpRequest.latest?.timeout).toBe(17);
      expect(error).toMatchObject({ name: 'TimeoutError' });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // 【補足】クライアント既定 30 秒があっても、timeoutMs: 0 を明示すれば XHR の timeout は 0（無制限）のまま。
  // 偽 XHR は send() 直後に成功（onload）する。
  it('keeps the XHR timeout disabled for timeoutMs 0 despite the client default', async () => {
    class FakeXMLHttpRequest {
      static latest: FakeXMLHttpRequest | undefined;
      timeout = 0;
      status = 201;
      responseText = JSON.stringify(uploadResult);
      upload = { onprogress: null as ((event: ProgressEvent) => void) | null };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      ontimeout: (() => void) | null = null;
      onabort: (() => void) | null = null;

      constructor() {
        FakeXMLHttpRequest.latest = this;
      }

      open() {}
      setRequestHeader() {}
      abort() {}
      send() {
        this.onload?.();
      }
    }

    vi.stubGlobal('XMLHttpRequest', FakeXMLHttpRequest);
    try {
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetchTimeoutMs: 30_000,
      });
      await client.uploadWorkspaceFile({
        path: 'a.bin',
        data: new Uint8Array([1]),
        timeoutMs: 0,
        onProgress: () => {},
      });
      expect(FakeXMLHttpRequest.latest?.timeout).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // 【補足】XHR 経路（onProgress 指定時）の詳細な挙動をまとめたグループ。
  describe('progress uploads over XMLHttpRequest', () => {
    // 【補足】テスト用の偽 XMLHttpRequest。
    // - latest: 最後に生成されたインスタンス。テストから取り出して onload 等を手動で発火させる。
    // - sendHook: send() 時に任意の処理（例: 例外を投げる）を差し込むためのフック。
    // - sentBody: send() に渡されたボディを記録し、変換されずに送られたかを確認する。
    // 実際の通信は行わず、status/responseText を設定してから onload を呼ぶことで応答を再現する。
    class FakeXMLHttpRequest {
      static latest: FakeXMLHttpRequest | undefined;
      static sendHook: ((xhr: FakeXMLHttpRequest) => void) | undefined;
      timeout = 0;
      status = 0;
      responseText = '';
      sentBody: unknown = undefined;
      upload = { onprogress: null as ((event: ProgressEvent) => void) | null };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      ontimeout: (() => void) | null = null;
      onabort: (() => void) | null = null;
      open = vi.fn();
      setRequestHeader = vi.fn();

      constructor() {
        FakeXMLHttpRequest.latest = this;
      }

      abort() {
        this.onabort?.();
      }
      send(body?: unknown) {
        this.sentBody = body;
        FakeXMLHttpRequest.sendHook?.(this);
      }
    }

    // 【補足】各テスト前に偽 XHR の状態をリセットしてグローバルに差し込み、テスト後に元に戻す。
    beforeEach(() => {
      FakeXMLHttpRequest.latest = undefined;
      FakeXMLHttpRequest.sendHook = undefined;
      vi.stubGlobal('XMLHttpRequest', FakeXMLHttpRequest);
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    // 【補足】XHR のリクエスト組み立て（open の URL/メソッド、ヘッダー、ボディ）と進捗イベントの変換を確認する。
    // lengthComputable が false（総量不明）の進捗イベントは onProgress に通知しない点も検証している。
    it('builds the request and maps upload progress events', async () => {
      const client = new DaemonClient({ baseUrl: 'http://daemon' });
      const data = new Uint8Array([1, 2, 3]);
      const progress: Array<{ loaded: number; total: number }> = [];

      const promise = client.uploadWorkspaceFile(
        {
          path: 'a.bin',
          data,
          onProgress: (event) => progress.push(event),
        },
        'client-1',
      );
      const xhr = FakeXMLHttpRequest.latest!;
      expect(xhr.open).toHaveBeenCalledWith(
        'POST',
        'http://daemon/file/upload?path=a.bin',
      );
      expect(xhr.setRequestHeader).toHaveBeenCalledWith(
        'Content-Type',
        'application/octet-stream',
      );
      expect(xhr.setRequestHeader).toHaveBeenCalledWith(
        'X-Qwen-Client-Id',
        'client-1',
      );
      expect(xhr.sentBody).toBe(data);

      xhr.upload.onprogress?.({
        lengthComputable: true,
        loaded: 2,
        total: 4,
      } as ProgressEvent);
      expect(progress).toEqual([{ loaded: 2, total: 4 }]);
      xhr.upload.onprogress?.({
        lengthComputable: false,
        loaded: 9,
        total: 0,
      } as ProgressEvent);
      expect(progress).toHaveLength(1);

      xhr.status = 201;
      xhr.responseText = JSON.stringify(uploadResult);
      xhr.onload?.();
      await expect(promise).resolves.toEqual(uploadResult);
    });

    // 【補足】XHR 経路でも 413 などの非 2xx 応答は、ボディを JSON パースした DaemonHttpError になること（fetch 経路と同じ）。
    it('rejects non-2xx responses with a parsed DaemonHttpError', async () => {
      const body = {
        errorKind: 'file_too_large',
        error: 'Request body too large (max 50 MiB)',
        status: 413,
        maxBytes: 52428800,
      };
      const client = new DaemonClient({ baseUrl: 'http://daemon' });

      const promise = client
        .uploadWorkspaceFile({
          path: 'big.bin',
          data: new Uint8Array([1]),
          onProgress: () => {},
        })
        .catch((caught: unknown) => caught);
      const xhr = FakeXMLHttpRequest.latest!;
      xhr.status = 413;
      xhr.responseText = JSON.stringify(body);
      xhr.onload?.();

      const error = await promise;
      expect(error).toBeInstanceOf(DaemonHttpError);
      expect((error as DaemonHttpError).status).toBe(413);
      expect((error as DaemonHttpError).body).toEqual(body);
    });

    // 【補足】XHR の onerror（接続失敗など）で 'network request failed' を含むエラーになること。
    it('rejects network failures', async () => {
      const client = new DaemonClient({ baseUrl: 'http://daemon' });

      const promise = client
        .uploadWorkspaceFile({
          path: 'a.bin',
          data: new Uint8Array([1]),
          onProgress: () => {},
        })
        .catch((caught: unknown) => caught);
      FakeXMLHttpRequest.latest!.onerror?.();

      const error = await promise;
      expect(error).toMatchObject({
        message: expect.stringContaining('network request failed'),
      });
    });

    // 【補足】AbortSignal で中断すると AbortError で reject され、signal に登録した abort リスナーが
    // removeEventListener で外されること。外さないと長寿命の signal にリスナーが溜まり
    // メモリリークや二重処理の原因になる。spyOn で add/remove の呼び出しを監視している。
    it('aborts on signal cancellation and detaches the abort listener', async () => {
      const client = new DaemonClient({ baseUrl: 'http://daemon' });
      const ctrl = new AbortController();
      const addSpy = vi.spyOn(ctrl.signal, 'addEventListener');
      const removeSpy = vi.spyOn(ctrl.signal, 'removeEventListener');

      const promise = client
        .uploadWorkspaceFile({
          path: 'a.bin',
          data: new Uint8Array([1]),
          signal: ctrl.signal,
          onProgress: () => {},
        })
        .catch((caught: unknown) => caught);

      ctrl.abort();
      await expect(promise).resolves.toMatchObject({ name: 'AbortError' });
      const registered = addSpy.mock.calls.find(
        ([type]) => type === 'abort',
      )?.[1];
      expect(registered).toBeTypeOf('function');
      expect(removeSpy).toHaveBeenCalledWith('abort', registered);
    });

    // 【補足】xhr.send() が同期的に例外を投げた場合（例: 転送済みで使えない ArrayBuffer＝detached buffer）でも、
    // その例外で reject され、abort リスナーも解除されること（例外経路での後片付け漏れ防止）。
    it('rejects and cleans up when xhr.send throws synchronously', async () => {
      const client = new DaemonClient({ baseUrl: 'http://daemon' });
      FakeXMLHttpRequest.sendHook = () => {
        throw new Error('detached buffer');
      };
      const ctrl = new AbortController();
      const addSpy = vi.spyOn(ctrl.signal, 'addEventListener');
      const removeSpy = vi.spyOn(ctrl.signal, 'removeEventListener');

      const error = await client
        .uploadWorkspaceFile({
          path: 'a.bin',
          data: new Uint8Array([1]),
          signal: ctrl.signal,
          onProgress: () => {},
        })
        .catch((caught: unknown) => caught);

      expect(error).toMatchObject({ message: 'detached buffer' });
      const registered = addSpy.mock.calls.find(
        ([type]) => type === 'abort',
      )?.[1];
      expect(registered).toBeTypeOf('function');
      expect(removeSpy).toHaveBeenCalledWith('abort', registered);
    });

    // 【補足】成功時にも abort リスナーが解除されること。
    it('detaches the abort listener after a successful upload settles', async () => {
      const client = new DaemonClient({ baseUrl: 'http://daemon' });
      const ctrl = new AbortController();
      const addSpy = vi.spyOn(ctrl.signal, 'addEventListener');
      const removeSpy = vi.spyOn(ctrl.signal, 'removeEventListener');

      const promise = client.uploadWorkspaceFile({
        path: 'a.bin',
        data: new Uint8Array([1]),
        signal: ctrl.signal,
        onProgress: () => {},
      });
      const xhr = FakeXMLHttpRequest.latest!;
      xhr.status = 201;
      xhr.responseText = JSON.stringify(uploadResult);
      xhr.onload?.();

      await expect(promise).resolves.toEqual(uploadResult);
      const registered = addSpy.mock.calls.find(
        ([type]) => type === 'abort',
      )?.[1];
      expect(registered).toBeTypeOf('function');
      expect(removeSpy).toHaveBeenCalledWith('abort', registered);
    });

    // 【補足】既に中断済みの signal を渡した場合は XHR を生成すらせずに AbortError で reject すること。
    it('rejects a pre-aborted signal before constructing an XHR', async () => {
      const client = new DaemonClient({ baseUrl: 'http://daemon' });
      const ctrl = new AbortController();
      ctrl.abort();

      await expect(
        client.uploadWorkspaceFile({
          path: 'a.bin',
          data: new Uint8Array([1]),
          signal: ctrl.signal,
          onProgress: () => {},
        }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(FakeXMLHttpRequest.latest).toBeUndefined();
    });

    // 【補足】ctrl.abort(reason) で渡した理由オブジェクトが、そのまま reject 値になること。
    it('propagates the caller abort reason on a pre-aborted signal', async () => {
      const client = new DaemonClient({ baseUrl: 'http://daemon' });
      const sentinel = new Error('sentinel');
      const ctrl = new AbortController();
      ctrl.abort(sentinel);

      await expect(
        client.uploadWorkspaceFile({
          path: 'a.bin',
          data: new Uint8Array([1]),
          signal: ctrl.signal,
          onProgress: () => {},
        }),
      ).rejects.toBe(sentinel);
    });

    it('propagates the caller abort reason through xhr abort', async () => {
      // Matches the fetch transport (AbortSignal.any carries the reason):
      // callers keying on `err === reason` must see the same rejection
      // whether or not progress reporting selected the XHR path.
      // （訳）fetch 経路（AbortSignal.any が理由を引き継ぐ）と挙動を合わせる。
      // `err === reason` で判定する呼び出し側は、進捗表示のために XHR 経路が選ばれたかどうかに
      // 関わらず、同じ reject 値を受け取れなければならない。
      const client = new DaemonClient({ baseUrl: 'http://daemon' });
      const sentinel = new Error('sentinel');
      const ctrl = new AbortController();

      const promise = client
        .uploadWorkspaceFile({
          path: 'a.bin',
          data: new Uint8Array([1]),
          signal: ctrl.signal,
          onProgress: () => {},
        })
        .catch((caught: unknown) => caught);
      expect(FakeXMLHttpRequest.latest).toBeDefined();

      ctrl.abort(sentinel);
      await expect(promise).resolves.toBe(sentinel);
    });

    // 【補足】XHR 経路でも 200 + HTML（プロキシの割り込みページ等）は fetch 経路と同じラベル付きエラーにすること。
    it('rejects a 2xx response with a non-JSON body like the fetch path', async () => {
      const client = new DaemonClient({ baseUrl: 'http://daemon' });

      const promise = client
        .uploadWorkspaceFile({
          path: 'a.bin',
          data: new Uint8Array([1]),
          onProgress: () => {},
        })
        .catch((caught: unknown) => caught);
      const xhr = FakeXMLHttpRequest.latest!;
      xhr.status = 200;
      xhr.responseText = '<html>interstitial</html>';
      xhr.onload?.();

      const error = await promise;
      expect(error).toMatchObject({
        message: expect.stringContaining('invalid upload response body'),
      });
    });

    // 【補足】XHR 経路でも path を欠いた成功応答は不正応答として扱うこと。
    it('rejects a 2xx response whose JSON body is missing path', async () => {
      const client = new DaemonClient({ baseUrl: 'http://daemon' });

      const promise = client
        .uploadWorkspaceFile({
          path: 'a.bin',
          data: new Uint8Array([1]),
          onProgress: () => {},
        })
        .catch((caught: unknown) => caught);
      const xhr = FakeXMLHttpRequest.latest!;
      xhr.status = 200;
      xhr.responseText = JSON.stringify({});
      xhr.onload?.();

      const error = await promise;
      expect(error).toMatchObject({
        message: expect.stringContaining('invalid upload response body'),
      });
    });

    // 【補足】XHR 経路でも Blob を変換せずそのまま send() に渡すこと。
    it('sends Blob bodies untouched on the XHR path', async () => {
      const client = new DaemonClient({ baseUrl: 'http://daemon' });
      const data = new Blob(['blob-bytes']);

      const promise = client.uploadWorkspaceFile({
        path: 'a.bin',
        data,
        onProgress: () => {},
      });
      const xhr = FakeXMLHttpRequest.latest!;
      expect(xhr.sentBody).toBe(data);
      xhr.status = 201;
      xhr.responseText = JSON.stringify(uploadResult);
      xhr.onload?.();
      await expect(promise).resolves.toEqual(uploadResult);
    });

    // 【補足】timeoutMs 省略時は XHR にもクライアント既定の fetchTimeoutMs（30 秒）が設定されること。
    it('inherits the client timeout on the XHR when timeoutMs is omitted', async () => {
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetchTimeoutMs: 30_000,
      });

      const promise = client.uploadWorkspaceFile({
        path: 'a.bin',
        data: new Uint8Array([1]),
        onProgress: () => {},
      });
      const xhr = FakeXMLHttpRequest.latest!;
      xhr.status = 201;
      xhr.responseText = JSON.stringify(uploadResult);
      xhr.onload?.();

      await expect(promise).resolves.toEqual(uploadResult);
      expect(xhr.timeout).toBe(30_000);
    });
  });
});
