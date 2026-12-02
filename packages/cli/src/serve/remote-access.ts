/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` デーモンの「リモートアクセス入口（remote-access entrance）」を管理する。
// - 通常デーモンはループバック（127.0.0.1）で待ち受けるが、本サービスは LAN 上の別端末（スマホ等）から
//   接続できるよう、指定ネットワークインターフェースに第 2 の HTTP(S) リスナーを動的に開閉する。
// - 接続にはランダム生成のリモートトークン（CredentialStore.setRemoteToken）が必要で、許可するページ
//   オリジン（Origin ヘッダー）も厳密なリストで管理する。
// - 生成元: packages/cli/src/serve/server.ts（new RemoteAccessService）。HTTP ルートは
//   packages/cli/src/serve/routes/remote-access.ts から enable/disable/updateOrigins/resetToken が呼ばれる。
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { networkInterfaces } from 'node:os';
import type { Socket } from 'node:net';
import type { Application } from 'express';
import { MutableOriginAllowlist, parseAllowOriginPatterns } from './auth.js';
import { PAIRING_LISTENER_MAX_CONNECTIONS } from './daemon-status.js';
import type { CredentialStore } from './local-control/credentials.js';
import { tagListener } from './local-control/listener-identity.js';
import { SOCKET_KEEPALIVE_IDLE_MS } from './socket-keepalive.js';

// 【補足】このマシンの外部向け IPv4 インターフェース（internal=ループバック以外）を列挙する。
// UI でどのアドレスにリスナーを開くか選ばせるための候補一覧になる。
export function remoteAccessInterfaces() {
  return Object.entries(networkInterfaces()).flatMap(
    ([interfaceName, entries]) =>
      (entries ?? [])
        .filter((entry) => entry.family === 'IPv4' && !entry.internal)
        .map(({ address }) => ({ interfaceName, address })),
  );
}

// 【補足】code にはクライアント向けの機械可読なエラーコード（'invalid_origins' 等）を入れる。
// `readonly code` はコンストラクタ引数で宣言と代入を同時に行う TypeScript の「パラメータプロパティ」構文。
export class RemoteAccessError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface RemoteAccessOptions {
  address?: string;
  port?: number;
  origins?: string[];
}

// 【補足】現在開いているリモートリスナーの状態。generation は有効化時とトークン再発行時に新しく採番される ID
// （オリジン更新では変わらない）で、クライアントが接続世代の変化を検知するのに使う【推測】。
interface ActiveEntrance {
  server: Server;
  sockets: Set<Socket>;
  url: string;
  address: string;
  port: number;
  token: string;
  generation: string;
  origins: string[];
}

// 【補足】ローカルのページ（任意ポートの 127.0.0.1 / localhost）は常に許可オリジンに含める。
const LOCAL_ORIGINS = ['http://127.0.0.1:*', 'http://localhost:*'];

// 【補足】ユーザー入力のオリジン一覧を検証・正規化する。http/https のみ、認証情報・パス・クエリ・
// ハッシュ・ワイルドカードを含まない「正確なオリジン」だけを受け付け、重複は Set で除去する（最大 32 件）。
function exactOrigins(origins: string[]): string[] {
  if (origins.length > 32) {
    throw new RemoteAccessError(
      'invalid_origins',
      'At most 32 page origins are supported.',
    );
  }
  return [
    ...new Set(
      origins.map((origin) => {
        try {
          const url = new URL(origin);
          if (
            !['http:', 'https:'].includes(url.protocol) ||
            url.username ||
            url.password ||
            url.pathname !== '/' ||
            url.search ||
            url.hash ||
            url.hostname.includes('*')
          )
            throw new Error();
          return url.origin;
        } catch {
          throw new RemoteAccessError(
            'invalid_origins',
            'Enter exact HTTP or HTTPS page origins, without paths or wildcards.',
          );
        }
      }),
    ),
  ];
}

// 【補足】リモートアクセス入口のライフサイクル（有効化・オリジン更新・トークン再発行・無効化）を管理するクラス。
// `#active` などの `#` 付きフィールドは ECMAScript のプライベートフィールドで、実行時にも外部から参照できない
// （TypeScript の `private` はコンパイル時チェックのみなのと異なる）。
// #transition は操作を直列化するための Promise チェーン（#serialize 参照）。
export class RemoteAccessService {
  #active?: ActiveEntrance;
  #transition: Promise<unknown> = Promise.resolve();
  #disposed = false;

  constructor(
    private readonly deps: {
      app: Application;
      credentials: CredentialStore;
      getPort(): number;
      attachWebSocket(server: Server): void;
      detachWebSocket(server: Server): void;
      tlsPaths?: { cert: string; key: string };
    },
  ) {}

  status() {
    const active = this.#active;
    return {
      active: Boolean(active),
      defaultPort: this.deps.getPort(),
      interfaces: remoteAccessInterfaces(),
      ...(active
        ? {
            url: active.url,
            address: active.address,
            port: active.port,
            generation: active.generation,
            origins: active.origins,
            encrypted: Boolean(this.deps.tlsPaths),
          }
        : {}),
    };
  }

  // 【補足】status() にトークン本体を加えて返す。トークンは機微情報なので明示的な reveal 時のみ含める。
  reveal() {
    return { ...this.status(), token: this.#active?.token };
  }

  // 【補足】リモートリスナーを開く。手順:
  // 1. 破棄中なら拒否、既に有効なら現在の状態を返す（冪等）。
  // 2. バインドするアドレスを決定（インターフェースが 1 つだけなら自動選択）し、ポートを検証する。
  // 3. 許可オリジンのマッチャーを作り、TLS 設定があれば HTTPS、無ければ HTTP サーバーを作る。
  // 4. 32 バイトのランダムトークンを発行し CredentialStore に登録、WebSocket を接続して listen する。
  // 5. 失敗時はトークン・WebSocket・ソケットをすべて後始末し、RemoteAccessError に変換して投げる。
  enable(options: RemoteAccessOptions = {}) {
    return this.#serialize(async () => {
      if (this.#disposed)
        throw new RemoteAccessError(
          'daemon_draining',
          'The daemon is shutting down.',
        );
      if (this.#active) return this.status();
      const interfaces = remoteAccessInterfaces();
      const address =
        options.address ??
        (interfaces.length === 1 ? interfaces[0]!.address : undefined);
      if (!address || !interfaces.some((entry) => entry.address === address)) {
        throw new RemoteAccessError(
          'select_interface',
          'Select a current network interface on this server.',
        );
      }
      const port = options.port ?? this.deps.getPort();
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new RemoteAccessError(
          'invalid_port',
          'Port must be an integer between 0 and 65535.',
        );
      }
      const origins = exactOrigins(options.origins ?? []);
      const matcher = new MutableOriginAllowlist(
        parseAllowOriginPatterns([...LOCAL_ORIGINS, ...origins]),
      );
      const tls = this.deps.tlsPaths;
      const server = tls
        ? createSecureServer(
            { cert: readFileSync(tls.cert), key: readFileSync(tls.key) },
            this.deps.app,
          )
        : createServer(this.deps.app);
      const token = randomBytes(32).toString('base64url');
      const sockets = new Set<Socket>();
      server.on('connection', (socket) => {
        sockets.add(socket);
        socket.once('close', () => sockets.delete(socket));
        // Same keepalive policy as the primary listener.
        // 主リスナーと同じキープアライブ方針を適用する。
        socket.setKeepAlive(true, SOCKET_KEEPALIVE_IDLE_MS);
      });
      server.maxConnections = PAIRING_LISTENER_MAX_CONNECTIONS;
      server.headersTimeout = 10_000;
      server.requestTimeout = 30 * 60_000;
      server.keepAliveTimeout = 5000;
      // 【補足】tagListener でこのサーバーが「リモートアクセス用リスナー」であることを記録し、
      // 認証ミドルウェアが接続元リスナーに応じて許可オリジン等を判定できるようにする。
      tagListener(server, { kind: 'remote-access', allowedOrigins: matcher });
      this.deps.credentials.setRemoteToken(token);
      try {
        this.deps.attachWebSocket(server);
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(port, address, () => {
            server.removeListener('error', reject);
            const bound = server.address();
            if (!bound || typeof bound === 'string') {
              reject(new Error('Remote listener has no TCP address.'));
              return;
            }
            const url = new URL(
              `${tls ? 'https' : 'http'}://${address}:${bound.port}`,
            ).origin;
            // 【補足】実際にバインドされたポート（port=0 指定時は OS が割り当て）から自身の URL を確定し、
            // 自分自身のオリジン（'self'）も許可リストに加える。
            matcher.add('self', url);
            tagListener(server, {
              kind: 'remote-access',
              authority: `${address}:${bound.port}`,
              origin: url,
              allowedOrigins: matcher,
            });
            this.#active = {
              server,
              sockets,
              url,
              address,
              port: bound.port,
              token,
              generation: randomUUID(),
              origins,
            };
            resolve();
          });
        });
      } catch (error) {
        this.deps.credentials.setRemoteToken(undefined);
        this.deps.detachWebSocket(server);
        for (const socket of sockets) socket.destroy();
        if (server.listening) server.close();
        const code = (error as NodeJS.ErrnoException).code;
        throw new RemoteAccessError(
          code ?? 'enable_failed',
          error instanceof Error
            ? error.message
            : 'Could not open the remote listener.',
        );
      }
      // 【補足】起動後にサーバーエラーが起きたら入口を自動的に閉じる（失敗はログ等なしで握りつぶす）。
      server.on('error', () => {
        void this.disable().catch(() => {});
      });
      return this.status();
    });
  }

  // 【補足】許可オリジンを差し替える。既存接続は新しいポリシーで再認証させるため一度切断する（#disconnect）。
  updateOrigins(origins: string[]) {
    return this.#serialize(async () => {
      const active = this.#requireActive();
      const exact = exactOrigins(origins);
      const matcher = new MutableOriginAllowlist(
        parseAllowOriginPatterns([...LOCAL_ORIGINS, ...exact, active.url]),
      );
      active.origins = exact;
      tagListener(active.server, {
        kind: 'remote-access',
        authority: `${active.address}:${active.port}`,
        origin: active.url,
        allowedOrigins: matcher,
      });
      this.#disconnect(active);
      return this.status();
    });
  }

  // 【補足】トークンを再発行し、旧トークンで接続していたクライアントを切断する。新トークンを含む状態を返す。
  resetToken() {
    return this.#serialize(async () => {
      const active = this.#requireActive();
      active.token = randomBytes(32).toString('base64url');
      active.generation = randomUUID();
      this.deps.credentials.setRemoteToken(active.token);
      this.#disconnect(active);
      return this.reveal();
    });
  }

  // 【補足】リスナーを閉じる。トークンは先に無効化し、server.close() の完了（既存ソケット破棄後）を待つ。
  disable() {
    return this.#serialize(async () => {
      const active = this.#active;
      this.deps.credentials.setRemoteToken(undefined);
      if (!active) return this.status();
      const closed = new Promise<void>((resolve, reject) => {
        active.server.close((error) => (error ? reject(error) : resolve()));
      });
      this.deps.detachWebSocket(active.server);
      for (const socket of active.sockets) socket.destroy();
      await closed;
      this.#active = undefined;
      return this.status();
    });
  }

  // 【補足】デーモン終了時に呼ばれる。以降の enable() は 'daemon_draining' で拒否される。
  dispose() {
    this.#disposed = true;
    return this.disable();
  }

  #requireActive() {
    if (!this.#active)
      throw new RemoteAccessError('remote_access_off', 'Remote access is off.');
    return this.#active;
  }

  // 【補足】WebSocket を一度外し全ソケットを破棄してから付け直す。リスナー自体は開いたまま、
  // 既存のクライアント接続だけを強制的に切る。
  #disconnect(active: ActiveEntrance) {
    this.deps.detachWebSocket(active.server);
    for (const socket of active.sockets) socket.destroy();
    this.deps.attachWebSocket(active.server);
  }

  // 【補足】非同期操作を直列化する。前の操作の完了後に次を実行し、前の操作が失敗してもチェーンが
  // 止まらないよう catch で握りつぶした Promise を保持する（呼び出し元には元の結果/例外が返る）。
  #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.#transition.then(operation);
    this.#transition = next.catch(() => {});
    return next;
  }
}
