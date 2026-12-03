//! Windows launch behavior against the repo-local Electron harness.
//!
//! リポジトリにある Electron ハーネスで Windows 上の起動動作を検証する。

#![cfg(target_os = "windows")]

// 【補足】このファイルの役割: Windows 上で、リポジトリ同梱の Electron テストアプリ（harness-electron）を使い、
// ウィンドウ関連ツール（list_windows / bring_to_front / launch_app）の振る舞いを実機 E2E で確認する。
// - 両テストとも #[ignore] 付き。通常の `cargo test` では実行されず、デスクトップのある環境で
//   `-- --ignored` を付けたときだけ走る（GUI が必要なため）。
// - テストは cua-driver-testkit の E2E 枠組みで書かれている:
//   CaseSpec（何を検証するかの宣言＝「セル」）を作り、execute_case に本体クロージャを渡す。
//   本体は Observation（届いた/拒否された/エラー）を返し、宣言と照らして合否が決まる。
// - OracleKind は「何を根拠に合格とするか」（FixtureState=アプリ側の状態、Protocol=応答内容、
//   Focus/ZOrder/Cursor/NoLeakedInput=ユーザーの画面やフォーカスを乱していないか）。
// - Win32 API（EnumWindows など）は windows クレート経由で直接呼び、ドライバーの申告を OS 側から裏取りする。

use std::collections::HashSet;
use std::process::{Command, Stdio};
use std::time::Duration;

use cua_driver_testkit::e2e::{
    execute_case, recording_evidence, CaseSpec, Delivery, DriverRoute, Evidence, Observation,
    OracleKind, RefusalCode, Scope, Targeting,
};
use cua_driver_testkit::sentinel::ForegroundSentinel;
use cua_driver_testkit::{harness_app, spawn_in_job, Driver, McpDriver};
use windows::core::BOOL;
use windows::Win32::Foundation::{HWND, LPARAM, TRUE};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsIconic,
    ShowWindow, SW_MINIMIZE,
};

// 【補足】最小化されたウィンドウの扱いを検証する。手順:
// 1. Electron ハーネスを起動し、Win32 の ShowWindow(SW_MINIMIZE) で最小化する（IsIconic が true になるまで待つ）。
// 2. list_windows の結果に対象ウィンドウが含まれ、minimized=true / is_on_screen=false であることを確認。
// 3. on_screen_only=true では対象ウィンドウが除外されることを確認。
// 4. bring_to_front で restored=true が返り、実際に最小化が解除される（IsIconic が false になる）ことを確認。
// 5. 再度 list_windows して minimized=false / is_on_screen=true に変わったことを確認。
// 最小化ウィンドウが一覧から消えるとエージェントは復元する手段を失うため、「一覧に出る＋復元できる」の両方が必要。
#[test]
#[ignore]
fn minimized_window_is_listed_and_bring_to_front_restores_it() {
    let cell_id = "windows-electron-minimized-window-restore";
    let case = CaseSpec::delivered(
        cell_id,
        "electron",
        "chromium",
        "minimized_window_restore",
        Targeting::NotApplicable,
        Delivery::Foreground,
        Scope::Window,
        DriverRoute::Composite,
        vec![OracleKind::FixtureState, OracleKind::Protocol],
    );
    execute_case(case, |evidence| {
        let executable = harness_app("harness-electron", "CuaTestHarness.Electron.exe");
        assert!(
            executable.exists(),
            "required Electron launch harness is missing: {}",
            executable.display()
        );
        let mut driver =
            McpDriver::spawn_named(cell_id).expect("required source-built driver did not start");
        *evidence = recording_evidence(driver.recording_dir());
        let mut command = Command::new(&executable);
        command.stdout(Stdio::null()).stderr(Stdio::null());
        let app = spawn_in_job(&mut command).expect("Electron harness did not start");
        let pid = app.id();
        driver.reaper().push(app);

        let (window_id, _) = wait_for_window(pid);
        // 【補足】ドライバーが返す window_id は HWND（Win32 のウィンドウハンドル＝ポインタ値）を数値化したもの。
        // Win32 API の呼び出しは Rust では unsafe ブロック内で行う必要がある。
        let hwnd = HWND(window_id as *mut _);
        unsafe {
            let _ = ShowWindow(hwnd, SW_MINIMIZE);
        }
        wait_until(Duration::from_secs(2), || {
            unsafe { IsIconic(hwnd) }.as_bool()
        });
        driver.start_behavior_recording();

        let listed = driver.call("list_windows", serde_json::json!({"pid": pid as i64}));
        let window = listed.structured()["windows"]
            .as_array()
            .and_then(|windows| {
                windows
                    .iter()
                    .find(|window| window["window_id"].as_u64() == Some(window_id))
            })
            .expect("minimized target window missing from list_windows");
        assert_eq!(window["minimized"].as_bool(), Some(true));
        assert_eq!(window["is_on_screen"].as_bool(), Some(false));

        let on_screen = driver.call(
            "list_windows",
            serde_json::json!({"pid": pid as i64, "on_screen_only": true}),
        );
        assert!(
            on_screen.structured()["windows"]
                .as_array()
                .is_some_and(|windows| windows
                    .iter()
                    .all(|window| { window["window_id"].as_u64() != Some(window_id) })),
            "on_screen_only retained minimized target"
        );

        let restored = driver.call(
            "bring_to_front",
            serde_json::json!({"pid": pid as i64, "window_id": window_id}),
        );
        assert!(!restored.is_error(), "restore failed: {}", restored.text());
        assert_eq!(restored.structured()["restored"].as_bool(), Some(true));
        wait_until(Duration::from_secs(2), || {
            !unsafe { IsIconic(hwnd) }.as_bool()
        });

        let listed = driver.call("list_windows", serde_json::json!({"pid": pid as i64}));
        let window = listed.structured()["windows"]
            .as_array()
            .and_then(|windows| {
                windows
                    .iter()
                    .find(|window| window["window_id"].as_u64() == Some(window_id))
            })
            .expect("restored target window missing from list_windows");
        assert_eq!(window["minimized"].as_bool(), Some(false));
        assert_eq!(window["is_on_screen"].as_bool(), Some(true));
        Observation::delivered(
            vec![OracleKind::FixtureState, OracleKind::Protocol],
            Evidence::default(),
        )
    });
}

// 【補足】launch_app に start_minimized=true を指定したとき、ユーザーの前面作業を乱さないことを検証する。
// Windows ではアプリを確実に背面のまま起動する手段が無いため、仕様上は「起動しないで background_unavailable で
// 正直に拒否する」のが正解（expecting_refusal で宣言している）。手順:
// 1. ForegroundSentinel（最前面の監視用ウィンドウ）を起動し、起動前のウィンドウ一覧を記録する。
// 2. observe_desktop の中で launch_app を呼び、フォーカス・Z 順序・カーソル・入力漏れに変化が無いかを計測する。
// 3. 応答がエラーかつ code=background_unavailable であることを確認する。
// 4. 少し待ってから、新しいウィンドウが 1 つも増えていないこと（拒否したのに裏で起動していないこと）を確認する。
#[test]
#[ignore]
fn launch_app_minimized_preserves_foreground() {
    let case = CaseSpec::delivered(
        "windows-electron-launch-app-background",
        "electron",
        "chromium",
        "launch_app",
        Targeting::NotApplicable,
        Delivery::Background,
        Scope::Window,
        DriverRoute::WindowsShellExecute,
        vec![
            OracleKind::FixtureState,
            OracleKind::Focus,
            OracleKind::ZOrder,
            OracleKind::Cursor,
            OracleKind::NoLeakedInput,
        ],
    )
    .expecting_refusal(vec![RefusalCode::BackgroundUnavailable]);
    execute_case(case, |evidence| {
        let executable = harness_app("harness-electron", "CuaTestHarness.Electron.exe");
        assert!(
            executable.exists(),
            "required Electron launch harness is missing: {}",
            executable.display()
        );
        let mut driver = McpDriver::spawn_named("windows-electron-launch-app-background")
            .expect("required source-built driver did not start");
        *evidence = recording_evidence(driver.recording_dir());
        let sentinel = ForegroundSentinel::launch(&mut driver);
        let before = window_ids();
        driver.start_behavior_recording();

        let (response, mut passed) = sentinel
            .observe_desktop(|| {
                driver.call(
                    "launch_app",
                    serde_json::json!({
                        "path": executable.to_string_lossy(),
                        "start_minimized": true
                    }),
                )
            })
            .unwrap_or_else(|error| panic!("minimized launch disturbed the desktop: {error}"));
        assert_required_background_oracles(&passed);
        assert!(
            response.is_error(),
            "minimized launch unexpectedly proceeded"
        );
        assert_eq!(
            response.structured()["code"].as_str(),
            Some("background_unavailable"),
            "minimized launch returned the wrong refusal: {}",
            response.text()
        );
        std::thread::sleep(Duration::from_millis(500));
        assert!(
            window_ids().is_subset(&before),
            "refused minimized launch created a new desktop window"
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

// 【補足】Win32 の EnumWindows で全トップレベルウィンドウを列挙し、(PID, HWND 数値, タイトル) の一覧を返す。
// タイトルが空のウィンドウは除外する。EnumWindows はコールバック方式なので、結果を貯める Vec への
// 生ポインタを LPARAM に詰めて渡し、コールバック内で元の型に戻して push している（C の void* 受け渡しと同じ発想）。
// コールバックが TRUE を返すと列挙が続行される。
fn native_windows() -> Vec<(u32, u64, String)> {
    unsafe extern "system" fn callback(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let windows = &mut *(lparam.0 as *mut Vec<(u32, u64, String)>);
        let title_len = GetWindowTextLengthW(hwnd);
        if title_len > 0 {
            let mut title = vec![0u16; title_len as usize + 1];
            let copied = GetWindowTextW(hwnd, &mut title);
            if copied > 0 {
                let mut pid = 0u32;
                GetWindowThreadProcessId(hwnd, Some(&mut pid));
                windows.push((
                    pid,
                    hwnd.0 as u64,
                    String::from_utf16_lossy(&title[..copied as usize]),
                ));
            }
        }
        TRUE
    }

    let mut windows = Vec::new();
    unsafe {
        let _ = EnumWindows(
            Some(callback),
            LPARAM(&mut windows as *mut Vec<(u32, u64, String)> as isize),
        );
    }
    windows
}

// 【補足】指定 PID のプロセスがウィンドウを作るまで最大 10 秒、100ms 間隔でポーリングする。
fn wait_for_window(pid: u32) -> (u64, String) {
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        if let Some((_, window_id, title)) = native_windows()
            .into_iter()
            .find(|(window_pid, _, _)| *window_pid == pid)
        {
            return (window_id, title);
        }
        assert!(
            std::time::Instant::now() < deadline,
            "timed out waiting for pid {pid} to create a window"
        );
        std::thread::sleep(Duration::from_millis(100));
    }
}

// 【補足】条件（predicate クロージャ）が true になるまで 25ms 間隔で待つ。期限切れなら assert で失敗。
fn wait_until(timeout: Duration, predicate: impl Fn() -> bool) {
    let deadline = std::time::Instant::now() + timeout;
    while !predicate() {
        assert!(
            std::time::Instant::now() < deadline,
            "condition did not become true within {timeout:?}"
        );
        std::thread::sleep(Duration::from_millis(25));
    }
}

// 【補足】現在のトップレベルウィンドウの HWND 集合。起動前後で比較し、新規ウィンドウの有無を調べる。
fn window_ids() -> HashSet<u64> {
    native_windows()
        .into_iter()
        .map(|(_, window_id, _)| window_id)
        .collect()
}

// 【補足】背面動作の検証で必須の判定項目（Focus / ZOrder / Cursor / NoLeakedInput）が
// すべて合格リストに入っているかを確認する。どれかが観測できなかった場合に「確認したつもり」で通さないため。
fn assert_required_background_oracles(passed: &[OracleKind]) {
    for required in [
        OracleKind::Focus,
        OracleKind::ZOrder,
        OracleKind::Cursor,
        OracleKind::NoLeakedInput,
    ] {
        assert!(
            passed.contains(&required),
            "minimized launch omitted required {required:?} oracle"
        );
    }
}
