/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * `/cdp` endpoint glue for the Plan C "CDP tunnel" (issue #5626).
 *
 * Per CDP client connection this wires:
 *
 *   puppeteer  --raw CDP-->  CdpBrowserEmulator  --forwardToTab-->  CdpReverseLink
 *                                                                        |
 *                                            extension `/acp` socket  <--+
 *
 * The emulator answers browser-level CDP locally and forwards page-domain
 * commands to the real tab over the reverse link; tab events flow back. One
 * `/cdp` connection binds to the (single) active extension bridge in the
 * {@link CdpTunnelRegistry}; if no extension is connected the socket is closed
 * immediately with a clear reason.
 *
 * See `packages/chrome-extension/docs/06-plan-c-cdp-tunnel.md`.
 */

// 【補足】このファイルの役割: `/cdp` WebSocket エンドポイントの接続処理（glue）。Plan C「CDP トンネル」
// （issue #5626）で、puppeteer（chrome-devtools-mcp など）が送る生の CDP（Chrome DevTools Protocol）を、
// ブラウザ拡張機能経由で実際の Chrome タブに届ける。
// 構成（1 つの /cdp 接続ごと）:
//   puppeteer → CdpBrowserEmulator（./cdp-browser-emulator.ts、ブラウザレベルの CDP をローカルで応答）
//            → CdpReverseLink（./cdp-reverse-link.ts、ページ系コマンドを拡張機能へ転送）
//            → 拡張機能の `/acp` ソケット（CdpTunnelRegistry ./cdp-tunnel-registry.ts が保持）
// 呼び出し元: packages/cli/src/serve/acp-http/index.ts の WebSocket アップグレード処理で
// `attachCdpClient(ws, opts.cdpTunnelRegistry!, writeStderrLine)` として呼ばれる。
// ここではハートビート（ping/pong）、切断時の後始末（dispose）、拡張機能への release 通知も担当する。

import type { WebSocket } from 'ws';
import { safeWsSend } from '../acp-http/safe-ws-send.js';
import { CdpBrowserEmulator, type CdpFrame } from './cdp-browser-emulator.js';
import { CDP_FRAME_TYPES, CdpReverseLink } from './cdp-reverse-link.js';
import type { CdpTunnelRegistry } from './cdp-tunnel-registry.js';

/** WS close code for "no extension connected" (policy violation). （「拡張機能が未接続」を表す WS クローズコード（ポリシー違反）） */
// 【注意: 実装との差異】コメントは「policy violation」だが、WebSocket 仕様（RFC 6455）でポリシー違反は 1008、
// 実際の値 1011 は「Internal Error（サーバー内部エラー）」を意味する。
const CLOSE_NO_BRIDGE = 1011;
/** WS close code for a normal teardown. （通常の終了を表す WS クローズコード） */
const CLOSE_NORMAL = 1000;
// 【補足】ハートビート間隔（15 秒）。この間隔ごとに ping を送り、次の周期までに pong が無ければ切断扱いにする。
const CDP_WS_HEARTBEAT_MS = 15_000;

/**
 * Attach a single puppeteer `/cdp` WebSocket to the active extension bridge.
 * Closes the socket immediately if no extension is connected.
 *
 * 日本語
 * puppeteer の `/cdp` WebSocket を 1 つ、有効な拡張機能ブリッジに結び付ける。
 * 拡張機能が接続されていなければ、ソケットを即座に閉じる。
 *
 * 【補足】処理の流れ:
 *  1. ブリッジが無い、または既に別の puppeteer が結び付いていれば拒否してクローズ。
 *  2. CdpReverseLink と CdpBrowserEmulator を生成し、相互に接続（bindEmulator）。
 *  3. bridge.routeInbound / onExtensionGone を差し替え、拡張機能からのフレームをこのリンクへ流す。
 *  4. ハートビート、message/close/error ハンドラを登録。
 *  5. 切断時は dispose() でタイマー停止・release 送信・ブリッジの状態リセットを行う。
 * 戻り値は void（非同期処理はイベントハンドラで継続する）。
 *
 * @param ws the upgraded puppeteer WebSocket （アップグレード済みの puppeteer 用 WebSocket）
 * @param registry the process-scoped tunnel registry （プロセス単位のトンネルレジストリ）
 * @param log structured stderr logger (e.g. `writeStderrLine`) （stderr への構造化ロガー。例: `writeStderrLine`）
 */
export function attachCdpClient(
  ws: WebSocket,
  registry: CdpTunnelRegistry,
  log: (line: string) => void,
): void {
  const bridge = registry.getActive();
  if (!bridge) {
    log('qwen serve: /cdp rejected — no extension bridge connected');
    try {
      ws.close(
        CLOSE_NO_BRIDGE,
        'No browser extension connected to the CDP tunnel',
      );
    } catch {
      // socket already gone
      // ソケットは既に無い
    }
    return;
  }

  // Single puppeteer client by design (one daemon = one browser). A second
  // overlapping `/cdp` connection would clobber the first's inbound routing,
  // silently corrupting both — reject it instead so the first keeps working.
  //
  // 日本語
  // 設計上 puppeteer クライアントは 1 つだけ（1 デーモン = 1 ブラウザ）。重なって来た 2 つ目の `/cdp`
  // 接続は 1 つ目の受信振り分けを上書きし、両方を黙って壊してしまうため、拒否して 1 つ目を生かす。
  if (bridge.cdpBound) {
    log('qwen serve: /cdp rejected — a puppeteer client is already bound');
    try {
      ws.close(CLOSE_NO_BRIDGE, 'A CDP client is already connected');
    } catch {
      // socket already gone
      // ソケットは既に無い
    }
    return;
  }
  bridge.cdpBound = true;

  // Reverse link forwards page-domain commands to the extension's tab.
  // 逆方向リンクは、ページ系ドメインのコマンドを拡張機能のタブへ転送する。
  const link = new CdpReverseLink(
    (frame) => bridge.send(frame),
    undefined,
    log,
  );

  // Emulator answers browser-level CDP locally; page-domain → reverse link.
  // エミュレーターはブラウザレベルの CDP をローカルで応答し、ページ系ドメインは逆方向リンクへ回す。
  const emulator = new CdpBrowserEmulator({
    reply: (frame: CdpFrame) => {
      safeWsSend(ws, JSON.stringify(frame), 'CDP');
    },
    forwardToTab: link.forwardToTab,
    log,
  });
  link.bindEmulator(emulator);

  // Inbound extension `cdp_*` frames (cdp_result / cdp_event / cdp_detach)
  // route through THIS link while the puppeteer client is bound.
  // 拡張機能から届く `cdp_*` フレーム（cdp_result / cdp_event / cdp_detach）は、puppeteer クライアントが
  // 結び付いている間、この（THIS）リンクを経由して振り分けられる。
  bridge.routeInbound = (frame: Record<string, unknown>) =>
    link.handleInbound(frame);

  // If the extension reports detach, close the puppeteer socket so puppeteer
  // observes the disconnect (ExtensionTransport has no onDetach of its own).
  // 拡張機能がデタッチ（detach）を報告したら puppeteer のソケットを閉じ、puppeteer に切断を認識させる
  // （ExtensionTransport には独自の onDetach が無いため）。
  link.onDetach = (reason: string) => {
    log(`qwen serve: /cdp tab detached (${reason}); closing puppeteer socket`);
    try {
      ws.close(CLOSE_NORMAL, `tab detached: ${reason}`);
    } catch {
      // already closing
      // 既にクローズ処理中
    }
  };

  // 【補足】ハートビートの仕組み: 周期ごとに heartbeatAlive を false にして ping を送り、pong 受信時
  // （下の ws.on('pong')）に true へ戻す。次の周期で false のままなら応答なしと判断して切断する。
  // `heartbeat.unref?.()` はこのタイマーだけで Node.js のイベントループを生かし続けないようにするため。
  // なお `dispose` は const で後方に定義されているが、setInterval のコールバックが実行されるのは
  // 15 秒後なので、その時点では初期化済みで参照できる（一時的デッドゾーン TDZ に当たらない）。
  let disposed = false;
  let heartbeatAlive = true;
  const heartbeat = setInterval(() => {
    if (disposed) return;
    if (!heartbeatAlive) {
      log('qwen serve: /cdp heartbeat missed; closing puppeteer socket');
      dispose('puppeteer /cdp heartbeat missed');
      try {
        ws.close(CLOSE_NORMAL, 'cdp heartbeat missed');
      } catch {
        // already closing
        // 既にクローズ処理中
      }
      return;
    }
    heartbeatAlive = false;
    try {
      ws.ping();
    } catch (err) {
      log(
        `qwen serve: /cdp heartbeat ping failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      dispose('puppeteer /cdp heartbeat ping failed');
      try {
        ws.close(CLOSE_NORMAL, 'cdp heartbeat failed');
      } catch {
        // already closing
        // 既にクローズ処理中
      }
    }
  }, CDP_WS_HEARTBEAT_MS);
  heartbeat.unref?.();

  // 【補足】後始末関数。`disposed` フラグで 1 回だけ実行される（冪等）。
  // notifyExtension=false は「拡張機能側が既に居ない／アタッチに失敗した」経路で使い、release 送信を省く。
  const dispose = (reason: string, notifyExtension = true): void => {
    if (disposed) return;
    disposed = true;
    clearInterval(heartbeat);
    // The puppeteer `/cdp` client dropped while the extension is still bound:
    // tell the extension to release its `chrome.debugger` attachment, otherwise
    // the tab keeps Chrome's "started debugging this browser" banner until the
    // `/acp` socket itself dies. Skipped on the `onExtensionGone` path — the
    // extension is already gone, so there's nothing left to notify.
    //
    // 日本語
    // 拡張機能がまだ結び付いている状態で puppeteer の `/cdp` クライアントが切れた場合: 拡張機能に
    // `chrome.debugger` のアタッチを解放（release）するよう伝える。そうしないと `/acp` ソケット自体が
    // 切れるまで、タブに Chrome の「このブラウザのデバッグを開始しました」バナーが出続ける。
    // `onExtensionGone` 経路ではスキップする — 拡張機能は既に居ないので通知先が無い。
    if (notifyExtension && registry.getActive() === bridge) {
      try {
        bridge.send({ type: CDP_FRAME_TYPES.release });
        log(
          `qwen serve: /cdp sent release to extension (puppeteer disconnected: ${reason})`,
        );
      } catch (err) {
        log(
          `qwen serve: /cdp release send failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    link.dispose(reason);
    // Detach this link from the bridge so a later `/cdp` client rebinds cleanly
    // and stray extension frames don't route into a dead link.
    // このリンクをブリッジから外す。後から来る `/cdp` クライアントがきれいに結び付き直せるようにし、
    // 迷子になった拡張機能のフレームが死んだリンクへ流れ込まないようにするため。
    // 【補足】`registry.getActive() === bridge` の確認は、既に新しいブリッジへ置き換わっている場合に
    // 新しいブリッジの状態を誤ってリセットしないためのガード。
    if (registry.getActive() === bridge) {
      bridge.routeInbound = () => false;
      bridge.cdpBound = false;
      bridge.onExtensionGone = undefined;
    }
  };

  // 【補足】拡張機能側で chrome.debugger のアタッチに失敗したとき（CdpReverseLink が cdp_attach の失敗を
  // 受け取ったとき）に呼ばれる。拡張機能はアタッチしていないので release は送らない（第 2 引数 false）。
  link.onAttachFailure = (reason: string) => {
    log(`qwen serve: /cdp attach failed (${reason}); closing puppeteer socket`);
    dispose(`cdp_attach failed: ${reason}`, false);
    try {
      ws.close(CLOSE_NO_BRIDGE, 'cdp attach failed');
    } catch {
      // already closing
      // 既にクローズ処理中
    }
  };

  ws.on('pong', () => {
    heartbeatAlive = true;
  });

  // Extension `/acp` socket dropped (bridge unregistered): the extension can no
  // longer answer page-domain commands, so close the puppeteer socket. Without
  // this, puppeteer hangs until the ~170s CDP command timeout.
  //
  // 日本語
  // 拡張機能の `/acp` ソケットが切れた（ブリッジが登録解除された）: 拡張機能はもうページ系コマンドに
  // 応答できないので、puppeteer のソケットを閉じる。これが無いと puppeteer は約 170 秒の
  // CDP コマンドタイムアウトまで固まる。
  // 【補足】この関数は CdpTunnelRegistry.register() の解除コールバック、または新しいブリッジによる置き換え時に呼ばれる。
  bridge.onExtensionGone = () => {
    log('qwen serve: extension /acp dropped; closing puppeteer /cdp socket');
    // Don't send a release frame here — the extension is already gone.
    // ここでは release フレームを送らない — 拡張機能は既に居ない。
    dispose('extension /acp disconnected', false);
    try {
      ws.close(CLOSE_NORMAL, 'extension disconnected');
    } catch {
      // already closing
      // 既にクローズ処理中
    }
  };

  // 【補足】puppeteer からの受信メッセージ。JSON を解析して CDP フレームとしてエミュレーターへ渡す。
  // handleFromClient は Promise を返すが、ここでは待たずに（`void` で fire-and-forget）エラーだけログに残す。
  ws.on('message', (data: Buffer | string) => {
    let frame: CdpFrame;
    try {
      const text = typeof data === 'string' ? data : data.toString('utf8');
      frame = JSON.parse(text) as CdpFrame;
    } catch {
      // Puppeteer always sends well-formed JSON; ignore garbage frames.
      // Puppeteer は常に正しい JSON を送るので、壊れたフレームは無視する。
      return;
    }
    void emulator.handleFromClient(frame).catch((err) => {
      log(
        `qwen serve: /cdp emulator error: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    });
  });

  ws.on('close', () => dispose('puppeteer /cdp socket closed'));
  ws.on('error', (err) => {
    log(
      `qwen serve: /cdp WS error: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    dispose('puppeteer /cdp socket error');
  });

  // Lazy attach: tools can load over `/cdp` without immediately putting Chrome
  // into debugging mode. The first page-domain command attaches the active tab.
  //
  // 日本語
  // 遅延アタッチ（lazy attach）: ツールは Chrome を即座にデバッグモードにせずに `/cdp` 経由で読み込める。
  // 最初のページ系コマンドが来た時点でアクティブなタブにアタッチする。

  log('qwen serve: /cdp puppeteer client bound to extension bridge');
}
