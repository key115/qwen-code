/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import type { DaemonTransport } from '../../src/daemon/DaemonTransport.js';

// 【補足】このファイルの役割: ワークスペース単位のファイル書き込み・ディレクトリ作成・
// ディレクトリ削除 API（WorkspaceDaemonClient の writeWorkspaceFile / createWorkspaceDirectory /
// deleteWorkspaceDirectory。src/daemon/DaemonClient.ts）のテスト。
// これらはトランスポートが ACP でも素の REST（restFetch）で
// `POST /workspaces/<cwd>/<操作>` を送ること、そして失敗時に別経路
// （legacy-primary: ワークスペース指定なしの旧来ルート）へ勝手に再試行しないことを確認する。

describe('workspace file and directory mutations', () => {
  // 【補足】3 種類の操作を同じ手順で検証する。transportFetch（JSON-RPC 経路）は 404 を返すよう
  // にしてあり、呼ばれていないことを確認することで「REST 経路を使っている」ことを保証する。
  // 非 ASCII（'新 item'）と空白入りのパスも正しく本文・URL に載ることを見ている。
  it.each(['file', 'directory', 'directory deletion'])(
    'uses authenticated qualified REST for %s',
    async (kind) => {
      const restFetch = vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              kind:
                kind === 'file'
                  ? 'file_write'
                  : kind === 'directory'
                    ? 'directory_create'
                    : 'directory_delete',
              path: '新 item',
            }),
            {
              status: kind === 'directory deletion' ? 200 : 201,
              headers: { 'content-type': 'application/json' },
            },
          ),
      );
      const transportFetch = vi.fn(
        async () => new Response(null, { status: 404 }),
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
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        token: 'secret',
        transport,
      });
      const workspace = client.workspaceByCwd('/work with space');
      if (kind === 'file') {
        await workspace.writeWorkspaceFile(
          { path: '新 item', content: '', mode: 'create' },
          'client-1',
        );
      } else if (kind === 'directory') {
        await expect(
          workspace.createWorkspaceDirectory('新 item', 'client-1'),
        ).resolves.toBeUndefined();
      } else {
        await expect(
          workspace.deleteWorkspaceDirectory('新 item', 'client-1'),
        ).resolves.toBeUndefined();
      }
      expect(transportFetch).not.toHaveBeenCalled();
      const [url, init] = restFetch.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];
      expect(url).toBe(
        `http://daemon/workspaces/%2Fwork%20with%20space/${kind === 'file' ? 'file/write' : kind === 'directory' ? 'directory/create' : 'directory/delete'}`,
      );
      expect(init.method).toBe('POST');
      const headers = new Headers(init.headers);
      expect(headers.get('Authorization')).toBe('Bearer secret');
      expect(headers.get('x-qwen-client-id')).toBe('client-1');
      expect(headers.get('content-type')).toBe('application/json');
      expect(JSON.parse(String(init.body))).toEqual(
        kind === 'file'
          ? { path: '新 item', content: '', mode: 'create' }
          : { path: '新 item' },
      );
    },
  );

  // 【補足】既に存在する（409）場合は、そのままエラーとして返し、fetch は 1 回だけ
  // （別ルートでの再試行をしない）。再試行すると別のワークスペースに作ってしまう恐れがある。
  it('surfaces directory collisions without a legacy-primary retry', async () => {
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            error: 'already exists',
            errorKind: 'file_already_exists',
          }),
          { status: 409 },
        ),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await expect(
      client.workspaceById('owner').createWorkspaceDirectory('taken'),
    ).rejects.toMatchObject({ status: 409 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  // 【補足】削除対象が無い（404）場合も同様に、再試行せずそのままエラーとして返す。
  it('surfaces directory deletion failures without a legacy-primary retry', async () => {
    const fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: 'not found' }), { status: 404 }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await expect(
      client.workspaceById('owner').deleteWorkspaceDirectory('missing'),
    ).rejects.toMatchObject({ status: 404 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
