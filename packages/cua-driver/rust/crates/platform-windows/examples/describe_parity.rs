//! Parity check for the `describe` CLI subcommand.
//!
//! CLI サブコマンド `describe` の動作を参照実装と照合する。

// 【補足】このファイルの役割:
// Windows 版 cua-driver の CLI サブコマンド `describe`（1 つのツールの説明と入力スキーマを表示する） について、出力形式と終了コードが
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

    // 1. Known tool — describe `click`.
    // 1. 登録済みのツール `click` の説明を取得する。
    let out = Command::new(&exe)
        .args(["describe", "click"])
        .output()
        .expect("run cua-driver describe click");
    assert!(out.status.success(), "describe click failed: {:?}", out);
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(
        stdout.starts_with("name: click\n"),
        "describe should start with 'name: click\\n', got: {:?}",
        &stdout[..stdout.len().min(40)]
    );
    assert!(
        stdout.contains("\ndescription:\n"),
        "describe missing description: block"
    );
    assert!(
        stdout.contains("\ninput_schema:\n"),
        "describe missing input_schema: block"
    );
    // The JSON schema after should be pretty-printed (multi-line).
    // その後に表示される JSON スキーマは複数行に整形されているはず。
    let schema_section = stdout.split("\ninput_schema:\n").nth(1).unwrap_or("");
    assert!(
        schema_section.contains("\n  "),
        "input_schema should be pretty-printed JSON"
    );
    println!("describe known-tool OK");

    // 【補足】64 は BSD 系の sysexits.h で EX_USAGE（使い方の誤り）を表す慣習的な終了コード。
    // 2. Unknown tool — exit code 64, stderr lists tools alphabetically.
    // 2. 未知のツールでは終了コード 64 となり、標準エラーにツールを名前順で表示する。
    let out2 = Command::new(&exe)
        .args(["describe", "this_tool_does_not_exist"])
        .output()
        .expect("run cua-driver describe missing");
    assert_eq!(
        out2.status.code(),
        Some(64),
        "exit code should be 64 (EX_USAGE), got: {:?}",
        out2.status.code()
    );
    let stderr = String::from_utf8_lossy(&out2.stderr);
    assert!(
        stderr.contains("Unknown tool: this_tool_does_not_exist"),
        "stderr missing 'Unknown tool:' line: {stderr:?}"
    );
    assert!(
        stderr.contains("Available tools:"),
        "stderr missing 'Available tools:' header"
    );
    // Parse the listed tools (each on its own indented line) and verify sort.
    // 字下げして1行ずつ表示されたツールを読み取り、ソート順を確かめる。
    // 【補足】2 文字の空白で始まる行をツール名として集め、ソートしたコピーと一致するか（= 元から名前順か）を比べる。
    let listed: Vec<&str> = stderr
        .lines()
        .filter(|l| l.starts_with("  ") && !l.trim().is_empty())
        .map(|l| l.trim())
        .collect();
    let mut sorted = listed.clone();
    sorted.sort();
    assert_eq!(
        listed, sorted,
        "available tools should be sorted alphabetically"
    );
    println!("describe unknown-tool OK ({} tools listed)", listed.len());

    println!("\n✅ PASS: describe known/unknown paths + Swift sort verified");
}

// 【補足】Windows 以外でビルドしたときの空の main。
// examples はワークスペースのビルドで全 OS 向けにコンパイルされるため、名前付きパイプや Win32 API に
// 依存する本体は `#[cfg(target_os = "windows")]`（条件付きコンパイル。Java にはない仕組み）で
// Windows 限定にし、他の OS では何もしない main を用意してビルドエラーを防ぐ。
#[cfg(not(target_os = "windows"))]
fn main() {}
