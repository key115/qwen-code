/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { DaemonClient } from '@qwen-code/sdk/daemon';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DaemonAvailability,
  registerDaemonAvailability,
} from '../daemon/availability.js';
import {
  DESKTOP_RELAY_INSTALL_COMMAND,
  connectDesktopRelay,
  disconnectDesktopRelay,
  probeDesktopRelay,
  type FetchLike,
} from './desktop-relay-client';

// 【補足】このファイルの役割: desktop-relay-client.ts（Web Shell から、利用者の手元 PC で動く
// デスクトップリレー http://127.0.0.1:47821 に接続・状態確認・切断を依頼するクライアント関数群。
// 呼び出し元は client/components/DesktopRelayControl.tsx）の単体テスト。
// 各関数は fetch を引数（fetchImpl）で受け取れるので、テストではモックの fetch を渡して
// 送信先 URL・ヘッダー・ボディと、戻り値（成功/失敗コード）を検証する。
// 検証の観点:
//   1. インストールコマンドのバージョン固定（@latest を使わない）
//   2. probeDesktopRelay: リレーの有無・バージョン・接続状態の読み取り、ブラウザ権限拒否の判別
//   3. connectDesktopRelay: ランタイム事前起動 → リレー専用資格情報の発行 → リレーへの接続依頼、の順序と失敗時の扱い
//   4. disconnectDesktopRelay: 取り消しが受理されたときだけ true を返すこと

// The version the copy button hands out must be one the release workflow
// actually publishes with the `desktop-relay` subcommand in it.
//
// 日本語
// コピーボタンが提示するバージョンは、リリースワークフローが `desktop-relay` サブコマンド入りで
// 実際に公開しているものでなければならない。
// 【補足】そのため、比較の基準として packages/node-repl/package.json の version を読み込んでいる。
const nodeReplPackage = JSON.parse(
  readFileSync(
    new URL('../../../node-repl/package.json', import.meta.url),
    'utf8',
  ),
) as { version: string };

// 【補足】常に指定ステータス・JSON ボディのレスポンスを返す fetch モックを作るヘルパー。
// vi.fn<FetchLike>(...) の <FetchLike> はモック関数の型（引数・戻り値）を指定するジェネリクス。
function respond(status: number, body: unknown) {
  return vi.fn<FetchLike>(
    async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
  );
}

// 【補足】テストごとに、差し替えたグローバル（navigator）と spyOn したメソッドを元に戻す。
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('DESKTOP_RELAY_INSTALL_COMMAND', () => {
  // 【補足】【注意】describe 名は DESKTOP_RELAY_INSTALL_COMMAND だが、このテストは connectDesktopRelay の中断を検証している。
  // リレーの /connect（PC 側の承認ダイアログ待ち）が保留中に、呼び出し側の AbortController を abort した
  // （例: ユーザーがセッションを離れた）とき:
  //   - /connect リクエストの signal も中断されること（承認待ちを放置しない）
  //   - 結果は reject ではなく { ok: false, ... } で返ること
  //   - 内部で作った DaemonClient を必ず 1 回 dispose すること（資源リーク防止）
  // dispose は vi.spyOn(DaemonClient.prototype, 'dispose') で呼び出しを観察している。
  it('aborts the pending approval request when its session is left', async () => {
    const dispose = vi.spyOn(DaemonClient.prototype, 'dispose');
    const controller = new AbortController();
    let approvalSignal: AbortSignal | undefined;
    const fetchImpl = vi.fn<FetchLike>(async (url, init) => {
      if (!String(url).endsWith('/connect'))
        return new Response('{}', { status: 200 });
      approvalSignal = init?.signal as AbortSignal;
      return new Promise<Response>((_resolve, reject) =>
        approvalSignal!.addEventListener('abort', () =>
          reject(new Error('cancelled')),
        ),
      );
    });
    const pending = connectDesktopRelay(
      { daemonUrl: 'https://devbox:4170/', sessionId: 's1' },
      fetchImpl,
      controller.signal,
    );
    await vi.waitFor(() => expect(approvalSignal).toBeDefined());
    controller.abort();
    await expect(pending).resolves.toMatchObject({ ok: false });
    expect(approvalSignal?.aborted).toBe(true);
    expect(dispose).toHaveBeenCalledOnce();
  });

  // 【補足】インストールコマンドが `npx -y @qwen-code/node-repl-mcp@<版> desktop-relay install` の形で、
  // <版> が node-repl の package.json の version と一致し、@latest を含まないことを検証する。
  // @latest だと desktop-relay サブコマンドを持たない古い版が入り、標準入力待ちで止まる恐れがあるため。
  it('pins the published node-repl version instead of @latest', () => {
    const pin = DESKTOP_RELAY_INSTALL_COMMAND.match(
      /^npx -y @qwen-code\/node-repl-mcp@(\S+) desktop-relay install$/,
    )?.[1];
    expect(pin).toBe(nodeReplPackage.version);
    expect(DESKTOP_RELAY_INSTALL_COMMAND).not.toContain(
      '@qwen-code/node-repl-mcp@latest',
    );
  });
});

describe('probeDesktopRelay', () => {
  // 【補足】GET http://127.0.0.1:47821/status の応答から、バージョンと現在の接続（active）を読み取り
  // kind: 'ready' として返すことを検証する。
  it('reads the version and the connection this page started', async () => {
    const fetchImpl = respond(200, {
      ok: true,
      version: '0.1.5',
      active: {
        sessionId: 's1',
        daemonUrl: 'https://devbox:4170/',
        phase: 'connected',
      },
    });
    await expect(probeDesktopRelay(fetchImpl)).resolves.toEqual({
      kind: 'ready',
      version: '0.1.5',
      active: {
        sessionId: 's1',
        daemonUrl: 'https://devbox:4170/',
        phase: 'connected',
      },
    });
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('http://127.0.0.1:47821/status');
  });

  // 【補足】active の形が不正（sessionId 等が無い、phase が未知）なら、その項目だけを無視して ready を返すこと。
  // リレーのバージョン差などで想定外の値が来ても画面を壊さないための実行時検証。
  it('ignores a malformed connection entry', async () => {
    await expect(
      probeDesktopRelay(
        respond(200, {
          ok: true,
          version: '0.1.5',
          active: { phase: 'weird' },
        }),
      ),
    ).resolves.toEqual({ kind: 'ready', version: '0.1.5' });
  });

  // 【補足】接続拒否（fetch が TypeError）や、リレー以外のサーバーらしき応答（404）は kind: 'missing'
  // （リレー未インストール/未起動）として扱うことを検証する。
  it('reports an undetected relay for failed requests or foreign answers', async () => {
    const refused = vi.fn<FetchLike>(async () => {
      throw new TypeError('Failed to fetch');
    });
    await expect(probeDesktopRelay(refused)).resolves.toEqual({
      kind: 'missing',
    });
    await expect(probeDesktopRelay(respond(404, {}))).resolves.toEqual({
      kind: 'missing',
    });
  });

  // 【補足】接続失敗時、ブラウザの「ローカルネットワークアクセス」権限の状態を navigator.permissions.query で確認し、
  // 'denied' のときだけ 'permission-required'（権限を許可してもらう案内が必要）、
  // 'prompt' / 'granted' では 'missing' とすることを検証する（推測で権限拒否と判断しない）。
  it.each(['prompt', 'granted', 'denied'])(
    'does not infer a permission denial from %s',
    async (state) => {
      vi.stubGlobal('navigator', {
        permissions: {
          query: vi.fn().mockResolvedValue({ state }),
        },
      });
      const refused = vi.fn<FetchLike>(async () => {
        throw new TypeError('Failed to fetch');
      });
      await expect(probeDesktopRelay(refused)).resolves.toEqual({
        kind: state === 'denied' ? 'permission-required' : 'missing',
      });
    },
  );
});

describe('connectDesktopRelay', () => {
  // 【補足】ランタイムのコールドスタート（停止状態からの起動）に 60 秒かかっても、事前起動（/runtime/ensure）を
  // タイムアウト（65 秒）で打ち切らずに待つことを検証する。偽タイマーで 59.999 秒進めた時点では
  // まだ 1 リクエスト目の途中で、資格情報の発行・リレー接続には進まず、dispose もされない。
  // 残り 1ms 進めると ensure → credential → connect の 3 リクエストが完了し { ok: true } になる。
  it('allows a 60-second cold runtime startup before minting a credential or asking for local approval', async () => {
    const dispose = vi.spyOn(DaemonClient.prototype, 'dispose');
    vi.useFakeTimers();
    const fetchImpl = vi.fn<FetchLike>(async (url, init) => {
      if (url.endsWith('/runtime/ensure')) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 60_000);
          init?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(new Error('startup aborted'));
            },
            { once: true },
          );
        });
      }
      return new Response(
        JSON.stringify(
          url.endsWith('/credential') ? { credential: 'scoped' } : { ok: true },
        ),
      );
    });
    try {
      const pending = connectDesktopRelay(request, fetchImpl);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(dispose).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toEqual({ ok: true });
      expect(fetchImpl).toHaveBeenCalledTimes(3);
      expect(dispose).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】各テスト共通の接続要求。token はデーモンの認証トークン、workspace は対象ワークスペース（cwd 指定）。
  // `'cwd' as const` で文字列リテラル型にし、ユニオン型の kind に代入できるようにしている。
  const request = {
    daemonUrl: 'https://devbox:4170/',
    sessionId: 's1',
    token: 't',
    workspace: { kind: 'cwd' as const, value: '/w' },
  };

  // 【補足】正常系の 3 ステップの送信内容を検証する:
  //   1. デーモンの /workspaces/%2Fw/runtime/ensure（Bearer t + JSON）でランタイムを事前起動
  //   2. デーモンの /desktop-relay/credential に sessionId と workspace を送り、リレー専用の資格情報 'scoped' を発行
  //   3. リレーの /connect に、token を 'scoped' に差し替えた要求を送る
  // デーモンのメイントークン 't' 自体はリレーへ渡さないことが重要（権限を絞った資格情報だけを渡す）。
  it('posts the request as JSON and reports acceptance', async () => {
    const fetchImpl = vi.fn<FetchLike>(async (input) =>
      input.includes('/desktop-relay/credential')
        ? new Response(JSON.stringify({ credential: 'scoped' }), {
            status: 200,
          })
        : new Response(JSON.stringify({ ok: true }), { status: 202 }),
    );
    await expect(connectDesktopRelay(request, fetchImpl)).resolves.toEqual({
      ok: true,
    });
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(
      'https://devbox:4170/workspaces/%2Fw/runtime/ensure',
    );
    expect(new Headers(fetchImpl.mock.calls[0]?.[1]?.headers)).toEqual(
      new Headers({
        authorization: 'Bearer t',
        'content-type': 'application/json',
      }),
    );
    expect(fetchImpl.mock.calls[1]?.[0]).toBe(
      'https://devbox:4170/desktop-relay/credential',
    );
    expect(new Headers(fetchImpl.mock.calls[1]?.[1]?.headers)).toEqual(
      new Headers({
        authorization: 'Bearer t',
        'content-type': 'application/json',
      }),
    );
    expect(JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body))).toEqual({
      sessionId: 's1',
      workspace: { kind: 'cwd', value: '/w' },
    });
    expect(fetchImpl.mock.calls[2]?.[0]).toBe('http://127.0.0.1:47821/connect');
    expect(JSON.parse(String(fetchImpl.mock.calls[2]?.[1]?.body))).toEqual({
      ...request,
      token: 'scoped',
    });
  });

  // 【補足】リレー側で拒否（PC の利用者がダイアログで拒否 → 403 + code 'denied'）された場合、
  // そのコードをそのまま呼び出し側に返すことを検証する（画面で理由を表示するため）。
  it('passes on the refusal code', async () => {
    const fetchImpl = vi.fn<FetchLike>(async (input) =>
      input.includes('/runtime/ensure')
        ? new Response(JSON.stringify({ ok: true }))
        : input.includes('/desktop-relay/credential')
          ? new Response(JSON.stringify({ credential: 'scoped' }))
          : new Response(JSON.stringify({ ok: false, code: 'denied' }), {
              status: 403,
            }),
    );
    await expect(connectDesktopRelay(request, fetchImpl)).resolves.toEqual({
      ok: false,
      code: 'denied',
    });
  });

  // 【補足】資格情報の発行が失敗（401）したら、代わりにデーモンのトークンをリレーへ送るような
  // フォールバックはせず、'credential_failed' で終了する（リレーへのリクエストは送らず 2 回で止まる）ことを検証する。
  it('does not send the daemon token when credential minting fails', async () => {
    const dispose = vi.spyOn(DaemonClient.prototype, 'dispose');
    const fetchImpl = vi.fn<FetchLike>(async (input) =>
      input.includes('/runtime/ensure')
        ? new Response(JSON.stringify({ ok: true }))
        : new Response(JSON.stringify({ error: 'Unauthorized' }), {
            status: 401,
          }),
    );
    await expect(connectDesktopRelay(request, fetchImpl)).resolves.toEqual({
      ok: false,
      code: 'credential_failed',
      message: 'Unauthorized',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(dispose).toHaveBeenCalledOnce();
  });

  // 【補足】最初の事前起動が認証エラー（401）なら、資格情報の発行に進まず 'prewarm_failed' で終了することを検証する。
  it('does not mint a scoped credential when bearer-authenticated prewarm fails', async () => {
    const dispose = vi.spyOn(DaemonClient.prototype, 'dispose');
    const fetchImpl = respond(401, { error: 'Unauthorized' });
    await expect(connectDesktopRelay(request, fetchImpl)).resolves.toEqual({
      ok: false,
      code: 'prewarm_failed',
      message: 'Unauthorized',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledOnce();
  });

  // 【補足】ページ側のデーモン可用性監視（DaemonAvailability）が「利用不可」と判定していても、
  // connectDesktopRelay はそのゲートに止められずに接続処理を行うことを検証する
  // （実装は createDaemonRestRequest に bypass=true を渡している）。リレー接続は
  // デーモンの起動を促す操作でもあるため、可用性判定に巻き込まれると永遠に接続できなくなる【推測】。
  // registerDaemonAvailability で同じ URL・トークンに対する可用性オブジェクトを登録して状況を再現している。
  it('connects without inheriting the page daemon availability gate', async () => {
    const availability = new DaemonAvailability(
      'https://devbox:4170',
      't',
      async () => {
        throw new TypeError('offline');
      },
    );
    const unregister = registerDaemonAvailability(
      'https://devbox:4170/',
      't',
      availability,
    );
    try {
      await availability.check(true);
      expect(availability.getSnapshot()).toBe('unavailable');
      const fetchImpl = vi.fn<FetchLike>(async (input) =>
        input.includes('/desktop-relay/credential')
          ? new Response(JSON.stringify({ credential: 'scoped' }), {
              status: 200,
            })
          : new Response(JSON.stringify({ ok: true }), { status: 202 }),
      );
      await expect(connectDesktopRelay(request, fetchImpl)).resolves.toEqual({
        ok: true,
      });
      expect(fetchImpl).toHaveBeenCalledTimes(3);
    } finally {
      unregister();
      availability.dispose();
    }
  });

  // 【補足】通信自体が失敗（TypeError: Failed to fetch）した場合は 'unreachable' とメッセージを返し、
  // その場合も DaemonClient を dispose することを検証する。
  it('reports an unreachable relay', async () => {
    const dispose = vi.spyOn(DaemonClient.prototype, 'dispose');
    const refused = vi.fn<FetchLike>(async () => {
      throw new TypeError('Failed to fetch');
    });
    await expect(
      connectDesktopRelay({ ...request, token: undefined }, refused),
    ).resolves.toEqual({
      ok: false,
      code: 'unreachable',
      message: 'Failed to fetch',
    });
    expect(dispose).toHaveBeenCalledOnce();
  });
});

describe('disconnectDesktopRelay', () => {
  // 【補足】切断はリレーの /disconnect に送り、通信失敗なら false を返すことを検証する。
  it('posts to /disconnect and reports an unreachable relay', async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => {
      throw new TypeError('Failed to fetch');
    });
    await expect(disconnectDesktopRelay(fetchImpl)).resolves.toBe(false);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(
      'http://127.0.0.1:47821/disconnect',
    );
  });

  // 【補足】リレーが拒否（403）した場合も false。呼び出し側が「取り消し済み」と誤表示しないため。
  it('reports a refusal, so the caller cannot claim a revocation', async () => {
    await expect(
      disconnectDesktopRelay(respond(403, { code: 'denied' })),
    ).resolves.toBe(false);
  });

  // 【補足】リレーが受理（200）したときだけ true を返す。
  it('reports success only when the relay accepted the revocation', async () => {
    await expect(disconnectDesktopRelay(respond(200, {}))).resolves.toBe(true);
  });
});
