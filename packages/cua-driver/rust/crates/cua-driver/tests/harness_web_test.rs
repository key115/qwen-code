//! Integration tests against the CuaTestHarness.WebView (WPF + WebView2)
//! and CuaTestHarness.Electron hosts. Both load the same
//! `tests/fixtures/shared/web/index.html`, so the same `page` tool flows
//! are exercised against two Chromium-based hosts.
//!
//! Run via:
//!   cargo test --test harness_web_test -- --ignored --nocapture
//!
//! The page-tool tests cover CDP discovery and a DOM round-trip together.
//! WebView2 can expose its listener before its first page target is ready, so
//! the driver must tolerate a briefly empty `/json` response.
//!
//! CuaTestHarness.WebView（WPF と WebView2）および CuaTestHarness.Electron を
//! 対象とした統合テスト。両方が同じ `tests/fixtures/shared/web/index.html` を
//! 読み込むため、Chromium ベースの二つのホストで同じ `page` ツールの操作を検証できる。
//!
//! 上記の Cargo コマンドで実行する。
//!
//! page ツールのテストでは、CDP の接続先の検出と DOM とのやり取りをまとめて検証する。
//! WebView2 は最初のページターゲットの準備前に接続を受け付け始めることがあるので、
//! ドライバーは `/json` がしばらく空の応答を返しても処理を続けられる必要がある。

// 【補足】このファイルの役割:
// - Windows 専用の E2E テスト。Web 技術で作られた UI（WebView2 を埋め込んだ WPF アプリ、Electron アプリ）を
//   cua-driver の `page` ツール（Chrome DevTools Protocol = CDP 経由で DOM を直接操作する機能）と、
//   座標指定クリック（PX targeting）で操作できるかを確かめる。
// - CDP: Chromium 系ブラウザーをデバッグポート経由で外部から操作するプロトコル。
//   ドライバーは `http://127.0.0.1:<port>/json` でページ一覧を取得し、WebSocket で接続する。
//   ここでは空きポートを割り当て、アプリ側（CUA_WEBVIEW_CDP_PORT / CUA_ELECTRON_CDP_PORT）と
//   ドライバー側（CUA_DRIVER_CDP_PORT）に同じ番号を渡して両者を繋ぐ。
// - 合否は FixtureJournal（cua-driver-testkit/src/journal.rs）で判定する。Web ページ自身が DOM の状態を
//   テスト側のローカル HTTP エンドポイントに POST してくるので、ドライバーの自己申告に頼らず
//   「アプリに本当に操作が届いたか」を確認できる。
// - すべて背面配信ケースとして run_with_background_oracles 内で実行され、前面作業を邪魔していないことも検証する。
// - 関連: ドライバー側の CDP 実装は crates/cua-driver-core/src/cdp.rs、共通 Web ページは
//   tests/fixtures/shared/web/index.html。

#![cfg(target_os = "windows")]

use std::cell::Cell;
use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use cua_driver_testkit::e2e::{
    execute_case, native_background_case, recording_evidence, DriverRoute, Observation, Targeting,
};
use cua_driver_testkit::observer::TargetWindow;
use cua_driver_testkit::sentinel::run_with_background_oracles;
use cua_driver_testkit::{
    harness_app, spawn_in_job, Driver, FixtureJournal, McpDriver, ToolResponse,
};

// ── workspace paths ──────────────────────────────────────────────────────────
// ワークスペースのパス
// 【補足】テストアプリの実行ファイルの場所。環境変数（HARNESS_WEBVIEW_EXE / HARNESS_ELECTRON_EXE）
// で指定され、そのファイルが存在すればそれを優先し、無ければ標準の test-apps 配下を使う。

fn webview_exe() -> PathBuf {
    if let Ok(p) = std::env::var("HARNESS_WEBVIEW_EXE") {
        let pb = PathBuf::from(p);
        if pb.exists() {
            return pb;
        }
    }
    harness_app("harness-webview", "CuaTestHarness.WebView.exe")
}
fn electron_exe() -> PathBuf {
    if let Ok(p) = std::env::var("HARNESS_ELECTRON_EXE") {
        let pb = PathBuf::from(p);
        if pb.exists() {
            return pb;
        }
    }
    harness_app("harness-electron", "CuaTestHarness.Electron.exe")
}

// ── shared session helper ────────────────────────────────────────────────────
// 共通のセッション補助関数

// 【補足】OS に空いている TCP ポートを選ばせる（ポート 0 で bind すると OS が空き番号を割り当てる）。
// listener は関数を抜けると閉じられ、その番号を CDP 用に使う。並列実行されるテスト同士で
// 固定ポートが衝突するのを防ぐための定番テクニック（閉じてから使うまでの間に他に取られる可能性は残る）。
fn allocate_loopback_port() -> u16 {
    let listener =
        std::net::TcpListener::bind(("127.0.0.1", 0)).expect("allocate an ephemeral CDP port");
    listener.local_addr().expect("read CDP port").port()
}

// 【補足】page ツールの execute_javascript で JS 式を評価し、結果テキストに expected が含まれるまで
// 最大 5 秒、100ms 間隔で繰り返す。DOM の更新は非同期なので、クリック直後に 1 回読むだけだと不安定になる。
fn wait_for_page_text(
    driver: &mut McpDriver,
    pid: i64,
    wid: u64,
    javascript: &str,
    expected: &str,
) -> String {
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    loop {
        let response = driver.call(
            "page",
            serde_json::json!({
                "pid": pid,
                "window_id": wid,
                "action": "execute_javascript",
                "javascript": javascript,
            }),
        );
        let text = response.text().to_owned();
        if text.contains(expected) {
            return text;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "page state did not reach {expected:?}: {text:?}"
        );
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// Launch the harness exe + a cua-driver child with `CUA_DRIVER_CDP_PORT`
/// pointing at the harness's CDP endpoint. Polls list_windows until the
/// host's window appears.
///
/// ハーネスの実行ファイルと cua-driver の子プロセスを起動し、
/// `CUA_DRIVER_CDP_PORT` でハーネスの CDP 接続先を指定する。
/// ホストのウィンドウが現れるまで list_windows を繰り返し呼ぶ。
///
/// 【補足】ケース宣言（Page 指定・CDP 経路・背面配信）を作り、準備処理なしで
/// run_web_case_with_preparation に委譲する簡易版。`where F: FnOnce(...)` はジェネリクスの型制約で、
/// Java の `<F extends ...>` に相当する（F は「1 回呼べる関数」型）。
fn run_web_case<F>(toolkit: &str, action: &str, host_exe: PathBuf, title_substr: &str, f: F)
where
    F: FnOnce(i64, u64, &mut McpDriver),
{
    let case = native_background_case(toolkit, action, Targeting::Page, DriverRoute::Cdp);
    run_web_case_with_preparation(
        case,
        toolkit,
        host_exe,
        title_substr,
        |_, _, _, _| {},
        |pid, wid, driver, _| f(pid, wid, driver),
    );
}

// 【補足】Web 系テストの共通実行枠。手順:
// 1. 空きポートを確保し、FixtureJournal（状態受信用のローカル HTTP サーバー）を起動する。
// 2. CDP ポートを環境変数で渡してドライバーを起動する。CUA_DRIVER_ENABLE_LEGACY_PAGE_MUTATIONS=1 は
//    旧来の page ツールの書き換え系操作（execute_javascript・click_element など）を有効にする設定。
//    既定では無効（crates/cua-driver-core/src/page.rs 参照）なので、このテストでは明示的に有効化する。
// 3. アプリを起動し、CDP ポートと journal の URL を環境変数で渡す。stderr はパイプで受けておき、
//    起動失敗時のエラーメッセージに含める。
// 4. 最大 30 秒、タイトルに title_substr を含むウィンドウを待つ（ラベル付きループ 'ready から
//    break 'ready 値 で外側のループを抜けつつ値を返す）。途中でアプリが終了したら即失敗。
// 5. journal にページの目印 WEB_HARNESS_MARKER_v1 が届くまで待つ（ページ側のスクリプトが動き出した証拠）。
// 6. prepare（前面での下準備。録画・監視の対象外）を実行し、その後 f を背面監視付きで実行する。
// prepare と f の両方に &FixtureJournal を渡すので、各テストは journal で状態を確認できる。
fn run_web_case_with_preparation<P, F>(
    case: cua_driver_testkit::e2e::CaseSpec,
    toolkit: &str,
    host_exe: PathBuf,
    title_substr: &str,
    prepare: P,
    f: F,
) where
    P: FnOnce(i64, u64, &mut McpDriver, &FixtureJournal),
    F: FnOnce(i64, u64, &mut McpDriver, &FixtureJournal),
{
    let cell_id = case.cell_id.clone();
    execute_case(case, |evidence| {
        assert!(
            host_exe.exists(),
            "required {toolkit} host is missing at {host_exe:?}"
        );
        let cdp_port = allocate_loopback_port();
        let cdp_port_string = cdp_port.to_string();
        let journal = FixtureJournal::start();
        let mut driver = McpDriver::spawn_named_with_env(
            &cell_id,
            &[
                ("CUA_DRIVER_CDP_PORT", cdp_port_string.as_str()),
                ("CUA_DRIVER_ENABLE_LEGACY_PAGE_MUTATIONS", "1"),
            ],
        )
        .expect("required source-built Windows driver did not start");
        *evidence = recording_evidence(driver.recording_dir());

        let env_var = if toolkit == "webview2" {
            "CUA_WEBVIEW_CDP_PORT"
        } else {
            "CUA_ELECTRON_CDP_PORT"
        };
        let mut cmd = Command::new(&host_exe);
        cmd.env(env_var, &cdp_port_string)
            .env("CUA_E2E_FIXTURE_JOURNAL_URL", journal.url())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        let mut app = spawn_in_job(&mut cmd).expect("spawn web harness");
        let pid = app.id() as i64;
        // WebView2's first CoreWebView2Environment creation can exceed 12s on a
        // cold hosted runner. Keep polling the externally visible ready title;
        // process exit and the final deadline still fail closed.
        // ホスト型ランナーのコールドスタート時は、WebView2 が最初の CoreWebView2Environment を
        // 作成するのに 12 秒以上かかることがある。準備完了を示すウィンドウタイトルを外から
        // 確認できるまでポーリングし、プロセスが終了した場合や最終期限に達した場合は失敗とする。
        let deadline = std::time::Instant::now() + Duration::from_secs(30);
        let mut observed_titles = Vec::new();
        let (wid, _) = 'ready: loop {
            if let Some(status) = app.try_wait().expect("poll web harness process") {
                let mut stderr = String::new();
                if let Some(mut pipe) = app.stderr.take() {
                    let _ = pipe.read_to_string(&mut stderr);
                }
                panic!(
                    "{toolkit} fixture exited before readiness with {status}: {}",
                    stderr.trim()
                );
            }
            let response = driver.call("list_windows", serde_json::json!({ "pid": pid }));
            observed_titles.clear();
            if let Some(windows) = response.structured()["windows"].as_array() {
                for window in windows {
                    let title = window["title"].as_str().unwrap_or("");
                    observed_titles.push(title.to_owned());
                    if title.contains(title_substr) {
                        if let Some(wid) = window["window_id"].as_u64() {
                            break 'ready (wid, title.to_owned());
                        }
                    }
                }
            }
            if std::time::Instant::now() >= deadline {
                let _ = app.kill();
                let _ = app.wait();
                let mut stderr = String::new();
                if let Some(mut pipe) = app.stderr.take() {
                    let _ = pipe.read_to_string(&mut stderr);
                }
                panic!(
                    "{toolkit} window with title containing {title_substr:?} did not become ready; \
                     observed titles={observed_titles:?}; stderr={:?}",
                    stderr.trim()
                );
            }
            std::thread::sleep(Duration::from_millis(100));
        };
        driver.reaper().push(app);
        let journal_deadline = Instant::now() + Duration::from_secs(5);
        while !journal.contains("WEB_HARNESS_MARKER_v1") {
            assert!(
                Instant::now() < journal_deadline,
                "{toolkit} fixture journal did not become ready: {}",
                journal.snapshot()
            );
            std::thread::sleep(Duration::from_millis(50));
        }
        prepare(pid, wid, &mut driver, &journal);
        let (_, passed) = run_with_background_oracles(
            &mut driver,
            TargetWindow {
                pid: pid as u32,
                native_id: wid,
            },
            |driver| f(pid, wid, driver, &journal),
        )
        .unwrap_or_else(|error| panic!("background desktop contract failed: {error}"));
        Observation::delivered_with_fixture_state(passed)
    });
}

// 【補足】ウィンドウ状態を取得する。ここでは主に screenshot_width/height（キャプチャ画像の寸法）を
// 座標変換に使う。
fn snapshot(driver: &mut McpDriver, pid: i64, wid: u64) -> ToolResponse {
    driver.call(
        "get_window_state",
        serde_json::json!({
            "pid": pid,
            "window_id": wid,
            "capture_mode": "ax"
        }),
    )
}

// 【補足】list_windows から対象ウィンドウの画面上の位置と大きさ (x, y, width, height) を取り出す。
fn window_bounds(driver: &mut McpDriver, pid: i64, wid: u64) -> (f64, f64, f64, f64) {
    let response = driver.call("list_windows", serde_json::json!({ "pid": pid }));
    let window = response.structured()["windows"]
        .as_array()
        .and_then(|windows| {
            windows
                .iter()
                .find(|window| window["window_id"].as_u64() == Some(wid))
        })
        .unwrap_or_else(|| {
            panic!(
                "WebView2 window {wid} is missing from list_windows: {}",
                response.text()
            )
        });
    let bounds = &window["bounds"];
    (
        bounds["x"].as_f64().expect("WebView2 bounds need x"),
        bounds["y"].as_f64().expect("WebView2 bounds need y"),
        bounds["width"]
            .as_f64()
            .expect("WebView2 bounds need width"),
        bounds["height"]
            .as_f64()
            .expect("WebView2 bounds need height"),
    )
}

// 【補足】画面座標（スクリーン全体での位置）を、スクリーンショット画像内のピクセル座標に変換する。
// click ツールの x/y は「スクリーンショット上の座標」で指定する契約なので変換が必要。
// 計算: (画面座標 - ウィンドウ左上) × (画像サイズ / ウィンドウサイズ)。
// 例: ウィンドウが (100,50) にあり幅 800、画像幅 1600（DPI 200%）なら、画面 x=300 → (300-100)×2 = 400。
// 結果が画像の外ならテストの前提が崩れているので assert で止める。
fn pixel_from_screen(
    state: &ToolResponse,
    screen_x: f64,
    screen_y: f64,
    window: (f64, f64, f64, f64),
) -> (f64, f64) {
    let (window_x, window_y, window_w, window_h) = window;
    assert!(
        window_w > 0.0 && window_h > 0.0,
        "WebView2 window needs positive geometry: {window:?}"
    );
    let screenshot_w = state.structured()["screenshot_width"]
        .as_f64()
        .expect("PX targeting requires screenshot_width");
    let screenshot_h = state.structured()["screenshot_height"]
        .as_f64()
        .expect("PX targeting requires screenshot_height");
    let scale_x = screenshot_w / window_w;
    let scale_y = screenshot_h / window_h;
    let x = (screen_x - window_x) * scale_x;
    let y = (screen_y - window_y) * scale_y;
    assert!(
        x >= 0.0 && x < screenshot_w && y >= 0.0 && y < screenshot_h,
        "WebView2 PX target center ({x:.1}, {y:.1}) is outside the capture ({screenshot_w:.1}x{screenshot_h:.1})"
    );
    (x, y)
}

// 【補足】journal に記録された要素 id のテキストが expected と完全一致するまで最大 3 秒待つ。
// ページ自身が報告した状態で判定するので、ドライバーの応答が正しくても実際に届いていなければ失敗する。
fn wait_for_journal_text(journal: &FixtureJournal, id: &str, expected: &str) {
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        if journal.text(id).as_deref() == Some(expected) {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "WebView2 fixture journal {id:?} did not reach {expected:?}: {}",
            journal.snapshot()
        );
        std::thread::sleep(Duration::from_millis(50));
    }
}

// ── WebView2 page tool ──────────────────────────────────────────────────────
// WebView2 の page ツール

// 【補足】WebView2 に対する「座標指定（PX）・背面配信」のクリックを検証する。
// ボタンの正確な座標を知るため、準備段階（prepare、前面で実行・判定対象外）で次のことを行う:
//   1. 初期状態 counter=0 を確認し、ウィンドウ位置とスクリーンショット寸法を取得する。
//   2. page ツールの click_element（CDP）で #btn-increment を押し、応答に含まれるボタン中心の
//      画面座標（screen_x/screen_y）を得る（この時点で counter=1）。
//   3. それを画像座標に変換し、前面モードで座標クリックして本当にボタンに当たるか確かめる（counter=2）。
//   4. 座標を Cell に保存する。Cell は「共有参照越しに値を書き換えられる箱」で、2 つのクロージャ
//      （prepare と本体）の間で値を受け渡すために使う（Rust の借用規則上、普通の変数では難しい）。
// 本体（背面監視付き）では同じ座標を背面モードでクリックし、counter=3 になること、
// 実際に使われた経路がアクセシビリティ（accessibility）か合成イベント（synthetic_events）であることを確認する。
#[test]
#[ignore]
fn harness_webview_left_click_px_background() {
    let case = native_background_case(
        "webview2",
        "left_click",
        Targeting::Px,
        DriverRoute::Composite,
    );
    let point = Cell::new(None);
    run_web_case_with_preparation(
        case,
        "webview2",
        webview_exe(),
        "CuaTestHarness WebView [ready",
        |pid, wid, driver, journal| {
            wait_for_journal_text(journal, "lbl-counter", "counter=0");
            let bounds = window_bounds(driver, pid, wid);
            let ready_state = snapshot(driver, pid, wid);
            let dom_probe = driver.call(
                "page",
                serde_json::json!({
                    "pid": pid,
                    "window_id": wid,
                    "action": "click_element",
                    "selector": "#btn-increment"
                }),
            );
            assert!(
                !dom_probe.is_error(),
                "WebView2 DOM geometry probe failed: {}",
                dom_probe.text()
            );
            let screen_x = dom_probe.structured()["screen_x"]
                .as_f64()
                .expect("WebView2 DOM probe needs screen_x");
            let screen_y = dom_probe.structured()["screen_y"]
                .as_f64()
                .expect("WebView2 DOM probe needs screen_y");
            wait_for_journal_text(journal, "lbl-counter", "counter=1");
            let (x, y) = pixel_from_screen(&ready_state, screen_x, screen_y, bounds);
            let geometry_probe = driver.call(
                "click",
                serde_json::json!({
                    "pid": pid,
                    "window_id": wid,
                    "x": x,
                    "y": y,
                    "delivery_mode": "foreground"
                }),
            );
            assert!(
                !geometry_probe.is_error(),
                "WebView2 foreground PX geometry probe failed: {}",
                geometry_probe.text()
            );
            wait_for_journal_text(journal, "lbl-counter", "counter=2");
            point.set(Some((x, y)));
        },
        |pid, wid, driver, journal| {
            let (x, y) = point
                .get()
                .expect("foreground geometry probe did not set a PX target");
            let click = driver.call(
                "click",
                serde_json::json!({
                    "pid": pid,
                    "window_id": wid,
                    "x": x,
                    "y": y,
                    "delivery_mode": "background"
                }),
            );
            assert!(
                !click.is_error(),
                "WebView2 PX background click failed: {}",
                click.text()
            );
            wait_for_journal_text(journal, "lbl-counter", "counter=3");
            let route = click.action_route();
            assert!(
                matches!(route, Some("accessibility" | "synthetic_events")),
                "WebView2 PX background click used an unsupported driver route {route:?}: {}",
                click.text(),
            );
        },
    );
}

#[test]
#[ignore]
fn harness_webview_page_tool() {
    // Regression guard for WebView2 CDP exposure via
    // CoreWebView2EnvironmentOptions.AdditionalBrowserArguments.
    // Combined with the `/json` Content-Length fix in mcp-server/src/cdp.rs,
    // the page tool now reaches WebView2's DOM via CDP just like Electron.
    // CoreWebView2EnvironmentOptions.AdditionalBrowserArguments を通じて
    // WebView2 が CDP を公開する機能の回帰テスト。mcp-server/src/cdp.rs
    // で `/json` の Content-Length の処理も修正したことで、page ツールは
    // Electron と同様に CDP 経由で WebView2 の DOM にアクセスできる。
    // 【補足】【注意: 実装との差異】コメント中の mcp-server/src/cdp.rs は現在のツリーには存在せず、
    // CDP 実装は crates/cua-driver-core/src/cdp.rs にある（移設前のパス表記と思われる）。
    // 検証内容: (1) execute_javascript でページの目印テキストを読めること
    // (2) click_element（CSS セレクター指定）でボタンを押し、カウンターが counter=1 になること。
    run_web_case(
        "webview2",
        "page_roundtrip",
        webview_exe(),
        "CuaTestHarness WebView [ready",
        |pid, wid, driver| {
            let marker = driver.call("page", serde_json::json!({
            "pid": pid, "window_id": wid, "action": "execute_javascript",
            "javascript": "document.querySelector('[data-cua-id=\"page-marker\"]').textContent"
        })).text().to_string();
            assert!(
                marker.contains("WEB_HARNESS_MARKER_v1"),
                "WebView2 CDP execute_javascript marker fetch: {marker:?}"
            );

            // click_element via DOM selector + counter readback.
            // DOM セレクターで click_element を実行し、カウンターの値を読み戻す。
            let _ = driver.call(
                "page",
                serde_json::json!({
                    "pid": pid, "window_id": wid, "action": "click_element",
                    "selector": "#btn-increment"
                }),
            );
            wait_for_page_text(
                driver,
                pid,
                wid,
                "document.getElementById('lbl-counter').textContent",
                "counter=1",
            );
            println!("✅ harness_webview_page_tool: CDP+execute_javascript+click_element green");
        },
    );
}

// ── Electron page tool ───────────────────────────────────────────────────────
// Electron の page ツール

#[test]
#[ignore]
fn harness_electron_page_tool() {
    // Regression guard for the CDP /json discovery fix (parse
    // Content-Length / Transfer-Encoding instead of read_to_end).
    // cua-driver's page tool now reaches Electron's CDP successfully.
    // CDP の /json による接続先検出を検証する回帰テスト。read_to_end に
    // 頼らず Content-Length または Transfer-Encoding を解析する修正により、
    // cua-driver の page ツールは Electron の CDP に接続できる。
    // 【補足】HTTP 応答を read_to_end（接続が閉じるまで読む）で読むと、keep-alive の接続では
    // サーバーが接続を閉じないため読み取りが終わらない。ヘッダーの長さ情報で本文の終わりを判断するのが正しい。
    run_web_case(
        "electron",
        "page_execute",
        electron_exe(),
        "CuaTestHarness Electron",
        |pid, wid, driver| {
            // 1. execute_javascript via CDP.
            // 1. CDP 経由で execute_javascript を実行する。
            let marker = driver.call("page", serde_json::json!({
            "pid": pid, "window_id": wid, "action": "execute_javascript",
            "javascript": "document.querySelector('[data-cua-id=\"page-marker\"]').textContent"
        })).text().to_string();
            assert!(
                marker.contains("WEB_HARNESS_MARKER_v1"),
                "Electron CDP execute_javascript marker fetch: {marker:?}"
            );

            // 2. Increment counter via direct execute_javascript (the
            //    click_element path has a separate probe-JSON-parsing gap
            //    documented below — track separately).
            // 2. execute_javascript を直接使ってカウンターを増やす。click_element には
            // 確認用 JSON の解析に関する別の問題があるため、下に記載して別途追跡する。
            // 【補足】【注意: 実装との差異】下の harness_electron_click_element のドキュメントによれば、
            // その解析の問題（二重エンコード）は既に修正済みで、そちらで回帰テストされている。
            let click = driver.call(
                "page",
                serde_json::json!({
                    "pid": pid, "window_id": wid, "action": "execute_javascript",
                    "javascript": "document.getElementById('btn-increment').click()"
                }),
            );
            assert!(
                !click.is_error(),
                "Electron execute_javascript click failed: {}",
                click.text()
            );
            wait_for_page_text(
                driver,
                pid,
                wid,
                "document.getElementById('lbl-counter').textContent",
                "counter=1",
            );
            println!("✅ harness_electron_page_tool: CDP+execute_javascript green");
        },
    );
}

/// Regression guard for the page.click_element double-encode fix.
///
/// Originally the CDP runtime.evaluate response for the probe JS came
/// back as a JSON-encoded string containing the actual `{vx,vy,...}`
/// object. The page tool's `serde_json::from_str(&probe_json).or_else(...)`
/// only fell into the inner-decode branch on a hard parse error, but
/// `from_str` happily parses a JSON-string into a `Value::String`, so the
/// inner-decode branch never ran and `parsed.get("vx")` returned None.
/// Fix: match on Value::String and re-decode explicitly.
///
/// page.click_element の二重エンコードを修正した回帰テスト。
///
/// 以前は確認用 JavaScript に対する CDP の runtime.evaluate 応答が、
/// 実際の `{vx,vy,...}` オブジェクトを JSON エンコードした文字列として返っていた。
/// page ツールの `serde_json::from_str(&probe_json).or_else(...)` は解析エラー時に
/// だけ内側の値をデコードするが、`from_str` は JSON 文字列を `Value::String` として
/// 正常に解析するため、この分岐に入らず `parsed.get("vx")` が None を返し
/// ていた。修正後は Value::String を判別し、明示的にもう一度デコードする。
///
/// 【補足】具体例: 期待値は `{"vx":10,"vy":20}` というオブジェクトだが、実際には
/// `"{\"vx\":10,\"vy\":20}"` という「JSON 文字列」が返っていた。これを 1 回パースすると
/// 文字列値になるだけなので、もう 1 回パースして初めてオブジェクトになる。
/// テストでは、エラーメッセージに "probe JSON missing" / "required field" が出ないこと（解析成功）と、
/// DOM 上で実際に counter=1 になること（クリックが発火した）の両方を確認する。
#[test]
#[ignore]
fn harness_electron_click_element() {
    run_web_case(
        "electron",
        "click_element_probe",
        electron_exe(),
        "CuaTestHarness Electron",
        |pid, wid, driver| {
            let resp = driver.call(
                "page",
                serde_json::json!({
                    "pid": pid, "window_id": wid, "action": "click_element",
                    "selector": "#btn-increment"
                }),
            );
            // Prefer the tool text; fall back to a JSON-RPC error message.
            // ツールが返したテキストを優先し、なければ JSON-RPC のエラーメッセージを使う。
            let text = if resp.text().is_empty() {
                resp.raw["error"]["message"]
                    .as_str()
                    .unwrap_or("")
                    .to_string()
            } else {
                resp.text().to_string()
            };
            assert!(
                !text.contains("probe JSON missing") && !text.contains("required field"),
                "click_element probe parse regressed: {text:?}"
            );
            // Verify the click actually fired in the DOM.
            // DOM で実際にクリックが発生したことを確認する。
            wait_for_page_text(
                driver,
                pid,
                wid,
                "document.getElementById('lbl-counter').textContent",
                "counter=1",
            );
            println!("✅ harness_electron_click_element: probe parsed, click fired, counter=1");
        },
    );
}
