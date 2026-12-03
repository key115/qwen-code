// Bake Swift runtime rpaths into the cua-driver binary on macOS.
//
// The `screencapturekit` dep ships a small Swift-bridge shim that links
// against the Swift Concurrency runtime (`@rpath/libswift_Concurrency.dylib`
// and friends). Its own build.rs emits `cargo:rustc-link-arg=-Wl,-rpath,…`
// directives, but those only flow through to the binary linker when the
// emitting crate is the final binary crate — for transitive deps Cargo
// silently drops them. So we re-emit the same rpaths from here.
//
// On Windows, embed the Per-Monitor V2 DPI-awareness manifest so the
// process sees physical pixels (no DWM coordinate virtualization) at
// 125%/150%/200% scaling and clicks land where screenshots say they do.
// macOS の cua-driver バイナリに Swift ランタイムの rpath を組み込む。
//
// 依存先の `screencapturekit` は、Swift Concurrency ランタイム
// （`@rpath/libswift_Concurrency.dylib` など）にリンクする小さな Swift ブリッジを同梱する。
// その build.rs は `cargo:rustc-link-arg=-Wl,-rpath,…` ディレクティブを出力するが、
// バイナリのリンカーまで届くのは最終的な実行ファイルを作るクレート自身が出力した場合
// だけ。間接依存分は Cargo が通知せずに捨てるため、ここで同じ rpath を再度出力する。
//
// Windows では Per-Monitor V2 の DPI 対応マニフェストを埋め込む。
// 125%・150%・200% の拡大率でも、プロセスは DWM による座標の仮想化を受け
// ず物理ピクセルを取得でき、スクリーンショットの該当位置にクリックが届く。

// 【補足】このファイルの役割: cua-driver 本体クレートの Cargo ビルドスクリプト（コンパイル前に実行）。
// println!("cargo:...") の出力は Cargo への指示として解釈される:
//   cargo:rustc-link-search=... → リンカーにライブラリ／フレームワークの検索パスを追加
//   cargo:rustc-link-arg=-Wl,-rpath,... → 実行時にも dylib を探すパス（rpath）をバイナリに埋め込む
// rpath が無いと、macOS で起動時に libswift_Concurrency.dylib が見つからずクラッシュする。
// 注意: build.rs 内の #[cfg(target_os)] は「ビルドを実行するホスト」の OS を指し、
// CARGO_CFG_TARGET_OS は「ビルド対象」の OS を指す。後者で判定しているのはクロスビルドへの配慮。
// Windows 側の cua-driver.rc はマニフェストなどのリソースを記述したリソーススクリプト【推測】。

fn main() {
    #[cfg(target_os = "windows")]
    {
        embed_resource::compile("cua-driver.rc", embed_resource::NONE);
    }

    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        return;
    }
    emit_sdk_framework_search_path();
    emit_swift_runtime_link_args();
}

// 【補足】macOS SDK のパス（環境変数 SDKROOT、無ければ `xcrun --show-sdk-path` の結果）配下の
// System/Library/Frameworks をフレームワーク検索パスに加える。
fn emit_sdk_framework_search_path() {
    let sdk_root = std::env::var("SDKROOT").unwrap_or_else(|_| {
        std::process::Command::new("xcrun")
            .args(["--sdk", "macosx", "--show-sdk-path"])
            .output()
            .ok()
            .and_then(|out| String::from_utf8(out.stdout).ok())
            .map(|out| out.trim().to_owned())
            .unwrap_or_default()
    });

    if !sdk_root.is_empty() {
        println!("cargo:rustc-link-search=framework={sdk_root}/System/Library/Frameworks");
    }
}

// 【補足】Swift ランタイムが置かれている可能性のあるディレクトリを列挙し、存在するものだけを
// 検索パスと rpath に追加する。候補は 3 系統:
//   1. OS 標準の /usr/lib/swift（無条件で rpath に追加）
//   2. `xcode-select -p` が示す Xcode／Command Line Tools 配下の各バージョン
//   3. `xcrun --find swiftc` で見つかった swiftc の隣の lib ディレクトリ
// BTreeSet（ソート済み集合、Java の TreeSet 相当）で重複を除き、出力順も安定させている。
fn emit_swift_runtime_link_args() {
    use std::collections::BTreeSet;
    use std::path::{Path, PathBuf};
    use std::process::Command;

    println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");

    let mut dirs = BTreeSet::new();

    if let Ok(out) = std::process::Command::new("xcode-select")
        .arg("-p")
        .output()
    {
        if out.status.success() {
            let xcode_path = String::from_utf8_lossy(&out.stdout).trim().to_string();
            let developer_dir = PathBuf::from(xcode_path);
            for sub in [
                "Toolchains/XcodeDefault.xctoolchain/usr/lib/swift/macosx",
                "Toolchains/XcodeDefault.xctoolchain/usr/lib/swift-5.5/macosx",
                "Toolchains/XcodeDefault.xctoolchain/usr/lib/swift-6.2/macosx",
                "usr/lib/swift/macosx",
                "usr/lib/swift-5.5/macosx",
                "usr/lib/swift-6.2/macosx",
            ] {
                dirs.insert(developer_dir.join(sub));
            }
        }
    }

    if let Ok(out) = Command::new("xcrun").args(["--find", "swiftc"]).output() {
        if out.status.success() {
            let swiftc = PathBuf::from(String::from_utf8_lossy(&out.stdout).trim().to_string());
            if let Some(usr_dir) = swiftc.parent().and_then(Path::parent) {
                for sub in [
                    "lib/swift/macosx",
                    "lib/swift-5.5/macosx",
                    "lib/swift-6.2/macosx",
                ] {
                    dirs.insert(usr_dir.join(sub));
                }
            }
        }
    }

    for dir in dirs {
        if dir.is_dir() {
            println!("cargo:rustc-link-search=native={}", dir.display());
            println!("cargo:rustc-link-arg=-Wl,-rpath,{}", dir.display());
        }
    }
}
