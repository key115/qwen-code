//! Parity check for `cua-driver status` + `cua-driver stop` CLI subcommands.
//!
//! CLI サブコマンド `cua-driver status` と `cua-driver stop` の動作を参照実装と照合する。

// 【補足】このファイルの役割:
// Windows 版 cua-driver の CLI サブコマンド `status`（デーモンの稼働確認）と `stop`（デーモン停止） について、出力形式と終了コードが
// 参照実装である macOS 版（Swift 製）と一致するかを確かめる互換性（parity）チェック。
// デーモンへのパイプ通信ではなく、ビルド済みの qwen-cua-driver.exe を子プロセスとして起動し、
// 標準出力・標準エラー・終了コードを assert! で検証する。
// 前提: 先に debug ビルド（cargo build）で rust/target/debug/qwen-cua-driver.exe を作っておく。
// 実行方法: cargo run -p platform-windows --example <このファイル名（拡張子なし）>
// cargo test ではビルドされるだけで実行されない。CLI 本体は crates/cua-driver/src/ にある。
// 注意: 実行するとデーモンを実際に停止する。後半はデーモンが止まった状態での挙動を確認する。
use std::process::Command;

#[cfg(target_os = "windows")]
fn main() {
    // 【補足】テスト対象の実行ファイルのパスを組み立てる。
    // `env!("CARGO_MANIFEST_DIR")` はコンパイル時に埋め込まれる、このクレート（crates/platform-windows）の場所。
    // parent() を 2 回たどって rust/ に上がり、target/debug/qwen-cua-driver.exe を指す（release ビルドだけでは存在しない）。
    // 以降の `Command::new(&exe).arg(..).output()` は Java の ProcessBuilder 相当で、子プロセスを起動して終了まで待ち、
    // 終了コード・標準出力・標準エラーをまとめて受け取る。
    let exe = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .join("target/debug/qwen-cua-driver.exe");

    // Assume a daemon is running for these tests.
    // これらのテストはデーモンが起動済みであることを前提とする。

    // 1. status — should match Swift's 3-line output format.
    // 1. status の出力は Swift 版の3行形式と一致するはず。
    let out = Command::new(&exe).arg("status").output().expect("status");
    assert!(
        out.status.success(),
        "status should succeed when daemon is running"
    );
    let stdout = String::from_utf8_lossy(&out.stdout);
    let lines: Vec<&str> = stdout.lines().collect();
    assert!(
        lines.len() >= 2,
        "status should print at least 2 lines, got: {stdout:?}"
    );
    assert_eq!(
        lines[0], "Qwen Cua Driver daemon is running",
        "first line wrong: {:?}",
        lines[0]
    );
    assert!(
        lines[1].trim_start().starts_with("socket:"),
        "second line should start with 'socket:': {:?}",
        lines[1]
    );
    if lines.len() >= 3 {
        assert!(
            lines[2].trim_start().starts_with("pid:"),
            "third line should start with 'pid:': {:?}",
            lines[2]
        );
    }
    println!("status OK");

    // 2. stop — should produce silent stdout on success (Swift parity).
    // 2. stop が成功すると Swift 版と同じく標準出力には何も書かない。
    let out2 = Command::new(&exe).arg("stop").output().expect("stop");
    assert!(
        out2.status.success(),
        "stop should succeed when daemon is running"
    );
    let stdout2 = String::from_utf8_lossy(&out2.stdout);
    assert!(
        stdout2.trim().is_empty(),
        "Swift's stop is silent on success; got stdout: {stdout2:?}"
    );
    println!("stop OK (silent stdout, matches Swift)");

    // 【補足】終了コード 1 は「デーモンが動いていない」を表す。スクリプトから稼働状態を判定するのに使われる。
    // 3. status after stop — exit code 1, stderr "not running".
    // 3. 停止後の status は終了コード 1、標準エラーに「not running」。
    let out3 = Command::new(&exe).arg("status").output().expect("status2");
    assert_eq!(
        out3.status.code(),
        Some(1),
        "status after stop should exit 1"
    );
    let stderr3 = String::from_utf8_lossy(&out3.stderr);
    assert!(
        stderr3.contains("Qwen Cua Driver daemon is not running"),
        "stderr should say 'not running': {stderr3:?}"
    );
    println!("status-not-running OK");

    // 4. stop on dead daemon — exit 1, stderr "not running".
    // 4. すでに終了したデーモンへの stop は終了コード 1、標準エラーに「not running」。
    let out4 = Command::new(&exe).arg("stop").output().expect("stop2");
    assert_eq!(
        out4.status.code(),
        Some(1),
        "stop on dead daemon should exit 1"
    );
    let stderr4 = String::from_utf8_lossy(&out4.stderr);
    assert!(
        stderr4.contains("Qwen Cua Driver daemon is not running"),
        "stderr should say 'not running': {stderr4:?}"
    );
    println!("stop-not-running OK");

    println!("\n✅ PASS: status + stop output + exit codes match Swift");
}

// 【補足】Windows 以外でビルドしたときの空の main。
// examples はワークスペースのビルドで全 OS 向けにコンパイルされるため、名前付きパイプや Win32 API に
// 依存する本体は `#[cfg(target_os = "windows")]`（条件付きコンパイル。Java にはない仕組み）で
// Windows 限定にし、他の OS では何もしない main を用意してビルドエラーを防ぐ。
#[cfg(not(target_os = "windows"))]
fn main() {}
