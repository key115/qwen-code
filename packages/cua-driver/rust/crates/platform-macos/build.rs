fn main() {
    // 【補足】このファイルの役割: platform-macos クレートのビルドスクリプト（build.rs）。
    // - Cargo は本体をコンパイルする前にこの main() を実行し、`println!("cargo:...")` で出力された
    //   行を「リンカーへの指示」として解釈する（Java の Maven/Gradle プラグイン設定をコードで書くイメージ）。
    // - 行うこと:
    //   1. macOS 以外がターゲットなら何もしない（Linux/Windows での workspace ビルドを壊さないため）。
    //   2. AppKit など Apple のフレームワークを明示的にリンクする。
    //   3. SDK のライブラリ検索パスを追加する（libdispatch などを見つけるため）。
    //   4. Swift ランタイムの検索パスと rpath（実行時のライブラリ探索パス）を追加する。
    // - これがないと、リンク時に「シンボルが見つからない」エラーや、テスト実行時に
    //   libswift_Concurrency.dylib が読み込めないエラーになる。
    // - `CARGO_CFG_TARGET_OS` を見るのは、build.rs 自体はビルドするマシン（ホスト）上で動くため、
    //   `#[cfg(target_os)]` ではクロスコンパイル先を判定できないから。
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os != "macos" {
        return;
    }
    // Force AppKit, Foundation, QuartzCore and CoreGraphics to be linked.
    // objc2-app-kit's empty extern block is not enough to propagate
    // framework links through Cargo's dependency graph on all toolchain
    // versions, so we emit the directives explicitly here.
    // AppKit、Foundation、QuartzCore、CoreGraphics を確実にリンクする。objc2-app-kit の
    // 空の extern ブロックだけでは、ツールチェーンの版によっては Cargo の依存関係を通して
    // フレームワークのリンクが伝わらないため、ここでディレクティブを明示的に出力する。
    println!("cargo:rustc-link-lib=framework=AppKit");
    println!("cargo:rustc-link-lib=framework=Foundation");
    println!("cargo:rustc-link-lib=framework=QuartzCore");
    println!("cargo:rustc-link-lib=framework=CoreGraphics");

    // Point the linker at the SDK's system sub-library directory so
    // `#[link(name = "dispatch", kind = "dylib")]` can find libdispatch.tbd.
    // The path is stable across Xcode / CLT installs; SDKROOT takes precedence
    // if set (Xcode builds set it automatically).
    // `#[link(name = "dispatch", kind = "dylib")]` から libdispatch.tbd を
    // 見つけられるよう、SDK 内のシステムサブライブラリのディレクトリを
    // リンカーに指定する。Xcode と CLT のどちらでインストールしてもパスは共通。
    // SDKROOT が設定されていれば優先し、Xcode ビルドでは自動的に設定される。
    let sdk_root = std::env::var("SDKROOT").unwrap_or_else(|_| {
        // Fall back to the active CLT SDK.
        // 代替として現在有効な CLT の SDK を使う。
        let out = std::process::Command::new("xcrun")
            .args(["--sdk", "macosx", "--show-sdk-path"])
            .output()
            .ok()
            .and_then(|o| String::from_utf8(o.stdout).ok())
            .unwrap_or_default();
        out.trim().to_owned()
    });

    if !sdk_root.is_empty() {
        println!("cargo:rustc-link-search={sdk_root}/usr/lib/system");
        println!("cargo:rustc-link-search={sdk_root}/usr/lib");
        println!("cargo:rustc-link-search=framework={sdk_root}/System/Library/Frameworks");
    }

    // The ScreenCaptureKit bindings pull in Swift runtime libraries such as
    // libswift_Concurrency.dylib. The cua-driver binary emits these rpaths in
    // its own build.rs, but platform-macos' unit-test binary is linked from
    // this package, so it needs the same runtime search paths here.
    // ScreenCaptureKit バインディングは libswift_Concurrency.dylib など
    // の Swift ランタイムライブラリに依存する。cua-driver バイナリ自身の
    // build.rs も rpath を出力するが、platform-macos の単体テスト用バイナリは
    // このパッケージからリンクされるため、ここでも同じランタイム検索パスが要る。
    emit_swift_runtime_link_args();
}

// 【補足】Swift ランタイムの置き場所候補を集め、実在するディレクトリだけを
// リンク検索パス（rustc-link-search）と rpath（-Wl,-rpath）に追加する。
// 候補は 2 系統: `xcode-select -p`（Xcode / CLT の開発者ディレクトリ）配下と、
// `xcrun --find swiftc` で見つけた swiftc の 2 階層上（usr/）配下。
// Swift のバージョン別ディレクトリ（swift-5.5、swift-6.2）も含める。
// BTreeSet を使うのは重複を除き、出力順を安定させるため。
fn emit_swift_runtime_link_args() {
    use std::collections::BTreeSet;
    use std::path::{Path, PathBuf};
    use std::process::Command;

    println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");

    let mut dirs = BTreeSet::new();

    if let Ok(out) = Command::new("xcode-select").arg("-p").output() {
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
