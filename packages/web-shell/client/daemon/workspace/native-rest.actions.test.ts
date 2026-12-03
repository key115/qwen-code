/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DaemonClient } from '@qwen-code/sdk/daemon';
import type { DaemonTransport } from '@qwen-code/sdk/daemon';
import { expect, it, vi } from 'vitest';
import { createDaemonWorkspaceActions } from './actions';

// 【補足】このファイルの役割: actions.ts の createDaemonWorkspaceActions() のうち、SDK のメソッドではなく
// REST を直接組み立てて送る操作（glob 検索・スケジュールタスク・goal 一覧・Channel QR ログイン解放）の単体テスト。
// 「ネイティブ REST」とは DaemonClient の transport.restFetch を通す素の HTTP 呼び出しのこと。
// 検証の観点:
//   1. デーモンの URL にパス接頭辞（例: https://daemon/prefix/）があっても、末尾スラッシュの有無に関係なく正しく連結されること
//   2. ワークスペース ID やタスク ID などの値が URL エンコードされ、パスを壊さないこと（'/' → %2F、空白 → %20）
//   3. Authorization・Content-Type・x-qwen-client-id などのヘッダーが正しく付くこと
//   4. ACP 用の通信（transport.fetch）を誤って使わないこと
// 本物の DaemonClient を作り、transport だけをモックに差し替えて送信内容を観察している。

// 【補足】テスト用の DaemonClient と actions を作るヘルパー。
//   - restFetch: REST 呼び出しの送信先モック（既定は空 JSON '{}' を返す）
//   - acpFetch: ACP（Agent Client Protocol）通信用 fetch のモック。REST 操作では呼ばれないはず
// `as unknown as DaemonTransport` は、必要なメソッドだけ持つモックを型に合わせるための二段キャスト。
function setup(baseUrl: string) {
  const restFetch = vi.fn().mockResolvedValue(new Response('{}'));
  const acpFetch = vi.fn();
  const client = new DaemonClient({
    baseUrl,
    token: 'secret',
    transport: { restFetch, fetch: acpFetch } as unknown as DaemonTransport,
  });
  const actions = createDaemonWorkspaceActions({
    baseUrl,
    token: 'secret',
    getClient: () => client,
    getWorkspaceCwd: () => '/primary',
  });
  return { actions, restFetch, acpFetch };
}

// 【補足】接頭辞付き URL（末尾スラッシュあり）で glob 検索を呼び、パスが /prefix/glob になり、
// パターン・cwd（空白入り）・includeIgnored（false → '0'）がクエリに正しく入り、Bearer トークンが付くことを検証する。
it('preserves a prefixed daemon URL and encoded glob query on native REST', async () => {
  const { actions, restFetch, acpFetch } = setup('https://daemon/prefix/');
  restFetch.mockResolvedValueOnce(
    new Response(JSON.stringify({ matches: ['src/a.ts'] })),
  );
  await expect(
    actions.globWorkspace('src/*.ts', {
      cwd: '/secondary a',
      includeIgnored: false,
    }),
  ).resolves.toEqual({ matches: ['src/a.ts'] });
  const [input, init] = restFetch.mock.calls[0];
  const url = new URL(input);
  expect(url.pathname).toBe('/prefix/glob');
  expect(url.searchParams.get('pattern')).toBe('src/*.ts');
  expect(url.searchParams.get('cwd')).toBe('/secondary a');
  expect(url.searchParams.get('includeIgnored')).toBe('0');
  expect(new Headers(init.headers).get('authorization')).toBe('Bearer secret');
  expect(acpFetch).not.toHaveBeenCalled();
});

// 【補足】別ワークスペース（'/secondary b'）のスケジュールタスク更新が、そのワークスペースの修飾ルート
// /workspaces/<エンコード済み cwd>/scheduled-tasks/<エンコード済み id> への PATCH（JSON ボディ）になることを検証する。
// エンコードを忘れるとタスク ID 'task/a' の '/' がパス区切りと解釈され、別のルートに届いてしまう。
it('keeps a scheduled-task write scoped to its encoded non-primary workspace', async () => {
  const { actions, restFetch, acpFetch } = setup('https://daemon/prefix');
  await actions.updateScheduledTask(
    'task/a',
    { enabled: false },
    '/secondary b',
  );
  const [url, init] = restFetch.mock.calls[0];
  expect(url).toBe(
    'https://daemon/prefix/workspaces/%2Fsecondary%20b/scheduled-tasks/task%2Fa',
  );
  expect(init.method).toBe('PATCH');
  expect(JSON.parse(init.body)).toEqual({ enabled: false });
  expect(new Headers(init.headers).get('content-type')).toBe(
    'application/json',
  );
  expect(acpFetch).not.toHaveBeenCalled();
});

// 【補足】所有セッション指定（expectedSessionId）付きの削除を検証する。デーモンの capabilities に
// 'scheduled_task_owner_selection' がある（= 所有者ガードに対応）ことを確認したうえで、
// 接頭辞付き URL でも expectedSessionId がクエリに載る（別セッションが所有するタスクを誤って消さない）ことを確認する。
// capabilities の取得経路がどちらでも同じ応答になるよう、acpFetch と restFetch の両方に capabilities を返させている。
it('keeps the scheduled-task owner guard on a prefixed native REST URL', async () => {
  const { actions, restFetch, acpFetch } = setup('https://daemon/prefix/');
  const capabilities = new Response(
    JSON.stringify({
      v: 1,
      mode: 'native',
      modelServices: [],
      features: ['scheduled_task_owner_selection'],
    }),
  );
  acpFetch.mockResolvedValue(capabilities.clone());
  restFetch.mockImplementation(async (input) =>
    new URL(input).pathname.endsWith('/capabilities')
      ? capabilities.clone()
      : new Response('{}'),
  );
  await actions.deleteScheduledTask('task/a', '/secondary b', 'session/a');
  const url = new URL(restFetch.mock.calls[0][0]);
  expect(url.pathname).toBe(
    '/prefix/workspaces/%2Fsecondary%20b/scheduled-tasks/task%2Fa',
  );
  expect(url.searchParams.get('expectedSessionId')).toBe('session/a');
});

// 【補足】baseUrl が空（同一オリジンで相対パスを使う構成）でも goal 一覧は '/goals' に送られ、
// 503 の際はサーバーのエラーメッセージ（'Unavailable goal'）を含む例外になることを検証する。
it('retains the existing server error for a native goal request on an empty base URL', async () => {
  const { actions, restFetch } = setup('');
  restFetch.mockResolvedValueOnce(
    new Response(JSON.stringify({ error: 'Unavailable goal' }), {
      status: 503,
    }),
  );
  await expect(actions.listGoals()).rejects.toThrow('Unavailable goal');
  expect(restFetch.mock.calls[0][0]).toBe('/goals');
});

it('sends the QR-login release as a keepalive DELETE scoped to its workspace', async () => {
  // keepalive is the whole point: the release fires from pagehide, so the
  // request has to outlive the document. Without it the abandonment path leaks.
  //
  // 日本語
  // keepalive こそが肝心: release（解放）は pagehide（タブを閉じる/離れる）から送られるので、
  // リクエストはドキュメントの破棄後も生き残らなければならない。keepalive が無いと、
  // ページを放棄したときの後始末経路が漏れる（ログインがデーモン側に残り続ける）。
  const { actions, restFetch, acpFetch } = setup('https://daemon/prefix');
  await actions.channelQrLogin.release('login/1', 'tab-a', '/secondary b');
  const [url, init] = restFetch.mock.calls[0];
  expect(url).toBe(
    'https://daemon/prefix/workspaces/%2Fsecondary%20b/channel-qr-logins/login%2F1',
  );
  expect(init.method).toBe('DELETE');
  expect(init.keepalive).toBe(true);
  expect(new Headers(init.headers).get('x-qwen-client-id')).toBe('tab-a');
  expect(new Headers(init.headers).get('authorization')).toBe('Bearer secret');
  expect(acpFetch).not.toHaveBeenCalled();
});

// 【補足】タブの識別子（clientId）が無い場合は x-qwen-client-id ヘッダー自体を付けない（推測値を送らない）こと、
// それでも keepalive は付くことを検証する。
it('omits the client id header when no tab identity is attached', async () => {
  const { actions, restFetch } = setup('https://daemon/prefix');
  await actions.channelQrLogin.release('login-1', undefined, '/secondary b');
  const [, init] = restFetch.mock.calls[0];
  expect(init.keepalive).toBe(true);
  expect(new Headers(init.headers).get('x-qwen-client-id')).toBeNull();
});
