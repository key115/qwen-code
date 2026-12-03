import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';

// 【補足】このファイルの役割: ワークスペース単位のファイル削除 API
// （WorkspaceDaemonClient.deleteWorkspaceFile()。src/daemon/DaemonClient.ts）のテスト。
// client.workspaceByCwd(cwd) で「特定ワークスペースに限定したクライアント」を作り、
// そこから削除を呼ぶと、ワークスペースのパスを URL エンコードした
// `POST /workspaces/<cwd>/file/delete` が送られることを確認する。

describe('workspace-qualified file deletion', () => {
  // 【補足】空白を含むパスも正しくエンコード（`%2F`、`%20`）され、本文に削除対象パス、
  // ヘッダーに認証トークンとクライアント ID（第 2 引数 'viewer'）が載ること。
  it('sends an authenticated REST mutation to the exact workspace', async () => {
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ kind: 'file_delete', path: 'notes draft.md' }),
          { headers: { 'content-type': 'application/json' } },
        ),
    );
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      token: 'secret',
      fetch,
    });
    await client
      .workspaceByCwd('/work with space')
      .deleteWorkspaceFile('notes draft.md', 'viewer');
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, options] = fetch.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe(
      'http://daemon/workspaces/%2Fwork%20with%20space/file/delete',
    );
    expect(options.method).toBe('POST');
    expect(JSON.parse(String(options.body))).toEqual({
      path: 'notes draft.md',
    });
    expect(new Headers(options.headers).get('authorization')).toBe(
      'Bearer secret',
    );
    expect(new Headers(options.headers).get('x-qwen-client-id')).toBe('viewer');
  });

  // 【補足】デーモンが 403（削除拒否）を返したら、成功扱いにせずエラーメッセージ付きで reject する。
  // 誤って成功扱いすると、UI 上はファイルが消えたように見えて実際は残っている状態になる。
  it('propagates refusal rather than treating it as deletion', async () => {
    const fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: 'Deletion denied' }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await expect(
      client.workspaceByCwd('/work').deleteWorkspaceFile('keep.txt'),
    ).rejects.toThrow('Deletion denied');
  });
});
