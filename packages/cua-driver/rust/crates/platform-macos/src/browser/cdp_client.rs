//! Legacy-compatible CDP client for Electron and other Chromium apps.
//! HTTP discovery stays compatible with the page tool; WebSocket calls use
//! cua-driver-core's shared event-aware `CdpConnection` transport.
//!
//! Electron などの Chromium アプリで使う、従来と互換性のある CDP クライアント。
//! HTTP による検出は page ツールとの互換性を保つ。WebSocket 呼び出しには、
//! イベントを扱える cua-driver-core 共通の `CdpConnection` を使う。

use cua_driver_core::browser::cdp_ws::CdpConnection;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Mutex as AsyncMutex;

// 【補足】このファイルの役割: Chrome DevTools Protocol（CDP）でブラウザーや Electron アプリの
// ページに JS 実行・文字入力を行うクライアント。CDP はデバッグポート（例: 9222）で待ち受ける
// HTTP（ターゲット一覧 `/json`）と WebSocket（JSON-RPC 風のコマンド送受信）から成る。
// - CdpClient: 毎回新しい接続を張る単発用。electron_js.rs（Electron の V8 インスペクター経由の JS 実行）と
//   src/tools/page.rs（PID からポート検出 find_port_for_pid）が使う。
// - CdpSessionCache: ポートごとに接続を使い回す。src/tools/mod.rs の ToolState.cdp_sessions として保持され、
//   src/tools/page.rs が evaluate / insert_text / dispatch_keystrokes を呼ぶ。Chrome の
//   「リモートデバッグを許可しますか？」確認が接続のたびに出るのを避けるのが目的。
// - 実際の WebSocket 送受信は cua-driver-core の CdpConnection に任せている。

// 【補足】フィールドを持たないユニット構造体。関連関数（Java の static メソッド相当）の置き場。
pub struct CdpClient;

impl CdpClient {
    /// Returns true if a CDP endpoint is listening on `port`.
    ///
    /// `port` で CDP のエンドポイントが待ち受けていれば true を返す。
    ///
    /// 【注意: 実装との差異】find_port_for_pid の説明はこれを「単なる TCP 接続確認」と呼ぶが、実装は
    /// `/json` への HTTP GET が往復できたかを見ている。ただし応答本文が CDP の JSON かは検証しないので、
    /// 接続後すぐ閉じるポートでも空の本文で成功扱いになり得る点は説明どおり。
    pub async fn is_available(port: u16) -> bool {
        http_get_json(port).await.is_ok()
    }

    /// Scan the given ports and return the first one that has a "page" target.
    ///
    /// 指定されたポートを順に調べ、"page" 種別のターゲット（タブなど）を持つ最初のポートを返す。
    ///
    /// 【補足】`/json` は `[{"type":"page","url":...,"webSocketDebuggerUrl":...}, ...]` の配列を返す。
    /// type には page のほか service_worker や background_page などがあり、JS を実行したい相手は page。
    pub async fn find_page_target(ports: &[u16]) -> Option<u16> {
        for &port in ports {
            if let Ok(json) = http_get_json(port).await {
                if let Ok(arr) = serde_json::from_str::<serde_json::Value>(&json) {
                    if let Some(list) = arr.as_array() {
                        let has_page = list
                            .iter()
                            .any(|t| t.get("type").and_then(|v| v.as_str()) == Some("page"));
                        if has_page {
                            return Some(port);
                        }
                    }
                }
            }
        }
        None
    }

    /// Find a live CDP endpoint already listening on one of `pid`'s open TCP
    /// ports (e.g. because the app was launched with a debugging port).
    /// Unlike `find_page_target`, this doesn't guess at a fixed port list —
    /// it only sees ports the process itself opened. Callers that need to
    /// *activate* an inspector that isn't already listening (e.g. Electron's
    /// SIGUSR1 trick) do that themselves before falling back to this.
    ///
    /// Reuses `find_page_target`'s validation (parses the `/json` body and
    /// requires an actual "page" target) rather than the bare TCP-connect
    /// check `is_available` does — a port that merely accepts a connection
    /// and closes it (any number of unrelated local services do this) would
    /// otherwise pass as "available" with an empty, non-CDP response.
    ///
    /// Note: this specifically requires the classic `/json` HTTP discovery
    /// to work, so it won't find a port only reachable via the browser-level
    /// `devtools/browser` endpoint (see `CdpSession::connect`) — callers that
    /// already know the port (e.g. the user enabled `chrome://inspect`
    /// manually) don't need this lookup at all.
    ///
    /// `pid` のプロセスが開いている TCP ポートのうち、すでに待ち受け中の CDP エンドポイントを探す
    /// （例: デバッグポート付きでアプリが起動された場合）。`find_page_target` と違い、決め打ちの
    /// ポート一覧を推測せず、そのプロセス自身が開いたポートだけを見る。まだ待ち受けていない
    /// インスペクターを「有効化」する必要がある呼び出し元（Electron の SIGUSR1 の手法など）は、
    /// この関数にフォールバックする前に自分でそれを行う。
    ///
    /// `is_available` のような単なる TCP 接続確認ではなく、`find_page_target` の検証（`/json` 本文を
    /// 解析し、実際の "page" ターゲットを要求する）を再利用する。接続を受け付けてすぐ閉じるだけの
    /// ポート（無関係なローカルサービスの多くがそうする）が、空で CDP でない応答なのに
    /// 「利用可能」と判定されてしまうのを防ぐため。
    ///
    /// 注意: 従来の `/json` HTTP 検出が動くことが前提なので、ブラウザーレベルの
    /// `devtools/browser` エンドポイント経由でしか届かないポート（`CdpSession::connect` 参照）は
    /// 見つけられない。ポートを既に知っている呼び出し元（利用者が `chrome://inspect` を手動で
    /// 有効にした場合など）は、この探索自体が不要である。
    ///
    /// 【補足】src/tools/page.rs がポート未指定のときに PID からポートを割り出すために呼ぶ。
    pub async fn find_port_for_pid(pid: i32) -> Option<u16> {
        let ports = listening_ports(pid).await;
        Self::find_page_target(&ports).await
    }

    /// Evaluate JavaScript via CDP Runtime.evaluate on the first page target.
    /// Always opens a fresh connection — used only by the Electron inspector
    /// path (SIGUSR1-activated V8 inspector), which doesn't show the
    /// "Allow remote debugging?" confirmation the Chrome-toggle path does,
    /// so there's no reason to route it through `CdpSessionCache`.
    ///
    /// CDP の Runtime.evaluate を使い、最初のページターゲットで JavaScript を評価する。
    /// 常に新しい接続を開く。これを使うのは Electron のインスペクター経路（SIGUSR1 で有効化した
    /// V8 インスペクター）だけで、Chrome のトグル経路のような「リモートデバッグを許可しますか？」
    /// 確認は出ないため、`CdpSessionCache` を通す理由がない。
    pub async fn evaluate(javascript: &str, port: u16) -> anyhow::Result<String> {
        let mut session = CdpSession::connect(port, None).await?;
        do_evaluate(&mut session, javascript).await
    }
}

/// Caches one open `CdpSession` per port across calls, instead of opening a
/// fresh WebSocket connection every time.
///
/// This exists because Chrome's own "allow remote debugging" toggle
/// (`chrome://inspect/#remote-debugging`, the only way to reach a user's
/// real/default profile — see `resolve_cdp_port` in `tools/page.rs`) pops up
/// a live "Allow remote debugging?" confirmation on every *new* WebSocket
/// connection to the browser endpoint — confirmed by testing live,
/// repeatedly, against a real Chrome session: three separate
/// `insert_text`/`type_keystrokes` calls, each opening its own connection,
/// each got its own popup. Reusing one already-approved connection across
/// calls (re-attaching to a different tab on it via `Target.getTargets` +
/// `Target.attachToTarget` when needed, never opening a new socket) avoids
/// re-triggering that popup for anything but the very first call after a
/// fresh Chrome launch.
///
/// 呼び出しのたびに WebSocket 接続を開き直さず、ポートごと
/// に接続済みの `CdpSession` を一つキャッシュする。
///
/// 【補足】構造の読み方: 外側の AsyncMutex は表（HashMap）全体の排他、値の
/// `Arc<AsyncMutex<CdpSession>>` は「複数タスクで共有できる参照カウント付きポインター（Arc）」越しに
/// セッション単位でロックする形。Java でいえば `Map<Integer, SharedLockedSession>` に近い。
/// 1 つの接続上でターゲット切り替え（ensure_target）とコマンド送信を混在させないよう、
/// セッション操作は必ずその Mutex を取ってから行う。
pub struct CdpSessionCache {
    sessions: AsyncMutex<HashMap<u16, Arc<AsyncMutex<CdpSession>>>>,
}

impl CdpSessionCache {
    pub fn new() -> Self {
        Self {
            sessions: AsyncMutex::new(HashMap::new()),
        }
    }

    // 【補足】キャッシュ済みの接続があればそれを返し、なければ新規接続して登録する。
    // 表のロックを握ったまま接続するので、同じポートへの同時接続が二重に張られることはない。
    async fn get_or_connect(
        &self,
        port: u16,
        target_url_contains: Option<&str>,
    ) -> anyhow::Result<Arc<AsyncMutex<CdpSession>>> {
        let mut map = self.sessions.lock().await;
        if let Some(existing) = map.get(&port) {
            return Ok(existing.clone());
        }
        let session = CdpSession::connect(port, target_url_contains).await?;
        let arc = Arc::new(AsyncMutex::new(session));
        map.insert(port, arc.clone());
        Ok(arc)
    }

    // 【補足】壊れた（切断済みなどの）接続をキャッシュから外す。次の get_or_connect で張り直される。
    async fn evict(&self, port: u16) {
        self.sessions.lock().await.remove(&port);
    }

    /// Evaluate JavaScript against the unique page target selected by
    /// `target_url_contains`, reusing the cached browser connection. This
    /// avoids re-triggering Chrome's "Allow remote debugging?" confirmation
    /// for every targeted page action.
    ///
    /// `target_url_contains` で選ばれる一意のページターゲットで、キャッシュ済みのブラウザー接続を
    /// 再利用して JavaScript を評価する。ページ操作のたびに Chrome の「リモートデバッグを
    /// 許可しますか？」確認が出るのを避けられる。
    ///
    /// 【補足】再試行の範囲に注意: ensure_target（タブの選択）が失敗したときだけ接続を張り直して
    /// やり直す。JS の評価自体（do_evaluate）が失敗した場合は再実行しない。JS は副作用を持ち得る
    /// （ボタンを押す等）ため、二重実行を避ける設計（テスト targeted_evaluate_does_not_replay_after_disconnect）。
    /// insert_text / dispatch_keystrokes は入力全体を 1 回だけ再試行する点が異なる。
    pub async fn evaluate(
        &self,
        javascript: &str,
        port: u16,
        target_url_contains: Option<&str>,
    ) -> anyhow::Result<String> {
        let arc = self.get_or_connect(port, target_url_contains).await?;
        {
            let mut session = arc.lock().await;
            if session
                .ensure_target(port, target_url_contains)
                .await
                .is_ok()
            {
                return do_evaluate(&mut session, javascript).await;
            }
        }

        self.evict(port).await;
        let arc = self.get_or_connect(port, target_url_contains).await?;
        let mut session = arc.lock().await;
        session.ensure_target(port, target_url_contains).await?;
        do_evaluate(&mut session, javascript).await
    }

    /// Insert `text` at whatever currently holds DOM focus, via CDP's native
    /// `Input.insertText` — a single call, no synthesized keydown/char/keyup
    /// sequence. Chrome's renderer handles this the same way it handles an
    /// IME composition commit, which most rich-text editors (having to
    /// support CJK/IME input regardless) already treat as real input — so
    /// it lands more durably than a JS-level DOM write, at a fraction of the
    /// cost of `dispatch_keystrokes`. It does skip actual key events though,
    /// so page-level keydown/keyup handlers never fire; reach for
    /// `dispatch_keystrokes` instead if an editor's own keyboard shortcuts or
    /// per-keystroke validation need to see real keys.
    ///
    /// Caller must already have focused the target element.
    /// `target_url_contains`, when given, picks the page target whose URL
    /// contains this substring instead of just whichever tab is currently
    /// attached — a browser with more than one tab open has no other way to
    /// know which one the caller means (CDP target ids have no relation to
    /// a window_id).
    ///
    /// 現在 DOM のフォーカスを持つ対象に、CDP ネイティブの `Input.insertText` を
    /// 使って `text` を挿入する。呼び出しは1回で、keydown、char、keyup は合成しない。
    /// Chrome のレンダラーはこれを IME の変換確定と同様に扱い、日中韓の文字入力や IME に対応する
    /// リッチテキストエディターの大半も通常の入力として扱う。そのため JavaScript で DOM に
    /// 書き込むよりも入力が残りやすく、`dispatch_keystrokes` より負荷も小さい。ただし
    /// キーイベントを省くため、ページの keydown・keyup ハンドラーは呼ばれない。エディターの
    /// ショートカットやキーごとの検証に実際のキーイベントが必要なら `dispatch_keystrokes` を使う。
    ///
    /// 呼び出し元は先に対象の要素へフォーカスを移しておく。`target_url_contains` を
    /// 指定すれば、現在アタッチ先になっているタブではなく、指定した部分文字列を URL に
    /// 含むページを選ぶ。複数のタブがある場合、CDP のターゲット ID と window_id は
    /// 対応していないため、ほかに呼び出し元が意図したタブを判別する方法はない。
    pub async fn insert_text(
        &self,
        text: &str,
        port: u16,
        target_url_contains: Option<&str>,
    ) -> anyhow::Result<()> {
        let arc = self.get_or_connect(port, target_url_contains).await?;
        let first_attempt = {
            let mut session = arc.lock().await;
            match session.ensure_target(port, target_url_contains).await {
                Ok(()) => do_insert_text(&mut session, text).await,
                Err(e) => Err(e),
            }
        };
        if first_attempt.is_ok() {
            return first_attempt;
        }

        // Stale/closed connection — evict and retry once against a fresh
        // session, so a dead cache entry self-heals instead of wedging
        // every future call.
        // 古い接続や切断済みの接続はキャッシュから除き、新しいセッションで一度だけ再試行する。
        // 使えなくなったエントリーが残って以後のすべての呼び出しが失敗するのを防ぐ。
        self.evict(port).await;
        let arc = self.get_or_connect(port, target_url_contains).await?;
        let mut session = arc.lock().await;
        session.ensure_target(port, target_url_contains).await?;
        do_insert_text(&mut session, text).await
    }

    /// Type `text` into whatever currently holds DOM focus, via per-character
    /// `Input.dispatchKeyEvent` (keyDown -> char -> keyUp). The `char`
    /// event's `text` field is what actually inserts the character;
    /// bracketing it with keyDown/keyUp gives the page's own keydown/keyup
    /// listeners a real event to see.
    ///
    /// This exists because rich-text editors (React/Draft.js-style
    /// contenteditable) reconcile their own state and can silently discard a
    /// one-shot DOM write (`execCommand`, `innerText =`) on the next render —
    /// a per-character keystroke stream is what those editors' own input
    /// pipeline actually observes as durable.
    ///
    /// Caller must already have focused the target element (e.g. via a prior
    /// click) — this dispatches to whatever element currently has focus, the
    /// same as a hardware keyboard would. `target_url_contains` — see
    /// `insert_text`.
    ///
    /// React や Draft.js 系の contenteditable なリッチテキストエディターは自前で
    /// 状態を照合するため、`execCommand` や `innerText =` による一度きりの
    /// DOM 書き込みを次の描画で黙って破棄することがある。一文字ずつキー入力を
    /// 送れば、エディターの入力処理自体がそれを受け取り、結果が保持される。
    ///
    /// あらかじめクリックするなどして、呼び出し元が対象要素にフォーカスを
    /// 移しておく。実際のキーボードと同じく、入力はその時点でフォーカスを
    /// 持つ要素に届く。`target_url_contains` については `insert_text` を参照。
    pub async fn dispatch_keystrokes(
        &self,
        text: &str,
        port: u16,
        target_url_contains: Option<&str>,
    ) -> anyhow::Result<()> {
        let arc = self.get_or_connect(port, target_url_contains).await?;
        let first_attempt = {
            let mut session = arc.lock().await;
            match session.ensure_target(port, target_url_contains).await {
                Ok(()) => do_dispatch_keystrokes(&mut session, text).await,
                Err(e) => Err(e),
            }
        };
        if first_attempt.is_ok() {
            return first_attempt;
        }

        // 【補足】insert_text と同じく、古い接続を捨てて新しいセッションで一度だけ再試行する。
        self.evict(port).await;
        let arc = self.get_or_connect(port, target_url_contains).await?;
        let mut session = arc.lock().await;
        session.ensure_target(port, target_url_contains).await?;
        do_dispatch_keystrokes(&mut session, text).await
    }
}

impl Default for CdpSessionCache {
    fn default() -> Self {
        Self::new()
    }
}

// 【補足】Runtime.evaluate を送る。returnByValue=true で結果をオブジェクト参照ではなく値（JSON）で受け取り、
// awaitPromise=true で JS が Promise を返した場合は解決まで待つ。10 秒でタイムアウト。
// `??` は「タイムアウトの Result」と「CDP 呼び出しの Result」の 2 段を順に `?` で展開している。
async fn do_evaluate(session: &mut CdpSession, javascript: &str) -> anyhow::Result<String> {
    let obj = tokio::time::timeout(
        Duration::from_secs(10),
        session.call(
            "Runtime.evaluate",
            serde_json::json!({
                "expression": javascript,
                "returnByValue": true,
                "awaitPromise": true
            }),
        ),
    )
    .await
    .map_err(|_| anyhow::anyhow!("CDP evaluate timed out after 10s"))??;

    parse_cdp_result(&obj)
}

// 【補足】Input.insertText を 1 回送るだけ。結果の中身は使わない。
async fn do_insert_text(session: &mut CdpSession, text: &str) -> anyhow::Result<()> {
    tokio::time::timeout(
        Duration::from_secs(10),
        session.call("Input.insertText", serde_json::json!({ "text": text })),
    )
    .await
    .map_err(|_| anyhow::anyhow!("CDP insertText timed out after 10s"))??;
    Ok(())
}

// 【補足】1 文字ごとに keyDown → char → keyUp の 3 イベントを送り、文字間に 15ms 待つ。
// 全体で 30 秒を超えたらタイムアウト（長い文章だと 1 文字 ~数十 ms × 文字数かかるため上限を広めにしている）。
// `text.chars()` は Unicode のスカラー値単位なので、日本語も 1 文字ずつ送られる。
async fn do_dispatch_keystrokes(session: &mut CdpSession, text: &str) -> anyhow::Result<()> {
    tokio::time::timeout(Duration::from_secs(30), async {
        for ch in text.chars() {
            let key = ch.to_string();
            for event_type in ["keyDown", "char", "keyUp"] {
                // Only the `char` event carries `text`/`unmodifiedText` —
                // that's what actually inserts the character. Chrome
                // treats a non-empty `text` on `keyDown` as ALSO
                // producing input, so setting it on both double-types
                // every character (confirmed: "hello" -> "hheelllloo").
                // `text` と `unmodifiedText` を載せるのは `char` イベントだけで、これが文字を挿入する。
                // Chrome は `keyDown` に空でない `text` がある場合も入力を生成するため、両方のイベントに
                // 設定すると全文字が二重に入力される。「hello」が「hheelllloo」になることを確認済み。
                let mut params = serde_json::json!({
                    "type": event_type,
                    "key": key,
                });
                if event_type == "char" {
                    params["text"] = serde_json::json!(key);
                    params["unmodifiedText"] = serde_json::json!(key);
                }
                session.call("Input.dispatchKeyEvent", params).await?;
            }
            // Small gap between characters — a real keyboard doesn't emit
            // 36 events in the same tick, and some editors' autosave /
            // hashtag-parsing debounce keys off discrete keystrokes.
            // 文字と文字の間に短い間隔を置く。実際のキーボードは一度に36個の
            // イベントを送らず、一部のエディターは自動保存やハッシュタグ解析の
            // 実行タイミングを個々のキー入力に基づいて調整する。
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        Ok(())
    })
    .await
    .map_err(|_| anyhow::anyhow!("CDP keystroke dispatch timed out after 30s"))?
}

/// An open CDP connection scoped to one page target, plus whatever session
/// routing that required.
///
/// Two ways to reach a page:
/// - **Classic** — the target's own `webSocketDebuggerUrl` from `/json`.
///   Every message goes straight to that page; no session id needed. This is
///   what a normal `--remote-debugging-port` launch gives you.
/// - **Browser-attached** — connect to the browser-level
///   `ws://host:port/devtools/browser` endpoint instead, `Target.getTargets`
///   to find a page, then `Target.attachToTarget{flatten:true}` to obtain a
///   `sessionId` that has to ride along on every subsequent message. This is
///   the path for a CDP port that doesn't serve `/json` at all — observed
///   with newer Chrome's in-browser "allow remote debugging" toggle for an
///   already-running profile, which opens the browser endpoint without the
///   classic HTTP discovery endpoints. Re-attaching to a *different* target
///   on this same connection (via `ensure_target`) is what lets
///   `CdpSessionCache` switch tabs without opening a new socket.
///
/// 一つのページターゲットに対応する接続済みの CDP 接続と、
/// それに必要なセッションの振り分け情報。
///
/// ページへの到達方法は 2 つある。
/// - **従来型（Classic）**: `/json` に載っているターゲット自身の `webSocketDebuggerUrl` に接続する。
///   すべてのメッセージがそのページに直接届くので、セッション ID は不要。通常の
///   `--remote-debugging-port` 付き起動で得られるのはこちら。
/// - **ブラウザーアタッチ型（Browser-attached）**: ブラウザーレベルの
///   `ws://host:port/devtools/browser` に接続し、`Target.getTargets` でページを探してから
///   `Target.attachToTarget{flatten:true}` で `sessionId` を得る。以後のすべてのメッセージにこの
///   sessionId を付ける必要がある。`/json` をまったく提供しない CDP ポート向けの経路で、
///   起動中のプロファイルに対して新しい Chrome のブラウザー内「リモートデバッグを許可」トグルを
///   使った場合に観測された（従来の HTTP 検出エンドポイントなしでブラウザーエンドポイントだけが開く）。
///   同じ接続のまま別のターゲットに再アタッチできる（`ensure_target`）ことが、
///   `CdpSessionCache` が新しいソケットを開かずにタブを切り替えられる理由である。
struct CdpSession {
    connection: Arc<CdpConnection>,
    // 【補足】Some ならブラウザーアタッチ型（全コマンドにこの ID を付ける）、None なら従来型。
    session_id: Option<String>,
    /// URL of whichever target we're currently attached to/connected to —
    /// used by `ensure_target` to decide whether a re-attach is needed.
    ///
    /// 現在アタッチまたは接続しているターゲットの URL。
    /// `ensure_target` が再アタッチの要否を判断するために使う。
    current_target_url: Option<String>,
}

impl CdpSession {
    // 【補足】まず従来型（`/json` で WebSocket URL を得て直接接続）を試し、`/json` での検出に
    // 失敗したらブラウザーアタッチ型にフォールバックする。両方失敗した場合は両方の理由をエラーに含める。
    async fn connect(port: u16, target_url_contains: Option<&str>) -> anyhow::Result<Self> {
        match ws_url_for_page_target(port, target_url_contains).await {
            Ok((ws_url, target_url)) => {
                let connection = Arc::new(
                    CdpConnection::connect(&ws_url)
                        .await
                        .map_err(|e| anyhow::anyhow!("WebSocket connect failed: {e}"))?,
                );
                Ok(Self {
                    connection,
                    session_id: None,
                    current_target_url: Some(target_url),
                })
            }
            Err(page_discovery_err) => {
                Self::connect_via_browser_endpoint(port, target_url_contains, page_discovery_err)
                    .await
            }
        }
    }

    // 【補足】ブラウザーレベルのエンドポイントに接続し、attach_to_target() でページにアタッチする。
    async fn connect_via_browser_endpoint(
        port: u16,
        target_url_contains: Option<&str>,
        page_discovery_err: anyhow::Error,
    ) -> anyhow::Result<Self> {
        let browser_ws_url = format!("ws://127.0.0.1:{port}/devtools/browser"); // ブラウザー全体の WS
        let connection = Arc::new(CdpConnection::connect(&browser_ws_url).await.map_err(|e| {
            anyhow::anyhow!(
                "No /json page discovery on port {port} ({page_discovery_err}), and \
                 connecting to the browser-level endpoint also failed: {e}"
            )
        })?);
        let mut session = Self {
            connection,
            session_id: None,
            current_target_url: None,
        };
        session.attach_to_target(port, target_url_contains).await?;
        Ok(session)
    }

    /// Make sure we're attached to the tab `target_url_contains` selects
    /// (or, with no hint, whatever we're already attached to — anything is
    /// fine). Re-attaching on an already-open browser-endpoint connection
    /// via `Target.getTargets`/`Target.attachToTarget` does NOT reopen the
    /// socket, so it doesn't re-trigger Chrome's confirmation popup —
    /// that's the whole reason this exists instead of always reconnecting.
    ///
    /// `target_url_contains` が選ぶタブにアタッチしていることを保証する（ヒントがなければ、
    /// 今アタッチしているもので何でもよい）。既に開いているブラウザーエンドポイント接続上で
    /// `Target.getTargets`/`Target.attachToTarget` によって再アタッチしてもソケットは開き直さないので、
    /// Chrome の確認ポップアップは再び出ない。毎回再接続せずにこの関数がある理由はそれに尽きる。
    async fn ensure_target(
        &mut self,
        port: u16,
        target_url_contains: Option<&str>,
    ) -> anyhow::Result<()> {
        if self.session_id.is_some() {
            // Flattened browser-endpoint mode: always re-resolve + reattach
            // on the SAME connection (Target.getTargets/attachToTarget,
            // never a new socket, so it's cheap and doesn't reprompt).
            // フラット化したブラウザーエンドポイント方式: 同じ接続上で毎回ターゲットを解決し直して
            // 再アタッチする（新しいソケットは開かないので軽く、確認も再表示されない）。
            //
            // Deliberately does NOT skip this when `current_target_url`
            // already matches the hint — a brand-new tab can carry the
            // exact same URL as a tab that was just closed (e.g. reopening
            // the same compose page), and the cache has no way to tell
            // "same URL" apart from "same still-alive target" without
            // asking Chrome. Confirmed live: skipping this on a URL-only
            // match kept sending Input.insertText into a closed target's
            // dead session — no error, text just never appeared anywhere.
            // `current_target_url` がヒントに一致しても、この処理を意図的に省略しない。
            // 例えば同じ作成画面を開き直すと、閉じたタブと新しいタブが同じ URL になり得る。
            // Chrome に確認しない限り、キャッシュでは同じ URL と同じ生存中のターゲットを区別できない。
            // 実機では URL の一致だけで処理を飛ばすと、閉じたターゲットの古いセッションへ
            // Input.insertText を送り続けた。エラーは出ず、どこにもテキストが現れなかった。
            self.attach_to_target(port, target_url_contains).await
        } else {
            // Classic mode is tied to one page's own websocket URL — there's
            // no in-place retarget, but this mode never shows the popup
            // (it's the dedicated-automation-profile route), so a full
            // reconnect here is cheap and harmless.
            // 従来型は 1 ページ専用の WebSocket URL に結び付いており、その場での切り替えはできない。
            // ただしこの方式は確認ポップアップを出さない（自動化専用プロファイルの経路）ので、
            // ここで丸ごと再接続しても軽く、害もない。
            // 【補足】`*self = ...` は自分自身を新しい値で置き換える（古い接続はドロップされて閉じる）。
            *self = Self::connect(port, target_url_contains).await?;
            Ok(())
        }
    }

    // 【補足】ブラウザーアタッチ型の再アタッチ手順:
    // 1. Target.getTargets で全ターゲットを取得し、type=page だけに絞る。
    // 2. pick_target() でヒントに一致する一意のページを選ぶ（一致 0 件/複数件ならエラー）。
    // 3. Target.attachToTarget（flatten:true = 同じ WebSocket 上で sessionId により多重化）で新しい sessionId を得る。
    // 4. sessionId と現在の URL を更新する。以後の call() はこの sessionId 付きで送られる。
    async fn attach_to_target(
        &mut self,
        port: u16,
        target_url_contains: Option<&str>,
    ) -> anyhow::Result<()> {
        let targets = self
            .call("Target.getTargets", serde_json::json!({}))
            .await?;
        let infos = targets["targetInfos"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let pages: Vec<&serde_json::Value> = infos
            .iter()
            .filter(|t| t.get("type").and_then(|v| v.as_str()) == Some("page"))
            .collect();
        let target = pick_target(&pages, target_url_contains).ok_or_else(|| {
            anyhow::anyhow!("Target.getTargets returned no page target on port {port}")
        })?;
        let target_id = target
            .get("targetId")
            .and_then(|v| v.as_str())
            .ok_or_else(|| anyhow::anyhow!("Target.getTargets entry missing targetId"))?
            .to_owned();
        let target_url = target
            .get("url")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_owned();

        let attach = self
            .call(
                "Target.attachToTarget",
                serde_json::json!({ "targetId": target_id, "flatten": true }),
            )
            .await?;
        let session_id = attach["sessionId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("Target.attachToTarget did not return a sessionId"))?
            .to_owned();
        self.session_id = Some(session_id);
        self.current_target_url = Some(target_url);
        Ok(())
    }

    /// Send one command through the shared event-aware CDP demultiplexer.
    ///
    /// イベントを扱える共通の CDP 振り分け処理を通してコマンドを1件送る。
    async fn call(
        &mut self,
        method: &str,
        params: serde_json::Value,
    ) -> anyhow::Result<serde_json::Value> {
        self.connection
            .call(self.session_id.as_deref(), method, params)
            .await
    }
}

/// Resolve the websocket debugger URL (and the target's own URL) for the
/// page target `target_url_contains` selects, via the classic `/json` HTTP
/// discovery. Errors (not just returns None) so `CdpSession::connect` can
/// report exactly why the classic path failed if the browser-endpoint
/// fallback also fails.
///
/// 従来の `/json` HTTP 検出を使い、`target_url_contains` が選ぶページターゲットの WebSocket
/// デバッガー URL（とターゲット自身の URL）を求める。None を返すのではなくエラーにするのは、
/// ブラウザーエンドポイントへのフォールバックも失敗したときに、`CdpSession::connect` が従来経路の
/// 失敗理由を正確に報告できるようにするため。
async fn ws_url_for_page_target(
    port: u16,
    target_url_contains: Option<&str>,
) -> anyhow::Result<(String, String)> {
    let json = http_get_json(port).await?;
    let targets: serde_json::Value =
        serde_json::from_str(&json).map_err(|e| anyhow::anyhow!("CDP /json parse error: {e}"))?;

    let pages: Vec<&serde_json::Value> = targets
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter(|t| t.get("type").and_then(|v| v.as_str()) == Some("page"))
                .collect()
        })
        .unwrap_or_default();

    let target = pick_target(&pages, target_url_contains)
        .ok_or_else(|| anyhow::anyhow!("No page target found on port {port}"))?;
    let ws_url = target
        .get("webSocketDebuggerUrl")
        .and_then(|v| v.as_str())
        .ok_or_else(|| {
            anyhow::anyhow!("No page target with webSocketDebuggerUrl found on port {port}")
        })?
        .to_owned();
    let target_url = target
        .get("url")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_owned();
    Ok((ws_url, target_url))
}

/// Pick the unique page target whose `url` contains `hint`
/// (case-insensitive), or the first page when no hint is given. Explicit
/// hints fail closed when zero or multiple pages match. Shared by both
/// discovery paths (classic `/json` and
/// `Target.getTargets`) since a browser with more than one tab open is
/// otherwise picked non-deterministically — CDP target ids carry no
/// relationship to the caller's `window_id`.
///
/// `url` に `hint` を含むページを大文字小文字を区別せずに探し、一意ならそれを選ぶ。
/// ヒントがなければ先頭のページを使う。明示的なヒントに0件または複数件が合うときは拒否する。
/// 従来の `/json` と `Target.getTargets` の両方の検出経路で使う。CDP のターゲット ID と
/// 呼び出し元の `window_id` は対応せず、複数タブでこれを行わないと選択が不定になるため。
fn pick_target<'a>(
    pages: &[&'a serde_json::Value],
    hint: Option<&str>,
) -> Option<&'a serde_json::Value> {
    match hint {
        None => pages.first().copied(),
        Some(hint) => {
            let hint_lower = hint.to_ascii_lowercase();
            let mut matches = pages.iter().copied().filter(|target| {
                target
                    .get("url")
                    .and_then(|value| value.as_str())
                    .is_some_and(|url| url.to_ascii_lowercase().contains(&hint_lower))
            });
            let target = matches.next()?;
            if matches.next().is_some() {
                return None;
            }
            Some(target)
        }
    }
}

// 【補足】単体テスト。pick_target() の選択規則と、偽の CDP サーバー（ローカルの TCP/WebSocket）を立てて
// CdpSessionCache の接続再利用・非再実行を検証する。実ブラウザーは不要。
#[cfg(test)]
mod tests {
    use super::{pick_target, CdpSessionCache};
    use futures_util::{SinkExt, StreamExt};
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio_tungstenite::{accept_async, tungstenite::Message};

    // 【補足】URL だけが異なる 2 つのページを返すテスト用データ。
    fn pages() -> Vec<serde_json::Value> {
        vec![
            serde_json::json!({ "type": "page", "url": "app://fixture/#window-a" }), // ページ A
            serde_json::json!({ "type": "page", "url": "app://fixture/#window-b" }), // ページ B
        ]
    }

    // 【補足】ヒントが 1 件だけに一致すればそれを選ぶ（大文字小文字は区別しない）。
    #[test]
    fn explicit_target_hint_selects_one_page() {
        let pages = pages();
        let refs = pages.iter().collect::<Vec<_>>();
        assert_eq!(
            pick_target(&refs, Some("#WINDOW-B")).and_then(|target| target["url"].as_str()),
            Some("app://fixture/#window-b") // B が選ばれる
        );
    }

    // 【補足】ヒントがどれにも一致しなければ None。先頭ページに勝手にフォールバックしない
    // （別タブに入力・JS 実行してしまう事故を防ぐ）。
    #[test]
    fn explicit_target_hint_never_falls_back() {
        let pages = pages();
        let refs = pages.iter().collect::<Vec<_>>();
        assert!(pick_target(&refs, Some("#missing")).is_none());
    }

    // 【補足】ヒントが複数ページに一致する（曖昧な）場合も None（fail closed = 安全側に倒して拒否）。
    #[test]
    fn ambiguous_target_hint_fails_closed() {
        let pages = pages();
        let refs = pages.iter().collect::<Vec<_>>();
        assert!(pick_target(&refs, Some("app://fixture/")).is_none()); // A と B の両方に一致
    }

    // 【補足】ヒント省略時は従来どおり先頭ページを選ぶ（後方互換）。
    #[test]
    fn omitted_target_hint_keeps_legacy_first_page_behavior() {
        let pages = pages();
        let refs = pages.iter().collect::<Vec<_>>();
        assert_eq!(
            pick_target(&refs, None).and_then(|target| target["url"].as_str()),
            Some("app://fixture/#window-a") // 先頭の A
        );
    }

    // 【補足】接続再利用の検証。偽サーバーは
    // 1) 最初の TCP 接続（`/json` の HTTP GET）に 404 を返して従来型を失敗させ、
    // 2) 次の接続を WebSocket として受け、ブラウザーアタッチ型のコマンドに応答する。
    // evaluate を 2 回呼んでも TCP 接続数が 2（HTTP 1 回 + WebSocket 1 回）のままであること、
    // つまり 2 回目は同じ WebSocket を使い回し（再アタッチのみ）、Chrome の確認ポップアップを
    // 再度出さない作りであることを確かめる。
    #[tokio::test]
    async fn targeted_evaluate_reuses_browser_websocket() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let accepted = Arc::new(AtomicUsize::new(0));
        let accepted_by_server = accepted.clone();

        let server = tokio::spawn(async move {
            let (mut probe, _) = listener.accept().await.unwrap();
            accepted_by_server.fetch_add(1, Ordering::SeqCst);
            let mut request = [0u8; 1024];
            let _ = probe.read(&mut request).await.unwrap();
            probe
                .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n")
                .await
                .unwrap();

            let (socket, _) = listener.accept().await.unwrap();
            accepted_by_server.fetch_add(1, Ordering::SeqCst);
            let mut websocket = accept_async(socket).await.unwrap();
            let mut attached = 0;
            let mut evaluated = 0;

            while evaluated < 2 {
                let message = websocket.next().await.unwrap().unwrap();
                let Message::Text(text) = message else {
                    continue;
                };
                let request: serde_json::Value = serde_json::from_str(&text).unwrap();
                let id = request["id"].as_u64().unwrap();
                let method = request["method"].as_str().unwrap();
                let response = match method {
                    "Target.getTargets" => serde_json::json!({
                        "id": id,
                        "result": {
                            "targetInfos": [{
                                "targetId": "page-a",
                                "type": "page",
                                "url": "app://fixture/#window-a" // 唯一のページ
                            }]
                        }
                    }),
                    "Target.attachToTarget" => {
                        attached += 1;
                        serde_json::json!({
                            "id": id,
                            "result": { "sessionId": format!("session-{attached}") }
                        })
                    }
                    "Runtime.evaluate" => {
                        evaluated += 1;
                        serde_json::json!({
                            "id": id,
                            "sessionId": request["sessionId"],
                            "result": { "result": { "value": format!("value-{evaluated}") } }
                        })
                    }
                    other => panic!("unexpected method {other}"),
                };
                websocket
                    .send(Message::Text(response.to_string().into()))
                    .await
                    .unwrap();
            }
        });

        let cache = CdpSessionCache::new();
        assert_eq!(
            cache.evaluate("1", port, Some("#window-a")).await.unwrap(),
            "value-1"
        );
        assert_eq!(
            cache.evaluate("2", port, Some("#window-a")).await.unwrap(),
            "value-2"
        );
        server.await.unwrap();
        assert_eq!(accepted.load(Ordering::SeqCst), 2);
    }

    // 【補足】副作用のある JS を二重実行しないことの検証。偽サーバーは Runtime.evaluate を受け取った
    // 時点で応答せずに WebSocket を閉じる。evaluate はエラーで返り、その後 250ms 以内に
    // 再接続（＝同じ JS の再送）が来ないこと（接続数が 2 のまま）を確かめる。
    #[tokio::test]
    async fn targeted_evaluate_does_not_replay_after_disconnect() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let accepted = Arc::new(AtomicUsize::new(0));
        let accepted_by_server = accepted.clone();

        let server = tokio::spawn(async move {
            let (mut probe, _) = listener.accept().await.unwrap();
            accepted_by_server.fetch_add(1, Ordering::SeqCst);
            let mut request = [0u8; 1024];
            let _ = probe.read(&mut request).await.unwrap();
            probe
                .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n")
                .await
                .unwrap();

            let (socket, _) = listener.accept().await.unwrap();
            accepted_by_server.fetch_add(1, Ordering::SeqCst);
            let mut websocket = accept_async(socket).await.unwrap();

            loop {
                let message = websocket.next().await.unwrap().unwrap();
                let Message::Text(text) = message else {
                    continue;
                };
                let request: serde_json::Value = serde_json::from_str(&text).unwrap();
                let id = request["id"].as_u64().unwrap();
                let method = request["method"].as_str().unwrap();
                let response = match method {
                    "Target.getTargets" => serde_json::json!({
                        "id": id,
                        "result": {
                            "targetInfos": [{
                                "targetId": "page-a",
                                "type": "page",
                                "url": "app://fixture/#window-a" // 唯一のページ
                            }]
                        }
                    }),
                    "Target.attachToTarget" => serde_json::json!({
                        "id": id,
                        "result": { "sessionId": "session-a" }
                    }),
                    "Runtime.evaluate" => break,
                    other => panic!("unexpected method {other}"),
                };
                websocket
                    .send(Message::Text(response.to_string().into()))
                    .await
                    .unwrap();
            }
            websocket.close(None).await.unwrap();

            if let Ok(Ok((mut retry, _))) =
                tokio::time::timeout(Duration::from_millis(250), listener.accept()).await
            {
                accepted_by_server.fetch_add(1, Ordering::SeqCst);
                let _ = retry.read(&mut request).await.unwrap();
            }
        });

        let cache = CdpSessionCache::new();
        assert!(cache
            .evaluate("sideEffect()", port, Some("#window-a"))
            .await
            .is_err());
        server.await.unwrap();
        assert_eq!(accepted.load(Ordering::SeqCst), 2);
    }
}

// 【補足】Runtime.evaluate の応答を文字列に変換する。
// - "error" があれば CDP エラーとして失敗。
// - result.value があれば: 文字列はそのまま、null は "null"、それ以外（数値・オブジェクト等）は JSON 文字列。
// - value がなく description があればそれ（例: 値で返せない DOM ノードや例外の説明）。
// - どちらもなければ "undefined"（JS が何も返さなかった場合）。
fn parse_cdp_result(obj: &serde_json::Value) -> anyhow::Result<String> {
    if let Some(err) = obj.get("error") {
        let msg = err
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown error");
        anyhow::bail!("CDP error: {msg}");
    }
    let result = &obj["result"];
    if let Some(v) = result.get("value") {
        return Ok(match v {
            serde_json::Value::String(s) => s.clone(),
            serde_json::Value::Null => "null".to_owned(),
            other => other.to_string(),
        });
    }
    if let Some(desc) = result.get("description").and_then(|v| v.as_str()) {
        return Ok(desc.to_owned());
    }
    Ok("undefined".to_owned())
}

/// Return TCP listening ports for a process via `lsof`.
///
/// `lsof` を使い、プロセスが待ち受けている TCP ポートを返す。
///
/// 【補足】`-Fn` は「機械可読形式で名前（n）フィールドだけ出す」、`-P` はポート番号を
/// サービス名（http 等）に変換しない指定。lsof がなければ／失敗すれば空の Vec を返す。
/// `pub(super)` は親モジュール（browser）内だけに公開する可視性（electron_js.rs が使う）。
pub(super) async fn listening_ports(pid: i32) -> Vec<u16> {
    let out = tokio::process::Command::new("lsof")
        .args([
            // `-a` ANDs the selection criteria together — without it, lsof
            // ORs `-p` with `-iTCP -sTCP:LISTEN`, returning every listening
            // port on the whole system in addition to this pid's fds.
            // `-a` は選択条件を AND で結ぶ。これがないと lsof は `-p` と `-iTCP -sTCP:LISTEN` を OR で
            // 扱い、この PID のファイル記述子に加えてシステム全体の待ち受けポートをすべて返してしまう。
            "-a",
            "-p",
            &pid.to_string(),
            "-iTCP",
            "-sTCP:LISTEN",
            "-Fn",
            "-P",
        ])
        .output()
        .await;

    let Ok(out) = out else { return vec![] };
    let text = String::from_utf8_lossy(&out.stdout);

    let mut ports = Vec::new();
    for line in text.lines() {
        // Lines starting with 'n' contain the address e.g. n*:9222 or n127.0.0.1:9222
        // 'n' で始まる行にアドレスが入っている（例: n*:9222 や n127.0.0.1:9222）。最後の ':' の後ろがポート番号。
        let trimmed = line.trim();
        if !trimmed.starts_with('n') {
            continue;
        }
        if let Some(colon_pos) = trimmed.rfind(':') {
            let port_str = &trimmed[colon_pos + 1..];
            if let Ok(p) = port_str.parse::<u16>() {
                ports.push(p);
            }
        }
    }
    ports
}

// 【補足】`127.0.0.1:{port}/json` に素の TCP で HTTP/1.1 GET を送り、本文を文字列で返す小さな自前クライアント。
// HTTP ライブラリを使わず、Content-Length 基準で読み終えるのは下記コメントの Chrome の挙動のため。
async fn http_get_json(port: u16) -> anyhow::Result<String> {
    // The whole round-trip is timeout-guarded as one unit, not just the
    // connect — see the read loop below for why a bare `read_to_end` isn't
    // safe here.
    // 接続だけでなく往復処理全体に一つのタイムアウトを設ける。
    // 単に `read_to_end` を使うと安全に終了できない理由は下の読み取りループを参照。
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut stream = tokio::net::TcpStream::connect(format!("127.0.0.1:{port}"))
            .await
            .map_err(|e| anyhow::anyhow!("TCP connect error: {e}"))?;

        let req =
            format!("GET /json HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
        stream.write_all(req.as_bytes()).await?;

        // Chrome's CDP HTTP server ignores our `Connection: close` request
        // and keeps the socket open, replying with `Content-Length` instead
        // — so `read_to_end` (which waits for the peer to close, i.e. EOF)
        // hangs forever. Read incrementally until the header block is
        // complete, parse `Content-Length`, then read exactly that many
        // body bytes.
        // Chrome の CDP HTTP サーバーは要求の `Connection: close` を無視し、
        // ソケットを閉じず `Content-Length` を付けて応答する。相手の切断、つまり EOF を
        // 待つ `read_to_end` はいつまでも戻らない。そのためヘッダー全体が届くまで
        // 少しずつ読み、`Content-Length` を解析して本文を指定バイト数だけ読む。
        let mut buf = Vec::new();
        let header_end = loop {
            let mut chunk = [0u8; 4096];
            let n = stream.read(&mut chunk).await?;
            if n == 0 {
                anyhow::bail!("connection closed before HTTP headers completed");
            }
            buf.extend_from_slice(&chunk[..n]);
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
        };

        let headers = String::from_utf8_lossy(&buf[..header_end]);
        let content_length: usize = headers
            .lines()
            .find_map(|l| {
                let (name, value) = l.split_once(':')?;
                name.trim()
                    .eq_ignore_ascii_case("content-length")
                    .then(|| value.trim().parse().unwrap_or(0))
            })
            .unwrap_or(0);

        let mut body = buf[header_end..].to_vec();
        while body.len() < content_length {
            let mut chunk = [0u8; 4096];
            let n = stream.read(&mut chunk).await?;
            if n == 0 {
                break;
            }
            body.extend_from_slice(&chunk[..n]);
        }
        if content_length > 0 && body.len() > content_length {
            body.truncate(content_length);
        }
        Ok(String::from_utf8_lossy(&body).to_string())
    })
    .await
    .map_err(|_| anyhow::anyhow!("HTTP request to CDP port {port} timed out after 5s"))?
}
