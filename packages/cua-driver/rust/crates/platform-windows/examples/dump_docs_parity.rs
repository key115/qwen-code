//! Parity check for `cua-driver dump-docs`.
//!
//! `cua-driver dump-docs` の動作を参照実装と照合する。

// 【補足】このファイルの役割:
// Windows 版 cua-driver の CLI サブコマンド `dump-docs`（CLI とツール（MCP）の説明を JSON でまとめて出力する） について、出力形式と終了コードが
// 参照実装である macOS 版（Swift 製）と一致するかを確かめる互換性（parity）チェック。
// デーモンへのパイプ通信ではなく、ビルド済みの qwen-cua-driver.exe を子プロセスとして起動し、
// 標準出力・標準エラー・終了コードを assert! で検証する。
// 前提: 先に debug ビルド（cargo build）で rust/target/debug/qwen-cua-driver.exe を作っておく。
// 実行方法: cargo run -p platform-windows --example <このファイル名（拡張子なし）>
// cargo test ではビルドされるだけで実行されない。CLI 本体は crates/cua-driver/src/ にある。
// ドキュメント生成などの外部ツールがこの JSON を読む想定【推測】。--type で出力範囲、--pretty で整形を選ぶ。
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

    // 1. Default: --type=all → {cli, mcp}.
    // 1. 既定の --type=all は {cli, mcp} を返す。
    let out = Command::new(&exe).arg("dump-docs").output().expect("run");
    assert!(out.status.success());
    let stdout = String::from_utf8_lossy(&out.stdout);
    let v: serde_json::Value = serde_json::from_str(&stdout).expect("valid JSON");
    assert!(v.get("cli").is_some(), "--type=all should have 'cli' key");
    assert!(v.get("mcp").is_some(), "--type=all should have 'mcp' key");
    assert!(v.pointer("/mcp/version").is_some(), "mcp.version missing");
    let tools = v
        .pointer("/mcp/tools")
        .and_then(|t| t.as_array())
        .expect("mcp.tools array");
    assert!(!tools.is_empty(), "mcp.tools should not be empty");
    println!("dump-docs (default) OK — {} tools", tools.len());

    // 2. --type=mcp → just {version, tools: [...]}.
    // 2. --type=mcp は {version, tools: [...]} だけを返す。
    let out2 = Command::new(&exe)
        .args(["dump-docs", "--type", "mcp"])
        .output()
        .expect("run");
    let v2: serde_json::Value =
        serde_json::from_str(&String::from_utf8_lossy(&out2.stdout)).expect("valid JSON");
    assert!(
        v2.get("cli").is_none(),
        "--type=mcp should NOT have 'cli' key"
    );
    assert!(
        v2.get("version").is_some(),
        "--type=mcp top-level should have version"
    );
    assert!(
        v2.get("tools").is_some(),
        "--type=mcp top-level should have tools"
    );
    println!("dump-docs --type=mcp OK");

    // 3. --type=cli → CLI section only (stub on Rust).
    // 3. --type=cli は CLI のセクションだけを返す。Rust 版ではスタブ。
    let out3 = Command::new(&exe)
        .args(["dump-docs", "--type", "cli"])
        .output()
        .expect("run");
    let v3: serde_json::Value =
        serde_json::from_str(&String::from_utf8_lossy(&out3.stdout)).expect("valid JSON");
    assert!(
        v3.get("mcp").is_none(),
        "--type=cli should NOT have 'mcp' key"
    );
    assert!(
        v3.get("version").is_some(),
        "--type=cli should have version"
    );
    println!("dump-docs --type=cli OK");

    // 4. --pretty: should have multi-line output.
    // 4. --pretty は複数行に整形して出力する。
    let out4 = Command::new(&exe)
        .args(["dump-docs", "--pretty"])
        .output()
        .expect("run");
    let stdout4 = String::from_utf8_lossy(&out4.stdout);
    assert!(
        stdout4.lines().count() > 10,
        "--pretty should produce multi-line output"
    );
    println!("dump-docs --pretty OK ({} lines)", stdout4.lines().count());

    println!("\n✅ PASS: dump-docs --type cli/mcp/all + --pretty all work");
}

// 【補足】Windows 以外でビルドしたときの空の main。
// examples はワークスペースのビルドで全 OS 向けにコンパイルされるため、名前付きパイプや Win32 API に
// 依存する本体は `#[cfg(target_os = "windows")]`（条件付きコンパイル。Java にはない仕組み）で
// Windows 限定にし、他の OS では何もしない main を用意してビルドエラーを防ぐ。
#[cfg(not(target_os = "windows"))]
fn main() {}
