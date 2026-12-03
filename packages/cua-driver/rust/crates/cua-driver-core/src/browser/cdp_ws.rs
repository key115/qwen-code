//! Pooled CDP browser-endpoint WebSocket client.
//!
//! v2 demultiplexer: a dedicated reader task owns the receive half of
//! each connection and routes frames by `id` to per-call oneshot
//! channels, while unsolicited events fan out to [`CdpConnection::subscribe`]
//! subscribers in arrival order. This replaces v1's hold-the-socket
//! serialization and is what makes `Target.*` auto-attach (OOPIF child
//! sessions) usable: events emitted before a command's reply are
//! guaranteed to be queued on a subscriber created before the call by
//! the time that call returns.
//!
//! Only loopback `ws://` URLs are accepted: the endpoint is a local
//! browser the platform adapter proved we own, never a remote service.
//!
//! ブラウザーの CDP エンドポイントに接続する、接続プール付きの WebSocket クライアント。
//!
//! v2 の受信処理では、接続ごとに専用の読み取りタスクが受信側を所有する。
//! 応答フレームは `id` に基づいて各呼び出しのワンショットチャネルに渡し、
//! コマンドへの応答ではないイベントは [`CdpConnection::subscribe`] の購読者へ到着順に
//! 配信する。v1 のようにソケットを占有して順々に使う方式を改め、`Target.*` の
//! 自動アタッチ（OOPIF の子セッション）に対応した。呼び出し前に購読を始めておけば、
//! コマンドの応答より先に送られたイベントは、その呼び出しが戻るまでに購読者のキューに入る。
//!
//! 受け入れるのはループバックの `ws://` URL だけ。接続先はプラットフォームアダプターが
//! 所有者を確認したローカルのブラウザーであり、リモートサービスは対象外。

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::Duration;

use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot, Mutex};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

// 【補足】このファイルの役割: ブラウザー（Chromium）の DevTools エンドポイントへ WebSocket で
// 接続し、CDP（Chrome DevTools Protocol）のコマンド送信・応答受信・イベント購読を行う低レベル層。
// CDP は JSON-RPC 風のプロトコルで、送信 {id, method, params} に対し同じ id の応答が返り、
// それとは別に id を持たない「イベント」（{method, params}）が非同期に流れてくる。
// - CdpConnection: 1 本の WebSocket 接続。call() でコマンド、subscribe() でイベント購読。
// - CdpPool: URL ごとに接続を使い回すプール。既存プロファイル接続の「世代（generation）」管理も担う。
// - 主な利用元: browser/engine.rs（CdpPool::new()、call()/subscribe()）、browser/download.rs、
//   browser/tools.rs（ダイアログ状態）、cdp.rs（グローバルなプール）。
// 非同期ランタイムは tokio（Java の ExecutorService + CompletableFuture に近い役割）。

// 【補足】tokio-tungstenite が返す WebSocket ストリーム型の別名（長い型名を短くするため）。
type WsStream = WebSocketStream<MaybeTlsStream<TcpStream>>;

// 【補足】1 コマンドの応答待ち上限（20 秒）と、WebSocket 接続確立の上限（10 秒）。
const CALL_TIMEOUT: Duration = Duration::from_secs(20);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

/// Validate that `url` is a plain-`ws` loopback WebSocket URL.
/// Anything else — `wss`, remote hosts, hostnames that merely *resolve*
/// to loopback — is rejected; the endpoint contract is a literal
/// loopback address handed over by the platform adapter.
///
/// `url` がループバック宛ての平文 `ws` WebSocket URL であることを確認する。`wss`、
/// リモートホスト、名前解決の結果がループバックになるだけのホスト名は拒否する。
/// エンドポイントには、プラットフォームアダプターが渡すループバックアドレスのリテラルが必要。
pub fn validate_loopback_ws_url(url: &str) -> Result<(), String> {
    let rest = url
        .strip_prefix("ws://")
        .ok_or_else(|| format!("endpoint URL must use the ws:// scheme: {url}"))?;
    // 【補足】"ws://" を除いた残りから最初の "/" までを authority（host:port）として取り出す。
    let authority = rest.split('/').next().unwrap_or("");
    let host = if let Some(bracketed) = authority.strip_prefix('[') {
        // [::1]:9222 form.
        // [::1]:9222 の形式。
        bracketed.split(']').next().unwrap_or("")
    } else {
        authority.rsplit_once(':').map_or(authority, |(h, _)| h)
    };
    // 【補足】完全一致の比較なので "127.0.0.1.evil.test" のような偽装ホストは通らない。
    // なお "localhost" は文字列として許可しており、DNS 解決は行わない。
    match host {
        "127.0.0.1" | "::1" | "localhost" => Ok(()),
        other => Err(format!("endpoint host {other:?} is not loopback: {url}")),
    }
}

/// An unsolicited CDP event as delivered by the browser endpoint.
///
/// ブラウザーのエンドポイントから自発的に送信された CDP イベント。
#[derive(Debug, Clone)]
pub struct CdpEvent {
    pub method: String,
    /// The (parent) session the event is scoped to under flattened
    /// sessions, when present.
    ///
    /// セッションを平坦化したときに、このイベントが
    /// 属する親セッション。存在するときだけ設定する。
    pub session_id: Option<String>,
    pub params: Value,
}

/// Bounded state for one page-owned JavaScript dialog. Message text and URLs
/// are deliberately not retained.
///
/// ページが所有する一つの JavaScript ダイアログのために保持する
/// 限定的な状態。メッセージのテキストや URL は意図的に保持しない。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CdpDialogState {
    pub generation: u64,
    pub kind: String,
    pub session_id: String,
}

/// What the reader routed back for one in-flight call.
///
/// 処理中の一つの呼び出しに対し、読み取りタスクが返した内容。
enum CallOutcome {
    Result(Value),
    Error { code: Option<i64>, message: String },
}

/// State shared between the caller side and the reader task.
///
/// 呼び出し側と読み取りタスクの共有状態。
// 【補足】各フィールドの役割:
// - pending: 送信済みで応答待ちの呼び出し（id → 応答を渡す oneshot 送信口）
// - subscribers: subscribe() で登録されたイベント受信者の一覧
// - session_targets: ダイアログ監視用セッション ID → ターゲット ID の対応表
// - dialogs: ターゲットごとの開いている JavaScript ダイアログの状態
// - next_dialog_generation: ダイアログ状態に振る通し番号（古い状態の誤消去を防ぐ）
// - closed: ソケットが閉じたかどうか
// StdMutex（std::sync::Mutex）は await を跨がない短い排他にだけ使っている。
struct Demux {
    pending: StdMutex<HashMap<u64, oneshot::Sender<CallOutcome>>>,
    subscribers: StdMutex<Vec<mpsc::UnboundedSender<CdpEvent>>>,
    session_targets: StdMutex<HashMap<String, String>>,
    dialogs: StdMutex<HashMap<String, CdpDialogState>>,
    next_dialog_generation: AtomicU64,
    closed: AtomicBool,
}

impl Demux {
    fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        // Dropping the senders wakes every pending caller with a recv
        // error, which `call` reports as a closed socket.
        // 送信側が破棄されると、待機中のすべての呼び出しが受信エラーで
        // 起きる。`call` はこれをソケット切断として報告する。
        self.pending.lock().unwrap().clear();
        self.subscribers.lock().unwrap().clear();
        self.session_targets.lock().unwrap().clear();
        self.dialogs.lock().unwrap().clear();
    }
}

/// The reader task: routes replies by id, fans events out to
/// subscribers, and fails everything on socket close.
///
/// 読み取りタスク。応答を ID ごとに振り分け、イベントを購読者全員に
/// 配信し、ソケットが閉じたら待機中のすべての呼び出しを失敗させる。
async fn read_loop(mut read: SplitStream<WsStream>, demux: Arc<Demux>) {
    loop {
        let frame = match read.next().await {
            Some(Ok(frame)) => frame,
            Some(Err(_)) | None => break,
        };
        let text = match frame {
            Message::Text(t) => t,
            Message::Close(_) => break,
            _ => continue,
        };
        let v: Value = match serde_json::from_str(&text) {
            Ok(v) => v,
            Err(_) => continue,
        };
        // 【補足】"id" があればコマンドへの応答、"method" があればイベント、と振り分ける。
        if let Some(id) = v.get("id").and_then(Value::as_u64) {
            let Some(tx) = demux.pending.lock().unwrap().remove(&id) else {
                continue; // reply to a timed-out or unknown call
                          // タイムアウト済み、または不明な呼び出しへの応答。
            };
            let outcome = match v.get("error") {
                Some(err) => CallOutcome::Error {
                    code: err.get("code").and_then(Value::as_i64),
                    message: err
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("unknown CDP error")
                        .to_owned(),
                },
                None => CallOutcome::Result(v.get("result").cloned().unwrap_or(Value::Null)),
            };
            let _ = tx.send(outcome);
        } else if let Some(method) = v.get("method").and_then(Value::as_str) {
            let event = CdpEvent {
                method: method.to_owned(),
                session_id: v
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                params: v.get("params").cloned().unwrap_or(Value::Null),
            };
            // 【補足】ダイアログの開閉イベントだけは購読者への配信とは別にここで記録する。
            // ダイアログが開いているとページ操作がブロックされるため、tools.rs が
            // dialog_state() で状態を参照して対処する。メッセージ本文や URL は保存しない。
            if let Some(session_id) = event.session_id.as_deref() {
                let target_id = demux
                    .session_targets
                    .lock()
                    .unwrap()
                    .get(session_id)
                    .cloned();
                match event.method.as_str() {
                    "Page.javascriptDialogOpening" => {
                        let kind = match event.params.get("type").and_then(Value::as_str) {
                            Some("alert") => "alert",
                            Some("confirm") => "confirm",
                            Some("prompt") => "prompt",
                            Some("beforeunload") => "beforeunload",
                            _ => "other",
                        };
                        let generation =
                            demux.next_dialog_generation.fetch_add(1, Ordering::Relaxed);
                        if let Some(target_id) = target_id {
                            demux.dialogs.lock().unwrap().insert(
                                target_id,
                                CdpDialogState {
                                    generation,
                                    kind: kind.to_owned(),
                                    session_id: session_id.to_owned(),
                                },
                            );
                        }
                    }
                    "Page.javascriptDialogClosed" => {
                        if let Some(target_id) = target_id {
                            demux.dialogs.lock().unwrap().remove(&target_id);
                        }
                    }
                    _ => {}
                }
            }
            // 【補足】全購読者に配信し、送信に失敗した（受信側が破棄済みの）購読者は一覧から除く。
            demux
                .subscribers
                .lock()
                .unwrap()
                .retain(|s| s.send(event.clone()).is_ok());
        }
    }
    demux.close();
}

/// A single browser-endpoint connection.
///
/// ブラウザーのエンドポイントとの1本の接続。
// 【補足】writer は送信側で、複数タスクから同時に call() されても 1 フレームずつ送れるよう
// 非同期 Mutex で保護する。受信側は read_loop タスクが専有する。
pub struct CdpConnection {
    writer: Mutex<SplitSink<WsStream, Message>>,
    demux: Arc<Demux>,
    next_id: AtomicU64,
    reader: tokio::task::JoinHandle<()>,
}

// 【補足】接続が破棄されたら読み取りタスクを停止し、待機中の呼び出しをすべて失敗させる
// （Drop は Java の close() を自動で呼ぶようなもの）。
impl Drop for CdpConnection {
    fn drop(&mut self) {
        self.reader.abort();
        self.demux.close();
    }
}

impl CdpConnection {
    // 【補足】ループバック URL を検証してから接続し、受信用の read_loop タスクを起動する。
    // `??` は「タイムアウトのエラー」と「接続自体のエラー」の二重の Result をそれぞれ展開している。
    pub async fn connect(ws_url: &str) -> anyhow::Result<Self> {
        validate_loopback_ws_url(ws_url).map_err(|e| anyhow::anyhow!(e))?;
        let (ws, _resp) =
            tokio::time::timeout(CONNECT_TIMEOUT, tokio_tungstenite::connect_async(ws_url))
                .await
                .map_err(|_| anyhow::anyhow!("CDP connect to {ws_url} timed out"))??;
        let (write, read) = ws.split();
        let demux = Arc::new(Demux {
            pending: StdMutex::new(HashMap::new()),
            subscribers: StdMutex::new(Vec::new()),
            session_targets: StdMutex::new(HashMap::new()),
            dialogs: StdMutex::new(HashMap::new()),
            next_dialog_generation: AtomicU64::new(1),
            closed: AtomicBool::new(false),
        });
        let reader = tokio::spawn(read_loop(read, demux.clone()));
        Ok(Self {
            writer: Mutex::new(write),
            demux,
            next_id: AtomicU64::new(1),
            reader,
        })
    }

    /// Whether the reader observed the socket close. A closed connection
    /// never recovers; the pool redials.
    ///
    /// 読み取りタスクがソケット切断を検出したかどうか。
    /// 閉じた接続は復旧せず、プールが接続し直す。
    pub fn is_closed(&self) -> bool {
        self.demux.closed.load(Ordering::SeqCst)
    }

    /// Subscribe to unsolicited CDP events. Delivery is in socket
    /// arrival order, and any event the endpoint emitted before a
    /// command's reply is already queued here by the time [`Self::call`]
    /// for that command returns — callers can drain with `try_recv`
    /// deterministically (the Target.setAutoAttach pattern).
    ///
    /// 自発的に送られる CDP イベントを購読する。ソケットでの到着順に配信し、
    /// エンドポイントがコマンドの応答前に送ったイベントは、そのコマンドの [`Self::call`] が
    /// 戻る時点でキューに入っている。呼び出し元は `try_recv` を使い、結果が
    /// タイミングに左右されることなく受け取れる（Target.setAutoAttach のパターン）。
    pub fn subscribe(&self) -> mpsc::UnboundedReceiver<CdpEvent> {
        let (tx, rx) = mpsc::unbounded_channel();
        self.demux.subscribers.lock().unwrap().push(tx);
        rx
    }

    /// Associate the one Page-enabled dialog session with its exact target.
    /// Later calls may use fresh attachment sessions, but dialog events keep
    /// arriving on this bounded, persistent event session.
    ///
    /// Page を有効にしたダイアログ用セッションを、対応する正確なターゲットに
    /// 関連付ける。後続の呼び出しには新しいアタッチ用セッションを使えるが、
    /// ダイアログのイベントは引き続きこの用途を絞った永続セッションに届く。
    pub fn register_dialog_session(&self, session_id: &str, target_id: &str) {
        let mut sessions = self.demux.session_targets.lock().unwrap();
        sessions.retain(|_, mapped_target| mapped_target != target_id);
        sessions.insert(session_id.to_owned(), target_id.to_owned());
    }

    // 【補足】登録済みの対応がこのターゲットのものである場合に限り解除する
    // （別ターゲットへ付け替え済みの登録を誤って消さないため）。
    pub fn unregister_dialog_session(&self, session_id: &str, target_id: &str) {
        let mut sessions = self.demux.session_targets.lock().unwrap();
        if sessions.get(session_id).map(String::as_str) == Some(target_id) {
            sessions.remove(session_id);
        }
    }

    pub fn has_dialog_session(&self, target_id: &str) -> bool {
        self.demux
            .session_targets
            .lock()
            .unwrap()
            .values()
            .any(|mapped_target| mapped_target == target_id)
    }

    // 【補足】ターゲットで現在開いているダイアログの状態（無ければ None）を返す。tools.rs から参照される。
    pub fn dialog_state(&self, target_id: &str) -> Option<CdpDialogState> {
        self.demux.dialogs.lock().unwrap().get(target_id).cloned()
    }

    // 【補足】generation が一致する場合だけ状態を消す。処理中に新しいダイアログが開いて
    // generation が進んでいれば、その新しい状態は残す（古い情報で新しい状態を消さない）。
    pub fn clear_dialog_state(&self, target_id: &str, generation: u64) {
        let mut dialogs = self.demux.dialogs.lock().unwrap();
        if dialogs.get(target_id).map(|state| state.generation) == Some(generation) {
            dialogs.remove(target_id);
        }
    }

    /// Issue one CDP command and await its `id`-matched reply.
    /// `session_id` targets an attached (flattened) target session.
    /// Returns the `result` object, or an error carrying the CDP
    /// `error.code` (as `({code})`) and `error.message`.
    ///
    /// CDP コマンドを1件送り、`id` の一致する応答を待つ。`session_id` でアタッチ済みの
    /// 平坦化されたターゲットセッションを指定する。`result` オブジェクトを返し、
    /// エラーなら CDP の `error.code`（`({code})` 形式）と `error.message` を含める。
    pub async fn call(
        &self,
        session_id: Option<&str>,
        method: &str,
        params: Value,
    ) -> anyhow::Result<Value> {
        if self.is_closed() {
            anyhow::bail!("CDP socket closed before {method}");
        }
        // 【補足】処理手順:
        //   1. 一意な id を採番し、応答受け取り用の oneshot チャネルを pending に登録
        //   2. JSON を組み立てて WebSocket に送信
        //   3. read_loop が同じ id の応答を oneshot に流すのを、最大 CALL_TIMEOUT 待つ
        // 呼び出しごとに独立したチャネルを使うため、複数の call() を並行実行しても応答が混ざらない。
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.demux.pending.lock().unwrap().insert(id, tx);
        // Close can race the initial check. If the reader cleared the
        // pending map just before this insertion, remove the orphaned
        // sender now instead of waiting for the call timeout.
        // 初回確認とソケット切断は競合し得る。挿入直前に読み取りタスクが待機中のマップを空に
        // した場合、呼び出しのタイムアウトを待たず、対応先を失ったこの送信側を直ちに取り除く。
        if self.is_closed() {
            self.demux.pending.lock().unwrap().remove(&id);
            anyhow::bail!("CDP socket closed before {method}");
        }

        let mut msg = serde_json::json!({ "id": id, "method": method, "params": params });
        if let Some(sid) = session_id {
            msg["sessionId"] = Value::String(sid.to_owned());
        }
        let sent = {
            let mut writer = self.writer.lock().await;
            writer.send(Message::Text(msg.to_string())).await
        };
        if let Err(e) = sent {
            self.demux.pending.lock().unwrap().remove(&id);
            anyhow::bail!("CDP send failed during {method}: {e}");
        }

        match tokio::time::timeout(CALL_TIMEOUT, rx).await {
            Err(_) => {
                self.demux.pending.lock().unwrap().remove(&id);
                anyhow::bail!("CDP {method} timed out after {CALL_TIMEOUT:?}")
            }
            Ok(Err(_)) => anyhow::bail!("CDP socket closed during {method}"),
            Ok(Ok(CallOutcome::Result(v))) => Ok(v),
            Ok(Ok(CallOutcome::Error {
                code: Some(code),
                message,
            })) => anyhow::bail!("CDP {method} failed ({code}): {message}"),
            Ok(Ok(CallOutcome::Error {
                code: None,
                message,
            })) => anyhow::bail!("CDP {method} failed: {message}"),
        }
    }
}

// 【補足】プール内の 1 エントリー。generation が None なら通常の共有接続、
// Some(n) なら既存プロファイルへのアクセス許可（grant）が所有する n 世代目の接続。
#[derive(Clone)]
struct PoolEntry {
    conn: Arc<CdpConnection>,
    generation: Option<u64>,
}

// 【補足】プロセス全体で共有する「アクセス許可が所有中のポート → 所有しているプール数」の表。
// 複数の CdpPool が同じポートを claim し得るため参照カウントで管理する。
fn claimed_ports() -> &'static StdMutex<HashMap<u16, usize>> {
    static CLAIMED: OnceLock<StdMutex<HashMap<u16, usize>>> = OnceLock::new();
    CLAIMED.get_or_init(|| StdMutex::new(HashMap::new()))
}

// 【補足】ws://host:port/... からポート番号を取り出す（IPv6 の [::1]:port 形式にも対応）。
fn loopback_port(url: &str) -> Option<u16> {
    let rest = url.strip_prefix("ws://")?;
    let authority = rest.split('/').next()?;
    if let Some(bracketed) = authority.strip_prefix('[') {
        return bracketed.split_once("]:")?.1.parse().ok();
    }
    authority.rsplit_once(':')?.1.parse().ok()
}

/// Whether an existing-profile grant owns the DevTools listener used by this
/// URL. The legacy page route consults this before opening its own page socket.
///
/// この URL が使う DevTools リスナーを既存プロファイルへのアクセス許可が所有して
/// いるかを示す。従来のページ操作経路では、ページ用ソケットを開く前に確認する。
pub fn endpoint_port_is_grant_owned(url: &str) -> bool {
    loopback_port(url).is_some_and(|port| claimed_ports().lock().unwrap().contains_key(&port))
}

/// One pooled browser-level connection per endpoint URL. Existing-profile
/// entries are additionally owned by one explicit connection generation.
///
/// エンドポイントの URL ごとに、ブラウザーレベルの接続を1本プールする。
/// 既存プロファイルのエントリーは、明示的に指定した一つの接続世代が所有する。
pub struct CdpPool {
    conns: Mutex<HashMap<String, PoolEntry>>,
    claimed_loopback_ports: StdMutex<HashSet<u16>>,
}

impl CdpPool {
    pub fn new() -> Self {
        Self {
            conns: Mutex::new(HashMap::new()),
            claimed_loopback_ports: StdMutex::new(HashSet::new()),
        }
    }

    /// Get the pooled connection for `ws_url`, dialing if needed.
    /// A connection whose socket closed is replaced transparently.
    ///
    /// `ws_url` の接続をプールから取得し、必要なら接続する。ソケットが
    /// 閉じていれば、呼び出し元を介さず新しい接続に差し替える。
    pub async fn get(&self, ws_url: &str) -> anyhow::Result<Arc<CdpConnection>> {
        if endpoint_port_is_grant_owned(ws_url) {
            anyhow::bail!(
                "this DevTools endpoint is owned by a first-class existing-profile attachment"
            );
        }
        let mut conns = self.conns.lock().await;
        if let Some(existing) = conns.get(ws_url) {
            if existing.generation.is_some() {
                anyhow::bail!("this DevTools endpoint is owned by an attachment generation");
            }
            if !existing.conn.is_closed() {
                return Ok(existing.conn.clone());
            }
            conns.remove(ws_url);
        }
        let conn = Arc::new(CdpConnection::connect(ws_url).await?);
        conns.insert(
            ws_url.to_owned(),
            PoolEntry {
                conn: conn.clone(),
                generation: None,
            },
        );
        Ok(conn)
    }

    /// Convert the one live browser-level socket into grant-owned state. This
    /// does not redial and therefore cannot create a second consent prompt.
    ///
    /// ブラウザーレベルの既存ソケット1本を、アクセス許可が所有する状態に
    /// 移す。再接続しないので、同意を求めるダイアログが二度出ることはない。
    pub async fn claim_existing(
        &self,
        ws_url: &str,
        generation: u64,
    ) -> anyhow::Result<Arc<CdpConnection>> {
        let port = loopback_port(ws_url)
            .ok_or_else(|| anyhow::anyhow!("existing-profile endpoint has no loopback port"))?;
        let mut conns = self.conns.lock().await;
        let conn = match conns.get(ws_url) {
            Some(entry) if !entry.conn.is_closed() => entry.conn.clone(),
            Some(_) => anyhow::bail!("the approved browser socket closed before it was claimed"),
            None => Arc::new(CdpConnection::connect(ws_url).await?),
        };
        conns.insert(
            ws_url.to_owned(),
            PoolEntry {
                conn: conn.clone(),
                generation: Some(generation),
            },
        );
        // 【補足】このプールとして初めて claim したポートのときだけ、グローバルの参照カウントを増やす。
        if self.claimed_loopback_ports.lock().unwrap().insert(port) {
            *claimed_ports().lock().unwrap().entry(port).or_default() += 1;
        }
        Ok(conn)
    }

    /// Reuse only the socket belonging to the exact live grant generation.
    /// Closed sockets are not replaced here; reconnect is an explicit state
    /// transition owned by the browser engine.
    ///
    /// 有効なアクセス許可の該当世代に属するソケットだけを再利用する。閉じたソケットは
    /// ここで差し替えない。再接続はブラウザーエンジンが担当する明示的な状態遷移。
    pub async fn get_existing(
        &self,
        ws_url: &str,
        generation: u64,
    ) -> anyhow::Result<Arc<CdpConnection>> {
        let conns = self.conns.lock().await;
        let entry = conns
            .get(ws_url)
            .ok_or_else(|| anyhow::anyhow!("the grant-owned browser socket is missing"))?;
        if entry.generation != Some(generation) {
            anyhow::bail!("the browser socket belongs to a different connection generation");
        }
        if entry.conn.is_closed() {
            anyhow::bail!("the grant-owned browser socket is closed");
        }
        Ok(entry.conn.clone())
    }

    /// Replace one dead grant-owned socket with exactly one new generation.
    ///
    /// アクセス許可が所有する切断済みのソケット1本を、ちょうど一つの新しい世代に置き換える。
    pub async fn reconnect_existing(
        &self,
        ws_url: &str,
        old_generation: u64,
        new_generation: u64,
    ) -> anyhow::Result<Arc<CdpConnection>> {
        {
            let conns = self.conns.lock().await;
            if let Some(entry) = conns.get(ws_url) {
                if entry
                    .generation
                    .is_some_and(|generation| generation > old_generation)
                {
                    anyhow::bail!("the reconnect source generation is no longer current");
                }
                if entry.generation == Some(old_generation) && !entry.conn.is_closed() {
                    return Ok(entry.conn.clone());
                }
            }
        }

        // A WebSocket handshake can wait for browser-owned consent UI. Never
        // hold the pool mutex across that wait: grant revocation must remain
        // able to remove the old generation when consent is refused.
        // WebSocket のハンドシェイクは、ブラウザー側で同意の操作を待つことが
        // ある。待機中にプールのミューテックスを保持してはならない。同意を
        // 拒否されたら、アクセス許可の取り消し処理で旧世代を削除できる必要がある。
        let conn = Arc::new(CdpConnection::connect(ws_url).await?);
        let mut conns = self.conns.lock().await;
        if let Some(entry) = conns.get(ws_url) {
            if entry
                .generation
                .is_some_and(|generation| generation > old_generation)
            {
                if entry.generation == Some(new_generation) && !entry.conn.is_closed() {
                    return Ok(entry.conn.clone());
                }
                anyhow::bail!("the reconnect source generation is no longer current");
            }
        }
        conns.insert(
            ws_url.to_owned(),
            PoolEntry {
                conn: conn.clone(),
                generation: Some(new_generation),
            },
        );
        Ok(conn)
    }

    /// Drop a (likely dead) connection so the next call redials.
    ///
    /// 接続（すでに切れている可能性が高い）を破棄し、次の呼び出しで接続し直す。
    pub async fn evict(&self, ws_url: &str) {
        self.conns.lock().await.remove(ws_url);
    }

    // 【補足】このプールが持つポートの所有マーカーを外し、グローバルの参照カウントを減らす。
    pub fn release_claim_marker(&self, ws_url: &str) {
        if let Some(port) = loopback_port(ws_url) {
            if self.claimed_loopback_ports.lock().unwrap().remove(&port) {
                release_claimed_port(port);
            }
        }
    }

    // 【補足】指定世代の接続をプールから外し、所有マーカーも解放する。セッション終了時の後始末用。
    // drop(conns) でプールのロックを先に解放してからマーカー解放に進む。
    pub async fn release_existing(&self, ws_url: &str, generation: u64) {
        let mut conns = self.conns.lock().await;
        if conns
            .get(ws_url)
            .is_some_and(|entry| entry.generation == Some(generation))
        {
            conns.remove(ws_url);
        }
        drop(conns);
        self.release_claim_marker(ws_url);
    }
}

impl Default for CdpPool {
    fn default() -> Self {
        Self::new()
    }
}

// 【補足】プール破棄時、このプールが所有していたポートの参照カウントをまとめて減らす。
// get_mut() は &mut self で排他が保証されるためロック不要でアクセスできる。
impl Drop for CdpPool {
    fn drop(&mut self) {
        let claimed_loopback_ports = self.claimed_loopback_ports.get_mut().unwrap();
        if claimed_loopback_ports.is_empty() {
            return;
        }
        let mut global = claimed_ports().lock().unwrap();
        for port in claimed_loopback_ports.drain() {
            if let Some(count) = global.get_mut(&port) {
                *count -= 1;
                if *count == 0 {
                    global.remove(&port);
                }
            }
        }
    }
}

fn release_claimed_port(port: u16) {
    let mut global = claimed_ports().lock().unwrap();
    if let Some(count) = global.get_mut(&port) {
        *count -= 1;
        if *count == 0 {
            global.remove(&port);
        }
    }
}

#[cfg(test)]
mod tests {
    // 【補足】MockCdpServer（browser/mock_cdp.rs）は CDP を模倣するローカル WebSocket サーバーで、
    // 実ブラウザーなしに応答やイベント送出を再現できる。一部のテストは TcpListener で
    // 生のサーバーを立て、応答順の入れ替えや無応答切断など異常系を再現している。
    use super::*;
    use crate::browser::mock_cdp::{MockCdpServer, MockEvent, MockReply};
    use serde_json::json;
    use std::sync::Arc as StdArc;

    // 【補足】ループバック宛ての ws:// URL が受け入れられることを確認。
    #[test]
    fn loopback_urls_are_accepted() {
        for ok in [
            "ws://127.0.0.1:9222/devtools/browser/abc",
            // 【補足】IPv4 ループバック
            "ws://localhost:9222/devtools/browser/abc",
            // 【補足】localhost（名前解決はしない）
            "ws://[::1]:9222/devtools/browser/abc",
            // 【補足】IPv6 ループバック（角括弧形式）
            "ws://127.0.0.1/devtools/browser/abc",
            // 【補足】ポート省略
        ] {
            assert!(validate_loopback_ws_url(ok).is_ok(), "{ok}");
        }
    }

    // 【補足】ループバック以外や ws 以外の URL を拒否することを確認（リモート接続を防ぐセキュリティ境界）。
    #[test]
    fn non_loopback_and_non_ws_urls_are_rejected() {
        for bad in [
            "wss://127.0.0.1:9222/devtools/browser/abc",
            // 【補足】TLS（wss）は不可
            "http://127.0.0.1:9222/json",
            // 【補足】WebSocket 以外のスキームは不可
            "ws://10.0.0.5:9222/devtools/browser/abc",
            // 【補足】プライベート IP でもループバックでなければ不可
            "ws://example.com:9222/devtools/browser/abc",
            // 【補足】リモートのホスト名は不可
            "ws://127.0.0.1.evil.test:9222/x",
            // 【補足】ループバックを前方一致で装ったホスト名は不可
            "ws://[fe80::1]:9222/x",
            "",
        ] {
            assert!(validate_loopback_ws_url(bad).is_err(), "{bad}");
        }
    }

    // 【補足】call() が自分の id に対応する応答の result を返すことを確認する基本テスト。
    #[tokio::test]
    async fn call_returns_the_id_matched_result() {
        let server = MockCdpServer::start(StdArc::new(|call| {
            assert_eq!(call.method, "Echo.params");
            MockReply::ok(json!({ "echoed": call.params.clone() }))
        }))
        .await;
        let conn = CdpConnection::connect(&server.ws_url()).await.unwrap();
        let result = conn
            .call(None, "Echo.params", json!({ "x": 7 }))
            .await
            .unwrap();
        assert_eq!(result["echoed"]["x"], 7);
    }

    // 【補足】claim_existing() が再接続せず既存ソケットを引き継ぎ、以後は通常の get() や別世代からは使えず、解放後に通常利用へ戻ることを確認。
    #[tokio::test]
    async fn claimed_existing_profile_socket_is_generation_owned() {
        let server = MockCdpServer::start(StdArc::new(|_| MockReply::ok(json!({})))).await;
        let url = server.ws_url();
        let pool = CdpPool::new();
        let initial = pool.get(&url).await.unwrap();
        let claimed = pool.claim_existing(&url, 1).await.unwrap();
        assert!(Arc::ptr_eq(&initial, &claimed), "claim must not redial");
        assert!(pool.get(&url).await.is_err(), "legacy access must refuse");
        assert!(pool.get_existing(&url, 2).await.is_err());
        let reused = pool.get_existing(&url, 1).await.unwrap();
        assert!(Arc::ptr_eq(&claimed, &reused));
        pool.release_existing(&url, 1).await;
        assert!(
            pool.get(&url).await.is_ok(),
            "session cleanup releases ownership"
        );
    }

    // 【補足】プールを破棄するとポートの所有マーカーが外れることを確認（Drop 実装の検証）。
    #[tokio::test]
    async fn dropping_a_pool_releases_its_claim_marker() {
        let server = MockCdpServer::start(StdArc::new(|_| MockReply::ok(json!({})))).await;
        let url = server.ws_url();
        {
            let pool = CdpPool::new();
            pool.claim_existing(&url, 1).await.unwrap();
            assert!(endpoint_port_is_grant_owned(&url));
        }
        assert!(!endpoint_port_is_grant_owned(&url));
    }

    // 【補足】2 つのプールが同じポートを所有した場合、両方が破棄されるまでマーカーが残ること（参照カウント）を確認。
    #[tokio::test]
    async fn claim_marker_is_reference_counted_across_pools() {
        let server = MockCdpServer::start(StdArc::new(|_| MockReply::ok(json!({})))).await;
        let url = server.ws_url();
        let first = CdpPool::new();
        let second = CdpPool::new();
        first.claim_existing(&url, 1).await.unwrap();
        second.claim_existing(&url, 2).await.unwrap();

        drop(first);
        assert!(endpoint_port_is_grant_owned(&url));
        drop(second);
        assert!(!endpoint_port_is_grant_owned(&url));
    }

    // 【補足】再接続のハンドシェイクが止まっていても、プールのロックを握ったままにならず、世代の解放が待たされないことを確認。
    #[tokio::test]
    async fn stalled_reconnect_does_not_block_generation_release() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (first, _) = listener.accept().await.unwrap();
            let _first_ws = tokio_tungstenite::accept_async(first).await.unwrap();
            let (_stalled_reconnect, _) = listener.accept().await.unwrap();
            tokio::time::sleep(std::time::Duration::from_secs(10)).await;
        });
        let url = format!("ws://127.0.0.1:{port}/devtools/browser/reconnect");
        // 【補足】1 本目の接続を claim した後に強制的に閉じ、2 本目（再接続）は応答しない状態にする。
        let pool = CdpPool::new();
        let claimed = pool.claim_existing(&url, 1).await.unwrap();
        claimed.demux.close();

        let mut reconnect = Box::pin(pool.reconnect_existing(&url, 1, 2));
        tokio::select! {
            _ = &mut reconnect => panic!("reconnect unexpectedly completed"),
            _ = tokio::time::sleep(std::time::Duration::from_millis(100)) => {}
        }
        tokio::time::timeout(
            std::time::Duration::from_millis(500),
            pool.release_existing(&url, 1),
        )
        .await
        .expect("grant release must not wait for the reconnect handshake");
        drop(reconnect);
        server.abort();
    }

    // 【補足】CDP のエラーコード（-32601: メソッドなし）とメソッド名がエラーメッセージに残ることを確認。
    #[tokio::test]
    async fn cdp_error_codes_are_preserved_in_the_message() {
        let server = MockCdpServer::start(StdArc::new(|_| {
            MockReply::method_not_found("Target.setAutoAttach")
        }))
        .await;
        let conn = CdpConnection::connect(&server.ws_url()).await.unwrap();
        let err = conn
            .call(Some("sess-1"), "Target.setAutoAttach", json!({}))
            .await
            .unwrap_err();
        let msg = err.to_string();
        assert!(msg.contains("(-32601)"), "{msg}");
        assert!(msg.contains("Target.setAutoAttach"), "{msg}");
    }

    // 【補足】応答より先に届いたイベントが、call() から戻った時点で try_recv() により待たずに取り出せることを確認。
    #[tokio::test]
    async fn events_emitted_before_a_reply_are_drainable_after_the_call() {
        let server = MockCdpServer::start(StdArc::new(|call| {
            if call.method == "Emitter.go" {
                MockReply::ok(json!({})).with_events(vec![
                    MockEvent {
                        method: "Thing.happened".into(),
                        session_id: None,
                        params: json!({ "n": 1 }),
                    },
                    MockEvent {
                        method: "Thing.happened".into(),
                        session_id: Some("child-sess".into()),
                        params: json!({ "n": 2 }),
                    },
                ])
            } else {
                MockReply::ok(json!({}))
            }
        }))
        .await;
        let conn = CdpConnection::connect(&server.ws_url()).await.unwrap();
        let mut events = conn.subscribe();
        conn.call(None, "Emitter.go", json!({})).await.unwrap();

        // The demux guarantees pre-reply events are queued: no awaiting.
        // 応答より前のイベントがすでにキューにあることは振り分け処理が保証するため、待機は不要。
        let first = events.try_recv().expect("first event queued");
        assert_eq!(first.method, "Thing.happened");
        assert_eq!(first.session_id, None);
        assert_eq!(first.params["n"], 1);
        let second = events.try_recv().expect("second event queued");
        assert_eq!(second.session_id.as_deref(), Some("child-sess"));
        assert_eq!(second.params["n"], 2);
        assert!(events.try_recv().is_err(), "no phantom events");
    }

    // 【補足】ダイアログの開閉が記録・削除され、記録にメッセージ本文や URL（private）が含まれないことを確認。
    #[tokio::test]
    async fn javascript_dialog_journal_is_bounded_and_generation_checked() {
        let server = MockCdpServer::start(StdArc::new(|call| match call.method.as_str() {
            "Dialog.open" => MockReply::ok(json!({})).with_events(vec![MockEvent {
                method: "Page.javascriptDialogOpening".into(),
                session_id: call.session_id.clone(),
                params: json!({
                    "type": "prompt",
                    "message": "private dialog text",
                    "url": "https://private.example"
                    // 【補足】本文・URL に "private" を含め、記録に漏れていないかを後で検査する。
                }),
            }]),
            "Dialog.close" => MockReply::ok(json!({})).with_events(vec![MockEvent {
                method: "Page.javascriptDialogClosed".into(),
                session_id: call.session_id.clone(),
                params: json!({}),
            }]),
            _ => MockReply::ok(json!({})),
        }))
        .await;
        let conn = CdpConnection::connect(&server.ws_url()).await.unwrap();
        conn.register_dialog_session("tab-session-a", "page-target");
        conn.call(Some("tab-session-a"), "Dialog.open", json!({}))
            .await
            .unwrap();
        let dialog = conn.dialog_state("page-target").expect("dialog journaled");
        assert_eq!(dialog.kind, "prompt");
        assert_eq!(dialog.session_id, "tab-session-a");
        assert!(!format!("{dialog:?}").contains("private"));
        conn.call(Some("tab-session-a"), "Dialog.close", json!({}))
            .await
            .unwrap();
        assert!(conn.dialog_state("page-target").is_none());
    }

    // 【補足】応答が送信順と逆に届いても、id によって正しい呼び出し元へ届くことを確認。
    #[tokio::test]
    async fn out_of_order_replies_route_to_the_right_callers() {
        // Raw server: read two requests, reply to the SECOND first.
        // テスト用の低水準サーバーは要求を2件読み、2件目に先に応答する。
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let mut ids = Vec::new();
            while ids.len() < 2 {
                if let Some(Ok(Message::Text(text))) = ws.next().await {
                    let v: Value = serde_json::from_str(&text).unwrap();
                    ids.push(v["id"].as_u64().unwrap());
                }
            }
            for id in ids.iter().rev() {
                let reply = json!({ "id": id, "result": { "for_id": id } });
                ws.send(Message::Text(reply.to_string())).await.unwrap();
            }
        });

        let conn = CdpConnection::connect(&format!("ws://127.0.0.1:{port}/devtools/browser/x"))
            // 【補足】上で起動した生サーバーへ接続する。
            .await
            .unwrap();
        let (a, b) = tokio::join!(
            conn.call(None, "First.call", json!({})),
            conn.call(None, "Second.call", json!({})),
        );
        let (a, b) = (a.unwrap(), b.unwrap());
        assert_ne!(a["for_id"], b["for_id"]);
        assert_eq!(a["for_id"], 1, "first call gets the id-1 payload");
        assert_eq!(b["for_id"], 2, "second call gets the id-2 payload");
    }

    // 【補足】応答前にソケットが閉じたら待機中の呼び出しが失敗し、接続が closed になり、以後の呼び出しも即失敗することを確認。
    #[tokio::test]
    async fn socket_close_fails_pending_calls_and_marks_the_connection() {
        // Raw server: accept, read one request, close without replying.
        // テスト用の低水準サーバーは接続を受け、要求を1件読んで応答せずに閉じる。
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let _ = ws.next().await;
            let _ = ws.close(None).await;
        });

        let conn = CdpConnection::connect(&format!("ws://127.0.0.1:{port}/devtools/browser/x"))
            // 【補足】上で起動した生サーバーへ接続する。
            .await
            .unwrap();
        let err = conn
            .call(None, "Never.replies", json!({}))
            .await
            .unwrap_err();
        assert!(err.to_string().contains("closed"), "{err}");
        assert!(conn.is_closed());
        let err = conn.call(None, "After.close", json!({})).await.unwrap_err();
        assert!(err.to_string().contains("closed"), "{err}");
    }

    // 【補足】閉じた接続はプールが自動で新しい接続に差し替えることを確認。
    #[tokio::test]
    async fn pool_replaces_closed_connections() {
        let server = MockCdpServer::start(StdArc::new(|_| MockReply::ok(json!({})))).await;
        let url = server.ws_url();
        let pool = CdpPool::new();
        let first = pool.get(&url).await.unwrap();
        first.demux.close(); // simulate a dead socket
                             // 切断されたソケットを模擬する。
        let second = pool.get(&url).await.unwrap();
        assert!(
            !StdArc::ptr_eq(&first, &second),
            "pool must redial a closed connection"
        );
        second.call(None, "Ping.pong", json!({})).await.unwrap();
    }
}
