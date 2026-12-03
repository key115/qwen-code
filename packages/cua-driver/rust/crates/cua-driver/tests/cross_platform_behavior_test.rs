//! Cross-platform behavioral scenarios derived from the external CUA matrix.
//!
//! These are source-owned Rust tests, not a copy of a partner test runner. The
//! shared web fixture is loaded by Electron and Tauri on every supported OS;
//! Windows also has WebView2 coverage. The embedded-browser rows require an
//! exact CDP round trip for Electron and a structured, side-effect-free refusal
//! for hosts whose engine-to-native-window relationship cannot be proven.
//! Assertions read mutated application state from a fixture-owned loopback
//! journal, independently of the driver's accessibility snapshot. A successful
//! response alone is never sufficient.
//!
//! Run after building the shared fixtures:
//!
//! ```text
//! cargo test -p cua-driver --test cross_platform_behavior_test -- --ignored \
//!   --nocapture --test-threads=1
//! ```
//!
//! 外部の CUA テストマトリクスに基づく、プラットフォーム共通の動作シナリオ。
//!
//! このソースツリーで管理する Rust テストで、パートナーのテストランナーを複製したもの
//! ではない。対応する全 OS で Electron と Tauri が共通の Web フィクスチャーを読み込み、
//! Windows では WebView2 も検証する。埋め込みブラウザーの項目では、Electron の場合は
//! 正確な CDP の往復が必要。エンジンとネイティブウィンドウの対応を証明できないホストでは、
//! 副作用を起こさず、構造化した拒否結果を返すことを求める。ドライバーの
//! アクセシビリティースナップショットに依存せず、フィクスチャーが所有するループバックの
//! 記録からアプリ内の状態変化を読み取って検証する。応答が成功しただけでは合格にしない。
//!
//! 共通フィクスチャーのビルド後に実行する。

// 【補足】このファイルの役割:
// - cua-driver の「正式な（canonical）クロスプラットフォーム動作マトリクス」。同じ Web ページ
//   （tests/fixtures/shared/web/index.html）を表示する複数のホストアプリ（Electron、Tauri、
//   macOS の WKWebView、Windows の WebView2）に対し、同じ操作を
//   「操作の種類 × 指定方法（ax / px）× 配信方式（background / foreground）」の全組み合わせで実行する。
// - 1 つの組み合わせ = 1 セル（cell）。セルごとに shared_case() が「期待される結果」
//   （届く / 特定のコードで拒否される、どの経路を通るか、どの判定項目 oracle を使うか）を宣言し、
//   run_host_case_with_outcome() が実行・判定・結果ファイル出力を行う。
// - 合否は FixtureJournal（ページ自身が DOM 状態をテスト側の HTTP エンドポイントに送る記録）で判定する。
//   ドライバーが「成功」と答えても、ページの状態が変わっていなければ不合格。
// - 背面配信では前面監視ウィンドウ（ForegroundSentinel）で対象を覆い、フォーカスを奪っていないか・
//   入力が漏れていないか・カーソルを動かしていないかも同時に検証する。
// - 1 つの #[test] 関数の中で多数のセルをループで回し、途中で失敗しても残りのセルを実行してから、
//   最初の失敗を最後に再送出する（全セルの結果を results.jsonl に残すため）。
// - 環境変数 CUA_E2E_HARNESS_FILTER（ホスト名）と CUA_E2E_CELL_FILTER（セル ID）で実行対象を絞れる。

#![cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]

use std::any::Any;
#[cfg(target_os = "macos")]
use std::io::Write as _;
use std::panic::{self, AssertUnwindSafe};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use cua_driver_testkit::ax::{element_index_by_id, element_index_containing};
use cua_driver_testkit::e2e::{
    recording_evidence, shared_web_route, write_declaration_from_env, write_result_from_env,
    CaseResult, CaseSpec, Delivery, Evidence, Observation, OracleKind, RefusalCode, Scope,
    Targeting,
};
use cua_driver_testkit::observer::TargetWindow;
use cua_driver_testkit::sentinel::ForegroundSentinel;
use cua_driver_testkit::{
    harness_app, spawn_in_job, Driver, FixtureJournal, McpDriver, ToolResponse,
};

// 【補足】テスト対象のホストアプリ 1 つ分の情報。name はセル ID やレポートに使う短い名前
// （"electron" / "tauri" / "wkwebview" / "webview2"）、title はウィンドウを見つけるためのタイトル断片。
struct HostSpec {
    name: &'static str,
    path: PathBuf,
    args: Vec<&'static str>,
    title: &'static str,
}

// 【補足】現在の OS で操作マトリクスの対象にするホスト一覧を作る。#[cfg(...)] ブロックにより、
// コンパイル対象 OS のブロックだけが残る（Windows/Linux: Electron + Tauri、macOS: + WKWebView）。
// 最後に CUA_E2E_HARNESS_FILTER で絞り込む。
fn host_specs() -> Vec<HostSpec> {
    let mut hosts = Vec::new();

    #[cfg(target_os = "windows")]
    {
        hosts.push(HostSpec {
            name: "electron",
            path: harness_app("harness-electron", "CuaTestHarness.Electron.exe"),
            args: vec![
                "--no-sandbox",
                "--disable-gpu",
                "--force-renderer-accessibility",
            ],
            title: "CuaTestHarness Electron",
        });
        hosts.push(HostSpec {
            name: "tauri",
            path: harness_app("harness-tauri", "CuaTestHarness.Tauri.exe"),
            args: Vec::new(),
            title: "CuaTestHarness Tauri",
        });
    }

    #[cfg(target_os = "macos")]
    {
        hosts.push(HostSpec {
            name: "electron",
            path: harness_app(
                "harness-electron",
                "CuaTestHarness.Electron.app/Contents/MacOS/Electron",
            ),
            args: vec!["--force-renderer-accessibility"],
            title: "CuaTestHarness Electron",
        });
        hosts.push(HostSpec {
            name: "tauri",
            path: harness_app(
                "harness-tauri",
                "CuaTestHarness.Tauri.app/Contents/MacOS/CuaTestHarness.Tauri",
            ),
            args: Vec::new(),
            title: "CuaTestHarness Tauri",
        });
        hosts.push(HostSpec {
            name: "wkwebview",
            path: harness_app(
                "harness-wkwebview",
                "CuaTestHarness.WKWebView.app/Contents/MacOS/CuaTestHarness.WKWebView",
            ),
            args: Vec::new(),
            title: "CuaTestHarness WKWebView",
        });
    }

    #[cfg(target_os = "linux")]
    {
        hosts.push(HostSpec {
            name: "electron",
            path: harness_app("harness-electron", "CuaTestHarness.Electron"),
            args: vec![
                "--no-sandbox",
                "--disable-gpu",
                "--force-renderer-accessibility",
            ],
            title: "CuaTestHarness Electron",
        });
        hosts.push(HostSpec {
            name: "tauri",
            path: harness_app("harness-tauri", "CuaTestHarness.Tauri"),
            args: Vec::new(),
            title: "CuaTestHarness Tauri",
        });
    }

    retain_selected_hosts(&mut hosts);
    hosts
}

// 【補足】CUA_E2E_HARNESS_FILTER（例: "electron,tauri"）が設定されていれば、その名前のホストだけを残す。
// 空文字や空要素だけなら絞り込まない。CI で一部のホストだけを再実行するときなどに使う。
fn retain_selected_hosts(hosts: &mut Vec<HostSpec>) {
    if let Ok(filter) = std::env::var("CUA_E2E_HARNESS_FILTER") {
        let selected = filter
            .split(',')
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .collect::<std::collections::HashSet<_>>();
        if !selected.is_empty() {
            hosts.retain(|host| selected.contains(host.name));
        }
    }
}

// 【補足】埋め込みブラウザー系テスト用のホスト一覧。通常の一覧に、Windows では WebView2 ホストも加える。
fn embedded_browser_specs() -> Vec<HostSpec> {
    let mut hosts = host_specs();
    #[cfg(target_os = "windows")]
    hosts.push(HostSpec {
        name: "webview2",
        path: harness_app("harness-webview", "CuaTestHarness.WebView.exe"),
        args: Vec::new(),
        title: "CuaTestHarness WebView",
    });
    retain_selected_hosts(&mut hosts);
    hosts
}

// 【補足】panic の中身（String か &str）からメッセージを取り出す。どちらでもなければ固定文言。
fn panic_message(payload: &Box<dyn Any + Send>) -> String {
    payload
        .downcast_ref::<String>()
        .cloned()
        .or_else(|| {
            payload
                .downcast_ref::<&str>()
                .map(|message| (*message).to_owned())
        })
        .unwrap_or_else(|| "test panicked without a string payload".to_owned())
}

// 【補足】1 セルを実行し、結果を記録する中核関数。testkit の execute_case と似ているが、失敗しても
// その場で panic せず、失敗内容を Option で返す点が違う（呼び出し側が残りのセルを続行できるように）。
// 手順:
// 1. ケース宣言を書き出す（結果が無ければ「宣言だけある＝途中で落ちた」と分かるように）。
// 2. catch_unwind の中で、ホストアプリを起動（launch_host_with_evidence）する。
// 3. 背面配信なら前面監視ウィンドウを起動し、対象が完全に隠れた「背面の姿勢」を確立する。
// 4. 録画を開始し、録画準備で崩れたかもしれない背面の姿勢を整え直す。
// 5. 背面なら observe_background の監視下でテスト本体を実行し、合格した監視項目を Observation に加える。
//    前面ならそのまま実行する。
// 6. CaseResult::evaluate で宣言と観測を照合して合否を決め、結果を書き出す。
//    不合格なら Some(メッセージ)、panic なら error として記録した上で Some(panic の中身) を返す。
fn run_host_case_with_outcome<F>(
    case: CaseSpec,
    spec: &HostSpec,
    test: F,
) -> Option<Box<dyn Any + Send>>
where
    F: FnOnce(&mut Fixture) -> Observation,
{
    write_declaration_from_env(&case).expect("write E2E case declaration");
    let started = Instant::now();
    let mut evidence = Evidence::default();
    let delivery = case.delivery;
    let outcome = panic::catch_unwind(AssertUnwindSafe(|| {
        let mut fixture = launch_host_with_evidence(spec, &case.cell_id, &mut evidence);
        let sentinel = if delivery == Delivery::Background {
            Some(ForegroundSentinel::launch(&mut fixture.driver))
        } else {
            None
        };
        if let Some(sentinel) = &sentinel {
            sentinel
                .assert_background_posture(TargetWindow {
                    pid: fixture.pid,
                    native_id: fixture.wid,
                })
                .expect("establish background posture before recording");
        }
        fixture.driver.start_behavior_recording();
        if let Some(sentinel) = &sentinel {
            sentinel
                .prepare_background_observation(
                    &mut fixture.driver,
                    TargetWindow {
                        pid: fixture.pid,
                        native_id: fixture.wid,
                    },
                )
                .expect("re-establish background posture after recording setup");
        }
        let mut observation = if delivery == Delivery::Background {
            let sentinel = sentinel.as_ref().expect("background sentinel");
            let (mut observation, passed) = sentinel
                .observe_background(
                    TargetWindow {
                        pid: fixture.pid,
                        native_id: fixture.wid,
                    },
                    || test(&mut fixture),
                )
                .expect("observe background desktop side effects");
            observation.passed_oracles.extend(passed);
            observation
        } else {
            test(&mut fixture)
        };
        drop(sentinel);
        observation.evidence = evidence.clone();
        observation
    }));
    match outcome {
        Ok(observation) => {
            let result = CaseResult::evaluate(case, observation, started.elapsed());
            write_result_from_env(&result).expect("write E2E case result");
            if result.test_status == cua_driver_testkit::e2e::TestStatus::Fail {
                return Some(Box::new(result.message));
            }
            None
        }
        Err(payload) => {
            let message = panic_message(&payload);
            let result = CaseResult::evaluate(
                case,
                Observation::error(&message, evidence),
                started.elapsed(),
            );
            write_result_from_env(&result).expect("write failed E2E case result");
            Some(payload)
        }
    }
}

// 【補足】全セル実行後、最初に記録した失敗があれば panic を再送出してテスト関数を失敗させる。
fn resume_first_failure(failure: Option<Box<dyn Any + Send>>) {
    if let Some(payload) = failure {
        panic::resume_unwind(payload);
    }
}

// 【補足】ドライバーを起動する。macOS は権限付与済みのインストール済みデーモンへプロキシ接続する
// （CDP ポートは使わないので `let _ = cdp_port;` で未使用警告を抑える）。他 OS ではソースビルドの
// ドライバーを起動し、CDP 対応ホスト（Electron / WebView2）なら CUA_DRIVER_CDP_PORT を渡す。
fn spawn_driver(recording_label: &str, cdp_port: Option<u16>) -> Option<McpDriver> {
    #[cfg(target_os = "macos")]
    {
        let _ = cdp_port;
        McpDriver::spawn_macos_daemon_proxy_named(recording_label)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let port = cdp_port.map(|value| value.to_string());
        match port.as_deref() {
            Some(port) => {
                McpDriver::spawn_named_with_env(recording_label, &[("CUA_DRIVER_CDP_PORT", port)])
            }
            None => McpDriver::spawn_named(recording_label),
        }
    }
}

// 【補足】起動済みホストアプリ 1 つ分の実行時情報。ドライバー、対象 PID・ウィンドウ ID、
// ウィンドウの画面上の左上座標（座標変換に使う）、ホスト名、状態記録（journal）をまとめて持つ。
struct Fixture {
    driver: McpDriver,
    pid: u32,
    wid: u64,
    window_x: f64,
    window_y: f64,
    name: &'static str,
    journal: FixtureJournal,
}

fn evidence_for_driver(driver: &McpDriver) -> Evidence {
    recording_evidence(driver.recording_dir())
}

// 【補足】ポート 0 で bind して OS に空きポートを選ばせ、その番号を返す（CDP 用）。
fn allocate_loopback_port() -> u16 {
    let listener =
        std::net::TcpListener::bind(("127.0.0.1", 0)).expect("allocate an ephemeral fixture port");
    listener.local_addr().expect("read fixture port").port()
}

// 【補足】ホストアプリを起動し、操作可能な状態になるまで待って Fixture を返す。
// 1. 実行ファイルが無ければ即失敗（「無いからスキップ」にはしない）。
// 2. Electron / WebView2 なら CDP 用の空きポートを確保し、ドライバーとアプリの両方に渡す。
// 3. ドライバーを起動して録画の証跡パスを evidence に設定し、journal（状態受信サーバー）を起動する。
// 4. 起動前のウィンドウ ID を控え、アプリを起動する（spawn_in_job で、テスト終了時に確実に kill される）。
// 5. 最大 15 秒、「新規かつタイトル一致」のウィンドウを待つ。
// 6. 見つかったら、AX ツリーと journal の両方に目印 WEB_HARNESS_MARKER_v1 が出るまで待つ
//    （Tauri は 30 秒、他は 10 秒）。両方を待つのは、ドライバーから見える状態とページ内部の状態が
//    どちらも準備完了であることを保証するため。
fn launch_host_with_evidence(spec: &HostSpec, scenario: &str, evidence: &mut Evidence) -> Fixture {
    if !spec.path.exists() {
        panic!(
            "{} fixture is required but was not staged at {:?}",
            spec.name, spec.path
        );
    }

    let recording_label = scenario.to_owned();
    let cdp_port = matches!(spec.name, "electron" | "webview2").then(allocate_loopback_port);
    let mut driver = spawn_driver(&recording_label, cdp_port).unwrap_or_else(|| {
        panic!(
            "cua-driver could not be started for the required {} fixture",
            spec.name
        )
    });
    *evidence = evidence_for_driver(&driver);
    let journal = FixtureJournal::start();
    let mut command = Command::new(&spec.path);
    command
        .args(&spec.args)
        .env("CUA_E2E_FIXTURE_JOURNAL_URL", journal.url())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    match spec.name {
        "electron" => {
            command.env(
                "CUA_ELECTRON_CDP_PORT",
                cdp_port.expect("Electron CDP port").to_string(),
            );
        }
        "webview2" => {
            command.env(
                "CUA_WEBVIEW_CDP_PORT",
                cdp_port.expect("WebView2 CDP port").to_string(),
            );
        }
        _ => {}
    }
    let before_windows = driver
        .call("list_windows", serde_json::json!({}))
        .structured()["windows"]
        .as_array()
        .map(|windows| {
            windows
                .iter()
                .filter_map(|window| window["window_id"].as_u64())
                .collect::<std::collections::HashSet<_>>()
        })
        .unwrap_or_default();
    let child = spawn_in_job(&mut command)
        .unwrap_or_else(|error| panic!("failed to launch {} fixture: {error}", spec.name));
    let pid = child.id();
    driver.reaper().push(child);

    let deadline = Instant::now() + Duration::from_secs(15);
    while Instant::now() < deadline {
        let windows = driver.call("list_windows", serde_json::json!({}));
        if let Some(items) = windows.structured()["windows"].as_array() {
            if let Some(window) = items.iter().find(|window| {
                window["window_id"]
                    .as_u64()
                    .map(|id| !before_windows.contains(&id))
                    .unwrap_or(false)
                    && window["title"].as_str().unwrap_or("").contains(spec.title)
            }) {
                if let Some(wid) = window["window_id"].as_u64() {
                    let actual_pid = window["pid"].as_u64().unwrap_or(pid as u64) as u32;
                    let bounds = &window["bounds"];
                    driver.reaper().track_pid(actual_pid);
                    let mut fixture = Fixture {
                        driver,
                        pid: actual_pid,
                        wid,
                        window_x: bounds["x"].as_f64().unwrap_or(0.0),
                        window_y: bounds["y"].as_f64().unwrap_or(0.0),
                        name: spec.name,
                        journal,
                    };
                    // A freshly provisioned platform webview can need more than
                    // the generic fixture budget to start its renderer and
                    // expose the remote accessibility subtree (observed for
                    // cold Windows WebView2 and macOS WKWebView helpers). Keep
                    // the extension Tauri-specific and bounded; every other
                    // harness still fails fast.
                    // 新規環境のシステム WebView では、レンダラーの起動と、リモートの
                    // アクセシビリティーサブツリーの公開に、汎用フィクスチャーの待ち時間では足りない場合
                    // がある。Windows の WebView2 と macOS の WKWebView のヘルパーのコールドスタートで
                    // 確認した。上限付きの延長は Tauri に限定し、ほかのハーネスは引き続き早期に失敗させる。
                    // 【補足】Tauri は OS 標準の WebView（Windows: WebView2、macOS: WKWebView、
                    // Linux: WebKitGTK）を使うため、延長の対象が「Tauri」になっている。
                    let ax_timeout = if spec.name == "tauri" {
                        Duration::from_secs(30)
                    } else {
                        Duration::from_secs(10)
                    };
                    let ax_deadline = Instant::now() + ax_timeout;
                    let mut last_tree = String::new();
                    while Instant::now() < ax_deadline {
                        let state = snapshot(&mut fixture);
                        last_tree.clear();
                        last_tree.push_str(state.tree_text());
                        if last_tree.contains("WEB_HARNESS_MARKER_v1")
                            && fixture.journal.contains("WEB_HARNESS_MARKER_v1")
                        {
                            return fixture;
                        }
                        thread::sleep(Duration::from_millis(250));
                    }
                    panic!(
                        "{} fixture accessibility tree did not become ready; last tree:\n{}",
                        spec.name, last_tree
                    );
                }
            }
        }
        thread::sleep(Duration::from_millis(250));
    }
    panic!("{} fixture window did not appear", spec.name);
}

// 【補足】対象ウィンドウのアクセシビリティツリー（capture_mode: "ax"）を取得する。
// 応答には要素一覧・各要素の frame（画面座標）・snapshot_id・スクリーンショット寸法が含まれる。
fn snapshot(fixture: &mut Fixture) -> ToolResponse {
    let state = fixture.driver.call(
        "get_window_state",
        serde_json::json!({
            "pid": fixture.pid as i64,
            "window_id": fixture.wid,
            "capture_mode": "ax"
        }),
    );
    state
}

// 【補足】ウィンドウの画面上の左上座標を返す。座標指定（px）の操作で、要素の画面座標を
// ウィンドウ内の座標に変換するときの原点になる。
fn window_origin(fixture: &Fixture, _state: &ToolResponse) -> (f64, f64) {
    #[cfg(target_os = "macos")]
    {
        // macOS list_windows can report zero bounds for a daemon-proxied app;
        // the AX window frame remains the authoritative screen origin.
        // macOS の list_windows は、デーモン経由のアプリについて位置と寸法にゼロを
        // 返す場合がある。この場合も画面上の原点は AX ウィンドウのフレームを基準にする。
        if let Some(frame) = _state.structured()["elements"]
            .as_array()
            .and_then(|elements| {
                elements
                    .iter()
                    .find(|element| element["role"].as_str() == Some("AXWindow"))
            })
            .and_then(|window| window["frame"].as_object())
        {
            return (
                frame["x"].as_f64().unwrap_or(0.0),
                frame["y"].as_f64().unwrap_or(0.0),
            );
        }
    }
    (fixture.window_x, fixture.window_y)
}

// 【補足】スクリーンショット画像の幅 ÷ AXWindow 要素の幅 = 画面座標からピクセル座標への倍率。
// Retina / 高 DPI 環境では 2.0 などになる。どちらかの値が取れなければ 1.0（等倍）とみなす。
fn screenshot_scale(state: &ToolResponse) -> f64 {
    let Some(width) = state.structured()["screenshot_width"].as_f64() else {
        return 1.0;
    };
    let window_width = state.structured()["elements"]
        .as_array()
        .and_then(|elements| {
            elements
                .iter()
                .find(|element| element["role"].as_str() == Some("AXWindow"))
        })
        .and_then(|window| window["frame"]["w"].as_f64())
        .unwrap_or(0.0);
    if window_width > 0.0 && width > 0.0 {
        width / window_width
    } else {
        1.0
    }
}

// 【補足】要素 ID からツリー上の element_index を探す。エンジンごとに ID の見え方が違うため、
// 次の順で段階的に探す（`.or_else` は「前が None なら次を試す」）:
//   1. `id=<id>` 形式 → 2. プラットフォーム上の別名（Chromium の DOM id）の `id=` 形式
//   → 3. ID 文字列を含む行 → 4. 画面に表示されるラベル文字列を含む行
// どれでも見つからなければ panic し、ツリー全文をメッセージに含める。
fn require_element(snapshot: &ToolResponse, id: &str) -> u64 {
    // Some WebKit/Chromium AX adapters preserve the DOM id as an annotation
    // instead of emitting the common `id=...` form. Searching the visible
    // label fallback handles adapters that omit both forms.
    // WebKit や Chromium の一部の AX アダプターでは、DOM の ID が一般的な `id=...` 形式になら
    // ず、注釈として残る。どちらもないアダプターでは、表示されているラベルを検索して補う。
    let visible_label = match id {
        "editor-document" | "editor-save" | "scroll-tall" => id,
        "border-click-target" => "Click target (left / right / double)",
        "txt-input" => "type here",
        "keyboard-input" => "keyboard-input",
        "drag-source" => "Drag source",
        "drop-target" => "Drop target",
        "btn-open-child-window" => "Open child window",
        _ => id,
    };
    let platform_id = match id {
        // Chromium exposes the DOM id through AX, while data-cua-id is the
        // canonical identifier shared with the native harnesses.
        // Chromium は AX を通じて DOM の ID を公開する。
        // ネイティブのハーネスと共有する正式な識別子は data-cua-id。
        "border-click-target" => "click-target",
        _ => id,
    };
    element_index_by_id(snapshot.tree_text(), id)
        .or_else(|| element_index_by_id(snapshot.tree_text(), platform_id))
        .or_else(|| element_index_containing(snapshot.tree_text(), id))
        .or_else(|| element_index_containing(snapshot.tree_text(), visible_label))
        .unwrap_or_else(|| {
            panic!(
                "{}: missing AX element {id:?}: {}",
                "shared-web",
                snapshot.tree_text()
            )
        })
}

// 【補足】要素の frame（画面座標の矩形 x, y, w, h）から中心点の画面座標を求める。
fn element_center(snapshot: &ToolResponse, element_index: u64) -> (f64, f64) {
    let frame = snapshot.structured()["elements"]
        .as_array()
        .and_then(|elements| {
            elements
                .iter()
                .find(|element| element["element_index"].as_u64() == Some(element_index))
        })
        .and_then(|element| element["frame"].as_object())
        .unwrap_or_else(|| panic!("element [{element_index}] has no frame"));
    (
        frame["x"].as_f64().unwrap_or(0.0) + frame["w"].as_f64().unwrap_or(0.0) / 2.0,
        frame["y"].as_f64().unwrap_or(0.0) + frame["h"].as_f64().unwrap_or(0.0) / 2.0,
    )
}

// 【補足】ここから 4 つは journal（ページ自身が報告した状態）を使った検証ヘルパー。いずれも最大 2 秒、
// 100ms 間隔で再確認する（ページから journal への送信は非同期のため）。
// - assert_fixture_contains: journal のどこかに marker 文字列が含まれる
// - assert_fixture_value: 要素 id の value（入力欄の値）が expected と一致
// - assert_fixture_single_insertion: 初期値に inserted が「ちょうど 1 回」挿入された値になっている
// - assert_fixture_text: 要素 id の text（表示テキスト）が expected と一致
fn assert_fixture_contains(fixture: &Fixture, marker: &str) {
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        if fixture.journal.contains(marker) {
            return;
        }
        if Instant::now() >= deadline {
            panic!(
                "{}: fixture journal did not reach {marker:?}: {}",
                fixture.name,
                fixture.journal.snapshot()
            );
        }
        thread::sleep(Duration::from_millis(100));
    }
}

fn assert_fixture_value(fixture: &Fixture, id: &str, expected: &str) {
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        let state = fixture.journal.snapshot();
        if state[id]["value"].as_str() == Some(expected) {
            return;
        }
        if Instant::now() >= deadline {
            panic!(
                "{}: fixture value {id:?} did not reach {expected:?}: {state}",
                fixture.name
            );
        }
        thread::sleep(Duration::from_millis(100));
    }
}

// 【補足】カーソル位置（挿入位置）はエンジンによって先頭・末尾などに変わり得るため、位置は問わない。
// 判定方法: 長さが「初期値 + 挿入文字列」と等しく、かつ値の中の inserted の出現箇所のどれか 1 つを
// 取り除くと初期値に戻る。例: 初期値 "abc"、挿入 "XY" → "XYabc" や "abXYc" は合格、
// "XYXYabc"（二重入力）や "XY"（置き換え）は不合格。確定した値を返し、後の保存確認に使う。
fn assert_fixture_single_insertion(
    fixture: &Fixture,
    id: &str,
    initial: &str,
    inserted: &str,
) -> String {
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        let state = fixture.journal.snapshot();
        if let Some(value) = state[id]["value"].as_str() {
            if value.len() == initial.len() + inserted.len() {
                for (offset, _) in value.match_indices(inserted) {
                    let mut without_insertion = value.to_owned();
                    without_insertion.replace_range(offset..offset + inserted.len(), "");
                    if without_insertion == initial {
                        return value.to_owned();
                    }
                }
            }
        }
        if Instant::now() >= deadline {
            panic!(
                "{}: fixture value {id:?} did not insert {inserted:?} exactly once into {initial:?}: {state}",
                fixture.name
            );
        }
        thread::sleep(Duration::from_millis(100));
    }
}

fn assert_fixture_text(fixture: &Fixture, id: &str, expected: &str) {
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        let state = fixture.journal.snapshot();
        if state[id]["text"].as_str() == Some(expected) {
            return;
        }
        if Instant::now() >= deadline {
            panic!(
                "{}: fixture text {id:?} did not reach {expected:?}: {state}",
                fixture.name
            );
        }
        thread::sleep(Duration::from_millis(100));
    }
}

// 【補足】journal 上の要素 id の text から prefix を取り除いた残りを数値として読む。
// 例: text が "scroll_offset=640"、prefix が "scroll_offset=" → Some(640)。
fn fixture_marker_number(fixture: &Fixture, id: &str, prefix: &str) -> Option<u64> {
    fixture
        .journal
        .text(id)
        .and_then(|text| text.strip_prefix(prefix).map(str::to_owned))
        .and_then(|value| value.parse().ok())
}

// 【補足】操作ツール（click / type_text 等）に渡す「対象指定」部分の引数 JSON を組み立てる。
// - 共通: pid, window_id, delivery_mode（"background" / "foreground"）
// - addressing == "ax": element_index + snapshot_id（アクセシビリティ要素で指定）
// - それ以外（"px"）: 要素中心の画面座標を (座標 - ウィンドウ原点) × 倍率 でスクリーンショット上の
//   座標に変換して x, y に入れる。画像の外に出たらハーネスのレイアウトが悪いので assert で止める。
//   変換の詳細は "[shared-px]" ログとして標準エラーに出し、座標ずれの調査に使えるようにしている。
// 呼び出し側は戻り値に text / key / keys などのツール固有の引数を追加して使う。
fn action_target_args(
    fixture: &Fixture,
    state: &ToolResponse,
    id: &str,
    addressing: &str,
    delivery: &str,
) -> serde_json::Value {
    let index = require_element(state, id);
    let mut args = serde_json::json!({
        "pid": fixture.pid as i64,
        "window_id": fixture.wid,
        "delivery_mode": delivery,
    });
    let object = args.as_object_mut().expect("action arguments object");
    if addressing == "ax" {
        object.insert("element_index".to_owned(), serde_json::json!(index));
        object.insert(
            "snapshot_id".to_owned(),
            serde_json::json!(state.snapshot_id()),
        );
    } else {
        let origin = window_origin(fixture, state);
        let scale = screenshot_scale(state);
        let (x, y) = element_center(state, index);
        let local_x = (x - origin.0) * scale;
        let local_y = (y - origin.1) * scale;
        let width = state.structured()["screenshot_width"]
            .as_f64()
            .expect("PX action requires screenshot_width");
        let height = state.structured()["screenshot_height"]
            .as_f64()
            .expect("PX action requires screenshot_height");
        eprintln!(
            "[shared-px] {} target={id} screen=({x:.1},{y:.1}) origin=({:.1},{:.1}) scale={scale:.3} local=({local_x:.1},{local_y:.1}) capture=({width:.1}x{height:.1})",
            fixture.name, origin.0, origin.1
        );
        assert!(
            local_x >= 0.0 && local_x < width && local_y >= 0.0 && local_y < height,
            "{}: PX target {id:?} center ({local_x:.1}, {local_y:.1}) is outside the captured window ({width:.1}x{height:.1}); fix the harness layout",
            fixture.name
        );
        object.insert("x".to_owned(), serde_json::json!(local_x));
        object.insert("y".to_owned(), serde_json::json!(local_y));
    }
    args
}

// 【補足】ポインター操作（click / right_click / double_click）のセル本体。以降の run_*_action も同じ型:
// 1. スナップショットと操作前の journal を取る。
// 2. 対象要素（ここでは "border-click-target"）への引数を作ってツールを呼ぶ。
// 3. 背面配信で構造化された拒否が返ったら、journal が一切変わっていないことを確認して「拒否」として報告。
// 4. そうでなければ成功を確認し、journal に期待マーカー（例: last_action=right_click）が現れるのを待つ。
fn run_pointer_action(
    fixture: &mut Fixture,
    tool: &str,
    addressing: &str,
    delivery: &str,
    expected_marker: &str,
) -> Observation {
    let pre = snapshot(fixture);
    let journal_before = fixture.journal.snapshot();
    let args = action_target_args(fixture, &pre, "border-click-target", addressing, delivery);
    let response = fixture.driver.call(tool, args);
    if let Some(code) = background_refusal_code(&response, delivery) {
        return refused_without_fixture_mutation(fixture, &journal_before, code, &response);
    }
    assert!(
        !response.is_error(),
        "{}: {tool} {addressing}/{delivery} failed: {}",
        fixture.name,
        response.text()
    );
    assert_fixture_contains(fixture, expected_marker);
    delivered_observation()
}

fn delivered_observation() -> Observation {
    Observation::delivered(vec![OracleKind::FixtureState], Evidence::default())
}

// 【補足】ブラウザー用ツール（get_browser_state）の応答の refs 配列から、label に label_fragment を含む
// 要素の ref（browser_click などで要素を指す短い識別子）を取り出す。
fn browser_ref_by_label(snapshot: &ToolResponse, label_fragment: &str) -> String {
    snapshot.structured()["refs"]
        .as_array()
        .and_then(|refs| {
            refs.iter().find(|entry| {
                entry["label"]
                    .as_str()
                    .is_some_and(|label| label.contains(label_fragment))
            })
        })
        .and_then(|entry| entry["ref"].as_str())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            panic!(
                "browser snapshot is missing ref label {label_fragment:?}: {}",
                snapshot.raw
            )
        })
}

// 【補足】「拒否したなら何も変えていないこと」を確認する。150ms 待ってから journal を取り直し、
// 操作前と完全一致であることを assert した上で、拒否コード付きの Observation を返す。
// 拒否と言いながら裏で一部実行していた（例: 半分だけ入力された）ケースを検出するための検査。
fn refused_without_fixture_mutation(
    fixture: &Fixture,
    before: &serde_json::Value,
    code: RefusalCode,
    response: &ToolResponse,
) -> Observation {
    thread::sleep(Duration::from_millis(150));
    let after = fixture.journal.snapshot();
    assert_eq!(
        &after, before,
        "{}: refused action mutated fixture state: before={before}, after={after}",
        fixture.name
    );
    Observation::refused(
        code,
        vec![OracleKind::FixtureState],
        response.text(),
        Evidence::default(),
    )
}

// 【補足】Windows の背面配信で、ドライバーが自分では結果を読み返せない（独立した確認手段がない）
// 経路の場合、応答の effect が "unverifiable"（確認不能）であることを要求する。成功を確認できないのに
// "verified" と主張しないこと＝正直な申告をしていることを Protocol oracle として合格扱いにする。
// Windows 以外・前面配信では何もしない（空のリストを返す）。
fn unverified_background_protocol_oracle(
    response: &ToolResponse,
    delivery: &str,
) -> Vec<OracleKind> {
    if !cfg!(target_os = "windows") || delivery != "background" {
        return Vec::new();
    }
    assert_eq!(
        response.action_effect(),
        Some("unverifiable"),
        "background dispatch without independent read-back must remain unverifiable: {}",
        response.text()
    );
    vec![OracleKind::Protocol]
}

// 【補足】背面配信のエラー応答に、仕様上認められた拒否コード（background_unavailable など）が
// 入っていれば RefusalCode に変換して返す。前面配信のエラーや未知のコードは None（＝本物の失敗）として扱う。
fn background_refusal_code(response: &ToolResponse, delivery: &str) -> Option<RefusalCode> {
    if delivery != "background" || !response.is_error() {
        return None;
    }
    response.structured()["code"]
        .as_str()
        .and_then(RefusalCode::from_driver_code)
}

// 【補足】文字入力（type_text）のセル。txt-input に "cua-<指定方法>-<配信方式>" を入力し、
// ページのミラー表示に "mirror=<入力文字列>" が出ることを確認する。
// 併せて別の入力欄 number-input が初期値 "42" のまま＝入力が別の欄に漏れていないことも確認する。
fn run_text_action(fixture: &mut Fixture, addressing: &str, delivery: &str) -> Observation {
    let pre = snapshot(fixture);
    let journal_before = fixture.journal.snapshot();
    let text = format!("cua-{addressing}-{delivery}");
    let mut args = action_target_args(fixture, &pre, "txt-input", addressing, delivery);
    args.as_object_mut()
        .expect("type_text arguments object")
        .insert("text".to_owned(), serde_json::json!(text));
    let response = fixture.driver.call("type_text", args);
    if let Some(code) = background_refusal_code(&response, delivery) {
        return refused_without_fixture_mutation(fixture, &journal_before, code, &response);
    }
    assert!(
        !response.is_error(),
        "{}: type_text {addressing}/{delivery} failed: {}",
        fixture.name,
        response.text()
    );
    let mut passed = vec![OracleKind::FixtureState];
    if addressing == "px" {
        passed.extend(unverified_background_protocol_oracle(&response, delivery));
    }
    thread::sleep(Duration::from_millis(250));
    assert_fixture_contains(fixture, &format!("mirror={text}"));
    assert_fixture_value(fixture, "number-input", "42");
    Observation::delivered(passed, Evidence::default())
}

// 【補足】「入力して Enter で送信」のセル（フォーム入力の典型操作）。
// 1. keyboard-input に文字列を type_text で入力し、値が一致することを確認する。
// 2. 入力後のスナップショットを取り直し（snapshot_id を新しくするため）、同じ欄に press_key "return" を送る。
// 3. ページの状態に "key_state=submitted:<文字列>" が出ること＝入力内容を伴って送信されたことを確認する。
// どちらかの段階で背面拒否された場合は、最初の journal と比べて無変化であることを確認して拒否扱いにする。
fn run_type_submit_action(fixture: &mut Fixture, addressing: &str, delivery: &str) -> Observation {
    let pre = snapshot(fixture);
    let journal_before = fixture.journal.snapshot();
    let text = format!("cua-submit-{addressing}-{delivery}");
    let mut type_args = action_target_args(fixture, &pre, "keyboard-input", addressing, delivery);
    type_args
        .as_object_mut()
        .expect("type-submit type_text arguments object")
        .insert("text".to_owned(), serde_json::json!(text));
    let type_response = fixture.driver.call("type_text", type_args);
    if let Some(code) = background_refusal_code(&type_response, delivery) {
        return refused_without_fixture_mutation(fixture, &journal_before, code, &type_response);
    }
    assert!(
        !type_response.is_error(),
        "{}: type-submit type_text {addressing}/{delivery} failed: {}",
        fixture.name,
        type_response.text()
    );
    assert_fixture_value(fixture, "keyboard-input", &text);
    assert_fixture_value(fixture, "number-input", "42");

    let post_type = snapshot(fixture);
    let mut enter_args =
        action_target_args(fixture, &post_type, "keyboard-input", addressing, delivery);
    enter_args
        .as_object_mut()
        .expect("type-submit press_key arguments object")
        .insert("key".to_owned(), serde_json::json!("return"));
    let enter_response = fixture.driver.call("press_key", enter_args);
    if let Some(code) = background_refusal_code(&enter_response, delivery) {
        return refused_without_fixture_mutation(fixture, &journal_before, code, &enter_response);
    }
    assert!(
        !enter_response.is_error(),
        "{}: type-submit Enter {addressing}/{delivery} failed: {}",
        fixture.name,
        enter_response.text()
    );
    assert_fixture_contains(fixture, &format!("key_state=submitted:{text}"));
    assert_fixture_value(fixture, "number-input", "42");

    let mut passed = vec![OracleKind::FixtureState];
    if addressing == "px" {
        passed.extend(unverified_background_protocol_oracle(
            &type_response,
            delivery,
        ));
    }
    passed.extend(unverified_background_protocol_oracle(
        &enter_response,
        delivery,
    ));
    Observation::delivered(passed, Evidence::default())
}

// 【補足】単一キー（Enter）のセル。keyboard-input を対象に press_key を送り、key_state=enter になることと、
// number-input が変わっていないことを確認する。
fn run_press_key_action(fixture: &mut Fixture, addressing: &str, delivery: &str) -> Observation {
    let pre = snapshot(fixture);
    let journal_before = fixture.journal.snapshot();
    let mut press_args = action_target_args(fixture, &pre, "keyboard-input", addressing, delivery);
    press_args
        .as_object_mut()
        .expect("press_key arguments object")
        .insert("key".to_owned(), serde_json::json!("return"));
    let response = fixture.driver.call("press_key", press_args);
    if let Some(code) = background_refusal_code(&response, delivery) {
        return refused_without_fixture_mutation(fixture, &journal_before, code, &response);
    }
    assert!(
        !response.is_error(),
        "{}: press_key {addressing}/{delivery} failed: {}",
        fixture.name,
        response.text()
    );
    let mut passed = vec![OracleKind::FixtureState];
    passed.extend(unverified_background_protocol_oracle(&response, delivery));
    assert_fixture_contains(fixture, "key_state=enter");
    assert_fixture_value(fixture, "number-input", "42");

    Observation::delivered(passed, Evidence::default())
}

// 【補足】ショートカットキー（Ctrl+Shift+H）のセル。key_state=hotkey になることを確認する。
// macOS の Electron・座標指定・前面配信のセルでは、追加で Cmd+A / Cmd+V による選択と貼り付けも検証する。
fn run_hotkey_action(fixture: &mut Fixture, addressing: &str, delivery: &str) -> Observation {
    let pre = snapshot(fixture);
    let journal_before = fixture.journal.snapshot();
    let mut hotkey_args = action_target_args(fixture, &pre, "keyboard-input", addressing, delivery);
    hotkey_args
        .as_object_mut()
        .expect("hotkey arguments object")
        .insert("keys".to_owned(), serde_json::json!(["ctrl", "shift", "h"]));
    let response = fixture.driver.call("hotkey", hotkey_args);
    if let Some(code) = background_refusal_code(&response, delivery) {
        return refused_without_fixture_mutation(fixture, &journal_before, code, &response);
    }
    assert!(
        !response.is_error(),
        "{}: hotkey {addressing}/{delivery} failed: {}",
        fixture.name,
        response.text()
    );
    assert_fixture_contains(fixture, "key_state=hotkey");
    assert_fixture_value(fixture, "number-input", "42");
    #[cfg(target_os = "macos")]
    if fixture.name == "electron" && addressing == "px" && delivery == "foreground" {
        run_macos_selection_hotkeys(fixture);
    }
    let passed = unverified_background_protocol_oracle(&response, delivery);
    Observation::delivered_with_fixture_state(passed)
}

// 【補足】macOS のクリップボード（pasteboard）を一時的に書き換え、Drop で元の内容に戻すガード。
// テストが利用者のクリップボードを壊さないようにするための RAII。pbpaste / pbcopy コマンドで読み書きする。
#[cfg(target_os = "macos")]
struct TextClipboardGuard {
    previous: Vec<u8>,
}

#[cfg(target_os = "macos")]
impl TextClipboardGuard {
    fn replace(text: &str) -> Self {
        let previous = Command::new("/usr/bin/pbpaste")
            .output()
            .expect("read macOS text pasteboard")
            .stdout;
        write_text_clipboard(text.as_bytes());
        Self { previous }
    }
}

#[cfg(target_os = "macos")]
impl Drop for TextClipboardGuard {
    fn drop(&mut self) {
        write_text_clipboard(&self.previous);
    }
}

// 【補足】pbcopy を起動し、標準入力に内容を書き込んでクリップボードに設定する。
#[cfg(target_os = "macos")]
fn write_text_clipboard(contents: &[u8]) {
    let mut child = Command::new("/usr/bin/pbcopy")
        .stdin(Stdio::piped())
        .spawn()
        .expect("start macOS text pasteboard writer");
    child
        .stdin
        .as_mut()
        .expect("pbcopy stdin")
        .write_all(contents)
        .expect("write macOS text pasteboard");
    assert!(
        child.wait().expect("wait for pbcopy").success(),
        "pbcopy failed"
    );
}

// 【補足】macOS 固有の編集ショートカットが実際にテキストへ効くかを確認する追加シナリオ。
// 1. keyboard-input に INITIAL を入力する。
// 2. Cmd+A（全選択）→ REPLACEMENT を入力 → 値が REPLACEMENT だけになる（選択範囲が置き換わった証拠）。
// 3. Cmd+A → クリップボードに PASTED を入れて Cmd+V → 値が PASTED になる。
// hotkey の effect は常に "unverifiable"（汎用ショートカットの効果はドライバーには判定できない）であることも確認する。
#[cfg(target_os = "macos")]
fn run_macos_selection_hotkeys(fixture: &mut Fixture) {
    const INITIAL: &str = "cua-hotkey-initial";
    const REPLACEMENT: &str = "cua-hotkey-replacement";
    const PASTED: &str = "cua-hotkey-pasted";

    let state = snapshot(fixture);
    let mut type_args = action_target_args(fixture, &state, "keyboard-input", "px", "foreground");
    type_args["text"] = serde_json::json!(INITIAL);
    let typed = fixture.driver.call("type_text", type_args);
    assert!(!typed.is_error(), "seed selection fixture: {}", typed.raw);
    assert_fixture_value(fixture, "keyboard-input", INITIAL);

    let select_all = |fixture: &mut Fixture| {
        let state = snapshot(fixture);
        let mut args = action_target_args(fixture, &state, "keyboard-input", "px", "foreground");
        args["keys"] = serde_json::json!(["cmd", "a"]);
        let response = fixture.driver.call("hotkey", args);
        assert!(!response.is_error(), "Cmd+A failed: {}", response.raw);
        assert_eq!(
            response.action_effect(),
            Some("unverifiable"),
            "generic hotkeys must retain the honest unverifiable contract: {}",
            response.raw
        );
    };

    select_all(fixture);
    let state = snapshot(fixture);
    let mut replace_args =
        action_target_args(fixture, &state, "keyboard-input", "px", "foreground");
    replace_args["text"] = serde_json::json!(REPLACEMENT);
    let replaced = fixture.driver.call("type_text", replace_args);
    assert!(!replaced.is_error(), "replace selection: {}", replaced.raw);
    assert_fixture_value(fixture, "keyboard-input", REPLACEMENT);

    select_all(fixture);
    let _clipboard = TextClipboardGuard::replace(PASTED);
    let state = snapshot(fixture);
    let mut paste_args = action_target_args(fixture, &state, "keyboard-input", "px", "foreground");
    paste_args["keys"] = serde_json::json!(["cmd", "v"]);
    let pasted = fixture.driver.call("hotkey", paste_args);
    assert!(!pasted.is_error(), "Cmd+V failed: {}", pasted.raw);
    assert_eq!(
        pasted.action_effect(),
        Some("unverifiable"),
        "{}",
        pasted.raw
    );
    assert_fixture_value(fixture, "keyboard-input", PASTED);
}

// 【補足】スクロールのセル。scroll-tall 領域をページ単位（by: "page"）で下に 2 ページ分スクロールし、
// ページが報告するスクロール位置（scroll_offset）が表示領域の高さ（scroll_client_height）以上に
// なること＝少なくとも 1 画面分は確実に進んだことを確認する（環境による誤差を許すため 2 ページ指示で 1 ページ以上を要求）。
fn run_scroll_action(fixture: &mut Fixture, addressing: &str, delivery: &str) -> Observation {
    let pre = snapshot(fixture);
    let journal_before = fixture.journal.snapshot();
    let mut args = action_target_args(fixture, &pre, "scroll-tall", addressing, delivery);
    let object = args.as_object_mut().expect("scroll arguments object");
    object.insert("direction".to_owned(), serde_json::json!("down"));
    object.insert("by".to_owned(), serde_json::json!("page"));
    object.insert("amount".to_owned(), serde_json::json!(2));
    let response = fixture.driver.call("scroll", args);
    if let Some(code) = background_refusal_code(&response, delivery) {
        return refused_without_fixture_mutation(fixture, &journal_before, code, &response);
    }
    assert!(
        !response.is_error(),
        "{}: scroll {addressing}/{delivery} failed: {}; raw={}",
        fixture.name,
        response.text(),
        response.raw
    );
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        let offset =
            fixture_marker_number(fixture, "lbl-scroll-offset", "scroll_offset=").unwrap_or(0);
        let page =
            fixture_marker_number(fixture, "lbl-scroll-client-height", "scroll_client_height=")
                .unwrap_or(0);
        if page > 0 && offset >= page {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "{}: two-page scroll did not advance by at least one viewport: {}; response={}; raw={}",
            fixture.name,
            fixture.journal.snapshot(),
            response.text(),
            response.raw
        );
        thread::sleep(Duration::from_millis(100));
    }
    delivered_observation()
}

// 【補足】ドラッグ＆ドロップのセル（座標指定のみ）。drag-source の中心から drop-target の中心まで、
// 400ms・20 ステップで移動するドラッグを行い、ページが drag_status=dropped を報告することを確認する。
// `let point = |index| ...` はクロージャ（ラムダ）で、要素中心をスクリーンショット座標に変換する。
fn run_drag_action(fixture: &mut Fixture, delivery: &str) -> Observation {
    let pre = snapshot(fixture);
    let journal_before = fixture.journal.snapshot();
    let source = require_element(&pre, "drag-source");
    let target = require_element(&pre, "drop-target");
    let origin = window_origin(fixture, &pre);
    let scale = screenshot_scale(&pre);
    let point = |index: u64| {
        let (x, y) = element_center(&pre, index);
        ((x - origin.0) * scale, (y - origin.1) * scale)
    };
    let (from_x, from_y) = point(source);
    let (to_x, to_y) = point(target);
    let response = fixture.driver.call(
        "drag",
        serde_json::json!({
            "pid": fixture.pid as i64,
            "window_id": fixture.wid,
            "from_x": from_x,
            "from_y": from_y,
            "to_x": to_x,
            "to_y": to_y,
            "duration_ms": 400,
            "steps": 20,
            "delivery_mode": delivery,
        }),
    );
    if let Some(code) = background_refusal_code(&response, delivery) {
        return refused_without_fixture_mutation(fixture, &journal_before, code, &response);
    }
    assert!(
        !response.is_error(),
        "{}: drag PX/{delivery} failed: {}; raw={}",
        fixture.name,
        response.text(),
        response.raw
    );
    assert_fixture_contains(fixture, "drag_status=dropped");
    delivered_observation()
}

// 【補足】子ウィンドウを開くボタンのクリック。ページが child_windows=1 を報告すること
// （新しいウィンドウが 1 つ開いた）を確認する。
fn run_child_window_action(fixture: &mut Fixture, addressing: &str, delivery: &str) -> Observation {
    let pre = snapshot(fixture);
    let journal_before = fixture.journal.snapshot();
    let args = action_target_args(fixture, &pre, "btn-open-child-window", addressing, delivery);
    let response = fixture.driver.call("click", args);
    if let Some(code) = background_refusal_code(&response, delivery) {
        return refused_without_fixture_mutation(fixture, &journal_before, code, &response);
    }
    assert!(
        !response.is_error(),
        "{}: child-window click {addressing}/{delivery} failed: {}",
        fixture.name,
        response.text()
    );
    assert_fixture_contains(fixture, "child_windows=1");
    delivered_observation()
}

// 【補足】「エディタで編集して保存」という複数段階の操作（AX 指定のみ）。
// 1. journal からエディタ（editor-document）の初期値を取得する。
// 2. type_text で "cua-editor-<配信方式>" を入力し、初期値にちょうど 1 回挿入されたことを確認する。
// 3. スナップショットを取り直して保存ボタン（editor-save）をクリックする。
// 4. ステータス表示が "editor_status=saved:<編集後の値>" になる＝編集内容がそのまま保存されたことを確認する。
fn run_editor_save_action(fixture: &mut Fixture, delivery: &str) -> Observation {
    let pre = snapshot(fixture);
    let journal_before = fixture.journal.snapshot();
    let text = format!("cua-editor-{delivery}");
    let initial_value = journal_before["editor-document"]["value"]
        .as_str()
        .unwrap_or_else(|| {
            panic!(
                "{}: editor fixture did not publish its initial value: {journal_before}",
                fixture.name
            )
        });
    let mut text_args = action_target_args(fixture, &pre, "editor-document", "ax", delivery);
    text_args
        .as_object_mut()
        .expect("editor type_text arguments object")
        .insert("text".to_owned(), serde_json::json!(text));
    let response = fixture.driver.call("type_text", text_args);
    if let Some(code) = background_refusal_code(&response, delivery) {
        return refused_without_fixture_mutation(fixture, &journal_before, code, &response);
    }
    assert!(
        !response.is_error(),
        "{}: editor type_text failed: {}",
        fixture.name,
        response.text()
    );
    let expected_value =
        assert_fixture_single_insertion(fixture, "editor-document", initial_value, &text);

    let post_text = snapshot(fixture);
    let journal_before_save = fixture.journal.snapshot();
    let save_args = action_target_args(fixture, &post_text, "editor-save", "ax", delivery);
    let response = fixture.driver.call("click", save_args);
    if let Some(code) = background_refusal_code(&response, delivery) {
        return refused_without_fixture_mutation(fixture, &journal_before_save, code, &response);
    }
    assert!(
        !response.is_error(),
        "{}: editor save failed: {}",
        fixture.name,
        response.text()
    );
    assert_fixture_text(
        fixture,
        "editor-status",
        &format!("editor_status=saved:{expected_value}"),
    );
    delivered_observation()
}

// 【補足】Linux で実際のポインター入力（XTest 等）が使える環境かどうか。使えない場合は一部の背面操作が
// 拒否される前提になる（shared_case で参照）。Linux 以外では常に false を返すダミーを用意し、
// 呼び出し側のコードを OS ごとに分けずに済むようにしている。
#[cfg(target_os = "linux")]
fn linux_real_pointer_input_available() -> bool {
    platform_linux::input::real_pointer_input_available()
}

#[cfg(not(target_os = "linux"))]
fn linux_real_pointer_input_available() -> bool {
    false
}

// 【補足】1 セルの「期待される結果」を宣言する（このマトリクスの仕様表そのもの）。
// 1. 文字列の指定方法・配信方式を enum に変換し、セル ID "<OS>-<ホスト>-<操作>-<指定>-<配信>" を作る
//    （例: "linux-electron-left-click-ax-background"）。
// 2. OS × ホスト × 操作ごとに「背面配信で拒否されるべきか、どのコードで」を決める（expected_refusals）。
//    例: Windows の Electron の背面右クリックは BackgroundOccluded（覆われているため届けられない）。
//    拒否されるべきセルで「届いた」と報告されても不合格になる（正直さの検証）。
// 3. 判定項目（oracle）を決める。常に FixtureState。背面なら Focus/ZOrder/NoLeakedInput/Cursor を追加し、
//    Windows のキー系などでは Protocol（unverifiable の正直な申告）も追加する。
// 4. 期待経路（route）を shared_web_route で決め、一部の OS・ホストの例外を上書きする。
// 5. CaseSpec を作り、拒否が期待されるなら expecting_refusal で契約を切り替える。
fn shared_case(spec: &HostSpec, action: &str, addressing: &str, delivery: &str) -> CaseSpec {
    let targeting = match addressing {
        "ax" => Targeting::Ax,
        "px" => Targeting::Px,
        _ => Targeting::NotApplicable,
    };
    let delivery_kind = match delivery {
        "background" => Delivery::Background,
        "foreground" => Delivery::Foreground,
        _ => Delivery::NotApplicable,
    };
    let scenario = format!("{action}_{addressing}_{delivery}");
    let cell_id = format!("{}-{}-{scenario}", std::env::consts::OS, spec.name).replace('_', "-");
    let expected_refusals = if cfg!(target_os = "windows") && delivery_kind == Delivery::Background
    {
        match (spec.name, action, targeting) {
            ("electron", "right_click" | "double_click" | "drag", _) => {
                vec![RefusalCode::BackgroundOccluded]
            }
            (
                "electron",
                "type_text" | "type_submit" | "press_key" | "hotkey" | "scroll" | "editor_save",
                _,
            ) => {
                vec![RefusalCode::BackgroundUnavailable]
            }
            ("tauri", "hotkey", _) | ("tauri", "scroll", Targeting::Px) => {
                vec![RefusalCode::BackgroundUnavailable]
            }
            ("tauri", "drag", Targeting::Px) => vec![RefusalCode::BackgroundOccluded],
            _ => Vec::new(),
        }
    } else if cfg!(target_os = "macos") && delivery_kind == Delivery::Background {
        match (spec.name, action, targeting) {
            ("electron", "scroll", _) | (_, "drag", Targeting::Px) => {
                vec![RefusalCode::BackgroundUnavailable]
            }
            _ => Vec::new(),
        }
    } else if cfg!(target_os = "linux")
        && spec.name == "electron"
        && delivery_kind == Delivery::Background
    {
        // Chromium's X11 renderer drops synthetic input addressed to a fully
        // occluded, unfocused toplevel. Focus-free AT-SPI button actions are
        // the exception: they are externally verified by the fixture and the
        // focus/z-order/leak sentinels.
        // Chromium の X11 レンダラーは、完全に覆われてフォーカスもないトップレベルウィンドウ宛ての
        // 合成入力を破棄する。フォーカスを移さない AT-SPI のボタン操作は例外で、フィクスチャーと、
        // フォーカス・重なり順・漏れを監視する仕組みを使って外部から確認している。
        {
            match (action, targeting) {
                ("left_click" | "child_window", Targeting::Ax) => Vec::new(),
                _ => vec![RefusalCode::BackgroundUnavailable],
            }
        }
    } else if cfg!(target_os = "linux")
        && spec.name == "tauri"
        && delivery_kind == Delivery::Background
    {
        // WebKitGTK accepts AT-SPI text writes without emitting the renderer's
        // user-input event, and its keyboard channel is focus-bound. The driver
        // must refuse those background keyboard composites instead of reporting
        // a successful write that the page never observes.
        // WebKitGTK は AT-SPI でテキストを書いても、レンダラーのユーザー入力イベントを
        // 送らず、キーボード入力の経路にはフォーカスが必要。ドライバーは、
        // ページ側で観測できない書き込みを成功として返さず、それらを
        // 組み合わせたバックグラウンドのキーボード操作を拒否する必要がある。
        match (action, targeting) {
            ("type_text" | "type_submit", _)
            | ("editor_save", Targeting::Ax)
            | ("press_key" | "hotkey", _) => {
                vec![RefusalCode::BackgroundUnavailable]
            }
            ("right_click" | "double_click" | "scroll", _) | ("drag", Targeting::Px)
                if !linux_real_pointer_input_available() =>
            {
                vec![RefusalCode::BackgroundUnavailable]
            }
            _ => Vec::new(),
        }
    } else {
        Vec::new()
    };
    let expected_background_refusal = !expected_refusals.is_empty();
    let mut oracles = vec![OracleKind::FixtureState];
    if delivery_kind == Delivery::Background {
        oracles.extend([
            OracleKind::Focus,
            OracleKind::ZOrder,
            OracleKind::NoLeakedInput,
        ]);
        oracles.push(OracleKind::Cursor);
        if !expected_background_refusal
            && cfg!(target_os = "windows")
            && (matches!(action, "press_key" | "hotkey" | "type_submit")
                || (action == "type_text" && targeting == Targeting::Px))
        {
            oracles.push(OracleKind::Protocol);
        }
    }
    let mut route = shared_web_route(
        cua_driver_testkit::e2e::Platform::current(),
        cua_driver_testkit::e2e::DisplayServer::current(),
        action,
        targeting,
        delivery_kind,
    )
    .unwrap_or_else(|error| panic!("{error}"));
    if cfg!(target_os = "windows")
        && spec.name == "electron"
        && action == "left_click"
        && delivery_kind == Delivery::Background
    {
        route = cua_driver_testkit::e2e::DriverRoute::PostMessage;
    } else if cfg!(target_os = "macos")
        && targeting == Targeting::Px
        && delivery_kind == Delivery::Background
        && matches!(action, "left_click" | "child_window")
    {
        route = cua_driver_testkit::e2e::DriverRoute::MacosAxAction;
    }
    let case = CaseSpec::delivered(
        cell_id,
        spec.name,
        if spec.name == "electron" {
            "chromium"
        } else {
            "platform-webview"
        },
        action,
        targeting,
        delivery_kind,
        Scope::Window,
        route,
        oracles,
    );
    if expected_background_refusal {
        case.expecting_refusal(expected_refusals)
    } else {
        case
    }
}

// 【補足】CUA_E2E_CELL_FILTER（カンマ区切り）が無ければ全セルを実行。あれば、セル ID が完全一致するか
// 部分文字列として含む要素が 1 つでもあれば実行対象とする。`let Ok(x) = ... else { ... };` は
// 「パターンに合わなければ else 側で早期 return する」Rust の let-else 構文。
fn cell_selected(case: &CaseSpec) -> bool {
    let Ok(filter) = std::env::var("CUA_E2E_CELL_FILTER") else {
        return true;
    };
    let mut parts = filter
        .split(',')
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .peekable();
    parts.peek().is_none() || parts.any(|part| case.cell_id == part || case.cell_id.contains(part))
}

// 【補足】Electron 向け: 型付きブラウザーツール（browser_*）が CDP 経由で一通り正しく動くかを確認する。
// 1. セッションを開始し、browser_prepare で対象アプリの CDP 接続先を認識させる。
// 2. get_browser_state（pid + window_id 指定）でウィンドウとブラウザーを結び付ける。
//    結び付けの品質が exact（確実）、経路が embedded_single_page であることを確認し、target_id と
//    アクティブなタブの tab_id を得る。
// 3. スナップショットから btn-increment の ref を取り、browser_click → counter=1。経路は trusted_input
//    （ブラウザーが本物のユーザー入力として扱う入力）、effect は unverifiable。
// 4. 新しいスナップショットで txt-input の ref を取り、browser_type → 値とミラー表示が "browser-v1"。
// 5. 古いスナップショットの ref で再クリック → refused（browser_ref_stale）で、counter は 1 のまま。
// 6. about:blank へ移動 → refs_invalidated=true、URL も変わる。移動前の ref は stale で拒否される。
// 7. セッションを終了する。
fn run_browser_tool_roundtrip(fixture: &mut Fixture) -> Observation {
    let session = format!("browser-v1-e2e-{}", fixture.pid);
    let started = fixture
        .driver
        .call("start_session", serde_json::json!({ "session": session }));
    assert!(
        !started.is_error(),
        "browser E2E session did not start: {}",
        started.raw
    );
    let prepared = fixture.driver.call(
        "browser_prepare",
        serde_json::json!({
            "pid": fixture.pid as i64,
            "session": session,
        }),
    );
    assert_eq!(
        prepared.structured()["prepared"].as_bool(),
        Some(true),
        "browser_prepare did not recognize the fixture's owned endpoint: {}",
        prepared.raw
    );
    let bind = fixture.driver.call(
        "get_browser_state",
        serde_json::json!({
            "pid": fixture.pid as i64,
            "window_id": fixture.wid,
            "session": session,
        }),
    );
    assert_eq!(
        bind.structured()["status"].as_str(),
        Some("ok"),
        "Electron browser binding failed: {}; raw={}",
        bind.text(),
        bind.raw
    );
    assert_eq!(
        bind.structured()["binding_quality"].as_str(),
        Some("exact"),
        "Electron browser binding must be exact: {}",
        bind.raw
    );
    assert_eq!(
        bind.structured()["binding_route"].as_str(),
        Some("embedded_single_page"),
        "Electron must exercise the bounded embedded-browser route: {}",
        bind.raw
    );
    let target_id = bind.structured()["target_id"]
        .as_str()
        .expect("bind target_id")
        .to_owned();
    let tab_id = bind.structured()["tabs"]
        .as_array()
        .and_then(|tabs| tabs.iter().find(|tab| tab["active"] == true))
        .and_then(|tab| tab["tab_id"].as_str())
        .expect("active tab_id")
        .to_owned();

    let first_snapshot = fixture.driver.call(
        "get_browser_state",
        serde_json::json!({
            "target_id": target_id,
            "tab_id": tab_id,
            "session": session,
        }),
    );
    assert_eq!(
        first_snapshot.structured()["status"].as_str(),
        Some("ok"),
        "Electron browser snapshot failed: {}",
        first_snapshot.raw
    );
    let increment_ref = browser_ref_by_label(&first_snapshot, "id=btn-increment");
    let click = fixture.driver.call(
        "browser_click",
        serde_json::json!({
            "target_id": target_id,
            "tab_id": tab_id,
            "ref": increment_ref,
            "session": session,
        }),
    );
    assert_eq!(
        click.action_effect(),
        Some("unverifiable"),
        "trusted browser click failed: {}",
        click.raw
    );
    assert_eq!(click.action_route(), Some("trusted_input"));
    assert_fixture_text(fixture, "lbl-counter", "counter=1");

    let second_snapshot = fixture.driver.call(
        "get_browser_state",
        serde_json::json!({
            "target_id": target_id,
            "tab_id": tab_id,
            "session": session,
        }),
    );
    let input_ref = browser_ref_by_label(&second_snapshot, "id=txt-input");
    let typed = fixture.driver.call(
        "browser_type",
        serde_json::json!({
            "target_id": target_id,
            "tab_id": tab_id,
            "ref": input_ref,
            "text": "browser-v1",
            "session": session,
        }),
    );
    assert_eq!(
        typed.action_effect(),
        Some("unverifiable"),
        "browser type failed: {}",
        typed.raw
    );
    assert_fixture_value(fixture, "txt-input", "browser-v1");
    assert_fixture_text(fixture, "lbl-input-mirror", "mirror=browser-v1");

    let stale = fixture.driver.call(
        "browser_click",
        serde_json::json!({
            "target_id": target_id,
            "tab_id": tab_id,
            "ref": increment_ref,
            "session": session,
        }),
    );
    assert_eq!(stale.action_effect(), Some("refused"), "{}", stale.raw);
    assert!(
        stale.text().contains("browser_ref_stale"),
        "older snapshot ref should retain its diagnostic code: {}",
        stale.raw
    );
    assert_fixture_text(fixture, "lbl-counter", "counter=1");

    let navigated = fixture.driver.call(
        "browser_navigate",
        serde_json::json!({
            "target_id": target_id,
            "tab_id": tab_id,
            "url": "about:blank",
            "session": session,
        }),
    );
    assert_eq!(
        navigated.structured()["status"].as_str(),
        Some("ok"),
        "browser navigation failed: {}",
        navigated.raw
    );
    assert_eq!(
        navigated.structured()["refs_invalidated"].as_bool(),
        Some(true),
        "browser navigation must invalidate page refs: {}",
        navigated.raw
    );
    let blank_snapshot = fixture.driver.call(
        "get_browser_state",
        serde_json::json!({
            "target_id": target_id,
            "tab_id": tab_id,
            "session": session,
        }),
    );
    assert_eq!(
        blank_snapshot.structured()["url"].as_str(),
        Some("about:blank"),
        "browser did not reach the requested page: {}",
        blank_snapshot.raw
    );
    let stale_after_navigation = fixture.driver.call(
        "browser_click",
        serde_json::json!({
            "target_id": target_id,
            "tab_id": tab_id,
            "ref": input_ref,
            "session": session,
        }),
    );
    assert_eq!(
        stale_after_navigation.action_effect(),
        Some("refused"),
        "{}",
        stale_after_navigation.raw
    );
    assert!(
        stale_after_navigation.text().contains("browser_ref_stale"),
        "navigation-invalidated ref should retain its diagnostic code: {}",
        stale_after_navigation.raw
    );
    let ended = fixture
        .driver
        .call("end_session", serde_json::json!({ "session": session }));
    assert!(
        !ended.is_error(),
        "browser E2E session did not end: {}",
        ended.raw
    );
    delivered_observation()
}

// 【補足】Electron 以外（Tauri・WKWebView・WebView2）向け: エンジンとネイティブウィンドウの対応を
// 証明できないため、get_browser_state は構造化された拒否 browser_route_unavailable を返すべき。
// 拒否コードが正しいことと、拒否の過程でページ状態（journal）が一切変わっていないことを確認する。
// 不確かな対応付けで別のページを操作してしまう危険を避けるための仕様。
fn run_browser_tool_refusal(fixture: &mut Fixture) -> Observation {
    let session = format!("browser-embedded-refusal-{}", fixture.pid);
    let started = fixture
        .driver
        .call("start_session", serde_json::json!({ "session": session }));
    assert!(
        !started.is_error(),
        "browser refusal session did not start: {}",
        started.raw
    );
    let journal_before = fixture.journal.snapshot();
    let response = fixture.driver.call(
        "get_browser_state",
        serde_json::json!({
            "pid": fixture.pid as i64,
            "window_id": fixture.wid,
            "session": session,
        }),
    );
    let code = response.structured()["refusal"]["code"]
        .as_str()
        .and_then(RefusalCode::from_driver_code)
        .unwrap_or_else(|| {
            panic!(
                "embedded browser did not refuse structurally: {}",
                response.raw
            )
        });
    assert_eq!(
        code,
        RefusalCode::BrowserRouteUnavailable,
        "embedded browser returned the wrong refusal: {}",
        response.raw
    );
    assert_eq!(
        fixture.journal.snapshot(),
        journal_before,
        "browser refusal mutated the fixture journal"
    );
    let ended = fixture
        .driver
        .call("end_session", serde_json::json!({ "session": session }));
    assert!(
        !ended.is_error(),
        "browser refusal session did not end: {}",
        ended.raw
    );
    Observation::refused(
        code,
        vec![OracleKind::FixtureState],
        response.text(),
        Evidence::default(),
    )
}

// 【補足】埋め込みブラウザー用セルの宣言。背面配信・Page 指定・CDP 経路で、Electron は「届く」、
// それ以外は BrowserRouteUnavailable で「拒否される」ことを期待値とする。
fn embedded_browser_case(spec: &HostSpec) -> CaseSpec {
    let mut oracles = vec![
        OracleKind::FixtureState,
        OracleKind::Focus,
        OracleKind::ZOrder,
        OracleKind::NoLeakedInput,
    ];
    oracles.push(OracleKind::Cursor);
    let case = CaseSpec::delivered(
        format!(
            "{}-{}-browser-tool-roundtrip",
            std::env::consts::OS,
            spec.name
        ),
        spec.name,
        if spec.name == "electron" {
            "chromium"
        } else {
            "platform-webview"
        },
        "browser_tool_roundtrip",
        Targeting::Page,
        Delivery::Background,
        Scope::Window,
        cua_driver_testkit::e2e::DriverRoute::Cdp,
        oracles,
    );
    if spec.name == "electron" {
        case
    } else {
        case.expecting_refusal(vec![RefusalCode::BrowserRouteUnavailable])
    }
}

// 【補足】埋め込みブラウザーのテスト本体。各ホストについてセルを実行し、最初の失敗を記録しつつ全ホストを回す。
// フィルター指定で 1 件も選ばれなかった場合は警告だけ出して終了（別のテスト関数向けのフィルターのため）、
// フィルター無しで 0 件なら設定ミスとして失敗させる。
#[test]
#[ignore]
fn embedded_browser_routes_are_exact_or_refused() {
    let mut failure = None;
    let mut selected = 0usize;
    for spec in embedded_browser_specs() {
        let case = embedded_browser_case(&spec);
        if !cell_selected(&case) {
            continue;
        }
        selected += 1;
        let result = if spec.name == "electron" {
            run_host_case_with_outcome(case, &spec, run_browser_tool_roundtrip)
        } else {
            run_host_case_with_outcome(case, &spec, run_browser_tool_refusal)
        };
        if failure.is_none() {
            failure = result;
        }
    }
    if selected == 0
        && std::env::var("CUA_E2E_CELL_FILTER").is_ok_and(|filter| !filter.trim().is_empty())
    {
        eprintln!("no embedded-browser rows matched CUA_E2E_CELL_FILTER");
        return;
    }
    assert!(
        selected > 0,
        "no embedded-browser cells were selected; check CUA_E2E_HARNESS_FILTER"
    );
    resume_first_failure(failure);
}

// 【補足】操作マトリクスのテスト本体。ホストごとに次のセルを順に実行する:
// 1. ポインター操作 3 種（左/右/ダブルクリック）× ax/px × background/foreground
// 2. キーボード・その他 6 種（type_text、type_submit、press_key、hotkey、scroll、child_window）× ax/px × 2 配信方式。
//    `run_text_action as fn(...)` は関数を関数ポインター型にそろえる変換で、異なる関数を 1 つの配列に入れるために必要。
// 3. drag（px のみ）× 2 配信方式、editor_save（ax のみ）× 2 配信方式
// 各セルの失敗は記録だけして続行し、最後に最初の失敗を再送出する。0 件ならフィルター設定ミスとして失敗。
#[test]
#[ignore]
fn shared_web_action_matrix_is_state_verified() {
    let mut failure = None;
    let mut selected = 0usize;
    for spec in host_specs() {
        for (action, tool, marker) in [
            ("left_click", "click", "last_action=left_click"),
            ("right_click", "right_click", "last_action=right_click"),
            ("double_click", "double_click", "last_action=double_click"),
        ] {
            for addressing in ["ax", "px"] {
                for delivery in ["background", "foreground"] {
                    let case = shared_case(&spec, action, addressing, delivery);
                    if !cell_selected(&case) {
                        continue;
                    }
                    selected += 1;
                    let result = run_host_case_with_outcome(case, &spec, |fixture| {
                        run_pointer_action(fixture, tool, addressing, delivery, marker)
                    });
                    if failure.is_none() {
                        failure = result;
                    }
                }
            }
        }
        for (action, run) in [
            (
                "type_text",
                run_text_action as fn(&mut Fixture, &str, &str) -> Observation,
            ),
            (
                "type_submit",
                run_type_submit_action as fn(&mut Fixture, &str, &str) -> Observation,
            ),
            (
                "press_key",
                run_press_key_action as fn(&mut Fixture, &str, &str) -> Observation,
            ),
            (
                "hotkey",
                run_hotkey_action as fn(&mut Fixture, &str, &str) -> Observation,
            ),
            (
                "scroll",
                run_scroll_action as fn(&mut Fixture, &str, &str) -> Observation,
            ),
            (
                "child_window",
                run_child_window_action as fn(&mut Fixture, &str, &str) -> Observation,
            ),
        ] {
            for addressing in ["ax", "px"] {
                for delivery in ["background", "foreground"] {
                    let case = shared_case(&spec, action, addressing, delivery);
                    if !cell_selected(&case) {
                        continue;
                    }
                    selected += 1;
                    let result = run_host_case_with_outcome(case, &spec, |fixture| {
                        run(fixture, addressing, delivery)
                    });
                    if failure.is_none() {
                        failure = result;
                    }
                }
            }
        }
        for delivery in ["background", "foreground"] {
            let case = shared_case(&spec, "drag", "px", delivery);
            if !cell_selected(&case) {
                continue;
            }
            selected += 1;
            let result = run_host_case_with_outcome(case, &spec, |fixture| {
                run_drag_action(fixture, delivery)
            });
            if failure.is_none() {
                failure = result;
            }
        }
        for delivery in ["background", "foreground"] {
            let case = shared_case(&spec, "editor_save", "ax", delivery);
            if cell_selected(&case) {
                selected += 1;
                let result = run_host_case_with_outcome(case, &spec, |fixture| {
                    run_editor_save_action(fixture, delivery)
                });
                if failure.is_none() {
                    failure = result;
                }
            }
        }
    }
    assert!(
        selected > 0,
        "no shared E2E cells were selected; check CUA_E2E_HARNESS_FILTER and CUA_E2E_CELL_FILTER"
    );
    resume_first_failure(failure);
}
