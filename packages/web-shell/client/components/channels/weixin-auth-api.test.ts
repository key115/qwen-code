/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: ./weixin-auth-api.ts（WeChat ログイン用デーモン REST API の薄いクライアント）の単体テスト。
// - デーモンへの送信関数 createDaemonRestRequest をモックし、各ラッパー関数が組み立てる HTTP メソッド・パス・
//   Authorization ヘッダー、タイムアウト値、404 / エラー応答の解釈を検証する。
// - 実際のサーバー側ルートは packages/cli/src/serve/routes/weixin-auth.ts。そちらとの契約（パスやタイムアウトの
//   大小関係）がずれると、./WeixinLoginPanel.tsx のログイン UI が静かに壊れるため、ここで固定している。

// The helper's only job is the client-side half of the daemon contract: the
// method and path each wrapper builds, and how a 404 is read. A wrong path here
// would silently turn the panel's cancel into a 404 and bring back the orphan
// flow, so the wiring is pinned rather than assumed.
//
// 日本語
// このヘルパーの唯一の仕事は、デーモンとの契約のうちクライアント側の半分 — 各ラッパーが組み立てるメソッドとパス、
// そして 404 の解釈 — である。ここでパスを間違えると、パネルのキャンセル操作が静かに 404 になり、
// 孤児（orphan）フロー問題が再発してしまう。だから配線は「たぶん合っている」と仮定せず、テストで固定している。
// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される変数を作るための仕組み。vi.mock は
// ファイル先頭へ巻き上げ（hoist）られるため、通常の const をファクトリ内で参照すると未初期化になる。
// ここでは createDaemonRestRequest が常に同じモック関数 restRequest を返すようにし、呼び出し内容を記録させる。
const restRequest = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock('../../daemon/rest-request.js', () => ({
  createDaemonRestRequest: () => restRequest,
}));

// 【補足】モック登録後に動的 import（top-level await）で対象モジュールを読み込む。静的 import でも vi.mock は
// 巻き上げられるが、ここでは読み込み順を明示している。
const {
  cancelWeixinLoginFlow,
  getWeixinAccountStatus,
  getWeixinLoginFlow,
  revokeWeixinLogin,
  startWeixinLogin,
  WeixinAuthError,
} = await import('./weixin-auth-api');

// 【補足】テスト用の接続先（WeixinAuthTarget）。token を渡すと Authorization: Bearer ヘッダーが付く。
const target = {
  baseUrl: 'http://127.0.0.1:4170',
  token: 'tok',
};

// 【補足】次の 1 回の restRequest 呼び出しが返す疑似 Response を登録する。ok / status / statusText / text() だけを
// 持つ最小限のオブジェクトを `as unknown as Response` で Response 型に見せかけている（TS の二段キャスト。
// 直接 `as Response` だと型が離れすぎてコンパイルエラーになるため unknown を経由する）。
// body が undefined なら空文字列の本文（204 などを想定）になる。
function respond(body: unknown, init: { status?: number } = {}) {
  const status = init.status ?? 200;
  restRequest.mockResolvedValueOnce({
    ok: status >= 200 && status < 300,
    status,
    statusText: `HTTP ${status}`,
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
  } as unknown as Response);
}

// 【補足】最後の restRequest 呼び出しから、パス・メソッド・Authorization ヘッダーを取り出す。
// `.at(-1)` は配列の末尾要素、`?.` はオプショナルチェーン（null/undefined なら undefined を返す）。
function called() {
  const last = restRequest.mock.calls.at(-1);
  return {
    path: last?.[0],
    method: last?.[1]?.method,
    authorization: new Headers(last?.[1]?.headers).get('authorization'),
  };
}

// 【補足】weixin-auth-api.ts の各公開関数とデーモンのルートとの対応（配線）を検証するテスト群。
describe('weixin auth API wiring', () => {
  it('gives the mint-backed start its own budget, not the poll budget', async () => {
    // The start handler awaits the upstream QR mint, which the daemon allows
    // 30 s. On the shared 15 s poll budget a 16–30 s mint aborted in the
    // browser and the daemon then cancelled the flow it was about to return.
    // The budget is read off AbortSignal.timeout rather than inferred from the
    // signal, which does not expose its deadline.
    //
    // 日本語
    // start のハンドラーは上流での QR 発行（mint）を待ち、デーモンはそれに 30 秒を許している。共有の 15 秒の
    // ポーリング予算のままだと、16〜30 秒かかる発行はブラウザ側で中断され、デーモンは返そうとしていた
    // フローをキャンセルしてしまっていた。予算（タイムアウト値）はシグナルから推測するのではなく、
    // AbortSignal.timeout の呼び出し引数から読み取る。シグナル自体は期限を公開していないためである。
    // 【補足】start は 35 秒（WEIXIN_START_TIMEOUT_MS）、ポーリングと状態取得は 15 秒（WEIXIN_REQUEST_TIMEOUT_MS）
    // であることを確認する。vi.spyOn は本物の実装を残したまま呼び出しを記録し、finally で元に戻す。
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    try {
      respond({ id: 'flow-1', status: 'waiting' });
      await startWeixinLogin(target);
      expect(timeout).toHaveBeenLastCalledWith(35_000);

      respond({ id: 'flow-1', status: 'waiting' });
      await getWeixinLoginFlow(target, 'flow-1');
      expect(timeout).toHaveBeenLastCalledWith(15_000);

      respond({ enabled: true, configured: false });
      await getWeixinAccountStatus(target);
      expect(timeout).toHaveBeenLastCalledWith(15_000);
    } finally {
      timeout.mockRestore();
    }
  });

  // 【補足】状態取得がワークスペース区切りの無いプロセス全体のルート GET /auth/weixin を叩き、
  // Bearer トークンを付け、応答 JSON をそのまま返すことを検証する。
  it('reads the account status from the process-global route', async () => {
    respond({ enabled: true, configured: false });

    await expect(getWeixinAccountStatus(target)).resolves.toEqual({
      enabled: true,
      configured: false,
    });
    expect(called()).toMatchObject({
      path: '/auth/weixin',
      method: 'GET',
      authorization: 'Bearer tok',
    });
  });

  // 【補足】フロー開始が POST /auth/weixin/flows であること（201 Created 応答も成功扱い）を検証する。
  it('starts a flow with a POST', async () => {
    respond(
      { id: 'f1', status: 'waiting', qrcodeUrl: 'https://qr' },
      { status: 201 },
    );

    await startWeixinLogin(target);
    expect(called()).toMatchObject({
      path: '/auth/weixin/flows',
      method: 'POST',
    });
  });

  // 【補足】フロー id が encodeURIComponent でエスケープされること（'a/b' → 'a%2Fb'）を検証する。
  // エスケープしないと '/' がパスの区切りと解釈され、別のルートに届いてしまう。
  it('polls one flow by its encoded id', async () => {
    respond({ id: 'a/b', status: 'scanned' });

    await getWeixinLoginFlow(target, 'a/b');
    expect(called()).toMatchObject({
      path: '/auth/weixin/flows/a%2Fb',
      method: 'GET',
    });
  });

  // 【補足】キャンセルがフロー自身の id に対する DELETE であることを検証する（204 No Content 応答）。
  it('cancels one flow with DELETE on its own id', async () => {
    respond(undefined, { status: 204 });

    await cancelWeixinLoginFlow(target, 'flow-1');
    expect(called()).toMatchObject({
      path: '/auth/weixin/flows/flow-1',
      method: 'DELETE',
    });
  });

  // 【補足】保存済みアカウントの取り消し（ログアウト）が POST /auth/weixin/revoke であることを検証する。
  it('revokes the stored account', async () => {
    respond(undefined, { status: 204 });

    await revokeWeixinLogin(target);
    expect(called()).toMatchObject({
      path: '/auth/weixin/revoke',
      method: 'POST',
    });
  });

  it('reads a 404 as "this daemon does not support login"', async () => {
    // A daemon that predates the routes answers 404 for every one of them; the
    // panel renders that as unsupported rather than as a failure.
    // 日本語: これらのルートより古いデーモンはどのルートにも 404 を返す。パネルはそれを失敗ではなく
    // 「未対応」として表示する。【補足】そのため 404 は例外ではなく undefined に解決されることを確認する。
    respond(undefined, { status: 404 });

    await expect(getWeixinAccountStatus(target)).resolves.toBeUndefined();
  });

  // 【補足】拒否応答（429 Too Many Requests、同時フロー数の上限超過）で、デーモンが返したエラーコードと
  // HTTP ステータスを持つ WeixinAuthError が投げられることを検証する。UI はこの code で文言を出し分ける。
  // 最後の行は、コンストラクタが this.name = 'WeixinAuthError' を設定していることの確認（name で判別する呼び出し元向け）。
  it('surfaces the daemon code for a refused start', async () => {
    respond({ code: 'too_many_flows' }, { status: 429 });

    await expect(startWeixinLogin(target)).rejects.toMatchObject({
      name: 'WeixinAuthError',
      code: 'too_many_flows',
      status: 429,
    });
    expect(new WeixinAuthError('x').name).toBe('WeixinAuthError');
  });
});
