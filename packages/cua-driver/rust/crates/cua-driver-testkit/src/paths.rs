//! Filesystem paths, resolved at test runtime from environment overrides or
//! `CARGO_MANIFEST_DIR`.
//!
//! When an integration test runs, Cargo sets `CARGO_MANIFEST_DIR` to the crate
//! under test (`crates/cua-driver`), so `workspace_root()` resolves the same
//! whether called from the test or from here.
//!
//! テスト時に環境変数の指定か `CARGO_MANIFEST_DIR` から
//! 解決するファイルシステムパス。
//!
//! 統合テストの実行時、Cargo は `CARGO_MANIFEST_DIR` に
//! テスト対象のクレート（`crates/cua-driver`）を設定する。
//! そのため `workspace_root()` は、テストからでもここからでも同じ場所を返す。

// 【補足】このファイルの役割: テストが必要とする 3 つの場所（ワークスペースルート、
// ドライバーのバイナリ、テスト用ハーネスアプリ）を一か所で解決する。
// どれも CI 用の環境変数（CUA_TEST_WORKSPACE_ROOT / CUA_TEST_DRIVER_BIN / CUA_TEST_APPS_ROOT）を
// 最優先し、無ければ Cargo のビルド配置から推測する。
// 呼び出し元: mcp.rs・cli.rs・raw.rs のドライバー起動処理や、各統合テストのアプリ起動処理。
use std::path::PathBuf;

/// The Rust workspace root (`packages/cua-driver/rust`).
///
/// Rust ワークスペースのルート（`packages/cua-driver/rust`）。
pub fn workspace_root() -> PathBuf {
    if let Some(root) = std::env::var_os("CUA_TEST_WORKSPACE_ROOT") {
        return PathBuf::from(root);
    }
    let manifest = std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR");
    PathBuf::from(manifest)
        .parent()
        .unwrap() // crates/ （crates ディレクトリ）
        .parent()
        .unwrap() // workspace root
        // ワークスペースのルート
        .to_owned()
}

/// The built `qwen-cua-driver` binary (`.exe` on Windows), preferring a release
/// build when present and falling back to debug. One impl replaces the four
/// divergent spellings (and the macOS release-or-debug variant) that were
/// copy-pasted across the test files.
///
/// ビルド済みの `qwen-cua-driver` バイナリ（Windows では `.exe`）。
/// リリース版があればそちらを、なければデバッグ版を使う。
/// テストファイルに複製されていた 4 種類の異なる指定と、macOS の
/// リリース版またはデバッグ版を選ぶ指定を一つの実装にまとめる。
pub fn driver_binary() -> PathBuf {
    if let Some(path) = std::env::var_os("CUA_TEST_DRIVER_BIN") {
        return PathBuf::from(path);
    }
    let name = if cfg!(target_os = "windows") {
        "qwen-cua-driver.exe"
    } else {
        "qwen-cua-driver"
    };
    // 【補足】探索順:
    // 1. 実行中のテストバイナリは通常 `target/<profile>/deps/<test>-<hash>` にある。その親（deps）の
    //    さらに親 = `target/<profile>/` に同じプロファイルのドライバーがあれば最優先で使う
    //    （debug でテストしているのに古い release を拾う、といった食い違いを防ぐ）。
    // 2. 無ければ target/release、最後に target/debug（存在しなくてもこのパスを返し、呼び出し側が存在確認する）。
    if let Ok(test_exe) = std::env::current_exe() {
        if let Some(profile_dir) = test_exe
            .parent()
            .filter(|dir| dir.file_name().is_some_and(|name| name == "deps"))
            .and_then(std::path::Path::parent)
        {
            let sibling = profile_dir.join(name);
            if sibling.exists() {
                return sibling;
            }
        }
    }
    let root = workspace_root();
    let release = root.join("target/release").join(name);
    if release.exists() {
        return release;
    }
    root.join("target/debug").join(name)
}

/// A built harness app under `test-apps/<dir>/<exe>` (produced by
/// `tests/fixtures/build/{windows.ps1,macos.sh}`). Example:
/// `harness_app("harness-wpf", "CuaTestHarness.Wpf.exe")`.
///
/// `test-apps/<dir>/<exe>` にあるビルド済みハーネスアプリ。
/// `tests/fixtures/build/{windows.ps1,macos.sh}` が生成する。
/// たとえば `harness_app("harness-wpf", "CuaTestHarness.Wpf.exe")`。
pub fn harness_app(dir: &str, exe: &str) -> PathBuf {
    let root = std::env::var_os("CUA_TEST_APPS_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| workspace_root().join("test-apps"));
    root.join(dir).join(exe)
}

#[cfg(test)]
mod tests {
    use super::{driver_binary, harness_app, workspace_root};
    use std::path::PathBuf;

    // 【補足】環境変数を一時的に設定してクロージャを実行し、終了後に元の値へ戻すヘルパー。
    // 【注意】環境変数はプロセス全体で共有されるため、並列実行される他のテストと干渉しうる。
    fn with_env<F>(name: &str, value: &str, test: F)
    where
        F: FnOnce(),
    {
        let previous = std::env::var_os(name);
        std::env::set_var(name, value);
        test();
        match previous {
            Some(value) => std::env::set_var(name, value),
            None => std::env::remove_var(name),
        }
    }

    // 【補足】CI ランナー向けの 3 つの上書き用環境変数が、既定の探索より優先されることを確認する。
    #[test]
    fn relocated_runner_overrides_are_respected() {
        with_env("CUA_TEST_WORKSPACE_ROOT", "/tmp/cua-test-workspace", || {
            assert_eq!(workspace_root(), PathBuf::from("/tmp/cua-test-workspace"));
        });
        with_env("CUA_TEST_DRIVER_BIN", "/tmp/cua-driver", || {
            assert_eq!(driver_binary(), PathBuf::from("/tmp/cua-driver"));
        });
        with_env("CUA_TEST_APPS_ROOT", "/tmp/cua-test-apps", || {
            assert_eq!(
                harness_app("harness-electron", "CuaTestHarness.Electron"),
                PathBuf::from("/tmp/cua-test-apps/harness-electron/CuaTestHarness.Electron")
            );
        });
    }
}
