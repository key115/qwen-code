//! Linux process-level readiness when AT-SPI accepts a connection but stalls.
//!
//! AT-SPI が接続を受け付けたまま応答しなくなる場合
//! に、Linux でプロセスの準備状態を検証する。

// 【補足】このファイルの役割: Linux でドライバーを `serve`（デーモン）モードで起動したとき、
// AT-SPI（Linux のアクセシビリティ API。D-Bus セッションバス経由で通信する）が接続だけ受け付けて
// 応答しない状態でも、一定時間で待機を打ち切ってデーモンのソケットを開く（起動が完了する）ことを確認する。
// これが無いと、デスクトップ環境の不調でアクセシビリティが固まっているだけで、ドライバー全体が起動せず
// MCP クライアント（AI エージェント）から一切使えなくなる。Linux 専用（下の `#![cfg]`）。
#![cfg(target_os = "linux")]

use std::os::unix::net::{UnixListener, UnixStream};
use std::process::{Command, Stdio};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::{Duration, Instant};

use cua_driver_testkit::{spawn_in_job, ChildReaper};

// 【補足】テストの流れ:
//   1. 一時ディレクトリに偽の D-Bus セッションバス（Unix ソケット）を作り、別スレッドで接続を受け付けるだけで
//      一切応答しない（release されるまで接続を保持する）「固まったバス」を用意する
//   2. 実際のドライバー実行ファイル（env!("CARGO_BIN_EXE_qwen-cua-driver") はビルド済みバイナリのパスを
//      コンパイル時に埋め込む Cargo の機能）を、DBUS_SESSION_BUS_ADDRESS をその偽バスに向けて serve 起動する
//   3. 最大 6 秒間、デーモンのソケットに接続できるかをポーリングする
//   4. ドライバーが偽バスに実際に接続したこと（＝本当に AT-SPI 初期化で待たされた状況だったこと）と、
//      それでもデーモンソケットが開いたことを確認する
// mpsc::channel はスレッド間のメッセージ通路（Java の BlockingQueue に近い）で、偽バスのスレッドを終わらせる合図に使う。
// ChildReaper はスコープ終了時に子プロセスを確実に終了させる testkit の仕組み。
#[test]
fn serve_binds_while_reachable_atspi_initialization_is_stalled() {
    let directory = tempfile::Builder::new()
        .prefix("cua-atspi-startup-")
        .tempdir_in("/tmp")
        .expect("temporary startup-test directory");
    let bus_path = directory.path().join("stalled-session-bus.sock");
    let daemon_socket = directory.path().join("driver.sock");
    let bus = UnixListener::bind(&bus_path).expect("bind reachable stalled bus");
    bus.set_nonblocking(true)
        .expect("make stalled bus listener nonblocking");
    let accepted = Arc::new(AtomicBool::new(false));
    let accepted_in_server = accepted.clone();
    let (release_tx, release_rx) = std::sync::mpsc::channel();
    let bus_server = std::thread::spawn(move || {
        let accept_deadline = Instant::now() + Duration::from_secs(10);
        let connection = loop {
            match bus.accept() {
                Ok((connection, _)) => break Some(connection),
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    if Instant::now() >= accept_deadline {
                        break None;
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(error) => panic!("accept driver bus connection: {error}"),
            }
        };
        if connection.is_some() {
            accepted_in_server.store(true, Ordering::SeqCst);
            let _ = release_rx.recv_timeout(Duration::from_secs(10));
        }
    });

    let mut command = Command::new(env!("CARGO_BIN_EXE_qwen-cua-driver"));
    command
        .args([
            "serve",
            "--socket",
            daemon_socket.to_str().expect("UTF-8 daemon socket"),
            "--no-overlay",
            "--no-permissions-gate",
        ])
        .env(
            "DBUS_SESSION_BUS_ADDRESS",
            format!("unix:path={}", bus_path.display()),
        )
        .env("CUA_DRIVER_RS_DISABLE_A11Y_ADVERTISE", "1")
        .env("CUA_DRIVER_RS_TELEMETRY_ENABLED", "false")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    let mut reaper = ChildReaper::new();
    let child = spawn_in_job(&mut command).expect("spawn cua-driver serve");
    reaper.push(child);

    let readiness_deadline = Instant::now() + Duration::from_secs(6);
    while Instant::now() < readiness_deadline {
        if UnixStream::connect(&daemon_socket).is_ok() {
            break;
        }
        std::thread::sleep(Duration::from_millis(25));
    }

    let ready = UnixStream::connect(&daemon_socket).is_ok();
    let _ = release_tx.send(());
    bus_server.join().expect("join stalled bus server");
    assert!(
        accepted.load(Ordering::SeqCst),
        "driver never reached the listening session-bus socket"
    );
    assert!(
        ready && daemon_socket.exists(),
        "serve did not bind after the bounded AT-SPI readiness wait"
    );
}
