//! Parity check for the `mcp-config` CLI subcommand.
//!
//! CLI サブコマンド `mcp-config` の動作を参照実装と照合する。

// 【補足】このファイルの役割:
// Windows 版 cua-driver の CLI サブコマンド `mcp-config`（各 AI クライアントに cua-driver を MCP サーバーとして登録するための設定例を表示する） について、出力形式と終了コードが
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

    // 【補足】(引数, 出力に含まれるべき文字列の一覧) の組を並べたテーブル駆動テスト（JUnit の @ParameterizedTest に相当）。
    // 引数なしは汎用の JSON 設定（mcpServers）、--client を付けると Claude Code・Codex・Cursor などに合わせた
    // コマンドや設定ファイルの書式になる。MCP を使わないクライアント（pi、prime-agent）では案内文を出す。
    let cases = [
        // Each (args, expected substrings)
        // 各組に、引数と期待する部分文字列を指定する。
        (
            vec![],
            vec![
                "\"mcpServers\"",
                "\"cua-driver\"",
                "\"command\":",
                "\"args\": [\"mcp\"]",
            ],
        ),
        (
            vec!["--client", "claude"],
            vec!["claude mcp add --transport stdio cua-driver"],
        ),
        (vec!["--client", "codex"], vec!["codex mcp add cua-driver"]),
        (
            vec!["--client", "cursor"],
            vec!["\"type\": \"stdio\"", "\"mcpServers\""],
        ),
        (
            vec!["--client", "openclaw"],
            vec!["openclaw mcp set cua-driver"],
        ),
        (
            vec!["--client", "opencode"],
            vec!["opencode.ai/config.json", "\"type\": \"local\""],
        ),
        (
            vec!["--client", "hermes"],
            vec!["mcp_servers:", "cua-driver:"],
        ),
        (
            vec!["--client", "pi"],
            vec!["does not support MCP natively"],
        ),
        (
            vec!["--client", "prime-agent"],
            vec!["No MCP registration is required", "skills install"],
        ),
    ];

    for (args, needles) in cases {
        // 【補足】`args.iter().copied()` は &&str を &str にコピーしたイテレーターで、extend で末尾に追加する。
        let mut cmd_args = vec!["mcp-config"];
        cmd_args.extend(args.iter().copied());
        let out = Command::new(&exe).args(&cmd_args).output().expect("run");
        assert!(out.status.success(), "mcp-config {args:?} failed: {out:?}");
        let stdout = String::from_utf8_lossy(&out.stdout);
        for needle in &needles {
            assert!(
                stdout.contains(needle),
                "mcp-config {args:?} output missing {needle:?}\n--- stdout ---\n{stdout}"
            );
        }
        println!("mcp-config {args:?} OK");
    }

    // Unknown client → exit 2, stderr names valid clients.
    // 未知のクライアントなら終了コード 2 となり、
    // 標準エラーに有効なクライアント名を表示する。
    let out = Command::new(&exe)
        .args(["mcp-config", "--client", "bogus"])
        .output()
        .expect("run");
    assert_eq!(out.status.code(), Some(2), "unknown client should exit 2");
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        stderr.contains("Unknown client 'bogus'") && stderr.contains("claude"),
        "unknown-client stderr wrong: {stderr:?}"
    );
    println!("unknown-client err OK");

    println!("\n✅ PASS: mcp-config 9 client paths + unknown-client error verified");
}

// 【補足】Windows 以外でビルドしたときの空の main。
// examples はワークスペースのビルドで全 OS 向けにコンパイルされるため、名前付きパイプや Win32 API に
// 依存する本体は `#[cfg(target_os = "windows")]`（条件付きコンパイル。Java にはない仕組み）で
// Windows 限定にし、他の OS では何もしない main を用意してビルドエラーを防ぐ。
#[cfg(not(target_os = "windows"))]
fn main() {}
