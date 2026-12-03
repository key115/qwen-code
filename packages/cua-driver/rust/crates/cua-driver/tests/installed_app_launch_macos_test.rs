//! macOS real-app launch/focus checks.
//!
//! These are Rust ports of the old Python focus-steal parity coverage for
//! built-in macOS apps. The canonical macOS lane runs them in a logged-in,
//! TCC-authorized desktop session.
//!
//! Run:
//!   cargo test -p cua-driver --test installed_app_launch_macos_test -- --ignored --nocapture --test-threads=1
//!
//! macOS の実際のアプリで起動とフォーカスを確認する。
//!
//! macOS 標準アプリがフォーカスを奪うかを確認していた従来の Python テストを、
//! 同じ動作を検証する Rust テストに移植した。標準の macOS テストでは、
//! ログイン済みで TCC の許可を受けたデスクトップセッションで実行する。

#![cfg(target_os = "macos")]

// 【補足】このファイルの役割: macOS 標準アプリ（TextEdit / 計算機）を launch_app で起動しても、
// 前面アプリ（Finder）からフォーカスを奪わないこと（focus steal しないこと）を確認する。
// - エージェントがアプリを起動するたびにユーザーの作業中ウィンドウが裏に回ると、作業が中断されてしまう。
// - 前面アプリの判定は AppleScript（osascript コマンド）で System Events に問い合わせる。
// - TCC は macOS のプライバシー権限（アクセシビリティ、画面収録など）の仕組み。許可が無いと操作できないため、
//   許可済みの GUI セッションでのみ実行する（#[ignore] で通常の cargo test からは外している）。
// - McpDriver::spawn_macos_daemon_proxy_named は、インストール済み（TCC 許可済み）の macOS デーモンに
//   MCP プロキシ経由で接続する。ソースからビルドしたバイナリは TCC 許可を持たないため、この経路を使う。

use std::process::Command;
use std::thread::sleep;
use std::time::{Duration, Instant};

use cua_driver_testkit::e2e::{
    execute_case, recording_evidence, CaseSpec, Delivery, DriverRoute, Observation, OracleKind,
    Scope, Targeting,
};
use cua_driver_testkit::{Driver, McpDriver};

const FINDER_BUNDLE: &str = "com.apple.finder";
const CALCULATOR_BUNDLE: &str = "com.apple.calculator";
const TEXTEDIT_BUNDLE: &str = "com.apple.TextEdit";

// 【補足】AppleScript を 1 行実行し、成功時は標準出力（前後の空白を除去）を返す。
// 起動失敗・非 0 終了は stderr にログを出して None を返す（呼び出し側は「取得できなかった」と扱う）。
// inspect_err はエラー時だけ副作用（ログ出力）を挟むメソッド、`.ok()?` は Err を None にして早期 return する。
fn osascript(script: &str) -> Option<String> {
    let out = Command::new("osascript")
        .arg("-e")
        .arg(script)
        .output()
        .inspect_err(|e| eprintln!("[launch-focus] osascript spawn failed: {e}"))
        .ok()?;
    if !out.status.success() {
        eprintln!(
            "[launch-focus] osascript failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

// 【補足】現在最前面にあるアプリのバンドル ID（例: com.apple.finder）を取得する。空文字は None 扱い。
fn frontmost_bundle_id() -> Option<String> {
    osascript(
        r#"tell application "System Events" to bundle identifier of first application process whose frontmost is true"#,
    )
    .filter(|s| !s.is_empty())
}

fn activate_bundle(bundle_id: &str) {
    let _ = osascript(&format!(r#"tell application id "{bundle_id}" to activate"#));
}

fn wait_for_frontmost(bundle_id: &str, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if frontmost_bundle_id().as_deref() == Some(bundle_id) {
            return true;
        }
        sleep(Duration::from_millis(100));
    }
    false
}

// 【補足】Finder を前面にする（最大 3 回試行）。前提条件「Finder が前面」を作れなければ、
// テスト結果が信用できないので panic で失敗させる。
fn ensure_finder_frontmost() {
    for _ in 0..3 {
        activate_bundle(FINDER_BUNDLE);
        if wait_for_frontmost(FINDER_BUNDLE, Duration::from_secs(2)) {
            return;
        }
        sleep(Duration::from_millis(500));
    }
    panic!("could not make Finder frontmost for installed-app launch validation");
}

// 【補足】対象アプリが既に起動していると「新規起動時のフォーカス奪取」を検証できないため、事前に pkill で終了させる。
// -x はプロセス名の完全一致。終了処理が落ち着くまで少し待つ。
fn kill_app_process(process_name: &str) {
    let _ = Command::new("pkill").args(["-x", process_name]).output();
    sleep(Duration::from_millis(800));
}

// 【補足】本検証の中心。1) 起動前に Finder が前面であることを確認 → 2) launch_app を呼び、エラーでなく
// pid が返ることを確認 → 3) アプリの起動処理が落ち着くまで 1.2 秒待ってから、前面がまだ Finder かを確認する。
fn launch_and_assert_frontmost_unchanged(driver: &mut McpDriver, bundle_id: &str, label: &str) {
    let before = frontmost_bundle_id();
    assert_eq!(
        before.as_deref(),
        Some(FINDER_BUNDLE),
        "{label}: expected Finder frontmost before launch, got {before:?}"
    );

    let launch = driver.call("launch_app", serde_json::json!({ "bundle_id": bundle_id }));
    assert!(
        !launch.is_error(),
        "{label}: launch_app({bundle_id}) failed: {}",
        launch.text()
    );
    assert!(
        launch.structured()["pid"].as_i64().unwrap_or(0) > 0,
        "{label}: launch_app({bundle_id}) returned no pid: {:?}",
        launch.raw
    );

    sleep(Duration::from_millis(1200));
    let after = frontmost_bundle_id();
    assert_eq!(
        after.as_deref(),
        Some(FINDER_BUNDLE),
        "{label}: launch_app({bundle_id}) stole focus; frontmost after launch was {after:?}"
    );
}

// 【補足】1 アプリ分の E2E ケースを組み立てて実行する共通処理。
// CaseSpec で「背面（Background）配信・デスクトップ全体スコープ・Focus と Protocol で判定」と宣言し、
// execute_case の中で前処理（既存プロセス終了・Finder 前面化）→ ドライバー起動 → 録画開始 → 検証を行う。
// ドライバー起動自体がフォーカスを動かす可能性があるため、録画開始後にもう一度 Finder を前面にしている。
fn run_launch_case(cell_id: &str, bundle_id: &str, process_name: &str, label: &str) {
    let case = CaseSpec::delivered(
        cell_id,
        label,
        "appkit",
        "launch_app",
        Targeting::NotApplicable,
        Delivery::Background,
        Scope::Desktop,
        DriverRoute::Composite,
        vec![OracleKind::Focus, OracleKind::Protocol],
    );
    execute_case(case, |evidence| {
        kill_app_process(process_name);
        ensure_finder_frontmost();
        let mut driver = McpDriver::spawn_macos_daemon_proxy_named(cell_id)
            .expect("start installed macOS daemon proxy");
        *evidence = recording_evidence(driver.recording_dir());
        driver.start_behavior_recording();
        ensure_finder_frontmost();
        launch_and_assert_frontmost_unchanged(&mut driver, bundle_id, label);
        Observation::delivered(
            vec![OracleKind::Focus, OracleKind::Protocol],
            Default::default(),
        )
    });
}

// 【補足】以下 2 つのテストは対象アプリだけが異なる。どちらも「起動しても Finder が前面のまま」を検証する。
#[test]
#[ignore]
fn textedit_launch_preserves_finder_frontmost() {
    run_launch_case(
        "macos-textedit-launch-background",
        TEXTEDIT_BUNDLE,
        "TextEdit",
        "textedit",
    );
}

#[test]
#[ignore]
fn calculator_launch_preserves_finder_frontmost() {
    run_launch_case(
        "macos-calculator-launch-background",
        CALCULATOR_BUNDLE,
        "Calculator",
        "calculator",
    );
}
