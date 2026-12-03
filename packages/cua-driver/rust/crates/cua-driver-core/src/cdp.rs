//! Cross-platform CDP (Chrome DevTools Protocol) helper.
//!
//! Legacy-compatible `Runtime.evaluate` support for the cross-platform
//! `page` tool. HTTP target discovery and first-page/URL-hint selection retain
//! the published legacy behavior, while WebSocket calls use the same pooled,
//! event-aware [`crate::browser::cdp_ws::CdpConnection`] transport as the
//! first-class browser tools.
//!
//! Flow:
//!  1. HTTP GET http://127.0.0.1:{cdp_port}/json  → discover page WS URLs.
//!  2. Reuse or connect the selected page WebSocket through `CdpPool`.
//!  3. Send Runtime.evaluate with userGesture=true.
//!  4. Let the shared demultiplexer match the response without losing events.
//!
//! プラットフォーム共通の CDP（Chrome DevTools Protocol）ヘルパー。
//!
//! 共通の `page` ツールで、従来と互換性のある `Runtime.evaluate` を提供する。
//! HTTP によるターゲットの検出と、先頭のページまたは URL のヒントに基づく選択は、
//! 公開済みの従来動作を維持する。WebSocket 呼び出しには、ブラウザー専用ツールと同じ、
//! イベントに対応した [`crate::browser::cdp_ws::CdpConnection`] の接続プールを使う。
//!
//! 処理の流れ:
//!  1. HTTP GET http://127.0.0.1:{cdp_port}/json でページの WebSocket URL を調べる。
//!  2. 選んだページの WebSocket を `CdpPool` 経由で再利用するか、新たに接続する。
//!  3. userGesture=true を付けて Runtime.evaluate を送る。
//!  4. 共有の振り分け処理（demultiplexer）が、イベントを取りこぼさずに応答を対応付ける。

// 【補足】このファイルの役割:
// Chrome / Edge / Electron アプリなど Chromium 系ブラウザーを `--remote-debugging-port` 付きで
// 起動しておき、その中のページで JavaScript を実行する（`page` ツールの実体）。
// 呼び出し元: platform-linux/src/tools/page.rs と platform-windows/src/tools/page.rs が
// evaluate() / evaluate_targeted() を呼ぶ。
// CDP は「HTTP の /json でタブ一覧を取得 → 各タブの WebSocket に JSON-RPC 風のメッセージを送る」
// プロトコル。WebSocket 接続は browser/cdp_ws.rs の CdpPool / CdpConnection を共有して使う。
// userGesture=true は「ユーザー操作によって実行された」扱いにするフラグで、クリップボード操作や
// ポップアップなど、ユーザー操作を必要とする Web API を実行できるようにするため。

use serde_json::Value;
use std::sync::OnceLock;

use crate::browser::cdp_ws::CdpPool;

// 【補足】このモジュール専用の WebSocket 接続プール。関数内 static + OnceLock で
// 初回呼び出し時に一度だけ作成し、以降はプロセス終了まで同じプールを使い回す。
// 同じ ws URL への接続を再利用するので、呼び出しのたびに WebSocket を張り直さずに済む。
fn legacy_pool() -> &'static CdpPool {
    static POOL: OnceLock<CdpPool> = OnceLock::new();
    POOL.get_or_init(CdpPool::new)
}

/// Evaluate `expression` in the first page tab exposed by a Chromium-family
/// browser listening on `port` (the value passed to `--remote-debugging-port`).
///
/// Returns the formatted result (or `exception: ...` if the evaluated code
/// raised). Caller is responsible for prefixing the human-readable label
/// (e.g. `"cdp.runtime.evaluate.user_gesture: ..."`).
///
/// `port`（`--remote-debugging-port` に渡した値）で待ち受ける Chromium 系ブラウザーの、
/// 最初のページタブで `expression` を評価する。
///
/// 整形した結果を返す。評価したコードが例外を送出した場合は `exception: ...` を
/// 返す。`"cdp.runtime.evaluate.user_gesture: ..."` など、
/// 人が読めるラベルを先頭に付けるのは呼び出し元の責任。
///
/// 【補足】await_promise が true なら、式が Promise を返したときに解決まで待って結果を返す。
/// 戻り値の anyhow::Result は「任意のエラーを包める Result」で、Java の
/// `throws Exception` に近い使い方をする。
pub async fn evaluate(port: u16, expression: &str, await_promise: bool) -> anyhow::Result<String> {
    evaluate_targeted(port, expression, await_promise, None).await
}

/// Evaluate `expression` in the unique page whose URL contains
/// `target_url_contains`. When no hint is supplied, preserves the legacy
/// first-page behavior.
///
/// URL に `target_url_contains` を含むページが一つに絞れる場合は、そこで
/// `expression` を評価する。ヒントがなければ、最初のページを使う従来の動作を保つ。
///
/// 【補足】Electron アプリのように 1 プロセスで複数ウィンドウ（ページ）を持つ場合に、
/// 目的のウィンドウを URL の一部で指定するためのもの。該当なし・複数該当はエラーになる。
pub async fn evaluate_targeted(
    port: u16,
    expression: &str,
    await_promise: bool,
    target_url_contains: Option<&str>,
) -> anyhow::Result<String> {
    let response = cdp_evaluate(port, expression, await_promise, target_url_contains).await?;
    Ok(format_cdp_result(&response))
}

// ── High-level evaluate ───────────────────────────────────────────────────
// ── 上位の評価処理 ──

async fn cdp_evaluate(
    port: u16,
    expression: &str,
    await_promise: bool,
    target_url_contains: Option<&str>,
) -> anyhow::Result<Value> {
    // A listener can be reachable before Chromium publishes its first page
    // target. Bound both that readiness interval and the HTTP roundtrip.
    // リスナーに接続できるようになっても、Chromium が最初のページターゲットをまだ公開し
    // ていないことがある。準備完了を待つ時間と HTTP の往復時間の両方に上限を設ける。
    // 【補足】末尾の `??` は二重の Result をほどいている。1 つ目の `?` はタイムアウト
    // （10 秒）のエラー、2 つ目は cdp_wait_for_page() 自体のエラー（接続不可など）を返す。
    // 手順: ページ一覧取得 → pick_page() で 1 ページ選択 → その WebSocket URL で
    // プールから接続を得る → Runtime.evaluate を最大 30 秒待つ。
    let pages = tokio::time::timeout(std::time::Duration::from_secs(10), cdp_wait_for_page(port))
        .await
        .map_err(|_| {
            anyhow::anyhow!("CDP /json discovery on port {port} timed out after 10 s")
        })??;

    let page = pick_page(&pages, target_url_contains).ok_or_else(|| match target_url_contains {
        Some(hint) => anyhow::anyhow!("No unique CDP page URL contains {hint:?} on port {port}"),
        None => anyhow::anyhow!("No CDP page tabs found on port {port}"),
    })?;
    let ws_url = page
        .get("webSocketDebuggerUrl")
        .and_then(|u| u.as_str())
        .ok_or_else(|| anyhow::anyhow!("Page has no webSocketDebuggerUrl"))?
        .to_string();

    let connection = legacy_pool().get(&ws_url).await?;
    let result = tokio::time::timeout(
        std::time::Duration::from_secs(30),
        connection.call(
            None,
            "Runtime.evaluate",
            serde_json::json!({
                "expression": expression,
                "userGesture": true,
                "awaitPromise": await_promise
            }),
        ),
    )
    .await
    .map_err(|_| anyhow::anyhow!("CDP evaluate timed out after 30 s"))??;
    // 【補足】connection.call() は CDP 応答の result 部分だけを返すため、従来の
    // 「{ "result": ... }」形式に包み直して format_cdp_result() がそのまま扱えるようにしている。
    Ok(serde_json::json!({ "result": result }))
}

// 【補足】ページ一覧から対象を 1 つ選ぶ。
// - ヒントなし: 先頭のページ（従来動作）。
// - ヒントあり: URL に大文字小文字を区別せずヒントを含むページがちょうど 1 つなら、それを返す。
//   0 件または 2 件以上なら None（誤ったウィンドウで JS を実行しないため曖昧さを許さない）。
// `<'a>` はライフタイム注釈で、「戻り値の参照は引数 pages と同じ期間だけ有効」という意味。
fn pick_page<'a>(pages: &'a [Value], hint: Option<&str>) -> Option<&'a Value> {
    match hint {
        None => pages.first(),
        Some(hint) => {
            let hint_lower = hint.to_ascii_lowercase();
            let mut matches = pages.iter().filter(|page| {
                page.get("url")
                    .and_then(Value::as_str)
                    .is_some_and(|url| url.to_ascii_lowercase().contains(&hint_lower))
            });
            let page = matches.next()?;
            if matches.next().is_some() {
                return None;
            }
            Some(page)
        }
    }
}

// 【補足】Runtime.evaluate の応答を人が読める文字列にする（従来と同じ出力形式を維持）。
// 優先順: 例外があれば "exception: <説明>" → 値（value）があれば JSON 文字列
// （文字列なら引用符付き、例: "\"text\""）→ 説明（description。関数やオブジェクトなど）→ 応答全体。
fn format_cdp_result(response: &Value) -> String {
    if let Some(exc) = response
        .get("result")
        .and_then(|r| r.get("exceptionDetails"))
    {
        let msg = exc
            .get("exception")
            .and_then(|e| e.get("description"))
            .and_then(|d| d.as_str())
            .map(str::to_owned)
            .unwrap_or_else(|| exc.to_string());
        return format!("exception: {msg}");
    }

    if let Some(result) = response.get("result").and_then(|r| r.get("result")) {
        if let Some(v) = result.get("value") {
            return v.to_string();
        }
        if let Some(desc) = result.get("description").and_then(|d| d.as_str()) {
            return desc.to_string();
        }
    }

    response.to_string()
}

// ── HTTP page discovery ───────────────────────────────────────────────────
// ── HTTP によるページの検出 ──

// 【補足】ページが 1 つ以上公開されるまで 100ms 間隔で一覧取得を繰り返す。
// 自身にはタイムアウトがなく、呼び出し元 cdp_evaluate() の 10 秒の timeout で打ち切られる。
// 接続そのものに失敗した場合は `?` で即座にエラーを返す（再試行しない）。
async fn cdp_wait_for_page(port: u16) -> anyhow::Result<Vec<Value>> {
    loop {
        let pages = cdp_list_pages(port).await?;
        if !pages.is_empty() {
            return Ok(pages);
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
}

// 【補足】HTTP クライアントライブラリを使わず、TCP ソケット上で HTTP/1.1 を手書きして
// GET /json を送り、ページ一覧を取得する。手順:
// 1. 127.0.0.1:port に TCP 接続し、リクエストを書き込む。
// 2. 空行（"\r\n"）まで 1 行ずつヘッダーを読み、Content-Length / chunked を調べる。
// 3. 本文を読む（Content-Length 分 / チャンク形式を復号 / どちらもなければ EOF まで）。
// 4. JSON 配列として解析し、type が "page" で webSocketDebuggerUrl を持つ要素だけ残す
//    （Service Worker や拡張機能のバックグラウンドページなどを除外する）。
async fn cdp_list_pages(port: u16) -> anyhow::Result<Vec<Value>> {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

    let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .map_err(|e| anyhow::anyhow!("Cannot connect to CDP on port {port}: {e}"))?;

    // `Connection: close` would be ideal but Chromium's CDP HTTP server
    // ignores it and keeps the socket alive — a `read_to_end` then hangs
    // forever. Parse Content-Length / Transfer-Encoding: chunked from the
    // response headers and read exactly that many body bytes, leaving the
    // socket open (it's torn down when we drop the stream).
    // `Connection: close` が有効なら都合がよいが、Chromium の CDP HTTP サーバーは
    // これを無視して接続を開いたままにするため、`read_to_end` はいつまでも戻らない。
    // レスポンスヘッダーの Content-Length または Transfer-Encoding: chunked を読み取り、
    // それに従って本文を必要な分だけ読む。ソケットは開いたままで、ストリームの破棄時に閉じる。
    let req = format!("GET /json HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    stream.write_all(req.as_bytes()).await?;

    let mut reader = BufReader::new(stream);
    let mut header_line = String::new();
    let mut content_length: Option<usize> = None;
    let mut chunked = false;
    loop {
        header_line.clear();
        let n = reader.read_line(&mut header_line).await?;
        if n == 0 {
            anyhow::bail!("CDP /json: EOF in headers");
        }
        if header_line == "\r\n" {
            break;
        }
        let lower = header_line.to_ascii_lowercase();
        if let Some(v) = lower.strip_prefix("content-length:") {
            content_length = v.trim().parse::<usize>().ok();
        }
        if lower.starts_with("transfer-encoding:") && lower.contains("chunked") {
            chunked = true;
        }
    }

    let body_bytes: Vec<u8> = if let Some(n) = content_length {
        let mut buf = vec![0u8; n];
        reader.read_exact(&mut buf).await?;
        buf
    } else if chunked {
        // 【補足】チャンク形式は「16 進数のサイズ行 → その長さのデータ → CRLF」の繰り返しで、
        // サイズ 0 のチャンクが終端。各チャンクのデータを out に連結する。
        let mut out = Vec::new();
        loop {
            let mut size_line = String::new();
            reader.read_line(&mut size_line).await?;
            let size = usize::from_str_radix(size_line.trim_end(), 16)
                .map_err(|_| anyhow::anyhow!("CDP /json: bad chunk size {size_line:?}"))?;
            if size == 0 {
                break;
            }
            let mut chunk = vec![0u8; size];
            reader.read_exact(&mut chunk).await?;
            out.extend_from_slice(&chunk);
            let mut crlf = [0u8; 2];
            reader.read_exact(&mut crlf).await?;
        }
        out
    } else {
        // No Content-Length and not chunked — fall back to read-until-EOF.
        // Server will close eventually if it actually honoured our
        // Connection: close header.
        // Content-Length がなくチャンク形式でもない場合は、EOF まで読み込む。
        // Connection: close ヘッダーにサーバーが従っていれば、いずれ接続が閉じる。
        let mut buf = Vec::new();
        reader.read_to_end(&mut buf).await?;
        buf
    };

    let body = std::str::from_utf8(&body_bytes)
        .map_err(|_| anyhow::anyhow!("CDP /json response is not valid UTF-8"))?;

    let all: Value =
        serde_json::from_str(body).map_err(|e| anyhow::anyhow!("CDP /json parse error: {e}"))?;

    let pages = all
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("CDP /json is not a JSON array"))?
        .iter()
        .filter(|p| {
            p.get("type").and_then(|t| t.as_str()) == Some("page")
                && p.get("webSocketDebuggerUrl")
                    .and_then(|u| u.as_str())
                    .is_some()
        })
        .cloned()
        .collect();

    Ok(pages)
}

#[cfg(test)]
mod tests {
    use super::{evaluate, format_cdp_result, pick_page};
    use futures_util::{SinkExt, StreamExt};
    use serde_json::json;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio_tungstenite::{accept_async, tungstenite::Message};

    // 【補足】同一アプリの 2 ウィンドウを模したページ一覧。URL の共通部分だけを
    // ヒントにすると 2 件該当し、曖昧として拒否されることを確認するのに使う。
    fn pages() -> Vec<serde_json::Value> {
        vec![
            json!({ "url": "app://fixture/#window-a", "webSocketDebuggerUrl": "ws://a" }),
            json!({ "url": "app://fixture/#window-b", "webSocketDebuggerUrl": "ws://b" }),
        ]
    }

    // 【補足】ヒント指定時に、大文字小文字を無視して一意なページを選ぶこと、
    // 該当なし・複数該当では None になることを検証する。
    #[test]
    fn targeted_page_selection_is_unique_and_case_insensitive() {
        let pages = pages();
        assert_eq!(
            pick_page(&pages, Some("#WINDOW-B"))
                .and_then(|page| page["webSocketDebuggerUrl"].as_str()),
            Some("ws://b")
        );
        assert!(pick_page(&pages, Some("#missing")).is_none());
        assert!(pick_page(&pages, Some("app://fixture/")).is_none());
    }

    // 【補足】ヒント省略時は従来どおり先頭ページを選ぶことを検証する。
    #[test]
    fn omitted_page_hint_preserves_first_page_behavior() {
        let pages = pages();
        assert_eq!(
            pick_page(&pages, None).and_then(|page| page["webSocketDebuggerUrl"].as_str()),
            Some("ws://a")
        );
    }

    // 【補足】結果文字列の形式（値は JSON 文字列、例外は "exception: ..."）が
    // 従来から変わっていないことを固定する。page ツールの出力互換性のため。
    #[test]
    fn legacy_result_format_is_unchanged() {
        assert_eq!(
            format_cdp_result(&json!({ "result": { "result": { "value": "text" } } })),
            "\"text\""
        );
        assert_eq!(
            format_cdp_result(&json!({
                "result": {
                    "exceptionDetails": {
                        "exception": { "description": "ReferenceError: missing" }
                    }
                }
            })),
            "exception: ReferenceError: missing"
        );
    }

    // 【補足】1 つの TCP ポートで偽 CDP サーバーを立て、
    // 1 回目の接続で HTTP の /json 応答を返し、2 回目の接続で WebSocket を受け付ける。
    // 応答の前に無関係なイベント（Runtime.consoleAPICalled）を送っても、
    // 共有トランスポートが id で応答を正しく対応付け、出力が "\"compat\"" になることを検証する。
    #[tokio::test]
    async fn evaluate_uses_event_aware_transport_without_changing_output() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (mut http, _) = listener.accept().await.unwrap();
            let mut request = [0u8; 1024];
            let _ = http.read(&mut request).await.unwrap();
            let body = json!([{
                "type": "page",
                "url": "app://fixture/",
                "webSocketDebuggerUrl": format!("ws://127.0.0.1:{port}/devtools/page/compat")
            }])
            .to_string();
            http.write_all(
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                )
                .as_bytes(),
            )
            .await
            .unwrap();

            let (socket, _) = listener.accept().await.unwrap();
            let mut websocket = accept_async(socket).await.unwrap();
            let Message::Text(text) = websocket.next().await.unwrap().unwrap() else {
                panic!("expected Runtime.evaluate request")
            };
            let call: serde_json::Value = serde_json::from_str(&text).unwrap();
            assert_eq!(call["method"], "Runtime.evaluate");
            let id = call["id"].as_u64().unwrap();
            websocket
                .send(Message::Text(
                    json!({ "method": "Runtime.consoleAPICalled", "params": {} }).to_string(),
                ))
                .await
                .unwrap();
            websocket
                .send(Message::Text(
                    json!({
                        "id": id,
                        "result": { "result": { "value": "compat" } }
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
        });

        assert_eq!(evaluate(port, "1 + 1", true).await.unwrap(), "\"compat\"");
        server.await.unwrap();
    }
}
