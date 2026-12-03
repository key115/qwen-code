//! Integration test against the CuaTestHarness.SwiftUI Swift app.
//!
//! macOS equivalent of `harness_winui3_test.rs` — SwiftUI plays the same
//! role on macOS that WinUI3 plays on Windows: the modern declarative
//! UI hosting pattern with retained-mode AX exposed via a different
//! backend than the older AppKit one.
//!
//! Scenarios (see scenarios.json `swiftui` section):
//!   - counter   : SwiftUI Button increments State<Int>
//!   - text_body : Text with HARNESS_TEXT_MARKER_v1
//!   - text_input: TextField with mirror Text
//!   - popover   : .popover() — SwiftUI analogue of WinUI3 CommandBarFlyout
//!
//! Run locally (after `packages/cua-driver/tests/fixtures/build/macos.sh`):
//!   cargo test --test harness_swiftui_test -- --ignored --nocapture
//!
//! Swift 製アプリ CuaTestHarness.SwiftUI を対象とした統合テスト。
//!
//! macOS で `harness_winui3_test.rs` に相当するテスト。
//! SwiftUI は Windows の WinUI3 と同様に宣言的 UI をホストし、保持型の
//! アクセシビリティ情報を、旧来の AppKit とは別のバックエンドから公開する。
//!
//! テストシナリオ（scenarios.json の `swiftui` セクションを参照）。
//! - counter は SwiftUI の Button で State<Int> が増えることを確認する。
//! - text_body は HARNESS_TEXT_MARKER_v1 を含む Text を使う。
//! - text_input は入力内容を別の Text に表示する TextField を使う。
//! - popover は .popover() を使う。WinUI3 の CommandBarFlyout に対応する SwiftUI の機能。
//!
//! ローカルでは `packages/cua-driver/tests/fixtures/build/macos.sh`
//! によるビルド後、上記の Cargo コマンドで実行する。

// 【補足】このファイルの役割:
// - macOS 専用の E2E テスト。SwiftUI 製テストアプリを起動し、cua-driver が macOS のアクセシビリティ
//   API（AX API）経由で「読む（ツリー取得・状態検証）」「操作する（クリック・値設定）」を正しく行えるか確かめる。
// - 各テストは共通の流れ（run_case）で動く:
//   1. 権限付与済みのインストール済みデーモンにプロキシ接続する McpDriver を作る
//   2. テストアプリを起動し、タイトルからウィンドウ ID を探す
//   3. 前面配信なら録画開始（背面配信は run_with_background_oracles 内で開始する）
//   4. テスト本体を実行し、Observation（どの判定項目に合格したか）を返す
// - 操作の基本パターン: get_window_state でツリーと snapshot_id を取得 → 目的要素の
//   element_index を ID から引く → click / set_value に snapshot_id と element_index を渡す →
//   少し待ってツリーを再取得し、アプリ側の表示（"counter=1" など）が変わったことを確認する。
// - `#[ignore]` 付きのため通常の cargo test では実行されない。

#![cfg(target_os = "macos")]

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::Duration;

use cua_driver_testkit::ax::{element_index_by_id, has_id, looks_empty};
use cua_driver_testkit::e2e::{
    execute_case, native_background_case, native_foreground_case, native_readonly_case,
    recording_evidence, DriverRoute, Evidence, Observation, OracleKind, Targeting,
};
use cua_driver_testkit::observer::TargetWindow;
use cua_driver_testkit::sentinel::run_with_background_oracles;
use cua_driver_testkit::{harness_app, Driver, McpDriver, ToolResponse};

// 【補足】テストアプリの実行ファイルパス。環境変数 HARNESS_SWIFTUI_APP で .app バンドルの場所を
// 上書きでき（CI で別の場所にビルドした場合など）、無ければ標準の配置場所を使う。
// macOS のアプリは「XXX.app/Contents/MacOS/実行ファイル」というディレクトリ構造になっている。
fn harness_exe() -> PathBuf {
    if let Ok(p) = std::env::var("HARNESS_SWIFTUI_APP") {
        let pb = PathBuf::from(p).join("Contents/MacOS/CuaTestHarness.SwiftUI");
        if pb.exists() {
            return pb;
        }
    }
    harness_app(
        "harness-swiftui",
        "CuaTestHarness.SwiftUI.app/Contents/MacOS/CuaTestHarness.SwiftUI",
    )
}

// 【補足】起動したテストアプリを保持し、スコープを抜けると Drop で kill する（RAII）。
// launch() 後の 900ms 待機は、ウィンドウと AX ツリーが作られるまでの猶予。
// Drop 後の 200ms 待機は、次のテストが起動する前に OS 側のウィンドウ破棄を落ち着かせるため【推測】。
struct Harness {
    _app: Child,
    pid: u32,
}

impl Harness {
    fn launch() -> Self {
        let exe = harness_exe();
        assert!(exe.exists(), "required SwiftUI harness is missing: {exe:?}");
        let app = Command::new(&exe)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap_or_else(|error| panic!("launch SwiftUI harness {exe:?}: {error}"));
        let pid = app.id();
        std::thread::sleep(Duration::from_millis(900));
        Self { _app: app, pid }
    }
}

impl Drop for Harness {
    fn drop(&mut self) {
        let _ = self._app.kill();
        let _ = self._app.wait();
        std::thread::sleep(Duration::from_millis(200));
    }
}

// 【補足】アクセシビリティツリーのみ（capture_mode: "ax"）でウィンドウ状態を取得する。
// 応答には要素一覧（[index] と id=... を含むテキスト）と、後続の操作に渡す snapshot_id が入る。
fn snapshot_elements(driver: &mut McpDriver, pid: u32, window_id: u64) -> ToolResponse {
    driver.call(
        "get_window_state",
        serde_json::json!({
            "pid": pid as i64,
            "window_id": window_id,
            "capture_mode": "ax"
        }),
    )
}

// 【補足】全テスト共通の実行枠。ケース宣言 case を execute_case に渡し、ドライバー起動・アプリ起動・
// ウィンドウ探索をしてからテスト本体 test(pid, window_id, driver) を呼ぶ。
// 背面配信（Background）のケースでは、前面監視ウィンドウを置いてから録画したいので、ここでは録画を始めない。
// `impl FnOnce(...)` は「1 回だけ呼べるクロージャ（ラムダ）」を受け取る引数型。
fn run_case(
    case: cua_driver_testkit::e2e::CaseSpec,
    test: impl FnOnce(u32, u64, &mut McpDriver) -> Observation,
) {
    let cell_id = case.cell_id.clone();
    let delivery = case.delivery;
    execute_case(case, |evidence| {
        let mut driver = McpDriver::spawn_macos_daemon_proxy_named(&cell_id)
            .expect("start installed macOS daemon proxy");
        *evidence = recording_evidence(driver.recording_dir());
        let harness = Harness::launch();
        let (wid, _) = driver
            .find_window(harness.pid as i64, "CuaTestHarness SwiftUI")
            .expect("SwiftUI main window not found");
        if delivery != cua_driver_testkit::e2e::Delivery::Background {
            driver.start_behavior_recording();
        }
        test(harness.pid, wid, &mut driver)
    });
}

// 【補足】前面配信（ウィンドウを前面に出して操作してよい）ケースの実行枠。
// 本体が panic せず終われば、アプリ状態（FixtureState）の検証に合格したとみなす。
fn run_foreground_case(action: &str, test: impl FnOnce(u32, u64, &mut McpDriver)) {
    run_case(
        native_foreground_case("swiftui", action, Targeting::Ax, DriverRoute::MacosAxAction),
        |pid, wid, driver| {
            test(pid, wid, driver);
            Observation::delivered_with_fixture_state(Vec::new())
        },
    );
}

// 【補足】背面配信（ユーザーの前面作業を邪魔せずに操作する）ケースの実行枠。
// run_with_background_oracles が前面監視ウィンドウ（sentinel）で対象を覆った状態で本体を実行し、
// フォーカスを奪っていない・入力が漏れていない・カーソルが動いていない等の判定結果（passed）を返す。
// それにアプリ状態（FixtureState）を加えて Observation とする。
fn run_background_case(
    action: &str,
    route: DriverRoute,
    test: impl FnOnce(u32, u64, &mut McpDriver),
) {
    run_case(
        native_background_case("swiftui", action, Targeting::Ax, route),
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

// 【補足】スモークテスト（最低限動くかの確認）。AX ツリーが空でなく、操作対象の主要ボタン・入力欄の
// ID がすべて見え、本文テキストの目印も含まれていることを確認する。これが通らないと他のテストも無意味。
#[test]
#[ignore]
fn harness_swiftui_smoke() {
    run_case(
        native_readonly_case(
            "swiftui",
            "ax_tree",
            Targeting::Ax,
            DriverRoute::AxRead,
            vec![OracleKind::AxState],
        ),
        |pid, wid, driver| {
            let snap = snapshot_elements(driver, pid, wid);
            assert!(
                !looks_empty(snap.tree_text()),
                "required SwiftUI AX tree is empty"
            );
            let text = snap.tree_text();
            println!("snapshot:\n{text}");

            // SwiftUI Text views render as AXStaticText leaves and don't propagate
            // accessibilityIdentifier into the AX tree's identifier slot (same
            // quirk as AppKit's NSTextField label mode + WPF's TextBlock). Assert
            // on text content for labels, AX-id only for actionable controls.
            // SwiftUI の Text は AXStaticText の末端要素として現れ、
            // accessibilityIdentifier が AX ツリーの識別子に反映されない。AppKit の
            // ラベル用 NSTextField や WPF の TextBlock と同じ特性。ラベルはテキストの
            // 内容を検証し、AX の ID を検証するのは操作可能なコントロールだけにする。
            for aid in [
                "btn-increment",
                "btn-reset",
                "txt-input",
                "btn-open-popover",
                "btn-exit",
            ] {
                assert!(
                    has_id(snap.tree_text(), aid),
                    "missing AX identifier {aid} in SwiftUI snapshot"
                );
            }

            assert!(
                text.contains("HARNESS_TEXT_MARKER_v1"),
                "text_body marker not in SwiftUI snapshot"
            );
            Observation::delivered(vec![OracleKind::AxState], Evidence::default())
        },
    );
}

// 【補足】verify_state ツール（期待する UI 状態を宣言し、満たされるまで待って検証する）を確認する。
// 期待値: ウィンドウが存在／"Increment" ボタンが存在して有効／"I agree" 要素が存在して未選択。
// stable_samples: 2 は「連続 2 回のサンプルで条件を満たす」ことを要求し、一瞬だけ満たした状態を
// 成功扱いしないための設定。結果が satisfied・stable=true・samples>=2 で、最終状態の PNG 画像
// （エージェントが目視確認に使う証跡）が付いていることまで検証する。
#[test]
#[ignore]
fn harness_swiftui_verify_state() {
    run_case(
        native_readonly_case(
            "swiftui",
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
                "SwiftUI verify_state failed: {}",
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

// 【補足】背面配信のクリック。"btn-increment" に AX の press アクション（座標クリックではなく
// アクセシビリティ API でボタンを押す）を背面モードで送り、表示が counter=0 → counter=1 になることを確認する。
#[test]
#[ignore]
fn harness_swiftui_counter_background() {
    run_background_case(
        "left_click",
        DriverRoute::MacosAxAction,
        |pid, wid, driver| {
            let pre = snapshot_elements(driver, pid, wid);
            assert!(pre.tree_text().contains("counter=0"));
            let index = element_index_by_id(pre.tree_text(), "btn-increment")
                .expect("btn-increment element_index not found");
            let response = driver.call(
                "click",
                serde_json::json!({
                    "pid": pid as i64,
                    "window_id": wid,
                    "element_index": index,
                    "snapshot_id": pre.snapshot_id(),
                    "action": "press",
                    "delivery_mode": "background"
                }),
            );
            assert!(
                !response.is_error(),
                "SwiftUI counter click failed: {}",
                response.text()
            );
            std::thread::sleep(Duration::from_millis(200));
            assert!(
                snapshot_elements(driver, pid, wid)
                    .tree_text()
                    .contains("counter=1"),
                "SwiftUI background AX click did not advance counter"
            );
        },
    );
}

// 【補足】背面配信の値設定。TextField（txt-input）に AX の値設定で "swiftui-cua" を書き込み、
// その内容がツリーに現れる（ミラー表示の Text 等に反映される）ことを確認する。キー入力を使わないので
// フォーカス移動なしで入力できる経路（MacosAxValue）の検証になる。
#[test]
#[ignore]
fn harness_swiftui_set_value_background() {
    run_background_case(
        "set_value",
        DriverRoute::MacosAxValue,
        |pid, wid, driver| {
            let pre = snapshot_elements(driver, pid, wid);
            let index = element_index_by_id(pre.tree_text(), "txt-input")
                .expect("txt-input element_index not found");
            let response = driver.call(
                "set_value",
                serde_json::json!({
                    "pid": pid as i64,
                    "window_id": wid,
                    "element_index": index,
                    "snapshot_id": pre.snapshot_id(),
                    "value": "swiftui-cua"
                }),
            );
            assert!(
                !response.is_error(),
                "SwiftUI set_value failed: {}",
                response.text()
            );
            std::thread::sleep(Duration::from_millis(200));
            assert!(
                snapshot_elements(driver, pid, wid)
                    .tree_text()
                    .contains("swiftui-cua"),
                "SwiftUI background AX value did not reach the field"
            );
        },
    );
}

/// Popover activation: click the trigger and verify fixture-owned state changes.
/// Transient-window AX discovery is observed separately so it cannot hide a
/// correctly delivered action.
///
/// ポップオーバーを開くボタンをクリックし、フィクスチャー自身の状態が
/// 変わることを確認する。一時ウィンドウを AX から見つけられるかは
/// 別途観測し、操作が正しく届いたかを独立して判断できるようにする。
///
/// 【補足】判定の考え方:
/// 1. 開く前: ポップオーバー本体の目印 POPOVER_MARKER_v1 が無く、アプリの状態表示が popover_open=false。
/// 2. トリガーボタンを前面モードで press する。
/// 3. 最大 3 秒、メインウィンドウの popover_open=true を待つ（これが合否の本体）。
///    同時に、同じ PID の別ウィンドウ（ポップオーバーは一時的な別ウィンドウとして出る）も走査して目印を探す。
/// 4. 目印が見つからなくても失敗にはせず警告ログだけ出す。macOS の AX では一時パネルが列挙されない
///    ことがあり、それは「操作が届かなかった」こととは別問題なので合否を分けている。
#[test]
#[ignore]
fn harness_swiftui_popover_foreground() {
    run_foreground_case("popover_open", |pid, wid, driver| {
        let snap_pre = snapshot_elements(driver, pid, wid);
        assert!(
            !looks_empty(snap_pre.tree_text()),
            "required SwiftUI AX tree is empty"
        );
        // Verify popover body is NOT yet in the tree.
        // ポップオーバー本体がまだツリーに含まれていないことを確認する。
        let pre_text = snap_pre.tree_text().to_owned();
        assert!(
            !pre_text.contains("POPOVER_MARKER_v1"),
            "popover body unexpectedly present BEFORE open"
        );
        assert!(
            pre_text.contains("popover_open=false"),
            "popover state was not false before open"
        );

        let trigger_idx = element_index_by_id(snap_pre.tree_text(), "btn-open-popover")
            .expect("popover trigger not found");
        let click = driver.call(
            "click",
            serde_json::json!({
                "pid": pid as i64,
                "window_id": wid,
                "element_index": trigger_idx,
                "snapshot_id": snap_pre.snapshot_id(),
                "action": "press",
                "delivery_mode": "foreground"
            }),
        );
        assert!(
            !click.is_error(),
            "SwiftUI popover click failed: {}",
            click.text()
        );
        println!("popover trigger click: {}", click.text());

        // First prove the button action reached SwiftUI's state independently
        // of whether AX can enumerate the transient panel.
        // AX で一時パネルを列挙できるかとは独立に、
        // まずボタン操作が SwiftUI の状態に反映されたことを確かめる。
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        let mut state_open = false;
        let mut found_marker = false;
        while !state_open && std::time::Instant::now() < deadline {
            let owner = snapshot_elements(driver, pid, wid);
            state_open = owner.tree_text().contains("popover_open=true");
            found_marker = owner.tree_text().contains("POPOVER_MARKER_v1");
            let resp = driver.call("list_windows", serde_json::json!({ "pid": pid as i64 }));
            if let Some(wins) = resp.structured()["windows"].as_array() {
                for w in wins {
                    if let Some(other_wid) = w["window_id"].as_u64() {
                        if other_wid == wid {
                            continue;
                        }
                        let s = snapshot_elements(driver, pid, other_wid);
                        if s.tree_text().contains("POPOVER_MARKER_v1") {
                            found_marker = true;
                            break;
                        }
                    }
                }
            }
            if !state_open {
                std::thread::sleep(Duration::from_millis(100));
            }
        }
        assert!(state_open, "popover trigger did not change fixture state");
        if !found_marker {
            eprintln!(
                "SwiftUI popover opened, but its transient panel remains absent from targeted AX enumeration"
            );
        }
    });
}
