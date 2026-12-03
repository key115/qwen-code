/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Browser Use（AI エージェントによるブラウザ操作）の拡張機能側中継（relay）。
// ネイティブメッセージング（Native Messaging）でローカルのネイティブホスト `com.qwen.browser_use`
// （packages/browser-use/src/bridge/native-host/）と接続し、バックエンドから届く要求
// （session.open/close, tabs.create/attach/detach/release/close, tabs.query*, history.query, cdp.send 等）を
// chrome.tabs / chrome.debugger / chrome.history / chrome.tabGroups API で実行して応答を返す。
// 逆方向には、アタッチ中タブの CDP イベントや拡張側のライフサイクル通知を postEvent() で送る。
// 主な状態: どのタブをどの Browser Use セッションが所有しているか（tabOwners）、デバッガのアタッチ状況、
// エージェントが開いたタブ（agentOwnedTabs）、タブグループ化、派生タブ（クリック等で開いたポップアップ）の追跡。
// MV3 のサービスワーカーは再起動されうるため、所有関係は chrome.storage.session に保存し起動時に restoreState() で回収する。
// 読み込み元: ./service-worker.ts の副作用 import（`import './browser-use-bridge.js'`）。トップレベルでリスナー登録と接続を行う。
// テスト: ./browser-use-bridge.integration.test.ts, ./browser-use-bridge.lifecycle.test.ts。
// JS ファイルだが `// @ts-check` と JSDoc の `@type`/`@param` により tsc（tsconfig.browser-use-bridge.json）で型検査される。
// 次の 2 行: `@ts-check` は JS ファイルの型検査を有効にする指示、`global` は ESLint 向けのグローバル変数宣言。
// @ts-check
/* global atob, chrome, clearTimeout, crypto, setTimeout, TextDecoder, TextEncoder */

// Must match CHROME_NATIVE_HOST_NAME in packages/browser-use (protocol 3).
// packages/browser-use の CHROME_NATIVE_HOST_NAME（プロトコル 3）と一致させること。
// 【補足】MAX_BRIDGE_FRAME_BYTES は 1 フレームの上限 16 MiB。超えるとネイティブホストが終了するため送信前に検査する。
const NATIVE_HOST = 'com.qwen.browser_use';
const PROTOCOL_VERSION = 3;
const MAX_BRIDGE_FRAME_BYTES = 16 * 1024 * 1024;
// 【補足】以下はモジュール全体で共有する状態（多くはタブ ID をキーにする）。`@type` は JSDoc による型注釈で、@ts-check 下で TS の型として扱われる。
// chrome.debugger をアタッチ済みのタブ
/** @type {Set<number>} */
const attachedTabs = new Set();
// タブごとのアタッチ/デタッチ操作の直列化キュー（runTabOperation 参照）
/** @type {Map<number, Promise<void>>} */
const tabOperations = new Map();
// 派生タブ → それを開いた元タブ
/** @type {Map<number, number>} */
const derivedTabParents = new Map();
// エージェントが作成した（または派生した）タブ。正常終了時に閉じてよいタブ
/** @type {Set<number>} */
const agentOwnedTabs = new Set();
// セッション用タブグループに入れて管理しているタブ
/** @type {Set<number>} */
const managedTabs = new Set();
// Browser Use セッション ID → セッション
/** @type {Map<string, ReturnType<typeof newSession>>} */
const sessions = new Map();
// タブ → 所有セッション
/** @type {Map<number, ReturnType<typeof newSession>>} */
const tabOwners = new Map();
// タブごとの実行中操作（後始末時に完了を待つ）
/** @type {Map<number, Set<Promise<unknown>>>} */
const tabWork = new Map();
// 所有権の解放処理中のタブ
/** @type {Set<number>} */
const releasingTabs = new Set();
// エージェントカーソル表示用の新規ドキュメントスクリプト ID
/** @type {Map<number, string>} */
const overlayScriptIds = new Map();
// 派生タブとして認める時間窓（開始・終了時刻）
/** @type {Map<number, { start: number, end: number }>} */
const derivedTabDeadlines = new Map();
// 全セッションの実行中要求
/** @type {Set<Promise<unknown>>} */
const inFlightDispatches = new Set();
// 分割受信中のネイティブメッセージ（チャンク ID → 断片と受信数）
/** @type {Map<string, { chunks: (Uint8Array | undefined)[], received: number }>} */
const nativeMessageChunks = new Map();
// 【補足】時間・名前の定数: 派生タブ判定の窓 2.5 秒、切断時の後始末待ち上限 250ms、後始末の再試行間隔 1 秒、
// タブを閉じる待ち上限 5 秒、再接続用アラーム名、チャンクメッセージの type、最大チャンク数、既定のグループ名。
const DERIVED_TAB_WINDOW_MS = 2_500;
const DISCONNECT_DRAIN_MS = 250;
const CLEANUP_RETRY_MS = 1_000;
const TAB_REMOVE_WAIT_MS = 5_000;
const RECONNECT_ALARM = 'browser-use-reconnect';
const NATIVE_MESSAGE_CHUNK_TYPE = 'qwen.browser.chunk';
const MAX_NATIVE_MESSAGE_CHUNKS = 32;
const DEFAULT_SESSION_NAME = 'Qwen Browser';
// The SDK's userTabInfo schema (packages/browser-use/src/core/schemas.ts)
// caps title and url at 20 000 characters, and claimTab compares the listed
// object back by equality, so the relay must never emit a longer value.
//
// 日本語
// SDK の userTabInfo スキーマ（packages/browser-use/src/core/schemas.ts）はタイトルと URL を
// 20,000 文字に制限しており、claimTab は一覧で得たオブジェクトを等価比較で照合するので、
// 中継側は決してそれより長い値を出してはならない。
const MAX_TAB_TEXT_LENGTH = 20_000;
// 【補足】AGENT_OVERLAY_BOOTSTRAP はページ内で実行する JS ソース文字列。Shadow DOM で「Qwen」ラベル付きの
// 青いカーソルを最前面に描き、globalThis.__qwenBrowserOverlay に move()/destroy() を持つコントローラーを置く。
// エージェントのマウス操作位置をユーザーに見せるための演出で、2.5 秒操作がなければ自動で消える。
const AGENT_OVERLAY_GLOBAL = '__qwenBrowserOverlay';
const AGENT_OVERLAY_BOOTSTRAP = `(() => {
  const globalName = "${AGENT_OVERLAY_GLOBAL}";
  if (globalThis[globalName]) return;
  let root;
  let shell;
  let hideTimer;
  const mount = () => {
    if (!document.documentElement) return;
    if (!root?.isConnected) {
      root = document.createElement("div");
      root.id = "__qwen-browser-overlay";
      root.setAttribute("aria-hidden", "true");
      Object.assign(root.style, {
        display: "none",
        position: "fixed",
        left: "0",
        top: "0",
        width: "92px",
        height: "42px",
        pointerEvents: "none",
        zIndex: "2147483647",
        transform: "translate3d(0, 0, 0)",
      });
      document.documentElement.appendChild(root);
    }
    const shadow = root.shadowRoot || root.attachShadow({ mode: "open" });
    if (!shadow.firstChild) {
      shadow.innerHTML = '<style>:host{all:initial}.shell{position:relative;width:92px;height:42px;filter:drop-shadow(0 2px 3px rgba(0,0,0,.3))}.cursor{width:21px;height:26px;background:#0b57d0;clip-path:polygon(0 0,0 100%,7px 77%,12px 100%,17px 97%,12px 73%,21px 72%)}.label{position:absolute;left:18px;top:17px;padding:3px 7px;border-radius:999px;background:#0b57d0;color:white;font:600 11px/14px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;white-space:nowrap}.shell.pressed .cursor,.shell.pressed .label{background:#d93025}.ring{position:absolute;left:-8px;top:-8px;width:30px;height:30px;border:2px solid rgba(11,87,208,.45);border-radius:50%;opacity:0;transform:scale(.6)}.shell.pressed .ring{opacity:1;transform:scale(1)}</style><div class="shell"><div class="ring"></div><div class="cursor"></div><div class="label">Qwen</div></div>';
    }
    shell = shadow.querySelector(".shell");
  };
  const unmount = () => {
    root?.remove();
    root = undefined;
    shell = undefined;
  };
  const controller = {
    move(x, y, pressed) {
      mount();
      if (!root) return;
      root.style.display = "block";
      root.style.transform = "translate3d(" + Math.round(x) + "px, " + Math.round(y) + "px, 0)";
      root.dataset.visible = "true";
      shell?.classList.toggle("pressed", pressed === true);
      clearTimeout(hideTimer);
      hideTimer = setTimeout(unmount, 2_500);
    },
    destroy() {
      clearTimeout(hideTimer);
      unmount();
      delete globalThis[globalName];
    },
  };
  Object.defineProperty(globalThis, globalName, { value: controller, configurable: true });
})();`;

// 【補足】nativePort: ネイティブホストとの接続ポート、connecting: 接続処理中フラグ、
// persistence: storage 保存の直列化チェーン、connectionGeneration: 接続世代（切断のたびに増え、古い世代の要求を無効化する）。
/** @type {chrome.runtime.Port | undefined} */
let nativePort;
let connecting = false;
let persistence = Promise.resolve();
let connectionGeneration = 0;

// 【補足】Browser Use セッションの状態オブジェクトを作る。戻り値の型は `ReturnType<typeof newSession>` として各所の JSDoc で参照される。
// generation に現在の接続世代を記録し、isActiveGeneration() で「まだ有効か」を判定する。
// groups: ウィンドウ ID → タブグループ ID、inFlight: 実行中の操作、reason: 終了理由、
// cleanup: タブごとの後始末 Promise、retries: 後始末再試行タイマー。
/** @param {string} id */
function newSession(id) {
  return {
    id,
    active: true,
    generation: connectionGeneration,
    name: DEFAULT_SESSION_NAME,
    groups: /** @type {Map<number, number>} */ (new Map()),
    groupOperation: Promise.resolve(),
    inFlight: /** @type {Set<Promise<unknown>>} */ (new Set()),
    reason: /** @type {'graceful'|'disconnected'} */ ('disconnected'),
    cleanup: /** @type {Map<number, Promise<void>>} */ (new Map()),
    retries: /** @type {Map<number, ReturnType<typeof setTimeout>>} */ (
      new Map()
    ),
  };
}

// 【補足】サービスワーカー起動時に chrome.storage.session から前回の所有タブを読み戻す。
// 前回のセッションはもう存在しないので、まだ開いているタブを非アクティブな「回収用セッション」に割り当て、
// cleanupSessionTabs() でデバッガのデタッチやグループ解除を行う（ワーカー再起動でタブが取り残されるのを防ぐ）。
async function restoreState() {
  const stored =
    // storage の値は型が不明なので、JSDoc のキャスト（`/** @type {T} */ (式)`、Java のキャストに相当）で形を指定する。
    /** @type {{agentOwnedTabs?: number[], managedTabs?: number[], tabOwners?: [number, string][]}} */ (
      await chrome.storage.session.get([
        'agentOwnedTabs',
        'managedTabs',
        'tabOwners',
      ])
    );
  const owned = new Set(stored.agentOwnedTabs || []);
  const managed = new Set([...owned, ...(stored.managedTabs || [])]);
  const abandoned = new Set([
    ...owned,
    ...managed,
    ...(stored.tabOwners || []).map((entry) => entry[0]),
  ]);
  const existing = new Set((await chrome.tabs.query({})).map((tab) => tab.id));
  const recovery = newSession(crypto.randomUUID());
  recovery.active = false;
  for (const tabId of abandoned) {
    if (!existing.has(tabId)) continue;
    tabOwners.set(tabId, recovery);
    attachedTabs.add(tabId);
    if (owned.has(tabId)) agentOwnedTabs.add(tabId);
    if (managed.has(tabId)) managedTabs.add(tabId);
  }
  await persistState();
  await settleWithin([cleanupSessionTabs(recovery)], DISCONNECT_DRAIN_MS);
}

// 【補足】所有関係を chrome.storage.session に保存する。persistence に Promise をつないで書き込みを直列化し、
// 古い内容が新しい内容を上書きする順序逆転を防ぐ（前回の失敗は catch で無視して次を実行）。
function persistState() {
  const operation = persistence
    .catch(() => undefined)
    .then(() =>
      chrome.storage.session.set({
        tabOwners: [...tabOwners].map(([tabId, owner]) => [tabId, owner.id]),
        agentOwnedTabs: [...agentOwnedTabs],
        managedTabs: [...managedTabs],
        derivedTabParents: [...derivedTabParents],
      }),
    );
  persistence = operation;
  return operation;
}

// 【補足】実行中の操作をセッション・タブ・全体の集合に登録し、完了（成功/失敗問わず）時に外す。
// タブの最後の操作が終わったとき、そのタブがアタッチも管理もされていなければ所有権を自動で手放す。
// セッションが既に閉じていれば、残りのタブの後始末を再度試みる。
/** @param {ReturnType<typeof newSession>} session
 * @param {Promise<unknown>} operation
 * @param {number} [tabId] */
function trackOperation(session, operation, tabId) {
  const work =
    tabId === undefined ? undefined : tabWork.get(tabId) || new Set();
  if (work && tabId !== undefined) {
    work.add(operation);
    tabWork.set(tabId, work);
  }
  session.inFlight.add(operation);
  inFlightDispatches.add(operation);
  const settled = () => {
    session.inFlight.delete(operation);
    inFlightDispatches.delete(operation);
    work?.delete(operation);
    if (tabId !== undefined && work?.size === 0) {
      tabWork.delete(tabId);
      const owner = tabOwners.get(tabId);
      if (
        owner?.active &&
        !attachedTabs.has(tabId) &&
        !managedTabs.has(tabId) &&
        !releasingTabs.has(tabId)
      ) {
        tabOwners.delete(tabId);
        void persistState().catch(() => undefined);
      }
    }
    if (!session.active) void cleanupSessionTabs(session);
  };
  void operation.then(settled, settled);
  return operation;
}

// 【補足】タブの所有権をセッションに予約する。他セッションが所有していれば TAB_OWNERSHIP_CONFLICT。
// 戻り値は「新たに所有したか」（true なら呼び出し側で persistState() する）。
/** @param {number} tabId
 * @param {ReturnType<typeof newSession>} session */
function reserveTab(tabId, session) {
  assertActiveGeneration(session);
  const owner = tabOwners.get(tabId);
  if (owner && owner !== session)
    throw bridgeError(
      'TAB_OWNERSHIP_CONFLICT',
      'Chrome tab is owned by another Browser Use session',
    );
  tabOwners.set(tabId, session);
  return owner === undefined;
}

// 【補足】タブがこのセッションの所有であることを確認する（未所有なら TAB_NOT_OWNED、他人なら TAB_OWNERSHIP_CONFLICT）。
/** @param {number} tabId
 * @param {ReturnType<typeof newSession>} session */
function assertOwner(tabId, session) {
  assertActiveGeneration(session);
  const owner = tabOwners.get(tabId);
  if (owner !== session)
    throw bridgeError(
      owner ? 'TAB_OWNERSHIP_CONFLICT' : 'TAB_NOT_OWNED',
      'Chrome tab is not controlled by this Browser Use session',
    );
}

// 【補足】所有確認に加え、所有権の解放処理中でないことも確認する（操作直前に呼ぶ）。
/** @param {number} tabId
 * @param {ReturnType<typeof newSession>} session */
function assertUsableTab(tabId, session) {
  assertOwner(tabId, session);
  if (releasingTabs.has(tabId))
    throw bridgeError(
      'TAB_OWNERSHIP_CONFLICT',
      'Chrome tab ownership is being released',
    );
}

// 【補足】セッションを閉じる。reason が 'graceful'（正常終了）ならエージェントが開いたタブを閉じ、
// 'disconnected'（切断）ならタブは閉じずにデバッガを外して解放するだけ（cleanupTab の mode='session' 参照）。
// 後始末は最大 DISCONNECT_DRAIN_MS だけ待ち、残りはバックグラウンドで続行させる。
/** @param {ReturnType<typeof newSession>} session
 * @param {'graceful'|'disconnected'} reason */
async function closeSession(session, reason) {
  if (session.active) {
    session.active = false;
    session.reason = reason;
  }
  // A pending retry would otherwise outlive the session and repeat its
  // original mode, closing a page this reason no longer permits.
  // 保留中の再試行が残っていると、セッションより長生きして元のモードで再実行され、
  // この終了理由ではもう許されないページを閉じてしまう。
  for (const timer of session.retries.values()) clearTimeout(timer);
  session.retries.clear();
  await settleWithin([cleanupSessionTabs(session)], DISCONNECT_DRAIN_MS);
}

// 【補足】セッションが所有する全タブを後始末し、可能ならセッション自体を sessions から削除する。
/** @param {ReturnType<typeof newSession>} session */
async function cleanupSessionTabs(session) {
  await Promise.allSettled(
    [...tabOwners]
      .filter(([, owner]) => owner === session)
      .map(([tabId]) => cleanupTab(session, tabId, 'session')),
  );
  reclaimSession(session);
}

// 【補足】非アクティブで、実行中の操作も所有タブも無いセッションを sessions マップから削除する（メモリ回収）。
/** @param {ReturnType<typeof newSession>} session */
function reclaimSession(session) {
  if (
    !session.active &&
    session.inFlight.size === 0 &&
    ![...tabOwners.values()].includes(session) &&
    sessions.get(session.id) === session
  )
    sessions.delete(session.id);
}

// 【補足】1 つのタブの所有権を手放す後始末。mode: 'release'=解放のみ、'close'=タブを閉じる、
// 'session'=セッション終了に伴う処理（正常終了かつエージェントが開いたタブなら閉じる）。手順:
//   1. 同じタブの後始末が進行中ならその Promise を返す（多重実行防止）。releasingTabs に登録。
//   2. 閉じる場合は removeTab()。閉じられたら所有情報を忘れる。
//   3. 閉じない（閉じられなかった）場合はデバッガをデタッチし、実行中の操作を待ち、管理タブならグループ解除。
//   4. 状態を保存。閉じるはずが閉じられなかった（「サイトを離れますか?」ダイアログ等）なら detached イベントを送りエラー。
//   5. 失敗時は CLEANUP_RETRY_MS 後に再試行タイマーをセットする。
/** @param {ReturnType<typeof newSession>} session
 * @param {number} tabId
 * @param {'release'|'close'|'session'} mode */
function cleanupTab(session, tabId, mode) {
  const pending = session.cleanup.get(tabId);
  if (pending) return pending;
  if (session.retries.has(tabId) || tabOwners.get(tabId) !== session)
    return Promise.resolve();
  releasingTabs.add(tabId);
  const prior = [...(tabWork.get(tabId) || [])];
  const cleanup = (async () => {
    const close =
      mode === 'close' ||
      (mode === 'session' &&
        session.reason === 'graceful' &&
        agentOwnedTabs.has(tabId));
    const closed = close && (await removeTab(tabId));
    if (closed) {
      if (tabOwners.get(tabId) === session) forgetTab(tabId);
    } else {
      // Detach terminates renderer work blocked by a modal dialog. Only the
      // attachment queue must finish before it, not those renderer commands.
      // デタッチすると、モーダルダイアログで止まっているレンダラーの処理も終了する。デタッチ前に
      // 完了を待つ必要があるのはアタッチ操作のキューだけで、それらのレンダラーコマンドではない。
      await runTabOperation(tabId, () => detachDebugger(tabId));
      await Promise.allSettled([...prior, ...(tabWork.get(tabId) || [])]);
      if (tabOwners.get(tabId) !== session) return;
      if (managedTabs.has(tabId)) {
        // Chrome versions that cannot group a popup window's tabs reject every
        // ungroup there, which would retry forever; ungroup only grouped tabs.
        // ポップアップウィンドウのタブをグループ化できない Chrome では、そこでのグループ解除がすべて
        // 拒否され永久に再試行してしまう。グループに入っているタブだけを解除する。
        const tab = await chrome.tabs.get(tabId);
        if (tab.groupId >= 0) await chrome.tabs.ungroup(tabId);
      }
      if (tabOwners.get(tabId) === session) forgetTab(tabId);
    }
    await persistState();
    if (close && !closed) {
      // The owner's runtime drops a detached tab, as after user cancellation.
      // 所有側のランタイムは、ユーザーがキャンセルした後と同様にデタッチされたタブを破棄する。
      postEvent(
        tabId,
        'qwenBrowser.detached',
        { reason: 'close_declined' },
        undefined,
        session,
      );
      throw bridgeError(
        'OPERATION_FAILED',
        'Chrome kept the tab open, most likely behind a "Leave site?" prompt that only the user can answer. The tab was released instead.',
      );
    }
  })();
  session.cleanup.set(tabId, cleanup);
  void cleanup.then(
    () => {
      session.cleanup.delete(tabId);
      reclaimSession(session);
    },
    () => {
      session.cleanup.delete(tabId);
      if (tabOwners.get(tabId) !== session) {
        reclaimSession(session);
        return;
      }
      const timer = setTimeout(() => {
        session.retries.delete(tabId);
        void cleanupTab(session, tabId, mode).catch(() => undefined);
      }, CLEANUP_RETRY_MS);
      session.retries.set(tabId, timer);
    },
  );
  return cleanup;
}

/**
 * chrome.tabs.remove settles only once the page is destroyed, which a
 * "Leave site?" prompt postpones until the user answers and "Stay" prevents
 * forever. Resolves false when Chrome still keeps the tab after the wait.
 *
 * 日本語
 * chrome.tabs.remove はページが破棄されて初めて完了するが、「サイトを離れますか?」ダイアログは
 * ユーザーが答えるまでそれを遅らせ、「このページに留まる」を選ぶと永久に完了しない。
 * 待機後も Chrome がタブを残していれば false で解決する。
 * 【補足】Promise.race でタブ削除と TAB_REMOVE_WAIT_MS のタイマーを競争させる。既に無いタブは削除済み（true）扱い。
 * @param {number} tabId
 */
async function removeTab(tabId) {
  let timer;
  const removed = await Promise.race([
    chrome.tabs.remove(tabId).then(
      () => true,
      (error) => {
        if (!isMissingTabError(error)) throw error;
        return true;
      },
    ),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), TAB_REMOVE_WAIT_MS);
    }),
  ]);
  clearTimeout(timer);
  return removed;
}

// 【補足】ネイティブホストに接続する（既に接続中/接続処理中なら何もしない）。手順:
//   1. 拡張インスタンス ID（browserUseInstanceId）を storage.local から読み、無効なら UUID を生成して保存。
//   2. chrome.runtime.connectNative() でポートを開き、接続世代を進める。
//   3. onMessage で handleNativeMessage へ、onDisconnect で disconnected() へつなぐ。
//   4. hello メッセージ（プロトコルバージョン・拡張 ID・インスタンス ID）を送る。
// 切断時はセッション状態を後始末してから再接続アラームを設定する（失敗時も同様）。
async function connectNative() {
  if (nativePort || connecting) return;
  connecting = true;
  let backendConnected = false;
  const disconnected = () => {
    nativePort = undefined;
    connectionGeneration += 1;
    if (backendConnected || attachedTabs.size > 0 || agentOwnedTabs.size > 0) {
      void cleanupBackendState()
        .catch(() => undefined)
        .finally(scheduleReconnect);
    } else {
      scheduleReconnect();
    }
  };
  // Unlike the /cdp path, a live Native Messaging port keeps the MV3 worker
  // alive on every supported Chrome version.
  // /cdp 経路と違い、生きている Native Messaging ポートは、サポート対象のどの Chrome バージョンでも
  // MV3 ワーカーを生かし続ける（そのためここでは独自のキープアライブは不要）。
  try {
    const stored = await chrome.storage.local.get('browserUseInstanceId');
    const extensionInstanceId =
      typeof stored.browserUseInstanceId === 'string' &&
      stored.browserUseInstanceId.trim() !== '' &&
      stored.browserUseInstanceId.length <= 128
        ? stored.browserUseInstanceId
        : crypto.randomUUID();
    if (extensionInstanceId !== stored.browserUseInstanceId) {
      await chrome.storage.local.set({
        browserUseInstanceId: extensionInstanceId,
      });
    }
    const port = chrome.runtime.connectNative(NATIVE_HOST);
    nativePort = port;
    const generation = ++connectionGeneration;
    port.onMessage.addListener((message) => {
      if (nativePort !== port) return;
      backendConnected = true;
      void handleNativeMessage(port, message, generation);
    });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      if (nativePort !== port) return;
      disconnected();
    });
    port.postMessage({
      type: 'hello',
      protocolVersion: PROTOCOL_VERSION,
      extensionId: chrome.runtime.id,
      extensionInstanceId,
    });
  } catch {
    const port = nativePort;
    nativePort = undefined;
    port?.disconnect();
    disconnected();
  } finally {
    connecting = false;
  }
}

// 【補足】30 秒（0.5 分）後に再接続アラームを発火させる。chrome.alarms はワーカーが眠っていても起こしてくれる。
function scheduleReconnect() {
  void chrome.alarms.create(RECONNECT_ALARM, { delayInMinutes: 0.5 });
}

// 【補足】バックエンド切断時に分割受信中のメッセージを捨て、全セッションを 'disconnected' として閉じる。
async function cleanupBackendState() {
  nativeMessageChunks.clear();
  await Promise.allSettled(
    [...sessions.values()].map((session) =>
      closeSession(session, 'disconnected'),
    ),
  );
}

// 【補足】operations の完了を待つが、timeoutMs を過ぎたら待つのをやめる（操作自体は中断しない）。
/**
 * @param {Promise<unknown>[]} operations
 * @param {number} timeoutMs
 */
async function settleWithin(operations, timeoutMs) {
  if (operations.length === 0) return;
  let timer;
  await Promise.race([
    Promise.allSettled(operations),
    new Promise((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
}

// 【補足】ネイティブホストからの受信メッセージを処理する。Native Messaging はホスト → 拡張方向に
// 1 メッセージ 1 MB の上限があるため、大きな JSON はネイティブ側で base64 の断片（type=qwen.browser.chunk）に
// 分割されて届く（packages/browser-use/src/bridge/native-host/native-messaging-output.ts）。
// 手順: チャンク以外はそのまま handleBridgeMessage へ。チャンクなら形式を厳密に検証し（不正なら黙って捨てる）、
// base64 → バイト列に復号して蓄積、全断片が揃ったら連結して UTF-8 → JSON にパースし handleBridgeMessage へ渡す。
// 断片の数が食い違う・同じ index が重複する場合はそのメッセージ全体を破棄する。
/**
 * @param {chrome.runtime.Port} port
 * @param {unknown} message
 * @param {number} generation
 */
async function handleNativeMessage(port, message, generation) {
  if (
    typeof message !== 'object' ||
    message === null ||
    !('type' in message) ||
    message.type !== NATIVE_MESSAGE_CHUNK_TYPE
  ) {
    await handleBridgeMessage(port, message, generation);
    return;
  }
  if (
    !('id' in message) ||
    typeof message.id !== 'string' ||
    message.id.length === 0 ||
    message.id.length > 100 ||
    !('index' in message) ||
    typeof message.index !== 'number' ||
    !Number.isInteger(message.index) ||
    !('total' in message) ||
    typeof message.total !== 'number' ||
    !Number.isInteger(message.total) ||
    message.total < 1 ||
    message.total > MAX_NATIVE_MESSAGE_CHUNKS ||
    message.index < 0 ||
    message.index >= message.total ||
    !('data' in message) ||
    typeof message.data !== 'string'
  ) {
    return;
  }
  let state = nativeMessageChunks.get(message.id);
  if (state === undefined) {
    state = { chunks: Array(message.total), received: 0 };
    nativeMessageChunks.set(message.id, state);
  }
  if (state.chunks.length !== message.total || state.chunks[message.index]) {
    nativeMessageChunks.delete(message.id);
    return;
  }
  let binary;
  try {
    binary = atob(message.data);
  } catch {
    nativeMessageChunks.delete(message.id);
    return;
  }
  const chunk = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    chunk[index] = binary.charCodeAt(index);
  }
  state.chunks[message.index] = chunk;
  state.received += 1;
  if (state.received !== state.chunks.length) return;
  nativeMessageChunks.delete(message.id);
  const length = state.chunks.reduce(
    (total, part) => total + (part?.length || 0),
    0,
  );
  const payload = new Uint8Array(length);
  let offset = 0;
  for (const part of state.chunks) {
    if (part === undefined) return;
    payload.set(part, offset);
    offset += part.length;
  }
  let decoded;
  try {
    decoded = JSON.parse(new TextDecoder().decode(payload));
  } catch {
    return;
  }
  await handleBridgeMessage(port, decoded, generation);
}

// Browser → backend push channel: CDP events for attached tabs and extension
// lifecycle notices. The backend keeps bounded per-tab buffers; nothing is
// stored here.
// ブラウザ → バックエンドへのプッシュ経路: アタッチ中タブの CDP イベントと拡張機能の
// ライフサイクル通知。バックエンド側がタブごとに上限付きのバッファを持ち、ここでは何も保存しない。
// 【補足】owner（所有セッション）が無いタブのイベントは送らない。sessionId は子ターゲット（別プロセス iframe 等）用。
/**
 * @param {number} tabId
 * @param {string} method
 * @param {unknown} params
 * @param {string | undefined} [sessionId]
 */
function postEvent(
  tabId,
  method,
  params,
  sessionId,
  owner = tabOwners.get(tabId),
) {
  if (!nativePort || !owner) return;
  try {
    const event = {
      browserSessionId: owner.id,
      type: 'event',
      tabId,
      method,
      params: params || {},
      ...(typeof sessionId === 'string' && sessionId !== ''
        ? { sessionId }
        : {}),
    };
    // The Host shuts down on an oversized frame, which disconnects every
    // session of the profile, so page content must not be able to send one.
    // 大きすぎるフレームを受けるとホストが終了し、そのプロファイルの全セッションが切断されるので、
    // ページの内容（巨大な CDP イベント等）でそれを送れてしまってはならない。
    if (exceedsBridgeFrame(event)) return;
    nativePort.postMessage(event);
  } catch {
    // The port may be closing. The backend invalidates the current session,
    // and a new Browser Use runtime establishes fresh event subscriptions.
    // ポートが閉じかけている可能性がある。バックエンドは現在のセッションを無効化し、
    // 新しい Browser Use ランタイムがイベント購読を張り直す。
  }
}

// 【補足】メッセージを JSON 化したときに 16 MiB を超えるかを判定する。
/** @param {unknown} message */
function exceedsBridgeFrame(message) {
  const text = JSON.stringify(message);
  // UTF-8 takes at most three bytes per UTF-16 code unit.
  // UTF-8 は UTF-16 のコード単位 1 つにつき最大 3 バイト。
  // 【補足】そのため「文字数×3 が上限以下」なら確実に収まり、高コストな TextEncoder での実測を省略できる。
  return (
    text.length * 3 > MAX_BRIDGE_FRAME_BYTES &&
    new TextEncoder().encode(text).byteLength > MAX_BRIDGE_FRAME_BYTES
  );
}

// 【補足】1 つの要求（type='request'）を処理して応答（type='response'）を返す。
// 古いポートや古い接続世代のメッセージは無視する。形式不正のメッセージも黙って捨てる。
// dispatch() の結果を ok:true で、例外は normalizeError() で {code, message} に変換し ok:false で返す。
// 応答が 16 MiB を超える場合は送らずにエラー応答に切り替える。
/**
 * @param {chrome.runtime.Port} port
 * @param {unknown} message
 * @param {number} generation
 */
async function handleBridgeMessage(port, message, generation) {
  if (nativePort !== port || generation !== connectionGeneration) return;
  if (
    typeof message !== 'object' ||
    message === null ||
    !('type' in message) ||
    message.type !== 'request' ||
    !('id' in message) ||
    typeof message.id !== 'string' ||
    !('method' in message) ||
    typeof message.method !== 'string' ||
    !('browserSessionId' in message) ||
    typeof message.browserSessionId !== 'string'
  )
    return;
  const params =
    'params' in message &&
    typeof message.params === 'object' &&
    message.params !== null
      ? /** @type {Record<string, unknown>} */ (message.params)
      : {};
  try {
    const result = await dispatch(
      message.method,
      params,
      message.browserSessionId,
    );
    if (nativePort === port) {
      const response = {
        type: 'response',
        id: message.id,
        browserSessionId: message.browserSessionId,
        ok: true,
        result,
      };
      if (exceedsBridgeFrame(response)) {
        throw bridgeError(
          'OPERATION_FAILED',
          'Browser response exceeds the 16 MiB bridge limit; request a smaller result',
        );
      }
      port.postMessage(response);
    }
  } catch (error) {
    if (nativePort === port) {
      port.postMessage({
        type: 'response',
        id: message.id,
        browserSessionId: message.browserSessionId,
        ok: false,
        error: normalizeError(error),
      });
    }
  }
}

// 【補足】要求メソッドの振り分け（第 1 段）。セッション単位の処理をここで行う:
//   - session.open: セッションを新規登録、session.close: 指定理由でセッションを閉じる。
//   - 未登録セッションは STALE_BROWSER_SESSION、接続世代が古ければ切断エラー。
//   - 解放処理中のタブへの要求は拒否（ただし所有者自身による release/close は許可）。
//   - tabs.release / tabs.close は cleanupTab() で処理。それ以外は dispatchSession() へ。
// 結果は trackOperation() で実行中操作として登録してから待つ。
/**
 * @param {string} method
 * @param {Record<string, unknown>} params
 * @param {string} browserSessionId
 */
async function dispatch(method, params = {}, browserSessionId) {
  if (method === 'session.open') {
    if (sessions.has(browserSessionId))
      throw bridgeError(
        'INVALID_ARGUMENT',
        'Browser Use session already exists',
      );
    sessions.set(browserSessionId, newSession(browserSessionId));
    return null;
  }
  const session = sessions.get(browserSessionId);
  if (method === 'session.close') {
    if (params.reason !== 'graceful' && params.reason !== 'disconnected')
      throw bridgeError('INVALID_ARGUMENT', 'Invalid close reason');
    if (session) await closeSession(session, params.reason);
    return null;
  }
  if (!session)
    throw bridgeError(
      'STALE_BROWSER_SESSION',
      'Browser Use session is not registered',
    );
  assertActiveGeneration(session);
  const tabId =
    method === 'tabs.release' || method === 'tabs.close'
      ? numberParam(params, 'tabId')
      : typeof params.tabId === 'number'
        ? params.tabId
        : undefined;
  if (
    tabId !== undefined &&
    releasingTabs.has(tabId) &&
    !(
      tabOwners.get(tabId) === session &&
      !session.cleanup.has(tabId) &&
      (method === 'tabs.release' || method === 'tabs.close')
    )
  )
    throw bridgeError(
      'TAB_OWNERSHIP_CONFLICT',
      'Chrome tab ownership is being released',
    );
  if (
    tabId !== undefined &&
    (method === 'tabs.release' || method === 'tabs.close')
  ) {
    if (!tabOwners.has(tabId)) {
      // Ownership of an idle, detached claim lapses on its own, and a
      // background cleanup retry can win; the postcondition already holds.
      // アイドルでデタッチ済みの所有権は自然に失効し、バックグラウンドの後始末の再試行が
      // 先に完了することもある。その場合「解放済み」という事後条件は既に満たされている。
      if (method === 'tabs.release') return null;
      await chrome.tabs.get(tabId).catch(() => {
        throw bridgeError('STALE_TAB', 'The Chrome tab no longer exists');
      });
    }
    assertOwner(tabId, session);
    const retry = session.retries.get(tabId);
    if (retry !== undefined) clearTimeout(retry);
    session.retries.delete(tabId);
    return await trackOperation(
      session,
      cleanupTab(
        session,
        tabId,
        method === 'tabs.close' ? 'close' : 'release',
      ).then(() => null),
    );
  }
  const operation = dispatchSession(method, params, session);
  return await trackOperation(session, operation, tabId);
}

// 【補足】セッションが有効な状態での個別メソッド処理（第 2 段）。引数名 generation はセッションオブジェクトを指す。
//   ping: 疎通確認、session.name: タブグループ名の変更、tabs.queryOpen/queryDerived: タブ一覧、
//   history.query: 閲覧履歴検索、tabs.create: 新規タブ作成＋グループ化＋アタッチ、tabs.get: タブ情報、
//   tabs.attach: 既存タブの所有権取得＋アタッチ、tabs.detach: デバッガのデタッチ、
//   cdp.send: 所有タブへの CDP コマンド転送（エージェントのブラウザ操作の本体）。
/** @param {string} method
 * @param {Record<string, unknown>} params
 * @param {ReturnType<typeof newSession>} generation */
async function dispatchSession(method, params, generation) {
  switch (method) {
    case 'ping':
      return {
        extensionId: chrome.runtime.id,
        protocolVersion: PROTOCOL_VERSION,
      };
    case 'session.name': {
      assertActiveGeneration(generation);
      if (typeof params.name !== 'string' || params.name.trim() === '') {
        throw bridgeError('INVALID_ARGUMENT', 'Missing session name');
      }
      generation.name = params.name.slice(0, 200);
      await updateManagedGroupTitles(generation);
      await persistState();
      return null;
    }
    case 'tabs.queryOpen':
      return await listOpenTabs();
    case 'tabs.queryDerived':
      return await listDerivedTabs(generation);
    case 'history.query':
      return await queryHistory(params);
    case 'tabs.create': {
      const tab = await chrome.tabs.create({
        url: 'about:blank',
        active: false,
      });
      const tabId = tab.id;
      if (tabId == null)
        throw bridgeError('STALE_TAB', 'Chrome did not return a tab id');
      tabOwners.set(tabId, generation);
      agentOwnedTabs.add(tabId);
      managedTabs.add(tabId);
      return await trackOperation(
        generation,
        (async () => {
          try {
            assertUsableTab(tabId, generation);
            await persistState();
            assertUsableTab(tabId, generation);
            // Grouping is cosmetic: Chrome refuses it while the user drags a tab
            // ("Tabs cannot be edited right now"), and that must not close a tab
            // that was just created. The next grouped tab re-applies the title.
            // グループ化は見た目だけの処理: ユーザーがタブをドラッグ中は Chrome が拒否する
            // （"Tabs cannot be edited right now"）が、それで作ったばかりのタブを閉じてはならない。
            // 次にグループ化されるタブがタイトルを再適用する。
            // 【補足】アタッチ等が失敗した場合は、セッションがまだ有効で解放中でもなければ作成したタブを閉じて例外を再送出する。
            await groupAgentOwnedTab(tab, generation).catch(() => undefined);
            await trackOperation(
              generation,
              ensureAttached(tabId, generation),
              tabId,
            );
          } catch (error) {
            if (
              !isActiveGeneration(generation) ||
              releasingTabs.has(tabId) ||
              tabOwners.get(tabId) !== generation
            )
              throw error;
            await chrome.tabs.remove(tabId).then(
              () => forgetTab(tabId),
              () => undefined,
            );
            await persistState().catch(() => undefined);
            throw error;
          }
          return tabInfo({
            ...tab,
            url: tab.url || tab.pendingUrl || 'about:blank',
          });
        })(),
        tabId,
      );
    }
    case 'tabs.get':
      return tabInfo(
        await requireControllableTab(numberParam(params, 'tabId')),
      );
    case 'tabs.attach': {
      const tabId = numberParam(params, 'tabId');
      const newlyOwned = reserveTab(tabId, generation);
      await requireControllableTab(tabId);
      if (newlyOwned) await persistState();
      await trackOperation(
        generation,
        ensureAttached(tabId, generation),
        tabId,
      );
      return null;
    }
    case 'tabs.detach': {
      const tabId = numberParam(params, 'tabId');
      assertOwner(tabId, generation);
      assertActiveGeneration(generation);
      await runTabOperation(tabId, async () => {
        assertOwner(tabId, generation);
        await detachDebugger(tabId);
      });
      return null;
    }
    case 'cdp.send': {
      const tabId = numberParam(params, 'tabId');
      // Only tabs.attach and tabs.create take ownership. A command racing the
      // user's Cancel must not re-attach the debugger they just dismissed.
      // 所有権を取得するのは tabs.attach と tabs.create だけ。ユーザーの「キャンセル」と競合した
      // コマンドが、ユーザーが外したばかりのデバッガを再アタッチしてはならない。
      // 【補足】この後、クリック/Enter なら派生タブ検出の時間窓を開き、マウス操作ならオーバーレイのカーソルを動かす。
      assertOwner(tabId, generation);
      await requireControllableTab(tabId);
      await trackOperation(
        generation,
        ensureAttached(tabId, generation),
        tabId,
      );
      assertUsableTab(tabId, generation);
      if (typeof params.method !== 'string')
        throw bridgeError('INVALID_ARGUMENT', 'Missing CDP method');
      const commandParams =
        typeof params.params === 'object' && params.params !== null
          ? /** @type {Record<string, unknown>} */ (params.params)
          : {};
      armDerivedTabWindow(tabId, params.method, commandParams);
      if (params.method === 'Input.dispatchMouseEvent') {
        void trackOperation(
          generation,
          showAgentCursor(tabId, commandParams),
          tabId,
        ).catch(() => undefined);
      }
      assertUsableTab(tabId, generation);
      // A sessionId addresses a child target (for example an out-of-process
      // iframe) auto-attached under this tab's root debugger session.
      // sessionId は、このタブのルートデバッガセッション配下に自動アタッチされた子ターゲット
      // （例: 別プロセスで動く iframe）を指す。
      const target =
        typeof params.sessionId === 'string' && params.sessionId !== ''
          ? { tabId, sessionId: params.sessionId }
          : { tabId };
      return await chrome.debugger.sendCommand(
        target,
        params.method,
        commandParams,
      );
    }
    default:
      throw bridgeError('UNKNOWN_METHOD', `Unknown bridge method: ${method}`);
  }
}

// 【補足】タブが存在し、操作対象として許可された URL（http(s) か about:blank）であることを確認して返す。
/** @param {number} tabId */
async function requireControllableTab(tabId) {
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    throw bridgeError('STALE_TAB', 'The Chrome tab no longer exists');
  }
  // A tab the relay just claimed from `onCreated` may only carry its
  // pending URL until the navigation commits; judge it the way the claim did.
  // `onCreated` から中継が取得したばかりのタブは、ナビゲーションが確定するまで pending URL しか
  // 持たないことがある。取得時と同じ基準（pendingUrl 優先）で判定する。
  if (!supportedUrl(tab.pendingUrl || tab.url)) {
    throw bridgeError(
      'UNSUPPORTED_TAB',
      'Qwen Browser can only control http(s) and about:blank tabs',
    );
  }
  return tab;
}

// 【補足】http(s) のタブ一覧を返す（エージェントが既存タブを選ぶための一覧）。
async function listOpenTabs() {
  return await listTabs((tab) => discoverableUrl(tab.url));
}

// 【補足】このセッションが所有する派生タブ（操作によって開かれたタブ）の一覧を返す。
/** @param {ReturnType<typeof newSession>} session */
async function listDerivedTabs(session) {
  return await listTabs(
    (tab) =>
      typeof tab.id === 'number' &&
      derivedTabParents.has(tab.id) &&
      tabOwners.get(tab.id) === session &&
      supportedUrl(tab.url),
  );
}

// 【補足】条件に合うタブを最終アクセス時刻の新しい順に並べ、所属タブグループ名を付けて tabInfo 形式で返す。
/** @param {(tab: chrome.tabs.Tab) => boolean} include */
async function listTabs(include) {
  const tabs = (await chrome.tabs.query({}))
    .filter((tab) => tab.id != null && include(tab))
    .sort(
      (left, right) => (right.lastAccessed || 0) - (left.lastAccessed || 0),
    );
  // グループ ID → グループ名
  /** @type {Map<number, string>} */
  const groupTitles = new Map();
  // 一覧に登場するグループ ID の集合
  /** @type {Set<number>} */
  const groupIds = new Set();
  for (const tab of tabs) {
    if (typeof tab.groupId === 'number' && tab.groupId >= 0)
      groupIds.add(tab.groupId);
  }
  for (const groupId of groupIds) {
    try {
      const group = await chrome.tabGroups.get(groupId);
      if (typeof group?.title === 'string' && group.title !== '')
        groupTitles.set(groupId, group.title);
    } catch {
      // The group may have been closed between the query and this lookup.
      // 一覧取得とこの参照の間にグループが閉じられた可能性がある。
    }
  }
  return tabs.map((tab) => tabInfo(tab, groupTitles.get(tab.groupId)));
}

// 【補足】閲覧履歴を検索する。limit（1〜500、既定 100）、queries（検索語 1〜20 個）、from/to（日時文字列）を検証し、
// 検索語ごとに chrome.history.search を呼んで http(s) の結果を URL 単位で統合（最新の訪問時刻を採用）、
// 新しい順に limit 件を返す。
/** @param {Record<string, unknown>} params */
async function queryHistory(params) {
  const limit = params.limit === undefined ? 100 : params.limit;
  if (
    typeof limit !== 'number' ||
    !Number.isInteger(limit) ||
    limit <= 0 ||
    limit > 500
  ) {
    throw bridgeError(
      'INVALID_ARGUMENT',
      'History limit must be an integer between 1 and 500',
    );
  }
  const queries = historyQueriesParam(params.queries);
  const startTime = timestampParam(params.from, 'from');
  const endTime = timestampParam(params.to, 'to');
  // URL → 統合した履歴項目（同じ URL は最新の訪問だけ残す）
  /** @type {Map<string, { url: string, title: string | null, visitedAt: number }>} */
  const merged = new Map();
  for (const text of queries.length > 0 ? queries : ['']) {
    const items = await chrome.history.search({
      text,
      maxResults: limit,
      ...(startTime === undefined ? {} : { startTime }),
      ...(endTime === undefined ? {} : { endTime }),
    });
    for (const item of items) {
      if (typeof item.url !== 'string' || !discoverableUrl(item.url)) continue;
      const visitedAt =
        typeof item.lastVisitTime === 'number'
          ? item.lastVisitTime
          : Number.NaN;
      if (
        !Number.isFinite(visitedAt) ||
        !Number.isFinite(new Date(visitedAt).getTime())
      )
        continue;
      const existing = merged.get(item.url);
      if (existing !== undefined && existing.visitedAt >= visitedAt) continue;
      merged.set(item.url, {
        url: item.url,
        title: item.title || null,
        visitedAt,
      });
    }
  }
  return [...merged.values()]
    .sort((left, right) => right.visitedAt - left.visitedAt)
    .slice(0, limit)
    .map((entry) => ({
      url: entry.url,
      title: entry.title,
      dateVisited: new Date(entry.visitedAt).toISOString(),
    }));
}

// 【補足】履歴検索語の配列を検証し、前後の空白を除いて返す。未指定なら空配列（全件検索）。
/**
 * @param {unknown} value
 * @returns {string[]}
 */
function historyQueriesParam(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length === 0 || value.length > 20) {
    throw bridgeError(
      'INVALID_ARGUMENT',
      'History queries must contain between 1 and 20 terms',
    );
  }
  return value.map((query) => {
    if (
      typeof query !== 'string' ||
      query.trim() === '' ||
      query.length > 1_000
    ) {
      throw bridgeError(
        'INVALID_ARGUMENT',
        'History query terms must be non-empty strings',
      );
    }
    return query.trim();
  });
}

// 【補足】日時文字列をエポックミリ秒に変換する。未指定なら undefined、解釈できなければ INVALID_ARGUMENT。
/**
 * @param {unknown} value
 * @param {string} name
 * @returns {number | undefined}
 */
function timestampParam(value, name) {
  if (value === undefined) return undefined;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  throw bridgeError('INVALID_ARGUMENT', `History ${name} must be a valid date`);
}

// 【補足】タブに chrome.debugger をアタッチする（済みなら何もしない）。タブ単位の直列化キュー内で実行する。
// アタッチ中に接続世代が変わったら直ちにデタッチしてエラー。別のデバッガ（DevTools 等）が付いていれば
// TAB_DEBUGGER_CONFLICT。新規アタッチ時はエージェントカーソルのオーバーレイを短時間待ちで導入する。
/**
 * @param {number} tabId
 * @param {ReturnType<typeof newSession>} generation
 */
async function ensureAttached(tabId, generation) {
  let newlyAttached = false;
  await runTabOperation(tabId, async () => {
    assertUsableTab(tabId, generation);
    if (attachedTabs.has(tabId)) return;
    try {
      await chrome.debugger.attach({ tabId }, '1.3');
      attachedTabs.add(tabId);
      if (!isActiveGeneration(generation)) {
        await detachDebugger(tabId);
        assertActiveGeneration(generation);
      }
      newlyAttached = true;
    } catch (error) {
      const message = errorMessage(error);
      if (message.includes('Another debugger is already attached')) {
        throw bridgeError(
          'TAB_DEBUGGER_CONFLICT',
          `Another debugger is already attached to tab ${tabId}`,
        );
      } else if (isMissingTabError(error)) {
        throw bridgeError('STALE_TAB', 'The Chrome tab no longer exists');
      } else {
        throw error;
      }
    }
  });
  if (!newlyAttached) return;
  const overlay = trackOperation(
    generation,
    installAgentOverlay(tabId, generation),
    tabId,
  );
  await settleWithin([overlay], DISCONNECT_DRAIN_MS);
  assertUsableTab(tabId, generation);
}

// 【補足】同じタブへの操作を 1 つずつ順番に実行するためのキュー。前の操作の Promise に then でつなぎ
// （前の失敗は無視）、完了時に自分が最後尾ならマップから削除する。アタッチとデタッチの交錯を防ぐ。
/**
 * @param {number} tabId
 * @param {() => Promise<void>} operation
 */
function runTabOperation(tabId, operation) {
  const previous = tabOperations.get(tabId) || Promise.resolve();
  const pending = previous.catch(() => undefined).then(operation);
  tabOperations.set(tabId, pending);
  return pending.finally(() => {
    if (tabOperations.get(tabId) === pending) tabOperations.delete(tabId);
  });
}

// 【補足】オーバーレイを除去してからデバッガをデタッチする。タブ消失や「既にデタッチ済み」エラーは無視する。
/** @param {number} tabId */
async function detachDebugger(tabId) {
  derivedTabDeadlines.delete(tabId);
  if (!attachedTabs.has(tabId)) return;
  await removeAgentOverlay(tabId);
  await chrome.debugger.detach({ tabId }).catch((error) => {
    if (
      !isMissingTabError(error) &&
      !errorMessage(error).includes('Debugger is not attached')
    )
      throw error;
  });
  attachedTabs.delete(tabId);
}

// 【補足】エージェントカーソルのオーバーレイをタブに導入する。
// Page.addScriptToEvaluateOnNewDocument で今後のページ遷移でも自動注入されるよう登録し、
// Runtime.evaluate で現在のページにも即時注入する。各 await の後に「まだ所有・アタッチ中か」を再確認する。
/**
 * @param {number} tabId
 * @param {ReturnType<typeof newSession>} generation
 */
async function installAgentOverlay(tabId, generation) {
  if (
    !isActiveGeneration(generation) ||
    tabOwners.get(tabId) !== generation ||
    releasingTabs.has(tabId) ||
    !attachedTabs.has(tabId)
  )
    return;
  if (!overlayScriptIds.has(tabId)) {
    try {
      const result = /** @type {{ identifier?: string }} */ (
        await chrome.debugger.sendCommand(
          { tabId },
          'Page.addScriptToEvaluateOnNewDocument',
          { source: AGENT_OVERLAY_BOOTSTRAP },
        )
      );
      if (
        isActiveGeneration(generation) &&
        tabOwners.get(tabId) === generation &&
        !releasingTabs.has(tabId) &&
        attachedTabs.has(tabId) &&
        typeof result?.identifier === 'string'
      )
        overlayScriptIds.set(tabId, result.identifier);
    } catch {
      // Overlay setup is advisory and must not block browser control.
      // オーバーレイの設定は補助的なもので、ブラウザ操作を妨げてはならない。
    }
  }
  if (
    !isActiveGeneration(generation) ||
    tabOwners.get(tabId) !== generation ||
    releasingTabs.has(tabId) ||
    !attachedTabs.has(tabId)
  )
    return;
  try {
    await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      expression: AGENT_OVERLAY_BOOTSTRAP,
    });
  } catch {
    // The current document may be navigating; the new-document script handles it.
    // 現在のドキュメントは遷移中かもしれない。その場合は新規ドキュメント用スクリプトが処理する。
  }
}

// 【補足】Input.dispatchMouseEvent の座標にオーバーレイのカーソルを移動する（押下中は赤表示）。
/**
 * @param {number} tabId
 * @param {Record<string, unknown>} params
 */
async function showAgentCursor(tabId, params) {
  if (!params || typeof params !== 'object') return;
  const x = Number(params.x);
  const y = Number(params.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  const pressed = params.type === 'mousePressed';
  await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
    expression: `globalThis[${JSON.stringify(AGENT_OVERLAY_GLOBAL)}]?.move(${Math.round(x)}, ${Math.round(y)}, ${pressed})`,
  });
}

// 【補足】新規ドキュメント用スクリプトの登録を解除し、現在のページのオーバーレイも destroy() で消す。
/** @param {number} tabId */
async function removeAgentOverlay(tabId) {
  const identifier = overlayScriptIds.get(tabId);
  overlayScriptIds.delete(tabId);
  const operations = [];
  if (identifier !== undefined) {
    operations.push(
      chrome.debugger.sendCommand(
        { tabId },
        'Page.removeScriptToEvaluateOnNewDocument',
        {
          identifier,
        },
      ),
    );
  }
  operations.push(
    chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      expression: `globalThis[${JSON.stringify(AGENT_OVERLAY_GLOBAL)}]?.destroy()`,
    }),
  );
  const owner = tabOwners.get(tabId);
  if (owner)
    for (const operation of operations) trackOperation(owner, operation, tabId);
  await settleWithin(operations, DISCONNECT_DRAIN_MS);
}

// 【補足】chrome.tabs.Tab を SDK 向けのタブ情報（providerTabId, title, url, lastOpened, tabGroup, 派生元タブ ID 等）に変換する。
// 条件付きのスプレッド `...(cond ? {key} : {})` は、条件を満たすときだけプロパティを追加する JS の定番の書き方。
/**
 * @param {chrome.tabs.Tab} tab
 * @param {string | undefined} [tabGroup]
 */
function tabInfo(tab, tabGroup) {
  if (typeof tab.id !== 'number')
    throw bridgeError('STALE_TAB', 'Chrome did not return a tab id');
  const tabId = tab.id;
  return {
    providerTabId: tabId,
    title: clampTabText(tab.title),
    url: clampTabText(tab.url),
    active: tab.active === true,
    windowId: tab.windowId,
    ...(typeof tab.lastAccessed === 'number' &&
    Number.isFinite(tab.lastAccessed)
      ? { lastOpened: new Date(tab.lastAccessed).toISOString() }
      : {}),
    ...(typeof tabGroup === 'string' && tabGroup !== '' ? { tabGroup } : {}),
    ...(derivedTabParents.has(tabId)
      ? { derivedFromProviderTabId: derivedTabParents.get(tabId) }
      : {}),
  };
}

// 【補足】派生タブ検出の時間窓を開く。右ボタン以外のマウス押下・解放、または Enter キー押下のときだけ、
// 今から DERIVED_TAB_WINDOW_MS の間に元タブから開かれたタブを「エージェントの操作で開いたタブ」とみなす。
// 窓が有効なうちに再度操作されたら開始時刻は保ったまま終了時刻を延長する。
/**
 * @param {number} tabId
 * @param {string} method
 * @param {Record<string, unknown> | undefined} params
 */
function armDerivedTabWindow(tabId, method, params) {
  if (params === undefined) return;
  if (method === 'Input.dispatchMouseEvent') {
    const type = params.type;
    if (type !== 'mousePressed' && type !== 'mouseReleased') return;
    if (params.button === 'right') return;
  } else if (method === 'Input.dispatchKeyEvent') {
    const type = params.type;
    if (type !== 'keyDown' && type !== 'rawKeyDown') return;
    if (params.key !== 'Enter') return;
  } else {
    return;
  }
  const now = Date.now();
  const previous = derivedTabDeadlines.get(tabId);
  derivedTabDeadlines.set(tabId, {
    start: previous && previous.end >= now ? previous.start : now,
    end: now + DERIVED_TAB_WINDOW_MS,
  });
}

/**
 * Chrome's UI opener can point to the foreground tab when a background page
 * opens a popup. Navigation's source identifies the page that actually acted.
 *
 * 日本語
 * バックグラウンドのページがポップアップを開いたとき、Chrome の UI 上の opener は前面のタブを指すことがある。
 * ナビゲーションの source（sourceTabId）こそが実際に操作したページを示す。
 * 【補足】chrome.webNavigation.onCreatedNavigationTarget のリスナー。アタッチ中の元タブから時間窓内に
 * 開かれた http(s)/about:blank のタブを、元タブと同じセッションの所有にしてグループ化し、
 * qwenBrowser.derivedTabTracked イベントで通知する。
 */
/** @param {chrome.webNavigation.WebNavigationSourceCallbackDetails} details */
function trackDerivedTab(details) {
  const tabId = details.tabId;
  const openerTabId = details.sourceTabId;
  if (
    nativePort === undefined ||
    !attachedTabs.has(openerTabId) ||
    tabOwners.has(tabId)
  )
    return;
  const generation = tabOwners.get(openerTabId);
  if (!generation || !isActiveGeneration(generation)) return;
  const window = derivedTabDeadlines.get(openerTabId);
  if (
    !window ||
    details.timeStamp > window.end ||
    details.timeStamp < window.start ||
    !supportedUrl(details.url)
  )
    return;
  tabOwners.set(tabId, generation);
  derivedTabParents.set(tabId, openerTabId);
  agentOwnedTabs.add(tabId);
  managedTabs.add(tabId);
  const operation = (async () => {
    await persistState();
    if (!isActiveGeneration(generation)) return;
    const tab = await chrome.tabs.get(tabId);
    if (!isActiveGeneration(generation)) return;
    await groupAgentOwnedTab(tab, generation).catch(() => undefined);
    if (!isActiveGeneration(generation)) return;
    postEvent(tabId, 'qwenBrowser.derivedTabTracked', { openerTabId });
  })();
  void trackOperation(generation, operation, tabId).catch(() => undefined);
}

// 【補足】タブのグループ化をセッションごとに直列化する（同時に複数グループが作られるのを防ぐ）。
/**
 * @param {chrome.tabs.Tab} tab
 * @param {ReturnType<typeof newSession>} generation
 */
function groupAgentOwnedTab(tab, generation) {
  const operation = generation.groupOperation.then(() =>
    ensureAgentOwnedTabGrouped(tab, generation),
  );
  generation.groupOperation = operation.catch(() => undefined);
  return trackOperation(generation, operation, tab.id);
}

// 【補足】エージェント所有タブを、ウィンドウごとに 1 つあるセッション用タブグループ（青、名前はセッション名）に入れる。
// 既存グループへの追加に失敗したら（グループが閉じられた等）新規作成する。各 await 後にセッションが無効になっていれば
// グループ解除して終了する。
/**
 * @param {chrome.tabs.Tab} tab
 * @param {ReturnType<typeof newSession>} generation
 */
async function ensureAgentOwnedTabGrouped(tab, generation) {
  if (
    !isActiveGeneration(generation) ||
    tab.id == null ||
    tab.windowId == null ||
    !agentOwnedTabs.has(tab.id) ||
    releasingTabs.has(tab.id) ||
    tabOwners.get(tab.id) !== generation
  )
    return;
  let groupId = generation.groups.get(tab.windowId);
  if (groupId !== undefined && tab.groupId !== groupId) {
    try {
      await chrome.tabs.group({ tabIds: [tab.id], groupId });
      if (!isActiveGeneration(generation)) {
        await chrome.tabs.ungroup(tab.id).catch(() => undefined);
        return;
      }
    } catch {
      if (!isActiveGeneration(generation)) return;
      if (generation.groups.get(tab.windowId) === groupId)
        generation.groups.delete(tab.windowId);
      groupId = undefined;
    }
  }
  if (groupId === undefined) {
    groupId = await chrome.tabs.group({ tabIds: [tab.id] });
    if (!isActiveGeneration(generation)) {
      await chrome.tabs.ungroup(tab.id).catch(() => undefined);
      return;
    }
    generation.groups.set(tab.windowId, groupId);
  }
  await chrome.tabGroups.update(groupId, {
    title: generation.name,
    color: 'blue',
  });
  if (!isActiveGeneration(generation)) {
    if (generation.groups.get(tab.windowId) === groupId)
      generation.groups.delete(tab.windowId);
    await chrome.tabs.ungroup(tab.id).catch(() => undefined);
    return;
  }
  await persistState();
}

// 【補足】セッション名の変更をすべてのタブグループのタイトルに反映する。更新できないグループは記録から外す。
/** @param {ReturnType<typeof newSession>} generation */
async function updateManagedGroupTitles(generation) {
  for (const [windowId, groupId] of [...generation.groups]) {
    try {
      await chrome.tabGroups.update(groupId, {
        title: generation.name,
        color: 'blue',
      });
      if (!isActiveGeneration(generation)) return;
    } catch {
      if (
        isActiveGeneration(generation) &&
        generation.groups.get(windowId) === groupId
      ) {
        generation.groups.delete(windowId);
      }
    }
  }
}

// 【補足】セッションが閉じられておらず、かつ作成時と同じ接続世代（ネイティブ接続が切れていない）なら true。
/** @param {ReturnType<typeof newSession>} generation */
function isActiveGeneration(generation) {
  return generation.active && generation.generation === connectionGeneration;
}

// 【補足】isActiveGeneration が偽なら「バックエンド切断」エラーを投げる。
/** @param {ReturnType<typeof newSession>} generation */
function assertActiveGeneration(generation) {
  if (!isActiveGeneration(generation)) {
    throw bridgeError('OPERATION_FAILED', 'Browser backend disconnected');
  }
}

// 【補足】操作可能な URL か（http(s) または about:blank）。chrome:// 等の特権ページは対象外。
/** @param {string | undefined} url */
function supportedUrl(url) {
  return discoverableUrl(url) || url === 'about:blank';
}

// 【補足】一覧・履歴に出してよい URL か（http(s) のみ）。
/** @param {string | undefined} url */
function discoverableUrl(url) {
  return typeof url === 'string' && /^https?:\/\//.test(url);
}

// 【補足】params[name] が 0 以上の整数であることを検証して返す（タブ ID 等）。
/**
 * @param {Record<string, unknown>} params
 * @param {string} name
 */
function numberParam(params, name) {
  const value = params[name];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0)
    throw bridgeError('INVALID_ARGUMENT', `Missing ${name}`);
  return value;
}

// 【補足】タイトル/URL を MAX_TAB_TEXT_LENGTH 文字に切り詰める。空なら null。
/** @param {string | undefined} text */
function clampTabText(text) {
  if (!text) return null;
  return text.length > MAX_TAB_TEXT_LENGTH
    ? text.slice(0, MAX_TAB_TEXT_LENGTH)
    : text;
}

// 【補足】任意の例外値からメッセージ文字列を取り出す。
/** @param {unknown} error */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Chrome's tabs and debugger APIs both reject with "No tab with id: N." once
 * a tab is gone; the same wording the SDK classifies as STALE_TAB.
 *
 * 日本語
 * タブが無くなると、Chrome の tabs API も debugger API も "No tab with id: N." で reject する。
 * これは SDK が STALE_TAB に分類するのと同じ文言。
 * @param {unknown} error
 */
function isMissingTabError(error) {
  return /no tab with id/i.test(errorMessage(error));
}

// 【補足】code プロパティ付きの Error を作る。code は SDK 側でエラー種別の判定に使われる（例: STALE_TAB）。
/**
 * @param {string} code
 * @param {string} message
 */
function bridgeError(code, message) {
  const error = /** @type {Error & { code: string }} */ (new Error(message));
  error.code = code;
  return error;
}

// 【補足】例外を応答用の {code, message} に正規化する。code が無ければ OPERATION_FAILED。
// 下の `/** @type {...} キャスト */ (error)` は JSDoc の型キャスト（@type の後ろの文字列は説明文として無視される）。
/** @param {unknown} error */
function normalizeError(error) {
  const value =
    error instanceof Error
      ? /** @type {Error & { code?: unknown }} キャスト */ (error)
      : undefined;
  return {
    code: typeof value?.code === 'string' ? value.code : 'OPERATION_FAILED',
    message:
      typeof value?.message === 'string'
        ? value.message
        : 'Chrome extension operation failed',
  };
}

// 【補足】タブに関する状態をすべての集合・マップから削除する。戻り値は「デバッガがアタッチされていたか」。
/** @param {number} tabId */
function forgetTab(tabId) {
  releasingTabs.delete(tabId);
  tabOwners.delete(tabId);
  const wasAttached = attachedTabs.delete(tabId);
  agentOwnedTabs.delete(tabId);
  managedTabs.delete(tabId);
  overlayScriptIds.delete(tabId);
  derivedTabParents.delete(tabId);
  derivedTabDeadlines.delete(tabId);
  return wasAttached;
}

// 【補足】ここから下はトップレベルでのイベントリスナー登録（MV3 ではワーカー起動時に同期的に登録する必要がある）。
// タブが閉じられたら状態を消し、アタッチ中だったなら所有セッションに qwenBrowser.tabRemoved を通知する。
chrome.tabs.onRemoved.addListener((tabId) => {
  const owner = tabOwners.get(tabId);
  if (forgetTab(tabId))
    postEvent(tabId, 'qwenBrowser.tabRemoved', {}, undefined, owner);
  if (owner && !owner.active) void cleanupSessionTabs(owner);
  void persistState();
});

chrome.webNavigation.onCreatedNavigationTarget.addListener(trackDerivedTab);

chrome.debugger.onDetach.addListener((source, reason) => {
  // onDetach only ever reports the tab's root session; a child target
  // (out-of-process iframe) going away arrives as Target.detachedFromTarget
  // through onEvent instead.
  // onDetach が報告するのはタブのルートセッションだけ。子ターゲット（別プロセスの iframe）が
  // 消えた場合は、代わりに onEvent 経由で Target.detachedFromTarget として届く。
  // 【補足】reason が 'canceled_by_user'（ユーザーがデバッグバナーでキャンセル）なら、エージェントの所有を外し、
  // タブを閉じずに解放する（ユーザーの意思を尊重）。どの理由でも qwenBrowser.detached を通知する。
  if (source.tabId == null) return;
  const owner = tabOwners.get(source.tabId);
  derivedTabDeadlines.delete(source.tabId);
  attachedTabs.delete(source.tabId);
  overlayScriptIds.delete(source.tabId);
  if (reason === 'canceled_by_user') {
    const tabId = source.tabId;
    agentOwnedTabs.delete(tabId);
    derivedTabParents.delete(tabId);
    void persistState().catch(() => undefined);
    if (owner) {
      // A pending retry may still be in close mode; cancellation removes
      // permission to close the page.
      // 保留中の再試行がまだ close モードのままかもしれない。キャンセルされたことで、
      // ページを閉じる許可は失われる。
      clearTimeout(owner.retries.get(tabId));
      owner.retries.delete(tabId);
      void cleanupTab(owner, tabId, 'release').catch(() => undefined);
    }
  }
  postEvent(
    source.tabId,
    'qwenBrowser.detached',
    {
      reason: reason || 'unknown',
    },
    undefined,
    owner,
  );
});

// 【補足】アタッチ中タブの CDP イベントをすべてバックエンドへ転送する。
chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId == null || !attachedTabs.has(source.tabId)) return;
  postEvent(source.tabId, method, params, source.sessionId);
});

// 【補足】状態復元（restoreState）を 1 回だけ実行し、その後ネイティブホストへ接続する。
// 復元に失敗したら記録を消して再接続アラームを設定し、次のアラームで再試行する。
// initial=true（ワーカー起動直後）では、再接続アラームが既に予約されていれば即時接続せずアラームに任せる
// （ワーカー再起動のたびに即再接続してしまうのを防ぐ【推測】）。`||=` は左辺が偽のときだけ代入する演算子。
/** @type {Promise<void> | undefined} */
let stateRestored;
function restoreAndConnect(initial = false) {
  stateRestored ||= restoreState().catch((error) => {
    stateRestored = undefined;
    scheduleReconnect();
    throw error;
  });
  return stateRestored
    .then(async () => {
      if (!initial || !(await chrome.alarms.get(RECONNECT_ALARM)))
        await connectNative();
    })
    .catch(() => undefined);
}
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT_ALARM) void restoreAndConnect();
});
void restoreAndConnect(true);
