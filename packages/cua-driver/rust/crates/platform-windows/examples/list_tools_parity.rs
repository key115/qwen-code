//! Parity check for the `list-tools` CLI subcommand.
//!
//! Runs the binary directly and asserts:
//! - Output is one tool per line as `"name: <first sentence>"` or just `"name"`.
//! - Lines are sorted alphabetically by tool name (matches Swift's sort).
//! - All expected core tools are present.
//!
//! CLI サブコマンド `list-tools` の動作を参照実装と照合する。
//!
//! バイナリを直接実行し、次の点を確かめる。
//! - 1行に1ツールずつ、`"name: <first sentence>"` または
//! 単に `"name"` という形式で出力する。
//! - 行はツール名のアルファベット順に並び、Swift 版と同じ順序になる。
//! - 想定する主要ツールがすべて含まれる。

// 【補足】このファイルの役割:
// Windows 版 cua-driver の CLI サブコマンド `list-tools`（登録済みツールを 1 行 1 件で一覧表示する） について、出力形式と終了コードが
// 参照実装である macOS 版（Swift 製）と一致するかを確かめる互換性（parity）チェック。
// デーモンへのパイプ通信ではなく、ビルド済みの qwen-cua-driver.exe を子プロセスとして起動し、
// 標準出力・標準エラー・終了コードを assert! で検証する。
// 前提: 先に debug ビルド（cargo build）で rust/target/debug/qwen-cua-driver.exe を作っておく。
// 実行方法: cargo run -p platform-windows --example <このファイル名（拡張子なし）>
// cargo test ではビルドされるだけで実行されない。CLI 本体は crates/cua-driver/src/ にある。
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
    let out = Command::new(&exe)
        .arg("list-tools")
        .output()
        .expect("run cua-driver list-tools");
    assert!(out.status.success(), "list-tools failed: {:?}", out);
    let stdout = String::from_utf8_lossy(&out.stdout);
    let lines: Vec<&str> = stdout.lines().collect();
    assert!(!lines.is_empty(), "no output from list-tools");

    // Names are sorted ascending.
    // ツール名は昇順に並ぶ。
    // 【補足】各行の ":" より前をツール名として取り出す。説明がない行は行全体が名前になる。
    let names: Vec<&str> = lines.iter().map(|l| l.split(':').next().unwrap()).collect();
    let mut sorted = names.clone();
    sorted.sort();
    assert_eq!(
        names, sorted,
        "tools are not sorted alphabetically (Swift parity)"
    );

    // All core tools are present.
    // 主要ツールがすべて含まれる。
    let expected = [
        "click",
        "double_click",
        "right_click",
        "type_text",
        "press_key",
        "hotkey",
        "scroll",
        "screenshot",
        "list_apps",
        "list_windows",
        "get_cursor_position",
        "get_screen_size",
        "launch_app",
        "move_cursor",
        "set_agent_cursor_enabled",
        "set_agent_cursor_motion",
        "get_agent_cursor_state",
        "set_value",
        "get_config",
        "set_config",
        "check_permissions",
        "get_recording_state",
        "start_recording",
        "stop_recording",
    ];
    for tool in expected {
        assert!(
            names.iter().any(|n| *n == tool),
            "missing tool `{tool}` in list-tools output"
        );
    }

    // Each non-empty line should have `name: <summary>` shape OR just `name`.
    // 空でない各行は `name: <summary>` または `name` の形式を取る。
    for line in &lines {
        if line.contains(':') {
            let after = line.split_once(':').unwrap().1;
            assert!(
                after.trim_start().chars().next().is_some(),
                "empty description after colon in line: {line:?}"
            );
        }
    }

    println!("\n✅ PASS: list-tools is alphabetically sorted, all core tools present, format matches Swift");
}

// 【補足】Windows 以外でビルドしたときの空の main。
// examples はワークスペースのビルドで全 OS 向けにコンパイルされるため、名前付きパイプや Win32 API に
// 依存する本体は `#[cfg(target_os = "windows")]`（条件付きコンパイル。Java にはない仕組み）で
// Windows 限定にし、他の OS では何もしない main を用意してビルドエラーを防ぐ。
#[cfg(not(target_os = "windows"))]
fn main() {}
