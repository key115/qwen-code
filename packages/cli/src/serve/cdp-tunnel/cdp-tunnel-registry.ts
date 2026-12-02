/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Process-scoped registry pairing the (single) extension `/acp` reverse
 * connection with the `/cdp` endpoint for the Plan C "CDP tunnel" (issue #5626).
 *
 * The `/acp` WS layer registers an outbound `cdp_*` sink here when an extension
 * becomes the active CDP bridge; the `/cdp` endpoint looks it up to build a
 * {@link CdpReverseLink}. Single daemon = single extension = single browser, so
 * at most one bridge is held (last-writer-wins; a reconnect supersedes a stale
 * one). Mirrors `ClientMcpSenderRegistry` so both reverse channels wire the same
 * way through `server.ts`.
 */

// 【補足】このファイルの役割: Plan C「CDP トンネル」（issue #5626）で、ブラウザ拡張機能（Chrome extension）
// からの `/acp` 逆方向接続（reverse connection）と、puppeteer 等が接続する `/cdp` エンドポイントを
// 1 プロセス内で結び付けるレジストリ（registry）。
// - `/acp` WS 層（packages/cli/src/serve/acp-http/index.ts の接続初期化処理）が、拡張機能が
//   CDP ブリッジになった時点で register() を呼び、送信先（sink）を登録する。
// - `/cdp` 側（./cdp-ws.ts の attachCdpClient()）が getActive() でそれを取り出し、
//   CdpReverseLink（./cdp-reverse-link.ts）を組み立てる。
// - インスタンスは packages/cli/src/serve/server.ts で `cdpTunnelOverWs === true` のときだけ生成される。
// 1 デーモン = 1 拡張機能 = 1 ブラウザという前提なので、保持するブリッジは最大 1 つ
// （後勝ち last-writer-wins。再接続すると古いものを置き換える）。
// `ClientMcpSenderRegistry` と同じ形にしてあり、2 種類の逆方向チャネルを server.ts で同じように配線できる。

import { writeStderrLine } from '../../utils/stdioHelpers.js';
import type { CdpOutboundFrame } from './cdp-reverse-link.js';

/** An active extension bridge: a sink for outbound `cdp_*` frames + its inbound router. （有効な拡張機能ブリッジ: 送信用 `cdp_*` フレームの送り先と、受信フレームのルーター） */
// 【補足】Java のインターフェースと似ているが、TypeScript の interface は構造的型付け（structural typing）
// なので、同じ形のオブジェクトリテラル（acp-http/index.ts の `cdpEndpoint = {...}`）をそのまま渡せる。
// `routeInbound` / `cdpBound` / `onExtensionGone` は cdp-ws.ts 側が実行時に書き換える「可変スロット」として使われる。
export interface CdpBridgeEndpoint {
  /** Stable id of the owning `/acp` connection (for logging / dedupe). （所有元 `/acp` 接続の安定 ID。ログ出力・重複排除用） */
  connectionId: string;
  /** Push one outbound `cdp_*` frame down the extension `/acp` socket. （送信用 `cdp_*` フレームを 1 つ、拡張機能の `/acp` ソケットへ送る） */
  send(frame: CdpOutboundFrame): void;
  /**
   * Route one inbound frame from the extension to whatever reverse link is
   * currently bound. Returns true if consumed. Set by the `/cdp` endpoint when
   * a puppeteer client binds; reset to a no-op when it disconnects.
   *
   * 日本語
   * 拡張機能から届いた受信フレームを 1 つ、現在結び付いている逆方向リンク（reverse link）へ振り分ける。
   * 処理したら true を返す。puppeteer クライアントが結び付いたときに `/cdp` エンドポイントが設定し、
   * 切断時には何もしない関数（no-op）に戻される。
   */
  routeInbound(frame: Record<string, unknown>): boolean;
  /**
   * True while a `/cdp` puppeteer client is bound to this bridge. Set by the
   * `/cdp` glue on bind, cleared on its disconnect. Lets the glue reject a
   * second concurrent `/cdp` client instead of silently clobbering the first.
   *
   * 日本語
   * `/cdp` の puppeteer クライアントがこのブリッジに結び付いている間 true。結び付け時に `/cdp` の
   * 接続処理（glue）が設定し、切断時にクリアする。これにより、同時に来た 2 つ目の `/cdp` クライアントを
   * 黙って 1 つ目を上書きするのではなく拒否できる。
   */
  cdpBound?: boolean;
  /**
   * Set by the `/cdp` glue when a puppeteer client binds: invoked once the
   * extension `/acp` connection drops so the bound puppeteer socket can fail
   * fast instead of hanging until the ~170s CDP command timeout.
   *
   * 日本語
   * puppeteer クライアントが結び付いたときに `/cdp` の接続処理が設定する。拡張機能の `/acp` 接続が
   * 切れた時点で呼ばれ、結び付いた puppeteer ソケットが約 170 秒の CDP コマンドタイムアウトまで
   * 待たされず、すぐに失敗できるようにする。
   */
  onExtensionGone?: () => void;
}

/**
 * Holds the active extension CDP bridge for one daemon process. Inert until an
 * extension `/acp` connection registers and a `/cdp` client binds.
 *
 * 日本語
 * 1 つのデーモンプロセスにおける有効な拡張機能 CDP ブリッジを保持する。拡張機能の `/acp` 接続が
 * 登録し、`/cdp` クライアントが結び付くまでは何もしない。
 */
export class CdpTunnelRegistry {
  private active: CdpBridgeEndpoint | undefined;

  /**
   * Register (or replace) the active extension bridge. Returns an unregister
   * callback the `/acp` WS layer calls on socket close. Last-writer-wins: a new
   * extension connection supersedes the previous bridge.
   *
   * 日本語
   * 有効な拡張機能ブリッジを登録（または置き換え）する。戻り値は登録解除用のコールバックで、
   * `/acp` WS 層がソケットのクローズ時に呼ぶ。後勝ち方式: 新しい拡張機能接続が以前のブリッジを置き換える。
   */
  // 【補足】戻り値の関数は `unregistered` フラグをクロージャ（closure）で保持し、2 回呼ばれても
  // 1 回分しか処理しない（冪等）。また `this.active === endpoint` のときだけ active を消すので、
  // 既に新しいブリッジへ置き換わった後に古い接続の解除関数が呼ばれても、新しいブリッジは消えない。
  register(endpoint: CdpBridgeEndpoint): () => void {
    // Superseding an existing bridge: tell the old one's bound `/cdp` puppeteer
    // client it's gone so it closes, instead of running on against a dead
    // extension. Without this, the old and new puppeteer clients coexist —
    // violating the single-puppeteer design. `onExtensionGone` is idempotent
    // (its `dispose()` guards re-entry), and we skip a no-op re-register.
    //
    // 日本語
    // 既存のブリッジを置き換える場合: 古いブリッジに結び付いた `/cdp` の puppeteer クライアントへ
    // 拡張機能が消えたことを伝えて閉じさせる。死んだ拡張機能に対して動き続けるのを防ぐためである。
    // これが無いと新旧の puppeteer クライアントが共存し、「puppeteer は 1 つだけ」という設計に反する。
    // `onExtensionGone` は冪等（その `dispose()` が再入を防ぐ）で、同じものの再登録（no-op）はスキップする。
    const previous = this.active;
    if (previous && previous !== endpoint) {
      writeStderrLine(
        `qwen serve: /cdp tunnel — extension bridge '${endpoint.connectionId}' ` +
          `superseded the stale '${previous.connectionId}'`,
      );
      previous.onExtensionGone?.();
    }
    this.active = endpoint;
    let unregistered = false;
    return () => {
      if (unregistered) return;
      unregistered = true;
      if (this.active === endpoint) this.active = undefined;
      // The extension `/acp` socket dropped: tell the bound `/cdp` puppeteer
      // socket so it fails fast instead of hanging on the CDP command timeout.
      // 日本語
      // 拡張機能の `/acp` ソケットが切れた: 結び付いた `/cdp` の puppeteer ソケットに伝え、
      // CDP コマンドのタイムアウトまで待たずにすぐ失敗させる。
      endpoint.onExtensionGone?.();
    };
  }

  /** The active extension bridge, if any. （有効な拡張機能ブリッジ。無ければ undefined） */
  getActive(): CdpBridgeEndpoint | undefined {
    return this.active;
  }

  /** Whether an extension bridge is currently registered. （拡張機能ブリッジが現在登録されているかどうか） */
  // 【補足】acp-http/index.ts で「CDP ブリッジが既にあるか」を判定する用途に使われる。
  hasActive(): boolean {
    return this.active !== undefined;
  }

  /**
   * Route an inbound `cdp_*` frame (from the extension `/acp` socket) to the
   * active bridge's bound reverse link. Returns true if consumed.
   *
   * 日本語
   * （拡張機能の `/acp` ソケットから届いた）受信 `cdp_*` フレームを、有効なブリッジに結び付いた
   * 逆方向リンクへ振り分ける。処理されたら true を返す。
   */
  routeInbound(frame: Record<string, unknown>): boolean {
    return this.active ? this.active.routeInbound(frame) : false;
  }
}
