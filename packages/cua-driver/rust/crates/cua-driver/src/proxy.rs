//! Stdio MCP adapters for direct SDK-owned and service-owned runtimes.
//!
//! The client side always sees a normal stdio server. Depending on platform
//! and explicit launch options, this adapter either owns the SDK runtime
//! directly or forwards to a service that owns it.
//!
//! On macOS the CLI can ensure a daemon is running under `LaunchServices`
//! (which gives it the right TCC attribution). Embedded hosts may also start a
//! private service explicitly. The MCP client never sees that ownership
//! boundary — it receives the same JSON-RPC envelope.
//!
//! Why this lives in `cua-driver` and not `mcp-server`:
//!   `cua_driver_core::server` defines the shared JSON-RPC protocol. The
//!   proxy speaks that protocol on the client side, while the server side is the daemon's
//!   line-delimited JSON UDS protocol, owned by `crate::serve`.
//!   Putting the proxy here avoids `mcp-server → cua-driver` reverse
//!   coupling.
//!
//! SDK が直接所有するランタイムとサービスが所有するランタイムを、MCP の標準入出力に接続するアダプター。
//!
//! クライアントからは、常に通常の標準入出力サーバーに見える。
//! プラットフォームと明示的に指定された起動オプションに応じて、アダプターが SDK ランタイムを
//! 直接所有する場合と、ランタイムを所有するサービスに要求を転送する場合がある。
//!
//! macOS では、CLI はデーモンが `LaunchServices` のもとで動作するようにできる。
//! これにより、TCC は権限の帰属先を正しく判定できる。
//! 組み込みホストが専用のサービスを明示的に起動することもできる。
//! どちらの場合も MCP クライアントが受け取る JSON-RPC メッセージの
//! 形式は同じで、ランタイムの所有者の違いは見えない。
//!
//! この処理を `cua-driver` に置く理由。
//! `cua_driver_core::server` は共通の JSON-RPC プロトコルを
//! 定義しており、プロキシはクライアント側でそのプロトコルを使う。
//! 一方、サーバー側で使うのは `crate::serve` が担当するデーモンの
//! プロトコルで、Unix ドメインソケット上で改行区切りの JSON をやり取りする。
//! ここに置くことで `mcp-server → cua-driver` の逆向きの依存を避けられる。

use std::sync::Arc;

use cua_driver_core::policy::{authorize_tool_call, validate_configured_policy};
use cua_driver_core::protocol::{initialize_result, Request, Response};
use cua_driver_core::server::{
    observe_proxy_session_started, observe_proxy_tool_completed, tool_observation_timer,
    StdioExecutionPath,
};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tracing::{debug, error, warn};

use crate::serve::{is_daemon_listening, send_request, DaemonRequest, ToolObservationOrigin};

/// Run stdio MCP directly over an SDK-owned runtime.
///
/// Windows and Linux use this when no explicit service endpoint was selected.
/// The runtime lives exactly as long as stdin: EOF ends every observed public
/// session, drains admitted work through `shutdown`, and releases process
/// ownership before returning.
///
/// SDK が所有するランタイム上で、標準入出力を使う MCP を直接実行する。
///
/// Windows と Linux では、接続先サービスが明示されていない場合にこの経路を使う。
/// ランタイムの寿命は標準入力と一致する。
/// EOF を受けると、それまでに確認したすべての公開セッションを終了し、`shutdown` で
/// 受け付け済みの処理が終わるのを待ち、プロセスの所有権を解放してから戻る。
pub async fn run_direct(driver: Arc<cua_driver_sdk::CuaDriver>) -> anyhow::Result<()> {
    // Direct stdio is an action endpoint just like `serve`; enforce the same
    // admin lock, bounded-manifest approval/expiry, and legacy-approval
    // consistency before the first request can be read.
    // 標準入出力で直接受け付ける場合も、`serve` と同じく操作の実行を担う。
    // 最初の要求を読み取る前に、管理者ロック、範囲を限定したマニフェストの
    // 承認と有効期限、旧方式の承認との整合性について、同じ検査を行う。
    cua_driver_core::authorization::validate_startup_authorization()?;
    validate_configured_policy()?;
    let sdk = crate::sdk_adapter::SdkAdapter::load(driver.clone()).await?;
    let stdin = tokio::io::stdin();
    let stdout = tokio::io::stdout();
    let mut reader = BufReader::new(stdin);
    let mut writer = tokio::io::BufWriter::new(stdout);
    let mut line = String::new();
    let mut session_observed = false;
    let transport_session = format!("mcp-{}", uuid::Uuid::new_v4());
    struct DirectTransportCleanup {
        sdk: Arc<crate::sdk_adapter::SdkAdapter>,
        transport_session: String,
    }
    impl Drop for DirectTransportCleanup {
        fn drop(&mut self) {
            self.sdk.end_transport_sessions(&self.transport_session);
        }
    }
    let _cleanup = DirectTransportCleanup {
        sdk: sdk.clone(),
        transport_session: transport_session.clone(),
    };

    loop {
        line.clear();
        if reader.read_line(&mut line).await? == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let response = match serde_json::from_str::<Request>(trimmed) {
            Err(error) => {
                error!("JSON parse error: {error}");
                Response::parse_error()
            }
            Ok(request) if request.is_notification() => continue,
            Ok(mut request) => {
                apply_direct_session_identity(&mut request, &transport_session);
                let initialize_metadata = (!session_observed)
                    .then(|| request.initialize_metadata())
                    .flatten();
                let session_context = request.tool_call().ok().and_then(|call| {
                    sdk.begin_tool_call(
                        &call.name,
                        &call.args,
                        cua_driver_core::session::SessionTransport::McpStdio,
                        cua_driver_core::session::SessionClientKind::Mcp,
                    )
                });
                let timer = tool_observation_timer(
                    &request,
                    |name| sdk.is_known_tool(name),
                    StdioExecutionPath::DirectDaemon,
                );
                let id = request.id.clone().unwrap_or(serde_json::Value::Null);
                let response = cua_driver_core::server::handle_request_with_transport_session(
                    request,
                    id,
                    sdk.as_ref(),
                    &transport_session,
                )
                .await;
                if let Some(metadata) = initialize_metadata {
                    observe_proxy_session_started(metadata);
                    session_observed = true;
                }
                if let Some(timer) = timer {
                    let outcome = timer.finish(&response);
                    if let Some(context) = session_context {
                        context.complete(&outcome);
                    }
                    observe_proxy_tool_completed(outcome);
                }
                response
            }
        };
        let serialized = serde_json::to_string(&response).unwrap_or_else(|error| {
            format!(
                r#"{{"jsonrpc":"2.0","id":null,"error":{{"code":-32603,"message":"serialize error: {error}"}}}}"#
            )
        });
        writer.write_all(serialized.as_bytes()).await?;
        writer.write_all(b"\n").await?;
        writer.flush().await?;
    }

    sdk.shutdown().await.map_err(anyhow::Error::msg)
}

fn apply_direct_session_identity(request: &mut Request, transport_session: &str) {
    let Some(arguments) = request
        .params
        .as_mut()
        .and_then(|params| params.get_mut("arguments"))
        .and_then(serde_json::Value::as_object_mut)
    else {
        return;
    };
    let effective = arguments
        .get("session")
        .and_then(serde_json::Value::as_str)
        .filter(|session| !session.is_empty() && *session != "default")
        .unwrap_or(transport_session)
        .to_owned();
    arguments.insert("_session_id".into(), serde_json::Value::String(effective));
    arguments.insert(
        "_transport_session_id".into(),
        serde_json::Value::String(transport_session.to_owned()),
    );
}

/// Run the MCP stdio proxy. Reads JSON-RPC lines from stdin, forwards
/// the body of each `tools/list` / `tools/call` to the daemon at
/// `socket_path`, and writes the daemon's response back as a proper
/// JSON-RPC envelope.
///
/// Implements the core protocol's EOF, parse-error, notification, and
/// response rules while forwarding method dispatch to the daemon.
///
/// Fails fast if the daemon isn't reachable, so MCP clients see a
/// clear startup error instead of a "successful" handshake that
/// advertises zero tools and then errors on every call. Matches
/// Swift `makeProxy`'s `fetchProxyToolList` pre-check.
///
/// MCP の標準入出力プロキシを実行する。
/// 標準入力から JSON-RPC を 1 行ずつ読み、各 `tools/list` と `tools/call` の要求本体を
/// `socket_path` にあるデーモンへ転送し、その応答を JSON-RPC の形式に整えて書き戻す。
///
/// メソッドの実行をデーモンへ委ねつつ、EOF、解析エラー、通知、応答についてはコアプロトコルの規則に従う。
///
/// デーモンに接続できなければ起動時点でエラーを返す。
/// これにより、ツールが 0 件のままハンドシェイクだけが成功し、その後のすべての
/// 呼び出しに失敗する事態を避け、MCP クライアントに起動失敗を明示できる。
/// Swift の `makeProxy` が `fetchProxyToolList` で行う事前確認に対応する。
pub async fn run_proxy(socket_path: String) -> anyhow::Result<()> {
    validate_configured_policy()?;
    if !is_daemon_listening(&socket_path) {
        anyhow::bail!(
            "cua-driver-rs daemon not reachable on {socket_path}. Start it \
             with `open -n -g -a QwenCuaDriver --args serve` and retry."
        );
    }
    // A selected service may outlive the CLI package that launched this
    // proxy. Refuse an incompatible contract before creating the control
    // binding or forwarding any action.
    // 選択されたサービスは、このプロキシを起動した CLI パッケージより長く稼働することがある。
    // 制御接続を確立したり操作を転送したりする前に、互換性のない契約を拒否する。
    let compatibility_client = cua_driver_sdk::CuaDriver::connect(Some(socket_path.clone()))?;
    compatibility_client.metadata().await?;

    // Mint this MCP session's identity once at proxy startup. One proxy process
    // == one MCP session; the daemon outlives it. We stamp this id on every
    // forwarded request so the daemon can OWN and CLEAN UP this session's
    // state (recording, config overrides) and tear it down on disconnect via
    // a `session_end` signal. Dep-free `pid + start-nanos` is sufficient for
    // daemon-local uniqueness over this proxy's lifetime (no `uuid` crate dep
    // for one mint).
    // この MCP セッションの ID はプロキシの起動時に一度だけ発行する。
    // プロキシの 1 プロセスが MCP の 1 セッションに対応し、デーモンはその終了後も存続する。
    // 転送する各要求にこの ID を付けることで、デーモンは録画や設定の上書きなどを
    // セッションにひも付けて管理し、切断時に `session_end` を受けて後片付けできる。
    // このプロキシの存続中にデーモン内で一意であればよいので、依存の要らない `pid + start-nanos` で足りる。
    // 一度の ID 発行のために `uuid` クレートを追加する必要はない。
    let session_id = mint_session_id();
    debug!(session_id = %session_id, "proxy session minted");

    // Open ONE long-lived "control" connection to the daemon and hold it open
    // for this proxy's entire lifetime (separate from the per-call connections
    // that `send_request` opens and closes per tool call). It sends a single
    // `session_begin` line and then parks reading — it never writes again and
    // never closes until this process dies.
    //
    // This is the reaper: when the proxy exits (graceful stdin EOF) OR is
    // SIGKILLed/crashes, the kernel closes this socket; the daemon's
    // per-connection reader hits EOF and fires `session_end` for `session_id`,
    // tearing down every piece of state this session owns (overlay cursor,
    // config overrides, recording). Liveness is connection-based, so an
    // alive-but-idle session — one issuing zero tool calls — is never reaped:
    // its control connection stays parked open.
    //
    // The daemon must acknowledge `session_begin` before the proxy accepts tool
    // calls. Besides lifecycle cleanup, that registered control channel is the
    // trust boundary used by destructive `browser_prepare` calls.
    // デーモンへの制御接続を 1 本だけ開き、プロキシの存続中は開いたままにする。
    // `send_request` がツール呼び出しごとに開閉する接続とは別に保つ。
    // `session_begin` を 1 行送信した後は読み取り待ちに入り、
    // それ以降は書き込まず、このプロセスが終了するまで閉じない。
    //
    // この接続で終了したセッションを検知する。
    // 標準入力の EOF でプロキシが正常終了した場合も、
    // SIGKILL やクラッシュで停止した場合も、カーネルがソケットを閉じる。
    // デーモンではこの接続の読み取り側が EOF を受け、該当する `session_id` の `session_end` を発行し、
    // オーバーレイカーソル、設定の上書き、録画など、セッションが所有するすべての状態を片付ける。
    // 生存確認は接続に基づくので、ツールを一度も呼んでいない待機中の
    // セッションも、制御接続が開いている限り回収されない。
    //
    // デーモンから `session_begin` の確認応答を受けた後で、プロキシがツール呼び出しを受け付ける。
    // 登録された制御接続は、セッション終了時の後片付けに使うほか、
    // 破壊的な `browser_prepare` の呼び出しで信頼の境界にもなる。
    let (control_ready_tx, control_ready_rx) = tokio::sync::oneshot::channel();
    {
        let socket = socket_path.clone();
        let sid = session_id.clone();
        tokio::spawn(async move {
            run_control_connection(socket, sid, control_ready_tx).await;
        });
    }
    tokio::time::timeout(std::time::Duration::from_secs(4), control_ready_rx)
        .await
        .map_err(|_| anyhow::anyhow!("daemon did not acknowledge the MCP control session"))?
        .map_err(|_| anyhow::anyhow!("daemon control session closed before acknowledgement"))?;

    // Cache the tool list once at startup. The daemon's registry is
    // static for the lifetime of the daemon, so polling on every
    // `tools/list` would waste a round-trip per call. Swift does the
    // same caching in `fetchProxyToolList`.
    // 起動時にツール一覧を一度だけキャッシュする。
    // デーモンのレジストリはその存続中に変わらないため、
    // `tools/list` のたびに照会すると毎回余分な往復が発生する。
    // Swift でも `fetchProxyToolList` で同様にキャッシュする。
    let (cached_tools_list, daemon_observes_tool_calls) =
        fetch_tools_list_from_daemon(&socket_path, &session_id)?;
    let cached_tools_list = Arc::new(cached_tools_list);

    let stdin = tokio::io::stdin();
    let stdout = tokio::io::stdout();
    run_proxy_io(
        BufReader::new(stdin),
        tokio::io::BufWriter::new(stdout),
        &socket_path,
        &cached_tools_list,
        &session_id,
        daemon_observes_tool_calls,
    )
    .await
}

/// Run the service-owned stdio loop over caller-provided I/O.
///
/// A clean reader EOF must return `Ok(())` promptly. The caller then drops the
/// persistent control connection, allowing the daemon to reap the MCP session
/// and its recording, preview, and overlay state (issue #2002).
///
/// 呼び出し元から渡された入出力を使い、サービスが所有するランタイム用の標準入出力ループを実行する。
///
/// 読み取り側が正常に EOF に達したら、速やかに `Ok(())` を返す。
/// その後、呼び出し元が永続的な制御接続を解放すると、デーモンは MCP セッションと、
/// それに属する録画、プレビュー、オーバーレイの状態を片付けられる（#2002）。
async fn run_proxy_io<R, W>(
    mut reader: R,
    mut writer: W,
    socket_path: &str,
    cached_tools_list: &Arc<serde_json::Value>,
    session_id: &str,
    daemon_observes_tool_calls: bool,
) -> anyhow::Result<()>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let mut line = String::new();
    let mut session_observed = false;

    loop {
        line.clear();
        let n = reader.read_line(&mut line).await?;
        if n == 0 {
            break; // EOF — MCP client disconnected (stdin closed).
                   // EOF を受け取った。
                   // MCP クライアントが切断し、標準入力が閉じた。
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        debug!(raw = trimmed, "→ proxy request");

        let response = match serde_json::from_str::<Request>(trimmed) {
            Err(e) => {
                error!("JSON parse error: {e}");
                Response::parse_error()
            }
            Ok(req) if req.is_notification() => {
                // Notifications are intentionally dropped by the stdio adapter.
                // 標準入出力アダプターは通知を意図的に破棄する。
                continue;
            }
            Ok(req) => {
                let initialize_metadata = (!session_observed)
                    .then(|| req.initialize_metadata())
                    .flatten();
                let session_context = (!daemon_observes_tool_calls)
                    .then(|| {
                        req.tool_call().ok().and_then(|call| {
                            let known_tool = proxy_knows_tool(cached_tools_list, &call.name);
                            cua_driver_core::session::begin_tool_call(
                                &call.name,
                                &call.args,
                                known_tool,
                                cua_driver_core::session::SessionTransport::McpStdio,
                                cua_driver_core::session::SessionClientKind::Mcp,
                            )
                        })
                    })
                    .flatten();
                let tool_timer = (!daemon_observes_tool_calls)
                    .then(|| {
                        tool_observation_timer(
                            &req,
                            |name| proxy_knows_tool(cached_tools_list, name),
                            StdioExecutionPath::DaemonProxy,
                        )
                    })
                    .flatten();
                let id = req.id.clone().unwrap_or(serde_json::Value::Null);
                let response = handle_proxy_request(
                    req,
                    id,
                    socket_path,
                    cached_tools_list,
                    session_id,
                    daemon_observes_tool_calls,
                )
                .await;
                if let Some(metadata) = initialize_metadata {
                    observe_proxy_session_started(metadata);
                    session_observed = true;
                }
                if let Some(timer) = tool_timer {
                    let outcome = timer.finish(&response);
                    if let Some(context) = session_context {
                        context.complete(&outcome);
                    }
                    observe_proxy_tool_completed(outcome);
                }
                response
            }
        };

        let serialized = serde_json::to_string(&response).unwrap_or_else(|e| {
            format!(
                r#"{{"jsonrpc":"2.0","id":null,"error":{{"code":-32603,"message":"serialize error: {e}"}}}}"#
            )
        });
        debug!(raw = %serialized, "← proxy response");

        writer.write_all(serialized.as_bytes()).await?;
        writer.write_all(b"\n").await?;
        writer.flush().await?;
    }

    // Reached on a clean stdin EOF (the `n == 0` break above) — the normal
    // "MCP client disconnected" seam. Session teardown is NO LONGER done here:
    // it's fully subsumed by the persistent control connection spawned at
    // startup. On any proxy exit — graceful stdin EOF (this path), an I/O
    // error propagated via `?`, OR a SIGKILL/crash — the kernel closes the
    // control socket, the daemon's reader hits EOF, and it fires
    // `session_end(session_id)` once (idempotent). That single path reliably
    // covers the ungraceful-death case the old best-effort exit hook missed.
    // 標準入力の正常な EOF で、上の `n == 0` の分岐からループを抜ける。
    // これは MCP クライアントが通常どおり切断した場合の経路。
    // セッション終了処理は起動時から維持している制御接続がすべて担当する。
    // この EOF による正常終了でも、`?` が伝える入出力エラーでも、SIGKILL やクラッシュでも、カーネルが
    // 制御ソケットを閉じ、デーモンの読み取り側が EOF を受けて `session_end(session_id)` を一度発行する。
    // この処理は冪等で、従来の終了フックで拾えなかった異常終了も同じ経路で確実に扱える。
    Ok(())
}

fn proxy_knows_tool(cached_tools_list: &serde_json::Value, name: &str) -> bool {
    if name == "type_text_chars" {
        return true;
    }
    cached_tools_list
        .get("tools")
        .and_then(serde_json::Value::as_array)
        .is_some_and(|tools| {
            tools
                .iter()
                .any(|tool| tool.get("name").and_then(serde_json::Value::as_str) == Some(name))
        })
}

/// Own the proxy's single long-lived control connection. Connects directly to
/// the daemon socket (its OWN async open — `send_request` is sync, blocking,
/// and one-shot, so it cannot be reused here), sends one `session_begin` line
/// carrying `session_id`, then parks in a read loop until the connection
/// closes. It never writes again. The daemon records `session_id` from
/// `session_begin` and fires `session_end` when this connection EOFs — which
/// the kernel triggers on proxy exit AND on kill -9.
///
/// On any read result/error (daemon-side close, broken pipe), the loop exits
/// and the task ends; the proxy keeps running on its per-call connections. A
/// connect failure (racing daemon startup) is logged and swallowed — it must
/// not bail the proxy.
///
/// プロキシが存続する間、1 本の制御接続を管理する。
/// デーモンのソケットには専用の非同期処理で直接接続する。
/// `send_request` は同期的にブロックし、要求ごとに接続を閉じるため、ここには流用できない。
/// `session_id` を含む `session_begin` を 1 行だけ送信し、
/// 以降は書き込まず、接続が閉じるまで読み取りループで待機する。
/// デーモンは `session_begin` からその ID を記録し、この接続で EOF を受けると `session_end` を発行する。
/// プロキシの正常終了でも強制終了（kill -9）でも、カーネルによって EOF が届く。
///
/// 読み取りが結果またはエラーを返すと（デーモン側の
/// 切断やパイプの切断など）、ループを抜けてタスクが終了する。
/// プロキシは呼び出しごとの接続で動作を続ける。
/// デーモンの起動と行き違いになって接続に失敗した場合は
/// ログに記録し、エラーを伝播させず、プロキシを終了させない。
async fn run_control_connection(
    socket_path: String,
    session_id: String,
    control_ready: tokio::sync::oneshot::Sender<()>,
) {
    let begin = DaemonRequest {
        method: "session_begin".into(),
        name: None,
        args: None,
        session_id: Some(session_id.clone()),
        observation_origin: None,
        client_kind: None,
    };
    let line = match serde_json::to_string(&begin) {
        Ok(s) => s + "\n",
        Err(e) => {
            warn!("control connection: serialize session_begin failed: {e}");
            return;
        }
    };

    #[cfg(unix)]
    {
        use tokio::net::UnixStream;
        // Retry the connect briefly — the daemon may still be spinning up
        // (mirrors the windows pipe-open retry below). The is_daemon_listening
        // precheck makes the window tiny, but keep both paths symmetric.
        // デーモンがまだ起動中の可能性があるため、短時間だけ接続を再試行する。
        // 下にある Windows のパイプを開く処理と同じ。
        // `is_daemon_listening` の事前確認により行き違いが起きる時間はごく短いが、両経路の挙動をそろえる。
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        let mut stream = loop {
            match UnixStream::connect(&socket_path).await {
                Ok(s) => break s,
                Err(_) if std::time::Instant::now() < deadline => {
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
                Err(e) => {
                    debug!(session_id = %session_id, "control connect failed (daemon starting?): {e}");
                    return;
                }
            }
        };
        if let Err(e) = stream.write_all(line.as_bytes()).await {
            debug!("control connection: write session_begin failed: {e}");
            return;
        }
        let _ = stream.flush().await;
        debug!(session_id = %session_id, "control connection established (session_begin sent)");

        // Park: read until the daemon closes (it ACKs session_begin then keeps
        // the conn open; we drain anything and only return on EOF/error). The
        // proxy never writes here again — the connection lives until process
        // death, when the kernel closes it and the daemon reaps the session.
        // デーモンが接続を閉じるまで読み取って待機する。
        // デーモンは session_begin に応答した後も接続を開いたままにする
        // ので、届いたものを読み捨て、EOF またはエラーのときだけ戻る。
        // ここから先、プロキシは書き込まない。
        // プロセスの終了時にカーネルがこの接続を閉じると、デーモンがセッションを片付ける。
        let mut reader = BufReader::new(stream);
        let mut buf = String::new();
        match reader.read_line(&mut buf).await {
            Ok(0) | Err(_) => return,
            Ok(_) => {
                let _ = control_ready.send(());
            }
        }
        loop {
            buf.clear();
            match reader.read_line(&mut buf).await {
                // デーモンが接続を閉じたかエラーが発生したので、このタスクは終了する。
                // 確認応答や予期せず届いた行は読み捨て、引き続き待機する。
                Ok(0) | Err(_) => break, // daemon closed or error — task done.
                Ok(_) => continue,       // ACK / stray line — ignore, keep parked.
            }
        }
        debug!(session_id = %session_id, "control connection closed");
    }

    #[cfg(all(not(unix), target_os = "windows"))]
    {
        use tokio::net::windows::named_pipe::ClientOptions;
        // Retry the pipe open briefly — the daemon may still be spinning up its
        // next instance (mirrors send_request's open-retry).
        // デーモンが次のパイプインスタンスをまだ用意している場合があるので、短時間だけパイプを開き直す。
        // send_request の再試行と同様。
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        let client = loop {
            match ClientOptions::new().open(&socket_path) {
                Ok(c) => break Some(c),
                Err(_) if std::time::Instant::now() < deadline => {
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
                Err(e) => {
                    debug!(session_id = %session_id, "control pipe open failed (daemon starting?): {e}");
                    break None;
                }
            }
        };
        let mut client = match client {
            Some(c) => c,
            None => return,
        };
        if let Err(e) = client.write_all(line.as_bytes()).await {
            debug!("control connection: write session_begin failed: {e}");
            return;
        }
        let _ = client.flush().await;
        debug!(session_id = %session_id, "control connection established (session_begin sent)");

        let mut reader = BufReader::new(client);
        let mut buf = String::new();
        match reader.read_line(&mut buf).await {
            Ok(0) | Err(_) => return,
            Ok(_) => {
                let _ = control_ready.send(());
            }
        }
        loop {
            buf.clear();
            match reader.read_line(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(_) => continue,
            }
        }
        debug!(session_id = %session_id, "control connection closed");
    }

    #[cfg(all(not(unix), not(target_os = "windows")))]
    {
        let _ = (line, session_id, socket_path, control_ready);
    }
}

/// Mint a session id unique among the live proxies sharing one daemon, for the
/// lifetime of this proxy process. `pid + process-start nanos` is dep-free and
/// sufficient: two proxies can't share a pid concurrently, and the nanos guard
/// disambiguates pid reuse across the daemon's lifetime. We deliberately avoid
/// the `uuid` crate — a single v4 mint isn't worth a new dependency.
///
/// 同じデーモンを共有して稼働しているプロキシの間で、この
/// プロセスの存続中に一意となるセッション ID を発行する。
/// `pid + process-start nanos` で足り、追加の依存も要らない。
/// 2 つのプロキシが同時に同じ PID を持つことはなく、デーモンの
/// 稼働中に PID が再利用されても、起動時刻のナノ秒値で区別できる。
/// v4 の ID を一度発行するために、新たに `uuid` クレートを導入することは避けている。
fn mint_session_id() -> String {
    let pid = std::process::id();
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("mcp-{pid}-{nanos}")
}

/// One-shot daemon `list` over the UDS, reshaped into a MCP
/// `tools/list` result. The daemon now returns the full ToolDef
/// (`name`, `description`, `input_schema`, annotation hints) per
/// commit 3's `serve.rs` change.
///
/// Unix ドメインソケットを通じてデーモンの `list` を一度だけ呼び、MCP の `tools/list` の結果に整形する。
/// 3 番目のコミットで `serve.rs` が変更され、デーモンは完全な ToolDef（`name`、
/// `description`、`input_schema`、注釈ヒント）を返すようになった。
fn fetch_tools_list_from_daemon(
    socket_path: &str,
    session_id: &str,
) -> anyhow::Result<(serde_json::Value, bool)> {
    let req = DaemonRequest {
        method: "list".into(),
        name: None,
        args: None,
        session_id: Some(session_id.to_owned()),
        observation_origin: None,
        client_kind: None,
    };
    let resp = send_request(socket_path, &req)?;
    if !resp.ok {
        anyhow::bail!(
            "daemon refused tool list on {socket_path}: {}",
            resp.error.unwrap_or_else(|| "(no error message)".into())
        );
    }
    let result = resp
        .result
        .ok_or_else(|| anyhow::anyhow!("daemon list response missing `result` field"))?;
    let tools_array = result
        .get("tools")
        .and_then(|v| v.as_array())
        .ok_or_else(|| anyhow::anyhow!("daemon list response missing `tools` array"))?;

    // Reshape the daemon's `{name, description, input_schema, output_schema,
    // read_only, ..., capabilities}` envelope into MCP's `{name, description,
    // inputSchema, outputSchema, annotations: {...}, capabilities}` shape.
    // Same translation `ToolDef::to_list_entry` defines for the core protocol.
    //
    // `capabilities` is passed through verbatim when the daemon
    // provides it; older daemons that don't emit the field fall back
    // to a name-keyed lookup so the proxy still surfaces capability
    // metadata without an extra round-trip.
    // デーモンの応答形式
    // `{name, description, input_schema, output_schema, read_only, ..., capabilities}` を MCP の
    // `{name, description, inputSchema, outputSchema, annotations: {...}, capabilities}` に変換する。
    // コアプロトコルで `ToolDef::to_list_entry` が定めている変換と同じ。
    //
    // デーモンが `capabilities` を返せばそのまま渡す。
    // 古いデーモンがこのフィールドを返さない場合は名前をキーに検索するため、
    // デーモンとの往復を増やさず、プロキシから機能のメタデータを提供できる。
    let mcp_tools: Vec<serde_json::Value> = tools_array
        .iter()
        .map(|t| {
            let name = t.get("name").cloned().unwrap_or(serde_json::Value::Null);
            let description = t
                .get("description")
                .cloned()
                .unwrap_or(serde_json::Value::String(String::new()));
            let input_schema = t
                .get("input_schema")
                .cloned()
                .unwrap_or_else(|| serde_json::json!({"type": "object", "properties": {}}));
            let read_only = t
                .get("read_only")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let destructive = t
                .get("destructive")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let idempotent = t
                .get("idempotent")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let open_world = t
                .get("open_world")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let capabilities = t
                .get("capabilities")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_else(|| {
                    // Fallback: derive from the centralised name + schema
                    // resolver. Keeps the proxy compatible with daemon
                    // builds that pre-date the capabilities field.
                    // フィールドがない場合は、名前とスキーマを受け取る共通のリゾルバーから機能情報を導く。
                    // これで capabilities フィールド導入前のデーモンとも互換性を保てる。
                    name.as_str()
                        .map(|name| {
                            cua_driver_core::tool::advertised_capabilities_for(name, &input_schema)
                        })
                        .unwrap_or_default()
                        .into_iter()
                        .map(serde_json::Value::String)
                        .collect()
                });
            let risk = t.get("risk").cloned().unwrap_or_else(|| {
                name.as_str()
                    .map(cua_driver_core::authorization::risk_metadata_json)
                    .unwrap_or_else(|| {
                        serde_json::json!({
                            "class": "unclassified",
                            "enforcement": "metadata_only",
                            "operation_sensitive": false,
                            "version": cua_driver_core::authorization::RISK_METADATA_VERSION,
                        })
                    })
            });
            let mut tool = serde_json::json!({
                "name": name,
                "description": description,
                "inputSchema": input_schema,
                "annotations": {
                    "readOnlyHint": read_only,
                    "destructiveHint": destructive,
                    "idempotentHint": idempotent,
                    "openWorldHint": open_world,
                },
                "capabilities": capabilities,
                "risk": risk,
            });
            // Do not derive a new schema when an older daemon omitted it:
            // mixed-version proxies must advertise only the result contract
            // that the executing daemon actually owns.
            // 古いデーモンがスキーマを省略した場合は、新しいスキーマを推定しない。
            // バージョンが異なる構成では、プロキシが公開してよいのは
            // 実行を担当するデーモンが実際に保証する結果の契約だけ。
            if let Some(output_schema) = t.get("output_schema") {
                tool.as_object_mut()
                    .expect("MCP tool entry is an object")
                    .insert("outputSchema".into(), output_schema.clone());
            }
            tool
        })
        .collect();

    // `capability_version` and `schema_version` are passed through
    // when the daemon emits them; older daemons fall back to the
    // proxy's compiled-in `CAPABILITY_VERSION` so MCP clients always
    // see the envelope keys.
    // デーモンが `capability_version` と `schema_version` を返せば、そのまま渡す。
    // 古いデーモンではプロキシに組み込まれた `CAPABILITY_VERSION` を使い、
    // MCP クライアントが受け取る応答に常にこれらのキーが含まれるようにする。
    let capability_version = result
        .get("capability_version")
        .cloned()
        .unwrap_or_else(|| {
            serde_json::Value::String(cua_driver_core::tool::CAPABILITY_VERSION.to_owned())
        });
    let schema_version = result.get("schema_version").cloned().unwrap_or_else(|| {
        serde_json::Value::String(cua_driver_core::tool::TOOLS_LIST_SCHEMA_VERSION.to_owned())
    });

    let daemon_observes_tool_calls = daemon_owns_tool_observation(&result);

    Ok((
        serde_json::json!({
            "tools": mcp_tools,
            "capability_version": capability_version,
            "schema_version": schema_version,
        }),
        daemon_observes_tool_calls,
    ))
}

fn daemon_owns_tool_observation(result: &serde_json::Value) -> bool {
    result
        .get("tool_observation_owner")
        .and_then(serde_json::Value::as_str)
        == Some("daemon")
}

/// JSON-RPC method dispatcher for the proxy. Mirrors
/// `cua_driver_core::server::handle_request`:
/// - `initialize` → static `initialize_result()` (same envelope as the core
///   protocol server; the daemon's identity is hidden from the MCP client).
/// - `tools/list` → return the cached daemon tool list.
/// - `tools/call` → forward to the daemon and reshape the response into MCP's
///   `CallTool.Result`.
/// - other → method-not-found.
///
/// プロキシの JSON-RPC メソッドを振り分ける。
/// 振る舞いは `cua_driver_core::server::handle_request` に合わせる。
/// - `initialize` は静的な `initialize_result()` を返す。
///   コアプロトコルサーバーと同じ応答形式で、デーモンの識別情報は MCP クライアントには見えない。
/// - `tools/list` はキャッシュ済みのデーモンのツール一覧を返す。
/// - `tools/call` はデーモンに転送し、応答を MCP の `CallTool.Result` に変換する。
/// - それ以外はメソッドが見つからないというエラーを返す。
async fn handle_proxy_request(
    req: Request,
    id: serde_json::Value,
    socket_path: &str,
    cached_tools_list: &Arc<serde_json::Value>,
    session_id: &str,
    daemon_observes_tool_calls: bool,
) -> Response {
    match req.method.as_str() {
        "initialize" => Response::ok(id, initialize_result()),

        "tools/list" => Response::ok(id, (**cached_tools_list).clone()),

        "tools/call" => match req.tool_call() {
            Err(e) => Response::error(id, -32602, format!("Invalid params: {e}")),
            Ok(call) => {
                if let Err(error) = authorize_tool_call(&call.name, &call.args) {
                    if cua_driver_contract::computer_use::is_app_call(&call.name, &call.args) {
                        return Response::ok(
                            id,
                            serde_json::to_value(
                                cua_driver_core::protocol::ToolResult::computer_use_error(
                                    "permission_denied",
                                    error.to_string(),
                                    false,
                                ),
                            )
                            .expect("serializable tool result"),
                        );
                    }
                    return Response::error(id, -32603, error.to_string());
                }
                forward_tool_call(
                    id,
                    call.name,
                    call.args,
                    socket_path,
                    session_id,
                    daemon_observes_tool_calls,
                )
                .await
            }
        },

        other => {
            warn!(method = other, "unknown method");
            Response::method_not_found(id, other)
        }
    }
}

/// Forward a single MCP `tools/call` to the daemon as a `call`
/// request, then translate the `DaemonResponse` back into an MCP
/// `CallTool.Result` envelope.
///
/// Error mapping:
///   - Tool ran and reported failure (`!resp.ok`, including unknown
///     tool / bad params) → JSON-RPC success with `result.isError =
///     true`. Mirrors the core protocol's tool-error envelope.
///   - Transport failure (UDS unreachable, decode error, blocking
///     task panic) → JSON-RPC error (`-32603`), because the MCP
///     client really does need to distinguish "tool said no" from
///     "I couldn't reach the tool at all."
///
/// MCP の `tools/call` 1 件を `call` 要求としてデーモンに転送し、
/// 返ってきた `DaemonResponse` を MCP の `CallTool.Result` の形式に変換する。
///
/// エラーは次のように対応付ける。
/// - ツールを呼び出して失敗が報告された場合（`!resp.ok`。
///   未知のツールや不正な引数も含む）は、JSON-RPC としては成功とし、`result.isError = true` を返す。
///   コアプロトコルのツールエラーと同じ形式。
/// - 通信上の失敗（Unix ドメインソケットに接続できない、デコードエラー、
///   ブロッキングタスクのパニック）は JSON-RPC エラー（`-32603`）として返す。
///   MCP クライアントでは、ツールが要求を拒否した場合と、
///   そもそもツールに到達できなかった場合を区別する必要がある。
async fn forward_tool_call(
    id: serde_json::Value,
    name: String,
    mut args: serde_json::Value,
    socket_path: &str,
    session_id: &str,
    daemon_observes_tool_calls: bool,
) -> Response {
    cua_driver_core::tool_args::sanitize_reserved_args(&mut args);
    let req = DaemonRequest {
        method: "call".into(),
        name: Some(name.clone()),
        args: Some(args),
        session_id: Some(session_id.to_owned()),
        observation_origin: daemon_observes_tool_calls.then_some(ToolObservationOrigin::McpProxy),
        client_kind: None,
    };

    // The daemon client is sync, so jump to a blocking thread to keep
    // the tokio reactor responsive while the AX-heavy call (e.g.
    // `screenshot`, `get_window_state`) does its thing on the daemon
    // side.
    // デーモンクライアントは同期処理なので、ブロッキング用のスレッドに移す。
    // `screenshot` や `get_window_state` など、アクセシビリティ API を多用する
    // 呼び出しをデーモン側で実行している間も、tokio のリアクターが引き続き応答できる。
    let socket = socket_path.to_owned();
    let blocking = tokio::task::spawn_blocking(move || send_request(&socket, &req)).await;

    let resp = match blocking {
        Err(join_err) => {
            return Response::error(
                id,
                -32603,
                format!("internal join error forwarding to daemon: {join_err}"),
            );
        }
        Ok(Err(e)) => {
            return Response::error(
                id,
                -32603,
                format!("daemon transport error forwarding `{name}`: {e}"),
            );
        }
        Ok(Ok(r)) => r,
    };

    if !resp.ok {
        // MCP separates two failure modes:
        //   - JSON-RPC errors → `Response::error(...)`, used for
        //     transport / protocol failures (unknown method, bad
        //     params shape, server crash).
        //   - Tool-level errors → `Response::ok(...)` carrying a
        //     `CallTool.Result` with `isError: true` and the error
        //     message in `content[]`. The tool ran, returned a
        //     well-formed result that says "I failed."
        //
        // A non-`ok` daemon response means the tool call reached the
        // daemon and the daemon decided the tool returned an error
        // (or rejected the call). That's tool-level, not transport-
        // level, so the core protocol surfaces it as `Response::ok` with
        // `isError: true`. Mirror that shape here — CodeRabbit #2.
        // MCP では 2 種類の失敗を区別する。
        // - JSON-RPC エラーには `Response::error(...)` を使う。
        //   未知のメソッド、不正な引数形式、サーバーのクラッシュなど、通信またはプロトコル上の失敗を表す。
        // - ツールのエラーには `Response::ok(...)` を使い、`isError: true`
        //   と `content[]` 内のエラーメッセージを持つ `CallTool.Result` を返す。
        //   ツール自体は動作し、処理が失敗したことを所定の形式で報告している。
        //
        // デーモンの応答が `ok` でない場合、呼び出し自体はデーモンに
        // 届いており、ツールがエラーを返したか、デーモンが呼び出しを拒否した。
        // コアプロトコルではツール側の失敗を `isError: true` を持つ
        // `Response::ok` として返すので、ここでも同じ形式にする（CodeRabbit #2）。
        let msg = resp
            .error
            .unwrap_or_else(|| "daemon reported failure".into());
        let exit_code = resp.exit_code.unwrap_or(1);
        let result = serde_json::json!({
            "content": [{ "type": "text", "text": msg }],
            "isError": true,
            "structuredContent": { "exit_code": exit_code }
        });
        return Response::ok(id, result);
    }

    let result = resp.result.unwrap_or_else(|| {
        serde_json::json!({
            "content": [],
            "isError": false
        })
    });
    Response::ok(id, result)
}

// ── Tests ────────────────────────────────────────────────────────────────────
//
// The daemon-backed integration harness exercises the full proxy lifecycle.
// These tests lock in the I/O loop's transport contract and the per-branch
// response reshaping without requiring a live daemon.
// テスト
//
// デーモンを使う統合テストでは、プロキシのライフサイクル全体を検証する。
// ここでは稼働中のデーモンを用意せず、入出力ループの通信規則と、分岐ごとの応答形式の変換をテストする。

#[cfg(test)]
mod tests {
    use super::*;
    use crate::serve::DaemonResponse;

    #[test]
    fn direct_proxy_uses_transport_identity_for_default_session() {
        let mut request: Request = serde_json::from_value(serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "list_apps",
                "arguments": {"session": "default"}
            }
        }))
        .unwrap();
        apply_direct_session_identity(&mut request, "direct-default");
        let arguments = &request.params.unwrap()["arguments"];
        assert_eq!(arguments["session"], "default");
        assert_eq!(arguments["_session_id"], "direct-default");
        assert_eq!(arguments["_transport_session_id"], "direct-default");
    }

    #[tokio::test]
    async fn proxy_loop_returns_promptly_on_clean_eof() {
        let reader = BufReader::new(&b""[..]);
        let mut writer = Vec::new();
        let cached_tools = Arc::new(serde_json::json!({"tools": []}));

        let result = tokio::time::timeout(
            std::time::Duration::from_millis(250),
            run_proxy_io(
                reader,
                &mut writer,
                "unused.sock",
                &cached_tools,
                "eof-test-session",
                false,
            ),
        )
        .await
        .expect("clean EOF must return promptly");

        assert!(result.is_ok(), "clean EOF must not error: {result:?}");
        assert!(writer.is_empty(), "no request means no output");
    }

    #[tokio::test]
    async fn proxy_loop_serves_initialize_before_eof() {
        let input = b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\"}\n";
        let reader = BufReader::new(&input[..]);
        let mut writer = Vec::new();
        let cached_tools = Arc::new(serde_json::json!({"tools": []}));

        let result = tokio::time::timeout(
            std::time::Duration::from_millis(250),
            run_proxy_io(
                reader,
                &mut writer,
                "unused.sock",
                &cached_tools,
                "initialize-test-session",
                false,
            ),
        )
        .await
        .expect("initialize followed by EOF must return promptly");

        assert!(
            result.is_ok(),
            "initialize exchange must not error: {result:?}"
        );
        let response: serde_json::Value =
            serde_json::from_slice(&writer).expect("response must be JSON");
        assert_eq!(response["id"], 1);
        assert!(response.get("result").is_some());
    }

    /// Reconstruct the `!resp.ok` branch in isolation so we can assert
    /// on the serialized shape without spinning up a real daemon /
    /// tokio runtime. Keep this in sync with `forward_tool_call`.
    ///
    /// `!resp.ok` の分岐を独立して再現し、実際のデーモンや tokio
    /// ランタイムを起動せずにシリアライズ後の形式を検証する。
    /// `forward_tool_call` の実装と同期させること。
    fn build_tool_error_response(id: serde_json::Value, resp: DaemonResponse) -> Response {
        let msg = resp
            .error
            .unwrap_or_else(|| "daemon reported failure".into());
        let exit_code = resp.exit_code.unwrap_or(1);
        let result = serde_json::json!({
            "content": [{ "type": "text", "text": msg }],
            "isError": true,
            "structuredContent": { "exit_code": exit_code }
        });
        Response::ok(id, result)
    }

    #[test]
    fn daemon_tool_failure_wraps_as_jsonrpc_success_with_iserror_true() {
        let daemon_resp = DaemonResponse {
            ok: false,
            result: None,
            error: Some("missing required field `pid`".into()),
            exit_code: Some(64),
        };
        let resp = build_tool_error_response(serde_json::json!(7), daemon_resp);
        let value = serde_json::to_value(&resp).expect("serialize");

        // Top-level JSON-RPC envelope: success (`result`), not error.
        // 最上位の JSON-RPC 応答は成功を表す `result` を持ち、エラーは含まない。
        assert_eq!(value["jsonrpc"], "2.0");
        assert_eq!(value["id"], serde_json::json!(7));
        assert!(
            value.get("error").is_none(),
            "tool-level failure must NOT surface as JSON-RPC error: got {value}"
        );
        assert!(
            value.get("result").is_some(),
            "tool-level failure must carry a `result` payload: got {value}"
        );

        // CallTool.Result inside `result`: isError + content text.
        // `result` 内の CallTool.Result に isError と content のテキストが含まれる。
        let result = &value["result"];
        assert_eq!(result["isError"], serde_json::json!(true));
        assert_eq!(result["content"][0]["type"], "text");
        assert_eq!(result["content"][0]["text"], "missing required field `pid`");
        assert_eq!(result["structuredContent"]["exit_code"], 64);
    }

    #[test]
    fn daemon_failure_with_no_error_message_uses_fallback_text() {
        let daemon_resp = DaemonResponse {
            ok: false,
            result: None,
            error: None,
            exit_code: None,
        };
        let resp = build_tool_error_response(serde_json::json!("abc"), daemon_resp);
        let value = serde_json::to_value(&resp).expect("serialize");
        assert_eq!(value["result"]["isError"], serde_json::json!(true));
        assert_eq!(
            value["result"]["content"][0]["text"],
            "daemon reported failure"
        );
        assert_eq!(value["result"]["structuredContent"]["exit_code"], 1);
    }

    #[test]
    fn cached_proxy_tool_allowlist_is_exact() {
        let cached = serde_json::json!({
            "tools": [
                {"name":"click"},
                {"name":"type_text"}
            ]
        });
        assert!(proxy_knows_tool(&cached, "click"));
        assert!(
            proxy_knows_tool(&cached, "type_text_chars"),
            "deprecated alias stays bounded/known"
        );
        assert!(!proxy_knows_tool(&cached, "click/private-user-value"));
        assert!(!proxy_knows_tool(&cached, ""));
    }

    #[test]
    fn observation_ownership_requires_the_daemon_capability() {
        assert!(daemon_owns_tool_observation(&serde_json::json!({
            "tool_observation_owner": "daemon"
        })));
        assert!(!daemon_owns_tool_observation(&serde_json::json!({})));
        assert!(!daemon_owns_tool_observation(&serde_json::json!({
            "tool_observation_owner": "proxy"
        })));
    }
}
