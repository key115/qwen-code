//! Evidence-bearing native GTK3 harness catalog for Linux.
//!
//! GTK exposes accessibility through ATK -> AT-SPI. The Linux snapshot has no
//! AutomationId/AXIdentifier field, so actionable controls publish their
//! scenario id as their accessible name and this test addresses them by name.
//!
//! Requires a Linux desktop, AT-SPI, GTK3, PyGObject, and the fixture built by
//! `tests/fixtures/build/linux.sh`. The canonical lane runs this target with:
//!   cargo test -p cua-driver --test harness_gtk3_test -- --ignored --nocapture --test-threads=1
//!
//! Linux のネイティブ GTK3 ハーネスで、各シナリオの結果を観測して検証するテスト一覧。
//!
//! GTK は ATK から AT-SPI を介してアクセシビリティ情報を提供する。Linux の
//! スナップショットには AutomationId や AXIdentifier がないため、操作可能なコントロールは
//! シナリオ ID をアクセシブル名として公開し、テストではその名前で指定する。
//!
//! Linux デスクトップ、AT-SPI、GTK3、PyGObject と、
//! `tests/fixtures/build/linux.sh` でビルドしたフィクスチャーが必要。
//! 標準のテスト環境では上記の Cargo コマンドでこのターゲットを実行する。

// 【補足】このファイルの役割:
// - Linux の GTK3 製テストアプリ（PyGObject で書かれた fixture）を相手に、cua-driver の各操作
//   （クリック・文字入力・値設定・キー・ホットキー・スクロール・ドラッグ・ポップオーバー等）を
//   「AX 指定 / 座標（PX）指定」×「前面 / 背面配信」の組み合わせで網羅的に検証する E2E テスト。
// - 構成:
//   1. 共通ヘルパー（launch / snapshot / element_index / element_rect / wait_for_state など）
//   2. 個別シナリオのテスト（終了済みアプリの拒否、query による絞り込み、修飾キー付きクリック、
//      古い element_token の拒否、メニュー呼び出し、AX ツリー、verify_state）
//   3. 「カタログ」: Operation（何をするか）と CatalogRow（どの指定方法・配信方式・経路で行うか）の表を
//      catalog_test! マクロで 1 行 = 1 テスト関数に展開する。
// - 合否は「アプリ自身が画面に表示する状態文字列」（例: counter=1、mirror=ax-typed）で判定する。
//   fixture は自分の状態をラベルとして AT-SPI ツリーに出すので、ツリーを読めば状態が分かる。
// - 背面配信でフォーカスが必要な操作（キー入力等）は、X11 では「正直に拒否する」のが仕様。
//   その場合は拒否コード background_unavailable と「アプリ状態が変わっていないこと」を検証する。
// - `--test-threads=1` で直列実行するのは、すべてのテストが同じデスクトップを奪い合うため。

#![cfg(target_os = "linux")]

use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use cua_driver_testkit::e2e::{
    execute_case, native_background_case, native_foreground_case, native_readonly_case,
    recording_evidence, CaseSpec, Delivery, DisplayServer, DriverRoute, Evidence, Observation,
    OracleKind, RefusalCode, Targeting,
};
use cua_driver_testkit::observer::TargetWindow;
use cua_driver_testkit::sentinel::run_with_background_oracles;
use cua_driver_testkit::{ax, harness_app, Driver, McpDriver, ToolResponse};

fn harness_exe() -> std::path::PathBuf {
    if let Ok(path) = std::env::var("HARNESS_GTK3_EXE") {
        let path = std::path::PathBuf::from(path);
        if path.exists() {
            return path;
        }
    }
    harness_app("harness-gtk3", "CuaTestHarness.Gtk3")
}

// 【補足】GTK3 アプリを起動し、タイトル "CuaTestHarness GTK3" のウィンドウが出るまで（最大 12 秒）待つ。
// 見つかった PID を reaper に登録して後始末対象にし、AT-SPI ツリーの構築を待つため 500ms 置いてから返す。
// fixture は Python スクリプトなので、起動した子プロセスとウィンドウの PID が一致しない可能性に備えて
// track_pid でも登録している【推測】。
fn launch(driver: &mut McpDriver) -> (u32, u64) {
    let exe = harness_exe();
    assert!(exe.exists(), "required GTK3 harness is missing: {exe:?}");
    driver
        .reaper()
        .spawn(
            Command::new(&exe)
                .stdout(Stdio::inherit())
                .stderr(Stdio::inherit()),
        )
        .unwrap_or_else(|error| panic!("launch GTK3 harness {exe:?}: {error}"));

    let deadline = Instant::now() + Duration::from_secs(12);
    while Instant::now() < deadline {
        let response = driver.call("list_windows", serde_json::json!({}));
        if let Some(windows) = response.structured()["windows"].as_array() {
            for window in windows {
                if window["title"]
                    .as_str()
                    .unwrap_or("")
                    .contains("CuaTestHarness GTK3")
                {
                    let pid = window["pid"].as_u64().unwrap_or(0) as u32;
                    let window_id = window["window_id"].as_u64().unwrap_or(0);
                    if pid != 0 && window_id != 0 {
                        driver.reaper().track_pid(pid);
                        std::thread::sleep(Duration::from_millis(500));
                        return (pid, window_id);
                    }
                }
            }
        }
        std::thread::sleep(Duration::from_millis(400));
    }
    panic!("required GTK3 harness window never appeared");
}

fn snapshot(driver: &mut McpDriver, pid: u32, window_id: u64) -> ToolResponse {
    driver.call(
        "get_window_state",
        serde_json::json!({ "pid": pid as i64, "window_id": window_id }),
    )
}

// 【補足】ツリーのテキストから、name を含む要素行の [index] を探す。Linux には AutomationId 相当が無いため
// fixture はシナリオ ID（例: btn-increment）をアクセシブル名にしており、名前の部分一致で探せる。
fn element_index(state: &ToolResponse, name: &str) -> u64 {
    ax::element_index_containing(state.tree_text(), name).unwrap_or_else(|| {
        panic!(
            "{name:?} not found in GTK3 AT-SPI tree:\n{}",
            state.tree_text()
        )
    })
}

// 【補足】element_token は「どのスナップショットのどの要素か」を 1 つの文字列で表す識別子。
// snapshot_id + element_index の組の代わりに click などへ渡せる。構造化結果の elements 配列から
// element_index が一致する要素を探して取り出す。
fn element_token(state: &ToolResponse, name: &str) -> String {
    let index = element_index(state, name);
    state.structured()["elements"]
        .as_array()
        .and_then(|elements| {
            elements
                .iter()
                .find(|element| element["element_index"].as_u64() == Some(index))
        })
        .and_then(|element| element["element_token"].as_str())
        .unwrap_or_else(|| panic!("{name:?} element_token not found"))
        .to_owned()
}

// 【補足】座標（PX）指定の操作用に、要素の矩形をスクリーンショット画像上の座標 (x, y, 幅, 高さ) に変換する。
// 1. AT-SPI が報告する要素の frame（画面座標）を取り出す。
// 2. list_windows からウィンドウの画面上の位置と大きさを得る。
// 3. 倍率 = 画像サイズ / ウィンドウサイズ を求め、(要素位置 - ウィンドウ位置) × 倍率 で画像座標にする。
// 4. 要素の中心が画像内に収まっていることを確認する（外れていればクリック位置が誤っている）。
// click ツールなどの x/y は「スクリーンショット上の座標」で指定する契約なので、この変換が必要。
fn element_rect(
    driver: &mut McpDriver,
    pid: u32,
    window_id: u64,
    state: &ToolResponse,
    name: &str,
) -> (f64, f64, f64, f64) {
    let index = element_index(state, name);
    let elements = state.structured()["elements"]
        .as_array()
        .expect("PX targeting requires structured GTK3 elements");
    let target = elements
        .iter()
        .find(|element| element["element_index"].as_u64() == Some(index))
        .and_then(|element| element["frame"].as_object())
        .unwrap_or_else(|| panic!("GTK3 element [{index}] {name:?} has no frame"));
    let windows = driver.call("list_windows", serde_json::json!({ "pid": pid as i64 }));
    let window = windows.structured()["windows"]
        .as_array()
        .and_then(|windows| {
            windows
                .iter()
                .find(|window| window["window_id"].as_u64() == Some(window_id))
        })
        .unwrap_or_else(|| panic!("GTK3 window {window_id} disappeared before PX targeting"));

    let window_width = window["width"].as_f64().unwrap_or(0.0);
    let window_height = window["height"].as_f64().unwrap_or(0.0);
    let screenshot_width = state.structured()["screenshot_width"]
        .as_f64()
        .expect("PX targeting requires screenshot_width");
    let screenshot_height = state.structured()["screenshot_height"]
        .as_f64()
        .expect("PX targeting requires screenshot_height");
    assert!(
        window_width > 0.0 && window_height > 0.0,
        "GTK3 top-level frame has invalid geometry: {window:?}"
    );
    let scale_x = screenshot_width / window_width;
    let scale_y = screenshot_height / window_height;
    let x = (target["x"].as_f64().unwrap_or(0.0) - window["x"].as_f64().unwrap_or(0.0)) * scale_x;
    let y = (target["y"].as_f64().unwrap_or(0.0) - window["y"].as_f64().unwrap_or(0.0)) * scale_y;
    let width = target["w"].as_f64().unwrap_or(0.0) * scale_x;
    let height = target["h"].as_f64().unwrap_or(0.0) * scale_y;
    assert!(
        width > 0.0
            && height > 0.0
            && x + width / 2.0 >= 0.0
            && y + height / 2.0 >= 0.0
            && x + width / 2.0 < screenshot_width
            && y + height / 2.0 < screenshot_height,
        "GTK3 PX target {name:?} is outside the capture: rect=({x},{y},{width},{height}) capture=({screenshot_width},{screenshot_height})"
    );
    (x, y, width, height)
}

// 【補足】ツリーに状態文字列 expected（例: "counter=1"）が現れるまで最大 4 秒ポーリングする。
// 失敗時は、ツリー全文ではなく "=" や "MARKER" を含む行（＝fixture の状態表示）だけを抜き出して
// エラーメッセージにし、原因を読みやすくしている。
fn wait_for_state(driver: &mut McpDriver, pid: u32, window_id: u64, expected: &str) -> String {
    let deadline = Instant::now() + Duration::from_secs(4);
    let mut last = String::new();
    while Instant::now() < deadline {
        last = snapshot(driver, pid, window_id).tree_text().to_owned();
        if last.contains(expected) {
            return last;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    let relevant = last
        .lines()
        .filter(|line| line.contains('=') || line.contains("MARKER"))
        .collect::<Vec<_>>()
        .join(" / ");
    panic!("fixture state never contained {expected:?}; final state: {relevant}");
}

// 【補足】"scroll_offset=" のような key の直後に続く数字を読み取る。例: "scroll_offset=42 ..." → Some(42)。
// `?` 演算子は「None なら即 None を返す」の省略記法（Java の Optional チェーンに近い）。
fn state_number(text: &str, key: &str) -> Option<u64> {
    let start = text.find(key)? + key.len();
    let digits = text[start..]
        .chars()
        .take_while(char::is_ascii_digit)
        .collect::<String>();
    digits.parse().ok()
}

// 【補足】key の数値が 0 より大きくなるまで待つ。スクロール量やドラッグ量は環境（DPI・速度）で
// 正確な値が変わるため、「動いたかどうか」だけを判定する。
fn wait_for_positive_state(driver: &mut McpDriver, pid: u32, window_id: u64, key: &str) -> String {
    let deadline = Instant::now() + Duration::from_secs(4);
    let mut last = String::new();
    while Instant::now() < deadline {
        last = snapshot(driver, pid, window_id).tree_text().to_owned();
        if state_number(&last, key).is_some_and(|value| value > 0) {
            return last;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    panic!("fixture state {key:?} never became positive; final tree:\n{last}");
}

// 【補足】ポップオーバーの中身（目印 POPOVER_MARKER_v1）がアクセシビリティツリーに現れることを確認する。
// GTK のポップオーバーはメインウィンドウ内に出る場合と別ウィンドウとして出る場合があるため、
// メインウィンドウと、同じ PID の他のウィンドウの両方を最大 4 秒探す。
fn assert_popover_marker(driver: &mut McpDriver, pid: u32, main_window_id: u64) {
    let deadline = Instant::now() + Duration::from_secs(4);
    while Instant::now() < deadline {
        if snapshot(driver, pid, main_window_id)
            .tree_text()
            .contains("POPOVER_MARKER_v1")
        {
            return;
        }
        let windows = driver.call("list_windows", serde_json::json!({}));
        if let Some(windows) = windows.structured()["windows"].as_array() {
            for window in windows {
                let window_id = window["window_id"].as_u64().unwrap_or(0);
                if window["pid"].as_u64() == Some(pid as u64)
                    && window_id != 0
                    && window_id != main_window_id
                    && snapshot(driver, pid, window_id)
                        .tree_text()
                        .contains("POPOVER_MARKER_v1")
                {
                    return;
                }
            }
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    panic!("GTK3 popover opened but POPOVER_MARKER_v1 was not exposed");
}

// 【補足】全テスト共通の実行枠。ソースからビルドしたドライバーを起動 → アプリ起動 → （背面配信以外なら）
// 録画開始 → 本体実行。背面配信ケースの録画は run_with_background_oracles が監視ウィンドウ設置後に始める。
fn run_case(case: CaseSpec, test: impl FnOnce(u32, u64, &mut McpDriver) -> Observation) {
    let cell_id = case.cell_id.clone();
    let delivery = case.delivery;
    execute_case(case, |evidence| {
        let mut driver = McpDriver::spawn_named(&cell_id).expect("start source-built Linux driver");
        *evidence = recording_evidence(driver.recording_dir());
        let (pid, window_id) = launch(&mut driver);
        if delivery != Delivery::Background {
            driver.start_behavior_recording();
        }
        test(pid, window_id, &mut driver)
    });
}

// 【補足】終了したアプリ（古い PID / window_id）を指定したときの挙動を確認する。
// 1. アプリを起動してスナップショットが取れることを確認 → kill_app ツールで終了させる。
// 2. list_windows からその PID のウィンドウが消えるまで最大 5 秒待つ。
// 3. 古い PID で get_window_state すると "stale or no longer running" エラーになり、しかも 1 秒未満で
//    返ること（タイムアウトまで待たされない＝fail fast）を確認する。
// 4. アプリを再起動すると、新しい PID でツリーが正常に取れること（ドライバー内部のキャッシュ等が
//    古い対象に引きずられず回復すること）を確認する。
#[test]
#[ignore]
fn harness_gtk3_rejects_exited_target_and_recovers_with_fresh_app() {
    let case: CaseSpec = native_readonly_case(
        "gtk3",
        "stale_target_recovery",
        Targeting::Ax,
        DriverRoute::AxRead,
        vec![OracleKind::AxState],
    );
    let cell_id = case.cell_id.clone();
    execute_case(case, |evidence| {
        let mut driver = McpDriver::spawn_named(&cell_id).expect("start source-built Linux driver");
        *evidence = recording_evidence(driver.recording_dir());
        let (stale_pid, stale_window_id) = launch(&mut driver);
        assert!(
            !snapshot(&mut driver, stale_pid, stale_window_id).is_error(),
            "initial GTK3 snapshot failed"
        );

        let killed = driver.call("kill_app", serde_json::json!({ "pid": stale_pid as i64 }));
        assert!(!killed.is_error(), "kill_app failed: {}", killed.text());

        let exit_deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < exit_deadline {
            let windows = driver.call(
                "list_windows",
                serde_json::json!({ "pid": stale_pid as i64 }),
            );
            let still_listed = windows.structured()["windows"]
                .as_array()
                .is_some_and(|windows| !windows.is_empty());
            if !still_listed {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }

        let started = Instant::now();
        let stale = driver.call(
            "get_window_state",
            serde_json::json!({
                "pid": stale_pid as i64,
                "window_id": stale_window_id,
                "include_screenshot": false
            }),
        );
        assert!(
            stale.is_error(),
            "exited target unexpectedly snapshot: {}",
            stale.text()
        );
        assert!(
            stale.text().contains("stale or no longer running"),
            "unexpected stale-target error: {}",
            stale.text()
        );
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "stale target did not fail fast: {:?}",
            started.elapsed()
        );

        let (fresh_pid, fresh_window_id) = launch(&mut driver);
        driver.start_behavior_recording();
        let fresh = snapshot(&mut driver, fresh_pid, fresh_window_id);
        assert!(
            !fresh.is_error(),
            "fresh GTK3 snapshot failed: {}",
            fresh.text()
        );
        assert!(
            fresh.tree_text().contains("btn-increment"),
            "fresh GTK3 accessibility tree did not recover:\n{}",
            fresh.tree_text()
        );
        Observation::delivered(vec![OracleKind::AxState], Evidence::default())
    });
}

// 【補足】get_window_state の query 引数で要素を絞り込めることを確認する。
// 返された要素数（returned_element_count）が elements 配列の長さと一致し、全要素数（total_element_count）
// より少ない（＝実際に絞り込まれた）こと、絞り込み後も btn-increment の element_token が取れることを検証する。
// LLM に渡すツリーを小さくしてトークン（コンテキスト）を節約するための機能。
#[test]
#[ignore]
fn harness_gtk3_query_projects_structured_elements() {
    run_case(
        native_readonly_case(
            "gtk3",
            "query_projection",
            Targeting::Ax,
            DriverRoute::AxRead,
            vec![OracleKind::AxState],
        ),
        |pid, window_id, driver| {
            let response = driver.call(
                "get_window_state",
                serde_json::json!({
                    "pid": pid,
                    "window_id": window_id,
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
            let _ = element_token(&response, "btn-increment");
            Observation::delivered(vec![OracleKind::AxState], Evidence::default())
        },
    );
}

// 【補足】修飾キー付きクリック（Ctrl+クリック）で複数選択できることを確認する。
// alpha を普通にクリック → selection=alpha、beta を Ctrl 付きでクリック → selection=alpha,beta。
// 修飾キーが届かないと beta だけの選択に置き換わるので検出できる。経路は X11 の XTest（前面配信）。
#[test]
#[ignore]
fn harness_gtk3_modified_click_preserves_selection() {
    let case = {
        native_foreground_case(
            "gtk3",
            "modified_click_selection",
            Targeting::Ax,
            DriverRoute::LinuxXTest,
        )
    };
    run_case(case, |pid, window_id, driver| {
        let first = snapshot(driver, pid, window_id);
        {}

        let alpha = element_token(&first, "selection-alpha");
        let select_alpha = driver.call(
            "click",
            serde_json::json!({
                "pid": pid as i64,
                "window_id": window_id,
                "element_token": alpha,
                "delivery_mode": "foreground"
            }),
        );
        assert!(
            !select_alpha.is_error(),
            "select alpha failed: {}",
            select_alpha.text()
        );
        wait_for_state(driver, pid, window_id, "selection=alpha");

        let second = snapshot(driver, pid, window_id);
        let beta = element_token(&second, "selection-beta");
        let add_beta = driver.call(
            "click",
            serde_json::json!({
                "pid": pid as i64,
                "window_id": window_id,
                "element_token": beta,
                "delivery_mode": "foreground",
                "modifier": ["ctrl"]
            }),
        );
        assert!(
            !add_beta.is_error(),
            "modified click failed: {}",
            add_beta.text()
        );
        wait_for_state(driver, pid, window_id, "selection=alpha,beta");
        Observation::delivered_with_fixture_state(Vec::new())
    });
}

// 【補足】古いスナップショットの element_token を使った操作は拒否されることを確認する。
// 1 回目のスナップショットでトークンを取得 → もう一度スナップショットを取る（トークンが古くなる）→
// 古いトークンで click → refusal.code が stale_element_token で拒否され、counter=0 のまま（誤操作なし）。
// UI が変わった後に古い番号で別の要素を押してしまう事故を防ぐための仕様。
#[test]
#[ignore]
fn harness_gtk3_stale_element_token_fails_closed() {
    run_case(
        native_readonly_case(
            "gtk3",
            "stale_element_token",
            Targeting::Ax,
            DriverRoute::AxRead,
            vec![OracleKind::AxState],
        ),
        |pid, window_id, driver| {
            let first = snapshot(driver, pid, window_id);
            let token = element_token(&first, "btn-increment");
            let _newer = snapshot(driver, pid, window_id);
            let refused = driver.call(
                "click",
                serde_json::json!({"pid": pid, "element_token": token}),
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
            assert!(snapshot(driver, pid, window_id)
                .tree_text()
                .contains("counter=0"));
            Observation::delivered(vec![OracleKind::AxState], Evidence::default())
        },
    );
}

// 【補足】invoke_menu（メニュー階層をパスで指定して実行するツール）を確認する。
// 存在しないパス ["Window","Arrange","Missing"] はエラーになり、アプリ状態は menu_action=none のまま。
// 正しいパスでは成功し、effect が "unverifiable"（ドライバー側では効果を確認できない、という正直な申告）
// を返しつつ、アプリ側の状態が menu_action=window_arrange_left に変わることを確認する。
#[test]
#[ignore]
fn harness_gtk3_invoke_menu_live_path() {
    run_case(
        native_foreground_case(
            "gtk3",
            "invoke_menu",
            Targeting::Ax,
            DriverRoute::LinuxAtSpiAction,
        ),
        |pid, window_id, driver| {
            let refused = driver.call(
                "invoke_menu",
                serde_json::json!({
                    "pid": pid,
                    "window_id": window_id,
                    "path": ["Window", "Arrange", "Missing"]
                }),
            );
            assert!(refused.is_error(), "missing menu path was accepted");
            assert!(snapshot(driver, pid, window_id)
                .tree_text()
                .contains("menu_action=none"));

            let invoked = driver.call(
                "invoke_menu",
                serde_json::json!({
                    "pid": pid,
                    "window_id": window_id,
                    "path": ["Window", "Arrange", "Left"]
                }),
            );
            assert!(
                !invoked.is_error(),
                "invoke_menu failed: {}",
                invoked.text()
            );
            assert_eq!(invoked.action_effect(), Some("unverifiable"));
            wait_for_state(driver, pid, window_id, "menu_action=window_arrange_left");
            Observation::delivered(vec![OracleKind::FixtureState], Evidence::default())
        },
    );
}

// 【補足】カタログで実行する操作の種類。Rust の enum は各バリアントがフィールドを持てる
// （Java の sealed interface + record の組み合わせに近い）。target は操作対象の要素名、
// expected は操作後にツリーに現れるべき状態文字列、state_key は「0 より大きくなるべき」数値の名前。
// Scroll の pixel=true は座標指定、false は AX 要素指定。
#[derive(Clone, Copy, Debug)]
enum Operation {
    AxClick {
        target: &'static str,
        expected: &'static str,
    },
    AxTypeText {
        target: &'static str,
        text: &'static str,
        expected: &'static str,
    },
    AxSetValue {
        target: &'static str,
        value: &'static str,
        expected: &'static str,
    },
    PxClick {
        target: &'static str,
        button: &'static str,
        count: u8,
        expected: &'static str,
    },
    PxTypeText {
        target: &'static str,
        text: &'static str,
        expected: &'static str,
    },
    PressKey {
        key: &'static str,
        expected: &'static str,
    },
    Hotkey {
        expected: &'static str,
    },
    Scroll {
        target: &'static str,
        pixel: bool,
        state_key: &'static str,
    },
    Drag {
        target: &'static str,
        state_key: &'static str,
    },
    Popover {
        target: &'static str,
        expected: &'static str,
    },
}

// 【補足】カタログの 1 行 = 1 テストケース。action はレポート上の操作名、targeting/delivery/route は
// 「どう指定し、どう届け、ドライバー内部でどの経路を通るはずか」の宣言、operation は実際に行う操作。
#[derive(Clone, Copy, Debug)]
struct CatalogRow {
    action: &'static str,
    targeting: Targeting,
    delivery: Delivery,
    route: DriverRoute,
    operation: Operation,
}

// 【補足】「拒否が正しく行われた」ことの確認。応答がエラーかつ code=background_unavailable で、
// 200ms 待った後もツリー全体が操作前（before）と完全に同じ＝拒否したのに裏で一部実行されていないこと。
fn assert_refusal_without_mutation(
    response: &ToolResponse,
    before: &str,
    pid: u32,
    window_id: u64,
    driver: &mut McpDriver,
) {
    assert!(
        response.is_error(),
        "expected background_unavailable refusal"
    );
    assert_eq!(
        response.structured()["code"].as_str(),
        Some("background_unavailable"),
        "unexpected refusal: {}",
        response.text()
    );
    std::thread::sleep(Duration::from_millis(200));
    assert_eq!(
        snapshot(driver, pid, window_id).tree_text(),
        before,
        "refused GTK3 action mutated fixture state"
    );
}

// 【補足】カタログ 1 行分の操作を実行し、結果を検証する。戻り値は「拒否された（true）か、届いた（false）か」。
// 1. 操作前のスナップショットを取り、ツリーが空でないことを確認する。
// 2. operation の種類ごとに、対応するツール（click / type_text / set_value / double_click / right_click /
//    press_key / hotkey / scroll / drag）を組み立てて呼ぶ。AX 系は element_index + snapshot_id、
//    PX 系は element_rect で求めた要素中心の座標を渡す。
// 3. expect_refusal なら拒否と無変化を確認して true、そうでなければ成功と期待状態への変化を確認して false。
// Scroll / Drag / Popover は判定方法が異なるので、それぞれの分岐内で検証して早期 return する。
fn invoke_operation(
    row: CatalogRow,
    pid: u32,
    window_id: u64,
    driver: &mut McpDriver,
    expect_refusal: bool,
) -> bool {
    let mode = match row.delivery {
        Delivery::Background => "background",
        Delivery::Foreground => "foreground",
        Delivery::NotApplicable => unreachable!("catalog operations require delivery"),
    };
    let pre = snapshot(driver, pid, window_id);
    assert!(
        !ax::looks_empty(pre.tree_text()),
        "required GTK3 AT-SPI tree is empty"
    );

    let (response, expected) = match row.operation {
        Operation::AxClick { target, expected } => {
            let index = element_index(&pre, target);
            (
                driver.call(
                    "click",
                    serde_json::json!({
                        "pid": pid as i64, "window_id": window_id,
                        "element_index": index, "snapshot_id": pre.snapshot_id(),
                        "delivery_mode": mode
                    }),
                ),
                expected,
            )
        }
        Operation::AxTypeText {
            target,
            text,
            expected,
        } => {
            let index = element_index(&pre, target);
            (
                driver.call(
                    "type_text",
                    serde_json::json!({
                        "pid": pid as i64, "window_id": window_id,
                        "element_index": index, "snapshot_id": pre.snapshot_id(),
                        "text": text, "delivery_mode": mode
                    }),
                ),
                expected,
            )
        }
        Operation::AxSetValue {
            target,
            value,
            expected,
        } => {
            let index = element_index(&pre, target);
            (
                driver.call(
                    "set_value",
                    serde_json::json!({
                        "pid": pid as i64, "window_id": window_id,
                        "element_index": index, "snapshot_id": pre.snapshot_id(),
                        "value": value
                    }),
                ),
                expected,
            )
        }
        Operation::PxClick {
            target,
            button,
            count,
            expected,
        } => {
            let (x, y, width, height) = element_rect(driver, pid, window_id, &pre, target);
            let tool = if count == 2 {
                "double_click"
            } else if button == "right" {
                "right_click"
            } else {
                "click"
            };
            let mut args = serde_json::json!({
                "pid": pid as i64, "window_id": window_id,
                "x": x + width / 2.0, "y": y + height / 2.0,
                "delivery_mode": mode
            });
            if tool == "click" {
                args["button"] = serde_json::json!(button);
                args["count"] = serde_json::json!(count);
            }
            (driver.call(tool, args), expected)
        }
        Operation::PxTypeText {
            target,
            text,
            expected,
        } => {
            let (x, y, width, height) = element_rect(driver, pid, window_id, &pre, target);
            (
                driver.call(
                    "type_text",
                    serde_json::json!({
                        "pid": pid as i64, "window_id": window_id,
                        "x": x + width / 2.0, "y": y + height / 2.0,
                        "text": text, "delivery_mode": mode
                    }),
                ),
                expected,
            )
        }
        Operation::PressKey { key, expected } => (
            driver.call(
                "press_key",
                serde_json::json!({
                    "pid": pid as i64, "window_id": window_id,
                    "key": key, "delivery_mode": mode
                }),
            ),
            expected,
        ),
        Operation::Hotkey { expected } => (
            driver.call(
                "hotkey",
                serde_json::json!({
                    "pid": pid as i64, "window_id": window_id,
                    "keys": ["ctrl", "shift", "k"], "delivery_mode": mode
                }),
            ),
            expected,
        ),
        Operation::Scroll {
            target,
            pixel,
            state_key,
        } => {
            let mut args = serde_json::json!({
                "pid": pid as i64, "window_id": window_id,
                "direction": "down", "amount": 6, "delivery_mode": mode
            });
            if pixel {
                let (x, y, width, height) = element_rect(driver, pid, window_id, &pre, target);
                args["x"] = serde_json::json!(x + width / 2.0);
                args["y"] = serde_json::json!(y + height / 2.0);
            } else {
                args["element_index"] = serde_json::json!(element_index(&pre, target));
                args["snapshot_id"] = serde_json::json!(pre.snapshot_id());
            }
            let response = driver.call("scroll", args);
            if expect_refusal {
                assert_refusal_without_mutation(&response, pre.tree_text(), pid, window_id, driver);
                return true;
            }
            assert!(
                !response.is_error(),
                "GTK3 scroll failed: {}",
                response.text()
            );
            wait_for_positive_state(driver, pid, window_id, state_key);
            return false;
        }
        Operation::Drag { target, state_key } => {
            let (x, y, width, height) = element_rect(driver, pid, window_id, &pre, target);
            let response = driver.call(
                "drag",
                serde_json::json!({
                    "pid": pid as i64, "window_id": window_id,
                    "from_x": x + width * 0.05, "from_y": y + height / 2.0,
                    "to_x": x + width * 0.90, "to_y": y + height / 2.0,
                    "duration_ms": 500, "steps": 30, "delivery_mode": mode
                }),
            );
            if expect_refusal {
                assert_refusal_without_mutation(&response, pre.tree_text(), pid, window_id, driver);
                return true;
            }
            assert!(
                !response.is_error(),
                "GTK3 drag failed: {}; raw={}",
                response.text(),
                response.raw
            );
            wait_for_positive_state(driver, pid, window_id, state_key);
            return false;
        }
        Operation::Popover { target, expected } => {
            let index = element_index(&pre, target);
            let response = driver.call(
                "click",
                serde_json::json!({
                    "pid": pid as i64, "window_id": window_id,
                    "element_index": index, "snapshot_id": pre.snapshot_id(),
                    "delivery_mode": mode
                }),
            );
            assert!(
                !response.is_error(),
                "GTK3 popover click failed: {}",
                response.text()
            );
            wait_for_state(driver, pid, window_id, expected);
            assert_popover_marker(driver, pid, window_id);
            return false;
        }
    };

    if expect_refusal {
        assert_refusal_without_mutation(&response, pre.tree_text(), pid, window_id, driver);
        return true;
    }

    assert!(
        !response.is_error(),
        "GTK3 {} {:?}/{:?} failed: {}",
        row.action,
        row.targeting,
        row.delivery,
        response.text()
    );
    wait_for_state(driver, pid, window_id, expected);
    false
}

// 【補足】そのカタログ行で「拒否（background_unavailable）されるのが正しい」かを決める。
// - 前面配信なら拒否されない。
// - 背面の左シングルクリックは AT-SPI アクションに切り替わって届くので拒否されない（下の英語コメント参照）。
// - 背面のキー入力・ホットキーは常に拒否（キーボードフォーカスを奪わずには届けられないため）。
// - X11 で、実ポインター入力が使えない環境では、ポインター依存の操作（座標クリック・座標スクロール・
//   ドラッグ・座標での文字入力）も拒否される。
fn row_expects_refusal(row: CatalogRow) -> bool {
    if row.delivery != Delivery::Background {
        return false;
    }
    // A plain left single-click on an accessible GTK control is intentionally
    // promoted from pixel targeting to the focus-free AT-SPI action bridge.
    // The fixture target is accessible, so this catalog row must exercise the
    // delivered bridge instead of the focus-bound pointer refusal path.
    // アクセシブルな GTK コントロールを左ボタンで 1 回クリックする場合、ピクセルで
    // 指定しても、意図的にフォーカスを必要としない AT-SPI のアクションに切り替える。
    // このフィクスチャーはアクセシブルなので、この項目では、フォーカスに依存して
    // ポインター操作を拒否する経路ではなく、実際に届く AT-SPI の経路を検証する。
    if matches!(
        row.operation,
        Operation::PxClick {
            button: "left",
            count: 1,
            ..
        }
    ) {
        return false;
    }
    if matches!(
        row.operation,
        Operation::PressKey { .. } | Operation::Hotkey { .. }
    ) {
        return true;
    }
    let focus_bound_pointer = matches!(
        row.operation,
        Operation::PxClick { .. } | Operation::Scroll { pixel: true, .. } | Operation::Drag { .. }
    );
    if DisplayServer::current() == DisplayServer::X11
        && (focus_bound_pointer || matches!(row.operation, Operation::PxTypeText { .. }))
        && !platform_linux::input::real_pointer_input_available()
    {
        return true;
    }
    false
}

// 【補足】カタログ 1 行を E2E ケースとして実行する。
// 1. 拒否が期待されるかを判定し、ケース宣言を作る（拒否が期待される場合は expecting_refusal で
//    「BackgroundUnavailable で拒否されれば合格」という契約に変える）。
// 2. 背面配信なら run_with_background_oracles（前面監視付き）で操作を実行し、拒否されたら
//    Observation::refused、届いたら delivered として報告する。
// 3. 前面配信ならそのまま実行し、拒否されないこと（assert!(!...)）を確認する。
fn run_catalog_row(row: CatalogRow) {
    let expect_refusal = row_expects_refusal(row);
    let route = row.route;
    let case = match row.delivery {
        Delivery::Background => native_background_case("gtk3", row.action, row.targeting, route),
        Delivery::Foreground => native_foreground_case("gtk3", row.action, row.targeting, route),
        Delivery::NotApplicable => unreachable!("catalog operations require delivery"),
    };
    let case = if expect_refusal {
        case.expecting_refusal(vec![RefusalCode::BackgroundUnavailable])
    } else {
        case
    };
    run_case(case, |pid, window_id, driver| match row.delivery {
        Delivery::Background => {
            let mut refused = false;
            let (_, passed) = run_with_background_oracles(
                driver,
                TargetWindow {
                    pid,
                    native_id: window_id,
                },
                |driver| {
                    refused = invoke_operation(row, pid, window_id, driver, expect_refusal);
                },
            )
            .unwrap_or_else(|error| panic!("background desktop contract failed: {error}"));
            if refused {
                let mut passed = passed;
                passed.push(OracleKind::FixtureState);
                Observation::refused(
                    RefusalCode::BackgroundUnavailable,
                    passed,
                    "GTK3 focus-bound background input was refused",
                    Evidence::default(),
                )
            } else {
                Observation::delivered_with_fixture_state(passed)
            }
        }
        Delivery::Foreground => {
            assert!(!invoke_operation(row, pid, window_id, driver, false));
            Observation::delivered_with_fixture_state(Vec::new())
        }
        Delivery::NotApplicable => unreachable!(),
    });
}

// 【補足】AT-SPI ツリーの読み取りテスト。操作対象となる全コントロール名と、fixture の初期状態表示
// （counter=0、agreed=False など）がすべてツリーに含まれることを確認する。カタログテストの前提条件にあたる。
#[test]
#[ignore]
fn harness_gtk3_ax_tree() {
    run_case(
        native_readonly_case(
            "gtk3",
            "ax_tree",
            Targeting::Ax,
            DriverRoute::AxRead,
            vec![OracleKind::AxState],
        ),
        |pid, window_id, driver| {
            let state = snapshot(driver, pid, window_id);
            let text = state.tree_text();
            assert!(!ax::looks_empty(text), "required GTK3 AT-SPI tree is empty");
            for name in [
                "btn-increment",
                "txt-input",
                "btn-clicktarget",
                "sld-value",
                "chk-agree",
                "scroll-tall",
                "btn-open-popover",
                "btn-exit",
            ] {
                assert!(text.contains(name), "missing GTK3 control named {name:?}");
            }
            for state in [
                "HARNESS_TEXT_MARKER_v1",
                "counter=0",
                "mirror=",
                "last_action=none",
                "last_key=none",
                "last_hotkey=none",
                "slider_value=0",
                "agreed=False",
                "scroll_offset=0",
                "popover_open=False",
            ] {
                assert!(text.contains(state), "missing GTK3 fixture state {state:?}");
            }
            Observation::delivered(vec![OracleKind::AxState], Evidence::default())
        },
    );
}

// 【補足】verify_state ツールで期待状態（ウィンドウ存在、btn-increment が有効、chk-agree が未選択）を宣言し、
// 連続 2 サンプルで安定して満たされること（satisfied・stable・samples>=2）と、最終状態の PNG 画像が
// 証跡として付くことを確認する。harness_swiftui_test.rs の同名テストと同じ契約を GTK3 で検証している。
#[test]
#[ignore]
fn harness_gtk3_verify_state() {
    run_case(
        native_readonly_case(
            "gtk3",
            "verify_state",
            Targeting::Ax,
            DriverRoute::AxRead,
            vec![OracleKind::AxState],
        ),
        |pid, window_id, driver| {
            let verified = driver.call(
                "verify_state",
                serde_json::json!({
                    "pid": pid as i64,
                    "window_id": window_id,
                    "expect": [
                        {"window": {"exists": true}},
                        {"element": {
                            "selector": {"label_contains": "btn-increment"},
                            "exists": true,
                            "enabled": true
                        }},
                        {"element": {
                            "selector": {"label_contains": "chk-agree"},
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
                "GTK3 verify_state failed: {}",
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

// 【補足】`macro_rules!` は Rust の宣言的マクロ（コンパイル時のコード生成）。
// catalog_test!(関数名, 行) と書くと、#[test] #[ignore] 付きの関数 `関数名` が生成され、
// 中で run_catalog_row(行) を呼ぶ。同じ形のテスト関数を大量に手書きしないための仕組み。
// 以下の各行の読み方: 例えば harness_gtk3_left_click_px_background は
// 「座標指定・背面配信の左クリック。期待経路は AT-SPI アクション（自動昇格）。結果 clicks=1 になる」。
macro_rules! catalog_test {
    ($name:ident, $row:expr) => {
        #[test]
        #[ignore]
        fn $name() {
            run_catalog_row($row);
        }
    };
}

catalog_test!(
    harness_gtk3_left_click_ax_background,
    CatalogRow {
        action: "left_click",
        targeting: Targeting::Ax,
        delivery: Delivery::Background,
        route: DriverRoute::LinuxAtSpiAction,
        operation: Operation::AxClick {
            target: "btn-increment",
            expected: "counter=1"
        },
    }
);
catalog_test!(
    harness_gtk3_left_click_ax_foreground,
    CatalogRow {
        action: "left_click",
        targeting: Targeting::Ax,
        delivery: Delivery::Foreground,
        route: DriverRoute::LinuxAtSpiAction,
        operation: Operation::AxClick {
            target: "btn-increment",
            expected: "counter=1"
        },
    }
);
catalog_test!(
    harness_gtk3_left_click_px_background,
    CatalogRow {
        action: "left_click",
        targeting: Targeting::Px,
        delivery: Delivery::Background,
        route: DriverRoute::LinuxAtSpiAction,
        operation: Operation::PxClick {
            target: "btn-clicktarget",
            button: "left",
            count: 1,
            expected: "last_action=click  clicks=1"
        },
    }
);
catalog_test!(
    harness_gtk3_left_click_px_foreground,
    CatalogRow {
        action: "left_click",
        targeting: Targeting::Px,
        delivery: Delivery::Foreground,
        route: DriverRoute::LinuxXTest,
        operation: Operation::PxClick {
            target: "btn-clicktarget",
            button: "left",
            count: 1,
            expected: "last_action=click  clicks=1"
        },
    }
);
catalog_test!(
    harness_gtk3_right_click_px_background,
    CatalogRow {
        action: "right_click",
        targeting: Targeting::Px,
        delivery: Delivery::Background,
        route: DriverRoute::LinuxXSendEvent,
        operation: Operation::PxClick {
            target: "btn-clicktarget",
            button: "right",
            count: 1,
            expected: "last_action=right_click  clicks=0"
        },
    }
);
catalog_test!(
    harness_gtk3_right_click_px_foreground,
    CatalogRow {
        action: "right_click",
        targeting: Targeting::Px,
        delivery: Delivery::Foreground,
        route: DriverRoute::LinuxXTest,
        operation: Operation::PxClick {
            target: "btn-clicktarget",
            button: "right",
            count: 1,
            expected: "last_action=right_click  clicks=0"
        },
    }
);
catalog_test!(
    harness_gtk3_double_click_px_background,
    CatalogRow {
        action: "double_click",
        targeting: Targeting::Px,
        delivery: Delivery::Background,
        route: DriverRoute::LinuxXSendEvent,
        operation: Operation::PxClick {
            target: "btn-clicktarget",
            button: "left",
            count: 2,
            expected: "last_action=double_click  clicks=2"
        },
    }
);
catalog_test!(
    harness_gtk3_double_click_px_foreground,
    CatalogRow {
        action: "double_click",
        targeting: Targeting::Px,
        delivery: Delivery::Foreground,
        route: DriverRoute::LinuxXTest,
        operation: Operation::PxClick {
            target: "btn-clicktarget",
            button: "left",
            count: 2,
            expected: "last_action=double_click  clicks=2"
        },
    }
);
catalog_test!(
    harness_gtk3_type_text_ax_background,
    CatalogRow {
        action: "type_text",
        targeting: Targeting::Ax,
        delivery: Delivery::Background,
        route: DriverRoute::LinuxAtSpiValue,
        operation: Operation::AxTypeText {
            target: "txt-input",
            text: "ax-typed",
            expected: "mirror=ax-typed"
        },
    }
);
catalog_test!(
    harness_gtk3_type_text_ax_foreground,
    CatalogRow {
        action: "type_text",
        targeting: Targeting::Ax,
        delivery: Delivery::Foreground,
        route: DriverRoute::LinuxAtSpiValue,
        operation: Operation::AxTypeText {
            target: "txt-input",
            text: "ax-typed",
            expected: "mirror=ax-typed"
        },
    }
);
catalog_test!(
    harness_gtk3_type_text_px_background,
    CatalogRow {
        action: "type_text",
        targeting: Targeting::Px,
        delivery: Delivery::Background,
        route: DriverRoute::LinuxXSendEvent,
        operation: Operation::PxTypeText {
            target: "txt-input",
            text: "px-typed",
            expected: "mirror=px-typed"
        },
    }
);
catalog_test!(
    harness_gtk3_type_text_px_foreground,
    CatalogRow {
        action: "type_text",
        targeting: Targeting::Px,
        delivery: Delivery::Foreground,
        route: DriverRoute::LinuxXTest,
        operation: Operation::PxTypeText {
            target: "txt-input",
            text: "px-typed",
            expected: "mirror=px-typed"
        },
    }
);
catalog_test!(
    harness_gtk3_set_value_ax_background,
    CatalogRow {
        action: "set_value",
        targeting: Targeting::Ax,
        delivery: Delivery::Background,
        route: DriverRoute::LinuxAtSpiValue,
        operation: Operation::AxSetValue {
            target: "txt-input",
            value: "set-value",
            expected: "mirror=set-value"
        },
    }
);
catalog_test!(
    harness_gtk3_set_value_ax_foreground,
    CatalogRow {
        action: "set_value",
        targeting: Targeting::Ax,
        delivery: Delivery::Foreground,
        route: DriverRoute::LinuxAtSpiValue,
        operation: Operation::AxSetValue {
            target: "txt-input",
            value: "set-value",
            expected: "mirror=set-value"
        },
    }
);
catalog_test!(
    harness_gtk3_check_ax_background,
    CatalogRow {
        action: "checkbox_toggle",
        targeting: Targeting::Ax,
        delivery: Delivery::Background,
        route: DriverRoute::LinuxAtSpiAction,
        operation: Operation::AxClick {
            target: "chk-agree",
            expected: "agreed=True"
        },
    }
);
catalog_test!(
    harness_gtk3_check_ax_foreground,
    CatalogRow {
        action: "checkbox_toggle",
        targeting: Targeting::Ax,
        delivery: Delivery::Foreground,
        route: DriverRoute::LinuxAtSpiAction,
        operation: Operation::AxClick {
            target: "chk-agree",
            expected: "agreed=True"
        },
    }
);
catalog_test!(
    harness_gtk3_slider_set_value_ax_background,
    CatalogRow {
        action: "slider_set_value",
        targeting: Targeting::Ax,
        delivery: Delivery::Background,
        route: DriverRoute::LinuxAtSpiValue,
        operation: Operation::AxSetValue {
            target: "sld-value",
            value: "64",
            expected: "slider_value=64"
        },
    }
);
catalog_test!(
    harness_gtk3_slider_set_value_ax_foreground,
    CatalogRow {
        action: "slider_set_value",
        targeting: Targeting::Ax,
        delivery: Delivery::Foreground,
        route: DriverRoute::LinuxAtSpiValue,
        operation: Operation::AxSetValue {
            target: "sld-value",
            value: "64",
            expected: "slider_value=64"
        },
    }
);
catalog_test!(
    harness_gtk3_press_key_px_background,
    CatalogRow {
        action: "press_key",
        targeting: Targeting::Px,
        delivery: Delivery::Background,
        route: DriverRoute::LinuxXSendEvent,
        operation: Operation::PressKey {
            key: "f5",
            expected: "last_key=f5  key_presses=1"
        },
    }
);
catalog_test!(
    harness_gtk3_press_key_px_foreground,
    CatalogRow {
        action: "press_key",
        targeting: Targeting::Px,
        delivery: Delivery::Foreground,
        route: DriverRoute::LinuxXTest,
        operation: Operation::PressKey {
            key: "f5",
            expected: "last_key=f5  key_presses=1"
        },
    }
);
catalog_test!(
    harness_gtk3_hotkey_px_background,
    CatalogRow {
        action: "hotkey",
        targeting: Targeting::Px,
        delivery: Delivery::Background,
        route: DriverRoute::LinuxXSendEvent,
        operation: Operation::Hotkey {
            expected: "last_hotkey=ctrl+shift+k  hotkeys=1"
        },
    }
);
catalog_test!(
    harness_gtk3_hotkey_px_foreground,
    CatalogRow {
        action: "hotkey",
        targeting: Targeting::Px,
        delivery: Delivery::Foreground,
        route: DriverRoute::LinuxXTest,
        operation: Operation::Hotkey {
            expected: "last_hotkey=ctrl+shift+k  hotkeys=1"
        },
    }
);
catalog_test!(
    harness_gtk3_scroll_ax_background,
    CatalogRow {
        action: "scroll",
        targeting: Targeting::Ax,
        delivery: Delivery::Background,
        route: DriverRoute::LinuxAtSpiAction,
        operation: Operation::Scroll {
            target: "scroll-tall-vertical",
            pixel: false,
            state_key: "scroll_offset="
        },
    }
);
catalog_test!(
    harness_gtk3_scroll_ax_foreground,
    CatalogRow {
        action: "scroll",
        targeting: Targeting::Ax,
        delivery: Delivery::Foreground,
        route: DriverRoute::LinuxAtSpiAction,
        operation: Operation::Scroll {
            target: "scroll-tall-vertical",
            pixel: false,
            state_key: "scroll_offset="
        },
    }
);
catalog_test!(
    harness_gtk3_scroll_px_background,
    CatalogRow {
        action: "scroll",
        targeting: Targeting::Px,
        delivery: Delivery::Background,
        route: DriverRoute::LinuxXSendEvent,
        operation: Operation::Scroll {
            target: "scroll-tall-viewport",
            pixel: true,
            state_key: "scroll_offset="
        },
    }
);
catalog_test!(
    harness_gtk3_scroll_px_foreground,
    CatalogRow {
        action: "scroll",
        targeting: Targeting::Px,
        delivery: Delivery::Foreground,
        route: DriverRoute::LinuxXTest,
        operation: Operation::Scroll {
            target: "scroll-tall-viewport",
            pixel: true,
            state_key: "scroll_offset="
        },
    }
);
catalog_test!(
    harness_gtk3_drag_px_background,
    CatalogRow {
        action: "drag",
        targeting: Targeting::Px,
        delivery: Delivery::Background,
        route: DriverRoute::LinuxXSendEvent,
        operation: Operation::Drag {
            target: "sld-value",
            state_key: "slider_value="
        },
    }
);
catalog_test!(
    harness_gtk3_drag_px_foreground,
    CatalogRow {
        action: "drag",
        targeting: Targeting::Px,
        delivery: Delivery::Foreground,
        route: DriverRoute::LinuxXTest,
        operation: Operation::Drag {
            target: "sld-value",
            state_key: "slider_value="
        },
    }
);
catalog_test!(
    harness_gtk3_child_window_ax_background,
    CatalogRow {
        action: "child_window",
        targeting: Targeting::Ax,
        delivery: Delivery::Background,
        route: DriverRoute::LinuxAtSpiAction,
        operation: Operation::Popover {
            target: "btn-open-popover",
            expected: "popover_open=True"
        },
    }
);
catalog_test!(
    harness_gtk3_child_window_ax_foreground,
    CatalogRow {
        action: "child_window",
        targeting: Targeting::Ax,
        delivery: Delivery::Foreground,
        route: DriverRoute::LinuxAtSpiAction,
        operation: Operation::Popover {
            target: "btn-open-popover",
            expected: "popover_open=True"
        },
    }
);
