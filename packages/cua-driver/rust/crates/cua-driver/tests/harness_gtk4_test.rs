//! Focused GTK4 process-level AT-SPI selection coverage on Linux/X11.
//!
//! The GTK3 fixture starts first and proves a foreign registry application is
//! already accessible before the GTK4 target registers. The public driver must
//! still resolve the later target PID and return its actionable GTK4 subtree.
//!
//! Linux/X11 上で、プロセス単位に GTK4 の AT-SPI 対象を選べることを検証する。
//!
//! GTK3 フィクスチャーを先に起動し、GTK4 の対象が登録される前からレジストリで
//! 別のアプリにアクセスできることを確認する。その状態でも、公開ドライバーは後から
//! 登録された PID を特定し、操作可能な GTK4 のサブツリーを返せる必要がある。

// 【補足】このファイルの役割:
// - cua-driver（Computer Use Agent 用の OS 操作ドライバー）を MCP 経由で起動し、
//   GTK4 製テストアプリのアクセシビリティツリー（AT-SPI）を取得できるかを確かめる E2E テスト。
// - 狙いは「AT-SPI レジストリに別アプリ（GTK3）が先に載っていても、指定 PID の GTK4 アプリを
//   取り違えずに選べること」。先頭のアプリだけを見る実装だとここで失敗する。
// - テストアプリ本体は tests/fixtures/build/linux.sh でビルドされ、test-apps/harness-gtk3 /
//   harness-gtk4 に配置される（cua_driver_testkit::harness_app がそのパスを解決する）。
// - `#[ignore]` 付きなので通常の `cargo test` では動かない。デスクトップ環境のある CI/VM で
//   `cargo test -- --ignored` として実行される。
// - 結果は cua_driver_testkit::e2e の execute_case が cases.jsonl / results.jsonl に記録する。

// 【補足】`#![cfg(...)]` はファイル（クレート）全体に掛かる条件付きコンパイル属性。
// Linux 以外ではこのテストファイル自体がコンパイルされない（Java にはない仕組み）。
#![cfg(target_os = "linux")]

use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use cua_driver_testkit::e2e::{
    execute_case, native_readonly_case, recording_evidence, DriverRoute, Evidence, Observation,
    OracleKind, Targeting,
};
use cua_driver_testkit::{harness_app, Driver, McpDriver, ToolResponse};

// 【補足】テストアプリ（fixture）を起動し、ウィンドウが現れるまで待って (PID, window_id) を返す。
// 1. harness_app でビルド済み実行ファイルのパスを得る（無ければ即失敗）。
// 2. driver.reaper() 経由で起動する。reaper はテスト終了時に子プロセスを確実に kill する後始末係。
// 3. 最大 12 秒、300ms 間隔で `list_windows` ツールを呼び、タイトルに `title` を含むウィンドウを探す。
//    GUI アプリはプロセス起動からウィンドウ表示まで時間差があるため、ポーリングが必要。
// 4. 見つかった PID も reaper に登録する（ランチャー経由で別 PID になる場合にも後始末できるように）。
fn launch_fixture(
    driver: &mut McpDriver,
    fixture: &str,
    executable: &str,
    title: &str,
) -> (u32, u64) {
    let path = harness_app(fixture, executable);
    assert!(path.exists(), "required fixture is missing: {path:?}");
    driver
        .reaper()
        .spawn(
            Command::new(&path)
                .stdout(Stdio::inherit())
                .stderr(Stdio::inherit()),
        )
        .unwrap_or_else(|error| panic!("launch fixture {path:?}: {error}"));

    let deadline = Instant::now() + Duration::from_secs(12);
    while Instant::now() < deadline {
        let response = driver.call("list_windows", serde_json::json!({}));
        if let Some(window) = response.structured()["windows"]
            .as_array()
            .and_then(|windows| {
                windows.iter().find(|window| {
                    window["title"]
                        .as_str()
                        .is_some_and(|value| value.contains(title))
                })
            })
        {
            let pid = window["pid"].as_u64().unwrap_or(0) as u32;
            let window_id = window["window_id"].as_u64().unwrap_or(0);
            if pid != 0 && window_id != 0 {
                driver.reaper().track_pid(pid);
                return (pid, window_id);
            }
        }
        std::thread::sleep(Duration::from_millis(300));
    }
    panic!("fixture window {title:?} never appeared");
}

// 【補足】`get_window_state` を繰り返し呼び、ツリー文字列に `marker` が出るまで（最大 10 秒）待つ。
// AT-SPI のツリーはアプリ起動直後には未構築のことがあるため、「安定した」スナップショットを得る目的。
// タイムアウトしても失敗にはせず最後の応答を返し、判定は呼び出し側の assert に任せる。
// include_screenshot: false でスクリーンショットを省き、ツリー取得だけを高速に行う。
fn settled_snapshot(
    driver: &mut McpDriver,
    pid: u32,
    window_id: u64,
    marker: &str,
) -> ToolResponse {
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut response = driver.call(
        "get_window_state",
        serde_json::json!({
            "pid": pid as i64,
            "window_id": window_id,
            "include_screenshot": false
        }),
    );
    while Instant::now() < deadline && !response.tree_text().contains(marker) {
        std::thread::sleep(Duration::from_millis(300));
        response = driver.call(
            "get_window_state",
            serde_json::json!({
                "pid": pid as i64,
                "window_id": window_id,
                "include_screenshot": false
            }),
        );
    }
    response
}

// 【補足】検証の流れ:
// 1. native_readonly_case で「GTK4・読み取り専用・AX 指定・AxRead 経路・AxState で判定」という
//    ケース宣言を作る（どの組み合わせを検証したかをレポートに残すため）。
// 2. 先に GTK3 アプリを起動し、そのツリーに "btn-increment" が見える＝レジストリに別アプリが
//    登録済みの状態を作る。
// 3. 次に GTK4 アプリを起動し、録画を開始してから GTK4 の PID でツリーを取得する。
// 4. エラーでない・degraded（劣化モード）フラグが無い・GTK4 固有の要素が含まれる・
//    要素数 > 0 を確認する。GTK3 側のツリーが返ってきたら 3 つ目の assert で検出できる。
#[test]
#[ignore]
fn gtk4_tree_resolves_after_foreign_gtk3_application() {
    let case = native_readonly_case(
        "gtk4",
        "foreign_app_target_selection",
        Targeting::Ax,
        DriverRoute::AxRead,
        vec![OracleKind::AxState],
    );
    execute_case(case, |evidence| {
        let mut driver = McpDriver::spawn_named("linux-gtk4-foreign-app-target-selection")
            .expect("start source-built Linux driver");
        *evidence = recording_evidence(driver.recording_dir());

        let (gtk3_pid, gtk3_window) = launch_fixture(
            &mut driver,
            "harness-gtk3",
            "CuaTestHarness.Gtk3",
            "CuaTestHarness GTK3",
        );
        let gtk3 = settled_snapshot(&mut driver, gtk3_pid, gtk3_window, "btn-increment");
        assert!(
            gtk3.tree_text().contains("btn-increment"),
            "foreign GTK3 application never exposed its AT-SPI tree: {}",
            gtk3.tree_text()
        );

        let (gtk4_pid, gtk4_window) = launch_fixture(
            &mut driver,
            "harness-gtk4",
            "CuaTestHarness.Gtk4",
            "CuaTestHarness GTK4",
        );
        driver.start_behavior_recording();
        assert_ne!(gtk4_pid, gtk3_pid, "fixtures must be distinct processes");
        let gtk4 = settled_snapshot(&mut driver, gtk4_pid, gtk4_window, "GTK4 actionable target");
        assert!(
            !gtk4.is_error(),
            "GTK4 get_window_state failed: {}",
            gtk4.raw
        );
        assert_eq!(
            gtk4.structured()["degraded"].as_bool(),
            None,
            "GTK4 snapshot degraded: {}",
            gtk4.structured()
        );
        assert!(
            gtk4.tree_text().contains("GTK4 actionable target"),
            "GTK4 actionable subtree missing: {}",
            gtk4.tree_text()
        );
        assert!(
            gtk4.structured()["element_count"].as_u64().unwrap_or(0) > 0,
            "GTK4 snapshot contained no actionable elements: {}",
            gtk4.structured()
        );
        Observation::delivered(vec![OracleKind::AxState], Evidence::default())
    });
}
