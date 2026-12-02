/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import type { Socket } from 'node:net';
import type { Application } from 'express';
import type { SleepInhibitorHandle } from '@qwen-code/qwen-code-core';
import { sleepInhibitor } from '@qwen-code/qwen-code-core';
import type { MutableOriginAllowlist } from '../auth.js';
import type { DaemonLogger } from '../daemon-logger.js';
import { PAIRING_LISTENER_MAX_CONNECTIONS } from '../daemon-status.js';
import type { CredentialStore } from './credentials.js';
import { tagListener } from './listener-identity.js';
import { enableSocketKeepalive } from '../socket-keepalive.js';
import {
  isLanIpv4,
  isSoftwareNetwork,
  listLanCandidates,
  selectLanAddress,
  type LanCandidate,
} from './lan-interfaces.js';
import {
  writeStderrLine,
  writeStderrLineSafe,
} from '../../utils/stdioHelpers.js';

// 【補足】このファイルの役割: Local Control 機能の本体 LocalControlService。
// LAN 側に 2 つ目の HTTP(S) リスナーを動的に立ち上げ／停止し、そのリスナー専用のペアリング
// トークン（QR コードの URL フラグメントに埋め込む）・CORS 許可オリジン・スリープ抑止
// （sleepInhibitor）をまとめて管理する。2 つ目のリスナーは primary と同じ Express アプリを
// そのまま配信し、認証はリスナー識別（listener-identity.ts）でスコープ分けする。
// - 生成: server.ts（`new LocalControlService({...})`）。
// - 利用: routes/workspace-local-control.ts（HTTP 経由の有効化/無効化/状態取得）、
//   commands/serve.ts（CLI の `--local-control` / `--local-control-address` 経路）、
//   run-qwen-serve.ts（終了時の dispose）。
// - enable/disable は #serialize() で直列化され、同時実行による二重バインド等を防ぐ。

/** Key under which the LAN origin is registered in the mutable CORS allowlist. （可変な CORS 許可リストに LAN 側オリジンを登録する際のキー） */
const CORS_KEY = 'local-control';
// 【補足】LAN リスナーの HTTP タイムアウト設定（ヘッダー受信 10 秒、アイドル keep-alive 5 秒、
// リクエスト全体 30 分）。理由は #enable() 内のコメント参照。
const HEADERS_TIMEOUT_MS = 10_000;
const KEEP_ALIVE_TIMEOUT_MS = 5_000;
const REQUEST_TIMEOUT_MS = 30 * 60_000;

// 【補足】ペアリングトークン。id は失効用の識別子、secret は QR の URL に載せる秘密値。
interface PairingToken {
  readonly id: string;
  readonly secret: string;
}

// 【補足】status()/enable()/disable() が返す Local Control の状態。HTTP 応答としてそのまま
// Web Shell 等の UI に返される（urlRedacted はルート側で設定される）。
export interface LocalControlStatus {
  active: boolean;
  /**
   * Paired URL, token in the fragment. Present only while active.
   *
   * The fragment is deliberate: fragments are not sent to the server, do not
   * appear in access logs, and are not carried on cross-origin navigations, so
   * the pairing secret stays client-side after the scan.
   *
   * 日本語
   * ペアリング用 URL。トークンはフラグメント（`#` 以降）に入る。有効化中のみ存在する。
   *
   * フラグメントを使うのは意図的: フラグメントはサーバーに送信されず、アクセスログにも残らず、
   * クロスオリジンの遷移にも引き継がれないので、スキャン後もペアリング秘密値はクライアント側に留まる。
   */
  url?: string;
  /**
   * True while active when the pairing `url` was withheld from THIS response
   * because the caller lacked operator authority. The URL is printed to the
   * daemon terminal instead; UIs should point the operator there rather than
   * render an empty pairing block.
   *
   * 日本語
   * 有効化中で、呼び出し元に運用者権限が無いためこの応答からペアリング `url` を伏せた場合に true。
   * URL は代わりにデーモンの端末に表示されるので、UI は空のペアリング欄を描画するのではなく
   * 運用者に端末を見るよう案内すべきである。
   */
  urlRedacted?: boolean;
  interfaceName?: string;
  address?: string;
  port?: number;
  sleepInhibited?: boolean;
  /**
   * Whether the LAN listener is TLS-terminated. Surfaced because the UI's
   * safety line ("Trusted Wi-Fi · Unencrypted · …") has to tell the truth
   * about the specific session rather than assume the common case.
   *
   * 日本語
   * LAN リスナーが TLS 終端されているか。UI の安全性表示（「信頼できる Wi-Fi · 暗号化なし · …」）が
   * よくあるケースを仮定せず、そのセッションについて事実を伝える必要があるので公開している。
   */
  encrypted?: boolean;
}

// 【補足】enable() のオプション。
export interface LocalControlEnableOptions {
  /** Which LAN address to expose, when the host has more than one. （ホストに LAN アドレスが複数ある場合に、どれを公開するか） */
  address?: string;
  /**
   * Set only by the CLI's `--local-control-address` path: the named address
   * is recorded as the daemon's standing explicit grant (#14136) so the Web
   * Shell card can re-enable it after a disable. The HTTP enable route
   * refuses non-candidate addresses that do not match this grant, so the
   * opt-in stays bound to operator provenance rather than to the shape of a
   * caller-supplied string.
   *
   * 日本語
   * CLI の `--local-control-address` 経路だけが設定する: 指定されたアドレスをデーモンの恒常的な
   * 明示許可（#14136）として記録し、無効化した後でも Web Shell のカードから再有効化できるようにする。
   * HTTP の有効化ルートは、候補外でこの許可にも一致しないアドレスを拒否するので、オプトインは
   * 呼び出し元が渡す文字列の形ではなく、運用者という出所に結び付いたままになる。
   */
  allowExplicitAddress?: boolean;
  /**
   * Path + query the QR should open, e.g. `/?workspace=%2Fsrc%2Fapp`. Lets the
   * phone land on the session the operator was looking at rather than the
   * daemon root — the CLI path always advertised the root.
   *
   * 日本語
   * QR コードで開くパスとクエリ（例: `/?workspace=%2Fsrc%2Fapp`）。スマートフォンがデーモンの
   * ルートではなく、運用者が見ていたセッションを直接開けるようにする（CLI 経路は常にルートを広告していた）。
   */
  target?: string;
}

// 【補足】target が URL として解釈できない場合のエラー。code はルート側で HTTP エラーに変換される。
export class InvalidLocalControlTargetError extends Error {
  readonly code = 'invalid_local_control_target';
  constructor() {
    super('Local Control target must be a valid URL target.');
    this.name = 'InvalidLocalControlTargetError';
  }
}

// 【補足】LAN リスナーのバインド失敗を分類したもの（normalizeBindError で OS の errno から変換）。
export type LocalControlBindErrorCode =
  | 'address_in_use'
  | 'bind_denied'
  | 'invalid_address';

// 【補足】コンストラクタ引数の `readonly code` のような書き方は「パラメータプロパティ」で、
// 引数と同名の readonly フィールドを自動で宣言・代入する TypeScript の省略記法。
// `{ cause }` は ES2022 の Error cause で、元の OS エラーを保持する。
export class LocalControlBindError extends Error {
  constructor(
    readonly code: LocalControlBindErrorCode,
    readonly errno: string,
    message: string,
    cause: Error,
  ) {
    super(message, { cause });
    this.name = 'LocalControlBindError';
  }
}

// 【補足】LocalControlService が依存する外部機能（server.ts が注入する）。依存を注入する形に
// しているので、テスト（service.test.ts）では各機能をモックに差し替えられる。
export interface LocalControlServiceDeps {
  /** The same Express app the primary listener serves. （primary リスナーが配信するのと同じ Express アプリ） */
  app: Application;
  /** Credential store the LAN listener's pairing token is registered in. （LAN リスナーのペアリングトークンを登録する認証情報ストア） */
  credentials: CredentialStore;
  /** CORS allowlist the LAN origin is added to while active. （有効化中に LAN 側オリジンを追加する CORS 許可リスト） */
  originAllowlist: MutableOriginAllowlist;
  /** Attach/detach the ACP WebSocket upgrade listener to the LAN server. （LAN サーバーに ACP 用 WebSocket アップグレードのリスナーを付け外しする） */
  attachWebSocket(server: Server): void;
  detachWebSocket(server: Server): void;
  /** Primary listener port to try first for the LAN listener. （LAN リスナーでまず試す、primary リスナーのポート番号） */
  getPort(): number;
  daemonLog?: Pick<DaemonLogger, 'warn'>;
  /**
   * `--tls-cert` / `--tls-key` paths, when the daemon was started with them.
   *
   * The LAN listener has to match the daemon's transport. Serving plaintext
   * off a daemon the operator deliberately put behind TLS would quietly
   * downgrade the surface that is by definition the *more* exposed of the two,
   * and the advertised origin would not match what the browser sees.
   *
   * Read at enable time rather than captured at boot so a certificate renewed
   * while the daemon was running is picked up by the next pairing.
   *
   * 日本語
   * デーモンが `--tls-cert` / `--tls-key` 付きで起動された場合の各パス。
   *
   * LAN リスナーはデーモンの通信方式に合わせなければならない。運用者が意図して TLS の背後に
   * 置いたデーモンから平文で配信すると、定義上 2 つのうち「より」露出している接続面を黙って
   * ダウングレードすることになり、広告するオリジンもブラウザが見るものと一致しなくなる。
   *
   * 起動時に保持せず有効化のたびに読むので、デーモン稼働中に更新された証明書も次のペアリングで使われる。
   */
  tlsPaths?: { cert: string; key: string };
}

/**
 * Owns the LAN listener, its credential, and its sleep assertion.
 *
 * This is the whole of what `local_control.rs` did, minus the proxying. The
 * Rust file bound a LAN socket and forwarded bytes to the loopback daemon,
 * rewriting `Host`, `Origin`, `Authorization`, and `Sec-WebSocket-Protocol` on
 * the way through — all of it compensation for one fact: `qwen serve` fixed
 * its bind address at startup and could not add a listener later.
 *
 * Here the second listener serves the same Express app directly. There are no
 * bytes to rewrite because there is no hop: the request arrives at the daemon
 * already, and the checks the proxy performed by rewriting are performed by
 * the middleware the app already has, scoped by listener identity.
 *
 * 日本語
 * LAN リスナー、その認証情報、そのスリープ抑止を所有する。
 *
 * これは `local_control.rs` が行っていたことのすべてから、プロキシ処理を除いたもの。Rust 版は
 * LAN ソケットをバインドしてループバックのデーモンへバイト列を転送し、途中で `Host`、`Origin`、
 * `Authorization`、`Sec-WebSocket-Protocol` を書き換えていた。それはすべて「`qwen serve` は
 * 起動時にバインドアドレスを固定し、後からリスナーを追加できない」という 1 つの事実への補償だった。
 *
 * ここでは 2 つ目のリスナーが同じ Express アプリを直接配信する。中継が無いので書き換えるバイトも
 * 無い: リクエストは最初からデーモンに届き、プロキシが書き換えで行っていた検査は、アプリが既に
 * 持つミドルウェアがリスナー識別によってスコープを分けて行う。
 * 【補足】主なフィールド: #server（稼働中の LAN サーバー。undefined なら無効）、#sockets（アップグレード
 * 済みを含む接続の追跡）、#token / #selected / #port / #url（現在のペアリング情報）、#sleep（スリープ
 * 抑止ハンドル）、#grantedExplicitCandidate（CLI で明示許可された候補外アドレス）、
 * #transition（enable/disable を直列化するための Promise チェーン）。
 */
export class LocalControlService {
  readonly #deps: LocalControlServiceDeps;
  #server: Server | undefined;
  #sockets = new Set<Socket>();
  #token: PairingToken | undefined;
  #selected: LanCandidate | undefined;
  #port: number | undefined;
  #sleep: SleepInhibitorHandle | undefined;
  #url: string | undefined;
  #grantedExplicitCandidate: LanCandidate | undefined;
  #transition: Promise<void> = Promise.resolve();

  constructor(deps: LocalControlServiceDeps) {
    this.#deps = deps;
  }

  get active(): boolean {
    return this.#server !== undefined;
  }

  /**
   * The out-of-candidate-list address the operator granted via
   * `--local-control-address`, recorded when that enable succeeds. Survives
   * disable: the grant is the daemon-start decision, not the session's. A
   * later successful enable on a DIFFERENT address supersedes it — the
   * operator's newer choice outranks the startup one. The HTTP enable route
   * admits only automatic candidates or this address.
   *
   * 日本語
   * 運用者が `--local-control-address` で許可した、候補一覧外のアドレス（その有効化が成功した時点で
   * 記録される）。無効化しても残る: この許可はセッションではなくデーモン起動時の判断だからである。
   * 後で「別の」アドレスで有効化に成功すると置き換わる（運用者の新しい選択が起動時の選択より優先）。
   * HTTP の有効化ルートは自動候補かこのアドレスだけを受け入れる。
   * 【補足】`get` はゲッター（Java の getXxx() に相当するが、呼び出し側は `service.grantedExplicitCandidate`
   * とプロパティとして読む）。routes/workspace-local-control.ts が参照する。
   */
  get grantedExplicitCandidate(): LanCandidate | undefined {
    return this.#grantedExplicitCandidate;
  }

  // 【補足】現在の状態を返す。必要な情報が 1 つでも欠けていれば無効（active: false）とみなす。
  // sleepInhibited はハンドルの有無だけでなく、抑止プロセスが実際に動いているかも確認する。
  status(): LocalControlStatus {
    if (
      !this.#server ||
      !this.#token ||
      !this.#selected ||
      this.#port === undefined
    ) {
      return { active: false };
    }
    return {
      active: true,
      url: this.#url,
      interfaceName: this.#selected.interfaceName,
      address: this.#selected.address,
      port: this.#port,
      sleepInhibited: this.#sleep !== undefined && sleepInhibitor.isRunning(),
      encrypted: this.#deps.tlsPaths !== undefined,
    };
  }

  /**
   * Bring the LAN listener up. Enabling while already active is a no-op that
   * returns the existing status rather than re-minting: a second scan of the
   * same QR must keep working, and silently invalidating the token the user is
   * mid-pairing with would be indistinguishable from a bug.
   *
   * 日本語
   * LAN リスナーを起動する。既に有効なときの有効化は何もせず、新しいトークンを発行し直さずに
   * 既存の状態を返す: 同じ QR コードを 2 回スキャンしても動き続ける必要があり、ユーザーが
   * ペアリング中のトークンを黙って無効化すればバグと区別がつかないからである。
   */
  async enable(
    options: LocalControlEnableOptions = {},
  ): Promise<LocalControlStatus> {
    return this.#serialize(() => this.#enable(options));
  }

  // 【補足】有効化の本体。処理の流れ:
  // 1) アドレス選択（selectLanAddress。失敗時は lan-interfaces.ts のエラーを投げる）、target の検証、
  //    ペアリングトークン発行
  // 2) HTTP または HTTPS サーバーを生成し、接続数上限・keep-alive・各種タイムアウト・リスナー識別タグを設定
  // 3) ペアリングトークンを認証ストアに登録し、WebSocket アップグレード処理を接続
  // 4) primary と同じポートでのバインドを試み、使用中（EADDRINUSE）なら OS 任せのポート（0）で再試行
  // 5) 失敗時は登録したものをすべて巻き戻して例外を再送出
  // 6) 成功時は状態を保存し、明示許可の記録/解除、警告ログ出力、スリープ抑止の取得を行う
  async #enable(
    options: LocalControlEnableOptions,
  ): Promise<LocalControlStatus> {
    if (this.active) return this.status();

    const selected = selectLanAddress(options.address);
    const target = resolveLocalControlTarget(options.target);
    const token = mintPairingToken();
    const tls = this.#deps.tlsPaths;
    const scheme = tls ? 'https' : 'http';
    const endpointFor = (port: number) => {
      const authority = `${selected.address}:${port}`;
      return {
        port,
        authority,
        origin: new URL(`${scheme}://${authority}`).origin,
        url: buildPairedUrl(scheme, authority, token.secret, target),
      };
    };
    const server = tls
      ? createSecureServer(
          { cert: readFileSync(tls.cert), key: readFileSync(tls.key) },
          this.#deps.app,
        )
      : createServer(this.#deps.app);
    server.maxConnections = PAIRING_LISTENER_MAX_CONNECTIONS;
    // Same keepalive policy as the primary listener: pairing clients sit
    // behind NATs that silently drop idle flows.
    // primary リスナーと同じ keepalive 方針: ペアリングするクライアントは、アイドルな通信を
    // 黙って切断する NAT の背後にいる。
    enableSocketKeepalive(server);
    server.headersTimeout = HEADERS_TIMEOUT_MS;
    // Whole-request budget. A trickling body holds its connection slot for as
    // long as `requestTimeout` allows, and slots are consumed pre-auth: with
    // no budget an unauthenticated LAN client could hold all
    // `PAIRING_LISTENER_MAX_CONNECTIONS` slots open indefinitely and starve the listener
    // (`headersTimeout` covers only the header phase, `keepAliveTimeout` only
    // idle sockets — a slow body is neither). 30 minutes bounds that class
    // while still covering a phone trickling a large workspace file over slow
    // Wi-Fi (this listener serves the same Express app as the primary one,
    // upload routes included).
    //
    // 日本語
    // リクエスト全体の時間予算。少しずつ送られてくる本文は `requestTimeout` が許す限り接続枠を
    // 占有し続け、しかも接続枠は認証前に消費される。予算が無ければ、未認証の LAN クライアントが
    // `PAIRING_LISTENER_MAX_CONNECTIONS` 個の枠をすべて無期限に開いたままにしてリスナーを
    // 枯渇させられる（`headersTimeout` はヘッダー受信段階だけ、`keepAliveTimeout` はアイドルな
    // ソケットだけが対象で、遅い本文はどちらにも当たらない）。30 分あればこの種の攻撃を抑えつつ、
    // 遅い Wi-Fi 越しにスマートフォンが大きなワークスペースファイルを少しずつ送る場合もカバーできる
    // （このリスナーはアップロード用ルートを含め primary と同じ Express アプリを配信する）。
    server.requestTimeout = REQUEST_TIMEOUT_MS;
    server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
    // Tag before listening. Identity must be resolvable by the first request,
    // and a request can arrive between `listen()` resolving and the next line
    // of this function running.
    // 待ち受け開始前にタグを付ける。最初のリクエストから識別できなければならず、`listen()` が
    // 完了してからこの関数の次の行が実行されるまでの間にリクエストが届くこともある。
    tagListener(server, { kind: 'local-control' });

    // closeAllConnections() does not reach sockets detached by an upgrade;
    // track them so disable() cannot hang on a paired ACP peer that never
    // answers close (same sweep as the primary listener and remote-access).
    //
    // 日本語
    // closeAllConnections() はアップグレードで切り離されたソケットには届かない。それらも追跡して、
    // close に応答しないペアリング済み ACP 接続相手のせいで disable() が止まらないようにする
    // （primary リスナーや remote-access と同じ一掃処理）。
    const sockets = new Set<Socket>();
    this.#sockets = sockets;
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });

    // Register the credential before the socket accepts anything. The origin
    // and final listener identity are installed synchronously in `listening`,
    // once the OS-assigned endpoint is authoritative.
    // ソケットが何かを受け付ける前に認証情報を登録する。オリジンと最終的なリスナー識別情報は、
    // OS が割り当てたエンドポイントが確定した `listening` イベント内で同期的に設定する。
    // 【補足】bind はポート番号を受け取り、listen() 完了時に実ポートからエンドポイント情報
    // （authority / origin / ペアリング URL）を組み立てて返すクロージャ。
    this.#deps.credentials.addPairingToken(token.id, token.secret);
    const bind = (port: number) =>
      listen(server, port, selected.address, () => {
        const address = server.address();
        if (!address || typeof address === 'string') {
          throw new Error(
            'Local Control listener did not expose a TCP address.',
          );
        }
        const endpoint = endpointFor(address.port);
        this.#deps.originAllowlist.add(CORS_KEY, endpoint.origin);
        tagListener(server, {
          kind: 'local-control',
          authority: endpoint.authority,
          origin: endpoint.origin,
        });
        return endpoint;
      });

    const preferredPort = this.#deps.getPort();
    let endpoint: ReturnType<typeof endpointFor>;
    try {
      this.#deps.attachWebSocket(server);
      try {
        endpoint = await bind(preferredPort);
      } catch (error) {
        if (
          !(error instanceof LocalControlBindError) ||
          error.errno !== 'EADDRINUSE'
        ) {
          throw error;
        }

        endpoint = await bind(0);
        const message =
          'Local Control preferred port is in use (EADDRINUSE); listening on an available port instead';
        try {
          if (this.#deps.daemonLog) {
            this.#deps.daemonLog.warn(message, { errno: error.errno });
          } else {
            writeStderrLineSafe(`qwen serve: ${message}`);
          }
        } catch {
          // A closed log sink must not roll back a successfully bound listener.
          // ログの出力先が閉じていても、バインドに成功したリスナーを巻き戻してはならない。
          writeStderrLineSafe(`qwen serve: ${message}`);
        }
      }
      // 【補足】ここから下の catch は失敗時の巻き戻し: WebSocket の切り離し、ペアリングトークンの失効、
      // CORS オリジンの削除、待ち受け中ならサーバーを閉じてから例外を再送出する。
    } catch (error) {
      this.#deps.detachWebSocket(server);
      this.#deps.credentials.revokePairingToken(token.id);
      this.#deps.originAllowlist.remove(CORS_KEY);
      if (server.listening) await close(server, sockets);
      throw error;
    }

    server.on('error', (error) => {
      writeStderrLine(
        `qwen serve: Local Control listener error: ${error.message}`,
      );
    });
    this.#server = server;
    this.#token = token;
    this.#selected = selected;
    this.#port = endpoint.port;
    this.#url = endpoint.url;
    if (
      options.allowExplicitAddress === true &&
      !listLanCandidates().some((c) => c.address === selected.address)
    ) {
      this.#grantedExplicitCandidate = selected;
    } else if (
      // While the grant stands, any process that can reach the trusted
      // primary listener can re-post the named address — by construction the
      // operator's most exposed one. Only an address the caller NAMED is the
      // operator's later choice and revokes that admission; an address-less
      // enable auto-picks, and that fallback must not supersede the
      // daemon-start grant (#14140).
      //
      // 日本語
      // 許可が有効な間は、信頼済み primary リスナーに到達できるプロセスなら誰でも、指定された
      // アドレス（構造上、運用者の最も露出したアドレス）を再度送信できる。運用者の後からの選択として
      // その許可を取り消すのは、呼び出し元が「指定した」アドレスだけである。アドレス指定の無い
      // 有効化は自動選択であり、そのフォールバックがデーモン起動時の許可を置き換えてはならない（#14140）。
      // 【補足】つまり: CLI 明示指定かつ候補外 → 許可として記録。別アドレスを明示指定して成功 → 許可を解除。
      options.address !== undefined &&
      this.#grantedExplicitCandidate !== undefined &&
      this.#grantedExplicitCandidate.address !== selected.address
    ) {
      this.#grantedExplicitCandidate = undefined;
    }
    // Warn only now that the enable actually produced a live listener —
    // earlier placement recorded an exposure on enable attempts that then
    // failed (bad target, EADDRINUSE) and never existed. A selected address
    // outside RFC 1918/3927, or one on a VPN/tunnel or virtual interface,
    // can only have come from the explicit opt-in (#14136): automatic
    // candidates are pre-filtered by isLanIpv4 and isSoftwareNetwork.
    // Surface it loudly rather than letting the pairing look routine.
    //
    // 日本語
    // 警告は、有効化が実際に稼働中のリスナーを生んだ今の時点で初めて出す。以前の配置では、
    // その後失敗して（不正な target、EADDRINUSE）存在しなかった有効化の試みでも露出が記録されていた。
    // RFC 1918/3927 範囲外のアドレスや、VPN/トンネル・仮想インターフェース上のアドレスが選ばれるのは
    // 明示的オプトイン（#14136）経由に限られる（自動候補は isLanIpv4 と isSoftwareNetwork で
    // 事前に除外済み）。ペアリングが通常どおりに見えないよう、目立つように知らせる。
    if (!isLanIpv4(selected.address)) {
      writeStderrLineSafe(
        `qwen serve: WARNING: Local Control address ${selected.address} is outside RFC 1918 private / RFC 3927 link-local space. ` +
          'It was accepted only because it was named explicitly — advertise it only on a network you trust.',
      );
    } else if (isSoftwareNetwork(selected.interfaceName)) {
      writeStderrLineSafe(
        `qwen serve: WARNING: Local Control address ${selected.address} is on ${selected.interfaceName}, a VPN/tunnel or virtual interface. ` +
          'It was accepted only because it was named explicitly — advertise it only on a network you trust.',
      );
    }
    // Best-effort, and reported as such: the core inhibitor no-ops on headless
    // SSH sessions and on hosts without a usable backend. A phone losing its
    // session to a sleeping laptop should be explainable from the status, so
    // `sleepInhibited` reflects what actually happened rather than intent.
    //
    // 日本語
    // ベストエフォートであり、そのように報告する: core のスリープ抑止機能は、画面の無い SSH
    // セッションや使えるバックエンドが無いホストでは何もしない。ノート PC がスリープして
    // スマートフォンがセッションを失った理由を状態から説明できるよう、`sleepInhibited` は意図ではなく
    // 実際に起きたことを反映する。
    this.#sleep = sleepInhibitor.acquire('Qwen Code Local Control is active');
    return this.status();
  }

  /**
   * Take the LAN listener down and invalidate its credential.
   *
   * Revocation happens first and unconditionally. If closing the socket fails
   * or hangs, the outcome is a listener that accepts connections no credential
   * can authenticate — inert. The reverse order would leave a live, reachable
   * listener with a valid token if teardown failed partway.
   *
   * 日本語
   * LAN リスナーを停止し、その認証情報を無効化する。
   *
   * 失効は最初に、無条件に行う。ソケットを閉じる処理が失敗したり止まったりしても、結果は
   * 「どの認証情報でも認証できない接続を受け付けるだけのリスナー」となり無害である。逆の順序だと、
   * 後片付けが途中で失敗した場合に、有効なトークンを持つ到達可能なリスナーが残ってしまう。
   */
  async disable(): Promise<LocalControlStatus> {
    return this.#serialize(() => this.#disable());
  }

  // 【補足】先にフィールドをクリアして status() が即座に無効を返すようにし、その後
  // トークン失効 → CORS 削除 → スリープ抑止解除 → WebSocket 切り離し → サーバー停止の順で後片付けする。
  async #disable(): Promise<LocalControlStatus> {
    const server = this.#server;
    const token = this.#token;
    this.#server = undefined;
    this.#token = undefined;
    this.#selected = undefined;
    this.#port = undefined;
    this.#url = undefined;

    if (token) this.#deps.credentials.revokePairingToken(token.id);
    this.#deps.originAllowlist.remove(CORS_KEY);
    this.#sleep?.release();
    this.#sleep = undefined;

    if (server) {
      this.#deps.detachWebSocket(server);
      await close(server, this.#sockets);
    }
    return { active: false };
  }

  /**
   * Called from the daemon's drain path. Local Control must not outlive the
   * daemon that owns it: a listener surviving drain would hold the port and
   * keep answering with a token nothing can revoke anymore.
   *
   * 日本語
   * デーモンの終了処理（drain）経路から呼ばれる。Local Control はそれを所有するデーモンより
   * 長生きしてはならない: drain 後もリスナーが残ると、ポートを握ったまま、もはや誰も失効できない
   * トークンで応答し続けることになる。
   */
  async dispose(): Promise<void> {
    await this.disable();
  }

  // 【補足】非同期処理の直列化（簡易ミューテックス）。直前の操作の Promise（previous）を待ってから
  // operation を実行し、終わったら自分の Promise を解決して次の操作を進める。
  // `let release!: () => void;` の `!` は「確定代入アサーション」で、Promise コンストラクタ内で
  // 同期的に代入されることをコンパイラに伝える。Java の synchronized と違い、スレッドではなく
  // 非同期操作の順序を保証する仕組み。
  async #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.#transition;
    let release!: () => void;
    this.#transition = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }
}

// 【補足】ペアリングトークンを発行する。secret は 32 バイトの暗号学的乱数（base64url）、id は UUID。
function mintPairingToken(): PairingToken {
  const secret = randomBytes(32).toString('base64url');
  return { id: randomUUID(), secret };
}

// 【補足】QR コード用のペアリング URL を組み立てる。例:
// `http://192.168.1.42:4170/?workspace=%2Fsrc#token=<secret>`（トークンはフラグメントに入れる）。
function buildPairedUrl(
  scheme: string,
  authority: string,
  secret: string,
  target?: LocalControlTarget,
): string {
  const url = new URL(`${scheme}://${authority}`);
  if (target) {
    url.pathname = target.pathname;
    url.search = target.search;
  }
  url.hash = `token=${encodeURIComponent(secret)}`;
  return url.toString();
}

interface LocalControlTarget {
  pathname: string;
  search: string;
}

function resolveLocalControlTarget(
  target: string | undefined,
): LocalControlTarget | undefined {
  if (!target) return undefined;
  try {
    // Resolve against a disposable origin, then retain only path and query so
    // an absolute or protocol-relative target cannot redirect the pairing URL.
    // 使い捨てのオリジンを基準に解決し、パスとクエリだけを残す。これにより絶対 URL や
    // プロトコル相対（`//evil.example`）の target でペアリング URL を別ホストへ向けられないようにする。
    const resolved = new URL(target, 'http://local-control.invalid');
    return { pathname: resolved.pathname, search: resolved.search };
  } catch {
    throw new InvalidLocalControlTargetError();
  }
}

// 【補足】コールバック/イベント方式の server.listen() を Promise に包む。'listening' で initialize() の
// 戻り値で resolve、'error' で正規化したエラーで reject する。片方が発火したらもう片方のリスナーを
// 外して、後から届くイベントで二重に処理しないようにしている。
function listen<T>(
  server: Server,
  port: number,
  host: string,
  initialize: () => T,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.removeListener('listening', onListening);
      reject(normalizeBindError(error));
    };
    const onListening = () => {
      server.removeListener('error', onError);
      try {
        resolve(initialize());
      } catch (error) {
        reject(error);
      }
    };
    server.once('error', onError);
    server.once('listening', onListening);
    try {
      server.listen(port, host);
    } catch (error) {
      server.removeListener('error', onError);
      server.removeListener('listening', onListening);
      reject(
        normalizeBindError(
          error instanceof Error ? error : new Error(String(error)),
        ),
      );
    }
  });
}

// 【補足】OS のエラーコード（errno）を LocalControlBindError に変換する。
// EADDRINUSE → address_in_use、EACCES/EPERM → bind_denied、EADDRNOTAVAIL/EINVAL → invalid_address。
// それ以外は元のエラーをそのまま返す。
function normalizeBindError(error: Error): Error {
  const errno = (error as NodeJS.ErrnoException).code;
  switch (errno) {
    case 'EADDRINUSE':
      return new LocalControlBindError(
        'address_in_use',
        errno,
        'The selected Local Control address is already in use. Release the conflicting listener and try again.',
        error,
      );
    case 'EACCES':
    case 'EPERM':
      return new LocalControlBindError(
        'bind_denied',
        errno,
        'Local Control does not have permission to bind the selected address. Check system network permissions and try again.',
        error,
      );
    case 'EADDRNOTAVAIL':
    case 'EINVAL':
      return new LocalControlBindError(
        'invalid_address',
        errno,
        'The selected Local Control address is no longer available. Refresh the network selection and try again.',
        error,
      );
    default:
      return error;
  }
}

function close(server: Server, sockets: Set<Socket>): Promise<void> {
  return new Promise((resolve) => {
    // `closeAllConnections` cuts keep-alive sockets that `close()` alone would
    // wait on indefinitely. Without it, disable() would resolve only once the
    // phone happened to disconnect. Upgraded sockets are detached from that
    // sweep, so destroy the tracked survivors as well.
    //
    // 日本語
    // `closeAllConnections` は、`close()` だけでは無期限に待たされる keep-alive ソケットを切断する。
    // これが無いと disable() はスマートフォンがたまたま切断するまで完了しない。アップグレード済みの
    // ソケットはその一掃の対象外なので、追跡している残りのソケットも破棄する。
    // 【補足】`?.()` はメソッドが存在する場合だけ呼ぶオプショナル呼び出し。
    server.closeAllConnections?.();
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    server.close(() => resolve());
  });
}
