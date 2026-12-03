// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cua AI, Inc.

// 【補足】このファイルの役割: バイナリ `cua-contract-gen` のエントリポイント。Rust の契約定義から
// 生成ファイル（JSON）を書き出す、あるいは最新かどうかを検査する開発用ツール。
// - `all`（既定）: 下の 2 つの両方
// - `manifest`: packages/cua-driver/contract/manifest.json（全 MCP ツールの契約。SDK 生成の入力）
// - `computer-use`: packages/cua-driver/typescript/computer-use/interface.json（computer_use.rs のアプリ操作ツール一覧）
// - `--check`: 書き込まずに比較だけ行い、差分があれば失敗する（CI で「生成し忘れ」を検出する）。
// 実行例: `cargo run -p cua-driver-contract --bin cua-contract-gen -- all --check`（contract/README.md 参照）。
use cua_driver_contract::manifest;
use std::fs;
use std::path::{Path, PathBuf};

// 【補足】エラーは Result で受け取り、メッセージを stderr に出して終了コード 1 で終える
// （Rust の main で `?` を使わず自前で整形するのは、出力形式を揃えるため【推測】）。
fn main() {
    if let Err(error) = run() {
        eprintln!("cua-contract-gen: {error}");
        std::process::exit(1);
    }
}

// 【補足】引数の解釈: `-` で始まらない最初の引数を対象（target）、`--check` の有無を検査モードとする。
// 対象が all/manifest/computer-use 以外なら使い方を返してエラー。
// `matches!` は値がパターンのどれかに一致するかを bool で返すマクロ（Java の switch 式で true/false を返すイメージ）。
fn run() -> Result<(), String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let check = args.iter().any(|arg| arg == "--check");
    let target = args
        .iter()
        .find(|arg| !arg.starts_with('-'))
        .map(String::as_str)
        .unwrap_or("all");
    if !matches!(target, "all" | "manifest" | "computer-use") {
        return Err("usage: cua-contract-gen [all|manifest|computer-use] [--check]".into());
    }

    // 【補足】target が "computer-use" 以外（all か manifest）ならマニフェストを生成する。
    // to_string_pretty で整形済み JSON にし、末尾に改行を足す（エディターや prettier の慣習に合わせ、差分を安定させる）。
    if target != "computer-use" {
        let mut contents = serde_json::to_string_pretty(&manifest()).map_err(|e| e.to_string())?;
        contents.push('\n');
        write_or_check(
            &driver_root()?.join("contract/manifest.json"),
            &contents,
            check,
        )?;
    }
    // 【補足】target が "manifest" 以外（all か computer-use）なら Computer Use 用のインターフェース JSON を生成する。
    if target != "manifest" {
        let mut contents =
            serde_json::to_string_pretty(&cua_driver_contract::computer_use::manifest())
                .map_err(|e| e.to_string())?;
        contents.push('\n');
        write_or_check(
            &driver_root()?.join("typescript/computer-use/interface.json"),
            &contents,
            check,
        )?;
    }
    Ok(())
}

// 【補足】packages/cua-driver ディレクトリの絶対パスを求める。
// CARGO_MANIFEST_DIR（= rust/crates/cua-driver-contract）から親を 3 回たどる:
// cua-driver-contract → crates → rust → cua-driver。
fn driver_root() -> Result<PathBuf, String> {
    let crate_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    crate_dir
        .parent()
        .and_then(Path::parent)
        .and_then(Path::parent)
        .map(Path::to_path_buf)
        .ok_or_else(|| "could not resolve packages/cua-driver root".into())
}

// 【補足】生成ファイルを書き出す（または検査する）。安全に置き換えるための手順:
//   1. 検査モードなら、既存ファイルを読んで期待値と比較し、違えば「古い」としてエラーを返す（書き込まない）
//   2. 対象がシンボリックリンクなら、リンク先を誤って上書きしないよう拒否する
//   3. 同じディレクトリに一時ファイル `.名前.tmp.<PID>` を書く
//   4. 既存ファイルがあれば `.名前.bak.<PID>` に退避 → 一時ファイルを本来の名前に rename →
//      rename に失敗したら退避したファイルを元に戻して一時ファイルを消す → 成功したらバックアップを削除
//   5. 既存ファイルが無ければ一時ファイルを rename するだけ
// 書き込み途中でプロセスが落ちても、中途半端な内容の生成ファイルが残りにくいようにするための工夫。
// `?` 演算子は「Err ならその場で return する」糖衣構文（Java の throws 伝播に近い）。
fn write_or_check(path: &Path, expected: &str, check: bool) -> Result<(), String> {
    if check {
        let actual = fs::read_to_string(path)
            .map_err(|error| format!("{} is missing: {error}", path.display()))?;
        if actual != expected {
            return Err(format!(
                "{} is stale; run `cargo run -p cua-driver-contract --bin cua-contract-gen -- all`",
                path.display()
            ));
        }
        println!("checked {}", path.display());
        return Ok(());
    }

    if path.is_symlink() {
        return Err(format!(
            "refusing to overwrite generated symlink {}",
            path.display()
        ));
    }
    let parent = path
        .parent()
        .ok_or_else(|| format!("{} has no parent", path.display()))?;
    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let temporary = parent.join(format!(
        ".{}.tmp.{}",
        path.file_name().unwrap_or_default().to_string_lossy(),
        std::process::id()
    ));
    fs::write(&temporary, expected).map_err(|error| error.to_string())?;

    if path.exists() {
        let backup = parent.join(format!(
            ".{}.bak.{}",
            path.file_name().unwrap_or_default().to_string_lossy(),
            std::process::id()
        ));
        fs::rename(path, &backup).map_err(|error| error.to_string())?;
        if let Err(error) = fs::rename(&temporary, path) {
            let _ = fs::rename(&backup, path);
            let _ = fs::remove_file(&temporary);
            return Err(error.to_string());
        }
        fs::remove_file(backup).map_err(|error| error.to_string())?;
    } else {
        fs::rename(&temporary, path).map_err(|error| error.to_string())?;
    }
    println!("generated {}", path.display());
    Ok(())
}

// 【補足】テスト: マニフェストの出力が整形済み（"{\n" で始まる）で、改行で終わることを確認する。
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manifest_output_is_pretty_and_newline_terminated() {
        let mut output = serde_json::to_string_pretty(&manifest()).expect("serialize manifest");
        output.push('\n');
        assert!(output.starts_with("{\n"));
        assert!(output.ends_with("\n"));
    }
}
