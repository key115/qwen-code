//! `get_window_state` perception contract,
//! asserted on each platform's native controlled-harness app.
//!
//! get_window_state is perception-mode-agnostic now: it ALWAYS returns BOTH the
//! element tree AND a screenshot (ground on both, cross-check the sometimes-lying
//! tree). `capture_mode` is deprecated and ignored; the only way to suppress the
//! screenshot is the perf opt-out `include_screenshot:false`.
//!
//! Oracle, against the harness window:
//!   * default → BOTH the tree (`btn-increment`) AND an `image` content entry.
//!   * `include_screenshot:false` → tree present, NO `image` (the cheap path).
//!   * `capture_mode:"vision"` (deprecated) → IGNORED; still returns both.
//!
//! Run explicitly:
//!   cargo test -p cua-driver --test capture_contract_test -- --ignored --nocapture --test-threads=1
//!
//! 制御下にある各 OS のネイティブテストアプリで、
//! `get_window_state` が返す観測結果の取り決めを検証する。
//!
//! 現在の get_window_state は観測モードによらず、要素ツリーとスクリーンショットの
//! 両方を常に返す。両方を判断に使うことで、ときに実際と異なるツリーの内容を
//! 照合できる。`capture_mode` は非推奨で無視する。スクリーンショットを
//! 省く方法は、性能向上のための `include_screenshot:false` の指定だけ。
//!
//! テスト用ウィンドウについて、次の条件を正解とする。
//!
//! このテストは上記のコマンドで明示的に実行する。
//! * 既定では、`btn-increment` を含むツリーと `image` のコンテンツ項目の両方を返す。
//! * `include_screenshot:false` を指定するとツリーを
//! 含み、`image` は返さない。負荷を抑えるための指定。
//! * 非推奨の `capture_mode:"vision"` は無視し、両方を引き続き返す。

#![cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]

use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use cua_driver_testkit::e2e::{
    execute_case, native_readonly_case, recording_evidence, DriverRoute, Evidence, Observation,
    OracleKind, Targeting,
};
#[cfg(target_os = "windows")]
use cua_driver_testkit::e2e::{CaseSpec, Delivery, Scope};
#[cfg(target_os = "windows")]
use cua_driver_testkit::observer::TargetWindow;
#[cfg(target_os = "windows")]
use cua_driver_testkit::sentinel::ForegroundSentinel;
use cua_driver_testkit::{harness_app, Driver, McpDriver, ToolResponse};

/// The aid every harness exposes on its increment button — the tree marker
/// (WPF AutomationId / AppKit AX identifier / GTK3 AT-SPI accessible name).
///
/// すべてのハーネスの加算ボタンに設定した aid をツリー内の目印にする。WPF では
/// AutomationId、AppKit では AX の識別子、GTK3 では AT-SPI のアクセシブル名に当たる。
const TREE_MARKER: &str = "btn-increment";

fn strict() -> bool {
    std::env::var_os("CUA_TEST_REQUIRE_FIXTURES").is_some()
}

#[cfg(target_os = "macos")]
fn spawn_driver(label: &str) -> Option<McpDriver> {
    McpDriver::spawn_macos_daemon_proxy_named(label)
}

#[cfg(not(target_os = "macos"))]
fn spawn_driver(label: &str) -> Option<McpDriver> {
    McpDriver::spawn_named(label)
}

fn test_driver(label: &str) -> Option<McpDriver> {
    let driver = spawn_driver(label);
    assert!(
        driver.is_some() || !strict(),
        "required source-built driver did not start"
    );
    driver
}

fn capture_toolkit() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        "wpf"
    }
    #[cfg(target_os = "macos")]
    {
        "appkit"
    }
    #[cfg(target_os = "linux")]
    {
        "gtk3"
    }
}

/// Does the response carry a screenshot? Checks both the MCP `image` content
/// entry and the canonical `screenshot_png_b64` structured field (the CLI path
/// surfaces only the latter), so the oracle is transport-agnostic.
///
/// 応答にスクリーンショットがあるかを調べる。MCP の `image` コンテンツ項目と、
/// 正式な構造化フィールド `screenshot_png_b64` の両方を確認する。
/// CLI では後者だけが見えるので、この判定は通信手段を問わず使える。
fn has_image(resp: &ToolResponse) -> bool {
    let mcp_image = resp.raw["result"]["content"]
        .as_array()
        .map(|a| a.iter().any(|c| c["type"].as_str() == Some("image")))
        .unwrap_or(false);
    let structured_png = resp.structured()["screenshot_png_b64"]
        .as_str()
        .map(|s| !s.is_empty())
        .unwrap_or(false);
    mcp_image || structured_png
}

/// Is the accessibility tree present (the increment-button marker rendered)?
/// Checks the canonical `tree_markdown` structured field — `som` puts a short
/// summary in the MCP text block but the full tree only in `tree_markdown`, so
/// asserting on `text()` would under-report the tree in `som` mode.
///
/// 加算ボタンの目印が描画され、アクセシビリティーツリーが存在しているかを
/// 調べる。正式な構造化フィールド `tree_markdown` を確認する。`som` は MCP の
/// テキストブロックには短い要約を、`tree_markdown` にだけツリー全体を入れるため、
/// `text()` だけで判定すると `som` モードでツリーの有無を正しく捉えられない。
fn tree_has_marker(resp: &ToolResponse) -> bool {
    resp.structured()["tree_markdown"]
        .as_str()
        .map(|t| t.contains(TREE_MARKER))
        .unwrap_or(false)
        || resp.text().contains(TREE_MARKER)
}

fn snapshot(driver: &mut McpDriver, pid: u32, wid: u64, mode: &str) -> ToolResponse {
    driver.call(
        "get_window_state",
        serde_json::json!({ "pid": pid as i64, "window_id": wid, "capture_mode": mode }),
    )
}

/// Snapshot, retrying until the accessibility tree has populated (the marker
/// appears) or the attempts are exhausted. The AX/AT-SPI tree can lag a
/// cold-launched window by several seconds: macOS AX registration is a few
/// hundred ms, but a freshly launched GTK3 harness needs the AT-SPI atk-bridge
/// to register on the a11y bus, which on a cold bus (CI cold boot) can take a
/// few seconds. The budget is ~8s so the tree-bearing modes (`ax`, `som`)
/// reliably exercise their assertions instead of degrading to a cold-start skip.
///
/// ツリーの目印が現れるまで、または試行上限に達するまでスナップショットを取り直す。
/// アプリを新たに起動すると、AX や AT-SPI のツリーはウィンドウより数秒遅れる場合がある。
/// macOS の AX 登録は数百 ms だが、GTK3 のハーネスは atk-bridge をアクセシビリティーバスに
/// 登録する必要があり、CI のコールドスタートなどでは数秒かかる。ツリーを含むモード（`ax`
/// と `som`）で起動直後のスキップに終わらず実際に判定できるよう、待ち時間を約8秒とする。
fn snapshot_settled(driver: &mut McpDriver, pid: u32, wid: u64, mode: &str) -> ToolResponse {
    let mut resp = snapshot(driver, pid, wid, mode);
    for _ in 0..16 {
        if tree_has_marker(&resp) {
            break;
        }
        std::thread::sleep(Duration::from_millis(500));
        resp = snapshot(driver, pid, wid, mode);
    }
    resp
}

/// Snapshot with NO capture_mode / no extra args (the default path), retrying
/// until the tree settles.
///
/// capture_mode や追加の引数を指定せず、既定の経路で
/// スナップショットを取る。ツリーが安定するまで再試行する。
fn snapshot_settled_default(driver: &mut McpDriver, pid: u32, wid: u64) -> ToolResponse {
    let args = serde_json::json!({ "pid": pid as i64, "window_id": wid });
    let mut resp = driver.call("get_window_state", args.clone());
    for _ in 0..16 {
        if tree_has_marker(&resp) {
            break;
        }
        std::thread::sleep(Duration::from_millis(500));
        resp = driver.call("get_window_state", args.clone());
    }
    resp
}

/// Snapshot with `include_screenshot:false` (the perf opt-out), retrying until
/// the tree settles.
///
/// 性能のためスクリーンショットを省く `include_screenshot:false` を
/// 指定し、ツリーが安定するまでスナップショットを取り直す。
fn snapshot_settled_tree_only(driver: &mut McpDriver, pid: u32, wid: u64) -> ToolResponse {
    let args =
        serde_json::json!({ "pid": pid as i64, "window_id": wid, "include_screenshot": false });
    let mut resp = driver.call("get_window_state", args.clone());
    for _ in 0..16 {
        if tree_has_marker(&resp) {
            break;
        }
        std::thread::sleep(Duration::from_millis(500));
        resp = driver.call("get_window_state", args.clone());
    }
    resp
}

// ── per-platform harness launch → (pid, window_id) ──────────────────────────────
//
// Each `launch` records the harness window pids that already exist, spawns its
// own instance, then resolves the window whose pid is NEW. This keeps the three
// tests deterministic when run back-to-back (`--test-threads=1`): a prior test's
// window can linger past its driver's teardown, and resolving by title alone
// would race onto that stale instance.
// ── OS ごとにハーネスを起動し、PID と window_id を得る ──
//
// 各 `launch` は既存のハーネスのウィンドウの PID を記録してから自分用のインスタンスを
// 起動し、新しい PID のウィンドウを選ぶ。これにより、3件のテストを続けて実行
// （`--test-threads=1`）しても対象が確定する。前のテストのウィンドウがドライバーの
// 終了後も残ることがあり、タイトルだけで解決するとその古いウィンドウを選びかねないため。

#[cfg(target_os = "windows")]
fn launch(driver: &mut McpDriver) -> Option<(u32, u64)> {
    let exe = harness_app("harness-wpf", "CuaTestHarness.Wpf.exe");
    launch_new_instance(driver, &exe, "CuaTestHarness")
}

#[cfg(target_os = "linux")]
fn launch(driver: &mut McpDriver) -> Option<(u32, u64)> {
    let exe = std::env::var("HARNESS_GTK3_EXE")
        .map(std::path::PathBuf::from)
        .ok()
        .filter(|p| p.exists())
        .unwrap_or_else(|| harness_app("harness-gtk3", "CuaTestHarness.Gtk3"));
    launch_new_instance(driver, &exe, "CuaTestHarness GTK3")
}

#[cfg(target_os = "macos")]
fn launch(driver: &mut McpDriver) -> Option<(u32, u64)> {
    let app = std::env::var("HARNESS_APPKIT_APP")
        .map(std::path::PathBuf::from)
        .ok()
        .filter(|p| p.exists())
        .unwrap_or_else(|| harness_app("harness-appkit", "CuaTestHarness.AppKit.app"));
    // Launch the binary inside the `.app` directly so the reaper owns the pid.
    // 終了処理で PID を管理できるよう、`.app` 内の実行ファイルを直接起動する。
    let exe = app.join("Contents/MacOS/CuaTestHarness.AppKit");
    launch_new_instance(driver, &exe, "CuaTestHarness AppKit")
}

/// Spawn `exe` under the driver's reaper and resolve the window of the *new*
/// instance (its pid was not among the harness windows before the spawn).
///
/// 終了処理の管理下で `exe` を起動し、起動前のハーネスの
/// ウィンドウ群に PID がなかった新しいインスタンスのウィンドウを特定する。
fn launch_new_instance(
    driver: &mut McpDriver,
    exe: &std::path::Path,
    title: &str,
) -> Option<(u32, u64)> {
    if !exe.exists() {
        if strict() {
            panic!("required capture harness is missing: {exe:?}");
        }
        eprintln!("[capture] optional harness not built: {exe:?}");
        return None;
    }
    let before = harness_pids(driver, title);
    let spawned = driver.reaper().spawn(
        Command::new(exe)
            .stdout(Stdio::null())
            .stderr(Stdio::null()),
    );
    if let Err(error) = spawned {
        if strict() {
            panic!("failed to launch required capture harness {exe:?}: {error}");
        }
        return None;
    }
    resolve_new_window(driver, title, &before)
}

/// The pids of all currently-open windows whose title contains `title`.
///
/// 現在開いているウィンドウのうち、タイトルに `title` を含むものすべての PID。
fn harness_pids(driver: &mut McpDriver, title: &str) -> std::collections::HashSet<u32> {
    let mut pids = std::collections::HashSet::new();
    let r = driver.call("list_windows", serde_json::json!({}));
    if let Some(wins) = r.structured()["windows"].as_array() {
        for w in wins {
            if w["title"].as_str().unwrap_or("").contains(title) {
                if let Some(pid) = w["pid"].as_u64() {
                    pids.insert(pid as u32);
                }
            }
        }
    }
    pids
}

/// Poll `list_windows` until a `title` window whose pid is NOT in `before`
/// appears; returns (pid, window_id) and tracks the pid with the reaper.
///
/// `list_windows` を繰り返し調べ、`before` に含まれていない PID を持つ `title` の
/// ウィンドウが現れるまで待つ。(pid, window_id) を返し、終了処理でその PID を追跡する。
fn resolve_new_window(
    driver: &mut McpDriver,
    title: &str,
    before: &std::collections::HashSet<u32>,
) -> Option<(u32, u64)> {
    let deadline = Instant::now() + Duration::from_secs(15);
    while Instant::now() < deadline {
        let r = driver.call("list_windows", serde_json::json!({}));
        if let Some(wins) = r.structured()["windows"].as_array() {
            for w in wins {
                if !w["title"].as_str().unwrap_or("").contains(title) {
                    continue;
                }
                let pid = w["pid"].as_u64().unwrap_or(0) as u32;
                let wid = w["window_id"].as_u64().unwrap_or(0);
                if pid != 0 && wid != 0 && !before.contains(&pid) {
                    driver.reaper().track_pid(pid);
                    return Some((pid, wid));
                }
            }
        }
        std::thread::sleep(Duration::from_millis(400));
    }
    if strict() {
        panic!("required capture harness window {title:?} never appeared");
    }
    eprintln!("[capture] optional harness window {title:?} never appeared");
    None
}

fn run_capture_case(
    action: &str,
    oracles: Vec<OracleKind>,
    test: impl FnOnce(u32, u64, &mut McpDriver),
) {
    let case = native_readonly_case(
        capture_toolkit(),
        action,
        Targeting::NotApplicable,
        DriverRoute::WindowState,
        oracles.clone(),
    );
    let cell_id = case.cell_id.clone();
    execute_case(case, |evidence| {
        let mut driver = test_driver(&cell_id).expect("required capture driver did not start");
        *evidence = recording_evidence(driver.recording_dir());
        let (pid, wid) = launch(&mut driver).expect("required capture harness did not launch");
        driver.start_behavior_recording();
        test(pid, wid, &mut driver);
        Observation::delivered(oracles, Evidence::default())
    });
}

// ── tests ───────────────────────────────────────────────────────────────────────
// ── テスト ──

/// DEFAULT: get_window_state returns BOTH the tree AND a screenshot — grounding
/// on both is the whole point.
///
/// 既定では get_window_state がツリーとスクリーンショットの
/// 両方を返す。両方を観測の根拠にするのがこのテストの目的。
#[test]
#[ignore]
fn default_returns_tree_and_screenshot() {
    run_capture_case(
        "tree_and_screenshot",
        vec![OracleKind::AxState, OracleKind::Pixels],
        |pid, wid, driver| {
            let resp = snapshot_settled_default(driver, pid, wid);
            assert!(
                !resp.is_error(),
                "get_window_state(default) errored: {}",
                resp.text()
            );

            assert!(
                tree_has_marker(&resp),
                "default response is missing the required tree marker: {}",
                resp.text().chars().take(160).collect::<String>()
            );
            assert!(
                has_image(&resp),
                "default response is missing its screenshot"
            );
        },
    );
}

/// `include_screenshot:false` is the perf opt-out: tree present, NO image. This
/// is the only way to suppress the screenshot now (capture_mode no longer does).
///
/// `include_screenshot:false` は性能のための省略指定。ツリーは含まれ、画像は
/// ない。現在、画像を除く方法はこれだけで、capture_mode はもう作用しない。
#[test]
#[ignore]
fn include_screenshot_false_returns_tree_only() {
    run_capture_case(
        "tree_only",
        vec![OracleKind::AxState],
        |pid, wid, driver| {
            let resp = snapshot_settled_tree_only(driver, pid, wid);
            assert!(
                !resp.is_error(),
                "get_window_state(include_screenshot:false) errored: {}",
                resp.text()
            );

            assert!(
                tree_has_marker(&resp),
                "tree-only response is missing {TREE_MARKER:?}"
            );
            assert!(
                !has_image(&resp),
                "include_screenshot:false must NOT return an image content entry: {}",
                resp.text().chars().take(160).collect::<String>()
            );
        },
    );
}

/// `capture_mode` is DEPRECATED and ignored: passing `vision` (which used to
/// suppress the tree) must STILL return both — proving the arg has no effect.
///
/// 非推奨の `capture_mode` は無視する。以前はツリーを除いていた `vision` を
/// 渡しても両方が引き続き返ることから、引数に効果がないと確認する。
#[test]
#[ignore]
fn deprecated_capture_mode_is_ignored() {
    run_capture_case(
        "deprecated_mode_ignored",
        vec![OracleKind::AxState, OracleKind::Pixels],
        |pid, wid, driver| {
            let resp = snapshot_settled(driver, pid, wid, "vision");
            assert!(
                !resp.is_error(),
                "get_window_state(capture_mode=vision) errored: {}",
                resp.text()
            );

            assert!(
                tree_has_marker(&resp),
                "deprecated capture_mode=vision suppressed the tree"
            );
            assert!(
                has_image(&resp),
                "deprecated capture_mode=vision suppressed the screenshot"
            );
        },
    );
}

/// Capturing an occluded background window is a read-only operation: it must
/// return pixels without disturbing the user's foreground desktop.
///
/// ほかのウィンドウに覆われたバックグラウンドウィンドウのキャプチャーは読み取り専用の
/// 操作。ユーザーの前面デスクトップの状態を乱さずにピクセルを返す必要がある。
#[cfg(target_os = "windows")]
#[test]
#[ignore]
fn background_screenshot_preserves_desktop() {
    let case = CaseSpec::delivered(
        "windows-wpf-screenshot-px-background",
        "wpf",
        "wpf",
        "screenshot",
        Targeting::Px,
        Delivery::Background,
        Scope::Window,
        DriverRoute::WindowsPrintWindow,
        vec![
            OracleKind::Pixels,
            OracleKind::Focus,
            OracleKind::ZOrder,
            OracleKind::Cursor,
            OracleKind::NoLeakedInput,
        ],
    );
    execute_case(case, |evidence| {
        let mut driver = McpDriver::spawn_named("windows-wpf-screenshot-px-background")
            .expect("required source-built driver did not start");
        *evidence = recording_evidence(driver.recording_dir());
        let (pid, wid) = launch(&mut driver).expect("required WPF capture harness did not start");
        let sentinel = ForegroundSentinel::launch(&mut driver);
        sentinel
            .assert_background_posture(TargetWindow {
                pid,
                native_id: wid,
            })
            .expect("establish capture background posture before recording");
        driver.start_behavior_recording();
        sentinel
            .prepare_background_observation(
                &mut driver,
                TargetWindow {
                    pid,
                    native_id: wid,
                },
            )
            .expect("re-establish capture background posture after recording setup");
        let (response, mut passed) = sentinel
            .observe_background(
                TargetWindow {
                    pid,
                    native_id: wid,
                },
                || {
                    driver.call(
                        "get_window_state",
                        serde_json::json!({
                            "pid": pid as i64,
                            "window_id": wid,
                            "capture_mode": "vision"
                        }),
                    )
                },
            )
            .unwrap_or_else(|error| panic!("background screenshot disturbed the desktop: {error}"));
        assert!(
            !response.is_error(),
            "background screenshot failed: {}",
            response.text()
        );
        assert!(
            has_image(&response),
            "background screenshot returned no image"
        );
        for required in [
            OracleKind::Focus,
            OracleKind::ZOrder,
            OracleKind::Cursor,
            OracleKind::NoLeakedInput,
        ] {
            assert!(
                passed.contains(&required),
                "background screenshot omitted required {required:?} oracle"
            );
        }
        passed.push(OracleKind::Pixels);
        Observation::delivered(passed, Evidence::default())
    });
}
