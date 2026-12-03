//! TextEdit background-delivery integration check for macOS.
//!
//! Covers the `{path, verified}` structured outcome on a real Cocoa app.
//!
//! The schema contract lives in `protocol_schema_test.rs`. This installed-app
//! check runs in the canonical logged-in macOS desktop lane.
//!
//! macOS の TextEdit にバックグラウンドで入力が届くことを確かめる統合テスト。
//!
//! 実際の Cocoa アプリを使って、構造化された結果 `{path, verified}` を検証する。
//!
//! スキーマの契約は `protocol_schema_test.rs` にある。このインストール済みアプリの
//! 検証は、標準の macOS テストでログイン済みのデスクトップを使って実行する。

#![cfg(target_os = "macos")]

// 【補足】このファイルの役割: 本物の TextEdit に対し、type_text を delivery_mode="background"（前面に出さない）で
// 実行したとき、次の 3 点が成り立つことを確認する。
//   1. 入力がアクセシビリティ（AX）API の値書き込みで届く（action_route = "accessibility"）。
//   2. ドライバーが書いた値を読み戻して確認済み（action_effect = "confirmed"、evidence に value_readback）。
//   3. その間、ユーザー側の前面ウィンドウのフォーカス・重なり順・カーソルを乱さず、入力も漏らさない。
// 「ladder（はしご）」は、ドライバーが入力経路を優先順に試す仕組みのこと（AX 書き込み → 合成キー入力 … の順）。
// ネイティブ Cocoa の入力欄なら最上段の AX 書き込みで成功するはず、というのがこのテストの期待値。

// ── End-to-end ladder behavior (interactive; needs a GUI session) ────────────
// 優先順に試す入力経路の動作を通しで検証する（対話型。GUI セッションが必要）。

/// On a NATIVE Cocoa field (TextEdit), `delivery_mode:"background"` lands via the
/// AX value-write and the driver confirms it with accessibility read-back. This is
/// the driver-verifiable happy path — no foreground needed, no screenshot needed.
///
/// TextEdit のネイティブ Cocoa 入力欄では、`delivery_mode:"background"` の入力が AX 経由の
/// 値の書き込みで届き、その値をアクセシビリティ API から読み戻して確認できる。
/// 前面表示やスクリーンショットを必要とせず、ドライバー自身で成否を検証できる正常系である。
#[test]
#[ignore]
fn background_type_on_native_cocoa_is_ax_verified() {
    use cua_driver_testkit::e2e::{
        execute_case, recording_evidence, CaseSpec, Delivery, DriverRoute, Observation, OracleKind,
        Scope, Targeting,
    };
    use cua_driver_testkit::observer::TargetWindow;
    use cua_driver_testkit::sentinel::run_with_background_oracles;
    use cua_driver_testkit::{Driver, McpDriver};

    let cell_id = "macos-textedit-type-text-ax-background";
    let case = CaseSpec::delivered(
        cell_id,
        "textedit",
        "appkit",
        "type_text",
        Targeting::Ax,
        Delivery::Background,
        Scope::Window,
        DriverRoute::MacosAxValue,
        vec![
            OracleKind::AxState,
            OracleKind::Focus,
            OracleKind::ZOrder,
            OracleKind::Cursor,
            OracleKind::NoLeakedInput,
        ],
    );
    execute_case(case, |evidence| {
        let mut driver = McpDriver::spawn_macos_daemon_proxy_named(cell_id)
            .expect("start installed macOS daemon proxy");
        *evidence = recording_evidence(driver.recording_dir());

        // Launch TextEdit and open a blank document.
        // TextEdit を起動して空の文書を開く。
        let launch = driver.call(
            "launch_app",
            serde_json::json!({ "bundle_id": "com.apple.TextEdit" }),
        );
        assert!(
            !launch.is_error(),
            "could not launch TextEdit: {}",
            launch.text()
        );
        let pid = launch.structured()["pid"].as_i64().expect("TextEdit pid");
        let mut windows = launch.structured()["windows"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        assert!(!windows.is_empty(), "TextEdit opened no window");

        // TextEdit can retain an off-screen restoration window alongside the
        // visible blank document. WindowServer does not guarantee their order,
        // so prefer visible windows and select the one that actually exposes
        // the editor instead of assuming `windows[0]` is the document.
        // TextEdit では、画面に見えている空の文書のほかに、復元されたウィンドウが画面外に残ることが
        // ある。WindowServer はその順序を保証しないため、`windows[0]` が文書だと仮定せず、
        // 表示されているウィンドウを優先して、実際にエディターを公開しているものを選ぶ。
        // 【補足】sort_by_key は false < true の順に並べるので、`!is_on_screen` をキーにすると表示中のウィンドウが先頭に来る。
        // その後 find_map で各ウィンドウの AX ツリー（capture_mode="ax"）を取得し、最初に AXTextArea（本文の入力欄）を
        // 持つウィンドウの (window_id, element_index, snapshot_id) を採用する。
        // snapshot_id は「どの時点の要素一覧に基づく element_index か」を示し、type_text に渡すことで
        // 古い番号で別の要素を操作してしまう事故をドライバー側で防げる。
        windows.sort_by_key(|window| !window["is_on_screen"].as_bool().unwrap_or(false));
        let (wid, el, snapshot_id) = windows
            .iter()
            .filter_map(|window| window["window_id"].as_u64())
            .find_map(|window_id| {
                let state = driver.call(
                    "get_window_state",
                    serde_json::json!({
                        "pid": pid,
                        "window_id": window_id,
                        "capture_mode": "ax"
                    }),
                );
                state.structured()["elements"]
                    .as_array()
                    .and_then(|elements| {
                        elements
                            .iter()
                            .find(|element| element["role"] == "AXTextArea")
                            .and_then(|element| element["element_index"].as_u64())
                    })
                    .map(|element_index| (window_id, element_index, state.snapshot_id().to_owned()))
            })
            .expect("TextEdit opened no window containing an AXTextArea");

        // 【補足】run_with_background_oracles（testkit の sentinel.rs）は、前面に監視用ウィンドウを置いて対象を隠したうえで
        // クロージャ内の操作を実行し、Focus / ZOrder / Cursor / NoLeakedInput の各判定に合格したものを passed として返す。
        // 1 つでも乱れがあれば Err になり、ここで panic（テスト失敗）する。
        let (typed, mut passed) = run_with_background_oracles(
            &mut driver,
            TargetWindow {
                pid: pid as u32,
                native_id: wid,
            },
            |driver| {
                driver.call(
                    "type_text",
                    serde_json::json!({
                        "pid": pid, "window_id": wid, "element_index": el,
                        "snapshot_id": snapshot_id,
                        "text": "ladder", "delivery_mode": "background"
                    }),
                )
            },
        )
        .unwrap_or_else(|error| panic!("background TextEdit contract failed: {error}"));
        assert!(!typed.is_error(), "type_text errored: {}", typed.text());
        assert_eq!(
            typed.action_route(),
            Some("accessibility"),
            "native Cocoa field should land via AX: {}",
            typed.text()
        );
        assert_eq!(
            typed.action_effect(),
            Some("confirmed"),
            "AX write should be confirmed by read-back: {}",
            typed.text()
        );
        assert_eq!(
            typed.structured()["evidence"][0]["kind"],
            "value_readback",
            "confirmed actions must expose publishable evidence: {}",
            typed.text()
        );
        passed.push(OracleKind::AxState);
        Observation::delivered(passed, Default::default())
    });
}
