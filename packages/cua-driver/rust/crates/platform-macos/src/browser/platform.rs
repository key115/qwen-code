//! macOS identity and endpoint evidence for the first-class browser tools.
//!
//! ブラウザー専用ツールが macOS 上で識別情報とエンドポイントの根拠を取得するための実装。

use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use cua_driver_core::browser::existing_profile_setup_descriptor;
use cua_driver_core::browser::platform::{
    BrowserConsentOutcome, BrowserConsentRequest, BrowserPlatform, BrowserVisualAction,
    BrowserVisualActionKind, ExistingProfileSetupOutcome, ExistingProfileSetupRequest,
    PrepareAction, PrepareOutcome, PrepareRequest,
};
use cua_driver_core::browser::refusal::{BrowserRefusal, BrowserRefusalCode};
use cua_driver_core::browser::types::{
    BrowserClassification, BrowserEngineFamily, BrowserProduct, EndpointOwnershipMethod,
    EndpointOwnershipProof, NativeOwnershipMethod, NativeOwnershipProof, NativeWindowInfo,
    OwnedEndpoint, ProcessFingerprint, Rect,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

// 【補足】このファイルの役割: cua-driver-core のブラウザーエンジン（crates/cua-driver-core/src/browser/engine.rs、
// prepare.rs）が OS に依存する部分を問い合わせるための BrowserPlatform トレイトの macOS 実装。
// - 生成: src/tools/mod.rs で `MacOsBrowserPlatform::new(state.cursor_registry.clone())` として作られ、
//   BrowserEngine に渡される。src/tools/kill_app.rs もプロセス指紋（process_fingerprint）のために使う。
// - 主な責務:
//   1. プロセスがブラウザーか・どのエンジンか（classify_browser）
//   2. ウィンドウの所有者確認（native_window / is_only_exact_native_window）
//   3. そのプロセスが所有するループバック（127.0.0.1）の DevTools（CDP）エンドポイントの発見と
//      「本当にそのプロセスのものか」の根拠（OwnershipProof）付き報告
//   4. 既存の Chrome プロファイルでリモートデバッグを有効化する UI 操作（setup_ui.rs）と同意シート処理（consent_ui.rs）
//   5. ブラウザー操作時のエージェントカーソル表示（visualize_browser_action）
// - 根拠の取り方: `lsof` で PID が待ち受けているポート、`/json/version` の webSocketDebuggerUrl、
//   Chrome がプロファイルに書く DevToolsActivePort ファイル、などを組み合わせる。
//   別プロセスのデバッグポートに誤って接続すると他人のブラウザーを操作してしまうため、厳格に照合している。

// 【補足】`#[derive(Clone)]` だが中身は Arc なので、clone しても状態（カーソル登録・対応表）は共有される。
#[derive(Clone)]
pub struct MacOsBrowserPlatform {
    cursor_registry: Arc<crate::cursor::CursorRegistry>,
    browser_cursors: Arc<Mutex<BrowserCursorTracker>>,
}

// 【補足】あるエージェントセッションが、どのネイティブウィンドウのどのタブ（CDP ターゲット）を操作しているか。
#[derive(Debug, Clone, PartialEq, Eq)]
struct BrowserCursorBinding {
    window_id: u64,
    cdp_target_id: String,
}

// 【補足】セッション名 → BrowserCursorBinding の表。同じウィンドウを複数セッションが操作するとき、
// カーソルを 1 つだけ表示するための状態。
#[derive(Debug, Default)]
struct BrowserCursorTracker {
    bindings: HashMap<String, BrowserCursorBinding>,
}

impl BrowserCursorTracker {
    /// Record the session-to-tab binding and return the exact overlay
    /// visibility changes needed for this action. An active tab owns the sole
    /// visible browser cursor in its native window. An inactive tab hides only
    /// its own cursor and never disturbs the cursor for the selected tab.
    ///
    /// セッションとタブの対応付けを記録し、今回の操作で必要なオーバーレイの表示変更だけを返す。
    /// ネイティブウィンドウ内で唯一表示されるブラウザーカーソルはアクティブタブのものである。
    /// 非アクティブタブは自身のカーソルだけを隠し、選択中のタブのカーソルに影響を与えない。
    fn update(
        &mut self,
        session: &str,
        window_id: u64,
        cdp_target_id: &str,
        tab_is_active: bool,
    ) -> Vec<(String, bool)> {
        // 【補足】戻り値は (セッション名, 表示するか) の一覧。例: 同じウィンドウ 77 で session-red（tab-A）が
        // 表示中のとき session-blue（tab-B）がアクティブタブを操作すると、[(red,false),(blue,true)] になる。
        self.bindings.insert(
            session.to_owned(),
            BrowserCursorBinding {
                window_id,
                cdp_target_id: cdp_target_id.to_owned(),
            },
        );

        if !tab_is_active {
            return vec![(session.to_owned(), false)];
        }

        self.bindings
            .iter()
            .filter(|(_, binding)| binding.window_id == window_id)
            .map(|(key, binding)| {
                (
                    key.clone(),
                    key == session && binding.cdp_target_id == cdp_target_id,
                )
            })
            .collect()
    }
}

impl MacOsBrowserPlatform {
    pub fn new(cursor_registry: Arc<crate::cursor::CursorRegistry>) -> Self {
        Self {
            cursor_registry,
            browser_cursors: Arc::new(Mutex::new(BrowserCursorTracker::default())),
        }
    }
}

impl Default for MacOsBrowserPlatform {
    fn default() -> Self {
        Self::new(Arc::new(crate::cursor::CursorRegistry::new()))
    }
}

// 【補足】拒否結果を作る短縮ヘルパー。
fn refusal(code: BrowserRefusalCode, message: impl Into<String>) -> BrowserRefusal {
    BrowserRefusal::new(code, message)
}

// 【補足】アプリ名とバンドル ID を英数字以外で区切った「単語」に、既知の Chromium 系製品名があるか。
// 部分一致ではなく単語一致にしているので、"Operator" が opera と、"Search" が arc と誤判定されない。
fn is_chromium(name: &str, bundle_id: &str) -> bool {
    let value = format!("{name} {bundle_id}").to_ascii_lowercase();
    let products = [
        "chrome", "chromium", "electron", "brave", "edge", "vivaldi", "opera", "arc", "thorium",
        "iridium", "yandex",
    ];
    value
        .split(|ch: char| !ch.is_ascii_alphanumeric())
        .any(|token| products.contains(&token))
}

// 【補足】is_chromium と同じく単語一致で "firefox" を探す（"FirefoxHelper" や "Waterfox" は除外される）。
fn is_firefox(name: &str, bundle_id: &str) -> bool {
    format!("{name} {bundle_id}")
        .to_ascii_lowercase()
        .split(|ch: char| !ch.is_ascii_alphanumeric())
        .any(|token| token == "firefox")
}

// 【補足】バンドル ID の接頭辞またはアプリ名の完全一致から、具体的な製品（Chrome、Edge など）を決める。
// 製品によって DevToolsActivePort の場所や、既存プロファイルのセットアップ手順が変わるため必要。
fn browser_product(name: &str, bundle_id: &str) -> BrowserProduct {
    let name = name.to_ascii_lowercase();
    let bundle_id = bundle_id.to_ascii_lowercase();
    if bundle_id.starts_with("com.google.chrome") || name == "google chrome" {
        BrowserProduct::GoogleChrome
    } else if bundle_id.starts_with("com.microsoft.edgemac") || name == "microsoft edge" {
        BrowserProduct::MicrosoftEdge
    } else if bundle_id.starts_with("org.chromium.chromium") || name == "chromium" {
        BrowserProduct::Chromium
    } else if bundle_id.starts_with("com.brave.browser") || name == "brave browser" {
        BrowserProduct::Brave
    } else if bundle_id.starts_with("com.vivaldi.vivaldi") || name == "vivaldi" {
        BrowserProduct::Vivaldi
    } else if bundle_id.starts_with("com.operasoftware.opera") || name == "opera" {
        BrowserProduct::Opera
    } else if bundle_id.starts_with("company.thebrowser.browser") || name == "arc" {
        BrowserProduct::Arc
    } else if bundle_id == "com.apple.safari" || name == "safari" {
        BrowserProduct::Safari
    } else if bundle_id.contains("firefox") || name == "firefox" {
        BrowserProduct::Firefox
    } else if bundle_id.contains("electron") || name == "electron" {
        BrowserProduct::Electron
    } else {
        BrowserProduct::Other
    }
}

// 【補足】WebSocket URL がループバック（自分のマシン内）宛てなら、そのポート番号を返す。それ以外は None。
// 外部ホスト宛ての URL を報告されても受け入れないための検査。
fn loopback_websocket_port(url: &str) -> Option<u16> {
    ["ws://127.0.0.1:", "ws://localhost:", "ws://[::1]:"] // ループバックのみ許可
        .iter()
        .find_map(|prefix| {
            url.strip_prefix(prefix)?
                .split('/')
                .next()?
                .parse::<u16>()
                .ok()
        })
}

// 【補足】文字列のハッシュ値。プロセスの開始時刻文字列を数値化し、PID 再利用（同じ PID の別プロセス）を
// 見分ける指紋（ProcessFingerprint.start_time）に使う。
// 【推測】DefaultHasher のアルゴリズムは Rust のバージョンで変わり得るため、同一プロセス内での比較用と思われる。
fn stable_hash(value: &str) -> u64 {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    value.hash(&mut hasher);
    hasher.finish()
}

// 【補足】製品ごとの既定のプロファイル（user data dir）の場所。Chrome・Edge・Chromium 以外は None。
fn default_user_data_dir(product: BrowserProduct) -> Option<PathBuf> {
    let home = std::env::var_os("HOME").map(PathBuf::from)?;
    let relative = match product {
        BrowserProduct::GoogleChrome => "Library/Application Support/Google/Chrome",
        BrowserProduct::MicrosoftEdge => "Library/Application Support/Microsoft Edge",
        BrowserProduct::Chromium => "Library/Application Support/Chromium",
        _ => return None,
    };
    Some(home.join(relative))
}

// 【補足】Chrome が起動時に書く DevToolsActivePort ファイルを解析する。中身は 2 行:
//   1 行目: ポート番号（例: 9222）
//   2 行目: ブラウザーの WebSocket パス（例: /devtools/browser/<UUID>）
// 3 行目がある、パスが /devtools/browser/ で始まらない、ID に英数字・'-'・'_' 以外（"../" など）が含まれる
// 場合は None にして、想定外の内容を信用しない。
fn parse_devtools_active_port(text: &str) -> Option<(u16, &str)> {
    let mut lines = text.lines().map(str::trim).filter(|line| !line.is_empty());
    let port = lines.next()?.parse::<u16>().ok()?;
    let path = lines.next()?;
    if lines.next().is_some() {
        return None;
    }
    let instance = path.strip_prefix("/devtools/browser/")?;
    (!instance.is_empty()
        && instance
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_'))
    .then_some((port, path))
}

// 【補足】`ps -o command=` でプロセスの起動引数を読み、`--user-data-dir` 指定があるか調べる。
// 指定があれば既定プロファイルの DevToolsActivePort はこのプロセスのものではないので使えない。
// ps が失敗した（プロセスが終了済み）場合は BrowserBindingStale で拒否する。
async fn process_uses_custom_user_data_dir(pid: i64) -> Result<bool, BrowserRefusal> {
    let output = tokio::process::Command::new("ps")
        .args(["-p", &pid.to_string(), "-o", "command="])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .await
        .map_err(|error| {
            refusal(
                BrowserRefusalCode::BrowserRouteUnavailable,
                format!("could not inspect browser arguments for pid {pid}: {error}"),
            )
        })?;
    if !output.status.success() {
        return Err(refusal(
            BrowserRefusalCode::BrowserBindingStale,
            format!("browser process {pid} is no longer available"),
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).contains("--user-data-dir"))
}

// 【補足】PID が所有する「実体のある」ウィンドウ ID 一覧。タイトルが空・大きさ 0 のウィンドウ
// （WindowServer 上の補助的なウィンドウ）は数えない。is_only_exact_native_window() が使う。
fn exact_browser_surface_ids(
    windows: impl IntoIterator<Item = crate::windows::WindowInfo>,
    pid: i64,
) -> Vec<u64> {
    windows
        .into_iter()
        .filter(|window| {
            i64::from(window.pid) == pid
                && !window.title.trim().is_empty()
                && window.bounds.width > 0.0
                && window.bounds.height > 0.0
        })
        .map(|window| u64::from(window.window_id))
        .collect()
}

// 【補足】`ps -o lstart= -o comm=` で (開始時刻, 実行ファイルパス) を得る。lstart は
// "Mon Jan  1 12:34:56 2026" のような固定幅 24 文字なので、先頭 24 文字で分割している。
async fn process_details(pid: i64) -> Result<(String, String), BrowserRefusal> {
    let output = tokio::process::Command::new("ps")
        .args(["-p", &pid.to_string(), "-o", "lstart=", "-o", "comm="])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .await
        .map_err(|error| {
            refusal(
                BrowserRefusalCode::BrowserRouteUnavailable,
                format!("could not inspect browser process {pid}: {error}"),
            )
        })?;
    if !output.status.success() {
        return Err(refusal(
            BrowserRefusalCode::BrowserBindingStale,
            format!("browser process {pid} is no longer available"),
        ));
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if text.is_empty() {
        return Err(refusal(
            BrowserRefusalCode::BrowserBindingStale,
            format!("browser process {pid} has no process identity"),
        ));
    }
    let split = text
        .char_indices()
        .nth(24)
        .map(|(index, _)| index)
        .unwrap_or(text.len());
    let (started, executable) = text.split_at(split);
    Ok((started.trim().to_owned(), executable.trim().to_owned()))
}

// 【補足】lsof の `-Fn` 出力（n<host>:<port> の行）から、ホストがループバックのポートだけを取り出す。
// `*:9333`（全インターフェース）や `0.0.0.0` で待ち受けているものは、外部公開されている可能性があり除外する。
// 結果は昇順・重複なし。
fn parse_loopback_lsof_ports(text: &str) -> Vec<u16> {
    let mut ports = text
        .lines()
        .filter_map(|line| line.trim().strip_prefix('n'))
        .filter_map(|address| {
            let (host, port) = address.rsplit_once(':')?;
            let host = host.trim_matches(['[', ']']);
            matches!(host, "127.0.0.1" | "::1" | "localhost")
                .then(|| port.parse::<u16>().ok())
                .flatten()
        })
        .collect::<Vec<_>>();
    ports.sort_unstable();
    ports.dedup();
    ports
}

// 【補足】指定 PID が TCP で待ち受けているループバックのポート一覧（lsof のオプションの意味は
// cdp_client.rs の listening_ports() と同じ）。lsof 自体を起動できなければ拒否を返す。
async fn loopback_ports_for_pid(pid: i64) -> Result<Vec<u16>, BrowserRefusal> {
    let output = tokio::process::Command::new("lsof")
        .args([
            "-a",
            "-p",
            &pid.to_string(),
            "-iTCP",
            "-sTCP:LISTEN",
            "-Fn",
            "-P",
        ])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .await
        .map_err(|error| {
            refusal(
                BrowserRefusalCode::BrowserRouteUnavailable,
                format!("could not inspect browser listeners: {error}"),
            )
        })?;
    Ok(parse_loopback_lsof_ports(&String::from_utf8_lossy(
        &output.stdout,
    )))
}

async fn active_port_endpoint(
    pid: i64,
    product: BrowserProduct,
) -> Result<Option<OwnedEndpoint>, BrowserRefusal> {
    // The Chrome 144+ existing-profile bridge deliberately returns 404 for
    // legacy /json discovery. Its exact browser WebSocket path is instead
    // published in the default profile's DevToolsActivePort file. Custom
    // user-data dirs remain on the launch/HTTP discovery paths because this
    // adapter cannot safely recover an arbitrary argv path from `ps` text.
    //
    // 日本語
    // Chrome 144 以降の既存プロファイル用の橋渡しは、従来の /json 検出に意図的に 404 を返す。
    // 代わりに、正確なブラウザー WebSocket パスを既定プロファイルの DevToolsActivePort ファイルに書き出す。
    // 独自の user-data-dir を使う場合は起動時/HTTP 検出の経路のままにする。この実装は `ps` の出力テキストから
    // 任意の引数パスを安全に復元できないため。
    //
    // 【補足】手順: 1) 独自プロファイルなら対象外（None）→ 2) 製品の既定プロファイルの場所を決める →
    // 3) DevToolsActivePort を読む（なければ None）→ 4) 内容を厳格に解析（不正なら拒否）→
    // 5) そのポートを本当にこの PID が待ち受けているか lsof で確認（していなければ None）→
    // 6) 所有の根拠（DevtoolsActivePortsFile）付きでエンドポイントを返す。
    if process_uses_custom_user_data_dir(pid).await? {
        return Ok(None);
    }
    let Some(user_data_dir) = default_user_data_dir(product) else {
        return Ok(None);
    };
    let text = match tokio::fs::read_to_string(user_data_dir.join("DevToolsActivePort")).await {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(refusal(
                BrowserRefusalCode::BrowserRouteUnavailable,
                format!("could not read the browser's DevToolsActivePort file: {error}"),
            ))
        }
    };
    let Some((port, path)) = parse_devtools_active_port(&text) else {
        return Err(refusal(
            BrowserRefusalCode::BrowserEndpointOwnerMismatch,
            "the browser's DevToolsActivePort file did not contain one exact browser endpoint",
        ));
    };
    if !loopback_ports_for_pid(pid).await?.contains(&port) {
        return Ok(None);
    }
    Ok(Some(OwnedEndpoint {
        ws_url: format!("ws://127.0.0.1:{port}{path}"), // ブラウザー全体の WebSocket URL
        http_port: Some(port),
        ownership: EndpointOwnershipProof {
            method: EndpointOwnershipMethod::DevtoolsActivePortsFile,
            owner_pid: pid,
            listener_pid: None,
            detail: Some(
                "exact default-profile DevToolsActivePort path plus lsof loopback listener owner"
                    .to_owned(),
            ),
        },
    }))
}

// 【補足】`127.0.0.1:{port}/json/version` に HTTP GET し、応答 JSON の webSocketDebuggerUrl を返す。
// 2 秒でタイムアウト、応答が 256KB を超えたら打ち切り（無関係なサーバーへの防御）。
// Content-Length 分の本文が揃うか、接続が閉じられるまで読む（cdp_client.rs の http_get_json と同じ理由）。
// 返す URL のポートが問い合わせたポートと一致しない（別の場所を指している）場合は None にする。
async fn browser_websocket_url(port: u16) -> Option<String> {
    tokio::time::timeout(Duration::from_secs(2), async move {
        let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .ok()?;
        let request = format!(
            "GET /json/version HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
        );
        stream.write_all(request.as_bytes()).await.ok()?;
        let mut bytes = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            let read = stream.read(&mut chunk).await.ok()?;
            if read == 0 {
                break;
            }
            bytes.extend_from_slice(&chunk[..read]);
            if bytes.len() > 256 * 1024 {
                return None;
            }
            if let Some(header_end) = bytes.windows(4).position(|part| part == b"\r\n\r\n") {
                let headers = String::from_utf8_lossy(&bytes[..header_end]);
                if let Some(length) = headers.lines().find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("content-length")
                        .then(|| value.trim().parse::<usize>().ok())
                        .flatten()
                }) {
                    if bytes.len() >= header_end + 4 + length {
                        break;
                    }
                }
            }
        }
        let body_start = bytes.windows(4).position(|part| part == b"\r\n\r\n")? + 4;
        let value: serde_json::Value = serde_json::from_slice(&bytes[body_start..]).ok()?;
        let url = value.get("webSocketDebuggerUrl")?.as_str()?.to_owned();
        (loopback_websocket_port(&url) == Some(port)).then_some(url)
    })
    .await
    .ok()
    .flatten()
}

// 【補足】`#[async_trait]` はトレイトの async fn を使えるようにするマクロ（コア側の定義と対になる）。
// 各メソッドの契約（何を返すべきか、副作用の可否）は crates/cua-driver-core/src/browser/platform.rs の
// トレイト定義のドキュメントを参照。
#[async_trait]
impl BrowserPlatform for MacOsBrowserPlatform {
    // 【補足】macOS では、単独ブラウザーへの CDP Input（信頼された入力）を使うとブラウザーウィンドウが
    // アクティブになってしまう、という制約をコアに伝える（バックグラウンド操作を保証できない理由）。
    fn standalone_trusted_input_background_limitation(&self) -> Option<&'static str> {
        Some("Chromium's trusted CDP Input route activates its standalone browser window on macOS")
    }

    // 【補足】ブラウザー操作をエージェントカーソル（画面上のオーバーレイ）で見せる。表示専用で、入力や
    // フォーカスには一切影響しない。手順:
    // 1. セッション名や CDP ターゲットが空、またはセッション終了済みなら何もしない。
    // 2. BrowserCursorTracker で、同じウィンドウ内のどのセッションのカーソルを表示/非表示にするか決めて反映する。
    // 3. 非アクティブタブの操作やカーソル無効時はここで終わり（見えていないタブの操作でカーソルを動かさない）。
    // 4. 座標があれば、カーソルを対象ウィンドウの上に固定し、その位置までアニメーションさせて位置を記録する。
    // 5. クリック・入力・ドラッグ系の操作なら、その位置で波紋（ClickPulse）を表示する。
    async fn visualize_browser_action(&self, action: BrowserVisualAction) {
        if action.session.is_empty()
            || action.cdp_target_id.is_empty()
            || cua_driver_core::session::is_session_ended(&action.session)
        {
            return;
        }

        let visibility_updates = self.browser_cursors.lock().unwrap().update(
            &action.session,
            action.window_id,
            &action.cdp_target_id,
            action.tab_is_active,
        );
        let cursor_enabled = self
            .cursor_registry
            .get_or_create(&action.session)
            .config
            .enabled;
        for (key, visible) in visibility_updates {
            let enabled = if key == action.session {
                visible && cursor_enabled
            } else {
                visible
                    && self
                        .cursor_registry
                        .get(&key)
                        .is_some_and(|state| state.config.enabled)
            };
            crate::cursor::overlay::send_command(
                key,
                cursor_overlay::OverlayCommand::SetEnabled(enabled),
            );
        }
        if !action.tab_is_active || !cursor_enabled {
            return;
        }
        let (Some(screen_x), Some(screen_y)) = (action.screen_x, action.screen_y) else {
            return;
        };
        if !screen_x.is_finite() || !screen_y.is_finite() {
            return;
        }

        crate::cursor::overlay::send_command(
            action.session.clone(),
            cursor_overlay::OverlayCommand::PinAbove(action.window_id),
        );
        crate::cursor::overlay::animate_cursor_to(action.session.clone(), screen_x, screen_y).await;
        self.cursor_registry
            .update_position(&action.session, screen_x, screen_y);

        if matches!(
            action.kind,
            BrowserVisualActionKind::Click
                | BrowserVisualActionKind::Type
                | BrowserVisualActionKind::RightClick
                | BrowserVisualActionKind::DoubleClick
                | BrowserVisualActionKind::Drag
        ) {
            crate::cursor::overlay::send_command(
                action.session,
                cursor_overlay::OverlayCommand::ClickPulse {
                    x: screen_x,
                    y: screen_y,
                },
            );
        }
    }

    // 【補足】PID のアプリ名・バンドル ID を取得し（起動中アプリ一覧 → 見つからなければ PID から直接取得）、
    // エンジン系統（Chromium/WebKit/Gecko）・製品・CDP 対応可否を判定する。CDP に対応するのは Chromium 系だけ。
    // アプリ一覧取得は同期 API なので spawn_blocking で実行する。
    async fn classify_browser(&self, pid: i64) -> Result<BrowserClassification, BrowserRefusal> {
        let (app, fallback_name, fallback_bundle_id) = tokio::task::spawn_blocking(move || {
            let app = crate::apps::list_running_apps()
                .into_iter()
                .find(|app| i64::from(app.pid) == pid);
            let fallback_name = crate::apps::get_app_name_for_pid(pid as i32);
            let fallback_bundle_id = crate::apps::bundle_id_for_pid(pid as i32);
            (app, fallback_name, fallback_bundle_id)
        })
        .await
        .unwrap_or((None, None, None));
        let name = app
            .as_ref()
            .map(|app| app.name.as_str())
            .or(fallback_name.as_deref())
            .unwrap_or("");
        let bundle_id = app
            .as_ref()
            .and_then(|app| app.bundle_id.as_deref())
            .or(fallback_bundle_id.as_deref())
            .unwrap_or("");
        let chromium = is_chromium(name, bundle_id);
        let webkit = bundle_id == "com.apple.Safari" || name.eq_ignore_ascii_case("Safari");
        let gecko = is_firefox(name, bundle_id);
        let product_kind = browser_product(name, bundle_id);
        Ok(BrowserClassification {
            is_browser: chromium || webkit || gecko,
            engine: if chromium {
                BrowserEngineFamily::Chromium
            } else if webkit {
                BrowserEngineFamily::Webkit
            } else if gecko {
                BrowserEngineFamily::Gecko
            } else {
                BrowserEngineFamily::Unknown
            },
            product_kind,
            product: (!name.is_empty()).then(|| name.to_owned()),
            channel: None,
            supports_cdp: chromium,
        })
    }

    // 【補足】window_id のウィンドウを WindowServer の一覧から探し、所有 PID が一致することを確認して
    // タイトル・位置・大きさと所有の根拠（CGWindow の所有 PID）を返す。見つからなければ BindingStale、
    // 別プロセスのものなら WrongTargetRefused で拒否する。
    async fn native_window(
        &self,
        pid: i64,
        window_id: u64,
    ) -> Result<NativeWindowInfo, BrowserRefusal> {
        let window_id_u32 = u32::try_from(window_id).map_err(|_| {
            refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                format!("window_id {window_id} is outside the macOS window-id range"),
            )
        })?;
        let window = tokio::task::spawn_blocking(move || {
            crate::windows::all_windows()
                .into_iter()
                .find(|window| window.window_id == window_id_u32)
        })
        .await
        .ok()
        .flatten()
        .ok_or_else(|| {
            refusal(
                BrowserRefusalCode::BrowserBindingStale,
                format!("macOS window {window_id} is no longer available"),
            )
        })?;
        if i64::from(window.pid) != pid {
            return Err(refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                format!("window {window_id} is not owned by pid {pid}"),
            ));
        }
        Ok(NativeWindowInfo {
            pid,
            window_id,
            title: window.title,
            bounds: Rect::new(
                window.bounds.x,
                window.bounds.y,
                window.bounds.width,
                window.bounds.height,
            ),
            geometry_exact: true,
            ownership: NativeOwnershipProof {
                method: NativeOwnershipMethod::WindowServerOwner,
                owner_pid: pid,
                detail: Some("CGWindow owner pid".to_owned()),
            },
        })
    }

    // 【補足】PID が持つ実体のあるウィンドウが、指定の window_id ただ 1 つかどうか。
    // macOS では WindowServer で数えられるので常に Some(true/false) を返す（None にはしない）。
    async fn is_only_exact_native_window(
        &self,
        pid: i64,
        window_id: u64,
    ) -> Result<Option<bool>, BrowserRefusal> {
        let windows = tokio::task::spawn_blocking(move || {
            exact_browser_surface_ids(crate::windows::all_windows(), pid)
        })
        .await
        .map_err(|error| {
            refusal(
                BrowserRefusalCode::BrowserRouteUnavailable,
                format!("could not enumerate macOS browser windows: {error}"),
            )
        })?;
        Ok(Some(windows.len() == 1 && windows[0] == window_id))
    }

    // 【補足】PID が待ち受けるループバックポートを順に調べ、`/json/version` に応答する最初のものを、
    // 「lsof で確認した待ち受けプロセス」を根拠として返す。副作用はない（何も起動しない）。
    async fn discover_owned_endpoint(
        &self,
        pid: i64,
    ) -> Result<Option<OwnedEndpoint>, BrowserRefusal> {
        for port in loopback_ports_for_pid(pid).await? {
            if let Some(ws_url) = browser_websocket_url(port).await {
                return Ok(Some(OwnedEndpoint {
                    ws_url,
                    http_port: Some(port),
                    ownership: EndpointOwnershipProof {
                        method: EndpointOwnershipMethod::ListeningSocketPid,
                        owner_pid: pid,
                        listener_pid: None,
                        detail: Some("lsof loopback listener owner".to_owned()),
                    },
                }));
            }
        }
        Ok(None)
    }

    // 【補足】既存プロファイルの利用が承認された要求でのエンドポイント探索。順に:
    // 1. DevToolsActivePort ファイル経由（Chrome 144 以降の既定プロファイル）。
    // 2. `/json/version` に応答するポートがちょうど 1 つならそれ。複数なら曖昧として拒否。
    // 3. どちらもなければ None（下のコメントのとおり、単なる待ち受けポートは DevTools とみなさない）。
    async fn discover_existing_profile_endpoint(
        &self,
        pid: i64,
    ) -> Result<Option<OwnedEndpoint>, BrowserRefusal> {
        let classification = self.classify_browser(pid).await?;
        if let Some(endpoint) = active_port_endpoint(pid, classification.product_kind).await? {
            return Ok(Some(endpoint));
        }
        let ports = loopback_ports_for_pid(pid).await?;
        let mut discovered = Vec::new();
        for port in &ports {
            if let Some(ws_url) = browser_websocket_url(*port).await {
                discovered.push((*port, ws_url));
            }
        }
        if discovered.len() == 1 {
            let (port, ws_url) = discovered.pop().expect("one discovered endpoint");
            return Ok(Some(OwnedEndpoint {
                ws_url,
                http_port: Some(port),
                ownership: EndpointOwnershipProof {
                    method: EndpointOwnershipMethod::ListeningSocketPid,
                    owner_pid: pid,
                    listener_pid: None,
                    detail: Some("lsof loopback listener owner plus /json/version".to_owned()),
                },
            }));
        }
        if discovered.len() > 1 {
            return Err(refusal(
                BrowserRefusalCode::BrowserBindingAmbiguous,
                "multiple browser-level DevTools endpoints are owned by the approved process",
            ));
        }
        // A bare listener is not enough to identify DevTools before approval:
        // Chromium can own unrelated loopback services. The setup path below
        // correlates a listener with the exact checkbox transition and the
        // pooled WebSocket claim proves the protocol before attachment.
        // 承認の前に DevTools を識別するには、リスナーが存在するという情報だけでは
        // 足りない。Chromium は無関係なループバックサービスも所有できる。後続の
        // セットアップでは、リスナーと特定のチェックボックスの状態遷移を対応付け、
        // 接続プールの WebSocket を確保する過程でプロトコルを確認してから接続する。
        Ok(None)
    }

    // 【補足】承認済みセットアップ時に記録した WebSocket URL（expected_ws_url）が今も同じプロセスのものか再確認する。
    // 1. URL がループバックでなければ拒否。 2. そのポートを PID が待ち受けていなければ None（ブラウザー終了など）。
    // 3. DevToolsActivePort から URL が取れれば、承認時と一致するか照合（違えば拒否）。
    // 4. 取れなければ、lsof でポート所有を確認したことを根拠に、承認済み URL をそのまま返す。
    async fn reprove_existing_profile_endpoint(
        &self,
        pid: i64,
        expected_ws_url: &str,
    ) -> Result<Option<OwnedEndpoint>, BrowserRefusal> {
        let Some(port) = loopback_websocket_port(expected_ws_url) else {
            return Err(refusal(
                BrowserRefusalCode::BrowserEndpointOwnerMismatch,
                "the approved existing-profile endpoint is not loopback-only",
            ));
        };
        if !loopback_ports_for_pid(pid).await?.contains(&port) {
            return Ok(None);
        }
        let classification = self.classify_browser(pid).await?;
        if let Some(endpoint) = active_port_endpoint(pid, classification.product_kind).await? {
            if endpoint.ws_url != expected_ws_url {
                return Err(refusal(
                    BrowserRefusalCode::BrowserEndpointOwnerMismatch,
                    "the browser's exact DevTools endpoint changed after approval",
                ));
            }
            return Ok(Some(endpoint));
        }
        Ok(Some(OwnedEndpoint {
            ws_url: expected_ws_url.to_owned(),
            http_port: Some(port),
            ownership: EndpointOwnershipProof {
                method: EndpointOwnershipMethod::ListeningSocketPid,
                owner_pid: pid,
                listener_pid: None,
                detail: Some("lsof owner of exact approved endpoint".to_owned()),
            },
        }))
    }

    // 【補足】既存の Chrome プロファイルでリモートデバッグを有効化し、新しく現れたエンドポイントを特定する。
    // 1. 製品に対応したセットアップ手順（descriptor）がなければ拒否。PID/ウィンドウ ID を macOS の型に変換。
    // 2. 事前の待ち受けポート一覧を記録する（後で「新しく増えたポート」を見分けるため）。
    // 3. フォーカス抑制下で setup_ui::enable() を実行し、chrome://inspect のリモートデバッグ設定を UI 操作で有効化。
    // 4. 最大 5 秒、100ms 間隔で: DevToolsActivePort → `/json/version` 応答ポート → 新規に増えた唯一のポート、
    //    の順にエンドポイントを探す。候補が複数なら曖昧として拒否、期限切れなら BrowserRequiresSetup。
    // 5. 失敗時は handle.abort() で UI 操作をロールバックしてエラーを返す。
    // 6. 成功時は handle を setup_ui に保留（retain_pending）し、後で commit/abort できるようにする。
    //    戻り値には「ウィンドウを前面に出したか」「グローバル入力を注入したか」などの副作用の記録も含める。
    async fn setup_existing_profile_endpoint(
        &self,
        request: ExistingProfileSetupRequest,
    ) -> Result<ExistingProfileSetupOutcome, BrowserRefusal> {
        let descriptor = existing_profile_setup_descriptor(request.browser).ok_or_else(|| {
            refusal(
                BrowserRefusalCode::BrowserRouteUnavailable,
                format!(
                    "approved existing-profile setup is not implemented for {:?}",
                    request.browser
                ),
            )
        })?;
        let pid = i32::try_from(request.pid).map_err(|_| {
            refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                "the approved browser pid is outside the macOS process-id range",
            )
        })?;
        let window_id = u32::try_from(request.window_id).map_err(|_| {
            refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                "the approved browser window is outside the macOS window-id range",
            )
        })?;
        let listeners_before = loopback_ports_for_pid(request.pid).await?;
        let handle = crate::focus_guard::with_focus_suppressed_now(
            Some(pid),
            "browser_prepare.remote_debugging",
            || async move {
                tokio::task::spawn_blocking(move || {
                    super::setup_ui::enable(pid, window_id, descriptor)
                })
                .await
                .map_err(|error| {
                    refusal(
                        BrowserRefusalCode::BrowserRouteUnavailable,
                        format!(
                            "could not inspect {}'s remote-debugging setup UI: {error}",
                            descriptor.product_name
                        ),
                    )
                })?
            },
        )
        .await?;
        let opened_setup_page = handle.opened_setup_page;
        let enabled_remote_debugging = handle.enabled_remote_debugging;
        let used_bounded_pixel_fallback = handle.used_bounded_pixel_fallback;
        let focused_setup_address_field = handle.focused_setup_address_field;
        let foregrounded_window = handle.foregrounded_window;
        let injected_global_input = handle.injected_global_input;

        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        let endpoint_result = loop {
            match active_port_endpoint(request.pid, request.browser).await {
                Ok(Some(endpoint)) => break Ok(endpoint),
                Ok(None) => {}
                Err(error) => break Err(error),
            }
            let ports = match loopback_ports_for_pid(request.pid).await {
                Ok(ports) => ports,
                Err(error) => break Err(error),
            };
            let mut endpoints = Vec::new();
            for port in &ports {
                if let Some(ws_url) = browser_websocket_url(*port).await {
                    endpoints.push((*port, ws_url, "lsof owner plus /json/version"));
                }
            }
            if endpoints.is_empty() {
                let correlated = ports
                    .iter()
                    .copied()
                    .filter(|port| !listeners_before.contains(port))
                    .collect::<Vec<_>>();
                if let [port] = correlated.as_slice() {
                    endpoints.push((
                        *port,
                        format!("ws://127.0.0.1:{port}/devtools/browser"), // 推定したブラウザー WS URL
                        "new PID-owned listener correlated with exact approved setup",
                    ));
                } else if correlated.len() > 1 {
                    break Err(refusal(
                        BrowserRefusalCode::BrowserBindingAmbiguous,
                        format!(
                            "{} exposed multiple newly correlated PID-owned listeners",
                            descriptor.product_name
                        ),
                    ));
                }
            }
            match endpoints.as_slice() {
                [(port, ws_url, detail)] => {
                    break Ok(OwnedEndpoint {
                        ws_url: ws_url.clone(),
                        http_port: Some(*port),
                        ownership: EndpointOwnershipProof {
                            method: EndpointOwnershipMethod::ListeningSocketPid,
                            owner_pid: request.pid,
                            listener_pid: None,
                            detail: Some((*detail).to_owned()),
                        },
                    })
                }
                [] if std::time::Instant::now() < deadline => {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
                [] => {
                    break Err(refusal(
                        BrowserRefusalCode::BrowserRequiresSetup,
                        format!(
                            "{} did not expose a uniquely PID-owned loopback endpoint after the exact setup action",
                            descriptor.product_name
                        ),
                    ))
                }
                _ => {
                    break Err(refusal(
                        BrowserRefusalCode::BrowserBindingAmbiguous,
                        format!(
                            "{} exposed multiple PID-owned endpoint candidates after the exact setup action",
                            descriptor.product_name
                        ),
                    ))
                }
            }
        };
        let endpoint = match endpoint_result {
            Ok(endpoint) => endpoint,
            Err(error) => {
                let error =
                    tokio::task::spawn_blocking(move || handle.abort(pid, window_id, error))
                        .await
                        .map_err(|join_error| {
                            refusal(
                                BrowserRefusalCode::BrowserRouteUnavailable,
                                format!("could not roll back browser setup: {join_error}"),
                            )
                        })?;
                return Err(error);
            }
        };
        super::setup_ui::retain_pending(pid, window_id, handle)?;

        Ok(ExistingProfileSetupOutcome {
            opened_setup_page,
            closed_setup_page: false,
            enabled_remote_debugging,
            used_bounded_pixel_fallback,
            focused_setup_address_field,
            foregrounded_window,
            injected_global_input,
            endpoint: Some(endpoint),
        })
    }

    // 【補足】setup で保留したセットアップを確定し、後片付け（設定ページを閉じる等）を行う（setup_ui::commit_pending）。
    // 【推測】戻り値の bool は後片付けを実際に行ったかどうか。
    async fn commit_existing_profile_setup(
        &self,
        request: ExistingProfileSetupRequest,
    ) -> Result<bool, BrowserRefusal> {
        let pid = i32::try_from(request.pid).map_err(|_| {
            refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                "the approved browser pid is outside the macOS process-id range",
            )
        })?;
        let window_id = u32::try_from(request.window_id).map_err(|_| {
            refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                "the approved browser window is outside the macOS window-id range",
            )
        })?;
        tokio::task::spawn_blocking(move || super::setup_ui::commit_pending(pid, window_id))
            .await
            .map_err(|error| {
                refusal(
                    BrowserRefusalCode::BrowserRouteUnavailable,
                    format!("could not commit exact browser setup cleanup: {error}"),
                )
            })?
    }

    // 【補足】保留中のセットアップを取り消して元の状態に戻す（setup_ui::abort_pending）。
    // 戻り値は呼び出し元に返すべき拒否（ロールバック失敗時はその旨の拒否に置き換わる）。
    async fn abort_existing_profile_setup(
        &self,
        request: ExistingProfileSetupRequest,
        error: BrowserRefusal,
    ) -> BrowserRefusal {
        let Ok(pid) = i32::try_from(request.pid) else {
            return error;
        };
        let Ok(window_id) = u32::try_from(request.window_id) else {
            return error;
        };
        tokio::task::spawn_blocking(move || super::setup_ui::abort_pending(pid, window_id, error))
            .await
            .unwrap_or_else(|join_error| {
                refusal(
                    BrowserRefusalCode::BrowserRouteUnavailable,
                    format!("could not roll back exact browser setup: {join_error}"),
                )
            })
    }

    // 【補足】Chrome の「リモートデバッグを許可しますか？」シートの処理を consent_ui.rs に委譲する。
    async fn handle_existing_profile_consent(
        &self,
        request: BrowserConsentRequest,
    ) -> Result<BrowserConsentOutcome, BrowserRefusal> {
        super::consent_ui::handle(request).await
    }

    // 【補足】PID 再利用を見抜くためのプロセス指紋（開始時刻のハッシュ＋実行ファイルパス）を返す。
    async fn process_fingerprint(&self, pid: i64) -> Result<ProcessFingerprint, BrowserRefusal> {
        let (started, executable) = process_details(pid).await?;
        Ok(ProcessFingerprint {
            pid,
            start_time: Some(stable_hash(&started)),
            executable: (!executable.is_empty()).then_some(executable),
        })
    }

    // 【補足】macOS 側では「既にあるエンドポイントを報告する」ことだけを行い、無ければ BrowserRequiresSetup で拒否する。
    // ブラウザーの起動など能動的な準備は、検証済みの専用プロファイルに限ってコア側が担当する。
    async fn prepare_endpoint(
        &self,
        request: PrepareRequest,
    ) -> Result<PrepareOutcome, BrowserRefusal> {
        if let Some(endpoint) = self.discover_owned_endpoint(request.pid).await? {
            return Ok(PrepareOutcome {
                action: PrepareAction::AlreadyPrepared,
                prepared_pid: Some(endpoint.ownership.owner_pid),
                endpoint: Some(endpoint),
                message: "An owned loopback DevTools endpoint is already available.".to_owned(),
                side_effects: Default::default(),
                attachment: None,
            });
        }
        Err(refusal(
            BrowserRefusalCode::BrowserRequiresSetup,
            "No owned endpoint is available. Acting setup is handled by shared core only for a verified driver-owned isolated profile.",
        ))
    }
}

// 【補足】単体テスト。実ブラウザーや lsof は使わず、純粋な判定関数とカーソル表示ロジックを検証する。
#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】テスト用の WindowInfo を作るヘルパー（大きさ 940x780 の通常ウィンドウ）。
    fn window(window_id: u32, pid: i32, title: &str) -> crate::windows::WindowInfo {
        crate::windows::WindowInfo {
            window_id,
            pid,
            app_name: "Electron".to_owned(),
            title: title.to_owned(),
            bounds: crate::windows::WindowBounds {
                x: 120.0,
                y: 120.0,
                width: 940.0,
                height: 780.0,
            },
            layer: 0,
            z_index: 0,
            is_on_screen: true,
            current_space_id: None,
            on_current_space: Some(true),
            space_ids: None,
        }
    }

    // 【補足】アクティブタブでのクリックで、そのセッションのカーソルが作られ、指定座標に移動することを確認する。
    #[tokio::test]
    async fn browser_visual_feedback_updates_the_declared_session_cursor() {
        let registry = Arc::new(crate::cursor::CursorRegistry::new());
        let platform = MacOsBrowserPlatform::new(registry.clone());
        platform
            .visualize_browser_action(BrowserVisualAction {
                session: "browser-cursor-test".to_owned(),
                window_id: 77,
                cdp_target_id: "tab-A".to_owned(),
                tab_is_active: true,
                screen_x: Some(321.0),
                screen_y: Some(456.0),
                kind: BrowserVisualActionKind::Click,
            })
            .await;

        let state = registry
            .get("browser-cursor-test")
            .expect("browser action should materialize its session cursor");
        let position = state.position.expect("browser cursor position");
        assert_eq!((position.x, position.y), (321.0, 456.0));
    }

    // 【補足】非アクティブタブの操作では、セッションのカーソル状態は作られるが位置は動かないことを確認する
    // （見えていないタブの操作で画面上のカーソルが飛び回らないように）。
    #[tokio::test]
    async fn inactive_tab_feedback_materializes_but_does_not_move_its_cursor() {
        let registry = Arc::new(crate::cursor::CursorRegistry::new());
        let platform = MacOsBrowserPlatform::new(registry.clone());
        platform
            .visualize_browser_action(BrowserVisualAction {
                session: "browser-cursor-hidden".to_owned(),
                window_id: 77,
                cdp_target_id: "tab-hidden".to_owned(),
                tab_is_active: false,
                screen_x: Some(321.0),
                screen_y: Some(456.0),
                kind: BrowserVisualActionKind::Click,
            })
            .await;

        let state = registry
            .get("browser-cursor-hidden")
            .expect("browser action should establish its session-to-tab binding");
        assert!(
            state.position.is_none(),
            "an inactive tab must not animate or move its visible cursor"
        );
    }

    // 【補足】BrowserCursorTracker の表示切り替え規則: 非アクティブなら自分だけ非表示、同じウィンドウで別セッションが
    // アクティブになると前のセッションは非表示、別ウィンドウのセッションには影響しない。
    #[test]
    fn browser_cursor_tracker_shows_only_the_active_tabs_session_per_window() {
        let mut tracker = BrowserCursorTracker::default();
        assert_eq!(
            tracker.update("session-red", 77, "tab-A", false),
            vec![("session-red".to_owned(), false)]
        );

        let first_active = tracker.update("session-red", 77, "tab-A", true);
        assert_eq!(first_active, vec![("session-red".to_owned(), true)]);

        let second_active = tracker
            .update("session-blue", 77, "tab-B", true)
            .into_iter()
            .collect::<HashMap<_, _>>();
        assert_eq!(second_active.get("session-red"), Some(&false));
        assert_eq!(second_active.get("session-blue"), Some(&true));

        let other_window = tracker.update("session-green", 88, "tab-C", true);
        assert_eq!(
            other_window,
            vec![("session-green".to_owned(), true)],
            "an active tab in another native window must not hide this window"
        );
    }

    // 【補足】127.0.0.1 と [::1] のポートだけを採用し、* や 0.0.0.0（外部公開の可能性）は捨てることを確認する。
    #[test]
    fn lsof_parser_accepts_only_loopback_listeners() {
        let input = "n127.0.0.1:9222\nn*:9333\nn[::1]:9444\nn0.0.0.0:9555\n";
        assert_eq!(parse_loopback_lsof_ports(input), vec![9222, 9444]);
    }

    // 【補足】Electron・Chrome は Chromium と判定し、Safari や "Search"（arc を含む）・"Operator"（opera を含む）は
    // 単語一致なので誤判定しないことを確認する。
    #[test]
    fn browser_classifier_covers_embedded_and_standalone_chromium() {
        assert!(is_chromium("Electron", "com.example.fixture"));
        assert!(is_chromium("Google Chrome", "com.google.Chrome"));
        assert!(!is_chromium("Safari", "com.apple.Safari"));
        assert!(!is_chromium("Search", "com.example.Search"));
        assert!(!is_chromium("Operator", "com.example.Operator"));
    }

    // 【補足】Firefox の判定も単語一致で、"FirefoxHelper" や "Waterfox" を含めないことを確認する。
    #[test]
    fn firefox_classifier_uses_product_tokens() {
        assert!(is_firefox("Firefox", "org.mozilla.firefox"));
        assert!(is_firefox("Mozilla Firefox", "org.mozilla.firefox"));
        assert!(!is_firefox("FirefoxHelper", "com.example.FirefoxHelper"));
        assert!(!is_firefox("Waterfox", "net.waterfox.current"));
    }

    // 【補足】WebSocket URL からループバックのポートを正しく取り出し、別ポートや外部ホスト（192.0.2.1）を
    // 受け入れないことを確認する（確認済みの待ち受けポートと違う場所へ接続させないため）。
    #[test]
    fn websocket_url_must_keep_the_attested_listener_port() {
        assert_eq!(
            loopback_websocket_port("ws://127.0.0.1:9222/devtools/browser/id"), // 正常なケース
            Some(9222)
        );
        assert_ne!(
            loopback_websocket_port("ws://localhost:9333/devtools/browser/foreign"), // 別ポート
            Some(9222)
        );
        assert_eq!(
            loopback_websocket_port("ws://192.0.2.1:9222/devtools"), // 外部ホスト
            None
        );
    }

    // 【補足】DevToolsActivePort の解析: 正しい 2 行だけを受け入れ、page 用パス・余分な 3 行目・
    // パストラバーサル（../）を含む ID は拒否することを確認する。
    #[test]
    fn active_port_parser_requires_one_exact_browser_path() {
        assert_eq!(
            parse_devtools_active_port(
                "9222\n/devtools/browser/f1d991b4-2694-4b28-b63a-1f2a8da3a435\n"
            ),
            Some((
                9222,
                "/devtools/browser/f1d991b4-2694-4b28-b63a-1f2a8da3a435"
            ))
        );
        assert_eq!(
            parse_devtools_active_port("9222\n/devtools/page/id\n"),
            None
        );
        assert_eq!(
            parse_devtools_active_port("9222\n/devtools/browser/id\nextra\n"),
            None
        );
        assert_eq!(
            parse_devtools_active_port("9222\n/devtools/browser/../page\n"),
            None
        );
    }

    // 【補足】タイトルのない補助ウィンドウは数えず、実体のあるウィンドウ 7 だけが残ることを確認する。
    #[test]
    fn embedded_window_proof_ignores_untitled_window_server_helpers() {
        let mut helper = window(8, 42, "");
        helper.is_on_screen = false;
        let ids = exact_browser_surface_ids([window(7, 42, "CuaTestHarness Electron"), helper], 42);
        assert_eq!(ids, vec![7]);
    }

    // 【補足】タイトル付きウィンドウが複数あれば全部残す（＝「唯一のウィンドウ」とは判定されない）ことを確認する。
    #[test]
    fn embedded_window_proof_retains_multiple_titled_browser_surfaces() {
        let ids = exact_browser_surface_ids(
            [
                window(7, 42, "Primary browser window"),
                window(8, 42, "Secondary browser window"),
            ],
            42,
        );
        assert_eq!(ids, vec![7, 8]);
    }
}
