/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Side panel host. Probes the local `qwen serve` daemon and either frames its
 * Web Shell (chat + tools) or shows a welcome screen with the exact command to
 * run. The extension has no UI of its own — it's a CDP-tunnel pipe — so the
 * panel just frames the daemon once one is reachable and permits framing.
 *
 * Static asset (no bundler). Constants intentionally duplicate daemon/config.ts
 * (which the bundled service worker uses). The capability model is loaded from
 * sidepanel/capability-status.js via a script tag in sidepanel.html.
 *
 * 日本語
 * サイドパネルのホスト。ローカルの `qwen serve` デーモンを調べ（probe）、その Web Shell（チャット + ツール）を
 * iframe で表示するか、実行すべきコマンドを示すウェルカム画面を表示する。拡張機能自体は独自の UI を持たない
 * （CDP トンネルの土管にすぎない）ので、デーモンに到達でき、かつ iframe 埋め込みが許可されたら、
 * パネルは単にデーモンを表示するだけである。
 *
 * 静的アセット（バンドラを通さない）。定数は意図的に daemon/config.ts（バンドルされるサービスワーカーが使う）と
 * 重複させている。機能モデル（capability model）は sidepanel.html の script タグで
 * sidepanel/capability-status.js から読み込まれる。
 *
 * 【補足】このファイルの役割と処理の流れ:
 *   1. POLL_MS（2 秒）ごとに tick() を実行
 *   2. readConfig() で chrome.storage からデーモン URL とトークンを読む（ループバック以外は拒否）
 *   3. probeState() で /health → /capabilities →（必要なら）/workspace/mcp を GET し、
 *      QwenCapabilityStatus.deriveCapabilityStatus()（src/sidepanel/capability-status.ts をビルドしたもの）で状態を導出
 *   4. shellReady なら showShell() で iframe にデーモンの Web Shell を表示し、postMessage でトークンを渡す
 *      （受け取り側は packages/web-shell/client/config/daemon.ts）。そうでなければ showWelcome() で起動手順を表示
 * 下の行の `global` コメントは ESLint に「これらはブラウザが提供するグローバル変数」と伝える指示。
 */
/* global chrome, document, fetch, AbortController, navigator, setTimeout, clearTimeout, setInterval, URL, QwenCapabilityStatus, console */

// 【補足】既定のデーモン URL、chrome.storage のキー、ポーリング間隔、各 fetch のタイムアウト。
// FRAMED_MISS_LIMIT: 表示中に probe が何回連続失敗したらウェルカム画面に戻すか（一時的な遅延で画面を消さないため）。
// MCP_POLL_EVERY: /workspace/mcp を何 tick に 1 回だけ問い合わせるか。
// SHELL_AUTH_MESSAGE_TYPE: iframe 内の Web Shell へトークンを渡す postMessage の type（web-shell 側と一致必須）。
const DEFAULT_BASE_URL = 'http://127.0.0.1:4170';
const STORAGE_KEY = 'qwen.daemon';
const POLL_MS = 2000;
const PROBE_TIMEOUT_MS = 2000;
const FRAMED_MISS_LIMIT = 2;
const MCP_POLL_EVERY = 5;
const SHELL_AUTH_MESSAGE_TYPE = 'qwen-daemon-auth';

/** The command to start a daemon that allows this extension's own origin. （この拡張機能自身のオリジンを許可してデーモンを起動するコマンド） */
const allowOriginCommand = (extensionId) =>
  `qwen serve --allow-origin chrome-extension://${extensionId}`;

const els = {
  iframe: document.getElementById('ui'),
  welcome: document.getElementById('welcome'),
  title: document.getElementById('welcome-title'),
  desc: document.getElementById('welcome-desc'),
  cmd: document.getElementById('cmd'),
  cmdRow: document.getElementById('cmd-row'),
  copy: document.getElementById('copy'),
  copyLabel: document.getElementById('copy-label'),
  warning: document.getElementById('capability-warning'),
};

/** Whether a URL points at the local loopback interface. （URL がローカルのループバックインターフェースを指しているか） */
// 【補足】IPv6 の hostname は '[::1]' のように角括弧付きで返るので、正規表現で括弧を外してから比較する。
// URL として解釈できない文字列は false（安全側）。
function isLoopback(baseUrl) {
  try {
    const host = new URL(baseUrl).hostname.replace(/^\[|\]$/g, '');
    return host === '127.0.0.1' || host === 'localhost' || host === '::1';
  } catch {
    return false;
  }
}

/** Read daemon base URL + optional bearer token from chrome.storage. （chrome.storage からデーモンのベース URL と任意の Bearer トークンを読む） */
// 【補足】どんな失敗でも例外を投げず、既定 URL・トークン無しの設定を返す（パネルが常に描画できるように）。
async function readConfig() {
  try {
    const stored = await chrome.storage.local.get(STORAGE_KEY);
    const cfg = (stored && stored[STORAGE_KEY]) || {};
    const baseUrl =
      (typeof cfg.baseUrl === 'string' && cfg.baseUrl.trim()) ||
      DEFAULT_BASE_URL;
    // Fail closed: never send the bearer token off-loopback. A tampered stored
    // baseUrl pointing at a remote host would otherwise exfiltrate it on every
    // probe (fetch from this panel isn't constrained by host_permissions).
    //
    // 日本語
    // フェイルクローズ（安全側に倒す）: Bearer トークンをループバック以外へは絶対に送らない。
    // 保存された baseUrl が改ざんされてリモートホストを指していると、probe のたびにトークンが
    // 外部へ流出してしまう（このパネルからの fetch は host_permissions で制限されない）。
    if (!isLoopback(baseUrl)) {
      return { baseUrl: DEFAULT_BASE_URL, token: undefined };
    }
    return {
      baseUrl,
      token: (typeof cfg.token === 'string' && cfg.token.trim()) || undefined,
    };
  } catch {
    return { baseUrl: DEFAULT_BASE_URL, token: undefined };
  }
}

/** GET a daemon endpoint with a short timeout; returns parsed JSON or null. */
// A non-JSON body returns null (not {}) so callers treat it as unreachable
// rather than as a valid-but-empty response.
//
// 日本語
// 短いタイムアウト付きでデーモンのエンドポイントを GET し、解析済み JSON か null を返す。
// JSON でない本文は（{} ではなく）null を返すので、呼び出し側は「有効だが空の応答」ではなく
// 「到達不能」として扱う。
// 【補足】AbortController + setTimeout で PROBE_TIMEOUT_MS 後に fetch を中断する。HTTP エラー・ネットワーク
// エラー・JSON 解析エラーはすべて null に畳み込む。finally でタイマーを必ず解除する。
async function probeJson(url, token) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Probe `/health` then `/capabilities` and reduce to an onboarding state. （`/health`、次に `/capabilities` を調べ、オンボーディング状態に集約する） */
// 【補足】下の 3 つのモジュール変数は probeState() の呼び出しをまたいで保持される状態:
//   mcpProbeCounter … /workspace/mcp を問い合わせる周期のカウンタ
//   cachedMcpSnapshot … 直近に取得した MCP 状態（問い合わせない tick ではこれを再利用）
//   lastProbedBaseUrl … 接続先 URL が変わったらキャッシュを捨てるための記録
// デーモン不達なら 'down'、到達できれば features（機能フラグ一覧）と MCP 状態から状態を導出する。
let mcpProbeCounter = 0;
let cachedMcpSnapshot;
let lastProbedBaseUrl;
async function probeState(baseUrl, token) {
  const { deriveCapabilityStatus } = QwenCapabilityStatus;
  if (baseUrl !== lastProbedBaseUrl) {
    lastProbedBaseUrl = baseUrl;
    mcpProbeCounter = 0;
    cachedMcpSnapshot = undefined;
  }
  const health = await probeJson(`${baseUrl}/health`, token);
  if (!health) {
    mcpProbeCounter = 0;
    cachedMcpSnapshot = undefined;
    return deriveCapabilityStatus(false, []);
  }
  const caps = await probeJson(`${baseUrl}/capabilities`, token);
  const features = Array.isArray(caps?.features) ? caps.features : [];
  let mcpSnapshot;
  if (features.includes('browser_automation_mcp')) {
    // `/workspace/mcp` is a cross-process RPC to the ACP child while a channel
    // is live, so refresh it on a slower cadence than health/capabilities and
    // reuse the last snapshot in between. The banner content changes rarely and
    // need not contend with an in-flight generation on every 2s tick.
    //
    // 日本語
    // チャネルが生きている間、`/workspace/mcp` は ACP 子プロセスへのプロセス間 RPC になるので、
    // health/capabilities より遅い周期で更新し、その間は直前のスナップショットを再利用する。
    // バナーの内容はめったに変わらないので、2 秒ごとの tick のたびに実行中の応答生成と競合させる必要はない。
    if (mcpProbeCounter % MCP_POLL_EVERY === 0) {
      const fresh = await probeJson(`${baseUrl}/workspace/mcp`, token);
      // A transient failure after a successful probe keeps the previous
      // snapshot instead of pinning automation-unavailable for
      // MCP_POLL_EVERY ticks.
      //
      // 日本語
      // 一度成功した後の一時的な失敗では前回のスナップショットを保持し、MCP_POLL_EVERY tick の間
      // 「automation-unavailable（自動化不可）」に固定されてしまうのを避ける。
      if (fresh !== null || !cachedMcpSnapshot) cachedMcpSnapshot = fresh;
    }
    mcpProbeCounter += 1;
    mcpSnapshot = cachedMcpSnapshot;
  } else {
    mcpProbeCounter = 0;
    cachedMcpSnapshot = undefined;
  }
  return deriveCapabilityStatus(true, features, mcpSnapshot, baseUrl);
}

/** Render the welcome screen for a non-ready state. （未準備状態のときにウェルカム画面を描画する） */
// 【補足】iframe の src を外して非表示にし、状態に応じた見出し・説明文と起動コマンドを表示する。
// 'down' はデーモン未起動、それ以外（'needs-allow-origin'）は --allow-origin 付きでの再起動が必要な状態。
function showWelcome(status, command) {
  framedUrl = null;
  els.iframe.removeAttribute('src');
  els.iframe.classList.add('hidden');
  els.warning.classList.add('hidden');
  els.welcome.classList.remove('hidden');
  els.cmd.textContent = command;
  if (status.state === 'down') {
    els.title.textContent = 'Start qwen serve';
    els.desc.textContent =
      'No local qwen serve daemon is reachable. Run this in a terminal and ' +
      'leave it running, then this panel connects automatically. Set ' +
      'QWEN_CDP_MCP_COMMAND as well to enable browser automation tools.';
  } else {
    els.title.textContent = 'Allow this extension';
    els.desc.textContent =
      'qwen serve is running but is not allowed to load its UI here. Restart ' +
      'it with the flag below (it names this extension), then this panel ' +
      'connects automatically. Set QWEN_CDP_MCP_COMMAND as well to enable ' +
      'browser automation tools.';
  }
}

// 【補足】framedUrl: 現在 iframe に表示中のデーモン URL（未表示なら null）。
// framedMisses: 表示中に連続して probe が失敗した回数。
// postShellAuth(): iframe 内の Web Shell にトークンを postMessage で渡す。第 2 引数に宛先オリジンを
// 指定しているので、iframe が別オリジンに遷移していればブラウザが配送せずトークンは漏れない。
let framedUrl = null;
let framedMisses = 0;
function postShellAuth(baseUrl, token) {
  const win = els.iframe.contentWindow;
  if (!win) return;
  win.postMessage(
    { type: SHELL_AUTH_MESSAGE_TYPE, token: token || null },
    new URL(baseUrl).origin,
  );
}

/** Swap to the Web Shell iframe; only (re)assigns src when the URL changes. （Web Shell の iframe 表示に切り替える。src は URL が変わったときだけ（再）設定する） */
// 【補足】src を毎回代入すると iframe が再読み込みされ会話が消えるため、URL 不変なら認証メッセージの再送だけ行う。
// onload でも送るのは、iframe の読み込み完了前に送ったメッセージが失われるため。
function showShell(baseUrl, token, status) {
  framedMisses = 0;
  els.welcome.classList.add('hidden');
  els.iframe.onload = () => postShellAuth(baseUrl, token);
  if (framedUrl !== baseUrl) {
    framedUrl = baseUrl;
    els.iframe.src = baseUrl;
  } else {
    postShellAuth(baseUrl, token);
  }
  els.iframe.classList.remove('hidden');
  const warning = status.warning || '';
  if (els.warning.textContent !== warning) els.warning.textContent = warning;
  els.warning.classList.toggle('hidden', !warning);
}

/**
 * One probe → render. Keep probing after framing so a stopped daemon falls
 * back to the welcome screen instead of exposing Chrome's localhost error page.
 *
 * 日本語
 * 1 回の probe → 描画。iframe 表示後も probe を続けることで、デーモンが停止したときに
 * Chrome の localhost エラーページを見せず、ウェルカム画面へ戻せるようにする。
 *
 * 【補足】表示中（framedUrl あり）の失敗は FRAMED_MISS_LIMIT 回まで無視し、それを超えたらウェルカム画面へ戻す。
 * 予期しない例外も同様に扱い、最後に内部エラーである旨の説明文に差し替える。
 */
let ticking = false;
async function tick() {
  // Reentrancy guard: probeState can run three sequential fetches (up to ~6s),
  // but setInterval fires every 2s. Overlapping ticks would each bump framedMisses,
  // burning the FRAMED_MISS_LIMIT tolerance at ~2× and flashing the welcome
  // screen (clearing the user's in-flight chat) while the daemon is just slow.
  //
  // 日本語
  // 再入防止: probeState は最大 3 回の fetch を順に実行し得る（最長約 6 秒）が、setInterval は 2 秒ごとに発火する。
  // tick が重なるとそれぞれが framedMisses を加算し、FRAMED_MISS_LIMIT の許容回数を約 2 倍の速さで使い切って、
  // デーモンが遅いだけなのにウェルカム画面を出してしまう（ユーザーの進行中のチャットが消える）。
  if (ticking) return;
  ticking = true;
  try {
    const { baseUrl, token } = await readConfig();
    const status = await probeState(baseUrl, token);
    if (status.shellReady) {
      showShell(baseUrl, token, status);
    } else {
      if (framedUrl && framedMisses < FRAMED_MISS_LIMIT) {
        framedMisses += 1;
        return;
      }
      framedMisses = 0;
      showWelcome(status, allowOriginCommand(chrome.runtime.id));
    }
  } catch (err) {
    console.error('sidepanel probe failed:', err);
    if (framedUrl && framedMisses < FRAMED_MISS_LIMIT) {
      framedMisses += 1;
      return;
    }
    framedMisses = 0;
    showWelcome(
      { state: 'down', shellReady: false, warning: null },
      allowOriginCommand(chrome.runtime.id),
    );
    els.desc.textContent =
      'The side panel hit an internal error. Reload the panel or ' +
      'reinstall the extension if this persists.';
  } finally {
    ticking = false;
  }
}

let copyResetTimer = null;
/** Copy the command and flash a check-mark confirmation on the footer button. （コマンドをコピーし、フッターのボタンにチェックマークの確認表示を一瞬出す） */
// 【補足】1.6 秒後に表示を元に戻す。連打されたら前のタイマーを clearTimeout してから張り直す。
async function copyCommand() {
  try {
    await navigator.clipboard.writeText(els.cmd.textContent || '');
    els.copy.classList.add('copied');
    els.copyLabel.textContent = 'Copied';
  } catch {
    // Clipboard write can be blocked; the command stays selectable as fallback.
    // クリップボードへの書き込みはブロックされ得る。その場合もコマンドは選択可能なのでそれが代替手段になる。
    els.copyLabel.textContent = 'Copy failed';
  }
  clearTimeout(copyResetTimer);
  copyResetTimer = setTimeout(() => {
    els.copy.classList.remove('copied');
    els.copyLabel.textContent = 'Copy command';
  }, 1600);
}

// Both the footer button and the command row itself copy; the row is a
// keyboard-reachable button (Enter/Space) for parity with a mouse click.
// フッターのボタンとコマンド行自体の両方でコピーできる。コマンド行はキーボードでも操作できるボタン
// （Enter/Space）で、マウスクリックと同等に使える。
els.copy.addEventListener('click', copyCommand);
els.cmdRow.addEventListener('click', copyCommand);
els.cmdRow.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    copyCommand();
  }
});

// Fill the command synchronously so first paint isn't an empty prompt — the id
// is available immediately; tick() then keeps title/desc/command per probe.
// 最初の描画が空のプロンプトにならないよう、コマンドを同期的に埋めておく（拡張 ID はすぐ取得できる）。
// その後は tick() が probe ごとに見出し・説明・コマンドを更新する。
// 【補足】起動直後に 1 回 tick() し、以降 POLL_MS ごとに定期実行する。
els.cmd.textContent = allowOriginCommand(chrome.runtime.id);

tick();
setInterval(tick, POLL_MS);
