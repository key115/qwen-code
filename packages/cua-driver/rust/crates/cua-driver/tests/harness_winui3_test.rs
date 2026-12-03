//! Integration test against the CuaTestHarness.WinUI3 .NET 8 app.
//!
//! Pair-companion to harness_wpf_test.rs but exercises WinUI3 + DComp
//! rendering paths. The two tests share scenario IDs (counter, text_body,
//! exit) so any AutomationId regression that affects both UI frameworks
//! shows up in both suites.
//!
//! WinUI3-specific surfaces under test:
//! - CommandBarFlyout: popup hosted in same HWND, rendered via XAML Islands /
//!   DComp. Tests UIA descent into the flyout subtree.
//! - XAML Popup: Popup primitive (NOT a separate HWND). Regression guard that
//!   the agent doesn't lose track of in-window flyouts.
//!
//! Run via:
//!   ..\tests\runners\windows-sandbox\run-tests-in-sandbox.ps1 harness_winui3
//! or locally:
//!   cargo test --test harness_winui3_test -- --ignored --nocapture
//!
//! .NET 8 の CuaTestHarness.WinUI3 アプリを対象とした統合テスト。
//!
//! harness_wpf_test.rs と対をなし、WinUI3 と DComp の描画経路を検証する。
//! 両方が counter、text_body、exit という同じシナリオ ID を使うため、
//! 両フレームワークに共通の AutomationId の回帰はどちらのテストでも検出できる。
//!
//! WinUI3 固有の検証対象
//! - CommandBarFlyout は同じ HWND 内にポップアップをホストし、XAML Islands と DComp で
//! 描画する。UIA でフライアウトのサブツリーをたどれることを検証する。
//! - XAML Popup は別の HWND を持たない Popup プリミティブ。
//! ウィンドウ内のフライアウトをエージェントが見失わないことを確認する。
//!
//! 上記の Windows Sandbox 用ランナーから実行するか、ローカルの Cargo コマンドで実行する。

#![cfg(target_os = "windows")]

use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use cua_driver_testkit::ax::element_index_by_id;
use cua_driver_testkit::e2e::{
    execute_case, native_background_case, native_readonly_case, recording_evidence, DriverRoute,
    Evidence, Observation, OracleKind, Targeting,
};
use cua_driver_testkit::observer::TargetWindow;
use cua_driver_testkit::sentinel::run_with_background_oracles;
use cua_driver_testkit::{harness_app, spawn_in_job, Driver, McpDriver};

// 【補足】このファイルの役割: WinUI3 製のテストアプリ（test-apps/harness-winui3）を実際に起動し、
// cua-driver が UI Automation（UIA: Windows 標準のアクセシビリティ API）経由で要素を読み取り・操作できるかを確認する。
// 共通の流れ（run_case / run_background_case）:
//   1. ドライバー（McpDriver）を起動 → 2. ハーネスアプリを Job Object 内で起動 → 3. メインウィンドウを探す →
//   4. UIA ツリーが準備完了になるまで待つ → 5. 各テスト本体で get_window_state（capture_mode="ax"）から
//      AutomationId（id=...）で要素番号を引き、click / type_text / set_value を delivery_mode="background" で実行 →
//   6. 再度ツリーを取得し、アプリが表示するミラー文字列（mirror=..., agreed=True, prio=High 等）で結果を判定する。
// background の各ケースでは、sentinel（前面の監視ウィンドウ）でユーザーの画面を乱していないことも同時に検証する。
// UIA の「パターン」（Invoke / Toggle / SelectionItem / ExpandCollapse / Value / RangeValue）は、
// コントロールが提供する操作の種類。ボタンなら Invoke、チェックボックスなら Toggle のように、
// 座標クリックの代わりにパターンを直接呼ぶことで、ウィンドウを前面に出さずに操作できる。
// 【注意: 実装との差異】冒頭の説明は CommandBarFlyout を検証対象に挙げているが、このファイルには
// フライアウトを開くテストは無い（smoke で btn-open-flyout ボタンの存在を確認するだけ）。

/// Resolve the WinUI3 harness exe — the `HARNESS_WINUI3_EXE` override wins (if it
/// points at an existing file), else the built path under `test-apps/`.
///
/// WinUI3 ハーネスの実行ファイルを探す。`HARNESS_WINUI3_EXE` が既存のファイルを
/// 指していれば優先し、そうでなければ `test-apps/` 以下のビルド先を使う。
fn harness_winui3_exe() -> PathBuf {
    if let Ok(p) = std::env::var("HARNESS_WINUI3_EXE") {
        let pb = PathBuf::from(p);
        if pb.exists() {
            return pb;
        }
    }
    harness_app("harness-winui3", "CuaTestHarness.WinUI3.exe")
}

/// Launch the WinUI3 harness through the driver's reaper (kill-on-close Job
/// Object) and return its pid. Returns `None` (skip) if the harness isn't built.
///
/// ドライバーの終了処理（ハンドルを閉じるとプロセスを終了させる Windows
/// ジョブオブジェクト）のもとで WinUI3 ハーネスを起動し、PID を返す。
/// ビルドされていなければ `None` を返し、テストをスキップする。
fn launch_winui3(driver: &mut McpDriver) -> Option<u32> {
    let exe = harness_winui3_exe();
    if !exe.exists() {
        eprintln!("WinUI3 harness exe not found at {exe:?} — run tests/fixtures/build/windows.ps1");
        return None;
    }
    let child = spawn_in_job(
        Command::new(&exe)
            .stdout(Stdio::null())
            .stderr(Stdio::null()),
    )
    .ok()?;
    let pid = child.id();
    driver.reaper().push(child);
    Some(pid)
}

// 【補足】WinUI3 のアプリはウィンドウ表示後も UIA ツリーの構築が遅れることがある。
// 本文マーカー（HARNESS_TEXT_MARKER_v1）とチェックボックス（chk-agreed）がツリーに現れるまで、
// 最大 20 秒 100ms 間隔でポーリングする。これをしないと、要素が見つからないという不安定な失敗が起こる。
fn wait_for_winui3_ready(driver: &mut McpDriver, pid: u32, window_id: u64) {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let state = driver.call(
            "get_window_state",
            serde_json::json!({"pid": pid as i64, "window_id": window_id}),
        );
        let last_state = state.text();
        if !state.is_error()
            && last_state.contains("HARNESS_TEXT_MARKER_v1")
            && last_state.contains("id=chk-agreed")
        {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "WinUI3 UIA tree did not become ready: {last_state}"
        );
        std::thread::sleep(Duration::from_millis(100));
    }
}

// 【補足】全テスト共通の前処理をまとめた実行関数。test クロージャには (pid, window_id, driver) が渡され、
// Observation（結果）を返す。前面（foreground）や読み取り専用ケースではここで録画を開始するが、
// background ケースは run_with_background_oracles が sentinel の準備後に録画を始めるため、ここでは開始しない。
fn run_case(
    case: cua_driver_testkit::e2e::CaseSpec,
    test: impl FnOnce(u32, u64, &mut McpDriver) -> Observation,
) {
    let cell_id = case.cell_id.clone();
    let delivery = case.delivery;
    execute_case(case, |evidence| {
        let mut driver = McpDriver::spawn_named(&cell_id)
            .expect("required source-built Windows driver did not start");
        *evidence = recording_evidence(driver.recording_dir());
        let pid = launch_winui3(&mut driver).expect("required WinUI3 harness did not launch");
        let (wid, _) = driver
            .find_window(pid as i64, "CuaTestHarness WinUI3")
            .expect("WinUI3 main window not found");
        wait_for_winui3_ready(&mut driver, pid, wid);
        if delivery != cua_driver_testkit::e2e::Delivery::Background {
            driver.start_behavior_recording();
        }
        test(pid, wid, &mut driver)
    });
}

// 【補足】背面配信ケース用ラッパー。native_background_case で「FixtureState + Focus/ZOrder/NoLeakedInput/Cursor」を
// 判定項目とするセルを宣言し、本体を run_with_background_oracles の中で実行する。
// 観測で乱れが見つかれば panic、合格した判定項目に FixtureState（本体内の assert が通ったこと）を加えて結果にする。
fn run_background_case(
    action: &str,
    route: DriverRoute,
    test: impl FnOnce(u32, u64, &mut McpDriver),
) {
    run_case(
        native_background_case("winui3", action, Targeting::Ax, route),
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

// 【補足】スモークテスト（最低限動くかの確認）。AX ツリーを取得し、主要ボタンの AutomationId、
// 本文マーカー、カウンターの初期値 counter=0 が含まれることを確認する。これが通らなければ他のテストも意味がない。
#[test]
#[ignore]
fn harness_winui3_smoke() {
    run_case(
        native_readonly_case(
            "winui3",
            "ax_tree",
            Targeting::Ax,
            DriverRoute::AxRead,
            vec![OracleKind::AxState],
        ),
        |pid, wid, driver| {
            println!("WinUI3 harness pid={pid}");
            let snap = driver.call(
                "get_window_state",
                serde_json::json!({"pid": pid as i64, "window_id": wid, "capture_mode":"ax"}),
            );
            assert!(
                !snap.is_error(),
                "WinUI3 AX snapshot failed: {}",
                snap.text()
            );
            let text = snap.text();
            for aid in [
                "btn-increment",
                "btn-reset",
                "btn-open-flyout",
                "btn-open-popup",
                "btn-exit",
            ] {
                assert!(
                    text.contains(&format!("id={aid}")),
                    "missing AutomationId {aid} in WinUI3 UIA snapshot"
                );
            }
            assert!(
                text.contains("HARNESS_TEXT_MARKER_v1"),
                "WinUI3 text_body marker not in snapshot"
            );
            assert!(
                text.contains("counter=0"),
                "WinUI3 initial counter label not in snapshot"
            );
            Observation::delivered(vec![OracleKind::AxState], Evidence::default())
        },
    );
}

// 【補足】verify_state ツール（期待する UI 状態を宣言し、満たされるまで待って判定するツール）の検証。
// ウィンドウの存在、「Increment」ボタンが有効、「I agree」チェックボックスが未選択、の 3 条件を指定し、
// status=satisfied、stable=true（連続 2 回のサンプルで同じ結果＝一瞬だけ満たしたのではない）、
// 最終状態の PNG 画像が証跡として返ること、を確認する。
#[test]
#[ignore]
fn harness_winui3_verify_state() {
    run_case(
        native_readonly_case(
            "winui3",
            "verify_state",
            Targeting::Ax,
            DriverRoute::AxRead,
            vec![OracleKind::AxState],
        ),
        |pid, wid, driver| {
            let verified = driver.call(
                "verify_state",
                serde_json::json!({
                    "pid": pid as i64,
                    "window_id": wid,
                    "expect": [
                        {"window": {"exists": true}},
                        {"element": {
                            "selector": {"label_contains": "Increment"},
                            "exists": true,
                            "enabled": true
                        }},
                        {"element": {
                            "selector": {"label_contains": "I agree"},
                            "exists": true,
                            "selected": false
                        }}
                    ],
                    "timeout_ms": 10_000,
                    "stable_samples": 2,
                    "include_screenshot": true
                }),
            );
            assert!(
                !verified.is_error(),
                "WinUI3 verify_state failed: {}",
                verified.text()
            );
            assert_eq!(
                verified.structured()["status"],
                "satisfied",
                "verify_state outcome: {}",
                verified.structured()
            );
            assert_eq!(
                verified.structured()["stable"],
                true,
                "verify_state outcome: {}",
                verified.structured()
            );
            assert!(
                verified.structured()["samples"].as_u64().unwrap_or(0) >= 2,
                "verify_state did not enforce consecutive stable samples: {}",
                verified.structured()
            );
            assert!(
                verified.raw["result"]["content"]
                    .as_array()
                    .is_some_and(|content| content.iter().any(|item| {
                        item["type"] == "image" && item["mimeType"] == "image/png"
                    })),
                "verify_state did not return final visual evidence"
            );
            Observation::delivered(vec![OracleKind::AxState], Evidence::default())
        },
    );
}

// 【補足】TextBox（txt-input）に背面のまま文字入力し、アプリ側のミラー表示（mirror=winui3-typed）で
// 実際に値が入ったことを確認する。DriverRoute::UiaValue は「UIA の ValuePattern で値を書く経路」を期待する宣言。
// snapshot_id を渡すのは、取得時点と違う要素を誤って操作しないため（protocol_element_token_test.rs 参照）。
#[test]
#[ignore]
fn harness_winui3_type_text() {
    run_background_case("type_text", DriverRoute::UiaValue, |pid, wid, driver| {
        let snap = driver.call(
            "get_window_state",
            serde_json::json!({"pid": pid as i64, "window_id": wid, "capture_mode":"ax"}),
        );
        let idx = element_index_by_id(snap.text(), "txt-input")
            .expect("txt-input not in WinUI3 snapshot");
        let resp = driver.call(
            "type_text",
            serde_json::json!({
                "pid": pid as i64, "window_id": wid, "element_index": idx,
                "snapshot_id": snap.snapshot_id(),
                "text": "winui3-typed", "delivery_mode": "background"
            }),
        );
        assert!(!resp.is_error(), "WinUI3 type_text failed: {}", resp.text());
        std::thread::sleep(Duration::from_millis(500));
        let post = driver.call(
            "get_window_state",
            serde_json::json!({"pid": pid as i64, "window_id": wid, "capture_mode":"ax"}),
        );
        assert!(
            post.text().contains("mirror=winui3-typed"),
            "WinUI3 TextBox mirror did not advance. Snapshot excerpt: {}",
            post.text().chars().take(600).collect::<String>()
        );
    });
}

// 【補足】XAML Popup（別ウィンドウを持たず、同じ HWND 内に描画されるポップアップ）を開くボタンを背面クリックし、
// ポップアップの中身（XAML_POPUP_MARKER_v1）が UIA ツリーに現れることを確認する。
// 別 HWND を持たないため、ウィンドウ単位で探すと見落としやすい。エージェントがポップアップを見失わないための回帰テスト。
#[test]
#[ignore]
fn harness_winui3_xaml_popup_open() {
    run_background_case(
        "xaml_popup_open",
        DriverRoute::UiaExpandCollapse,
        |pid, wid, driver| {
            let snap = driver.call(
                "get_window_state",
                serde_json::json!({"pid": pid as i64, "window_id": wid, "capture_mode":"ax"}),
            );
            let idx = element_index_by_id(snap.text(), "btn-open-popup").expect("btn-open-popup");
            let response = driver.call(
                "click",
                serde_json::json!({
                    "pid": pid as i64, "window_id": wid, "element_index": idx,
                    "snapshot_id": snap.snapshot_id(),
                    "delivery_mode": "background"
                }),
            );
            assert!(
                !response.is_error(),
                "open popup failed: {}",
                response.text()
            );
            std::thread::sleep(Duration::from_millis(500));
            let post = driver.call(
                "get_window_state",
                serde_json::json!({"pid": pid as i64, "window_id": wid, "capture_mode":"ax"}),
            );
            assert!(
                post.text().contains("XAML_POPUP_MARKER_v1"),
                "XAML popup body did not appear in tree after click. Excerpt: {}",
                post.text().chars().take(600).collect::<String>()
            );
        },
    );
}

/// Regression guard for the click → TogglePattern dispatch fix.
/// cua-driver `click` now tries Invoke → Toggle → SelectionItem →
/// ExpandCollapse before falling through to PostMessage, so WinUI3
/// CheckBox toggles correctly via UIA without needing delivery_mode:foreground.
///
/// click から TogglePattern への振り分けを検証する回帰テスト。cua-driver の `click` は Invoke、
/// Toggle、SelectionItem、ExpandCollapse の順に試してから PostMessage に進むので、
/// WinUI3 の CheckBox は delivery_mode:foreground を指定せず UIA で正しく切り替わる。
#[test]
#[ignore]
fn harness_winui3_checkbox_toggle() {
    run_background_case(
        "checkbox_toggle",
        DriverRoute::UiaToggle,
        |pid, wid, driver| {
            let snap = driver.call(
                "get_window_state",
                serde_json::json!({"pid": pid as i64, "window_id": wid, "capture_mode": "ax"}),
            );
            let idx = element_index_by_id(snap.text(), "chk-agreed").expect("chk-agreed");
            let response = driver.call(
                "click",
                serde_json::json!({
                    "pid": pid as i64, "window_id": wid, "element_index": idx,
                    "snapshot_id": snap.snapshot_id(),
                    "delivery_mode": "background"
                }),
            );
            assert!(
                !response.is_error(),
                "checkbox toggle failed: {}",
                response.text()
            );
            std::thread::sleep(Duration::from_millis(400));
            let post = driver.call(
                "get_window_state",
                serde_json::json!({"pid": pid as i64, "window_id": wid, "capture_mode": "ax"}),
            );
            assert!(
                post.text().contains("agreed=True"),
                "WinUI3 CheckBox didn't toggle: TogglePattern dispatch may have regressed."
            );
            println!("✅ harness_winui3_checkbox_toggle: agreed=True via UIA Toggle");
        },
    );
}

/// Regression guard for SelectionItem.Select dispatch on RadioButton.
///
/// RadioButton への操作が SelectionItem.Select に振り分けられることを検証する回帰テスト。
#[test]
#[ignore]
fn harness_winui3_radio_select() {
    run_background_case(
        "radio_select",
        DriverRoute::UiaSelection,
        |pid, wid, driver| {
            let snap = driver.call(
                "get_window_state",
                serde_json::json!({"pid": pid as i64, "window_id": wid, "capture_mode": "ax"}),
            );
            let idx = element_index_by_id(snap.text(), "rdo-high").expect("rdo-high");
            let response = driver.call(
                "click",
                serde_json::json!({
                    "pid": pid as i64, "window_id": wid, "element_index": idx,
                    "snapshot_id": snap.snapshot_id(),
                    "delivery_mode": "background"
                }),
            );
            assert!(
                !response.is_error(),
                "radio select failed: {}",
                response.text()
            );
            std::thread::sleep(Duration::from_millis(400));
            let post = driver.call(
                "get_window_state",
                serde_json::json!({"pid": pid as i64, "window_id": wid, "capture_mode": "ax"}),
            );
            assert!(
                post.text().contains("prio=High"),
                "WinUI3 radio didn't select High via SelectionItem.Select."
            );
            println!("✅ harness_winui3_radio_select: prio=High via UIA SelectionItem");
        },
    );
}

/// Documents cua-driver gap: WinUI3 Slider implements
/// `RangeValuePattern`, not `ValuePattern`. cua-driver's `set_value` tool
/// queries `ValuePatternId` specifically (impl_.rs:2640), so it silently
/// fails on RangeValuePattern-only elements. Real fix: cua-driver should
/// try RangeValuePattern.SetValue (coercing the string to a double) when
/// ValuePattern isn't found.
/// Regression guard for Slider element enumeration + RangeValuePattern
/// set_value. cua-driver's UIA cache now pre-fetches RangeValuePattern,
/// and `detect_cached_actions` reports `set_value` when present — so
/// Slider parents get an `[N]` flat-tree index. The `set_value` tool
/// already falls back to RangeValuePattern, so writing the value works
/// end-to-end against a WinUI3 Slider.
///
/// cua-driver の制約に関する記録。WinUI3 の Slider が実装するのは `RangeValuePattern` で、
/// `ValuePattern` ではない。`set_value` ツールは `ValuePatternId` だけを照会するため
/// （impl_.rs:2640）、RangeValuePattern のみの要素では何も設定されないまま終わる。
/// ValuePattern が見つからなければ文字列を double に変換して RangeValuePattern.SetValue を
/// 試す必要がある。このテストでは Slider の列挙と RangeValuePattern 経由の
/// 値設定を検証する。現在は UIA キャッシュが RangeValuePattern を先読みし、対応し
/// ていれば `detect_cached_actions` が `set_value` を報告するので、Slider の親要素に
/// ツリーの平坦化リストの `[N]` インデックスが付く。`set_value` は RangeValuePattern も
/// 使うため、WinUI3 Slider への値の書き込みを一連の操作として確認できる。
///
/// 【注意: 実装との差異】前半の「set_value は ValuePatternId だけを照会し、何も設定されないまま終わる」は
/// 修正前の古い記述。後半の説明とテスト本体（set_value が成功しスライダー値が動くことを assert）のとおり、
/// 現在は RangeValuePattern へのフォールバックが実装済みである。
#[test]
#[ignore]
fn harness_winui3_slider_set_value() {
    run_background_case(
        "slider_set_value",
        DriverRoute::UiaRangeValue,
        |pid, wid, driver| {
            let snap = driver.call(
                "get_window_state",
                serde_json::json!({"pid": pid as i64, "window_id": wid, "capture_mode": "ax"}),
            );
            let idx = element_index_by_id(snap.text(), "sld-value")
            .expect("sld-value should now be in the UIA flat tree after RangeValuePattern detection fix");
            let resp = driver.call(
                "set_value",
                serde_json::json!({
                    "pid": pid as i64, "window_id": wid, "element_index": idx,
                    "snapshot_id": snap.snapshot_id(),
                    "value": "42"
                }),
            );
            println!("set_value sld-value=42: {}", resp.text());
            assert!(!resp.is_error(), "slider set_value failed: {}", resp.text());
            std::thread::sleep(Duration::from_millis(400));
            let post = driver.call(
                "get_window_state",
                serde_json::json!({"pid": pid as i64, "window_id": wid, "capture_mode": "ax"}),
            );
            let text = post.text();
            // 【補足】slider_value= を含む行のうち、初期値 0 のままではない行が 1 つでもあれば「動いた」と判断する。
            let advanced = text
                .lines()
                .any(|l| l.contains("slider_value=") && !l.contains("slider_value=0\""));
            assert!(
                advanced,
                "WinUI3 Slider didn't move via RangeValuePattern.SetValue. Lines: {}",
                text.lines()
                    .filter(|l| l.contains("slider_value"))
                    .collect::<Vec<_>>()
                    .join(" / ")
            );
            println!("✅ harness_winui3_slider_set_value: value moved via UIA RangeValuePattern.SetValue");
        },
    );
}

/// Regression guard for ExpandCollapse.Expand + SelectionItem.Select on
/// WinUI3 ComboBox.
///
/// WinUI3 ComboBox の ExpandCollapse.Expand と
/// SelectionItem.Select を検証する回帰テスト。
#[test]
#[ignore]
fn harness_winui3_combo_select() {
    run_background_case(
        "combo_select",
        DriverRoute::Composite,
        |pid, wid, driver| {
            let snap = driver.call(
                "get_window_state",
                serde_json::json!({"pid": pid as i64, "window_id": wid, "capture_mode": "ax"}),
            );
            let combo_idx = element_index_by_id(snap.text(), "cbo-color").expect("cbo-color");
            // Expand the dropdown via ExpandCollapse.
            // ExpandCollapse でドロップダウンを開く。
            let expand = driver.call(
                "click",
                serde_json::json!({
                    "pid": pid as i64, "window_id": wid, "element_index": combo_idx,
                    "snapshot_id": snap.snapshot_id(),
                    "delivery_mode": "background"
                }),
            );
            assert!(!expand.is_error(), "combo expand failed: {}", expand.text());
            std::thread::sleep(Duration::from_millis(400));
            // Re-snapshot — items materialize after expand.
            // ドロップダウンを開くと項目が生成されるため、スナップショットを取り直す。
            let snap2 = driver.call(
                "get_window_state",
                serde_json::json!({"pid": pid as i64, "window_id": wid, "capture_mode": "ax"}),
            );
            let item_idx = element_index_by_id(snap2.text(), "cbo-item-orange")
                .expect("cbo-item-orange after expand");
            // Select the item via SelectionItem.Select.
            // SelectionItem.Select で項目を選択する。
            let select = driver.call(
                "click",
                serde_json::json!({
                    "pid": pid as i64, "window_id": wid, "element_index": item_idx,
                    "snapshot_id": snap2.snapshot_id(),
                    "delivery_mode": "background"
                }),
            );
            assert!(!select.is_error(), "combo select failed: {}", select.text());
            std::thread::sleep(Duration::from_millis(400));
            let post = driver.call(
                "get_window_state",
                serde_json::json!({"pid": pid as i64, "window_id": wid, "capture_mode": "ax"}),
            );
            assert!(
                post.text().contains("color=orange"),
                "WinUI3 combo didn't switch to orange via ExpandCollapse + SelectionItem.Select."
            );
            println!("✅ harness_winui3_combo_select: color=orange via UIA Expand + Select");
        },
    );
}
