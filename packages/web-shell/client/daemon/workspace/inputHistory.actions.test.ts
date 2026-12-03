/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDaemonWorkspaceActions } from './actions.js';

// 【補足】このファイルの役割: actions.ts の createDaemonWorkspaceActions() が作る操作群のうち、
// 入力履歴（プロンプトやシェルコマンドの過去入力。↑キーで呼び出す履歴）の取得 loadInputHistory と
// 記録 recordInputHistory の単体テスト。主な利用元は client/hooks/useComposerCore.ts。
// これらは DaemonClient（SDK）ではなく fetch で REST を直接呼ぶため、グローバルの fetch をモックに差し替え、
// 送られた URL・ヘッダー・ボディと、レスポンスの変換結果を検証する。
// 検証の観点:
//   1. ワークスペース指定なし → /workspace/...（プライマリ）、workspaceId あり → /workspaces/<id>/...（URL エンコード）
//   2. ETag による条件付き取得（If-None-Match → 304 なら { notModified: true }）
//   3. デーモンが拒否（403 など）したらエラーメッセージ付きで例外にする

// 【補足】テスト用の actions を作るヘルパー。getClient はダミー（`as never` で型を合わせるだけ）で、
// 入力履歴の操作は fetch しか使わないため中身は不要。token を渡すと Authorization ヘッダーに載る。
function makeActions(token?: string) {
  return createDaemonWorkspaceActions({
    getClient: () => ({}) as never,
    getWorkspaceCwd: () => '/ws',
    baseUrl: '',
    token,
  });
}

describe('input history workspace actions', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  // 【補足】vi.stubGlobal でグローバルの fetch をモックに置き換え、afterEach で元に戻す。
  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // 【補足】3 回の取得を順に検証する:
  //   1. プライマリのプロンプト履歴を取得（200）→ notModified: false とデータ
  //   2. 前回の ETag（'"v1:rev1"'）を ifNoneMatch で送る → 304 → { notModified: true }（呼び出し側はキャッシュを使う）
  //   3. workspaceId 'ws/2' のシェル履歴を limit 付きで取得 → '/' が %2F にエンコードされた修飾ルートを使う
  // 最後に、2 回目のリクエストに Bearer トークンと If-None-Match ヘッダーが付いていることも確認する。
  it('loads primary and workspace-qualified input history with ETag and 304 support', async () => {
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          kind: 'prompt',
          entries: ['from desktop'],
          revision: 'rev1',
        }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 304,
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          kind: 'shell',
          entries: ['git status'],
          revision: 'rev2',
        }),
      });

    const actions = makeActions('tok');
    expect(await actions.loadInputHistory({ kind: 'prompt' })).toEqual({
      notModified: false,
      kind: 'prompt',
      entries: ['from desktop'],
      revision: 'rev1',
    });

    expect(
      await actions.loadInputHistory({
        kind: 'prompt',
        ifNoneMatch: '"v1:rev1"',
      }),
    ).toEqual({ notModified: true });

    expect(
      await actions.loadInputHistory({
        kind: 'shell',
        limit: 50,
        workspaceId: 'ws/2',
      }),
    ).toEqual({
      notModified: false,
      kind: 'shell',
      entries: ['git status'],
      revision: 'rev2',
    });

    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      '/workspace/input-history?kind=prompt',
      '/workspace/input-history?kind=prompt',
      '/workspaces/ws%2F2/input-history?kind=shell&limit=50',
    ]);
    const secondHeaders = new Headers(
      (fetchMock.mock.calls[1][1] as RequestInit).headers,
    );
    expect(secondHeaders.get('authorization')).toBe('Bearer tok');
    expect(secondHeaders.get('if-none-match')).toBe('"v1:rev1"');
  });

  // 【補足】このタブで入力された履歴を POST でデーモンに記録すること、workspaceId の有無で
  // プライマリ/修飾ルートを使い分けること、ボディが { kind, entry } の JSON であることを検証する。
  // デーモンに記録することで、別のタブやデスクトップ版などと履歴を共有できる。
  it('posts local input history entries to primary and qualified routes', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        kind: 'prompt',
        entries: ['/clear'],
        revision: 'rev3',
      }),
    });

    const actions = makeActions('tok');
    await actions.recordInputHistory({ kind: 'prompt', entry: '/clear' });
    await actions.recordInputHistory({
      kind: 'prompt',
      entry: '/recap',
      workspaceId: 'ws-2',
    });

    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      '/workspace/input-history',
      '/workspaces/ws-2/input-history',
    ]);
    const firstInit = fetchMock.mock.calls[0][1] as RequestInit;
    expect(firstInit.method).toBe('POST');
    expect(JSON.parse(firstInit.body as string)).toEqual({
      kind: 'prompt',
      entry: '/clear',
    });
  });

  // 【補足】信頼されていないワークスペース（untrusted_workspace）で 403 が返った場合に、
  // デーモンのエラーメッセージを含む例外になることを検証する（黙って空の履歴にしない）。
  it('throws on daemon refusal', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 403,
      json: async () => ({
        error: 'Workspace is not trusted.',
        code: 'untrusted_workspace',
      }),
    });
    await expect(
      makeActions().loadInputHistory({
        kind: 'prompt',
        workspaceId: 'untrusted',
      }),
    ).rejects.toThrow(/not trusted/);
  });
});
