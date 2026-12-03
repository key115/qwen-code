//! Streamable-HTTP MCP transport for the daemon (trycua/cua#1799).
//!
//! Why: over **stdio**, one `qwen-cua-driver mcp` process is a single pipe, so all of
//! a client's tool calls — including those from multiple subagents — serialize.
//! The daemon itself is already concurrent (a task per connection). This HTTP
//! front-end lets each agent open its **own** connection to the shared daemon:
//! per-connection FIFO ordering keeps a single agent's ordered calls correct,
//! while distinct connections run truly in parallel. That parallelism is sound
//! because the per-`(pid, window_id)` element cache + per-session cursor make
//! concurrent cross-connection actions non-colliding (see the session-identity
//! work in this PR).
//!
//! Minimal hand-rolled HTTP/1.1 — no new dependency, mirroring how the daemon
//! already hand-rolls its UDS line protocol. `POST` with a JSON-RPC body → the
//! shared MCP dispatch (`cua_driver_core::server::handle_request`) → an
//! `application/json` JSON-RPC response. Each TCP connection is its own task, so
//! N clients run concurrently. (SSE streaming + transport-level session headers
//! are a follow-up; tool calls are request/response, so `application/json`
//! suffices.) Loopback-only — a local automation surface, not a public endpoint.
//!
//! デーモン用の Streamable HTTP MCP トランスポート（trycua/cua#1799）。
//!
//! 標準入出力では `qwen-cua-driver mcp` の1プロセスが一本のパイプに対応するため、
//! 同じクライアントが複数のサブエージェントからツールを呼んでもすべて順番に
//! 実行される。デーモン自体はすでに接続ごとに一つのタスクを持ち、並行実行できる。
//! この HTTP フロントエンドでは各エージェントが共通のデーモンに自分の接続を開ける。
//! 各接続内は FIFO 順で一つのエージェントの呼び出し順を守り、別々の接続は並列に
//! 動かす。`(pid, window_id)` ごとの要素キャッシュとセッションごとのカーソルにより、
//! 異なる接続による同時操作は衝突しない（この PR でのセッション識別の対応を参照）。
//!
//! 最小限の HTTP/1.1 を手書きで実装した。デーモンの UDS の行単位プロトコルと同じく、
//! 新しい依存は追加しない。JSON-RPC 本文を付けた `POST` を共通の MCP ハンドラー
//! （`cua_driver_core::server::handle_request`）で処理し、`application/json` の JSON-RPC 応答を
//! 返す。TCP 接続ごとに別のタスクを持つので N 個のクライアントを並行処理できる。
//! SSE ストリーミングやトランスポート単位のセッションヘッダーは今後の対応であり、
//! ツール呼び出しは要求と応答の組なので `application/json` で足りる。ループバックだけ
//! で受け付けるローカルの自動操作用インターフェースであり、公開エンドポイントではない。

// 【補足】このファイルの役割: MCP（Model Context Protocol）を HTTP で受け付ける最小限のサーバー。
// - serve.rs のデーモン起動処理が `configured_port()` で環境変数 CUA_DRIVER_RS_MCP_HTTP_PORT を確認し、
//   設定されていれば `spawn()` で 127.0.0.1 にリスナーを立てる。
// - 1 リクエストの流れ: TCP 接続受付 → read_http_request（ヘッダー/本文の手動パース、Bearer トークン検証）
//   → serve_conn で Origin・認証・メソッドを検査 → dispatch で JSON-RPC をパースし、セッション識別子を
//   付与して `handle_request_with_transport_session`（コアの MCP ハンドラー）へ → JSON で応答。
// - セキュリティ: ループバック限定、Bearer トークン必須（環境変数 CUA_DRIVER_RS_MCP_HTTP_TOKEN）、
//   Origin ヘッダー付き（＝ブラウザーからの）要求は拒否（悪意ある Web ページからのローカル攻撃対策）。
// Java でいえば、Servlet コンテナを使わず ServerSocket で HTTP を自作しているイメージ。

use std::net::SocketAddr;
use std::sync::Arc;

use cua_driver_core::protocol::{Request, Response};
use cua_driver_core::server::{
    handle_request_with_transport_session, tool_observation_timer, StdioExecutionPath,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tracing::{debug, info, warn};

// 【補足】HTTP エンドポイントの認証トークンを渡す環境変数名。ホスト（起動側）がランダムに生成して設定する。
const MCP_HTTP_TOKEN_ENV: &str = "CUA_DRIVER_RS_MCP_HTTP_TOKEN";

/// Resolve the configured HTTP MCP port: `CUA_DRIVER_RS_MCP_HTTP_PORT` (> 0), or
/// `None` (disabled — the daemon spawns the listener only when this is set).
///
/// 設定された HTTP MCP ポートを解決する。正の `CUA_DRIVER_RS_MCP_HTTP_PORT` が
/// あればそれを使い、なければ `None`（無効）とする。デーモンが
/// リスナーを起動するのは、この設定があるときだけである。
pub fn configured_port() -> anyhow::Result<Option<u16>> {
    configured_port_from(std::env::var_os("CUA_DRIVER_RS_MCP_HTTP_PORT"))
}

// 【補足】テストしやすいよう、環境変数の値を引数で受け取る版。未設定なら None、
// UTF-8 でない・数値でない・0 の場合はエラー（設定ミスを黙って無視しない）。
fn configured_port_from(value: Option<std::ffi::OsString>) -> anyhow::Result<Option<u16>> {
    let Some(value) = value else {
        return Ok(None);
    };
    let value = value
        .into_string()
        .map_err(|_| anyhow::anyhow!("CUA_DRIVER_RS_MCP_HTTP_PORT must be valid UTF-8"))?;
    let port = value.parse::<u16>().map_err(|_| {
        anyhow::anyhow!("CUA_DRIVER_RS_MCP_HTTP_PORT must be an integer from 1 to 65535")
    })?;
    if port == 0 {
        anyhow::bail!("CUA_DRIVER_RS_MCP_HTTP_PORT must be greater than zero");
    }
    Ok(Some(port))
}

/// Spawn the HTTP MCP listener bound to `127.0.0.1:port` (loopback only).
///
/// `127.0.0.1:port` にバインドした HTTP MCP リスナーを
/// 起動する。ループバックでのみ接続を受け付ける。
// 【補足】処理の流れ:
//   1. 認証トークンを環境変数から読み、不正ならこの時点でエラーを返す（トークン無しでは起動しない）
//   2. tokio::spawn でバックグラウンドタスクを起動し、すぐ Ok を返す（呼び出し元はブロックされない）
//   3. タスク内で accept ループ。接続ごとにさらに tokio::spawn して serve_conn を並行実行する
//   4. accept エラー時は 100ms 待って再試行（エラーの高速ループで CPU を使い切らないため）
// bind 失敗（ポート使用中など）は警告ログのみで、デーモン本体は動き続ける。
pub fn spawn(sdk: Arc<crate::sdk_adapter::SdkAdapter>, port: u16) -> anyhow::Result<()> {
    let token = Arc::<str>::from(configured_auth_token().map_err(anyhow::Error::msg)?);
    tokio::spawn(async move {
        let addr: SocketAddr = ([127, 0, 0, 1], port).into();
        match TcpListener::bind(addr).await {
            Ok(listener) => {
                info!("MCP HTTP transport listening on http://{addr}/mcp (one connection per agent → parallel)");
                loop {
                    match listener.accept().await {
                        Ok((stream, peer)) => {
                            let sdk = sdk.clone();
                            let token = token.clone();
                            tokio::spawn(async move {
                                if let Err(e) = serve_conn(stream, sdk, token).await {
                                    debug!(%peer, "MCP HTTP connection closed: {e}");
                                }
                            });
                        }
                        Err(e) => {
                            warn!("MCP HTTP accept error: {e}");
                            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                        }
                    }
                }
            }
            Err(e) => warn!("MCP HTTP transport disabled — bind {addr} failed: {e}"),
        }
    });
    Ok(())
}

/// Handle one TCP connection: a keep-alive loop of HTTP requests. Requests on a
/// single connection stay FIFO-ordered (so one agent's ordered calls are safe);
/// parallelism comes from DISTINCT connections, each its own task.
///
/// 一つの TCP 接続で、キープアライブの HTTP 要求を繰り返し処理する。同一接続の
/// 要求は FIFO 順を保つため、同じエージェントの順序に依存する呼び出しを
/// 安全に扱える。別の接続には独立のタスクがあり、接続間で並列に実行できる。
async fn serve_conn(
    mut stream: TcpStream,
    sdk: Arc<crate::sdk_adapter::SdkAdapter>,
    token: Arc<str>,
) -> anyhow::Result<()> {
    // 【補足】接続ごとに一意な「トランスポートセッション ID」を作る。session 引数を指定しない
    // ツール呼び出しは、この ID の暗黙セッションとして扱われる。
    // TransportCleanup は Drop（スコープ終了時の自動後処理）を利用したガード。接続がどんな理由で
    // 終わっても（正常終了・エラーの `?` による早期 return どちらでも）、この接続が所有していた
    // セッションを終了させる。Java の try-with-resources に相当する。
    let transport_session = format!("http-{}", uuid::Uuid::new_v4());
    struct TransportCleanup {
        sdk: Arc<crate::sdk_adapter::SdkAdapter>,
        transport_session: String,
    }
    impl Drop for TransportCleanup {
        fn drop(&mut self) {
            self.sdk.end_transport_sessions(&self.transport_session);
        }
    }
    let _cleanup = TransportCleanup {
        sdk: sdk.clone(),
        transport_session: transport_session.clone(),
    };
    loop {
        let Some(req) = read_http_request(&mut stream, &token).await? else {
            return Ok(()); // clean EOF
                           // 正常な EOF。
        };
        let keep_alive = req.keep_alive;
        // 【補足】検査の順序: Origin あり → 403 / 認証失敗 → 401（接続も閉じる）/
        // POST 以外 → 405 / それ以外 → JSON-RPC として処理。
        if req.has_origin {
            write_http(
                &mut stream,
                403,
                br#"{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Browser-origin requests are forbidden"}}"#,
                keep_alive,
            )
            .await?;
        } else if !req.authorized {
            write_http(
                &mut stream,
                401,
                br#"{"jsonrpc":"2.0","id":null,"error":{"code":-32001,"message":"Authentication required"}}"#,
                false,
            )
            .await?;
            return Ok(());
        } else if !req.method.eq_ignore_ascii_case("POST") {
            write_http(
                &mut stream,
                405,
                br#"{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Use POST /mcp with a JSON-RPC body"}}"#,
                keep_alive,
            )
            .await?;
        } else {
            match dispatch(&req.body, &sdk, &transport_session).await {
                Some(resp_json) => {
                    write_http(&mut stream, 200, resp_json.as_bytes(), keep_alive).await?
                }
                // Notification (no id): MCP wants 202 Accepted, no body.
                // ID を持たない通知には、MCP の要件どおり本文なしの 202 Accepted を返す。
                None => write_http(&mut stream, 202, b"", keep_alive).await?,
            }
        }
        // Honor the client's Connection: close (and HTTP/1.0 default) — close the
        // connection so a client reading until EOF doesn't hang. Parallelism comes
        // from distinct connections regardless of keep-alive.
        // クライアントの Connection: close と、HTTP/1.0 では既定で接続を
        // 閉じるという規約に従う。EOF まで読み取るクライアントが待ち続けないよう接続を
        // 閉じる。キープアライブの有無にかかわらず、並列実行は別々の接続で実現する。
        if !keep_alive {
            return Ok(());
        }
    }
}

/// Parse a JSON-RPC request body and dispatch via the shared MCP handler. Returns
/// `Some(json)` for a request, or `None` for a notification (no `id`). Applies the
/// caller-declared `session` identity so HTTP behaves identically to stdio.
///
/// JSON-RPC の要求本文を解析して共通 MCP ハンドラーに渡す。要求なら `Some(json)`、
/// `id` のない通知なら `None` を返す。HTTP が標準入出力経由と同じように
/// 振る舞うよう、呼び出し元の宣言した `session` の識別情報を適用する。
async fn dispatch(
    body: &[u8],
    sdk: &Arc<crate::sdk_adapter::SdkAdapter>,
    transport_session: &str,
) -> Option<String> {
    // 【補足】処理の流れ:
    //   1. JSON-RPC としてパース。失敗したら parse error 応答を返す
    //   2. `req.id.as_ref()?` で id が無ければ（通知）None を返して終わる（`?` は Option にも使える）
    //   3. session 引数から `_session_id` 等を付与（apply_session_identity）
    //   4. tools/call ならセッション管理とテレメトリ用の計測を開始
    //   5. コアの MCP ハンドラーで実行し、計測結果を記録、initialize なら MCP セッション開始を記録
    let mut req: Request = match serde_json::from_slice(body) {
        Ok(r) => r,
        Err(_) => return Some(serialize(&Response::parse_error())),
    };
    req.id.as_ref()?;
    let initialize_metadata = req.initialize_metadata();
    apply_session_identity(&mut req, transport_session);
    let session_context = req.tool_call().ok().and_then(|call| {
        sdk.begin_tool_call(
            &call.name,
            &call.args,
            cua_driver_core::session::SessionTransport::McpHttp,
            cua_driver_core::session::SessionClientKind::Mcp,
        )
    });
    let id = req.id.clone().unwrap_or(serde_json::Value::Null);
    let timer = http_tool_observation_timer(&req, |name| sdk.is_known_tool(name));
    let response =
        handle_request_with_transport_session(req, id, sdk.as_ref(), transport_session).await;
    if let Some(timer) = timer {
        let outcome = timer.finish(&response);
        if let Some(context) = session_context {
            context.complete(&outcome);
        }
        crate::telemetry::capture_tool_completed(outcome, crate::telemetry::Transport::McpHttp);
    }
    if let Some(metadata) = initialize_metadata {
        crate::telemetry::capture_mcp_session_started(
            metadata,
            crate::telemetry::Transport::McpHttp,
        );
    }
    Some(serialize(&response))
}

// 【補足】ツール呼び出しの所要時間・結果を計測するタイマーを作る（initialize 等のツール呼び出し以外は None）。
// テレメトリ（利用統計）に使われる。
fn http_tool_observation_timer(
    req: &Request,
    is_known_tool: impl Fn(&str) -> bool,
) -> Option<cua_driver_core::server::ToolObservationTimer> {
    tool_observation_timer(req, is_known_tool, StdioExecutionPath::DirectDaemon)
}

// 【補足】応答を JSON 文字列にする。万一シリアライズに失敗しても、JSON-RPC の内部エラー（-32603）
// 応答を手書きで返し、クライアントが応答なしで待ち続けないようにする。
fn serialize(resp: &Response) -> String {
    serde_json::to_string(resp).unwrap_or_else(|e| {
        format!(r#"{{"jsonrpc":"2.0","id":null,"error":{{"code":-32603,"message":"serialize error: {e}"}}}}"#)
    })
}

/// Mirror an explicit `session` arg into `_session_id` (the per-session config /
/// recording key) — the HTTP-side equivalent of
/// `serve.rs::apply_session_identity`. Runtime-private idle-TTL activity is
/// refreshed later at the authorized registry boundary.
///
/// 明示的な `session` 引数を、セッション別の設定や記録に使う `_session_id` にも反映する。
/// HTTP 側での `serve.rs::apply_session_identity` に相当する処理である。ランタイム内部の
/// アイドル TTL 用の活動時刻は、後で承認済みレジストリの境界に達してから更新する。
// 【補足】具体例:
//   - arguments に "session": "alpha" → `_session_id` = "alpha"
//   - session なし、または "default" → `_session_id` = 接続のトランスポートセッション ID（"http-<UUID>"）
//   いずれの場合も `_transport_session_id` = トランスポートセッション ID を付与する。
// 先頭 `_` の引数はドライバー内部用で、ユーザー（AI エージェント）が指定するものではない。
fn apply_session_identity(req: &mut Request, transport_session: &str) {
    let Some(params) = req.params.as_mut() else {
        return;
    };
    let Some(args) = params.get_mut("arguments").and_then(|a| a.as_object_mut()) else {
        return;
    };
    let session = args
        .get("session")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty() && *s != "default")
        .map(|s| s.to_owned());
    let effective = session.unwrap_or_else(|| transport_session.to_owned());
    args.insert(
        "_session_id".to_owned(),
        serde_json::Value::String(effective),
    );
    args.insert(
        "_transport_session_id".to_owned(),
        serde_json::Value::String(transport_session.to_owned()),
    );
}

/// One parsed HTTP/1.1 request.
///
/// 解析済みの HTTP/1.1 要求1件。
struct HttpRequest {
    method: String,
    #[allow(dead_code)]
    path: String,
    body: Vec<u8>,
    /// Browser requests carry Origin; native MCP clients normally do not.
    ///
    /// ブラウザーの要求は Origin を含む。ネイティブ MCP クライアントは通常これを送らない。
    has_origin: bool,
    /// Whether to keep the connection open after responding (HTTP/1.1 default;
    /// false if the client sent `Connection: close` or spoke HTTP/1.0).
    ///
    /// 応答後も接続を維持するか。HTTP/1.1 の既定は維持で、クライアントが
    /// `Connection: close` を送ったときや HTTP/1.0 の場合は偽となる。
    keep_alive: bool,
    authorized: bool,
}

/// Read one HTTP/1.1 request, or `None` on clean EOF. Minimal: request line +
/// headers until CRLFCRLF, then `Content-Length` bytes.
///
/// HTTP/1.1 の要求を一つ読み取る。正常な EOF なら `None` を返す。要求行とヘッダーを
/// CRLFCRLF まで読み、次に `Content-Length` で指定されたバイト数を読む最小限の実装。
// 【補足】ヘッダーは 1 バイトずつ読む（空行 "\r\n\r\n" を見つけた時点で止め、本文を読みすぎないため）。
// サイズ上限: ヘッダー 64KiB、本文 16MiB（巨大な入力によるメモリ枯渇を防ぐ）。
// 見るヘッダー: Origin（有無のみ）、Content-Length、Connection、Authorization（Bearer トークン照合）。
// Authorization が無ければ authorized = false のまま（認証必須）。
async fn read_http_request(
    stream: &mut TcpStream,
    token: &str,
) -> anyhow::Result<Option<HttpRequest>> {
    let mut head = Vec::with_capacity(1024);
    let mut byte = [0u8; 1];
    loop {
        let n = stream.read(&mut byte).await?;
        if n == 0 {
            return Ok(None); // EOF — peer closed
                             // 相手側が接続を閉じたことによる EOF。
        }
        head.push(byte[0]);
        if head.ends_with(b"\r\n\r\n") {
            break;
        }
        if head.len() > 64 * 1024 {
            anyhow::bail!("HTTP headers too large");
        }
    }
    let head_str = String::from_utf8_lossy(&head);
    let mut lines = head_str.split("\r\n");
    let request_line = lines.next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_owned();
    let path = parts.next().unwrap_or("/").to_owned();
    let version = parts.next().unwrap_or("HTTP/1.1");
    let mut content_length = 0usize;
    let mut has_origin = false;
    let mut keep_alive = version.eq_ignore_ascii_case("HTTP/1.1"); // 1.1 defaults to keep-alive
                                                                   // HTTP/1.1 は既定で接続を維持する。
    let mut authorized = false;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let (k, v) = (k.trim(), v.trim());
            if k.eq_ignore_ascii_case("origin") {
                has_origin = true;
            } else if k.eq_ignore_ascii_case("content-length") {
                content_length = v.parse().unwrap_or(0);
            } else if k.eq_ignore_ascii_case("connection") {
                if v.eq_ignore_ascii_case("close") {
                    keep_alive = false;
                } else if v.eq_ignore_ascii_case("keep-alive") {
                    keep_alive = true;
                }
            } else if k.eq_ignore_ascii_case("authorization") {
                authorized = v.split_once(' ').is_some_and(|(scheme, candidate)| {
                    scheme.eq_ignore_ascii_case("bearer") && constant_time_equal(candidate, token)
                });
            }
        }
    }
    if content_length > 16 * 1024 * 1024 {
        anyhow::bail!("HTTP body too large");
    }
    let mut body = vec![0u8; content_length];
    if content_length > 0 {
        stream.read_exact(&mut body).await?;
    }
    Ok(Some(HttpRequest {
        method,
        path,
        body,
        has_origin,
        keep_alive,
        authorized,
    }))
}

fn configured_auth_token() -> Result<String, String> {
    configured_auth_token_from(std::env::var_os(MCP_HTTP_TOKEN_ENV))
}

// 【補足】トークンの検証。未設定・UTF-8 でない・32 文字未満・4096 文字超・空白や制御文字を含む場合は
// エラーにする（"fail closed" = 設定が不正なら安全側に倒してエンドポイントを起動しない）。
fn configured_auth_token_from(value: Option<std::ffi::OsString>) -> Result<String, String> {
    let token = value
        .ok_or_else(|| {
            format!(
                "{MCP_HTTP_TOKEN_ENV} must be set to a host-generated bearer token when the HTTP endpoint is enabled"
            )
        })?
        .into_string()
        .map_err(|_| format!("{MCP_HTTP_TOKEN_ENV} must be valid UTF-8"))?;
    if token.len() < 32
        || token.len() > 4096
        || token
            .chars()
            .any(|character| character.is_control() || character.is_whitespace())
    {
        return Err(format!(
            "{MCP_HTTP_TOKEN_ENV} must contain 32-4096 non-whitespace, non-control characters"
        ));
    }
    Ok(token)
}

// 【補足】定数時間比較（constant-time comparison）。通常の `==` は最初に違う文字で比較を打ち切るため、
// 応答時間の差からトークンを 1 文字ずつ推測されるタイミング攻撃の恐れがある。全バイトの XOR を
// OR で積み上げ、長さの違いも difference に含めることで、比較時間が内容に依存しないようにしている。
fn constant_time_equal(left: &str, right: &str) -> bool {
    let left = left.as_bytes();
    let right = right.as_bytes();
    let mut difference = left.len() ^ right.len();
    let width = left.len().max(right.len());
    for index in 0..width {
        difference |= usize::from(
            left.get(index).copied().unwrap_or_default()
                ^ right.get(index).copied().unwrap_or_default(),
        );
    }
    difference == 0
}

// 【補足】HTTP 応答を書き出す。ステータス行・Content-Type・Content-Length・Connection ヘッダーの後に本文。
async fn write_http(
    stream: &mut TcpStream,
    status: u16,
    body: &[u8],
    keep_alive: bool,
) -> anyhow::Result<()> {
    let reason = match status {
        200 => "OK",
        202 => "Accepted",
        403 => "Forbidden",
        401 => "Unauthorized",
        405 => "Method Not Allowed",
        _ => "OK",
    };
    let conn = if keep_alive { "keep-alive" } else { "close" };
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: {conn}\r\n\r\n",
        body.len()
    );
    stream.write_all(head.as_bytes()).await?;
    if !body.is_empty() {
        stream.write_all(body).await?;
    }
    stream.flush().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // 【補足】テスト用ヘルパー: 一時ポート（0 指定で OS が空きポートを割り当てる）で 1 接続だけ受け付けるサーバーを
    // 起動し、生の HTTP バイト列を送って応答全体を文字列で返す。実際の TCP 通信で serve_conn を検証するため。
    async fn serve_raw_request(sdk: Arc<crate::sdk_adapter::SdkAdapter>, request: &[u8]) -> String {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            serve_conn(
                stream,
                sdk,
                Arc::<str>::from("0123456789abcdef0123456789abcdef"),
            )
            .await
            .unwrap();
        });

        let mut client = TcpStream::connect(addr).await.unwrap();
        client.write_all(request).await.unwrap();
        let mut response = Vec::new();
        client.read_to_end(&mut response).await.unwrap();
        server.await.unwrap();
        String::from_utf8(response).unwrap()
    }

    // 【補足】Origin ヘッダー（大文字小文字混在・値が空でも）があれば 403、無ければ通常処理（不正 JSON でも
    // JSON-RPC の parse error として 200）になることを確認する。ブラウザー経由の攻撃を防ぐ仕組みの検証。
    #[tokio::test]
    async fn origin_header_is_forbidden_but_originless_request_is_unchanged() {
        let _runtime_guard = crate::test_runtime_lock().lock().await;
        let sdk = crate::sdk_adapter::SdkAdapter::load(crate::build_driver_without_cursor())
            .await
            .expect("SDK adapter");
        let without_origin = serve_raw_request(
            sdk.clone(),
            b"POST /mcp HTTP/1.1\r\nAuthorization: Bearer 0123456789abcdef0123456789abcdef\r\nContent-Length: 8\r\nConnection: close\r\n\r\nnot-json",
        )
        .await;
        assert!(without_origin.starts_with("HTTP/1.1 200 OK\r\n"));

        let with_origin = serve_raw_request(
            sdk.clone(),
            b"POST /mcp HTTP/1.1\r\nAuthorization: Bearer 0123456789abcdef0123456789abcdef\r\noRiGiN:\r\nContent-Length: 8\r\nConnection: close\r\n\r\nnot-json",
        )
        .await;
        assert!(with_origin.starts_with("HTTP/1.1 403 Forbidden\r\n"));
        sdk.shutdown().await.expect("SDK shutdown");
    }

    // 【補足】以下 3 つは apply_session_identity のテスト。明示 session はそのまま `_session_id` に写され、
    // session なし・"default" の場合は接続のトランスポートセッション ID が使われることを確認する。
    #[test]
    fn apply_session_identity_mirrors_session_to_session_id() {
        let mut req: Request = serde_json::from_value(json!({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": { "name": "click", "arguments": { "pid": 1, "session": "alpha" } }
        }))
        .unwrap();
        apply_session_identity(&mut req, "http-test");
        let args = req.params.unwrap();
        let args = args.get("arguments").unwrap();
        assert_eq!(args.get("_session_id").unwrap(), "alpha");
        assert_eq!(args.get("session").unwrap(), "alpha");
    }

    #[test]
    fn apply_session_identity_uses_transport_implicit_without_session() {
        let mut req: Request = serde_json::from_value(json!({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": { "name": "list_apps", "arguments": {} }
        }))
        .unwrap();
        apply_session_identity(&mut req, "http-test");
        let args = req.params.unwrap();
        assert_eq!(args["arguments"]["_session_id"], "http-test");
        assert_eq!(args["arguments"]["_transport_session_id"], "http-test");
    }

    #[test]
    fn apply_session_identity_uses_transport_implicit_for_default() {
        let mut req: Request = serde_json::from_value(json!({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": { "name": "list_apps", "arguments": { "session": "default" } }
        }))
        .unwrap();
        apply_session_identity(&mut req, "http-default");
        let args = req.params.unwrap();
        assert_eq!(args["arguments"]["session"], "default");
        assert_eq!(args["arguments"]["_session_id"], "http-default");
        assert_eq!(args["arguments"]["_transport_session_id"], "http-default");
    }

    // 【補足】テレメトリ計測は tools/call（未知のツールでも）にだけ行い、initialize には行わないことを確認する。
    #[test]
    fn http_observes_tool_calls_but_not_initialize_requests() {
        let tool_call: Request = serde_json::from_value(json!({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": { "name": "unknown", "arguments": {} }
        }))
        .unwrap();
        assert!(http_tool_observation_timer(&tool_call, |_| false).is_some());

        let initialize: Request = serde_json::from_value(json!({
            "jsonrpc": "2.0", "id": 2, "method": "initialize", "params": {}
        }))
        .unwrap();
        assert!(http_tool_observation_timer(&initialize, |_| false).is_none());
    }

    // 【補足】ポート設定の解釈: 未設定は無効（None）、正の整数は有効、0 や数値以外はエラー。
    #[test]
    fn configured_port_parses_env() {
        assert_eq!(configured_port_from(None).unwrap(), None);
        assert_eq!(
            configured_port_from(Some("43123".into())).unwrap(),
            Some(43123)
        );
        assert!(configured_port_from(Some("0".into())).is_err());
        assert!(configured_port_from(Some("not-a-port".into())).is_err());
    }

    // 【補足】定数時間比較が、完全一致のみ true、1 文字違い・後ろに余分な文字がある場合は false になることを確認する。
    #[test]
    fn bearer_comparison_requires_the_exact_value() {
        assert!(constant_time_equal(
            "0123456789abcdef0123456789abcdef",
            "0123456789abcdef0123456789abcdef"
        ));
        assert!(!constant_time_equal(
            "0123456789abcdef0123456789abcdee",
            "0123456789abcdef0123456789abcdef"
        ));
        assert!(!constant_time_equal(
            "0123456789abcdef0123456789abcdef-extra",
            "0123456789abcdef0123456789abcdef"
        ));
    }

    // 【補足】トークン未設定・短すぎ・空白入りはエラー（安全側に倒す）、正しい形式は受理されることを確認する。
    #[test]
    fn configured_auth_token_fails_closed() {
        assert!(configured_auth_token_from(None).is_err());
        assert!(configured_auth_token_from(Some("too-short".into())).is_err());
        assert!(
            configured_auth_token_from(Some("0123456789abcdef 123456789abcdef".into())).is_err()
        );
        assert_eq!(
            configured_auth_token_from(Some("0123456789abcdef0123456789abcdef".into())).unwrap(),
            "0123456789abcdef0123456789abcdef"
        );
    }

    // 【補足】HTTP 経由の tools/list 応答が、SdkAdapter が持つツール一覧と同一であることを確認する
    // （トランスポートによってツール一覧が食い違わないことの保証）。
    #[tokio::test]
    async fn http_tools_list_is_the_sdk_inventory() {
        let _runtime_guard = crate::test_runtime_lock().lock().await;
        let sdk = crate::sdk_adapter::SdkAdapter::load(crate::build_driver_without_cursor())
            .await
            .expect("SDK adapter");
        let expected = sdk.tools_list();
        let response = dispatch(
            br#"{"jsonrpc":"2.0","id":7,"method":"tools/list","params":{}}"#,
            &sdk,
            "http-test",
        )
        .await
        .expect("JSON-RPC response");
        let response: serde_json::Value = serde_json::from_str(&response).expect("response JSON");
        assert_eq!(response["result"]["tools"], expected["tools"]);
        sdk.shutdown().await.expect("SDK shutdown");
    }

    // 【補足】誤ったトークンでは JSON-RPC 処理に入る前に 401 が返ることを確認する。
    #[tokio::test]
    async fn invalid_bearer_receives_401_before_json_rpc_dispatch() {
        let _runtime_guard = crate::test_runtime_lock().lock().await;
        let sdk = crate::sdk_adapter::SdkAdapter::load(crate::build_driver_without_cursor())
            .await
            .expect("SDK adapter");
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server_sdk = sdk.clone();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            serve_conn(
                stream,
                server_sdk,
                Arc::<str>::from("0123456789abcdef0123456789abcdef"),
            )
            .await
            .unwrap();
        });
        let mut client = TcpStream::connect(address).await.unwrap();
        client
            .write_all(
                b"POST /mcp HTTP/1.1\r\nAuthorization: Bearer wrong\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
            )
            .await
            .unwrap();
        let mut response = Vec::new();
        client.read_to_end(&mut response).await.unwrap();
        let response = String::from_utf8(response).unwrap();
        assert!(response.starts_with("HTTP/1.1 401 Unauthorized\r\n"));
        assert!(response.contains("Authentication required"));
        server.await.unwrap();
        sdk.shutdown().await.expect("SDK shutdown");
    }
}
