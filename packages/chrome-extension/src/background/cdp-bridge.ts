/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * CDP bridge — the extension side of the Plan C "CDP tunnel" (issue #5626).
 *
 * The daemon's `/cdp` endpoint forwards page-domain CDP commands to this module
 * over the reverse `/acp` WebSocket as `cdp_*` frames; here we drive the active
 * tab with `chrome.debugger`:
 *
 *   - `cdp_attach`  → attach the active tab; ack `cdp_attached`
 *   - `cdp_command` → `chrome.debugger.sendCommand`; reply `cdp_result`
 *   - debugger events  → `cdp_event`
 *   - debugger detach  → `cdp_detach`
 *
 * Single tab, single debugger.
 *
 * See `packages/chrome-extension/docs/06-plan-c-cdp-tunnel.md`.
 */

// 【補足】このファイルの役割: Chrome 拡張機能側の「CDP トンネル」実装。
// （ヘッダー英語説明の訳）CDP ブリッジ — Plan C「CDP トンネル」の拡張機能側（issue #5626）。
// デーモンの `/cdp` エンドポイントは、ページドメインの CDP（Chrome DevTools Protocol）コマンドを
// 逆方向の `/acp` WebSocket 上の `cdp_*` フレームとしてこのモジュールへ転送する。ここでは
// `chrome.debugger` を使ってアクティブなタブを操作する:
//   - `cdp_attach`  → アクティブなタブにアタッチし、`cdp_attached` で応答
//   - `cdp_command` → `chrome.debugger.sendCommand` を実行し、`cdp_result` で応答
//   - デバッガのイベント → `cdp_event`
//   - デバッガのデタッチ → `cdp_detach`
// 対象は単一タブ・単一デバッガ。詳細は `packages/chrome-extension/docs/06-plan-c-cdp-tunnel.md`。
// 呼び出し元: ./service-worker.ts の WebSocket メッセージ処理（isCdpBridgeFrame で判定 → handleCdpFrame）、
// および切断時の shutdownCdpBridge()。テストは ./cdp-bridge.test.ts。
// 状態はモジュールスコープの変数（attachedTabId 等）で管理するため、同時に扱えるタブは 1 つだけ。

// 【補足】次の行は ESLint 向けのグローバル変数宣言（拡張機能環境に既に存在する変数を未定義エラーにしない）。
/* global chrome, console, setInterval, clearInterval */

const LOG_PREFIX = '[CdpBridge]';

/** CDP attach protocol version (matches the network tools). （アタッチ時に指定する CDP プロトコルのバージョン。ネットワーク系ツールと同じ値） */
const CDP_PROTOCOL_VERSION = '1.3';

/** Inbound `cdp_command` frame (daemon → extension). （受信する `cdp_command` フレーム: デーモン → 拡張機能） */
// 【補足】id はデーモン側が応答（cdp_result）と対応付けるための要求 ID。method は例: 'Page.navigate'。
interface CdpCommandFrame {
  type: 'cdp_command';
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

/** Inbound `cdp_attach` frame (daemon → extension). （受信する `cdp_attach` フレーム: デーモン → 拡張機能） */
interface CdpAttachFrame {
  type: 'cdp_attach';
  id: number;
}

/**
 * Inbound `cdp_release` frame (daemon → extension): the `/cdp` puppeteer client
 * disconnected, so detach the debugger and stop forwarding even though the
 * `/acp` socket is still up.
 *
 * 日本語
 * 受信する `cdp_release` フレーム（デーモン → 拡張機能）: `/cdp` 側の puppeteer クライアントが切断したので、
 * `/acp` ソケットがまだ生きていてもデバッガをデタッチして転送を止める。
 */
interface CdpReleaseFrame {
  type: 'cdp_release';
}

/** Any outbound `cdp_*` frame (extension → daemon). （送信する任意の `cdp_*` フレーム: 拡張機能 → デーモン） */
// 【補足】type の値で形が決まる判別可能なユニオン型（discriminated union）。Java の sealed interface に近い。
type CdpOutbound =
  | {
      type: 'cdp_result';
      id: number;
      result?: unknown;
      error?: { code?: number; message?: string };
    }
  | { type: 'cdp_event'; method: string; params?: Record<string, unknown> }
  | {
      type: 'cdp_attached';
      id: number;
      url?: string;
      title?: string;
      error?: { message: string };
    }
  | { type: 'cdp_detach'; reason: string };

/** Sink that pushes one outbound frame down the daemon `/acp` socket. （送信フレームを 1 つデーモンの `/acp` ソケットへ流す送り先関数） */
type CdpSend = (frame: CdpOutbound) => void;

/** The tab id this bridge currently has the debugger attached to (or null). （このブリッジが現在デバッガをアタッチしているタブ ID。無ければ null） */
let attachedTabId: number | null = null;
/** The active outbound sink while a `/cdp` puppeteer client is connected. （`/cdp` の puppeteer クライアント接続中に使う現在の送信先） */
let activeSend: CdpSend | null = null;
/** While set, keeps the MV3 worker awake during an attachment (see startAttachKeepalive). （設定中はアタッチ中の MV3 ワーカーを起こし続ける。startAttachKeepalive 参照） */
let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
/** True while a `handleAttach` is mid-flight (guards against overlapping attaches). （`handleAttach` の実行途中は true。アタッチの重複を防ぐ） */
let attaching = false;
/**
 * Set when a `cdp_release` (or socket close) arrives while `handleAttach` is
 * mid-flight. A teardown that fires before the attach lands can't detach a tab
 * the debugger isn't on yet, so it records the request here; `handleAttach`
 * honors it the moment it finishes wiring up. Without this, the late attach
 * would leave a debugger attachment with no live `/cdp` client behind it.
 *
 * 日本語
 * `handleAttach` の実行途中に `cdp_release`（またはソケット切断）が届いたときに立てるフラグ。
 * アタッチ完了前に走った後始末処理は、まだデバッガが付いていないタブをデタッチできないので、
 * ここに要求を記録しておき、`handleAttach` が配線を終えた時点でそれに従う。これが無いと、
 * 遅れて完了したアタッチが、生きた `/cdp` クライアントのいないデバッガアタッチを残してしまう。
 */
let releaseRequestedDuringAttach = false;

/**
 * Keep the MV3 worker alive while the debugger is attached: it idles out after
 * ~30s, and if it sleeps mid-attachment `chrome.debugger` detaches and the next
 * command hangs. A sub-30s extension-API call resets the idle timer.
 *
 * 日本語
 * デバッガのアタッチ中は MV3 ワーカーを生かしておく: ワーカーは約 30 秒でアイドル終了し、
 * アタッチ中に眠ると `chrome.debugger` がデタッチされて次のコマンドがハングする。
 * 30 秒未満の間隔で拡張機能 API を呼べばアイドルタイマーがリセットされる。
 */
// ponytail: 20s poll while attached. Coarser than ideal but well under the 30s
// idle floor; drop it if Chrome ever exposes an explicit "stay awake" for an
// active debuggee.
//
// 日本語
// 簡易策（ponytail）: アタッチ中は 20 秒ごとにポーリングする。理想より粗いが 30 秒の
// アイドル下限より十分短い。Chrome がデバッグ対象向けに明示的な「起きたまま」機能を
// 提供したら削除してよい。
// 【補足】既にタイマーがあれば何もしない（二重起動防止）。getPlatformInfo は結果を使わず、呼ぶこと自体が目的。
function startAttachKeepalive(): void {
  if (keepaliveTimer !== null) return;
  keepaliveTimer = setInterval(() => {
    chrome.runtime.getPlatformInfo(() => {
      void chrome.runtime.lastError; // ignore; the call itself is the keepalive （無視する。呼び出し自体がキープアライブ）
    });
  }, 20_000);
}

function stopAttachKeepalive(): void {
  if (keepaliveTimer !== null) {
    clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  }
}

/** Whether a frame `type` is one this bridge owns (daemon → extension). （フレームの `type` がこのブリッジの担当（デーモン → 拡張機能）かどうか） */
// 【補足】service-worker.ts の WebSocket 受信処理が、メッセージをこのブリッジへ回すか判定するために呼ぶ。
export function isCdpBridgeFrame(type: unknown): boolean {
  return (
    type === 'cdp_command' || type === 'cdp_attach' || type === 'cdp_release'
  );
}

/**
 * Forward a CDP event from the real tab to the daemon. Only events for the
 * currently-attached tab are forwarded.
 *
 * 日本語
 * 実際のタブで発生した CDP イベントをデーモンへ転送する。現在アタッチしているタブのイベントだけを転送する。
 * 【補足】chrome.debugger.onEvent のリスナーとして handleAttach() で登録される。
 */
function onDebuggerEvent(
  source: chrome.debugger.Debuggee,
  method: string,
  params?: object,
): void {
  if (attachedTabId === null || source.tabId !== attachedTabId) return;
  if (!activeSend) return;
  activeSend({
    type: 'cdp_event',
    method,
    params: (params ?? {}) as Record<string, unknown>,
  });
}

/**
 * The debugger detached (user opened DevTools, clicked the banner Cancel, the
 * page crashed, or we detached). Notify the daemon so puppeteer observes the
 * disconnect, then drop our attachment.
 *
 * 日本語
 * デバッガがデタッチされた（ユーザーが DevTools を開いた、バナーの「キャンセル」を押した、
 * ページがクラッシュした、または自分でデタッチした）。puppeteer が切断を検知できるよう
 * デーモンに通知し、その後アタッチ状態を破棄する。
 */
function onDebuggerDetach(
  source: chrome.debugger.Debuggee,
  reason: string,
): void {
  if (attachedTabId === null || source.tabId !== attachedTabId) return;
  console.log(LOG_PREFIX, 'debugger detached:', reason);
  if (activeSend) {
    activeSend({ type: 'cdp_detach', reason: reason || 'target_closed' });
  }
  teardownAttachment();
}

/** Remove our debugger listeners and forget the attached tab. （デバッガのリスナーを外し、アタッチ中のタブを忘れる） */
// 【補足】chrome.debugger.detach 自体は呼ばない（呼び出し側の責務）。アタッチしていなければ何もしない。
function teardownAttachment(): void {
  if (attachedTabId === null) return;
  stopAttachKeepalive();
  try {
    chrome.debugger.onEvent.removeListener(onDebuggerEvent);
    chrome.debugger.onDetach.removeListener(onDebuggerDetach);
  } catch {
    /* listeners already gone */
    // リスナーは既に外れている
  }
  attachedTabId = null;
}

/** Resolve the active tab's id (rejects if none / no id). （アクティブなタブの ID を取得する。タブや ID が無ければ reject） */
async function getActiveTabId(): Promise<number> {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs[0];
  if (!tab || tab.id === undefined) {
    throw new Error('No active tab to attach the CDP tunnel to');
  }
  return tab.id;
}

/** Promisified `chrome.debugger.sendCommand` (callback API → Promise). （コールバック形式の `chrome.debugger.sendCommand` を Promise 化したもの） */
// 【補足】Chrome 拡張のコールバック API は、エラーを例外ではなく chrome.runtime.lastError に入れて通知するため、
// コールバック内で lastError を確認して reject に変換している。
function sendDebuggerCommand(
  tabId: number,
  method: string,
  params: Record<string, unknown> | undefined,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand(
      { tabId },
      method,
      params ?? {},
      (result?: object) => {
        const err = chrome.runtime.lastError;
        if (err) {
          reject(new Error(err.message ?? 'CDP command failed'));
          return;
        }
        resolve(result ?? {});
      },
    );
  });
}

/** Handle a `cdp_attach` frame: attach the active tab and ack. （`cdp_attach` フレームを処理する: アクティブなタブにアタッチして応答する） */
// 【補足】処理の流れ:
//   1. 実行中の別アタッチがあれば即エラー応答（再入防止）。
//   2. アクティブなタブ ID を取得し、別タブにアタッチ済みなら先にそちらをデタッチ。
//   3. chrome.debugger.attach（自分が既に同じタブを持っている場合の "already attached" は成功扱い）。
//   4. 古いリスナーを外してから新たに登録し、キープアライブ開始。
//   5. タブの URL/タイトルを取得（任意）。途中で release 要求が来ていたらエラー応答して後始末。
//   6. 成功なら cdp_attached（url, title 付き）、例外なら error 付きで応答。finally でフラグを戻す。
async function handleAttach(
  frame: CdpAttachFrame,
  send: CdpSend,
): Promise<void> {
  // Reentrancy guard: handleAttach awaits twice (attach + tabs.get) and is
  // dispatched fire-and-forget. A second cdp_attach mid-flight would interleave
  // teardownAttachment() with the first attach and corrupt attachedTabId. Only
  // one puppeteer client binds today, but the guard keeps the next caller safe.
  //
  // 日本語
  // 再入ガード: handleAttach は 2 回 await（attach と tabs.get）し、呼び出し側からは
  // 投げっぱなし（fire-and-forget）で起動される。実行途中に 2 つ目の cdp_attach が来ると
  // teardownAttachment() が 1 つ目のアタッチ処理と交錯し attachedTabId が壊れる。現状で結び付く
  // puppeteer クライアントは 1 つだけだが、このガードが将来の呼び出し元を守る。
  if (attaching) {
    send({
      type: 'cdp_attached',
      id: frame.id,
      error: { message: 'attach already in progress' },
    });
    return;
  }
  attaching = true;
  try {
    const tabId = await getActiveTabId();

    // Switching to a different tab: detach the previous one first so it doesn't
    // keep Chrome's debugging banner + keepalive after we move on.
    //
    // 日本語
    // 別のタブへの切り替え: 移動後も旧タブに Chrome のデバッグ中バナーとキープアライブが
    // 残らないよう、先に旧タブをデタッチする。
    if (attachedTabId !== null && attachedTabId !== tabId) {
      const prev = attachedTabId;
      await new Promise<void>((resolve) => {
        chrome.debugger.detach({ tabId: prev }, () => {
          void chrome.runtime.lastError; // best-effort; tab may already be gone （ベストエフォート。タブは既に無いかもしれない）
          resolve();
        });
      });
      teardownAttachment();
    }

    await new Promise<void>((resolve, reject) => {
      chrome.debugger.attach({ tabId }, CDP_PROTOCOL_VERSION, () => {
        const err = chrome.runtime.lastError;
        // "Already attached" is only benign when WE already own this exact tab.
        // Chrome reports the same error when DevTools / another debugger owns
        // it — acking success there would let us claim a tab we can't drive.
        //
        // 日本語
        // "Already attached" エラーが無害なのは、自分自身がこのタブを既に持っている場合だけ。
        // DevTools や別のデバッガがタブを持っている場合も Chrome は同じエラーを返すので、
        // そこで成功応答すると操作できないタブを自分のものと主張してしまう。
        const ownAlreadyAttached =
          /already attached/i.test(err?.message ?? '') &&
          attachedTabId === tabId;
        if (err && !ownAlreadyAttached) {
          reject(new Error(err.message ?? 'debugger attach failed'));
          return;
        }
        resolve();
      });
    });

    // Idempotent re-attach: a prior attachment may still hold live listeners +
    // keepalive. Drop them before re-registering so a second `cdp_attach` can't
    // double-register onDebuggerEvent/onDebuggerDetach — otherwise every CDP
    // event would fire twice and corrupt the puppeteer stream. teardown is a
    // no-op on a fresh attach (attachedTabId is null) and clears attachedTabId,
    // so it must run before we record the new tab below.
    //
    // 日本語
    // 冪等な再アタッチ: 以前のアタッチが生きたリスナーとキープアライブを保持している可能性がある。
    // 再登録の前にそれらを外し、2 回目の `cdp_attach` で onDebuggerEvent/onDebuggerDetach が
    // 二重登録されないようにする（二重登録されると全 CDP イベントが 2 回発火し puppeteer の
    // ストリームが壊れる）。teardown は新規アタッチ時（attachedTabId が null）は何もせず、
    // また attachedTabId をクリアするので、下で新しいタブを記録する前に実行しなければならない。
    teardownAttachment();

    attachedTabId = tabId;
    chrome.debugger.onEvent.addListener(onDebuggerEvent);
    chrome.debugger.onDetach.addListener(onDebuggerDetach);
    startAttachKeepalive();

    // Best-effort tab metadata for the daemon's synthetic targetInfo.
    // デーモンが合成する targetInfo 用に、タブのメタデータをベストエフォートで取得する。
    let url: string | undefined;
    let title: string | undefined;
    try {
      const tab = await chrome.tabs.get(tabId);
      url = tab.url;
      title = tab.title;
    } catch {
      /* metadata is optional */
      // メタデータは任意
    }

    // A cdp_release (or socket close) that arrived while we were awaiting above
    // couldn't tear down an attachment that hadn't landed yet. Now that it has,
    // honor that release immediately so we never leak a debugger attachment with
    // no live `/cdp` client. Clear `attaching` first so shutdownCdpBridge runs a
    // real teardown instead of re-arming the flag we're acting on.
    //
    // 日本語
    // 上の await 中に届いた cdp_release（またはソケット切断）は、まだ成立していないアタッチを
    // 片付けられなかった。アタッチが成立した今、その release に即座に従い、生きた `/cdp`
    // クライアントのいないデバッガアタッチを漏らさないようにする。shutdownCdpBridge が
    // このフラグを再び立て直すのではなく実際の後始末を行うよう、先に `attaching` をクリアする。
    if (releaseRequestedDuringAttach) {
      attaching = false;
      releaseRequestedDuringAttach = false;
      console.log(LOG_PREFIX, 'release arrived during attach; tearing down');
      // Ack the attach (as an error) before tearing down: the daemon's reverse
      // link is awaiting a `cdp_attached` for this id, so without it the
      // puppeteer client hangs until the ~170s CDP command timeout.
      //
      // 日本語
      // 後始末の前にアタッチへ（エラーとして）応答する: デーモンの逆方向リンクはこの id の
      // `cdp_attached` を待っているので、応答しないと puppeteer クライアントが約 170 秒の
      // CDP コマンドタイムアウトまでハングする。
      send({
        type: 'cdp_attached',
        id: frame.id,
        error: { message: 'released during attach' },
      });
      shutdownCdpBridge();
      return;
    }

    console.log(LOG_PREFIX, 'attached tab', tabId);
    send({ type: 'cdp_attached', id: frame.id, url, title });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.warn(LOG_PREFIX, 'attach failed:', message);
    send({ type: 'cdp_attached', id: frame.id, error: { message } });
  } finally {
    attaching = false;
    releaseRequestedDuringAttach = false;
  }
}

/**
 * Handle a `cdp_command` frame: run it on the attached tab and reply.
 *
 * TRUST MODEL — deliberately NO method allowlist: an external CDP MCP adapter
 * drives the tab over the full CDP surface, so any allowlist would break tools.
 * Arbitrary-CDP exposure (incl. `Runtime.evaluate`) is bounded by the CHANNEL,
 * not the payload: the daemon `/cdp` endpoint is loopback-only, the daemon binds
 * the reverse link only to the `qwen-cdp-bridge` connection, and Chrome shows
 * its "started debugging this browser" banner. Keep this a transparent forwarder.
 *
 * 日本語
 * `cdp_command` フレームを処理する: アタッチ中のタブで実行して応答する。
 *
 * 信頼モデル（TRUST MODEL）— 意図的にメソッドの許可リストを設けない: 外部の CDP MCP アダプターが
 * CDP の全機能でタブを操作するため、許可リストを作るとツールが壊れる。任意の CDP
 * （`Runtime.evaluate` を含む）を公開するリスクは、ペイロードではなく「経路（チャネル）」で制限している:
 * デーモンの `/cdp` エンドポイントはループバック限定、デーモンは逆方向リンクを
 * `qwen-cdp-bridge` 接続にだけ結び付け、Chrome は「このブラウザのデバッグを開始しました」バナーを表示する。
 * これは透過的な転送役のままにしておくこと。
 * 【補足】-32000 は JSON-RPC の「サーバーエラー」範囲のコードで、CDP 自身のエラー応答と同じ形にしている。
 */
async function handleCommand(
  frame: CdpCommandFrame,
  send: CdpSend,
): Promise<void> {
  if (attachedTabId === null) {
    send({
      type: 'cdp_result',
      id: frame.id,
      error: { code: -32000, message: 'CDP tunnel not attached to a tab' },
    });
    return;
  }
  try {
    const result = await sendDebuggerCommand(
      attachedTabId,
      frame.method,
      frame.params,
    );
    send({ type: 'cdp_result', id: frame.id, result });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    send({
      type: 'cdp_result',
      id: frame.id,
      error: { code: -32000, message },
    });
  }
}

/**
 * Handle a `cdp_release` frame: the daemon's `/cdp` puppeteer client
 * disconnected, so tear the bridge down (detach the debugger + stop forwarding)
 * even though the `/acp` socket is still up.
 *
 * 日本語
 * `cdp_release` フレームを処理する: デーモンの `/cdp` 側 puppeteer クライアントが切断したので、
 * `/acp` ソケットがまだ生きていてもブリッジを片付ける（デバッガをデタッチし転送を止める）。
 */
function handleRelease(_frame: CdpReleaseFrame): void {
  console.log(LOG_PREFIX, 'cdp_release received; detaching debugger');
  shutdownCdpBridge();
}

/**
 * Route one inbound `cdp_*` frame from the daemon. The caller filters with
 * {@link isCdpBridgeFrame} first. `send` pushes outbound frames down the same
 * socket; it is recorded as the active sink so events/detach reach the daemon.
 *
 * 日本語
 * デーモンから受信した `cdp_*` フレームを 1 つ振り分ける。呼び出し側は先に {@link isCdpBridgeFrame} で
 * 絞り込む。`send` は同じソケットへ送信フレームを流す関数で、イベントやデタッチ通知がデーモンに届くよう
 * 現在の送信先として記録される。
 * 【補足】非同期の handleAttach/handleCommand は `void` を付けて Promise を待たずに起動する（fire-and-forget）。
 * 両関数とも内部で例外を捕まえて応答フレームに変換するので、未処理の reject にはならない。
 */
export function handleCdpFrame(frame: { type?: unknown }, send: CdpSend): void {
  activeSend = send;
  if (frame.type === 'cdp_attach') {
    void handleAttach(frame as CdpAttachFrame, send);
  } else if (frame.type === 'cdp_command') {
    void handleCommand(frame as CdpCommandFrame, send);
  } else if (frame.type === 'cdp_release') {
    handleRelease(frame as CdpReleaseFrame);
  }
}

/**
 * Tear down the bridge: detach the debugger and stop forwarding. Called when
 * the daemon socket closes so a stale attachment doesn't linger. Idempotent.
 *
 * 日本語
 * ブリッジを片付ける: デバッガをデタッチし転送を止める。古いアタッチが残らないよう、
 * デーモンのソケットが閉じたときに呼ばれる。冪等（何度呼んでも安全）。
 * 【補足】呼び出し元: service-worker.ts の WebSocket close 処理、本ファイルの handleRelease()/handleAttach()。
 */
export function shutdownCdpBridge(): void {
  // A release that races an in-flight handleAttach can't detach a tab the
  // debugger hasn't attached to yet (attachedTabId is still null, listeners
  // aren't registered). Record it so handleAttach tears down the moment it
  // finishes wiring up, instead of leaving a debugger attachment behind.
  //
  // 日本語
  // 実行中の handleAttach と競合した release は、まだデバッガが付いていないタブをデタッチできない
  // （attachedTabId はまだ null で、リスナーも未登録）。そこで要求を記録し、handleAttach が
  // 配線を終えた瞬間に後始末させる。こうしてデバッガアタッチが取り残されるのを防ぐ。
  if (attaching) {
    releaseRequestedDuringAttach = true;
  }
  const tabId = attachedTabId;
  teardownAttachment();
  activeSend = null;
  if (tabId !== null) {
    try {
      chrome.debugger.detach({ tabId });
    } catch {
      /* might already be detached */
      // 既にデタッチ済みかもしれない
    }
  }
}
