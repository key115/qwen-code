//! Exact-window certification for macOS `bring_to_front`.
//!
//! The assertions deliberately do not consume cua-driver's `list_windows` or
//! internal verifier. System Events independently reports the frontmost process
//! and AX focused window, while a direct CoreGraphics query provides the
//! WindowServer front-to-back order.
//!
//! Run with:
//! `cargo test -p cua-driver --test bring_to_front_macos_test -- --ignored --nocapture --test-threads=1`
//!
//! macOS の `bring_to_front` が指定されたウィンドウを正確に前面に出すか検証する。
//!
//! 判定には cua-driver の `list_windows` や内部の検証処理を使わない。どのプロセスが
//! 最前面にあるか、AX 上でどのウィンドウにフォーカスがあるかは System Events から独立に
//! 取得し、WindowServer での手前から奥への並び順は CoreGraphics に直接問い合わせる。

// 【補足】このファイルの役割: macOS でドライバーの bring_to_front ツール（指定したウィンドウを前面に出す）が、
// 「プロセスだけでなく指定したそのウィンドウ」を本当に前面にしたか、また失敗すべき場面で誤って成功を
// 報告しないかを検証する E2E テスト。テスト対象のドライバー自身の判定を信用せず、
// System Events（AppleScript を osascript で実行）と CoreGraphics（CGWindowListCopyWindowInfo）という
// 独立した観測手段（oracle）で結果を確かめるのがポイント。
// 3 つのテスト（すべて `#[ignore]`。実デスクトップと権限付与済みの macOS が必要）:
//   1. 2 ウィンドウ持つアプリの 2 番目のウィンドウを正確に前面化でき、元のアプリにも戻せる
//   2. モーダルシート（ダイアログ）が付いた親ウィンドウは前面化できないので、エラーを返す
//   3. フローティングパネル（通常レイヤー 0 以外のウィンドウ）は「通常ウィンドウではない」エラーで拒否し、
//      拒否する前にフォーカスを奪わない
#![cfg(target_os = "macos")]

use std::collections::{HashMap, HashSet};
use std::ffi::c_void;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use core_foundation::{
    array::{CFArray, CFArrayRef},
    base::{CFGetTypeID, CFTypeRef, TCFType},
    boolean::CFBoolean,
    dictionary::CFDictionary,
    number::CFNumber,
    string::CFString,
};
use cua_driver_testkit::{harness_app, Driver, McpDriver};

// 【補足】テスト用ハーネスアプリのウィンドウタイトル。AppKit 版を対象、SwiftUI 版を「覆い隠す側（occluder）」に使う。
const MAIN_TITLE: &str = "CuaTestHarness AppKit";
const SECONDARY_TITLE: &str = "CuaTestHarness AppKit Secondary";
const OCCLUDER_TITLE: &str = "CuaTestHarness SwiftUI";
// 【補足】`extern "C"` で macOS の CoreGraphics フレームワークの C 関数を直接宣言する（Java の JNI に近い FFI）。
// 画面上のウィンドウ一覧（手前から奥の順）を取得する関数。
#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGWindowListCopyWindowInfo(option: u32, relative_to_window: u32) -> CFArrayRef;
}

// 【補足】CoreGraphics から得たウィンドウ情報。layer 0 が通常のアプリウィンドウで、
// フローティングパネルやメニューバーなどは 0 以外のレイヤーになる。
#[derive(Debug, Clone)]
struct OracleWindow {
    id: u32,
    pid: u32,
    layer: i32,
}

// 【補足】起動したハーネスのプロセス ID と、ハーネスが自分のウィンドウ ID を書き出すレポート用一時ファイル。
struct Fixture {
    pid: u32,
    report: tempfile::NamedTempFile,
}

// 【補足】覆い隠す側のアプリ。Drop（スコープ終了時の後始末）で kill -TERM して確実に終了させる。
struct Occluder {
    pid: u32,
}

impl Drop for Occluder {
    fn drop(&mut self) {
        let _ = Command::new("kill")
            .args(["-TERM", &self.pid.to_string()])
            .status();
    }
}

// 【補足】環境変数 HARNESS_APPKIT_APP で指定され実在すればそれを、無ければ既定のビルド成果物の場所を使う
// （下の occluder_exe も同様）。`.app` バンドル内の実行ファイルのパスを返す。
fn harness_exe() -> std::path::PathBuf {
    std::env::var("HARNESS_APPKIT_APP")
        .map(std::path::PathBuf::from)
        .ok()
        .filter(|path| path.exists())
        .unwrap_or_else(|| harness_app("harness-appkit", "CuaTestHarness.AppKit.app"))
        .join("Contents/MacOS/CuaTestHarness.AppKit")
}

fn occluder_exe() -> std::path::PathBuf {
    std::env::var("HARNESS_SWIFTUI_APP")
        .map(std::path::PathBuf::from)
        .ok()
        .filter(|path| path.exists())
        .unwrap_or_else(|| harness_app("harness-swiftui", "CuaTestHarness.SwiftUI.app"))
        .join("Contents/MacOS/CuaTestHarness.SwiftUI")
}

// 【補足】AppKit ハーネスを起動する。mode（"two-windows" / "sheet" / "floating"）を環境変数で渡すと、
// ハーネスはそれに応じたウィンドウ構成を作る。
fn launch(driver: &mut McpDriver, mode: Option<&str>) -> Fixture {
    let exe = harness_exe();
    assert!(exe.exists(), "required AppKit harness missing at {exe:?}");
    let report = tempfile::NamedTempFile::new().expect("create AppKit window report");
    let mut command = Command::new(exe);
    command.stdout(Stdio::null()).stderr(Stdio::null());
    command.env("CUA_HARNESS_WINDOW_REPORT", report.path());
    if let Some(mode) = mode {
        command.env("CUA_HARNESS_BRING_TO_FRONT_MODE", mode);
    }
    let child = cua_driver_testkit::spawn_in_job(&mut command).expect("launch AppKit harness");
    let pid = child.id();
    driver.reaper().push(child);
    Fixture { pid, report }
}

// 【補足】pgrep で、指定した実行ファイルのパスと完全一致するプロセスの PID 一覧を得る。
fn running_executable_pids(exe: &std::path::Path) -> HashSet<u32> {
    let output = Command::new("pgrep")
        .args([
            "-f",
            "-x",
            "--",
            exe.to_str().expect("UTF-8 SwiftUI fixture path"),
        ])
        .output()
        .expect("query SwiftUI fixture processes");
    if !output.status.success() {
        return HashSet::new();
    }
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| line.trim().parse().ok())
        .collect()
}

// 【補足】SwiftUI ハーネスを `open -n -g`（新しいインスタンスを、背面のまま）で LaunchServices 経由で起動する。
// open コマンドは PID を返さないので、起動前後の PID 集合の差分から新しいプロセスを特定する。
fn launch_occluder(_driver: &mut McpDriver) -> Occluder {
    let exe = occluder_exe();
    assert!(
        exe.exists(),
        "required distinct-bundle SwiftUI occluder missing at {exe:?}"
    );
    let app = exe
        .ancestors()
        .nth(3)
        .expect("SwiftUI executable is inside an app bundle");
    let previous = running_executable_pids(&exe);
    let opened = Command::new("open")
        .args(["-n", "-g"])
        .arg(app)
        .status()
        .expect("launch SwiftUI occluder through LaunchServices");
    assert!(opened.success(), "LaunchServices rejected SwiftUI occluder");

    let deadline = Instant::now() + Duration::from_secs(12);
    loop {
        if let Some(pid) = running_executable_pids(&exe).difference(&previous).next() {
            return Occluder { pid: *pid };
        }
        assert!(
            Instant::now() < deadline,
            "LaunchServices SwiftUI process did not appear"
        );
        std::thread::sleep(Duration::from_millis(100));
    }
}

// 【補足】指定 PID の通常ウィンドウ（layer 0）が画面に現れるまで最大 12 秒待ち、そのウィンドウ ID を返す。
fn wait_for_ordinary_window(pid: u32) -> u32 {
    let deadline = Instant::now() + Duration::from_secs(12);
    loop {
        if let Some(window) = cg_windows()
            .into_iter()
            .find(|window| window.pid == pid && window.layer == 0)
        {
            return window.id;
        }
        assert!(
            Instant::now() < deadline,
            "ordinary window for pid {pid} did not appear"
        );
        std::thread::sleep(Duration::from_millis(100));
    }
}

// 【補足】ハーネスがレポートファイルに「名前=ウィンドウID」の形式で書き出した ID を読み、
// 要求した名前すべてのウィンドウが CoreGraphics 上にも現れるまで待つ。
fn wait_for_window_ids(fixture: &Fixture, names: &[&str]) -> HashMap<String, u32> {
    let deadline = Instant::now() + Duration::from_secs(12);
    loop {
        let report = std::fs::read_to_string(fixture.report.path()).unwrap_or_default();
        let ids: HashMap<String, u32> = report
            .lines()
            .filter_map(|line| line.split_once('='))
            .filter_map(|(name, id)| id.parse().ok().map(|id| (name.to_owned(), id)))
            .collect();
        let windows = cg_windows();
        if names.iter().all(|name| {
            ids.get(*name).is_some_and(|id| {
                windows
                    .iter()
                    .any(|window| window.pid == fixture.pid && window.id == *id)
            })
        }) {
            return ids;
        }
        assert!(
            Instant::now() < deadline,
            "windows {names:?} for pid {} did not appear; report={report:?}; observed={windows:?}",
            fixture.pid
        );
        std::thread::sleep(Duration::from_millis(100));
    }
}

// 【補足】CoreGraphics から画面上のウィンドウ一覧を取得し、各ウィンドウの辞書（CFDictionary）から
// 番号・所有 PID・レイヤーを取り出す。Core Foundation の値は型 ID を確認してから変換している。
// wrap_under_create_rule は「所有権を受け取る（後で解放する）」、wrap_under_get_rule は「借りるだけ」という
// Core Foundation のメモリ管理規則に対応した包み方。
fn cg_windows() -> Vec<OracleWindow> {
    // On-screen only | exclude desktop elements. CoreGraphics returns front to back.
    // 画面に表示されているウィンドウだけを対象とし、
    // デスクトップ要素を除く。CoreGraphics は手前から奥の順に返す。
    let raw = unsafe { CGWindowListCopyWindowInfo(1 | 16, 0) };
    assert!(!raw.is_null(), "CGWindowListCopyWindowInfo returned null");
    let array: CFArray<CFTypeRef> = unsafe { CFArray::wrap_under_create_rule(raw) };
    let mut windows = Vec::new();
    for item in array.iter() {
        let item = *item;
        if unsafe { CFGetTypeID(item) } != CFDictionary::<*const c_void, *const c_void>::type_id() {
            continue;
        }
        let dictionary: CFDictionary<*const c_void, *const c_void> =
            unsafe { CFDictionary::wrap_under_get_rule(item as _) };
        let number = |key: &str| -> i64 {
            let key = CFString::new(key);
            dictionary
                .find(key.as_concrete_TypeRef() as *const c_void)
                .and_then(|value| unsafe {
                    let value = *value;
                    (CFGetTypeID(value) == CFNumber::type_id())
                        .then(|| CFNumber::wrap_under_get_rule(value as _).to_i64())
                        .flatten()
                })
                .unwrap_or_default()
        };
        let on_screen = {
            let key = CFString::new("kCGWindowIsOnscreen");
            dictionary
                .find(key.as_concrete_TypeRef() as *const c_void)
                .is_some_and(|value| unsafe {
                    let value = *value;
                    CFGetTypeID(value) == CFBoolean::type_id()
                        && bool::from(CFBoolean::wrap_under_get_rule(value as _))
                })
        };
        if on_screen {
            windows.push(OracleWindow {
                id: number("kCGWindowNumber") as u32,
                pid: number("kCGWindowOwnerPID") as u32,
                layer: number("kCGWindowLayer") as i32,
            });
        }
    }
    windows
}

// 【補足】System Events に問い合わせて、最前面のプロセスの PID を得る（ドライバーとは独立した観測手段）。
fn frontmost_pid() -> u32 {
    let output = Command::new("osascript")
        .args([
            "-e",
            "tell application \"System Events\" to unix id of first process whose frontmost is true",
        ])
        .output()
        .expect("query frontmost process");
    assert!(
        output.status.success(),
        "frontmost oracle failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout)
        .trim()
        .parse()
        .expect("frontmost oracle pid")
}

// 【補足】指定プロセスの AXFocusedWindow（キーボードフォーカスを持つウィンドウ）のタイトルを得る。
fn focused_window_title(pid: u32) -> String {
    let script = format!(
        "tell application \"System Events\" to tell (first process whose unix id is {pid}) to get name of value of attribute \"AXFocusedWindow\""
    );
    let output = Command::new("osascript")
        .args(["-e", &script])
        .output()
        .expect("query AX focused window");
    assert!(
        output.status.success(),
        "focused-window oracle failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_owned()
}

// 【補足】テストの前提条件を作るために、ドライバーを使わず AppleScript でアプリを前面化しウィンドウを持ち上げる（AXRaise）。
fn activate_and_raise(pid: u32, title: &str) {
    let script = format!(
        "tell application \"System Events\" to tell (first process whose unix id is {pid})\nset frontmost to true\nperform action \"AXRaise\" of window \"{title}\"\nend tell"
    );
    let output = Command::new("osascript")
        .args(["-e", &script])
        .output()
        .expect("activate fixture window");
    assert!(
        output.status.success(),
        "fixture activation failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    std::thread::sleep(Duration::from_millis(250));
}

// 【補足】通常レイヤーで最も手前にあるウィンドウ（CoreGraphics の Z オーダー上の先頭）。
fn layer_zero_front() -> OracleWindow {
    cg_windows()
        .into_iter()
        .find(|window| window.layer == 0)
        .expect("at least one ordinary on-screen window")
}

// 【補足】テスト 1: AppKit ハーネスの main を前面化してから SwiftUI アプリで覆い、secondary を bring_to_front する。
// 応答の各フラグ（activated / request_accepted / process_activated / exact_window_effect.verified）が true で、
// 独立した 3 つの観測（最前面プロセス・フォーカスウィンドウ・Z オーダー）でも secondary が前面であることを確認する。
// その後、覆っていたアプリにも bring_to_front で戻せることを確認する。
#[test]
#[ignore]
fn exact_secondary_window_is_verified_and_prior_app_can_recover_focus() {
    let mut driver = McpDriver::spawn_macos_daemon_proxy_named("macos-bring-to-front-exact")
        .expect("start installed macOS daemon proxy");
    let target = launch(&mut driver, Some("two-windows"));
    let target_windows = wait_for_window_ids(&target, &["main", "secondary"]);
    let secondary = target_windows["secondary"];
    // Use a distinct bundle identity for the prior app. Raw-launching a second
    // copy of the AppKit fixture lets AX and WindowServer select that process's
    // window while NSWorkspace continues to report the other same-bundle
    // instance as frontmost, which is not representative app recovery.
    // 直前まで前面にあったアプリには別のバンドル識別子を使う。AppKit のテスト用アプリを
    // 直接もう一つ起動すると、AX と WindowServer がそのプロセスのウィンドウを
    // 選んでも、NSWorkspace は同じバンドルのもう一方を最前面と報告し続ける場合
    // がある。これでは、アプリが再びフォーカスを得る通常の状況を検証できない。
    let occluder = launch_occluder(&mut driver);
    let occluder_main = wait_for_ordinary_window(occluder.pid);

    activate_and_raise(target.pid, MAIN_TITLE);
    activate_and_raise(occluder.pid, OCCLUDER_TITLE);
    assert_ne!(
        layer_zero_front().id,
        secondary,
        "precondition: secondary already frontmost"
    );

    let result = driver.call(
        "bring_to_front",
        serde_json::json!({"pid": target.pid, "window_id": secondary}),
    );
    assert!(
        !result.is_error(),
        "exact bring_to_front failed: {}; raw={}",
        result.text(),
        result.raw
    );
    assert_eq!(result.structured()["activated"], true);
    assert_eq!(result.structured()["request_accepted"], true);
    assert_eq!(result.structured()["process_activated"], true);
    assert_eq!(result.structured()["exact_window_effect"]["verified"], true);
    assert_eq!(
        frontmost_pid(),
        target.pid,
        "independent frontmost-process oracle"
    );
    assert_eq!(
        focused_window_title(target.pid),
        SECONDARY_TITLE,
        "independent AX key-window oracle"
    );
    assert_eq!(
        layer_zero_front().id,
        secondary,
        "independent CGWindow z-order oracle"
    );

    assert_ne!(focused_window_title(target.pid), MAIN_TITLE);

    let recovered = driver.call(
        "bring_to_front",
        serde_json::json!({"pid": occluder.pid, "window_id": occluder_main}),
    );
    assert!(
        !recovered.is_error(),
        "prior app recovery failed: {}",
        recovered.text()
    );
    assert_eq!(frontmost_pid(), occluder.pid);
    assert_eq!(layer_zero_front().id, occluder_main);
}

// 【補足】テスト 2: 親ウィンドウにモーダルシートが付いていると親自体はキーウィンドウになれない。
// その状態で親の前面化を要求したら、偽の成功ではなくエラー（activated=false）を返すことを確認する。
#[test]
#[ignore]
fn modal_sheet_never_yields_false_parent_success() {
    let mut driver = McpDriver::spawn_macos_daemon_proxy_named("macos-bring-to-front-sheet")
        .expect("start installed macOS daemon proxy");
    let target = launch(&mut driver, Some("sheet"));
    let windows = wait_for_window_ids(&target, &["main", "secondary", "sheet"]);
    let parent = windows["main"];
    let result = driver.call(
        "bring_to_front",
        serde_json::json!({"pid": target.pid, "window_id": parent}),
    );
    assert!(
        result.is_error(),
        "modal parent falsely reported success: {}",
        result.raw
    );
    assert_eq!(result.structured()["activated"], false);
    assert_ne!(focused_window_title(target.pid), MAIN_TITLE);
}

// 【補足】テスト 3: フローティングパネル（layer != 0）を指定したら、コード "bring_to_front_window_not_ordinary" で拒否し、
// request_accepted=false、かつ検証の段階で覆っていたアプリからフォーカスを奪っていないことを確認する。
#[test]
#[ignore]
fn floating_panel_is_typed_nonordinary_without_focus_theft() {
    let mut driver = McpDriver::spawn_macos_daemon_proxy_named("macos-bring-to-front-floating")
        .expect("start installed macOS daemon proxy");
    let target = launch(&mut driver, Some("floating"));
    let windows = wait_for_window_ids(&target, &["main", "secondary", "floating"]);
    let floating_id = windows["floating"];
    let floating = cg_windows()
        .into_iter()
        .find(|window| window.pid == target.pid && window.id == floating_id)
        .expect("floating panel in CoreGraphics oracle");
    assert_ne!(
        floating.layer, 0,
        "fixture floating panel unexpectedly ordinary"
    );
    let occluder = launch(&mut driver, None);
    wait_for_window_ids(&occluder, &["main"]);
    activate_and_raise(occluder.pid, MAIN_TITLE);

    let result = driver.call(
        "bring_to_front",
        serde_json::json!({"pid": target.pid, "window_id": floating.id}),
    );
    assert!(
        result.is_error(),
        "floating panel falsely reported success: {}",
        result.raw
    );
    assert_eq!(
        result.structured()["code"],
        "bring_to_front_window_not_ordinary"
    );
    assert_eq!(result.structured()["request_accepted"], false);
    assert_eq!(
        frontmost_pid(),
        occluder.pid,
        "validation stole focus before refusing"
    );
}
