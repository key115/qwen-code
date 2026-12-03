//! One strict GUI/recording preflight before a canonical E2E lane runs.
//!
//! 標準の E2E テストを開始する前に、GUI と記録の動作をまとめて厳密に確認する。

// 【補足】このファイルの役割:
// - CI/VM で E2E テスト群（harness_*_test.rs、cross_platform_behavior_test.rs など）を流す前に、
//   「そもそも環境が正しく整っているか」を 1 回だけ厳しく確認する前段チェック（preflight）。
// - 確認内容（run_preflight の順）:
//   1. チェックアウトしたソースが CI の指定コミット（CUA_E2E_SOURCE_SHA）と一致する
//   2. ソースからビルドしたドライバーが実行でき、バージョンが Cargo.toml と一致する
//   3. 接続したドライバー（macOS はインストール済みデーモン）も同じバージョン・同じコミット由来
//   4. テストアプリを起動し、ウィンドウ・アクセシビリティツリー・スクリーンショットが揃って取れる
//   5. 前面監視（ForegroundSentinel）がわざと起こした違反を検出できる（カナリア）
//   6. 録画（recording.mp4）が生成され、ffprobe/ffmpeg で読めて、真っ黒でない
// - ここで失敗すれば、後続テストの失敗は「コードのバグ」ではなく「環境の問題」と切り分けられる。
//   結果は write_environment_from_env で環境レコード（ready / error）として書き出され、
//   レポーターが集計に使う。
// - `#![cfg(any(...))]` は Windows/macOS/Linux 以外ではファイルごとコンパイルしない指定。

#![cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]

use std::any::Any;
use std::collections::HashSet;
use std::panic::{self, AssertUnwindSafe};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

#[cfg(target_os = "linux")]
use cua_driver_testkit::e2e::DisplayServer;
use cua_driver_testkit::e2e::{write_environment_from_env, EnvironmentRecord};
use cua_driver_testkit::observer::TargetWindow;
use cua_driver_testkit::sentinel::ForegroundSentinel;
use cua_driver_testkit::{driver_binary, harness_app, spawn_in_job, Driver, McpDriver};

// 【補足】preflight で起動するテストアプリの情報。path=実行ファイル、args=起動引数、
// title=ウィンドウを探すためのタイトル断片、ax_marker=アクセシビリティツリーに必ず現れる目印文字列。
// `&'static str` は「プログラム全体の寿命を持つ文字列参照」＝文字列リテラルのこと。
struct PreflightFixture {
    path: std::path::PathBuf,
    args: Vec<&'static str>,
    title: &'static str,
    ax_marker: &'static str,
}

// 【補足】テストアプリの子プロセスを預かるガード（RAII パターン。Java の try-with-resources に相当）。
// ウィンドウ待ちの途中で panic しても、Drop で kill + wait して孤児プロセスを残さない。
// 準備完了後は into_child() で中身を取り出し、driver.reaper() に所有権を移す
// （Option を take() で None にするので、このガードの Drop では何もしなくなる）。
struct FixtureChildGuard {
    child: Option<Child>,
}

impl FixtureChildGuard {
    fn new(child: Child) -> Self {
        Self { child: Some(child) }
    }

    fn child_mut(&mut self) -> &mut Child {
        self.child.as_mut().expect("fixture child guard is armed")
    }

    fn into_child(mut self) -> Child {
        self.child.take().expect("fixture child guard is armed")
    }
}

impl Drop for FixtureChildGuard {
    fn drop(&mut self) {
        if let Some(child) = &mut self.child {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

// 【補足】OS ごとに使うテストアプリを選ぶ。基本は Electron 版（Web 技術の UI）。
// Electron には --force-renderer-accessibility を付け、Chromium のアクセシビリティツリーを
// 最初から有効にする（付けないと支援技術が接続するまでツリーが空のことがある）。
// Linux でネイティブ GUI 用のレーン（CUA_E2E_INTERNAL_LANE=native）では GTK3 アプリを使う。
fn preflight_fixture() -> PreflightFixture {
    #[cfg(target_os = "windows")]
    {
        PreflightFixture {
            path: harness_app("harness-electron", "CuaTestHarness.Electron.exe"),
            args: vec![
                "--no-sandbox",
                "--disable-gpu",
                "--force-renderer-accessibility",
            ],
            title: "CuaTestHarness Electron",
            ax_marker: "WEB_HARNESS_MARKER_v1",
        }
    }
    #[cfg(target_os = "macos")]
    {
        PreflightFixture {
            path: harness_app(
                "harness-electron",
                "CuaTestHarness.Electron.app/Contents/MacOS/Electron",
            ),
            args: vec!["--force-renderer-accessibility"],
            title: "CuaTestHarness Electron",
            ax_marker: "WEB_HARNESS_MARKER_v1",
        }
    }
    #[cfg(target_os = "linux")]
    {
        if std::env::var("CUA_E2E_INTERNAL_LANE").as_deref() == Ok("native") {
            PreflightFixture {
                path: harness_app("harness-gtk3", "CuaTestHarness.Gtk3"),
                args: Vec::new(),
                title: "CuaTestHarness GTK3",
                ax_marker: "HARNESS_TEXT_MARKER_v1",
            }
        } else {
            PreflightFixture {
                path: harness_app("harness-electron", "CuaTestHarness.Electron"),
                args: vec![
                    "--no-sandbox",
                    "--disable-gpu",
                    "--force-renderer-accessibility",
                ],
                title: "CuaTestHarness Electron",
                ax_marker: "WEB_HARNESS_MARKER_v1",
            }
        }
    }
}

// 【補足】macOS では画面収録・アクセシビリティの権限（TCC）がアプリ単位で付与されるため、
// 権限付与済みのインストール済みデーモンにプロキシ接続する。他 OS ではソースからビルドした
// ドライバーを直接起動する。どちらも名前 "environment-preflight" で録画ディレクトリを作る。
fn spawn_driver() -> McpDriver {
    #[cfg(target_os = "macos")]
    {
        McpDriver::spawn_macos_daemon_proxy_named("environment-preflight")
            .expect("installed CuaDriver daemon is not available")
    }
    #[cfg(not(target_os = "macos"))]
    {
        McpDriver::spawn_named("environment-preflight")
            .expect("source-built cua-driver could not be started")
    }
}

// 【補足】応答にスクリーンショットが含まれるか。MCP の content 配列に type="image" がある形式と、
// structuredContent に base64 PNG を持つ形式の両方に対応する（経路によって返し方が違うため）。
fn has_image(response: &cua_driver_testkit::ToolResponse) -> bool {
    response.raw["result"]["content"]
        .as_array()
        .map(|content| {
            content
                .iter()
                .any(|item| item["type"].as_str() == Some("image"))
        })
        .unwrap_or(false)
        || response.structured()["screenshot_png_base64"]
            .as_str()
            .map(|png| !png.is_empty())
            .unwrap_or(false)
}

// 【補足】「準備完了」の判定条件。エラーでない・要素が 1 つ以上・目印文字列あり・画像あり、の
// 4 条件すべてが同時に満たされる必要がある。判定だけを純粋関数に切り出してあるので、
// GUI 無しの単体テスト（readiness_requires_... ）で条件の組み合わせを検証できる。
fn readiness_contract(
    is_error: bool,
    element_count: usize,
    marker_present: bool,
    image_present: bool,
) -> bool {
    !is_error && element_count > 0 && marker_present && image_present
}

// 【補足】get_window_state の応答から判定材料を取り出して readiness_contract に渡す。
// 要素数は element_count があればそれを、無ければ elements 配列の長さを使う（応答形式の差を吸収）。
fn preflight_state_ready(response: &cua_driver_testkit::ToolResponse, ax_marker: &str) -> bool {
    let element_count = response.structured()["element_count"]
        .as_u64()
        .map(|count| count as usize)
        .or_else(|| response.structured()["elements"].as_array().map(Vec::len))
        .unwrap_or_default();
    readiness_contract(
        response.is_error(),
        element_count,
        response.tree_text().contains(ax_marker),
        has_image(response),
    )
}

// 【補足】preflight 本体。失敗はすべて assert!/expect による panic で表し、
// 呼び出し元 canonical_e2e_environment_is_ready が catch_unwind で捕まえて記録する。
fn run_preflight() {
    // 【補足】手順 1: ソースのコミット確認。git が使えない環境（ソースだけ同期した VM など）では
    // .cua-e2e-source-sha というマーカーファイルの内容で代用する。
    let expected_sha = std::env::var("CUA_E2E_SOURCE_SHA").ok();
    if let Some(expected_sha) = expected_sha.as_deref() {
        assert!(
            expected_sha.len() == 40 && expected_sha.chars().all(|ch| ch.is_ascii_hexdigit()),
            "CUA_E2E_SOURCE_SHA must be a full commit SHA"
        );
        let source = Command::new("git").args(["rev-parse", "HEAD"]).output();
        let actual_sha = source
            .ok()
            .filter(|source| source.status.success())
            .map(|source| String::from_utf8_lossy(&source.stdout).trim().to_owned())
            .or_else(|| {
                let marker = std::env::var_os("CUA_E2E_SOURCE_MARKER")
                    .map(std::path::PathBuf::from)
                    .unwrap_or_else(|| std::path::PathBuf::from(".cua-e2e-source-sha"));
                std::fs::read_to_string(marker)
                    .ok()
                    .map(|source| source.trim().to_owned())
            })
            .expect("neither git HEAD nor .cua-e2e-source-sha identifies the synced source");
        assert_eq!(
            actual_sha.to_ascii_lowercase(),
            expected_sha.to_ascii_lowercase(),
            "checked-out source does not match the workflow's resolved SHA"
        );
    }

    // 【補足】手順 2: ビルド済みドライバーの `--version` 出力に、このテストクレートの
    // バージョン（env!("CARGO_PKG_VERSION") はコンパイル時に埋め込まれる値）が含まれるか確認する。
    let driver_path = driver_binary();
    assert!(
        driver_path.is_file(),
        "source-built driver is missing at {}",
        driver_path.display()
    );
    let version = Command::new(&driver_path)
        .arg("--version")
        .output()
        .expect("source-built driver --version failed");
    assert!(
        version.status.success(),
        "source-built driver is not runnable"
    );
    let version = String::from_utf8_lossy(&version.stdout);
    assert!(
        version.contains(env!("CARGO_PKG_VERSION")),
        "driver version mismatch: {version}"
    );

    let fixture = preflight_fixture();
    assert!(
        fixture.path.exists(),
        "required preflight fixture is missing at {}",
        fixture.path.display()
    );
    let recordings_root = std::env::var_os("CUA_E2E_RECORDINGS_ROOT")
        .expect("CUA_E2E_RECORDINGS_ROOT is required for canonical E2E");

    // 【補足】手順 3: 実際に接続したドライバー（macOS ではインストール済みデーモン）が
    // 同じバージョン・同じコミットか確認する。古いデーモンに繋がったまま新コードをテストする事故を防ぐ。
    // 録画ディレクトリが成果物ルート配下にあることも確認する（成果物として回収されるように）。
    let mut driver = spawn_driver();
    let config = driver.call("get_config", serde_json::json!({}));
    assert!(
        !config.is_error(),
        "connected driver get_config failed: {}",
        config.text()
    );
    assert_eq!(
        config.structured()["version"].as_str(),
        Some(env!("CARGO_PKG_VERSION")),
        "connected driver version does not match the source build"
    );
    if let Some(expected_sha) = expected_sha.as_deref() {
        assert_eq!(
            config.structured()["source_sha"].as_str(),
            Some(expected_sha),
            "connected driver was not built from the requested source SHA"
        );
    }
    let recording_dir = driver
        .recording_dir()
        .expect("preflight evidence directory was not prepared")
        .to_path_buf();
    assert!(
        recording_dir.starts_with(&recordings_root),
        "preflight recording escaped the artifact root"
    );

    // 【補足】手順 4: アプリ起動前のウィンドウ ID 一覧を控えておき、起動後に「新しく現れた」
    // ウィンドウだけを対象にする（同名の古いウィンドウが残っていても取り違えないため）。
    let before = driver.call("list_windows", serde_json::json!({}));
    assert!(!before.is_error(), "list_windows failed: {}", before.text());
    let before_ids = before.structured()["windows"]
        .as_array()
        .map(|windows| {
            windows
                .iter()
                .filter_map(|window| window["window_id"].as_u64())
                .collect::<HashSet<_>>()
        })
        .unwrap_or_default();

    let mut command = Command::new(&fixture.path);
    command
        .args(&fixture.args)
        .stdout(Stdio::null())
        .stderr(Stdio::inherit());
    let child = spawn_in_job(&mut command).expect("preflight fixture failed to launch");
    let launched_pid = child.id() as i64;
    let mut child = FixtureChildGuard::new(child);

    // 【補足】最大 35 秒、200ms 間隔のポーリングループ。各周回で:
    //   a. アプリが早期終了していないか確認（try_wait は待たずに終了状態だけを調べる）
    //   b. list_windows で「新規かつタイトル一致」のウィンドウを探す
    //   c. Linux/X11 では最初の 1 回だけ bring_to_front で前面化する（X11 は表示されていないと
    //      スクリーンショットが取れないため【推測】）
    //   d. get_window_state（capture_mode: "ax"）が準備完了条件を満たせばループを抜ける
    // `loop { ... break 値; }` はループ自体が値を返す Rust の式で、ここでは (pid, window_id) を返す。
    // last_readiness はタイムアウト時のエラーメッセージに直近の状況を載せるためのもの。
    let deadline = Instant::now() + Duration::from_secs(35);
    let mut last_readiness = "fixture window has not appeared".to_owned();
    #[cfg(target_os = "linux")]
    let mut activated_window_id = None;
    let (pid, window_id) = loop {
        if let Some(status) = child
            .child_mut()
            .try_wait()
            .expect("could not inspect preflight fixture process")
        {
            panic!("preflight fixture exited before mapping a window: {status}");
        }
        let windows = driver.call("list_windows", serde_json::json!({}));
        let candidate = windows.structured()["windows"]
            .as_array()
            .and_then(|windows| {
                windows.iter().find_map(|window| {
                    let window_id = window["window_id"].as_u64()?;
                    let is_new = !before_ids.contains(&window_id);
                    let title_matches = window["title"]
                        .as_str()
                        .unwrap_or("")
                        .contains(fixture.title);
                    (is_new && title_matches)
                        .then(|| (window["pid"].as_i64().unwrap_or(launched_pid), window_id))
                })
            });
        if windows.is_error() {
            last_readiness = format!("list_windows failed: {}", windows.text());
        }

        if let Some((pid, window_id)) = candidate {
            #[cfg(target_os = "linux")]
            if DisplayServer::current() == DisplayServer::X11
                && activated_window_id != Some(window_id)
            {
                let activated = driver.call(
                    "bring_to_front",
                    serde_json::json!({ "pid": pid, "window_id": window_id }),
                );
                assert!(
                    !activated.is_error(),
                    "preflight fixture could not be placed on the Linux desktop: {}",
                    activated.text()
                );
                activated_window_id = Some(window_id);
                std::thread::sleep(Duration::from_millis(300));
            }

            let state = driver.call(
                "get_window_state",
                serde_json::json!({
                    "pid": pid,
                    "window_id": window_id,
                    "capture_mode": "ax"
                }),
            );
            if preflight_state_ready(&state, fixture.ax_marker) {
                break (pid, window_id);
            }
            last_readiness = state.text().to_owned();
        }

        if Instant::now() >= deadline {
            panic!(
                "preflight could not map a ready fixture window with AX state and screenshot: {last_readiness}"
            );
        }
        std::thread::sleep(Duration::from_millis(200));
    };
    driver.reaper().push(child.into_child());

    // 【補足】手順 5: 前面監視ウィンドウ（sentinel）を起動し、カナリア検査を行う。
    // 監視が壊れていると背面操作テストが「違反なし」で誤合格するため、ここで検出器自体を検証する。
    let target = TargetWindow {
        pid: pid as u32,
        native_id: window_id,
    };
    let sentinel = ForegroundSentinel::launch(&mut driver);
    // Sentinel activation is preflight setup, not behavior under test. Starting
    // the recorder before launch turns its bring_to_front call into a captured
    // action; nested Wayland then blocks on a setup-only full-display preimage.
    // Keep the deliberate guard canaries in the recording while excluding the
    // activation that establishes their baseline.
    // 監視用ウィンドウをアクティブにするのは事前準備である。起動前に記録を始めると、
    // この準備での bring_to_front まで操作として記録され、入れ子の Wayland では
    // 準備用の全画面画像を取得するところで待ち状態になる。保護機構の動作を意図的に
    // 確認する操作は記録し、その基準状態を作るためのアクティブ化は記録から外す。
    driver.start_behavior_recording();
    sentinel
        .assert_guard_canaries(&mut driver, target)
        .expect("foreground sentinel guard canaries failed");
    drop(sentinel);

    // 【補足】手順 6: driver を drop（破棄）すると録画が停止・確定する。その後、
    // (a) recording.mp4 が空でない (b) 録画エラーファイルが無い (c) ffprobe が動画として認識する
    // (d) ffmpeg で末尾 0.2 秒のフレームを PNG に切り出し、明るさ 30 超の画素が全体の 0.1% 以上ある
    // （＝真っ黒な録画ではない）ことを確認する。画面ロックや表示無しの環境だと (d) で検出できる。
    drop(driver);
    let video = recording_dir.join("recording.mp4");
    assert!(
        std::fs::metadata(&video)
            .map(|metadata| metadata.len() > 0)
            .unwrap_or(false),
        "preflight video is missing or empty at {}",
        video.display()
    );
    assert!(
        !recording_dir.join("recording-error.txt").exists(),
        "preflight recording reported an error"
    );
    let probe = Command::new("ffprobe")
        .args([
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
        ])
        .arg(&video)
        .status()
        .expect("ffprobe is required for canonical E2E");
    assert!(probe.success(), "ffprobe rejected the preflight video");

    let frame = recording_dir.join("preflight-frame.png");
    let extracted = Command::new("ffmpeg")
        .args(["-y", "-sseof", "-0.2", "-i"])
        .arg(&video)
        .args(["-frames:v", "1"])
        .arg(&frame)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .expect("ffmpeg is required for canonical E2E");
    assert!(
        extracted.success(),
        "could not extract preflight video frame"
    );
    let frame = image::open(&frame)
        .expect("preflight video frame is not a readable image")
        .to_rgb8();
    let non_dark_pixels = frame
        .pixels()
        .filter(|pixel| pixel.0.iter().copied().max().unwrap_or(0) > 30)
        .count();
    assert!(
        non_dark_pixels * 1_000 >= frame.pixels().len(),
        "preflight video is effectively blank: {non_dark_pixels}/{} non-dark pixels",
        frame.pixels().len()
    );
}

// 【補足】panic の中身（任意型の Box）からメッセージ文字列を取り出す。
// panic!("{}", x) は String、panic!("固定文字列") は &str を載せるので両方を試す（downcast_ref は
// Java の instanceof + キャストに相当）。
fn panic_message(payload: &Box<dyn Any + Send>) -> String {
    payload
        .downcast_ref::<String>()
        .cloned()
        .or_else(|| {
            payload
                .downcast_ref::<&str>()
                .map(|message| (*message).to_owned())
        })
        .unwrap_or_else(|| "preflight panicked without a string payload".to_owned())
}

// 【補足】GUI 不要の単体テスト。4 条件のどれか 1 つでも欠ければ「準備未完了」になることを確認する
// （例えばスクリーンショットだけ取れてツリーが空の状態を準備完了と誤判定しないように）。
#[test]
fn readiness_requires_nonempty_ax_marker_and_screenshot_together() {
    assert!(readiness_contract(false, 1, true, true));
    assert!(!readiness_contract(false, 0, true, true));
    assert!(!readiness_contract(false, 1, false, true));
    assert!(!readiness_contract(false, 1, true, false));
    assert!(!readiness_contract(true, 1, true, true));
}

// 【補足】preflight のエントリーポイント（#[ignore] なので CI が明示的に実行する）。
// catch_unwind で panic を捕まえ、成功なら ready、失敗なら error として環境レコードを書き出した後、
// resume_unwind で panic を再送出してテスト自体も失敗させる（記録と失敗通知を両立させる）。
#[test]
#[ignore]
fn canonical_e2e_environment_is_ready() {
    let started = Instant::now();
    let outcome = panic::catch_unwind(AssertUnwindSafe(run_preflight));
    match outcome {
        Ok(()) => write_environment_from_env(&EnvironmentRecord::ready(started.elapsed()))
            .expect("write environment record"),
        Err(payload) => {
            let message = panic_message(&payload);
            write_environment_from_env(&EnvironmentRecord::error(started.elapsed(), message))
                .expect("write failed environment record");
            panic::resume_unwind(payload);
        }
    }
}
