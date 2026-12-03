//! Installed-product identity.
//!
//! Release and source builds deliberately use different executable/app names.
//! Deriving the channel from the canonical executable path keeps every runtime
//! entry point (MCP proxy, daemon, status, autostart) in the same namespace
//! without a mutable "active version" switch.
//!
//! インストールされた製品を識別する。
//!
//! リリース版とソースからのビルドでは、意図的に実行ファイル名とアプリ名を
//! 分けている。正規化した実行ファイルのパスからチャネルを判定し、
//! 切り替え可能な「有効バージョン」の設定を持たずに、MCP プロキシ、
//! デーモン、状態照会、自動起動など、すべての実行経路で同じ名前空間を使う。

// 【補足】このファイルの役割: 「自分はリリース版か、ソースからビルドしてインストールした -local 版か」を
// 実行ファイルのパスから判定し、それに応じた名前（CLI 名、アプリ名、bundle ID、状態ディレクトリ、
// 自動起動タスク名など）を返す。両方を同じ PC に入れても、ソケット・設定・自動起動が衝突しない。
// 主な利用元: autostart.rs（自動起動の登録名）、daemon 関連、main.rs の CLI 表示など。
// 設定ファイルで切り替えるのではなく実行ファイル名で決めるので、「どちらを起動したか」と
// 「どの名前空間を使うか」が常に一致する。

use std::path::Path;

pub const RELEASE_CLI_NAME: &str = "qwen-cua-driver";
pub const LOCAL_CLI_NAME: &str = "qwen-cua-driver-local";

pub const RELEASE_APP_NAME: &str = "QwenCuaDriver";
pub const LOCAL_APP_NAME: &str = "QwenCuaDriverLocal";
pub const RELEASE_BUNDLE_ID: &str = "com.qwencode.cua-driver";
pub const LOCAL_BUNDLE_ID: &str = "com.qwencode.cua-driver.local";

// 【補足】ファイル名が qwen-cua-driver-local(.exe) であるか、パスのどこかに
// QwenCuaDriverLocal.app というディレクトリ（macOS のアプリバンドル）を含めば -local 版とみなす。
// 単に "local" を含むだけの名前（例: /tmp/qwen-cua-driver-local-test）は対象外（下のテスト参照）。
pub(crate) fn path_is_local(path: &Path) -> bool {
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default();
    file_name == LOCAL_CLI_NAME
        || file_name == format!("{LOCAL_CLI_NAME}.exe")
        || path
            .components()
            .any(|component| component.as_os_str().to_str() == Some("QwenCuaDriverLocal.app"))
}

/// Whether this process is the explicitly-installed source-build product.
///
/// このプロセスが、明示的にインストールしたソースビルドの製品に属するかどうか。
// 【補足】canonicalize でシンボリックリンクを解決してから判定する。PATH 上のリンク名ではなく
// 実体の場所で決めるため、リンク経由で起動しても判定がぶれない。
pub fn is_local_installation() -> bool {
    std::env::current_exe()
        .ok()
        .and_then(|path| std::fs::canonicalize(path).ok())
        .is_some_and(|path| path_is_local(&path))
}

pub fn cli_name() -> &'static str {
    if is_local_installation() {
        LOCAL_CLI_NAME
    } else {
        RELEASE_CLI_NAME
    }
}

// 【補足】以下の関数群は判定結果に応じて名前を返すだけ。state_namespace は状態ファイルやソケット名の
// 接頭辞、user_home_subdirectory はホーム直下の設定ディレクトリ名（リリース版は歴史的経緯で
// `.cua-driver` のまま【推測】）。
pub fn state_namespace() -> &'static str {
    if is_local_installation() {
        "qwen-cua-driver-local"
    } else {
        "qwen-cua-driver"
    }
}

pub fn user_home_subdirectory() -> &'static str {
    if is_local_installation() {
        ".qwen-cua-driver-local"
    } else {
        ".cua-driver"
    }
}

#[cfg(target_os = "windows")]
pub fn uia_executable_name() -> &'static str {
    if is_local_installation() {
        "qwen-cua-driver-uia-local.exe"
    } else {
        "qwen-cua-driver-uia.exe"
    }
}

#[cfg(target_os = "windows")]
pub fn autostart_task_name() -> &'static str {
    if is_local_installation() {
        "qwen-cua-driver-local-serve"
    } else {
        "qwen-cua-driver-serve"
    }
}

pub fn app_name() -> &'static str {
    if is_local_installation() {
        LOCAL_APP_NAME
    } else {
        RELEASE_APP_NAME
    }
}

pub fn app_bundle_path() -> String {
    format!("/Applications/{}.app", app_name())
}

pub fn bundle_id() -> &'static str {
    if is_local_installation() {
        LOCAL_BUNDLE_ID
    } else {
        RELEASE_BUNDLE_ID
    }
}

/// A bundled daemon already has its stable TCC responsibility identity and
/// must not disclaim it during startup.
///
/// バンドル内のデーモンにはすでに安定した TCC の責任主体が
/// 割り当てられている。起動時にその責任を放棄してはならない。
#[cfg(target_os = "macos")]
pub fn is_executable_inside_cuadriver_app() -> bool {
    std::env::current_exe()
        .ok()
        .and_then(|path| std::fs::canonicalize(path).ok())
        .is_some_and(|path| {
            path.to_str().is_some_and(|path| {
                path.contains("/QwenCuaDriver.app/Contents/MacOS/")
                    || path.contains("/QwenCuaDriverLocal.app/Contents/MacOS/")
            })
        })
}

/// Returns `true` when the env var is one of `1|true|yes|on`
/// (case-insensitive). Anything else, including unset, is falsy.
///
/// 環境変数の値が大文字・小文字を区別せず `1|true|yes|on` の
/// いずれかなら `true` を返す。未設定を含め、ほかはすべて偽とみなす。
#[cfg(target_os = "windows")]
pub fn is_env_truthy(name: &str) -> bool {
    match std::env::var(name) {
        Ok(value) => matches!(
            value.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        ),
        Err(_) => false,
    }
}

// 【補足】単体テスト: -local 判定が明示的な製品名だけに反応すること、環境変数の真偽判定が
// 1/true/yes/on（前後空白・大文字小文字は無視）だけを真とすることを確認する。
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_identity_requires_the_explicit_local_product_name() {
        assert!(path_is_local(Path::new(
            "/Applications/QwenCuaDriverLocal.app/Contents/MacOS/qwen-cua-driver-local"
        )));
        assert!(path_is_local(Path::new(
            "/dev/.qwen-cua-driver-local/qwen-cua-driver-local.exe"
        )));
        assert!(!path_is_local(Path::new(
            "/Applications/QwenCuaDriver.app/Contents/MacOS/qwen-cua-driver"
        )));
        assert!(!path_is_local(Path::new("/tmp/qwen-cua-driver-local-test")));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn env_truthiness_is_strict() {
        let name = "CUA_DRIVER_RS_TEST_TRUTHY";
        for value in ["1", "true", "TRUE", "Yes", "on", " 1 "] {
            std::env::set_var(name, value);
            assert!(is_env_truthy(name), "expected truthy for {value:?}");
        }
        for value in ["0", "false", "no", "off", ""] {
            std::env::set_var(name, value);
            assert!(!is_env_truthy(name), "expected falsy for {value:?}");
        }
        std::env::remove_var(name);
    }
}
