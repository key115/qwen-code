//! Integration test against the CuaTestHarness.Wpf .NET 8 app.
//!
//! Pairs of test apps live under `packages/cua-driver/tests/fixtures/`. They
//! publish into `packages/cua-driver/rust/test-apps/harness-{wpf,winui3}/` and
//! get mapped into the sandbox by the legacy Windows Sandbox runner.
//!
//! Each scenario covers a Win32 hosting pattern the agent should handle:
//! - counter: UIA Invoke on a plain WPF button
//! - text_body: get_window_state extracts known marker text
//! - message_box: modal MessageBox enumeration
//! - bottom_strip: Save/Cancel buttons present in the UIA tree (regression
//!   guard for the GetClientRect-vs-GetWindowRect capture bug fixed in #1696)
//! - owned_popup: owned secondary window discovered via list_windows
//! - layered_popup: WS_EX_LAYERED window enumerated and captured
//! - child_hwnd: native Win32 BUTTON child HWND visible in tree
//!
//! Run via the sandbox runner:
//!   ..\tests\runners\windows-sandbox\run-tests-in-sandbox.ps1 harness_wpf
//!
//! Or locally (requires .NET 8 SDK + `tests/fixtures/build/windows.ps1`):
//!   cargo test --test harness_wpf_test -- --ignored --nocapture
//!
//! Tests are `#[ignore]` so they don't run in plain `cargo test`. The
//! sandbox runner unignores them explicitly via the `--ignored` arg.
//!
//! **Foreground-lock caveat:** a handful of these tests (`double_click`,
//! `right_click`, `type_text`) rely on `delivery_mode:"foreground"` to reach
//! WPF's input chain reliably. Windows' system-wide foreground-lock
//! kicks in after ~30s with no real user input — once that happens,
//! `SetForegroundWindow` is denied for non-UIAccess processes and the
//! tests fail. Run the WPF and WinUI3 suites as **separate** `cargo test`
//! invocations (`--test harness_wpf_test`, then `--test harness_winui3_test`)
//! rather than combined: each binary's first ~30s falls inside the
//! foreground-lock window and stays green. The sandbox runner does this
//! automatically.
//!
//! .NET 8 の CuaTestHarness.Wpf アプリを対象とした統合テスト。
//!
//! 対になるテストアプリは `packages/cua-driver/tests/fixtures/` 以下にある。
//! `packages/cua-driver/rust/test-apps/harness-{wpf,winui3}/` にビルド結果を
//! 配置し、従来の Windows Sandbox ランナーがサンドボックス内に割り当てる。
//!
//! 各シナリオでは、エージェントが扱うべき Win32 の UI 構成を検証する。
//! - counter は通常の WPF ボタンで UIA Invoke を実行する。
//! - text_body は get_window_state で既知のマーカーテキストを取得する。
//! - message_box はモーダルな MessageBox を列挙する。
//! - bottom_strip は UIA ツリーに Save と Cancel のボタンがあることを確認する。#1696 で
//! 修正した、キャプチャ時の GetClientRect と GetWindowRect の取り違えに対する回帰テスト。
//! - owned_popup は list_windows で所有関係のある二次ウィンドウを見つける。
//! - layered_popup は WS_EX_LAYERED のウィンドウを列挙し、キャプチャする。
//! - child_hwnd はネイティブの Win32 BUTTON の子 HWND がツリーに現れることを確認する。
//!
//! 上記のコマンドでサンドボックスランナーから実行する。
//!
//! ローカルでも上記の Cargo コマンドで実行できる。.NET
//! 8 SDK と `tests/fixtures/build/windows.ps1` が必要。
//!
//! テストには `#[ignore]` が付いており、通常の `cargo test` では実行されない。
//! サンドボックスランナーは `--ignored` 引数を指定して明示的に実行する。

#![cfg(target_os = "windows")]

use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use cua_driver_testkit::e2e::{
    execute_case, native_background_case, native_foreground_case, native_readonly_case,
    recording_evidence, CaseSpec, Delivery, DriverRoute, Evidence, Observation, OracleKind,
    RefusalCode, Scope, Targeting,
};
use cua_driver_testkit::observer::TargetWindow;
use cua_driver_testkit::sentinel::{run_with_background_oracles, ForegroundSentinel};
use cua_driver_testkit::{ax, harness_app, spawn_in_job, Driver, McpDriver, ToolResponse};
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::WindowsAndMessaging::{IsIconic, ShowWindow, SW_MINIMIZE};

// 【補足】このファイルの役割: WPF 製のテストアプリ（test-apps/harness-wpf）に対し、cua-driver の読み取り・操作ツールが
// Windows の様々な UI 構成（通常ボタン、モーダル、所有ウィンドウ、レイヤードウィンドウ、ネイティブ子 HWND など）で
// 正しく動くかを、実機 E2E で網羅的に確認する。対になる WinUI3 版は harness_winui3_test.rs。
// テストの読み方:
// - 各テストは run_case（下の「共通のドライバーセッション補助関数」）に CaseSpec と本体クロージャを渡す形。
//   CaseSpec のヘルパー native_readonly_case / native_background_case / native_foreground_case が、
//   読み取りのみ / 背面配信 / 前面配信 のどの契約かを表す（cua-driver-testkit の e2e.rs）。
// - 操作結果は、アプリが UIA ツリー上に出すミラー文字列（counter=1、agreed=True など）や、
//   CUA_E2E_FIXTURE_STATE_PATH で指定した JSON ファイル（アプリ自身が状態を書き出す）で確認する。
//   ドライバーの「成功しました」という自己申告だけでは合格にしないのが基本方針。
// - Targeting は要素の狙い方（Ax=アクセシビリティ要素番号/トークン、Px=スクリーンショット上のピクセル座標）、
//   DriverRoute はドライバー内部で期待する配信経路（UiaInvoke、PostMessage など）を表す。

// ── harness launcher ─────────────────────────────────────────────────────────
// ハーネスの起動

// 【補足】ハーネスの実行ファイルパス。環境変数 HARNESS_WPF_EXE が既存ファイルを指していれば優先し、
// 無ければ test-apps/harness-wpf 以下の既定のビルド先を使う。
fn harness_exe() -> PathBuf {
    if let Ok(p) = std::env::var("HARNESS_WPF_EXE") {
        let pb = PathBuf::from(p);
        if pb.exists() {
            return pb;
        }
    }
    harness_app("harness-wpf", "CuaTestHarness.Wpf.exe")
}

/// Launch the WPF harness app, tying its lifetime to `driver`'s reaper (the
/// Windows kill-on-close Job Object) and returning its pid. Returns `None`
/// (with a skip message) if the harness isn't built. We spawn via
/// `spawn_in_job` and grab the pid before handing the child to the reaper so
/// every subsequent `list_windows`/`find_window` filters on the exact spawned
/// pid — defensive against the corner case where a previous test's harness
/// hasn't been fully reaped and there are briefly two CuaTestHarness.Wpf
/// windows on the desktop.
///
/// `driver` の終了処理（Windows のジョブオブジェクトを閉じると所属プロセスを終了する
/// 仕組み）に寿命を結び付けて WPF ハーネスを起動し、その PID を返す。ビルドされていなければ、
/// スキップメッセージとともに `None` を返す。`spawn_in_job` で起動して PID を取得して
/// から子プロセスを終了処理に預けるので、その後の `list_windows` と `find_window` の
/// 対象を起動した PID に限定できる。前のテストのハーネスが終了し切らず、
/// 一時的にデスクトップ上に CuaTestHarness.Wpf が二つあっても取り違えない。
fn launch_harness(driver: &mut McpDriver) -> Option<u32> {
    launch_harness_with_state_file(driver, None)
}

// 【補足】state_path を指定すると、環境変数 CUA_E2E_FIXTURE_STATE_PATH でアプリに渡す。
// アプリは各コントロールの状態をこの JSON ファイルに書き出すので、テストは UIA を経由せずに
// 「アプリ側から見た真の状態」を確認できる（ドライバーの読み取り結果と独立した裏取りになる）。
fn launch_harness_with_state_file(
    driver: &mut McpDriver,
    state_path: Option<&std::path::Path>,
) -> Option<u32> {
    let exe = harness_exe();
    if !exe.exists() {
        eprintln!("harness exe not found at {exe:?} — run tests/fixtures/build/windows.ps1 first");
        return None;
    }
    let mut command = Command::new(&exe);
    command.stdout(Stdio::null()).stderr(Stdio::null());
    if let Some(path) = state_path {
        command.env("CUA_E2E_FIXTURE_STATE_PATH", path);
    }
    let app = spawn_in_job(&mut command).ok()?;
    let pid = app.id();
    driver.reaper().push(app);
    // Short fixed settle for cold-start (window-creation + initial
    // foreground hand-off after spawn) — the rest of the readiness
    // wait happens via polling in find_window. A 200ms-only
    // wait turned out to be too short for the harness to establish
    // foreground reliably under test-batch load, which caused
    // SetForegroundWindow-needing tests (delivery_mode:foreground) to
    // fail with a foreground-lock rejection.
    // コールドスタート時のウィンドウ作成と、起動直後の前面への切り替えが
    // 落ち着くまで、短い固定時間を置く。その後は find_window のポーリングで
    // 準備完了を待つ。テストをまとめて実行する負荷のもとでは 200 ミリ秒の
    // 待機だけで確実にハーネスを最前面にできず、SetForegroundWindow を必要とする
    // テスト（delivery_mode:foreground）がフォーカスの制限により失敗していた。
    std::thread::sleep(Duration::from_millis(800));
    Some(pid)
}

// Get a UIA snapshot's flat element list — used to assert AutomationIds
// exist in the tree without depending on tree-walk order, and to read the
// harness's marker/status text.
// UIA のスナップショットから平坦な要素一覧を得る。ツリーを
// たどる順序に依存せず AutomationId の存在を確かめたり、ハーネスの
// マーカーや状態表示のテキストを読み取ったりするために使う。
fn snapshot(driver: &mut McpDriver, pid: u32, window_id: u64) -> ToolResponse {
    driver.call(
        "get_window_state",
        serde_json::json!({
            "pid": pid as i64,
            "window_id": window_id,
            "capture_mode": "ax"
        }),
    )
}

// 【補足】AutomationId から element_token（要素を指す不透明な文字列）を取り出す。
// 手順: ツリーのテキストから id=<identifier> の行の [index] を探す → structuredContent.elements の中で
// 同じ element_index を持つ要素を探す → その element_token を返す。見つからなければ panic。
fn element_token_by_id(snapshot: &ToolResponse, identifier: &str) -> String {
    let index = ax::element_index_by_id(snapshot.tree_text(), identifier)
        .unwrap_or_else(|| panic!("{identifier} element_index not found"));
    snapshot.structured()["elements"]
        .as_array()
        .and_then(|elements| {
            elements
                .iter()
                .find(|element| element["element_index"].as_u64() == Some(index))
        })
        .and_then(|element| element["element_token"].as_str())
        .unwrap_or_else(|| panic!("{identifier} element_token not found"))
        .to_owned()
}

// 【補足】失敗時のメッセージ用。スナップショットのうち needles（大文字小文字を無視）を含む行だけを抜き出して
// " / " で連結する。該当行が無ければ先頭 80 行を返す。巨大なツリー全体を出力せず、原因調査に必要な部分だけ見せるため。
fn snapshot_lines_containing(text: &str, needles: &[&str]) -> String {
    let mut lines = Vec::new();
    for line in text.lines() {
        let lower = line.to_lowercase();
        if needles
            .iter()
            .any(|needle| lower.contains(&needle.to_lowercase()))
        {
            lines.push(line.trim().to_owned());
        }
    }
    if lines.is_empty() {
        text.lines().take(80).collect::<Vec<_>>().join(" / ")
    } else {
        lines.join(" / ")
    }
}

// 【補足】marker を含む最初の行を返す。`<'a>` はライフタイム注釈で、「戻り値の &str は引数 text の一部を
// 借りたものであり、text より長生きしない」ことをコンパイラに伝える（Java には無い Rust 固有の概念）。
fn fixture_state_line<'a>(text: &'a str, marker: &str) -> &'a str {
    text.lines()
        .find(|line| line.contains(marker))
        .unwrap_or_else(|| panic!("fixture state marker {marker:?} missing from snapshot"))
}

// 【補足】list_windows からウィンドウの画面上の位置とサイズ (x, y, width, height) を取得する。
// ピクセル座標指定（Px）のテストで、要素の画面座標をスクリーンショット上の座標に変換するのに使う。
fn window_bounds(driver: &mut McpDriver, pid: u32, wid: u64) -> (f64, f64, f64, f64) {
    let response = driver.call("list_windows", serde_json::json!({ "pid": pid as i64 }));
    let window = response.structured()["windows"]
        .as_array()
        .and_then(|windows| {
            windows
                .iter()
                .find(|window| window["window_id"].as_u64() == Some(wid))
        })
        .unwrap_or_else(|| {
            panic!(
                "WPF window {wid} is missing from list_windows: {}",
                response.text()
            )
        });
    let bounds = &window["bounds"];
    (
        bounds["x"].as_f64().expect("WPF window bounds need x"),
        bounds["y"].as_f64().expect("WPF window bounds need y"),
        bounds["width"]
            .as_f64()
            .expect("WPF window bounds need width"),
        bounds["height"]
            .as_f64()
            .expect("WPF window bounds need height"),
    )
}

fn pixel_center(state: &ToolResponse, target_id: &str, window: (f64, f64, f64, f64)) -> (f64, f64) {
    let (x, y, width, height) = pixel_frame(state, target_id, window);
    (x + width / 2.0, y + height / 2.0)
}

// 【補足】AutomationId で指定した要素の矩形を、スクリーンショット画像上のピクセル座標に変換する。
// 1. スナップショットの elements から要素の frame（画面座標 x, y, w, h）を取得する。
// 2. スクリーンショット画像のサイズ ÷ ウィンドウサイズで縮尺（scale_x, scale_y）を求める。
//    DPI スケーリングや max_image_dimension による縮小で、画面座標と画像座標は一致しないため。
// 3. 要素の中心をウィンドウ左上基準に直して縮尺を掛け、幅・高さも縮尺してから左上座標に戻す。
// 4. 変換後の矩形がスクリーンショットの範囲内に収まっていることを確認する。
// LLM はスクリーンショットを見て座標を指定するので、テストも同じ座標系で click を送る必要がある。
fn pixel_frame(
    state: &ToolResponse,
    target_id: &str,
    window: (f64, f64, f64, f64),
) -> (f64, f64, f64, f64) {
    let target_index = ax::element_index_by_id(state.text(), target_id)
        .unwrap_or_else(|| panic!("missing PX target {target_id:?}: {}", state.text()));
    let elements = state.structured()["elements"]
        .as_array()
        .expect("PX targeting requires structured elements");
    let target = elements
        .iter()
        .find(|element| element["element_index"].as_u64() == Some(target_index))
        .and_then(|element| element["frame"].as_object())
        .unwrap_or_else(|| panic!("element [{target_index}] has no structured frame"));
    let target_w = target["w"].as_f64().unwrap_or(0.0);
    let target_h = target["h"].as_f64().unwrap_or(0.0);
    let (window_x, window_y, window_w, window_h) = window;
    assert!(
        target_w > 0.0 && target_h > 0.0 && window_w > 0.0 && window_h > 0.0,
        "WPF PX target and window need positive geometry: target={target:?}, window={window:?}"
    );
    let screenshot_w = state.structured()["screenshot_width"]
        .as_f64()
        .expect("PX targeting requires screenshot_width");
    let screenshot_h = state.structured()["screenshot_height"]
        .as_f64()
        .expect("PX targeting requires screenshot_height");
    let scale_x = screenshot_w / window_w;
    let scale_y = screenshot_h / window_h;
    let x = (target["x"].as_f64().unwrap_or(0.0) + target_w / 2.0 - window_x) * scale_x;
    let y = (target["y"].as_f64().unwrap_or(0.0) + target_h / 2.0 - window_y) * scale_y;
    let width = target_w * scale_x;
    let height = target_h * scale_y;
    let x = x - width / 2.0;
    let y = y - height / 2.0;
    assert!(
        x >= 0.0 && x + width <= screenshot_w && y >= 0.0 && y + height <= screenshot_h,
        "WPF PX target frame ({x:.1}, {y:.1}, {width:.1}, {height:.1}) is outside the capture ({screenshot_w:.1}x{screenshot_h:.1})"
    );
    (x, y, width, height)
}

// 【補足】アプリが書き出す状態 JSON（fixture state）の state[id].text が expected になるまで、
// 最大 3 秒 50ms 間隔で待つ。ファイルが書きかけで JSON として壊れている瞬間もありうるので、
// 読み込み・パースの失敗は無視して再試行する。
fn wait_for_fixture_file_text(path: &std::path::Path, id: &str, expected: &str) {
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        if let Ok(body) = std::fs::read(path) {
            if let Ok(state) = serde_json::from_slice::<serde_json::Value>(&body) {
                if state[id]["text"].as_str() == Some(expected) {
                    return;
                }
            }
        }
        assert!(
            Instant::now() < deadline,
            "WPF fixture state {id:?} did not reach {expected:?}: {}",
            std::fs::read_to_string(path).unwrap_or_else(|_| "<missing>".to_owned())
        );
        std::thread::sleep(Duration::from_millis(50));
    }
}

// ── tests ────────────────────────────────────────────────────────────────────
// テスト

// 【補足】スモークテスト。AX ツリーに主要ボタンの AutomationId、マーカー文字列、初期状態
// （counter=0, accel_fired=0）、ネイティブ Win32 の子ボタンが含まれることを確認する。
#[test]
#[ignore]
fn harness_wpf_smoke() {
    run_case(
        native_readonly_case(
            "wpf",
            "ax_tree",
            Targeting::Ax,
            DriverRoute::AxRead,
            vec![OracleKind::AxState],
        ),
        |pid, wid, driver| {
            let snap = snapshot(driver, pid, wid);
            assert!(!snap.is_error(), "WPF AX snapshot failed: {}", snap.text());
            let text = snap.text();
            for aid in [
                "btn-increment",
                "btn-reset",
                "btn-open-msgbox",
                "btn-save",
                "btn-cancel",
                "btn-open-owned",
                "btn-open-layered",
                "btn-exit",
            ] {
                assert!(
                    ax::has_id(text, aid),
                    "missing AutomationId {aid} in WPF UIA snapshot"
                );
            }
            for marker in ["HARNESS_TEXT_MARKER_v1", "counter=0", "accel_fired=0"] {
                assert!(text.contains(marker), "missing WPF AX marker {marker}");
            }
            assert!(
                text.contains("\"Native Win32 Child\""),
                "native HWND child button not in snapshot"
            );
            Observation::delivered(vec![OracleKind::AxState], Evidence::default())
        },
    );
}

// 【補足】get_window_state の query 引数（要素を絞り込む検索語）の検証。
// 絞り込み後の件数 returned_element_count が全体 total_element_count より少なく、elements 配列の長さと一致し、
// 絞り込んだ要素からも element_token が取れることを確認する。巨大な UI ツリーをそのまま LLM に渡すと
// トークンを大量に消費するため、必要な要素だけ返す機能が正しく働くことが重要。
#[test]
#[ignore]
fn harness_wpf_query_projects_structured_elements() {
    run_case(
        native_readonly_case(
            "wpf",
            "query_projection",
            Targeting::Ax,
            DriverRoute::AxRead,
            vec![OracleKind::AxState],
        ),
        |pid, wid, driver| {
            let response = driver.call(
                "get_window_state",
                serde_json::json!({
                    "pid": pid as i64,
                    "window_id": wid,
                    "query": "btn-increment",
                    "include_screenshot": false
                }),
            );
            assert!(
                !response.is_error(),
                "query snapshot failed: {}",
                response.text()
            );
            let total = response.structured()["total_element_count"]
                .as_u64()
                .expect("total_element_count");
            let returned = response.structured()["returned_element_count"]
                .as_u64()
                .expect("returned_element_count");
            let elements = response.structured()["elements"]
                .as_array()
                .expect("projected elements");
            assert_eq!(returned as usize, elements.len());
            assert!(
                returned < total,
                "query did not compact {returned}/{total} elements"
            );
            let _ = element_token_by_id(&response, "btn-increment");
            Observation::delivered(vec![OracleKind::AxState], Evidence::default())
        },
    );
}

// 【補足】古くなった element_token が拒否されることの検証。
// 1. 1 回目のスナップショットから btn-increment のトークンを取る → 2. もう一度スナップショットを取る（世代が進む）
// → 3. 古いトークンで click すると stale_element_token で拒否される → 4. カウンターが 0 のまま（実際に押されていない）。
// 画面が変わった後の古い参照で別の要素を押してしまう事故を防ぐ「安全側に倒す（fail closed）」設計の確認。
#[test]
#[ignore]
fn harness_wpf_stale_element_token_fails_closed() {
    run_case(
        native_readonly_case(
            "wpf",
            "stale_element_token",
            Targeting::Ax,
            DriverRoute::AxRead,
            vec![OracleKind::AxState],
        ),
        |pid, wid, driver| {
            let first = snapshot(driver, pid, wid);
            let token = element_token_by_id(&first, "btn-increment");
            let _newer = snapshot(driver, pid, wid);
            let refused = driver.call(
                "click",
                serde_json::json!({"pid": pid as i64, "element_token": token}),
            );
            assert!(
                refused.is_error(),
                "stale token was accepted: {}",
                refused.text()
            );
            assert_eq!(
                refused.structured()["refusal"]["code"].as_str(),
                Some("stale_element_token")
            );
            assert!(snapshot(driver, pid, wid).tree_text().contains("counter=0"));
            Observation::delivered(vec![OracleKind::AxState], Evidence::default())
        },
    );
}

// ── shared driver session helper ─────────────────────────────────────────────
// 共通のドライバーセッション補助関数

/// Spin up a fresh cua-driver + harness pair, run the closure, then tear
/// everything down (the harness app is reaped with the driver via the Job
/// Object). Returns whatever the closure returns. The closure receives the
/// harness pid, a pre-resolved main window_id, and the driver.
///
/// cua-driver とハーネスを新しく起動し、クロージャーを実行してからすべて終了する。
/// ジョブオブジェクトを通じてハーネスもドライバーとともに終了する。クロージャーには
/// ハーネスの PID、解決済みのメイン window_id、ドライバーを渡し、その結果をそのまま返す。
fn with_named_session<F, R>(label: &str, f: F) -> Option<R>
where
    F: FnOnce(u32, u64, &mut McpDriver) -> R,
{
    let mut driver = McpDriver::spawn_named(label)?;
    let pid = launch_harness(&mut driver)?;
    let (wid, _) = driver
        .find_window(pid as i64, "CuaTestHarness WPF")
        .expect("main window");
    Some(f(pid, wid, &mut driver))
}

// 【補足】ケース実行の共通入口。execute_case（宣言の書き出し・パニック捕捉・合否判定）の中で
// with_named_session によりドライバーとアプリを起動して本体を呼ぶ。
// 録画開始はここでは読み取り専用ケース（Delivery::NotApplicable）だけ。前面・背面ケースは
// 本体や observe_background の中で、準備が整ってから録画を始める（準備中の画面を証跡に混ぜないため）。
fn run_case(case: CaseSpec, test: impl FnOnce(u32, u64, &mut McpDriver) -> Observation) {
    let cell_id = case.cell_id.clone();
    let delivery = case.delivery;
    execute_case(case, |evidence| {
        with_named_session(&cell_id, |pid, wid, driver| {
            *evidence = recording_evidence(driver.recording_dir());
            if delivery == Delivery::NotApplicable {
                driver.start_behavior_recording();
            }
            test(pid, wid, driver)
        })
        .expect("required WPF session did not start")
    });
}

// 【補足】前面配信（delivery_mode="foreground"）ケース用ラッパー。native_foreground_case の判定項目
// （FixtureState）に extra_oracles を追加・重複除去して宣言する。本体は合格した判定項目のリストを返し、
// ここで FixtureState を足して「配信成功」の Observation にする。
fn run_foreground_case(
    action: &str,
    targeting: Targeting,
    route: DriverRoute,
    extra_oracles: Vec<OracleKind>,
    test: impl FnOnce(u32, u64, &mut McpDriver) -> Vec<OracleKind>,
) {
    let mut case = native_foreground_case("wpf", action, targeting, route);
    case.oracles.extend(extra_oracles);
    case.oracles.sort();
    case.oracles.dedup();
    run_case(case, |pid, wid, driver| {
        let mut passed = test(pid, wid, driver);
        passed.push(OracleKind::FixtureState);
        Observation::delivered(passed, Evidence::default())
    });
}

// 【補足】背面配信ケース用ラッパー（要素指定 Ax のみ）。run_with_background_oracles で
// sentinel を前面に置いた状態で本体を実行し、ユーザー画面を乱していないかを同時に判定する。
fn run_background_case(
    action: &str,
    route: DriverRoute,
    test: impl FnOnce(u32, u64, &mut McpDriver),
) {
    run_case(
        native_background_case("wpf", action, Targeting::Ax, route),
        |pid, wid, driver| {
            let (_, passed) = run_with_background_oracles(
                driver,
                TargetWindow {
                    pid,
                    native_id: wid,
                },
                |driver| test(pid, wid, driver),
            )
            .unwrap_or_else(|error| panic!("background desktop contract failed: {error}"));
            Observation::delivered_with_fixture_state(passed)
        },
    );
}

// 【補足】run_background_case と似ているが、本体の戻り値（ツール応答など）をテスト側で受け取りたい場合に使う版。
// 1. sentinel（前面監視ウィンドウ）を起動 → 2. 対象ウィンドウが sentinel の背後に隠れていることを確認 →
// 3. 録画開始 → 4. action を実行しつつフォーカス・Z 順序・カーソル・入力漏れを観測 →
// 5. 4 つの判定項目がすべて合格リストにあることを確認して (action の戻り値, 合格リスト) を返す。
fn observe_background<R>(
    driver: &mut McpDriver,
    pid: u32,
    wid: u64,
    action: impl FnOnce(&mut McpDriver) -> R,
) -> (R, Vec<OracleKind>) {
    let sentinel = ForegroundSentinel::launch(driver);
    sentinel
        .assert_background_posture(TargetWindow {
            pid,
            native_id: wid,
        })
        .expect("establish WPF background posture before recording");
    driver.start_behavior_recording();
    let (result, passed) = sentinel
        .observe_background(
            TargetWindow {
                pid,
                native_id: wid,
            },
            || action(driver),
        )
        .unwrap_or_else(|error| panic!("background desktop contract failed: {error}"));
    for required in [
        OracleKind::Focus,
        OracleKind::ZOrder,
        OracleKind::Cursor,
        OracleKind::NoLeakedInput,
    ] {
        assert!(
            passed.contains(&required),
            "background observer omitted required {required:?} oracle"
        );
    }
    (result, passed)
}

// 【補足】Ax 指定の背面配信セルを作る。native_background_case とほぼ同じだが、cell_id を
// "windows-wpf-<action>-ax-background" に固定している（下のテストで spawn_named に同じ名前を渡して録画名を揃えるため）。
fn background_case(action: &str, route: DriverRoute) -> CaseSpec {
    CaseSpec::delivered(
        format!("windows-wpf-{action}-ax-background").replace('_', "-"),
        "wpf",
        "wpf",
        action,
        Targeting::Ax,
        Delivery::Background,
        Scope::Window,
        route,
        vec![
            OracleKind::FixtureState,
            OracleKind::Focus,
            OracleKind::ZOrder,
            OracleKind::Cursor,
            OracleKind::NoLeakedInput,
        ],
    )
}

// 【補足】testkit の Observation::delivered_with_fixture_state と同じ処理のローカル版
// （合格リストに FixtureState を足し、並べ替えて重複を除き、「配信成功」とする）。
fn delivered_with_fixture_state(mut passed: Vec<OracleKind>) -> Observation {
    passed.push(OracleKind::FixtureState);
    passed.sort();
    passed.dedup();
    Observation::delivered(passed, Evidence::default())
}

// 【補足】最も基本的な背面クリック。btn-increment を UIA Invoke（DriverRoute::UiaInvoke）で背面のまま押し、
// カウンター表示が counter=1 に進むこと、およびユーザー画面を乱していないことを確認する。
#[test]
#[ignore]
fn harness_wpf_counter_invoke() {
    execute_case(
        background_case("left_click", DriverRoute::UiaInvoke),
        |evidence| {
            let mut driver = McpDriver::spawn_named("windows-wpf-left-click-ax-background")
                .expect("required source-built driver did not start");
            *evidence = recording_evidence(driver.recording_dir());
            let pid = launch_harness(&mut driver).expect("required WPF harness did not launch");
            let (wid, _) = driver
                .find_window(pid as i64, "CuaTestHarness WPF")
                .expect("main window");
            let pre = snapshot(&mut driver, pid, wid);
            let idx = ax::element_index_by_id(pre.text(), "btn-increment")
                .expect("btn-increment not in pre-snapshot");
            let (click, passed) = observe_background(&mut driver, pid, wid, |driver| {
                driver.call(
                    "click",
                    serde_json::json!({
                        "pid": pid as i64, "window_id": wid, "element_index": idx,
                        "snapshot_id": pre.snapshot_id(),
                        "delivery_mode": "background"
                    }),
                )
            });
            assert!(!click.is_error(), "counter click failed: {}", click.text());
            std::thread::sleep(Duration::from_millis(300));
            let post = snapshot(&mut driver, pid, wid);
            assert!(
                post.text().contains("counter=1"),
                "counter label did not advance after click: {}",
                post.text().chars().take(400).collect::<String>()
            );
            delivered_with_fixture_state(passed)
        },
    );
}

// 【補足】最小化されたウィンドウの要素を背面クリックしようとしたとき、ドライバーが
// window_minimized で「正直に拒否」し、しかも副作用が一切無いことを確認する。手順:
// 1. 状態 JSON 付きでアプリを起動し、counter=0 を確認、要素番号を取得しておく。
// 2. sentinel を起動してから Win32 の ShowWindow(SW_MINIMIZE) で対象を最小化する。
// 3. observe_desktop（デスクトップ全体の安定性を観測）の中で背面クリックを送る。
// 4. 応答が status=refused / code=window_minimized であること、ウィンドウが最小化のまま（勝手に復元していない）、
//    カウンターも 0 のまま（実は押していた、ではない）であることを確認する。
// 最小化ウィンドウを操作するには復元が必要でユーザーの画面を乱すため、黙って復元せずに拒否するのが仕様。
#[test]
#[ignore]
fn harness_wpf_minimized_element_click_refuses_without_side_effects() {
    let case = CaseSpec::delivered(
        "windows-wpf-minimized-element-click-refusal",
        "wpf",
        "wpf",
        "left_click",
        Targeting::Ax,
        Delivery::Background,
        Scope::Window,
        DriverRoute::Composite,
        vec![
            OracleKind::FixtureState,
            OracleKind::Focus,
            OracleKind::ZOrder,
            OracleKind::Cursor,
            OracleKind::NoLeakedInput,
            OracleKind::Protocol,
        ],
    )
    .expecting_refusal(vec![RefusalCode::WindowMinimized]);

    execute_case(case, |evidence| {
        let mut driver = McpDriver::spawn_named("windows-wpf-minimized-element-click-refusal")
            .expect("required source-built driver did not start");
        *evidence = recording_evidence(driver.recording_dir());
        let state_dir = tempfile::tempdir().expect("create WPF fixture state directory");
        let state_path = state_dir.path().join("state.json");
        let pid = launch_harness_with_state_file(&mut driver, Some(&state_path))
            .expect("required WPF harness did not launch");
        let (wid, _) = driver
            .find_window(pid as i64, "CuaTestHarness WPF")
            .expect("main window");
        wait_for_fixture_file_text(&state_path, "lbl-counter", "counter=0");
        let ready = snapshot(&mut driver, pid, wid);
        let idx = ax::element_index_by_id(ready.text(), "btn-increment")
            .expect("btn-increment not in pre-minimize snapshot");

        let sentinel = ForegroundSentinel::launch(&mut driver);
        let hwnd = HWND(wid as *mut _);
        let _ = unsafe { ShowWindow(hwnd, SW_MINIMIZE) };
        let deadline = Instant::now() + Duration::from_secs(2);
        while !unsafe { IsIconic(hwnd) }.as_bool() {
            assert!(Instant::now() < deadline, "WPF target did not minimize");
            std::thread::sleep(Duration::from_millis(25));
        }
        driver.start_behavior_recording();

        let (response, mut passed) = sentinel
            .observe_desktop(|| {
                driver.call(
                    "click",
                    serde_json::json!({
                        "pid": pid as i64,
                        "window_id": wid,
                        "element_index": idx,
                        "snapshot_id": ready.snapshot_id(),
                        "delivery_mode": "background"
                    }),
                )
            })
            .unwrap_or_else(|error| panic!("minimized refusal leaked desktop state: {error}"));
        assert!(
            response.is_error(),
            "minimized click reported success: {}",
            response.text()
        );
        assert_eq!(response.structured()["status"], "refused");
        assert_eq!(response.structured()["refusal"]["code"], "window_minimized");
        assert!(
            unsafe { IsIconic(hwnd) }.as_bool(),
            "refused click restored or otherwise changed the minimized target"
        );
        std::thread::sleep(Duration::from_millis(300));
        wait_for_fixture_file_text(&state_path, "lbl-counter", "counter=0");

        passed.extend([OracleKind::FixtureState, OracleKind::Protocol]);
        passed.sort();
        passed.dedup();
        Observation::refused(
            RefusalCode::WindowMinimized,
            passed,
            response.text(),
            Evidence::default(),
        )
    });
}

// 【補足】ピクセル座標指定（Targeting::Px）の背面クリック。LLM がスクリーンショットを見て座標でクリックする状況を再現する。
// 1. 要素 border-click-target のスクリーンショット上の中心座標を pixel_center で計算する。
// 2. まず前面クリック（geometry probe）で同じ座標を押し、clicks=1 になることを確認する。
//    これで「座標計算自体は正しい」ことを先に保証し、後の背面クリックの失敗原因を座標ずれと切り分ける。
// 3. 同じ座標で背面クリックし、action_route が accessibility（座標から UIA 要素を特定して操作した）であること、
//    clicks=2 と last_action=left_click が状態 JSON に反映されることを確認する。
#[test]
#[ignore]
fn harness_wpf_left_click_px_background() {
    let case = native_background_case("wpf", "left_click", Targeting::Px, DriverRoute::UiaInvoke);
    execute_case(case, |evidence| {
        let mut driver = McpDriver::spawn_named("windows-wpf-left-click-px-background")
            .expect("required source-built driver did not start");
        *evidence = recording_evidence(driver.recording_dir());
        let state_dir = tempfile::tempdir().expect("create WPF fixture state directory");
        let state_path = state_dir.path().join("state.json");
        let pid = launch_harness_with_state_file(&mut driver, Some(&state_path))
            .expect("required WPF harness did not launch");
        let (wid, _) = driver
            .find_window(pid as i64, "CuaTestHarness WPF")
            .expect("main window");
        wait_for_fixture_file_text(&state_path, "lbl-click-count", "clicks=0");

        let bounds = window_bounds(&mut driver, pid, wid);
        let ready_state = snapshot(&mut driver, pid, wid);
        let (x, y) = pixel_center(&ready_state, "border-click-target", bounds);
        let geometry_probe = driver.call(
            "click",
            serde_json::json!({
                "pid": pid as i64,
                "window_id": wid,
                "x": x,
                "y": y,
                "delivery_mode": "foreground"
            }),
        );
        assert!(
            !geometry_probe.is_error(),
            "WPF foreground PX geometry probe failed: {}",
            geometry_probe.text()
        );
        wait_for_fixture_file_text(&state_path, "lbl-click-count", "clicks=1");

        let (click, passed) = observe_background(&mut driver, pid, wid, |driver| {
            driver.call(
                "click",
                serde_json::json!({
                    "pid": pid as i64,
                    "window_id": wid,
                    "x": x,
                    "y": y,
                    "delivery_mode": "background"
                }),
            )
        });
        assert!(
            !click.is_error(),
            "WPF PX background click failed: {}",
            click.text()
        );
        assert_eq!(
            click.action_route(),
            Some("accessibility"),
            "WPF PX background click used an unexpected driver route: {}",
            click.text()
        );
        wait_for_fixture_file_text(&state_path, "lbl-click-count", "clicks=2");
        wait_for_fixture_file_text(&state_path, "lbl-last-action", "last_action=left_click");
        delivered_with_fixture_state(passed)
    });
}

// 【補足】前面配信の type_text。txt-input に "harness-typed" を入力し、ミラー表示に反映されることと、
// 起動時にフォーカスを持っていた別の入力欄（おとり）に文字が漏れていないことを確認する。
// DriverRoute::WindowsSendInput は、ウィンドウを前面にして OS の SendInput（実際のキー入力の合成）で送る経路。
#[test]
#[ignore]
fn harness_wpf_type_text() {
    run_foreground_case(
        "type_text",
        Targeting::Ax,
        DriverRoute::WindowsSendInput,
        Vec::new(),
        |pid, wid, driver| {
            let snap = snapshot(driver, pid, wid);
            let idx = ax::element_index_by_id(snap.text(), "txt-input")
                .expect("txt-input not in snapshot");
            driver.start_behavior_recording();

            // The fixture deliberately starts with txt-deferred-input focused.
            // A single indexed type_text call must atomically activate the WPF
            // window, focus txt-input, confirm that focus, and only then inject.
            // フィクスチャーは意図的に txt-deferred-input にフォーカスを置いて起動する。インデックスを
            // 指定した 1 回の type_text 呼び出しで WPF ウィンドウをアクティブにし、txt-input に
            // フォーカスを移して確認し、それから入力するまでを一つの操作として行う必要がある。
            let resp = driver.call(
                "type_text",
                serde_json::json!({
                    "pid": pid as i64,
                    "window_id": wid,
                    "element_index": idx,
                    "snapshot_id": snap.snapshot_id(),
                    "text": "harness-typed",
                    "delivery_mode": "foreground"
                }),
            );
            println!("type_text: {}", resp.text());
            assert!(!resp.is_error(), "type_text failed: {}", resp.text());
            std::thread::sleep(Duration::from_millis(700));

            let post = snapshot(driver, pid, wid);
            let text = post.text();
            let mirror_lines: Vec<&str> = text
                .lines()
                .filter(|l| l.contains("mirror=") || l.contains("txt-input"))
                .collect();
            assert!(
                text.contains("mirror=harness-typed"),
                "TextBox mirror did not reflect typed text. Mirror/input lines: {:?}",
                mirror_lines
            );
            // 【補足】おとり（decoy）の検証。起動時にフォーカスがあった txt-deferred-input に文字が入っていないこと、
            // つまりフォーカスを移しきる前に入力してしまう（入力が別の欄に漏れる）不具合が無いことを確認する。
            let decoy_idx = ax::element_index_by_id(text, "txt-deferred-input")
                .expect("txt-deferred-input not in post-action snapshot");
            let decoy = post.structured()["elements"]
                .as_array()
                .and_then(|elements| {
                    elements
                        .iter()
                        .find(|element| element["element_index"].as_u64() == Some(decoy_idx))
                })
                .expect("txt-deferred-input missing from structured elements");
            assert!(
                decoy["value"].as_str().unwrap_or_default().is_empty(),
                "foreground type_text leaked into the pre-focused decoy: {decoy}"
            );
            println!("✅ harness_wpf_type_text: TextBox mirror advanced to 'harness-typed'");
            Vec::new()
        },
    );
}

// 【補足】set_value（UIA ValuePattern で値を直接書き込む）を背面で実行し、TextBox のミラー表示が
// via-uia-setvalue に変わることを確認する。キー入力を合成しないので、背面でも確実に届く経路。
#[test]
#[ignore]
fn harness_wpf_set_value() {
    execute_case(
        background_case("set_value", DriverRoute::UiaValue),
        |evidence| {
            with_named_session("windows-wpf-set-value-ax-background", |pid, wid, driver| {
                *evidence = recording_evidence(driver.recording_dir());
                let snap = snapshot(driver, pid, wid);
                let idx = ax::element_index_by_id(snap.text(), "txt-input")
                    .expect("txt-input not in snapshot");
                let (response, passed) = observe_background(driver, pid, wid, |driver| {
                    driver.call(
                        "set_value",
                        serde_json::json!({
                            "pid": pid as i64, "window_id": wid, "element_index": idx,
                            "snapshot_id": snap.snapshot_id(),
                            "value": "via-uia-setvalue"
                        }),
                    )
                });
                assert!(
                    !response.is_error(),
                    "set_value failed: {}",
                    response.text()
                );
                std::thread::sleep(Duration::from_millis(400));
                let post = snapshot(driver, pid, wid);
                assert!(
                    post.text().contains("mirror=via-uia-setvalue"),
                    "set_value did not update TextBox: {}",
                    post.text().chars().take(500).collect::<String>()
                );
                delivered_with_fixture_state(passed)
            })
            .expect("required WPF session did not start")
        },
    );
}

// 【補足】「書き込みの反映が遅れる（deferred）」入力欄への背面 type_text の扱いを検証する。
// txt-deferred-input はアプリが値を少し遅れて公開する作りになっており、ドライバーは書き込み直後に読み戻しても確認できない。
// その場合の正しい応答は:
//   - action_effect = "unverifiable"（成功とも失敗とも断定しない）、action_route = "accessibility"
//   - escalation（「前面で再試行せよ」等の提案）を含めない。すぐ再試行すると二重入力になるため。
// 少し待って新しいスナップショットを取ると deferred_mirror=deferred-once（ちょうど 1 回だけ書かれた）になっていることを確認する。
// テスト名のとおり、「再試行する前に新しいスナップショットで状態を確かめるべき」というエージェント向けの契約の確認。
#[test]
#[ignore]
fn harness_wpf_deferred_type_text_requires_fresh_snapshot_before_retry() {
    execute_case(
        background_case("deferred-type-text", DriverRoute::UiaValue),
        |evidence| {
            with_named_session(
                "windows-wpf-deferred-type-text-ax-background",
                |pid, wid, driver| {
                    *evidence = recording_evidence(driver.recording_dir());
                    let snap = snapshot(driver, pid, wid);
                    let idx = ax::element_index_by_id(snap.text(), "txt-deferred-input")
                        .expect("txt-deferred-input not in snapshot");
                    let (response, passed) = observe_background(driver, pid, wid, |driver| {
                        driver.call(
                            "type_text",
                            serde_json::json!({
                                "pid": pid as i64,
                                "window_id": wid,
                                "element_index": idx,
                                "snapshot_id": snap.snapshot_id(),
                                "text": "deferred-once",
                                "delivery_mode": "background"
                            }),
                        )
                    });
                    assert!(
                        !response.is_error(),
                        "type_text failed: {}",
                        response.text()
                    );
                    assert_eq!(response.action_effect(), Some("unverifiable"));
                    assert_eq!(response.action_route(), Some("accessibility"));
                    assert!(
                        response.structured().get("escalation").is_none(),
                        "deferred publication must not recommend an immediate retry: {}",
                        response.structured()
                    );

                    std::thread::sleep(Duration::from_millis(700));
                    let post = snapshot(driver, pid, wid);
                    assert!(
                        post.text().contains("deferred_mirror=deferred-once"),
                        "fresh snapshot did not observe exactly one deferred write: {}",
                        post.text().chars().take(700).collect::<String>()
                    );
                    delivered_with_fixture_state(passed)
                },
            )
            .expect("required WPF session did not start")
        },
    );
}

// In test-batch mode (many harnesses launched/killed in sequence) the WPF
// window's input pump occasionally misses background PostMessage events —
// reproducibly passes in isolation, intermittently fails in batch.
// `bring_to_front` pays the foreground swap once so the click test
// exercises the click-event-handling path itself, not the
// background-delivery path (which the counter_invoke test already
// covers via UIA Invoke).
//
// 日本語
// テストを連続実行するモード（多数のハーネスを順に起動・終了する）では、WPF ウィンドウの入力処理が
// 背面から PostMessage で送ったイベントを取りこぼすことがある。単独なら再現性よく通るが、一括実行では時々失敗する。
// そこで `bring_to_front` で一度だけ前面への切り替えを済ませ、クリックのテストが背面配信の経路ではなく
// クリックイベントの処理経路そのものを検証するようにする（背面配信は counter_invoke テストが UIA Invoke で検証済み）。
// 【補足】前面に出した後に録画を開始するので、前面切り替えの動きは証跡の録画に入らない。
fn focus_harness(driver: &mut McpDriver, pid: u32, wid: u64) {
    let _ = driver.call(
        "bring_to_front",
        serde_json::json!({
            "pid": pid as i64, "window_id": wid
        }),
    );
    std::thread::sleep(Duration::from_millis(300));
    driver.start_behavior_recording();
}

// 【補足】前面配信の右クリック。border-click-target を右クリックし、アプリの last_action=right_click で確認する。
#[test]
#[ignore]
fn harness_wpf_right_click() {
    run_foreground_case(
        "right_click",
        Targeting::Ax,
        DriverRoute::WindowsSendInput,
        Vec::new(),
        |pid, wid, driver| {
            focus_harness(driver, pid, wid);
            let snap = snapshot(driver, pid, wid);
            let idx = ax::element_index_by_id(snap.text(), "border-click-target")
                .expect("border-click-target not in snapshot");
            // Same delivery_mode:foreground rationale as type_text — PostMessage
            // WM_RBUTTONDOWN doesn't always reach WPF's MouseRightButtonDown
            // routed-event chain (intermittent in batch runs).
            // type_text と同じ理由で delivery_mode:foreground を使う。
            // テストの一括実行時には、PostMessage の WM_RBUTTONDOWN が WPF の
            // MouseRightButtonDown のルーティングイベントに届かない場合がある。
            let resp = driver.call(
                "right_click",
                serde_json::json!({
                    "pid": pid as i64, "window_id": wid, "element_index": idx,
                    "snapshot_id": snap.snapshot_id(),
                    "delivery_mode": "foreground"
                }),
            );
            println!("right_click: {}", resp.text());
            std::thread::sleep(Duration::from_millis(400));

            let post = snapshot(driver, pid, wid);
            let text = post.text();
            let action_lines: Vec<&str> = text
                .lines()
                .filter(|l| l.contains("last_action=") || l.contains("clicks="))
                .collect();
            assert!(
                text.contains("last_action=right_click"),
                "right_click handler did not fire. Action/click lines: {:?}",
                action_lines
            );
            println!("✅ harness_wpf_right_click: last_action=right_click");
            Vec::new()
        },
    );
}

// 【補足】前面配信のダブルクリック。2 回目のクリックがダブルクリックとして認識され、last_action=double_click になることを確認する。
#[test]
#[ignore]
fn harness_wpf_double_click() {
    run_foreground_case(
        "double_click",
        Targeting::Ax,
        DriverRoute::WindowsSendInput,
        Vec::new(),
        |pid, wid, driver| {
            focus_harness(driver, pid, wid);
            let snap = snapshot(driver, pid, wid);
            let idx = ax::element_index_by_id(snap.text(), "border-click-target")
                .expect("border-click-target not in snapshot");
            // delivery_mode:foreground for the same reason as right_click —
            // PostMessage WM_LBUTTONDOWN ×2 doesn't always reach WPF's
            // MouseDoubleClick / ClickCount=2 path under test-batch load.
            // right_click と同じ理由で delivery_mode:foreground を使う。一括実行時の
            // 負荷のもとでは、PostMessage で WM_LBUTTONDOWN を 2 回送っても、
            // WPF の MouseDoubleClick または ClickCount=2 の経路に届かないことがある。
            let resp = driver.call(
                "double_click",
                serde_json::json!({
                    "pid": pid as i64, "window_id": wid, "element_index": idx,
                    "snapshot_id": snap.snapshot_id(),
                    "delivery_mode": "foreground"
                }),
            );
            println!("double_click: {}", resp.text());
            std::thread::sleep(Duration::from_millis(400));

            let post = snapshot(driver, pid, wid);
            let text = post.text();
            let action_lines: Vec<&str> = text
                .lines()
                .filter(|l| l.contains("last_action=") || l.contains("clicks="))
                .collect();
            assert!(
                text.contains("last_action=double_click"),
                "double_click handler did not register a 2nd click. \
             Action/click lines: {:?}",
                action_lines
            );
            println!("✅ harness_wpf_double_click: last_action=double_click");
            Vec::new()
        },
    );
}

// 【補足】背面での F5 キー（アプリのショートカット＝アクセラレーター）送信は拒否されるべき、という検証。
// expecting_refusal で「BackgroundUnavailable での拒否が正解」と宣言し、応答がエラーで構造化コードを持つこと、
// アクセラレーターが発火していない（accel_fired=0 のまま）ことを確認する。
// 「送ったけど届いたか分からない成功」を返すと、エージェントは成功したと誤解して次へ進んでしまうため。
#[test]
#[ignore]
fn harness_wpf_press_key_accelerator() {
    // WPF's InputManager ignores posted key messages while another native
    // window owns foreground, even for an unmodified F5 binding. The driver
    // must refuse before posting instead of returning an unverifiable success.
    // ほかのネイティブウィンドウが最前面にある場合、WPF の InputManager は
    // 投稿されたキーイベントを無視する。修飾キーを使わない F5 のバインドも同様。
    // ドライバーは検証不能な成功を返すことなく、送る前に操作を拒否する必要がある。
    execute_case(
        background_case("keyboard", DriverRoute::PostMessage)
            .expecting_refusal(vec![RefusalCode::BackgroundUnavailable]),
        |evidence| {
            with_named_session("windows-wpf-keyboard-ax-background", |pid, wid, driver| {
                *evidence = recording_evidence(driver.recording_dir());
                let (response, mut passed) = observe_background(driver, pid, wid, |driver| {
                    driver.call(
                        "press_key",
                        serde_json::json!({
                            "pid": pid as i64, "window_id": wid, "key": "f5",
                            "delivery_mode": "background"
                        }),
                    )
                });
                assert!(
                    response.is_error(),
                    "WPF background press_key unexpectedly reported delivery: {}",
                    response.text()
                );
                let code = response.structured()["code"]
                    .as_str()
                    .and_then(RefusalCode::from_driver_code)
                    .expect("WPF background key refusal needs a structured code");
                let post = snapshot(driver, pid, wid);
                assert!(
                    post.text().contains("accel_fired=0"),
                    "refused WPF key mutated fixture state: {}",
                    post.text().chars().take(500).collect::<String>()
                );
                passed.push(OracleKind::FixtureState);
                Observation::refused(code, passed, response.text(), Evidence::default())
            })
            .expect("required WPF session did not start")
        },
    );
}

// 【補足】前面配信での修飾キー付きショートカット（Ctrl+Shift+H）。前面なら正しく届き、accel_fired=1 になることを確認する。
// 上の背面拒否テストと対になり、「前面では届く、背面では正直に拒否する」の両面を押さえている。
#[test]
#[ignore]
fn harness_wpf_press_key_letter_accelerator() {
    run_foreground_case(
        "press_key",
        Targeting::Ax,
        DriverRoute::WindowsSendInput,
        Vec::new(),
        |pid, wid, driver| {
            focus_harness(driver, pid, wid);
            let response = driver.call(
                "press_key",
                serde_json::json!({
                    "pid": pid as i64,
                    "window_id": wid,
                    "key": "h",
                    "modifiers": ["ctrl", "shift"],
                    "delivery_mode": "foreground"
                }),
            );
            assert!(
                !response.is_error(),
                "WPF foreground letter press_key failed: {}",
                response.text()
            );
            std::thread::sleep(Duration::from_millis(300));
            let post = snapshot(driver, pid, wid);
            assert!(
                post.text().contains("accel_fired=1"),
                "WPF letter press_key did not fire Ctrl+Shift+H: {}",
                snapshot_lines_containing(post.text(), &["accel_fired"])
            );
            Vec::new()
        },
    );
}

// 【補足】背面スクロール。初期値 scroll_offset=0 を確認 → ScrollViewer 内を前面クリックしてスクロール対象を決める →
// 背面で 5 行下へスクロール → scroll_offset が 0 以外に進んだことを確認する。
// 準備のクリックは observe_background の外で行うので、背面配信の判定（フォーカス等）には含まれない。
#[test]
#[ignore]
fn harness_wpf_scroll() {
    execute_case(
        background_case("scroll", DriverRoute::UiaScroll),
        |evidence| {
            with_named_session("windows-wpf-scroll-ax-background", |pid, wid, driver| {
                *evidence = recording_evidence(driver.recording_dir());
                // Pre-snapshot to populate the cache + read initial offset.
                // 最初にスナップショットを取得してキャッシュを用意し、初期オフセットを読み取る。
                let pre = snapshot(driver, pid, wid);
                let pre_text = pre.text();
                assert!(
                    pre_text.contains("scroll_offset=0"),
                    "expected initial scroll_offset=0, got: {}",
                    pre_text
                        .lines()
                        .filter(|l| l.contains("scroll_offset"))
                        .collect::<Vec<_>>()
                        .join(" / ")
                );

                // Click into the ScrollViewer so it gets focus / its descendants
                // become the WM_VSCROLL target.
                // ScrollViewer 内をクリックしてフォーカスを当て、
                // 子孫要素が WM_VSCROLL の対象になるようにする。
                let idx = ax::element_index_by_id(pre.text(), "scroll-tall")
                    .expect("scroll-tall not in snapshot");
                let _ = driver.call(
                    "click",
                    serde_json::json!({
                        "pid": pid as i64,
                        "window_id": wid,
                        "element_index": idx,
                        "snapshot_id": pre.snapshot_id(),
                        "delivery_mode": "foreground"
                    }),
                );
                std::thread::sleep(Duration::from_millis(200));

                // Scroll down 5 lines. Keep this on the default background rung: the
                // WPF harness translates the driver's WM_VSCROLL messages into the
                // ScrollViewer movement we assert below.
                // 5 行下にスクロールする。既定のバックグラウンド経路を使い、WPF ハーネスがドライバー
                // の WM_VSCROLL メッセージを ScrollViewer の移動に変換する。その移動を下で確認する。
                let (resp, passed) = observe_background(driver, pid, wid, |driver| {
                    driver.call(
                        "scroll",
                        serde_json::json!({
                            "pid": pid as i64, "window_id": wid,
                            "direction": "down", "by": "line", "amount": 5,
                            "delivery_mode": "background"
                        }),
                    )
                });
                assert!(!resp.is_error(), "scroll failed: {}", resp.text());
                println!("scroll down: {}", resp.text());
                std::thread::sleep(Duration::from_millis(400));

                let post = snapshot(driver, pid, wid);
                let text = post.text();
                let advanced = text
                    .lines()
                    .any(|l| l.contains("scroll_offset=") && !l.contains("scroll_offset=0\""));
                assert!(
                    advanced,
                    "scroll offset did not advance after WM_VSCROLL. Lines: {}",
                    text.lines()
                        .filter(|l| l.contains("scroll_offset"))
                        .collect::<Vec<_>>()
                        .join(" / ")
                );
                delivered_with_fixture_state(passed)
            })
            .expect("required WPF session did not start")
        },
    );
}

// 【補足】モーダル MessageBox の扱い。ボタンで MessageBox を開く → list_windows で同じ PID の別トップレベル
// ウィンドウ（タイトル "Harness MessageBox"）として見つかる → その UIA ツリーに OK / Cancel がある →
// Cancel を押して閉じる、までを確認する。モーダルが開くと親ウィンドウは操作を受け付けないため、
// エージェントがモーダルを見つけて閉じられないと作業が詰まってしまう。
#[test]
#[ignore]
fn harness_wpf_modal_messagebox() {
    run_foreground_case(
        "modal_messagebox",
        Targeting::Ax,
        DriverRoute::WindowsSendInput,
        vec![OracleKind::AxState],
        |pid, wid, driver| {
            focus_harness(driver, pid, wid);
            let snap = snapshot(driver, pid, wid);
            let idx = ax::element_index_by_id(snap.text(), "btn-open-msgbox")
                .expect("btn-open-msgbox not in snapshot");
            let open = driver.call(
                "click",
                serde_json::json!({
                    "pid": pid as i64, "window_id": wid, "element_index": idx,
                    "snapshot_id": snap.snapshot_id(),
                    "delivery_mode": "foreground"
                }),
            );
            assert!(!open.is_error(), "open message box failed: {}", open.text());
            std::thread::sleep(Duration::from_millis(600));

            // List windows — the modal MessageBox should be a new top-level window
            // owned by the same pid.
            // ウィンドウを列挙する。モーダルな MessageBox が
            // 同じ PID の所有する別の最上位ウィンドウとして現れるはず。
            let resp = driver.call(
                "list_windows",
                serde_json::json!({
                    "pid": pid as i64
                }),
            );
            let windows = resp.structured()["windows"]
                .as_array()
                .expect("windows array");
            let modal = windows
                .iter()
                .find(|w| {
                    w["title"]
                        .as_str()
                        .map(|t| t.contains("Harness MessageBox"))
                        .unwrap_or(false)
                })
                .expect("Harness MessageBox modal window not found");
            let modal_wid = modal["window_id"].as_u64().unwrap();
            println!("modal window_id={}", modal_wid);

            // Walk the modal's UIA tree — expect OK and Cancel buttons.
            // モーダルダイアログの UIA ツリーをたどり、OK と Cancel のボタンがあることを確認する。
            let modal_snap = driver.call(
                "get_window_state",
                serde_json::json!({
                    "pid": pid as i64, "window_id": modal_wid, "capture_mode": "ax"
                }),
            );
            let modal_text = modal_snap.text();
            assert!(
                modal_text.contains("\"OK\""),
                "MessageBox UIA tree missing OK button. Tree: {}",
                modal_text.chars().take(800).collect::<String>()
            );
            assert!(
                modal_text.contains("\"Cancel\""),
                "MessageBox UIA tree missing Cancel button"
            );

            // Dismiss by clicking Cancel in the modal.
            // モーダルダイアログ内の Cancel をクリックして閉じる。
            // 【補足】ツリーのテキスト行（例: `[3] Button "Cancel" ...`）から、角括弧内の要素番号を手で切り出して数値に変換する。
            // `?` はクロージャ内で None を即座に返す演算子で、括弧が見つからなければ None → expect で panic になる。
            let cancel_idx = modal_text
                .lines()
                .find(|l| l.contains("\"Cancel\"") && l.contains('['))
                .and_then(|l| {
                    let s = l.find('[')? + 1;
                    let e = l[s..].find(']')? + s;
                    l[s..e].trim().parse::<u64>().ok()
                })
                .expect("Cancel button element_index not parseable");
            let dismiss = driver.call(
                "click",
                serde_json::json!({
                    "pid": pid as i64, "window_id": modal_wid, "element_index": cancel_idx,
                    "snapshot_id": modal_snap.snapshot_id(),
                    "delivery_mode": "foreground"
                }),
            );
            assert!(
                !dismiss.is_error(),
                "dismiss message box failed: {}",
                dismiss.text()
            );
            std::thread::sleep(Duration::from_millis(400));
            println!("✅ harness_wpf_modal_messagebox: opened + parsed + dismissed");
            vec![OracleKind::AxState]
        },
    );
}

// 【補足】所有ウィンドウ（owned window: 親ウィンドウに所有される別のトップレベルウィンドウ）の検出。
// ボタンで所有ポップアップを開き、list_windows で同じ PID の別ウィンドウとして見つかり、その中身を UIA で読めることを確認する。
#[test]
#[ignore]
fn harness_wpf_owned_popup() {
    run_foreground_case(
        "owned_popup",
        Targeting::Ax,
        DriverRoute::WindowsSendInput,
        vec![OracleKind::AxState],
        |pid, wid, driver| {
            focus_harness(driver, pid, wid);
            let snap = snapshot(driver, pid, wid);
            let idx = ax::element_index_by_id(snap.text(), "btn-open-owned")
                .expect("btn-open-owned not in snapshot");
            let open = driver.call(
                "click",
                serde_json::json!({
                    "pid": pid as i64, "window_id": wid, "element_index": idx,
                    "snapshot_id": snap.snapshot_id(),
                    "delivery_mode": "foreground"
                }),
            );
            assert!(!open.is_error(), "open owned popup failed: {}", open.text());
            std::thread::sleep(Duration::from_millis(500));

            let resp = driver.call(
                "list_windows",
                serde_json::json!({
                    "pid": pid as i64
                }),
            );
            let windows = resp.structured()["windows"].as_array().unwrap();
            let owned = windows
                .iter()
                .find(|w| {
                    w["title"]
                        .as_str()
                        .map(|t| t.contains("Harness Owned Popup"))
                        .unwrap_or(false)
                })
                .expect("Harness Owned Popup window not found in list_windows");
            let owned_wid = owned["window_id"].as_u64().unwrap();

            let owned_snap = driver.call(
                "get_window_state",
                serde_json::json!({
                    "pid": pid as i64, "window_id": owned_wid, "capture_mode": "ax"
                }),
            );
            let owned_text = owned_snap.text();
            assert!(
                owned_text.contains("OWNED_POPUP_MARKER_v1"),
                "owned popup body marker missing. Tree: {}",
                owned_text.chars().take(600).collect::<String>()
            );
            println!("✅ harness_wpf_owned_popup: opened + parsed");
            vec![OracleKind::AxState]
        },
    );
}

// 【補足】レイヤードウィンドウ（WS_EX_LAYERED: 半透明や形状付きウィンドウ用の Win32 スタイル）の画面キャプチャー検証。
// PrintWindow API はレイヤードウィンドウを真っ黒に撮ることがあるため、ドライバーは WGC（Windows Graphics Capture）に
// 切り替える必要がある。capture_mode="vision"（画像のみ）で撮った PNG を base64 デコードし、
// RGB のいずれかが 12 を超える（ほぼ黒ではない）ピクセルが 1 つでもあれば合格とする（判定項目は Pixels）。
#[test]
#[ignore]
fn harness_wpf_layered_popup_capture() {
    run_foreground_case(
        "layered_popup_capture",
        Targeting::Ax,
        DriverRoute::Composite,
        vec![OracleKind::Pixels],
        |pid, wid, driver| {
            focus_harness(driver, pid, wid);
            let snap = snapshot(driver, pid, wid);
            let idx = ax::element_index_by_id(snap.text(), "btn-open-layered")
                .expect("btn-open-layered not in snapshot");
            let open = driver.call(
                "click",
                serde_json::json!({
                    "pid": pid as i64, "window_id": wid, "element_index": idx,
                    "snapshot_id": snap.snapshot_id(),
                    "delivery_mode": "foreground"
                }),
            );
            assert!(
                !open.is_error(),
                "open layered popup failed: {}",
                open.text()
            );
            std::thread::sleep(Duration::from_millis(600));

            let resp = driver.call(
                "list_windows",
                serde_json::json!({
                    "pid": pid as i64
                }),
            );
            let windows = resp.structured()["windows"].as_array().unwrap();
            let layered = windows
                .iter()
                .find(|w| {
                    w["title"]
                        .as_str()
                        .map(|t| t.contains("Harness Layered Popup"))
                        .unwrap_or(false)
                })
                .expect("Harness Layered Popup window not found");
            let layered_wid = layered["window_id"].as_u64().unwrap();

            // Capture-only path — assert the screenshot is not all-black, which
            // is the failure mode for PrintWindow against layered windows
            // without the WGC fallback.
            // キャプチャだけを検証する経路。スクリーンショットが全面黒に
            // なっていないことを確認する。WGC の代替経路がないときに
            // レイヤードウィンドウで PrintWindow を使うと、この不具合が起きる。
            let cap = driver.call(
                "get_window_state",
                serde_json::json!({
                    "pid": pid as i64, "window_id": layered_wid, "capture_mode": "vision"
                }),
            );
            let img_b64 = cap.raw["result"]["content"]
                .as_array()
                .and_then(|arr| {
                    arr.iter().find_map(|c| {
                        if c["type"] == "image" {
                            c["data"].as_str()
                        } else {
                            None
                        }
                    })
                })
                .expect("layered window capture returned no image");
            // Decode the PNG and look for any non-black pixel.
            // PNG をデコードして、黒以外のピクセルが一つでもあるか調べる。
            let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, img_b64)
                .expect("base64");
            let img = image::load_from_memory(&bytes).expect("png decode");
            let rgb = img.to_rgb8();
            let any_color = rgb
                .pixels()
                .any(|p| p.0[0] > 12 || p.0[1] > 12 || p.0[2] > 12);
            assert!(
            any_color,
            "layered window capture is all-black ({}x{}). PrintWindow likely needs WGC fallback.",
            rgb.width(),
            rgb.height()
        );
            println!(
                "✅ harness_wpf_layered_popup_capture: capture has non-black pixels ({}x{})",
                rgb.width(),
                rgb.height()
            );
            vec![OracleKind::Pixels]
        },
    );
}

// ── slider / checkable / combo / list / menu coverage ────────────────────────
// スライダー、チェックや選択が可能な項目、コンボボックス、リスト、メニューの検証

#[test]
#[ignore]
fn harness_wpf_slider_drag() {
    // Regression guard for the SendInput drag path. PostMessage drag
    // doesn't update GetKeyState, so WPF's Thumb-drag handler (which
    // polls Mouse.LeftButton via GetKeyState) never sees the button
    // held — the thumb stays put. delivery_mode:"foreground" routes through
    // send_drag_synthesized which goes via the system input queue and
    // DOES update GetKeyState, so the thumb actually tracks.
    //
    // Foreground-lock caveat: SetForegroundWindow can be rejected from
    // non-UIAccess processes during the daemon-process foreground swap.
    // bring_to_front first to make the harness foreground (via
    // AttachThreadInput), then SendInput's own SetForegroundWindow is a
    // no-op success.
    //
    // 日本語
    // SendInput を使うドラッグ経路の回帰テスト。PostMessage によるドラッグでは GetKeyState（キー・マウスボタンの
    // 押下状態）が更新されないため、GetKeyState 経由で Mouse.LeftButton を調べる WPF の Thumb ドラッグ処理は
    // ボタンが押されたままだと認識せず、つまみ（thumb）が動かない。delivery_mode:"foreground" にすると
    // send_drag_synthesized を通り、システムの入力キューを経由するので GetKeyState も更新され、つまみが実際に追従する。
    //
    // 前面ロックの注意点: デーモンプロセスが前面を切り替える際、UIAccess 権限を持たないプロセスからの
    // SetForegroundWindow は拒否されることがある。そこで先に bring_to_front（AttachThreadInput を利用）で
    // ハーネスを前面にしておけば、SendInput 自身の SetForegroundWindow は「既に前面なので何もせず成功」になる。
    //
    // 【補足】ドラッグ座標は pixel_frame で実際の UIA 枠から計算し、スライダー幅の 5% 地点から 90% 地点まで、
    // 700ms・40 ステップで動かす。応答テキストが ✅ で始まることを成功の印として確認している。
    run_foreground_case(
        "slider_drag",
        Targeting::Px,
        DriverRoute::WindowsSendInput,
        Vec::new(),
        |pid, wid, driver| {
            focus_harness(driver, pid, wid);
            let pre = snapshot(driver, pid, wid);
            assert!(
                pre.text().contains("slider_value=0"),
                "initial slider_value=0 missing"
            );
            let (x, y, width, height) =
                pixel_frame(&pre, "sld-value", window_bounds(driver, pid, wid));

            let resp = driver.call(
                "drag",
                serde_json::json!({
                    "pid": pid as i64, "window_id": wid,
                    // Resolve the live UIA frame so fixture reordering and DPI
                    // scaling cannot silently move this drag onto another control.
                    // フィクスチャーの配置や DPI 倍率が変わって別のコントロールを
                    // ドラッグしてしまわないよう、実行中の UIA から対象の枠を特定する。
                    "from_x": x + width * 0.05, "from_y": y + height / 2.0,
                    "to_x": x + width * 0.90, "to_y": y + height / 2.0,
                    "duration_ms": 700, "steps": 40,
                    "delivery_mode": "foreground"
                }),
            );
            let msg = resp.text();
            println!("drag slider (foreground): {msg}");
            assert!(
                msg.starts_with("✅"),
                "drag tool returned non-success: {msg}"
            );
            std::thread::sleep(Duration::from_millis(500));

            let post = snapshot(driver, pid, wid);
            let text = post.text();
            let advanced = text
                .lines()
                .any(|l| l.contains("slider_value=") && !l.contains("slider_value=0\""));
            assert!(
                advanced,
                "Slider value did not advance via SendInput drag. Lines: {}",
                text.lines()
                    .filter(|l| l.contains("slider_value"))
                    .collect::<Vec<_>>()
                    .join(" / ")
            );
            println!("✅ harness_wpf_slider_drag: thumb tracked via SendInput drag");
            Vec::new()
        },
    );
}

// 【補足】上のドラッグを背面（delivery_mode="background"）で行うと、届けられないので background_unavailable で
// 拒否されるべき、という検証。拒否の前後でアプリの slider_value 行が変わっていない（副作用が無い）ことも確認する。
// 座標は固定値（44,304 → 330,304）だが、拒否されることが前提なので実際の位置精度は問わない。
#[test]
#[ignore]
fn harness_wpf_slider_drag_background_refusal() {
    let case = native_background_case(
        "wpf",
        "slider_drag",
        Targeting::Px,
        DriverRoute::WindowsTargetedInjection,
    )
    .expecting_refusal(vec![RefusalCode::BackgroundUnavailable]);
    run_case(case, |pid, wid, driver| {
        let before = snapshot(driver, pid, wid);
        let before_value = fixture_state_line(before.text(), "slider_value=");
        let (response, mut passed) = observe_background(driver, pid, wid, |driver| {
            driver.call(
                "drag",
                serde_json::json!({
                    "pid": pid as i64, "window_id": wid,
                    "from_x": 44.0, "from_y": 304.0,
                    "to_x": 330.0, "to_y": 304.0,
                    "duration_ms": 700, "steps": 40,
                    "delivery_mode": "background"
                }),
            )
        });
        assert!(
            response.is_error(),
            "WPF background drag unexpectedly reported delivery: {}",
            response.text()
        );
        assert_eq!(
            response.structured()["code"].as_str(),
            Some("background_unavailable"),
            "WPF background drag returned the wrong refusal: {}",
            response.text()
        );
        std::thread::sleep(Duration::from_millis(200));
        let after = snapshot(driver, pid, wid);
        assert_eq!(
            fixture_state_line(after.text(), "slider_value="),
            before_value,
            "refused WPF background drag changed the slider value"
        );
        passed.push(OracleKind::FixtureState);
        Observation::refused(
            RefusalCode::BackgroundUnavailable,
            passed,
            response.text(),
            Evidence::default(),
        )
    });
}

// 【補足】スライダー内部の IncreaseLarge ボタン（ページ単位で値を増やす部品）を背面で 3 回 UIA Invoke し、
// slider_value が 0 から進むことを確認する。同じスナップショットの番号を 3 回使い回しているのは、
// Invoke してもツリー構造が変わらず番号が有効なままだから【推測】。
#[test]
#[ignore]
fn harness_wpf_slider_increase_large() {
    // Companion to slider_drag — exercises UIA Invoke on the Slider's
    // internal IncreaseLarge "page-up" button. Doesn't depend on screen
    // coords, so it's the more robust slider integration test.
    // slider_drag と対になるテスト。Slider 内部の IncreaseLarge（page-up）ボタンに UIA Invoke を
    // 実行する。画面座標に依存しないので、スライダーの統合テストとしてより安定する。
    run_background_case(
        "slider_increase_large",
        DriverRoute::UiaInvoke,
        |pid, wid, driver| {
            let snap = snapshot(driver, pid, wid);
            let idx = ax::element_index_by_id(snap.text(), "IncreaseLarge")
                .expect("slider IncreaseLarge button not in snapshot");
            for i in 0..3 {
                let resp = driver.call(
                    "click",
                    serde_json::json!({
                        "pid": pid as i64, "window_id": wid, "element_index": idx,
                        "snapshot_id": snap.snapshot_id()
                    }),
                );
                println!("invoke IncreaseLarge #{i}: {}", resp.text());
                assert!(
                    !resp.is_error(),
                    "IncreaseLarge invoke failed: {}",
                    resp.text()
                );
                std::thread::sleep(Duration::from_millis(150));
            }
            std::thread::sleep(Duration::from_millis(300));
            let post = snapshot(driver, pid, wid);
            let text = post.text();
            let advanced = text
                .lines()
                .any(|l| l.contains("slider_value=") && !l.contains("slider_value=0\""));
            assert!(
                advanced,
                "slider IncreaseLarge invokes did not advance value. Lines: {}",
                text.lines()
                    .filter(|l| l.contains("slider_value"))
                    .collect::<Vec<_>>()
                    .join(" / ")
            );
            println!("✅ harness_wpf_slider_increase_large: advanced via UIA Invoke");
        },
    );
}

// 【補足】チェックボックスを前面クリックし、agreed=True になることを確認する（理由は本体内のコメント参照）。
#[test]
#[ignore]
fn harness_wpf_checkbox_toggle() {
    run_foreground_case(
        "checkbox_toggle",
        Targeting::Ax,
        DriverRoute::WindowsSendInput,
        Vec::new(),
        |pid, wid, driver| {
            focus_harness(driver, pid, wid);
            let snap = snapshot(driver, pid, wid);
            let idx =
                ax::element_index_by_id(snap.text(), "chk-agreed").expect("chk-agreed missing");
            // CheckBox exposes UIA TogglePattern (actions=[toggle]), not Invoke.
            // cua-driver's click tool tries UIA Invoke first; for elements that
            // don't support it the PostMessage fallback path runs. Use
            // delivery_mode:"foreground" to land a SendInput click that WPF
            // recognises as a real user click and processes through Toggle.
            //
            // 日本語
            // CheckBox が公開するのは UIA の TogglePattern（actions=[toggle]）で、Invoke ではない。
            // cua-driver の click ツールはまず UIA Invoke を試し、対応していない要素では PostMessage による代替経路を使う。
            // そこで delivery_mode:"foreground" を指定して SendInput でクリックし、WPF に実際のユーザー操作として
            // 認識させて Toggle の処理を通す。
            // 【推測】harness_winui3_test.rs の説明では click は現在 Invoke → Toggle → SelectionItem → ExpandCollapse の順に
            // 試すとあるので、上の「Invoke の次は PostMessage」という説明は古い可能性がある。
            let resp = driver.call(
                "click",
                serde_json::json!({
                    "pid": pid as i64, "window_id": wid, "element_index": idx,
                    "snapshot_id": snap.snapshot_id(),
                    "delivery_mode": "foreground"
                }),
            );
            println!("click chk-agreed: {}", resp.text());
            std::thread::sleep(Duration::from_millis(400));
            let post = snapshot(driver, pid, wid);
            assert!(
                post.text().contains("agreed=True"),
                "checkbox didn't toggle: {}",
                post.text()
                    .lines()
                    .filter(|l| l.contains("agreed="))
                    .collect::<Vec<_>>()
                    .join(" / ")
            );
            println!("✅ harness_wpf_checkbox_toggle: agreed=True");
            Vec::new()
        },
    );
}

// 【補足】ラジオボタン rdo-high を前面クリックし、prio=High になることを確認する。
#[test]
#[ignore]
fn harness_wpf_radio_select() {
    run_foreground_case(
        "radio_select",
        Targeting::Ax,
        DriverRoute::WindowsSendInput,
        Vec::new(),
        |pid, wid, driver| {
            focus_harness(driver, pid, wid);
            let snap = snapshot(driver, pid, wid);
            let idx = ax::element_index_by_id(snap.text(), "rdo-high").expect("rdo-high missing");
            // RadioButton exposes SelectionItem pattern (actions=[select]).
            // Same delivery_mode:foreground rationale as the checkbox test.
            // RadioButton は SelectionItem パターン（actions=[select]）を公開する。
            // チェックボックスのテストと同じ理由で delivery_mode:foreground を使う。
            let response = driver.call(
                "click",
                serde_json::json!({
                    "pid": pid as i64, "window_id": wid, "element_index": idx,
                    "snapshot_id": snap.snapshot_id(),
                    "delivery_mode": "foreground"
                }),
            );
            assert!(
                !response.is_error(),
                "radio select failed: {}",
                response.text()
            );
            std::thread::sleep(Duration::from_millis(400));
            let post = snapshot(driver, pid, wid);
            assert!(
                post.text().contains("prio=High"),
                "radio didn't switch to High"
            );
            println!("✅ harness_wpf_radio_select: prio=High");
            Vec::new()
        },
    );
}

// 【補足】コンボボックスの選択を背面で行う 2 段階操作。1) click に action="expand" を付けてドロップダウンを開く →
// 2) 開いた後に項目が UIA ツリーに現れるのでスナップショットを取り直す → 3) cbo-item-orange をクリック →
// color=orange を確認。古いスナップショットの番号は使えないため、snap2 の snapshot_id を使っている点に注意。
#[test]
#[ignore]
fn harness_wpf_combo_select() {
    run_background_case(
        "combo_select",
        DriverRoute::Composite,
        |pid, wid, driver| {
            let snap = snapshot(driver, pid, wid);
            let combo_idx =
                ax::element_index_by_id(snap.text(), "cbo-color").expect("cbo-color missing");
            // WPF ComboBox UIA peer surfaces ExpandCollapsePattern (actions=[expand])
            // but not ValuePattern — set_value at the parent is a no-op. Standard
            // recipe: invoke the combo to expand the dropdown, re-snapshot so the
            // item AIDs land in the element cache, then click the target item.
            // WPF ComboBox の UIA ピアは ExpandCollapsePattern（actions=[expand]）を公開する
            // が、ValuePattern は公開しないため、親要素に対する set_value は効果がない。
            // 通常はコンボボックスを操作してドロップダウンを開き、スナップショットを
            // 取り直して項目の AID をキャッシュに入れてから対象の項目をクリックする。
            let expand = driver.call(
                "click",
                serde_json::json!({
                    "pid": pid as i64, "window_id": wid, "element_index": combo_idx,
                    "snapshot_id": snap.snapshot_id(),
                    "action": "expand", "delivery_mode": "background"
                }),
            );
            assert!(!expand.is_error(), "combo expand failed: {}", expand.text());
            std::thread::sleep(Duration::from_millis(500));

            let snap2 = snapshot(driver, pid, wid);
            let item_idx = ax::element_index_by_id(snap2.text(), "cbo-item-orange")
                .expect("cbo-item-orange missing after expand");
            let select = driver.call(
                "click",
                serde_json::json!({
                    "pid": pid as i64, "window_id": wid, "element_index": item_idx,
                    "snapshot_id": snap2.snapshot_id(),
                    "delivery_mode": "background"
                }),
            );
            assert!(!select.is_error(), "combo select failed: {}", select.text());
            std::thread::sleep(Duration::from_millis(500));

            let post = snapshot(driver, pid, wid);
            assert!(
                post.text().contains("color=orange"),
                "combo didn't switch to orange: {}",
                post.text()
                    .lines()
                    .filter(|l| l.contains("color="))
                    .collect::<Vec<_>>()
                    .join(" / ")
            );
            println!("✅ harness_wpf_combo_select: color=orange");
        },
    );
}

// 【補足】リストボックスの項目（lst-cherry）を前面クリックし、selected=cherry になることを確認する。
#[test]
#[ignore]
fn harness_wpf_listbox_select() {
    run_foreground_case(
        "listbox_select",
        Targeting::Ax,
        DriverRoute::WindowsSendInput,
        Vec::new(),
        |pid, wid, driver| {
            focus_harness(driver, pid, wid);
            let snap = snapshot(driver, pid, wid);
            let idx =
                ax::element_index_by_id(snap.text(), "lst-cherry").expect("lst-cherry missing");
            let response = driver.call(
                "click",
                serde_json::json!({
                    "pid": pid as i64, "window_id": wid, "element_index": idx,
                    "snapshot_id": snap.snapshot_id(),
                    "delivery_mode": "foreground"
                }),
            );
            assert!(
                !response.is_error(),
                "listbox select failed: {}",
                response.text()
            );
            std::thread::sleep(Duration::from_millis(400));
            let post = snapshot(driver, pid, wid);
            assert!(
                post.text().contains("selected=cherry"),
                "list didn't select cherry: {}",
                post.text()
                    .lines()
                    .filter(|l| l.contains("selected="))
                    .collect::<Vec<_>>()
                    .join(" / ")
            );
            println!("✅ harness_wpf_listbox_select: selected=cherry");
            Vec::new()
        },
    );
}

// 【補足】修飾キー付きクリック（Ctrl+クリックで複数選択に追加）の検証。手順:
// 1. apple を普通にクリックして選択する。
// 2. banana を背面の Ctrl+クリックで試す → 背面では修飾キーを確実に届けられないため background_unavailable で拒否され、
//    選択が apple のまま変わらないこと（Ctrl が抜けて「banana だけ選択」に置き換わる事故が無いこと）を確認する。
// 3. 前面で Ctrl+クリックすると selected=apple,banana となり、既存の選択を保ったまま追加されることを確認する。
#[test]
#[ignore]
fn harness_wpf_modified_click_preserves_selection() {
    run_foreground_case(
        "modified_click_selection",
        Targeting::Ax,
        DriverRoute::WindowsSendInput,
        Vec::new(),
        |pid, wid, driver| {
            focus_harness(driver, pid, wid);
            let first = snapshot(driver, pid, wid);
            let apple =
                ax::element_index_by_id(first.text(), "lst-apple").expect("lst-apple missing");
            let select_apple = driver.call(
                "click",
                serde_json::json!({
                    "pid": pid as i64, "window_id": wid, "element_index": apple,
                    "snapshot_id": first.snapshot_id(), "delivery_mode": "foreground"
                }),
            );
            assert!(
                !select_apple.is_error(),
                "select apple failed: {}",
                select_apple.text()
            );
            std::thread::sleep(Duration::from_millis(250));

            let second = snapshot(driver, pid, wid);
            let banana =
                ax::element_index_by_id(second.text(), "lst-banana").expect("lst-banana missing");
            let refused_background = driver.call(
                "click",
                serde_json::json!({
                    "pid": pid as i64, "window_id": wid, "element_index": banana,
                    "snapshot_id": second.snapshot_id(), "modifier": ["ctrl"]
                }),
            );
            assert!(
                refused_background.is_error(),
                "background modified click was not refused: {}",
                refused_background.text()
            );
            assert_eq!(
                refused_background.structured()["code"],
                "background_unavailable",
                "background modified click returned the wrong refusal: {}",
                refused_background.structured()
            );
            std::thread::sleep(Duration::from_millis(250));
            let after_refusal = snapshot(driver, pid, wid);
            assert!(
                after_refusal.text().contains("selected=apple"),
                "refused modified click changed the prior selection: {}",
                after_refusal.text()
            );
            let banana = ax::element_index_by_id(after_refusal.text(), "lst-banana")
                .expect("lst-banana missing after refusal");
            let add_banana = driver.call(
                "click",
                serde_json::json!({
                    "pid": pid as i64, "window_id": wid, "element_index": banana,
                    "snapshot_id": after_refusal.snapshot_id(), "delivery_mode": "foreground",
                    "modifier": ["ctrl"]
                }),
            );
            assert!(
                !add_banana.is_error(),
                "modified click failed: {}",
                add_banana.text()
            );
            std::thread::sleep(Duration::from_millis(300));
            let post = snapshot(driver, pid, wid);
            assert!(
                post.text().contains("selected=apple,banana"),
                "modified click replaced or lost the prior selection: {}",
                post.text()
                    .lines()
                    .filter(|line| line.contains("selected="))
                    .collect::<Vec<_>>()
                    .join(" / ")
            );
            Vec::new()
        },
    );
}

// 【補足】invoke_menu（メニューパスでメニュー項目を実行するツール）の検証。
// 1. 存在しないパス ["Window","Arrange","Missing"] はエラーになり、何も実行されない（menu_action=none のまま）。
// 2. 正しいパス ["Window","Arrange","Left"] は成功し、action_effect は unverifiable（メニュー実行の結果はドライバーから
//    確認できないため断定しない）。その後アプリ側の表示 menu_action=window_arrange_left で実際に実行されたことを確認する。
#[test]
#[ignore]
fn harness_wpf_invoke_menu_live_path() {
    run_foreground_case(
        "invoke_menu",
        Targeting::Ax,
        DriverRoute::UiaExpandCollapse,
        Vec::new(),
        |pid, wid, driver| {
            focus_harness(driver, pid, wid);
            let refused = driver.call(
                "invoke_menu",
                serde_json::json!({
                    "pid": pid, "window_id": wid,
                    "path": ["Window", "Arrange", "Missing"]
                }),
            );
            assert!(refused.is_error(), "missing menu path was accepted");
            assert!(snapshot(driver, pid, wid)
                .tree_text()
                .contains("menu_action=none"));

            let invoke = driver.call(
                "invoke_menu",
                serde_json::json!({
                    "pid": pid, "window_id": wid,
                    "path": ["Window", "Arrange", "Left"]
                }),
            );
            assert!(
                !invoke.is_error(),
                "Window > Arrange > Left invoke failed: {}",
                invoke.text()
            );
            assert_eq!(invoke.action_effect(), Some("unverifiable"));
            std::thread::sleep(Duration::from_millis(500));

            let post = snapshot(driver, pid, wid);
            assert!(
                post.tree_text().contains("menu_action=window_arrange_left"),
                "Window>Arrange>Left didn't invoke: {}",
                post.tree_text()
                    .lines()
                    .filter(|l| l.contains("menu_action="))
                    .collect::<Vec<_>>()
                    .join(" / ")
            );
            println!("✅ harness_wpf_invoke_menu_live_path: menu_action=window_arrange_left");
            Vec::new()
        },
    );
}
