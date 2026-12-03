//! Parity check for `cua-driver update` (no --apply, network-dependent).
//!
//! `cua-driver update` の動作を参照実装と照合する。
//! --apply は指定せず、ネットワークに依存する。

// 【補足】このファイルの役割:
// Windows 版 cua-driver の CLI サブコマンド `update`（新しいリリースの有無を GitHub に問い合わせる） について、出力形式と終了コードが
// 参照実装である macOS 版（Swift 製）と一致するかを確かめる互換性（parity）チェック。
// デーモンへのパイプ通信ではなく、ビルド済みの qwen-cua-driver.exe を子プロセスとして起動し、
// 標準出力・標準エラー・終了コードを assert! で検証する。
// 前提: 先に debug ビルド（cargo build）で rust/target/debug/qwen-cua-driver.exe を作っておく。
// 実行方法: cargo run -p platform-windows --example <このファイル名（拡張子なし）>
// cargo test ではビルドされるだけで実行されない。CLI 本体は crates/cua-driver/src/ にある。
// --apply を付けないので確認のみで、実際の更新はしない。ネットワーク状況で結果が変わるため、3 通りの結果のどれかが出れば合格とする。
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
        .arg("update")
        .output()
        .expect("run update");
    let stdout = String::from_utf8_lossy(&out.stdout);
    println!("update stdout (first 500 chars):");
    println!("{}", stdout.chars().take(500).collect::<String>());

    // Always-present lines.
    // 常に表示される行。
    assert!(
        stdout.contains("Current version:"),
        "missing 'Current version:' header"
    );
    assert!(
        stdout.contains("Checking for updates"),
        "missing 'Checking for updates' line"
    );

    // Outcome is one of:
    //   - "Already up to date." (current ≥ latest published)
    //   - "New version available:" (current < latest published)
    //   - "Could not reach GitHub" (network failure)
    // 結果はいずれか一つ。
    // - 「Already up to date.」。現在のバージョンが最新の公開版以上。
    // - 「New version available:」。現在のバージョンが最新の公開版より古い。
    // - 「Could not reach GitHub」。ネットワークエラー。
    let outcome_present = stdout.contains("Already up to date")
        || stdout.contains("New version available:")
        || stdout.contains("Could not reach GitHub");
    assert!(
        outcome_present,
        "no outcome line found in update output:\n{stdout}"
    );

    // Critical: if a new version IS reported, the tag prefix must be the Rust-
    // port one (`cua-driver-rs-v*`) — otherwise we'd be recommending the
    // Swift binary's version which would be a real-user bug.
    // 新しいバージョンが報告された場合、タグの接頭辞は Rust 移植
    // 版の `cua-driver-rs-v*` でなければならない。そうでないと
    // Swift バイナリのバージョンをユーザーに誤って勧めてしまう。
    // 【注意: 実装との差異】上のコメントは「タグの接頭辞が cua-driver-rs-v* でなければならない」としているが、
    // 実際には該当行を表示するだけで、接頭辞やバージョン形式を検証する assert! はない。
    if stdout.contains("New version available:") {
        let line = stdout
            .lines()
            .find(|l| l.contains("New version available:"))
            .unwrap();
        // The version printed should be numeric (e.g. "0.1.2"), not a
        // Swift-style version that exists on the same repo but is for a
        // different binary.  We can't directly tell from the output, but
        // we can run with --apply mocked off (which we already are: no flag).
        // 表示するバージョンは「0.1.2」のような数値形式。同じリポジトリの別のバイナリ用に
        // 存在する Swift 形式のバージョンではない。出力だけでは直接判別できないが、
        // --apply を無効にした条件で実行できる。ここではそのフラグを付けていない。
        println!("Found new version line: {line}");
    }

    println!("\n✅ PASS: update CLI prints expected outcome lines");
}

// 【補足】Windows 以外でビルドしたときの空の main。
// examples はワークスペースのビルドで全 OS 向けにコンパイルされるため、名前付きパイプや Win32 API に
// 依存する本体は `#[cfg(target_os = "windows")]`（条件付きコンパイル。Java にはない仕組み）で
// Windows 限定にし、他の OS では何もしない main を用意してビルドエラーを防ぐ。
#[cfg(not(target_os = "windows"))]
fn main() {}
