/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Server } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Request } from 'express';
import type { OriginMatcher } from '../auth.js';

// 【補足】このファイルの役割: リクエスト（またはアップグレード要求のソケット）が、デーモンの
// どの待ち受けリスナー（primary / local-control / remote-access）に届いたかを識別する。
// http.Server オブジェクト自体に Symbol キーで識別情報を「刻印（tag）」し、リクエストの
// `req.socket.server` からたどって読み出す。認証（auth.ts / credentials.ts）がリスナーごとに
// 受理するトークンを切り替えるための土台。tagListener() は service.ts（Local Control）と
// remote-access.ts が呼び、listenerIdentityOf() は auth.ts、sse-occupancy.ts などが呼ぶ。

/**
 * Which listener a request arrived on.
 *
 * `primary` is the listener `qwen serve` binds at startup — loopback by
 * default, or whatever `--hostname` names. `local-control` is the LAN
 * listener attached at runtime by {@link LocalControlService}.
 *
 * The distinction is load-bearing for auth: the runtime token authenticates
 * only on `primary`, the pairing token only on `local-control`. That is the
 * invariant the Tauri proxy enforced by rejecting a request that already
 * carried the runtime token; in-daemon we get it by attributing the request to
 * its listener instead.
 *
 * 日本語
 * リクエストがどのリスナーに届いたか。
 *
 * `primary` は `qwen serve` が起動時にバインドするリスナー（デフォルトはループバック、または
 * `--hostname` で指定したもの）。`local-control` は {@link LocalControlService} が実行時に
 * 追加する LAN 用リスナー。
 *
 * この区別は認証にとって不可欠である: ランタイムトークンは `primary` でのみ、ペアリング
 * トークンは `local-control` でのみ認証される。これは以前 Tauri 製プロキシが、既にランタイム
 * トークンを持つリクエストを拒否することで強制していた不変条件であり、デーモン内では代わりに
 * リクエストをそのリスナーに帰属させることで実現する。
 * 【補足】`remote-access` はリモートアクセス機能（remote-access.ts）用のリスナーで、リモート
 * トークンのみを受理する（credentials.ts の verify() 参照）。
 */
export type ListenerKind = 'primary' | 'local-control' | 'remote-access';

// 【補足】リスナー 1 つの識別情報。kind 以外は local-control 等で Host/Origin 検査に使う任意項目。
export interface ListenerIdentity {
  readonly kind: ListenerKind;
  /**
   * The authority this listener advertises, lowercased, e.g.
   * `192.168.1.42:4170`. Set for `local-control`, where it is the sole
   * accepted `Host` value. Undefined for `primary`, which derives its
   * allowlist from the bind + port instead.
   *
   * 日本語
   * このリスナーが広告する authority（小文字化済み。例: `192.168.1.42:4170`）。`local-control`
   * で設定され、そこでは受理する唯一の `Host` ヘッダー値となる。`primary` では undefined で、
   * 許可リストはバインドアドレスとポートから導出する。
   */
  readonly authority?: string;
  /** Exact browser Origin accepted by the Local Control WebSocket gate. （Local Control の WebSocket ゲートが受理する、ブラウザ Origin の完全一致値） */
  readonly origin?: string;
  readonly allowedOrigins?: OriginMatcher;
}

/**
 * Identity is stamped on the `http.Server` object itself rather than tracked
 * in a side table keyed by port. A port comparison silently degrades if the
 * OS reuses the port after a restart; a tag set at construction cannot drift
 * from the socket it describes.
 *
 * `Symbol.for` rather than a module-local symbol so the tag survives duplicate
 * copies of this module in a workspace with hoisting quirks — a request whose
 * identity fails to resolve is treated as `primary`, which would let a pairing
 * token be presented to the operator listener if the lookup ever missed.
 *
 * 日本語
 * 識別情報は、ポートをキーにした別表で管理するのではなく `http.Server` オブジェクト自体に刻印する。
 * ポートで比較すると、再起動後に OS が同じポートを再利用したときに気付かぬまま誤判定し得るが、
 * 生成時に付けたタグは対象のソケットとずれることがない。
 *
 * モジュール内ローカルの Symbol ではなく `Symbol.for` を使うのは、ホイスティングの癖のある
 * ワークスペースでこのモジュールが重複してロードされてもタグが共有されるようにするため。
 * 識別に失敗したリクエストは `primary` として扱われるので、もし参照に失敗すれば、ペアリング
 * トークンを運用者用リスナーに提示できてしまうことになる。
 * 【補足】Symbol.for(key) はグローバルなシンボルレジストリから同じキーのシンボルを返すため、
 * 別々にロードされたモジュールのコピー間でも同一のキーになる。
 */
const LISTENER_TAG = Symbol.for('qwen.serve.listenerIdentity');

// 【補足】`[LISTENER_TAG]?:` は計算されたプロパティキー（シンボル）を持つ任意プロパティの型。
type Tagged = { [LISTENER_TAG]?: ListenerIdentity };

// 【補足】サーバー生成直後に呼び、そのサーバーで受けたすべてのリクエストの識別情報を決める。
// `as unknown as Tagged` は型を強制変換する二段キャスト（Java のキャストより緩く、実行時チェックは無い）。
export function tagListener(server: Server, identity: ListenerIdentity): void {
  (server as unknown as Tagged)[LISTENER_TAG] = identity;
}

const PRIMARY: ListenerIdentity = { kind: 'primary' };

function fromServer(server: unknown): ListenerIdentity | undefined {
  if (!server || typeof server !== 'object') return undefined;
  return (server as Tagged)[LISTENER_TAG];
}

/**
 * Resolve the listener an Express request arrived on.
 *
 * Falls back to `primary` when the socket has no server backreference — which
 * happens in unit tests that drive handlers with a synthetic `req`. Defaulting
 * to `primary` is the safe direction: it means an untagged request is held to
 * the runtime token, never to the weaker pairing credential.
 *
 * 日本語
 * Express のリクエストが届いたリスナーを解決する。
 *
 * ソケットにサーバーへの逆参照が無い場合（合成した `req` でハンドラを動かす単体テストで起きる）は
 * `primary` にフォールバックする。`primary` をデフォルトにするのは安全側の選択である: タグの無い
 * リクエストは、より弱いペアリング認証情報ではなく、ランタイムトークンで判定されることになる。
 */
export function listenerIdentityOf(req: Request): ListenerIdentity {
  const socket = req.socket as unknown as { server?: unknown };
  return fromServer(socket?.server) ?? PRIMARY;
}

/** Same resolution for the raw socket handed to an `'upgrade'` listener. （`'upgrade'` イベント（WebSocket 等）のリスナーに渡される生ソケットに対する同じ解決処理） */
export function listenerIdentityOfSocket(socket: Duplex): ListenerIdentity {
  const withServer = socket as unknown as { server?: unknown };
  return fromServer(withServer?.server) ?? PRIMARY;
}
