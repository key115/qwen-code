/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: local-control/service.ts の LocalControlService の単体テスト。
// LocalControlService は Local Control（LAN 上のスマホ等からデーモンを操作する機能）用の 2 本目の HTTP リスナー
// （ペアリング用リスナー）を起動・停止し、ペアリングトークン（CredentialStore）、許可オリジン（MutableOriginAllowlist）、
// スリープ抑止（sleepInhibitor）、WebSocket の接続/切断をまとめて管理する。本体の生成元は serve/server.ts。
// ここでは本物の express アプリと node:http サーバーを 127.0.0.1 の実ポートで動かし、次を検証する:
// - enable/disable の直列化と、disable 時に状態（トークン・オリジン・スリープ抑止）を完全に取り消すこと
// - ポート競合時の空きポートへのフォールバックと、各種 bind エラーのロールバック
// - プライベート範囲外・VPN 上のアドレスを選んだときの警告
// - CLI で明示許可されたアドレス（grantedExplicitCandidate）の記録・維持・取り消し
// - アップグレード済み（WebSocket）接続が残っていても disable が完了すること
import express, { type Request } from 'express';
import { createServer, type Server } from 'node:http';
import {
  connect as netConnect,
  type AddressInfo,
  type Socket as NetSocket,
} from 'node:net';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MutableOriginAllowlist } from '../auth.js';
import { CredentialStore } from './credentials.js';
import {
  isLanIpv4,
  isSoftwareNetwork,
  listLanCandidates,
  selectLanAddress,
} from './lan-interfaces.js';
import { listenerIdentityOf } from './listener-identity.js';
import { LocalControlBindError, LocalControlService } from './service.js';
import {
  writeStderrLine,
  writeStderrLineSafe,
} from '../../utils/stdioHelpers.js';

// 【補足】モック用の共有オブジェクト（vi.mock ファクトリはファイル先頭に巻き上げられるため vi.hoisted() で先に作る）。
// sleep: sleepInhibitor.acquire() が返すハンドル（release でスリープ抑止を解除）、sleepInhibitorMock: OS のスリープ抑止の偽物、
// writeStderrLineSafeMock: 警告出力（stderr への書き込み）を記録する偽物。
const sleep = vi.hoisted(() => ({ release: vi.fn() }));
const sleepInhibitorMock = vi.hoisted(() => ({
  acquire: vi.fn(() => sleep),
  isRunning: vi.fn(() => true),
}));
const writeStderrLineSafeMock = vi.hoisted(() => vi.fn());

// 【補足】core パッケージ全体を、スリープ抑止だけを持つ偽物に置き換える（実際に OS のスリープ抑止プロセスを起動しないため）。
vi.mock('@qwen-code/qwen-code-core', () => ({
  sleepInhibitor: sleepInhibitorMock,
}));

// 【補足】LAN アドレス選択を部分モックにする。selectLanAddress は常に en0 / 127.0.0.1 を返すので、
// どのホストでも 127.0.0.1 にバインドでき、実際の NIC 構成に依存しない。isLanIpv4 / isSoftwareNetwork は既定では本物を呼び、
// テストごとに戻り値を差し替えて警告の条件を作る。
vi.mock('./lan-interfaces.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lan-interfaces.js')>();
  return {
    ...actual,
    isLanIpv4: vi.fn(actual.isLanIpv4),
    isSoftwareNetwork: vi.fn(actual.isSoftwareNetwork),
    listLanCandidates: vi.fn(() => []),
    selectLanAddress: vi.fn(() => ({
      interfaceName: 'en0',
      address: '127.0.0.1',
    })),
  };
});

// 【補足】beforeEach でモックを本物の実装に戻すため、モックされていない本物の関数を取得しておく。
// トップレベル await（ESM のモジュール最上位で await できる機能）を使っている。
const { isLanIpv4: realIsLanIpv4, isSoftwareNetwork: realIsSoftwareNetwork } =
  await vi.importActual<typeof import('./lan-interfaces.js')>(
    './lan-interfaces.js',
  );

// The mock above selects a loopback address, which trips the out-of-private-
// space warning on every enable; keep the warning out of the test output.
// 日本語: 上のモックはループバックアドレスを選ぶので、enable のたびに「プライベート範囲外」の警告が出る。テスト出力に警告が混ざらないようにする。
vi.mock('../../utils/stdioHelpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/stdioHelpers.js')>()),
  writeStderrLine: vi.fn(),
  writeStderrLineSafe: writeStderrLineSafeMock,
}));

// 【補足】ポート 0 で一度リッスンして OS に空きポートを割り当てさせ、すぐ閉じてその番号を返すヘルパー。
// （閉じてから使うまでの間に他プロセスに取られる可能性はあるが、テストでは十分）
async function unusedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe('LocalControlService', () => {
  // 【補足】各テスト前にモックの呼び出し履歴を消し、既定の挙動（スリープ抑止は動作中、LAN 判定は本物、
  // 自動候補は空、選択結果は en0 / 127.0.0.1）に戻す。
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(writeStderrLine).mockReset();
    vi.mocked(writeStderrLineSafe).mockReset();
    sleepInhibitorMock.isRunning.mockReturnValue(true);
    vi.mocked(isLanIpv4).mockImplementation(realIsLanIpv4);
    vi.mocked(isSoftwareNetwork).mockImplementation(realIsSoftwareNetwork);
    vi.mocked(listLanCandidates).mockReturnValue([]);
    vi.mocked(selectLanAddress).mockReturnValue({
      interfaceName: 'en0',
      address: '127.0.0.1',
    });
  });

  // 【補足】ペアリング用リスナーが受け付けたソケットで TCP keepalive（30 秒）が有効になること。
  // Socket.prototype.setKeepAlive をスパイして、実際に接続して確認する。
  it('enables TCP keepalive on accepted LAN sockets', async () => {
    // The pairing listener sits behind NATs that silently drop idle
    // flows; it must register the same keepalive policy as the primary
    // listener (review R1-3).
    // 日本語: ペアリング用リスナーは、アイドル状態の通信を黙って破棄する NAT の向こう側にある。メインのリスナーと同じ keepalive 方針を登録しなければならない（レビュー R1-3）。
    const port = await unusedPort();
    const credentials = new CredentialStore();
    const origins = new MutableOriginAllowlist({
      allowAny: false,
      origins: new Set(),
    });
    const spy = vi.spyOn(
      (await import('node:net')).Socket.prototype,
      'setKeepAlive',
    );
    const service = new LocalControlService({
      app: express(),
      credentials,
      originAllowlist: origins,
      attachWebSocket: () => {},
      detachWebSocket: () => {},
      getPort: () => port,
    });
    try {
      const enabled = await service.enable();
      expect(enabled.url).toBeTruthy();
      await new Promise<void>((resolve, reject) => {
        const sock: NetSocket = netConnect(port, '127.0.0.1', () => {
          sock.destroy();
          resolve();
        });
        sock.on('error', reject);
      });
      // The server-side 'connection' handler runs after the client's
      // connect callback; let the accept settle before asserting.
      // 日本語: サーバー側の 'connection' ハンドラはクライアントの接続コールバックの後に実行される。検証の前に受け付け処理が落ち着くのを待つ。
      await new Promise((r) => setTimeout(r, 100));
      expect(spy).toHaveBeenCalledWith(true, 30_000);
    } finally {
      spy.mockRestore();
      await service.disable();
    }
  });

  // 【補足】既に閉じたソケットは追跡リストから取り除かれ、disable 時の強制クローズで destroy() が呼ばれないこと。
  // （閉じたソケットを持ち続けるとメモリリークになり、二重の destroy も起きる）
  it('prunes closed sockets before the disable force-close sweep', async () => {
    const port = await unusedPort();
    const accepted: NetSocket[] = [];
    const service = new LocalControlService({
      app: express(),
      credentials: new CredentialStore(),
      originAllowlist: new MutableOriginAllowlist({
        allowAny: false,
        origins: new Set(),
      }),
      attachWebSocket: (server) => {
        server.on('connection', (socket) => accepted.push(socket));
      },
      detachWebSocket: vi.fn(),
      getPort: () => port,
    });
    const connectClient = () =>
      new Promise<NetSocket>((resolve, reject) => {
        const client = netConnect(port, '127.0.0.1', () => resolve(client));
        client.once('error', reject);
      });

    await service.enable();
    const firstClient = await connectClient();
    let secondClient: NetSocket | undefined;
    try {
      await vi.waitFor(() => expect(accepted).toHaveLength(1));
      const closedSocket = accepted[0]!;
      const closed = new Promise<void>((resolve) => {
        closedSocket.once('close', resolve);
      });
      firstClient.destroy();
      await closed;
      const destroyClosed = vi.spyOn(closedSocket, 'destroy');

      // A second live socket keeps disable()'s close sweep observable.
      // 日本語: 生きている 2 本目のソケットを用意し、disable() の強制クローズ処理が実際に走ることを観測可能にする。
      secondClient = await connectClient();
      await vi.waitFor(() => expect(accepted).toHaveLength(2));
      await service.disable();

      expect(destroyClosed).not.toHaveBeenCalled();
    } finally {
      firstClient.destroy();
      secondClient?.destroy();
      await service.disable();
    }
  });

  // 【補足】enable を同時に 2 回呼んでも同じ結果（同じ URL）になり、リスナーは 1 つしか作られないこと（直列化）。
  // リスナーの各種タイムアウト・最大接続数の設定値、オリジン許可とペアリングトークンの登録を確認したうえで、
  // disable 後にはトークンが無効化され、オリジン許可が外れ、スリープ抑止が 1 回だけ解除されること。
  // 再度 enable すると新しいトークン（別の URL）が発行されることも確認する。
  it('serializes lifecycle changes and fully revokes state on disable', async () => {
    const port = await unusedPort();
    const credentials = new CredentialStore();
    const origins = new MutableOriginAllowlist({
      allowAny: false,
      origins: new Set(),
    });
    const attached: Server[] = [];
    const detached: Server[] = [];
    const service = new LocalControlService({
      app: express(),
      credentials,
      originAllowlist: origins,
      attachWebSocket: (server) => attached.push(server),
      detachWebSocket: (server) => detached.push(server),
      getPort: () => port,
    });

    const [first, second] = await Promise.all([
      service.enable(),
      service.enable(),
    ]);
    expect(second.url).toBe(first.url);
    expect(first.sleepInhibited).toBe(true);
    expect(attached).toHaveLength(1);
    expect(attached[0].maxConnections).toBe(64);
    expect(attached[0].headersTimeout).toBe(10_000);
    // A bounded whole-request budget: connection slots are consumed pre-auth,
    // so an unlimited budget let an unauthenticated LAN client trickle bodies
    // and hold every slot open indefinitely (round-7 review). 30 minutes
    // still covers a phone trickling a large upload over slow Wi-Fi.
    // 日本語: リクエスト全体に上限のある時間予算を設ける。接続枠は認証前に消費されるので、無制限だと未認証の LAN クライアントが
    // ボディを少しずつ送り続けて全接続枠を無期限に占有できてしまった（第 7 ラウンドのレビュー）。
    // 30 分あれば、遅い Wi-Fi 越しにスマホが大きなファイルを少しずつアップロードする場合も十分に収まる。
    expect(attached[0].requestTimeout).toBe(30 * 60_000);
    expect(attached[0].keepAliveTimeout).toBe(5_000);
    // Exactly one: the persistent logging handler. The temporary `once('error')`
    // used while waiting for `listening` must be removed once listening
    // resolves, or it lingers on the running server for its whole lifetime.
    // 日本語: ちょうど 1 つ: 常設のログ出力ハンドラ。`listening` を待つ間に使う一時的な `once('error')` は、リッスン成功時に必ず外さなければならない。外さないと、稼働中のサーバーに一生残り続ける。
    expect(attached[0].listenerCount('error')).toBe(1);
    expect(origins.allows(`http://127.0.0.1:${port}`)).toBe(true);

    const oldToken = new URL(first.url!).hash.slice('#token='.length);
    expect(
      credentials.verify(oldToken, {
        kind: 'local-control',
        authority: `127.0.0.1:${port}`,
      }),
    ).toBe(true);

    await Promise.all([service.disable(), service.disable()]);
    expect(service.active).toBe(false);
    expect(detached).toEqual(attached);
    expect(origins.allows(`http://127.0.0.1:${port}`)).toBe(false);
    expect(
      credentials.verify(oldToken, {
        kind: 'local-control',
        authority: `127.0.0.1:${port}`,
      }),
    ).toBe(false);
    expect(sleep.release).toHaveBeenCalledOnce();

    const next = await service.enable();
    expect(next.url).not.toBe(first.url);
    await service.disable();
  });

  // 【補足】getPort が 0（OS 任せの一時ポート）を返す場合、実際にバインドされたポート番号から URL・オリジン許可・
  // リスナー識別情報（listenerIdentityOf）を組み立てること。設定値の 0 をそのまま使うと URL が壊れる。
  it('derives an ephemeral endpoint from the address the server bound', async () => {
    const credentials = new CredentialStore();
    const origins = new MutableOriginAllowlist({
      allowAny: false,
      origins: new Set(),
    });
    const attached: Server[] = [];
    const service = new LocalControlService({
      app: express(),
      credentials,
      originAllowlist: origins,
      attachWebSocket: (server) => attached.push(server),
      detachWebSocket: vi.fn(),
      getPort: () => 0,
    });

    try {
      const status = await service.enable();
      const boundPort = (attached[0].address() as AddressInfo).port;
      const authority = `127.0.0.1:${boundPort}`;

      expect(boundPort).toBeGreaterThan(0);
      expect(status.port).toBe(boundPort);
      expect(new URL(status.url!).host).toBe(authority);
      expect(origins.allows(`http://${authority}`)).toBe(true);
      expect(
        listenerIdentityOf({
          socket: { server: attached[0] },
        } as unknown as Request),
      ).toEqual({
        kind: 'local-control',
        authority,
        origin: `http://${authority}`,
      });
    } finally {
      if (service.active) await service.disable();
    }
  });

  // 【補足】enable の完了を待たずに disable を呼んでも、enable 完了後に disable が実行される（順序が守られる）こと。
  it('orders disable after an in-flight enable', async () => {
    const port = await unusedPort();
    const service = new LocalControlService({
      app: express(),
      credentials: new CredentialStore(),
      originAllowlist: new MutableOriginAllowlist({
        allowAny: false,
        origins: new Set(),
      }),
      attachWebSocket: vi.fn(),
      detachWebSocket: vi.fn(),
      getPort: () => port,
    });

    const enabling = service.enable();
    const disabling = service.disable();
    expect((await enabling).active).toBe(true);
    expect((await disabling).active).toBe(false);
    expect(service.active).toBe(false);
  });

  // 【補足】不正な target（'http://%'）で enable した場合、リスナーを起動したりオリジンを登録したりする前に検証で失敗し、
  // 何の状態も残さないこと。
  it('validates target before committing listener state', async () => {
    const port = await unusedPort();
    const origins = new MutableOriginAllowlist({
      allowAny: false,
      origins: new Set(),
    });
    const attachWebSocket = vi.fn();
    const service = new LocalControlService({
      app: express(),
      credentials: new CredentialStore(),
      originAllowlist: origins,
      attachWebSocket,
      detachWebSocket: vi.fn(),
      getPort: () => port,
    });

    await expect(service.enable({ target: 'http://%' })).rejects.toThrow();

    expect(service.active).toBe(false);
    expect(attachWebSocket).not.toHaveBeenCalled();
    expect(origins.allows(`http://127.0.0.1:${port}`)).toBe(false);
    // The exposure warning belongs to a listener that actually came up; a
    // rejected enable must not record one.
    // 日本語: 公開に関する警告は実際に起動したリスナーに対して出すもの。拒否された enable で記録してはならない。
    expect(vi.mocked(writeStderrLineSafe)).not.toHaveBeenCalledWith(
      expect.stringContaining('outside RFC 1918'),
    );
  });

  // 【補足】スリープ抑止プロセスが動いていなければ、状態の sleepInhibited は false と正直に報告すること。
  it('reports sleep inhibition only when the inhibitor is running', async () => {
    sleepInhibitorMock.isRunning.mockReturnValue(false);
    const port = await unusedPort();
    const service = new LocalControlService({
      app: express(),
      credentials: new CredentialStore(),
      originAllowlist: new MutableOriginAllowlist({
        allowAny: false,
        origins: new Set(),
      }),
      attachWebSocket: vi.fn(),
      detachWebSocket: vi.fn(),
      getPort: () => port,
    });

    expect((await service.enable()).sleepInhibited).toBe(false);
    await service.disable();
  });

  // 【補足】希望ポートが使用中（EADDRINUSE）なら空きポートにフォールバックし、実際のポートで URL・オリジン・トークンを登録すること。
  // it.each で 3 種類のログ出力先を試す: 'stderr'（daemonLog なし → stderr に出す）、'daemon'（daemonLog.warn のみ）、
  // 'broken-daemon'（daemonLog.warn が例外を投げる → stderr にも出す）。一時的なイベントハンドラが残らないこと、
  // disable 後に元に戻ることも確認する。
  it.each(['stderr', 'daemon', 'broken-daemon'])(
    'falls back to a free port and propagates the bound endpoint with %s logging',
    async (logging) => {
      const blocker = createServer();
      await new Promise<void>((resolve) =>
        blocker.listen(0, '127.0.0.1', resolve),
      );
      const busyPort = (blocker.address() as AddressInfo).port;

      const credentials = new CredentialStore();
      const origins = new MutableOriginAllowlist({
        allowAny: false,
        origins: new Set(),
      });
      const attached: Server[] = [];
      let initialListeningHandlers: ReturnType<Server['listeners']> = [];
      const daemonLog = logging === 'stderr' ? undefined : { warn: vi.fn() };
      if (logging === 'broken-daemon') {
        daemonLog!.warn.mockImplementation(() => {
          throw new Error('Log sink closed');
        });
      }
      const service = new LocalControlService({
        app: express(),
        credentials,
        originAllowlist: origins,
        daemonLog,
        attachWebSocket: (server) => {
          initialListeningHandlers = server.listeners('listening');
          attached.push(server);
        },
        detachWebSocket: vi.fn(),
        getPort: () => busyPort,
      });

      // The stand-in selects loopback, which trips the explicit-address
      // warning; this test is about the port-fallback log routing.
      // 日本語: 代役の選択結果はループバックなので明示アドレスの警告が出てしまう。このテストの関心はポートフォールバックのログの出し先なので、isLanIpv4 を true にして警告を抑える。
      vi.mocked(isLanIpv4).mockReturnValue(true);
      try {
        const status = await service.enable();
        expect(status.active).toBe(true);
        expect(status.port).not.toBe(busyPort);
        expect(attached).toHaveLength(1);

        const boundPort = (attached[0].address() as AddressInfo).port;
        const authority = `127.0.0.1:${boundPort}`;
        expect(status.port).toBe(boundPort);
        expect(new URL(status.url!).host).toBe(authority);
        expect(origins.allows(`http://${authority}`)).toBe(true);
        expect(origins.allows(`http://127.0.0.1:${busyPort}`)).toBe(false);
        expect(
          listenerIdentityOf({
            socket: { server: attached[0] },
          } as unknown as Request),
        ).toEqual({
          kind: 'local-control',
          authority,
          origin: `http://${authority}`,
        });

        const pairingToken = new URL(status.url!).hash.slice('#token='.length);
        expect(
          credentials.verify(pairingToken, {
            kind: 'local-control',
            authority,
          }),
        ).toBe(true);
        // Preserve Node's connection-tracking handler, but no temporary handlers.
        // 日本語: Node 自身の接続追跡ハンドラは残すが、一時的なハンドラは残さない。
        expect(attached[0].listeners('listening')).toEqual(
          initialListeningHandlers,
        );
        expect(attached[0].listenerCount('error')).toBe(1);
        const diagnostic =
          'Local Control preferred port is in use (EADDRINUSE); listening on an available port instead';
        if (daemonLog) {
          expect(daemonLog.warn).toHaveBeenCalledExactlyOnceWith(diagnostic, {
            errno: 'EADDRINUSE',
          });
        }
        if (logging === 'daemon') {
          expect(writeStderrLineSafeMock).not.toHaveBeenCalled();
        } else {
          expect(writeStderrLineSafeMock).toHaveBeenCalledWith(
            `qwen serve: ${diagnostic}`,
          );
        }

        await service.disable();
        expect(origins.allows(`http://${authority}`)).toBe(false);
        expect(attached[0].listening).toBe(false);
        expect(
          credentials.verify(pairingToken, { kind: 'local-control' }),
        ).toBe(false);
      } finally {
        if (service.active) await service.disable();
        await new Promise<void>((resolve) => blocker.close(() => resolve()));
      }
    },
  );

  // 【補足】listen 時の各種 OS エラーを、LocalControlBindError のコード（bind_denied / address_in_use / invalid_address）に変換して
  // ロールバックすること。再試行（ポート 0 へのフォールバック）するのは EADDRINUSE（アドレス競合）だけで、その他は 1 回で失敗する。
  // 失敗時はリスナー停止・一時ハンドラ除去・WebSocket 切断・オリジン解除・トークン無効化が行われ、スリープ抑止も取得されないことを確認する。
  // server.listen をスパイで差し替え、EINVAL は同期的に throw、他は 'error' イベントで通知するという Node の実際の挙動を模している。
  it.each([
    {
      errno: 'EACCES',
      code: 'bind_denied',
      expectedPorts: [4170],
    },
    {
      errno: 'EPERM',
      code: 'bind_denied',
      expectedPorts: [4170],
    },
    {
      errno: 'EADDRINUSE',
      code: 'address_in_use',
      expectedPorts: [4170, 0],
    },
    {
      errno: 'EADDRNOTAVAIL',
      code: 'invalid_address',
      expectedPorts: [4170],
    },
    {
      errno: 'EINVAL',
      code: 'invalid_address',
      expectedPorts: [4170],
    },
  ] as const)(
    'rolls back $errno as $code and only retries address collisions',
    async ({ errno, code, expectedPorts }) => {
      const credentials = new CredentialStore();
      const addToken = vi.spyOn(credentials, 'addPairingToken');
      const origins = new MutableOriginAllowlist({
        allowAny: false,
        origins: new Set(),
      });
      const error = Object.assign(new Error(`listen ${errno}`), {
        code: errno,
      });
      const attemptedPorts: unknown[] = [];
      const attached: Server[] = [];
      const detachWebSocket = vi.fn();
      let initialListeningHandlers: ReturnType<Server['listeners']> = [];
      const service = new LocalControlService({
        app: express(),
        credentials,
        originAllowlist: origins,
        attachWebSocket: (server) => {
          attached.push(server);
          initialListeningHandlers = server.listeners('listening');
          vi.spyOn(server, 'listen').mockImplementation((...args) => {
            attemptedPorts.push(args[0]);
            if (errno === 'EINVAL') throw error;
            queueMicrotask(() => server.emit('error', error));
            return server;
          });
        },
        detachWebSocket,
        getPort: () => 4170,
      });

      const rejection = await service
        .enable()
        .catch((failure: unknown) => failure);

      expect(rejection).toBeInstanceOf(LocalControlBindError);
      expect(rejection).toMatchObject({ code, errno, cause: error });
      expect(attemptedPorts).toEqual(expectedPorts);
      expect(service.status()).toEqual({ active: false });
      expect(attached[0].listening).toBe(false);
      expect(attached[0].listeners('listening')).toEqual(
        initialListeningHandlers,
      );
      expect(attached[0].listenerCount('error')).toBe(0);
      expect(detachWebSocket).toHaveBeenCalledExactlyOnceWith(attached[0]);
      expect(origins.allows('http://127.0.0.1:4170')).toBe(false);
      expect(
        credentials.verify(addToken.mock.calls[0][1], {
          kind: 'local-control',
        }),
      ).toBe(false);
      expect(sleepInhibitorMock.acquire).not.toHaveBeenCalled();
      expect(writeStderrLineSafeMock).not.toHaveBeenCalled();
    },
  );

  // 【補足】ポートのフォールバック後、オリジン登録（origins.add）で例外が起きた場合でも、フォールバック先のリスナーを閉じ、
  // 登録済みのオリジン・トークンを取り消して、何も残さずに元の例外で失敗すること（途中失敗時のロールバック）。
  it('closes the fallback listener when endpoint initialization fails', async () => {
    const credentials = new CredentialStore();
    const addToken = vi.spyOn(credentials, 'addPairingToken');
    const origins = new MutableOriginAllowlist({
      allowAny: false,
      origins: new Set(),
    });
    const addOrigin = origins.add.bind(origins);
    const error = new Error('Origin registration failed');
    const originRegistration = vi
      .spyOn(origins, 'add')
      .mockImplementation((key, origin) => {
        addOrigin(key, origin);
        throw error;
      });
    const attached: Server[] = [];
    const detachWebSocket = vi.fn();
    const service = new LocalControlService({
      app: express(),
      credentials,
      originAllowlist: origins,
      attachWebSocket: (server) => {
        attached.push(server);
        vi.spyOn(server, 'listen').mockImplementationOnce(() => {
          queueMicrotask(() =>
            server.emit(
              'error',
              Object.assign(new Error('Address in use'), {
                code: 'EADDRINUSE',
              }),
            ),
          );
          return server;
        });
      },
      detachWebSocket,
      getPort: () => 4170,
    });

    try {
      await expect(service.enable()).rejects.toBe(error);
      expect(service.active).toBe(false);
      expect(attached).toHaveLength(1);
      expect(vi.mocked(writeStderrLineSafe)).not.toHaveBeenCalledWith(
        expect.stringContaining('outside RFC 1918'),
      );

      expect(service.status()).toEqual({ active: false });
      expect(attached[0].listening).toBe(false);
      expect(attached[0].address()).toBeNull();
      expect(detachWebSocket).toHaveBeenCalledExactlyOnceWith(attached[0]);
      for (const [, origin] of originRegistration.mock.calls) {
        expect(origins.allows(origin)).toBe(false);
      }
      expect(
        credentials.verify(addToken.mock.calls[0][1], {
          kind: 'local-control',
        }),
      ).toBe(false);
      expect(sleepInhibitorMock.acquire).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => attached[0].close(() => resolve()));
    }
  });

  // 【補足】プライベート範囲外のアドレスで有効化したら警告を 1 回だけ出すこと。既に有効な状態での再 enable では再度警告しない。
  it('warns once when an explicit out-of-private-space pick is enabled', async () => {
    // The default selectLanAddress stand-in picks 127.0.0.1, which is outside
    // RFC 1918/3927 — the warning is the opt-in's one loud signal and must
    // fire exactly once per transition into active.
    // 日本語: 既定の selectLanAddress の代役は RFC 1918/3927 の範囲外である 127.0.0.1 を選ぶ。この警告は明示的な許可（opt-in）を知らせる唯一の目立つシグナルで、有効状態へ遷移するたびにちょうど 1 回出なければならない。
    const port = await unusedPort();
    const service = new LocalControlService({
      app: express(),
      credentials: new CredentialStore(),
      originAllowlist: new MutableOriginAllowlist({
        allowAny: false,
        origins: new Set(),
      }),
      attachWebSocket: vi.fn(),
      detachWebSocket: vi.fn(),
      getPort: () => port,
    });

    await service.enable();
    // An enable on an already-active session is a no-op and must not re-warn.
    // 日本語: 既に有効な状態での enable は何もしない操作であり、再度警告してはならない。
    await service.enable();

    expect(vi.mocked(writeStderrLineSafe)).toHaveBeenCalledOnce();
    expect(vi.mocked(writeStderrLineSafe)).toHaveBeenCalledWith(
      expect.stringContaining('outside RFC 1918'),
    );
    await service.disable();
  });

  // 【補足】警告を書き込む stderr が壊れたパイプ（EPIPE）でも、既にリスナーがバインド済みの enable を失敗扱いにしないこと。
  // 失敗を返しつつ LAN 公開は生きている、という食い違いを防ぐため。
  it('keeps a committed enable live when the warning write hits EPIPE', async () => {
    // stderr may be a dead pipe (a supervisor rotated the log reader): the
    // warnings ride writeStderrLineSafe so failing the write cannot reject an
    // enable whose listener is already bound — a reported failure while the
    // LAN exposure stays live. The mock below re-implements the safe
    // variant's contract over the throwing writer; the variant's own
    // swallowing is pinned in stdioHelpers.test.ts.
    // 日本語: stderr が死んだパイプになっていることがある（監視プロセスがログの読み手を切り替えた場合など）。警告は writeStderrLineSafe 経由で
    // 出すので、書き込みが失敗しても、リスナーがバインド済みの enable を reject させることはない（さもないと、失敗と報告しながら
    // LAN 公開は生きたままになる）。下のモックは、例外を投げる書き込み関数の上に安全版の契約を再実装したもの。安全版自身の
    // 例外握りつぶしは stdioHelpers.test.ts で固定されている。
    const port = await unusedPort();
    const service = new LocalControlService({
      app: express(),
      credentials: new CredentialStore(),
      originAllowlist: new MutableOriginAllowlist({
        allowAny: false,
        origins: new Set(),
      }),
      attachWebSocket: vi.fn(),
      detachWebSocket: vi.fn(),
      getPort: () => port,
    });
    vi.mocked(writeStderrLine).mockImplementation(() => {
      throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    });
    vi.mocked(writeStderrLineSafe).mockImplementation((message) => {
      try {
        writeStderrLine(message);
      } catch {
        // The reader is gone; the warning is incidental to the enable.
        // 日本語: 読み手はもういない。警告は enable にとって付随的なものにすぎない。
      }
    });

    const status = await service.enable();

    expect(status.active).toBe(true);
    expect(service.active).toBe(true);
    expect(status.sleepInhibited).toBe(true);
    expect(sleepInhibitorMock.acquire).toHaveBeenCalledOnce();
    // The tolerance is only witnessed if the warning actually fired: the
    // throwing stub must have been reached, not skipped by a condition change.
    // 日本語: 耐性が確認できたと言えるのは警告が実際に出た場合だけ。例外を投げるスタブが条件の変化で飛ばされたのではなく、実際に呼ばれていなければならない。
    expect(vi.mocked(writeStderrLine)).toHaveBeenCalledOnce();
    await service.disable();
  });

  // 【補足】プライベート範囲のアドレスでも、ソフトウェアネットワーク（ここでは docker0）上なら警告し、その名前を含めること。
  it('warns when the explicit pick sits on a VPN/tunnel or virtual interface', async () => {
    // A private-range address on a software-named interface passes isLanIpv4
    // but is exactly the VPN case the opt-in exists for — it must warn too.
    // 127.0.0.1 stands in for the private address so the bind succeeds on any
    // host; isLanIpv4/isSoftwareNetwork are stubbed to the tunnel scenario.
    // 日本語: ソフトウェア名のインターフェース上のプライベート範囲アドレスは isLanIpv4 を通過するが、まさに明示許可が想定する VPN のケースなので、
    // これも警告しなければならない。どのホストでもバインドできるよう 127.0.0.1 をプライベートアドレスの代役にし、
    // isLanIpv4 / isSoftwareNetwork はトンネルの状況になるようスタブ化している。
    vi.mocked(isLanIpv4).mockReturnValue(true);
    vi.mocked(isSoftwareNetwork).mockImplementation(
      (name) => name === 'docker0',
    );
    vi.mocked(selectLanAddress).mockReturnValue({
      interfaceName: 'docker0',
      address: '127.0.0.1',
    });
    const port = await unusedPort();
    const service = new LocalControlService({
      app: express(),
      credentials: new CredentialStore(),
      originAllowlist: new MutableOriginAllowlist({
        allowAny: false,
        origins: new Set(),
      }),
      attachWebSocket: vi.fn(),
      detachWebSocket: vi.fn(),
      getPort: () => port,
    });

    await service.enable();

    expect(vi.mocked(writeStderrLineSafe)).toHaveBeenCalledOnce();
    expect(vi.mocked(writeStderrLineSafe)).toHaveBeenCalledWith(
      expect.stringContaining('docker0'),
    );
    await service.disable();
  });

  // 【補足】通常の物理 NIC のプライベートアドレスなら警告を出さないこと（誤警告がないことの確認）。
  it('does not warn for an ordinary automatic candidate', async () => {
    vi.mocked(isLanIpv4).mockReturnValue(true);
    vi.mocked(isSoftwareNetwork).mockReturnValue(false);
    const port = await unusedPort();
    const service = new LocalControlService({
      app: express(),
      credentials: new CredentialStore(),
      originAllowlist: new MutableOriginAllowlist({
        allowAny: false,
        origins: new Set(),
      }),
      attachWebSocket: vi.fn(),
      detachWebSocket: vi.fn(),
      getPort: () => port,
    });

    await service.enable();

    expect(vi.mocked(writeStderrLineSafe)).not.toHaveBeenCalled();
    await service.disable();
  });

  // 【補足】CLI（allowExplicitAddress: true）で自動候補外のアドレスを指定して有効化すると、それを「常設の明示許可」
  // （grantedExplicitCandidate）として記録し、disable 後も保持すること。Web Shell のカードから同じアドレスで再有効化できるようにするため。
  it('records an out-of-candidate CLI pick as the standing explicit grant', async () => {
    // listLanCandidates is mocked empty: 127.0.0.1 stands in for an address
    // the automatic filter refuses (public range or tunnel) while remaining
    // bindable on every host.
    // 日本語: listLanCandidates は空を返すようモックされている。127.0.0.1 は、自動フィルターが拒否するアドレス（公開範囲やトンネル）の代役で、かつどのホストでもバインドできる。
    const port = await unusedPort();
    const service = new LocalControlService({
      app: express(),
      credentials: new CredentialStore(),
      originAllowlist: new MutableOriginAllowlist({
        allowAny: false,
        origins: new Set(),
      }),
      attachWebSocket: vi.fn(),
      detachWebSocket: vi.fn(),
      getPort: () => port,
    });

    expect(service.grantedExplicitCandidate).toBeUndefined();
    await service.enable({
      address: '127.0.0.1',
      allowExplicitAddress: true,
    });
    expect(service.grantedExplicitCandidate).toEqual({
      interfaceName: 'en0',
      address: '127.0.0.1',
    });
    // The grant is the daemon-start decision, not the session's: it survives
    // disable so the Web Shell card can re-enable the same address.
    // 日本語: この許可はデーモン起動時の決定であり、セッション単位のものではない。disable 後も残り、Web Shell のカードが同じアドレスで再有効化できる。
    await service.disable();
    expect(service.grantedExplicitCandidate).toEqual({
      interfaceName: 'en0',
      address: '127.0.0.1',
    });
  });

  // 【補足】後から別のアドレスを明示して有効化に成功したら、常設の許可を取り消すこと。
  // 許可が残っていると、主リスナーに届くプロセスなら誰でも、最も公開範囲の広いアドレスで再度有効化できてしまうため。
  it('supersedes the standing grant when a later enable picks a different address', async () => {
    // While the grant stands, any process that can reach the trusted primary
    // listener can re-post the named address — the operator's most exposed
    // one by construction. A successful enable on another address is the
    // operator's later choice and must revoke that standing admission.
    // 0.0.0.0 stands in for the move-to candidate so the second bind succeeds
    // on any host; the try/finally below contains the wildcard listener it
    // opens.
    // 日本語: 許可が残っている間は、信頼済みの主リスナーに届くプロセスなら誰でも、指定済みのアドレス（構造上、運用者にとって最も公開範囲の広いもの）を
    // 再送できてしまう。別のアドレスでの enable の成功は運用者の後の選択であり、その常設の許可を取り消さなければならない。
    // 移動先の候補として 0.0.0.0 を代役にし、2 回目のバインドがどのホストでも成功するようにしている。開いたワイルドカードのリスナーは下の try/finally で閉じる。
    const port = await unusedPort();
    const service = new LocalControlService({
      app: express(),
      credentials: new CredentialStore(),
      originAllowlist: new MutableOriginAllowlist({
        allowAny: false,
        origins: new Set(),
      }),
      attachWebSocket: vi.fn(),
      detachWebSocket: vi.fn(),
      getPort: () => port,
    });

    try {
      await service.enable({
        address: '127.0.0.1',
        allowExplicitAddress: true,
      });
      expect(service.grantedExplicitCandidate).toEqual({
        interfaceName: 'en0',
        address: '127.0.0.1',
      });
      await service.disable();

      vi.mocked(selectLanAddress).mockReturnValue({
        interfaceName: 'en0',
        address: '0.0.0.0',
      });
      vi.mocked(listLanCandidates).mockReturnValue([
        { interfaceName: 'en0', address: '0.0.0.0' },
      ]);
      await service.enable({ address: '0.0.0.0' });

      expect(service.grantedExplicitCandidate).toBeUndefined();
    } finally {
      // 0.0.0.0 binds INADDR_ANY for real; the listener must not outlive a
      // failing assertion on a shared runner.
      // 日本語: 0.0.0.0 は実際に INADDR_ANY（全インターフェース）にバインドする。共有ランナー上で検証が失敗しても、リスナーが生き残ってはならない。
      await service.disable();
    }
  });

  // 【補足】アドレスを指定しない enable（自動選択）で別のアドレスになっても、それは運用者の選択ではないので常設の許可を取り消さないこと。
  it('keeps the standing grant when an address-less enable auto-picks another address', async () => {
    // An empty HTTP enable body names no address: the service's automatic
    // selection is a fallback, not the operator's later choice, so it must
    // not supersede the daemon-start grant (#14140).
    // 日本語: 空の HTTP enable ボディはアドレスを指定していない。サービスの自動選択は代替手段であって運用者の後の選択ではないので、デーモン起動時の許可を置き換えてはならない（#14140）。
    const port = await unusedPort();
    const service = new LocalControlService({
      app: express(),
      credentials: new CredentialStore(),
      originAllowlist: new MutableOriginAllowlist({
        allowAny: false,
        origins: new Set(),
      }),
      attachWebSocket: vi.fn(),
      detachWebSocket: vi.fn(),
      getPort: () => port,
    });

    try {
      await service.enable({
        address: '127.0.0.1',
        allowExplicitAddress: true,
      });
      expect(service.grantedExplicitCandidate).toEqual({
        interfaceName: 'en0',
        address: '127.0.0.1',
      });
      await service.disable();

      vi.mocked(selectLanAddress).mockReturnValue({
        interfaceName: 'en0',
        address: '0.0.0.0',
      });
      vi.mocked(listLanCandidates).mockReturnValue([
        { interfaceName: 'en0', address: '0.0.0.0' },
      ]);
      await service.enable();

      expect(service.grantedExplicitCandidate).toEqual({
        interfaceName: 'en0',
        address: '127.0.0.1',
      });
    } finally {
      // 0.0.0.0 binds INADDR_ANY for real; the listener must not outlive a
      // failing assertion on a shared runner.
      // 日本語: 0.0.0.0 は実際に INADDR_ANY にバインドする。共有ランナー上で検証が失敗しても、リスナーが生き残ってはならない。
      await service.disable();
    }
  });

  // 【補足】許可済みと同じアドレスを（フラグなしの HTTP 経由で）再度指定しても、許可は維持されること。取り消すのは「別の」アドレスの場合だけ。
  it('keeps the standing grant when a re-enable posts the granted address', async () => {
    // The Web Shell card's disable→enable round trip re-posts the grant
    // through the HTTP path (no flag): superseding must fire only on a
    // DIFFERENT pick, or the card's primary #14136 flow would drop the
    // opt-in it exists to preserve.
    // 日本語: Web Shell カードの disable→enable の往復は、HTTP 経路（フラグなし）で許可済みアドレスを再送する。置き換えは「異なる」選択のときだけ起きなければならない。さもないと、カードの主要な #14136 の流れが、守るべき明示許可を失ってしまう。
    const port = await unusedPort();
    const service = new LocalControlService({
      app: express(),
      credentials: new CredentialStore(),
      originAllowlist: new MutableOriginAllowlist({
        allowAny: false,
        origins: new Set(),
      }),
      attachWebSocket: vi.fn(),
      detachWebSocket: vi.fn(),
      getPort: () => port,
    });

    await service.enable({
      address: '127.0.0.1',
      allowExplicitAddress: true,
    });
    await service.disable();
    await service.enable({ address: '127.0.0.1' });

    expect(service.grantedExplicitCandidate).toEqual({
      interfaceName: 'en0',
      address: '127.0.0.1',
    });
    await service.disable();
  });

  // 【補足】allowExplicitAddress フラグなし（HTTP 経由）の指定では、候補外アドレスでも許可を記録しないこと。
  it('records no grant without the CLI opt-in flag', async () => {
    // The HTTP enable path never sets the flag, so a posted address — even
    // one outside the candidate list — must not mint a grant.
    // 日本語: HTTP の enable 経路はこのフラグを決して設定しないので、送られたアドレスは（候補リスト外のものであっても）許可を生み出してはならない。
    const port = await unusedPort();
    const service = new LocalControlService({
      app: express(),
      credentials: new CredentialStore(),
      originAllowlist: new MutableOriginAllowlist({
        allowAny: false,
        origins: new Set(),
      }),
      attachWebSocket: vi.fn(),
      detachWebSocket: vi.fn(),
      getPort: () => port,
    });

    await service.enable({ address: '127.0.0.1' });

    expect(service.grantedExplicitCandidate).toBeUndefined();
    await service.disable();
  });

  // 【補足】フラグ付きでも、指定アドレスが自動候補に含まれているなら許可は不要なので記録しないこと。
  it('records no grant for an ordinary automatic candidate', async () => {
    // Disambiguating among candidates needs no grant: the address is already
    // reachable through the normal candidate path.
    // 日本語: 候補の中から選ぶだけなら許可は不要。そのアドレスは通常の候補経路で既に到達可能だから。
    vi.mocked(listLanCandidates).mockReturnValue([
      { interfaceName: 'en0', address: '127.0.0.1' },
    ]);
    const port = await unusedPort();
    const service = new LocalControlService({
      app: express(),
      credentials: new CredentialStore(),
      originAllowlist: new MutableOriginAllowlist({
        allowAny: false,
        origins: new Set(),
      }),
      attachWebSocket: vi.fn(),
      detachWebSocket: vi.fn(),
      getPort: () => port,
    });

    await service.enable({
      address: '127.0.0.1',
      allowExplicitAddress: true,
    });

    expect(service.grantedExplicitCandidate).toBeUndefined();
    await service.disable();
  });

  // 【補足】enable が失敗（EACCES）した場合は許可を記録しないこと。
  it('records no grant when the enable fails', async () => {
    // EACCES is not retried by the port fallback, so the enable still fails
    // rather than rebinding on another port.
    // 日本語: EACCES はポートフォールバックで再試行されないので、別ポートで再バインドせずに enable はそのまま失敗する。
    const service = new LocalControlService({
      app: express(),
      credentials: new CredentialStore(),
      originAllowlist: new MutableOriginAllowlist({
        allowAny: false,
        origins: new Set(),
      }),
      attachWebSocket: (server) => {
        vi.spyOn(server, 'listen').mockImplementationOnce(() => {
          queueMicrotask(() =>
            server.emit(
              'error',
              Object.assign(new Error('Permission denied'), {
                code: 'EACCES',
              }),
            ),
          );
          return server;
        });
      },
      detachWebSocket: vi.fn(),
      getPort: () => 4170,
    });

    await expect(
      service.enable({ address: '127.0.0.1', allowExplicitAddress: true }),
    ).rejects.toThrow();

    expect(service.grantedExplicitCandidate).toBeUndefined();
  });

  // 【補足】WebSocket にアップグレード済みで、クローズに応答しない相手が繋がっていても、disable() が 5 秒以内に完了すること。
  // 手順: 1. 'upgrade' イベントで生の 101 応答を返す（ACP のトランスポートに依存しないため） 2. クライアントからアップグレード要求を送る
  // 3. disable() と 5 秒のタイマーを Promise.race で競わせ、タイマーが先なら失敗とする。
  it('disable resolves over a paired upgraded peer that never answers close', async () => {
    // closeAllConnections() does not reach sockets detached by an upgrade;
    // without the tracked destroy in close(), disable() hangs forever on a
    // non-reading paired ACP peer. The upgrade is accepted raw so the pin
    // does not depend on the ACP transport.
    // 日本語: closeAllConnections() はアップグレードで HTTP サーバーから切り離されたソケットには届かない。close() 内で追跡済みソケットを
    // destroy しなければ、読み取りをしないペアリング済み ACP 相手のせいで disable() が永久に終わらない。アップグレードは生のまま受け付けるので、
    // この検証は ACP のトランスポートに依存しない。
    const port = await unusedPort();
    const service = new LocalControlService({
      app: express(),
      credentials: new CredentialStore(),
      originAllowlist: new MutableOriginAllowlist({
        allowAny: false,
        origins: new Set(),
      }),
      attachWebSocket: (server) => {
        server.on('upgrade', (_req, socket) => {
          socket.write(
            'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
          );
        });
      },
      detachWebSocket: () => {},
      getPort: () => port,
    });
    await service.enable();
    const client = await new Promise<NetSocket>((resolve, reject) => {
      const sock = netConnect(port, '127.0.0.1', () => {
        sock.write(
          'GET /acp HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
        );
      });
      sock.once('data', () => resolve(sock));
      sock.on('error', reject);
    });
    try {
      let timer: NodeJS.Timeout | undefined;
      const bounded = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                'disable() did not resolve over a non-answering upgraded peer',
              ),
            ),
          5_000,
        );
      });
      await Promise.race([service.disable(), bounded]);
      clearTimeout(timer);
    } finally {
      client.destroy();
      // Bounded: on a mutant that hangs disable(), an unbounded await here
      // would mask the explicit race rejection with a test timeout.
      // 日本語: 時間制限付きにする: disable() が止まる変異体（mutant）に対して、ここで無制限に await すると、明示的な race の reject がテストのタイムアウトに覆い隠されてしまう。
      await Promise.race([
        service.disable(),
        new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
      ]).catch(() => undefined);
    }
  }, 10_000);
});
