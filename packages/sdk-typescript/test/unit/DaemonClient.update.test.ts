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
import type { DaemonTransport } from '../../src/daemon/DaemonTransport.js';
import type { DaemonUpdateStatus } from '../../src/daemon/index.js';

// 【補足】このファイルの役割: DaemonClient のデーモン自己更新 API
// （daemonUpdateStatus / prepareDaemonUpdate / restartDaemonForUpdate）のユニットテスト。
// - 検証の中心は「ACP トランスポート（WebSocket 等）が設定されていても、更新系 API は必ず
//   認証付きの REST（HTTP fetch）で送られる」こと。実装側（src/daemon/DaemonClient.ts）では
//   jsonRequest(..., { mode: 'rest' }) によってトランスポートを経由しないよう固定されている。
// - 主な利用者: packages/web-shell のサイドバー更新ボタン（UpdateControl）など。
// - 【推測】更新処理中はデーモン再起動で WebSocket 接続が切れるため、単発で完結する REST に寄せている。

// 【補足】テスト用の DaemonClient を組み立てるヘルパー。
// - fetch: REST 経路用のモック。常に reply を JSON で、指定の HTTP ステータスで返す。
// - transport: ACP WebSocket トランスポート（type: 'acp-ws'）を装ったスタブ。
//   その fetch は呼ばれたら reject するので、「更新 API がトランスポート側に流れていない」ことを
//   toHaveBeenCalled で確認できる。
// - `async *subscribeEvents() {}` は何もイベントを出さない非同期ジェネレーター（Java の Iterator に近いが
//   for await で回す非同期版）。インターフェースを満たすためだけに置いている。

function makeClient(reply: DaemonUpdateStatus, status = 200) {
  const fetch = vi.fn(
    async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(JSON.stringify(reply), {
        status,
        headers: { 'Content-Type': 'application/json' },
      }),
  );
  const transport: DaemonTransport = {
    type: 'acp-ws',
    supportsReplay: false,
    connected: true,
    fetch: vi.fn().mockRejectedValue(new Error('Updates must use REST')),
    async *subscribeEvents() {},
    dispose: vi.fn(),
  };
  const client = new DaemonClient({
    baseUrl: 'http://daemon',
    token: 'secret',
    fetch,
    transport,
  });
  return { client, fetch, transport };
}

// 【補足】デーモン更新クライアント API の一連の検証。
describe('daemon update client', () => {
  // 【補足】状態確認（GET /daemon/update）が REST で送られ、Bearer トークンが付くこと、
  // refresh=true 指定時はクエリ文字列 `?refresh=true`（キャッシュ済みのリリース確認を無視）が
  // 付くこと、ACP トランスポートの fetch が一度も使われないことを確認する。
  it('checks status through authenticated REST even with an ACP transport', async () => {
    const status: DaemonUpdateStatus = {
      state: 'available',
      currentVersion: '1.0.0',
      latestVersion: '2.0.0',
      canInstall: true,
    };
    const { client, fetch, transport } = makeClient(status);
    await expect(client.daemonUpdateStatus()).resolves.toEqual(status);
    expect(fetch.mock.calls[0]?.[0]).toBe('http://daemon/daemon/update');
    expect(
      new Headers(fetch.mock.calls[0]?.[1]?.headers).get('Authorization'),
    ).toBe('Bearer secret');
    await client.daemonUpdateStatus(true);
    expect(fetch.mock.calls[1]?.[0]).toBe(
      'http://daemon/daemon/update?refresh=true',
    );
    expect(transport.fetch).not.toHaveBeenCalled();
    client.dispose();
  });

  // 【補足】it.each は同じテストを引数違いで繰り返す（JUnit の @ParameterizedTest 相当）。
  // `as const` で配列要素をリテラル型 'prepare' | 'restart' に固定し、action の型を絞っている。
  // prepare（新リリースのダウンロード・検証）と restart（有効化して再起動）が、
  // どちらも空ボディ `{}` の POST・Bearer 認証付き・REST 経路で送られることを確認する。
  // 202 Accepted は「受け付けたが処理は非同期で継続中」を表すステータス。
  it.each(['prepare', 'restart'] as const)(
    'sends an empty authenticated REST %s request',
    async (action) => {
      const status: DaemonUpdateStatus = {
        state: action === 'prepare' ? 'installing' : 'restarting',
        latestVersion: '2.0.0',
        canInstall: false,
      };
      const { client, fetch, transport } = makeClient(status, 202);
      await expect(
        action === 'prepare'
          ? client.prepareDaemonUpdate()
          : client.restartDaemonForUpdate(),
      ).resolves.toEqual(status);
      const [url, init] = fetch.mock.calls[0]!;
      expect(url).toBe(`http://daemon/daemon/update/${action}`);
      expect(init?.method).toBe('POST');
      expect(init?.body).toBe('{}');
      expect(new Headers(init?.headers).get('Authorization')).toBe(
        'Bearer secret',
      );
      expect(transport.fetch).not.toHaveBeenCalled();
      client.dispose();
    },
  );

  // 【補足】更新できない環境（409 Conflict など）でエラーが握りつぶされず、
  // DaemonHttpError として呼び出し側に伝わることを確認する。UI が「更新不可」を表示するために必要。
  it('preserves HTTP errors from unsupported or unauthorized installations', async () => {
    const { client } = makeClient(
      { state: 'unavailable', canInstall: false },
      409,
    );
    await expect(client.prepareDaemonUpdate()).rejects.toBeInstanceOf(
      DaemonHttpError,
    );
    client.dispose();
  });
});
