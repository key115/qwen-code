use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

// 【補足】このファイルの役割:
// ブラウザー操作の E2E テスト用に、127.0.0.1 上で動く最小限の HTTP サーバーを提供する。
// - GET /fixture（または /）: テスト用 HTML を返す。<head> の直後に状態送信先 URL を
//   `window.__CUA_E2E_FIXTURE_JOURNAL_URL` として埋め込む。
// - POST /state: ページ側の JavaScript が自分の状態（各要素のテキストや値）を JSON で送ってくる。
//   最新状態（latest）と履歴（observed）に保存し、テストはそれを見て操作結果を確かめる。
// - GET /download: ダウンロード検証用の固定ファイルを添付ファイルとして返す。
// cua-driver の応答とは別経路で「ページ上で本当に操作が起きたか」を確認する、独立した判定役（oracle）。
// HTTP の解析は手書きの簡易実装で、外部ライブラリには依存しない。

/// Loopback HTTP host for the repo-owned browser fixture and its state oracle.
///
/// The page is served over HTTP so standalone browsers exercise an ordinary web
/// origin. Fixture state is POSTed back to `/state` and remains independent of
/// cua-driver responses.
///
/// リポジトリ内のブラウザーテスト用ページを配信し、その状態を独立に確認するためのループバック HTTP ホスト。
///
/// 単体ブラウザーが通常の Web オリジンを使う条件で動作するよう、
/// ページを HTTP で配信する。テストページは状態を `/state` に
/// POST するため、cua-driver の応答とは独立して確認できる。
pub struct BrowserFixtureServer {
    page_url: String,
    journal_url: String,
    download_url: String,
    latest: Arc<Mutex<serde_json::Value>>,
    observed: Arc<Mutex<Vec<serde_json::Value>>>,
    stop: Arc<AtomicBool>,
    worker: Option<thread::JoinHandle<()>>,
}

impl BrowserFixtureServer {
    // 【補足】サーバーを起動する。手順:
    // 1. ポート 0 で bind し、OS に空きポートを割り当てさせる（テストの並列実行で衝突しない）。
    // 2. リスナーを非ブロッキングにする。accept 待ちで止まらず、10ms ごとに停止フラグを確認できる。
    // 3. HTML に状態送信先 URL を埋め込む（<head> があればその直後、無ければ先頭）。
    // 4. 受付スレッドを起動し、接続ごとに処理スレッドを作る（遊休接続が他の要求を塞がないように）。
    // 5. 実際に GET /fixture が 200 を返すまで待ってから返す（wait_until_ready）。
    pub fn start(html: &str) -> Self {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind browser fixture server");
        listener
            .set_nonblocking(true)
            .expect("make browser fixture server nonblocking");
        let address = listener
            .local_addr()
            .expect("read browser fixture server address");
        let page_url = format!("http://{address}/fixture"); // 【補足】テストページの URL
        let journal_url = format!("http://{address}/state"); // 【補足】状態受信の URL
        let download_url = format!("http://{address}/download"); // 【補足】ダウンロードの URL
        let journal_script = format!(
            "<script>window.__CUA_E2E_FIXTURE_JOURNAL_URL={};</script>",
            serde_json::to_string(&journal_url).expect("serialize fixture journal URL")
        );
        let page = if let Some(head) = html.find("<head>") {
            let insertion = head + "<head>".len();
            format!(
                "{}{}{}",
                &html[..insertion],
                journal_script,
                &html[insertion..]
            )
        } else {
            format!("{journal_script}{html}")
        }
        .into_bytes();
        let page = Arc::new(page);
        let latest = Arc::new(Mutex::new(serde_json::json!({})));
        let observed = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let latest_for_worker = Arc::clone(&latest);
        let observed_for_worker = Arc::clone(&observed);
        let stop_for_worker = Arc::clone(&stop);
        let worker = thread::spawn(move || {
            while !stop_for_worker.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        let page = Arc::clone(&page);
                        let latest = Arc::clone(&latest_for_worker);
                        let observed = Arc::clone(&observed_for_worker);
                        thread::spawn(move || handle_connection(stream, &page, &latest, &observed));
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
        });

        wait_until_ready(address);

        Self {
            page_url,
            journal_url,
            download_url,
            latest,
            observed,
            stop,
            worker: Some(worker),
        }
    }

    pub fn page_url(&self) -> &str {
        &self.page_url
    }

    /// Return the fixture URL through another loopback hostname.
    ///
    /// This is used by browser E2E rows that require Chromium to place an
    /// iframe in a distinct site while retaining a repo-owned loopback oracle.
    ///
    /// 別のループバックホスト名を使ってテスト用 URL を返す。
    ///
    /// Chromium に iframe を別サイトとして扱わせながら、リポジトリ側の
    /// ループバックで結果を独立に確認するブラウザー E2E ケースが使用する。
    pub fn page_url_on_host(&self, host: &str) -> String {
        assert!(
            matches!(host, "localhost" | "127.0.0.1"),
            "fixture host must remain on loopback"
        );
        self.page_url.replacen("127.0.0.1", host, 1)
    }

    pub fn journal_url(&self) -> &str {
        &self.journal_url
    }

    /// Fixed loopback attachment used by browser download E2E rows.
    ///
    /// ブラウザーからのダウンロードを検証する E2E ケースで使う、ループバック上の固定の添付ファイル。
    pub fn download_url(&self) -> &str {
        &self.download_url
    }

    // 【補足】以下は、ページから最後に POST された状態（latest）を参照するアクセサー。
    // - contains: 状態 JSON 全体の文字列に marker が含まれるか
    // - text / value: 状態 JSON の `{ "<id>": { "text": ..., "value": ... } }` から取り出す
    // - snapshot: 状態 JSON のコピー
    // - has_observed: 過去に一度でも marker を含む状態が送られたか（途中経過の確認用）
    pub fn contains(&self, marker: &str) -> bool {
        self.latest
            .lock()
            .expect("lock browser fixture")
            .to_string()
            .contains(marker)
    }

    pub fn text(&self, id: &str) -> Option<String> {
        self.latest
            .lock()
            .expect("lock browser fixture")
            .get(id)
            .and_then(|entry| entry.get("text"))
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned)
    }

    pub fn value(&self, id: &str) -> Option<String> {
        self.latest
            .lock()
            .expect("lock browser fixture")
            .get(id)
            .and_then(|entry| entry.get("value"))
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned)
    }

    pub fn snapshot(&self) -> serde_json::Value {
        self.latest.lock().expect("lock browser fixture").clone()
    }

    pub fn has_observed(&self, marker: &str) -> bool {
        self.observed
            .lock()
            .expect("lock browser fixture history")
            .iter()
            .any(|state| state.to_string().contains(marker))
    }
}

// 【補足】起動確認。最大 2 秒間、実際に HTTP リクエストを送って 200 OK が返るまで 10ms 間隔で試す。
// 起動直後にブラウザーがページを開いて失敗する、という不安定なテストを防ぐ。
fn wait_until_ready(address: SocketAddr) {
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        let ready = TcpStream::connect_timeout(&address, Duration::from_millis(200))
            .and_then(|mut stream| {
                stream.set_read_timeout(Some(Duration::from_millis(500)))?;
                stream.write_all(
                    format!(
                        "GET /fixture HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n\r\n"
                    )
                    .as_bytes(),
                )?;
                let mut response = String::new();
                stream.read_to_string(&mut response)?;
                Ok(response.starts_with("HTTP/1.1 200 OK"))
            })
            .unwrap_or(false);
        if ready {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "browser fixture server did not complete its startup probe"
        );
        thread::sleep(Duration::from_millis(10));
    }
}

// 【補足】1 接続分の HTTP 処理。流れ:
// 1. 最大 1 秒のタイムアウト付きで要求を読み込む。ヘッダー終端（\r\n\r\n）を見つけたら
//    Content-Length を取り出し、本文がそろった時点で読み込みを終える。
// 2. 要求行（先頭行）でパスを判定し、ページ / ダウンロード / 状態受信 / 404 のいずれかを返す。
// 3. POST /state の本文が JSON として読めれば latest と observed に保存する。
//    CORS ヘッダー（Access-Control-Allow-Origin: *）は別オリジンの iframe からの送信も受けるため。
// 環境変数 CUA_E2E_BROWSER_SERVER_LOG を設定すると、要求行を標準エラーに出力する（デバッグ用）。
fn handle_connection(
    mut stream: TcpStream,
    page: &[u8],
    latest: &Arc<Mutex<serde_json::Value>>,
    observed: &Arc<Mutex<Vec<serde_json::Value>>>,
) {
    // BSD accept can preserve the listener's nonblocking flag. The fixture
    // handler needs a bounded blocking read so it does not close before the
    // browser has written its request bytes.
    // BSD の accept はリスナーの非ブロッキングフラグを引き継ぐことが
    // ある。ブラウザーが要求を書き込む前に接続を閉じないよう、テストの
    // ハンドラーでは待ち時間に上限を設けたブロッキング読み取りを使う。
    if stream.set_nonblocking(false).is_err() {
        return;
    }
    let _ = stream.set_read_timeout(Some(Duration::from_secs(1)));
    let mut request = Vec::new();
    let mut chunk = [0u8; 8192];
    let mut body_range = None;
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => request.extend_from_slice(&chunk[..n]),
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) =>
            {
                break;
            }
            Err(_) => break,
        }
        if body_range.is_none() {
            body_range = request
                .windows(4)
                .position(|window| window == b"\r\n\r\n")
                .map(|header_end| {
                    let headers = String::from_utf8_lossy(&request[..header_end]);
                    let content_len = headers
                        .lines()
                        .find_map(|line| {
                            line.split_once(':').and_then(|(name, value)| {
                                name.eq_ignore_ascii_case("content-length").then_some(value)
                            })
                        })
                        .and_then(|value| value.trim().parse::<usize>().ok())
                        .unwrap_or(0);
                    (header_end + 4, content_len)
                });
        }
        if let Some((body_start, content_len)) = body_range {
            if request.len() >= body_start + content_len {
                break;
            }
        }
    }

    let request_line = request
        .split(|byte| *byte == b'\n')
        .next()
        .map(String::from_utf8_lossy)
        .unwrap_or_default();
    if std::env::var_os("CUA_E2E_BROWSER_SERVER_LOG").is_some() {
        eprintln!("[browser-fixture] {request_line}");
    }
    if request_line.starts_with("GET /fixture ")
        || request_line.starts_with("GET /fixture?")
        || request_line.starts_with("GET / ")
    {
        let headers = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
            page.len()
        );
        let _ = stream.write_all(headers.as_bytes());
        let _ = stream.write_all(page);
    } else if request_line.starts_with("GET /download ") {
        const DOWNLOAD: &[u8] = b"CUA_DRIVER_BROWSER_DOWNLOAD_FIXTURE_V1\n";
        let headers = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=fixture.txt\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
            DOWNLOAD.len()
        );
        let _ = stream.write_all(headers.as_bytes());
        let _ = stream.write_all(DOWNLOAD);
    } else if request_line.starts_with("POST /state ") {
        if let Some((body_start, content_len)) = body_range {
            if let Some(body) = request.get(body_start..body_start + content_len) {
                if let Ok(state) = serde_json::from_slice::<serde_json::Value>(body) {
                    *latest.lock().expect("lock browser fixture") = state.clone();
                    observed
                        .lock()
                        .expect("lock browser fixture history")
                        .push(state);
                }
            }
        }
        let _ = stream.write_all(
            b"HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n",
        );
    } else {
        let _ = stream
            .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    }
}

// 【補足】破棄時に停止フラグを立て、受付スレッドの終了を待つ（join）。
// 受付スレッドは 10ms ごとにフラグを見るので、すぐに終わる。
impl Drop for BrowserFixtureServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::BrowserFixtureServer;
    use std::io::{Read, Write};
    use std::net::TcpStream;
    use std::time::{Duration, Instant};

    // 【補足】"http://127.0.0.1:12345/fixture" から "127.0.0.1:12345" を取り出す補助関数。
    fn address(url: &str, suffix: &str) -> String {
        url.strip_prefix("http://")
            .and_then(|url| url.strip_suffix(suffix))
            .expect("fixture URL shape")
            .to_owned()
    }

    // 【補足】3 つのエンドポイントの基本動作を検証する:
    // ページに HTML 本文と状態送信先 URL が含まれること、ダウンロードが添付ファイルとして返ること、
    // POST した状態が（非同期に）サーバーに反映されること。
    #[test]
    fn serves_fixture_and_receives_external_state() {
        let server = BrowserFixtureServer::start("<html><head></head><body>marker</body></html>");
        let fixture_address = address(server.page_url(), "/fixture");
        let mut stream = TcpStream::connect(&fixture_address).expect("connect browser fixture");
        stream
            .write_all(
                format!("GET /fixture HTTP/1.1\r\nHost: {fixture_address}\r\n\r\n").as_bytes(),
            )
            .expect("request browser fixture");
        let mut response = String::new();
        stream
            .read_to_string(&mut response)
            .expect("read browser fixture");
        assert!(response.contains("200 OK"));
        assert!(response.contains("marker"));
        assert!(response.contains(server.journal_url()));

        let download_address = address(server.download_url(), "/download");
        let mut stream =
            TcpStream::connect(&download_address).expect("connect browser download fixture");
        stream
            .write_all(
                format!("GET /download HTTP/1.1\r\nHost: {download_address}\r\n\r\n").as_bytes(),
            )
            .expect("request browser download fixture");
        let mut response = String::new();
        stream
            .read_to_string(&mut response)
            .expect("read browser download fixture");
        assert!(response.contains("Content-Disposition: attachment"));
        assert!(response.contains("CUA_DRIVER_BROWSER_DOWNLOAD_FIXTURE_V1"));

        let body = r#"{"status":{"text":"last_action=left_click"}}"#;
        let mut stream = TcpStream::connect(&fixture_address).expect("connect browser journal");
        stream
            .write_all(
                format!(
                    "POST /state HTTP/1.1\r\nHost: {fixture_address}\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                )
                .as_bytes(),
            )
            .expect("post browser fixture state");
        drop(stream);

        let deadline = Instant::now() + Duration::from_secs(1);
        while !server.contains("last_action=left_click") && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(server.contains("last_action=left_click"));
    }

    // 【補足】ブラウザーは先読みで何も送らない接続（preconnect）を張ることがある。
    // そうした遊休接続があっても、別接続の要求が待たされずに処理されることを検証する（接続ごとのスレッド化の確認）。
    #[test]
    fn idle_preconnection_does_not_block_fixture_requests() {
        let server = BrowserFixtureServer::start("<html><body>concurrent-marker</body></html>");
        let address = address(server.page_url(), "/fixture");
        let _idle = TcpStream::connect(&address).expect("open idle browser preconnection");

        let mut stream = TcpStream::connect(&address).expect("connect active browser request");
        stream
            .set_read_timeout(Some(Duration::from_millis(500)))
            .expect("bound active response wait");
        stream
            .write_all(format!("GET /fixture HTTP/1.1\r\nHost: {address}\r\n\r\n").as_bytes())
            .expect("request fixture behind idle connection");
        let mut response = String::new();
        stream
            .read_to_string(&mut response)
            .expect("active request must not wait for idle preconnection");

        assert!(response.contains("200 OK"));
        assert!(response.contains("concurrent-marker"));
    }

    // 【補足】接続してから 50ms 遅れて要求を送っても、サーバーが先に接続を閉じずに応答することを検証する
    // （handle_connection() で非ブロッキングを解除し、読み取りに待ち時間を設けている理由の確認）。
    #[test]
    fn accepts_request_bytes_after_a_short_client_delay() {
        let server = BrowserFixtureServer::start("<html><body>delayed-marker</body></html>");
        let address = address(server.page_url(), "/fixture");
        let mut stream = TcpStream::connect(&address).expect("connect delayed browser request");

        std::thread::sleep(Duration::from_millis(50));
        stream
            .write_all(format!("GET /fixture HTTP/1.1\r\nHost: {address}\r\n\r\n").as_bytes())
            .expect("send delayed browser request");
        let mut response = String::new();
        stream
            .read_to_string(&mut response)
            .expect("read delayed browser response");

        assert!(response.contains("200 OK"));
        assert!(response.contains("delayed-marker"));
    }
}
