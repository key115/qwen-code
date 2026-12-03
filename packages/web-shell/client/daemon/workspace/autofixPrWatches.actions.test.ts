/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDaemonWorkspaceActions } from './actions.js';

// 【補足】このファイルの役割: ./actions.ts の listAutofixPrWatches()（`/autofix-pr` コマンドが
// 監視中の PR 一覧を daemon から読む REST 呼び出し）の単体テスト。
// グローバルの fetch をモックに差し替え、次の 3 点を検証する。
// 1. ワークスペース ID の有無で URL（ルート）が正しく切り替わること
// 2. トークンが Authorization: Bearer ヘッダーとして送られること
// 3. 形の崩れた応答は安全な既定値に正規化し、エラー応答（403 など）は例外にすること
// 関連: ./types.ts の DaemonAutofixPrWatchList（応答の型）。

// 【補足】テスト用に actions を生成するヘルパー。getClient が返す `{}` はダミーの DaemonClient。
// listAutofixPrWatches は requireClient() で「クライアントが存在するか」だけを確認し、実際の通信は
// fetch（requestRest 経由）で行うため、中身は空でよい。`as never` は型チェックを黙らせるための
// キャスト（Java でいう無理なダウンキャストに近い。テスト専用の手法）。
function makeActions(token?: string) {
  return createDaemonWorkspaceActions({
    getClient: () => ({}) as never,
    getWorkspaceCwd: () => '/ws',
    baseUrl: '',
    token,
  });
}

describe('autofix-pr watch workspace actions', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  // 【補足】各テストの前にグローバル fetch をモック（vi.stubGlobal）へ置き換え、後で元に戻す。
  // 実ネットワークに出ずに「どの URL・ヘッダーで呼ばれたか」を記録し、応答を自由に作るため。
  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // 【補足】プライマリ（daemon 起動時のワークスペース）は workspaceId なしの `/autofix-pr/watches`、
  // 他のワークスペースは `/workspaces/<id>/autofix-pr/watches` を使うことを確認する。
  // ID に含まれる `/` が `%2F` に URL エンコードされること（パスの区切りと誤解されないこと）も見ている。
  it('reads the primary by its own route and another workspace by its id', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        v: 1,
        available: true,
        now: '2026-10-27T00:00:00.000Z',
        watches: [{ pr: 12 }],
      }),
    });
    const actions = makeActions('tok');
    expect(await actions.listAutofixPrWatches()).toEqual({
      available: true,
      now: '2026-10-27T00:00:00.000Z',
      watches: [{ pr: 12 }],
    });
    await actions.listAutofixPrWatches('w/1');
    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      '/autofix-pr/watches',
      '/workspaces/w%2F1/autofix-pr/watches',
    ]);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer tok');
  });

  // 【補足】前半: watches が配列でない・available が無いなど壊れた応答でも、例外にせず
  // { available: false, watches: [] } という「正しい形」に正規化されること（UI が落ちないため）。
  // 後半: 非 2xx 応答（ここでは信頼されていないワークスペースへの 403）は、daemon のエラーメッセージを
  // 含む例外として呼び出し側に伝わること。
  it('keeps a malformed answer to its shape, and throws on a refusal', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ v: 1, watches: 'x', unreadable: 3 }),
    });
    expect(await makeActions().listAutofixPrWatches()).toEqual({
      available: false,
      watches: [],
    });
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 403,
      json: async () => ({
        error: 'Workspace is not trusted.',
        code: 'untrusted_workspace',
      }),
    });
    await expect(makeActions().listAutofixPrWatches('w')).rejects.toThrow(
      /not trusted/,
    );
  });
});
