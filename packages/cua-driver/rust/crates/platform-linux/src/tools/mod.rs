//! Linux tool implementations.
//!
//! On Linux: delegates to real x11/atspi/input/capture implementations.
//! On other platforms: returns "not implemented" stubs so the crate compiles.
//!
//! Linux 用ツールの実装。
//!
//! Linux 上では x11、atspi、input、capture の各実装に委譲する。他の
//! プラットフォームでもクレートをビルドできるよう、「未実装」を返すスタブを使う。

use cua_driver_core::tool::ToolRegistry;

// 【補足】このファイルの役割: Linux 版ツール群（click、type_text、screenshot など）を
// ToolRegistry（ツール名 → 実装の対応表）にまとめて返す入口。
// - 呼び出し元: platform-linux/src/lib.rs の build_registry 系関数、
//   platform-linux/tests/app_observation.rs。
// - `#[cfg(target_os = "linux")]` は Java にはない「条件付きコンパイル」で、
//   Linux でビルドしたときだけ impl_.rs（実装本体）と page.rs が含まれ、
//   それ以外の OS では stubs.rs（全ツールが「未実装」を返す）に差し替わる。
// - これにより、macOS / Windows で workspace 全体をビルドしても本クレートがコンパイルエラーにならない。

#[cfg(target_os = "linux")]
mod impl_;
#[cfg(target_os = "linux")]
pub(crate) mod page;

#[cfg(not(target_os = "linux"))]
mod stubs;

// 【補足】同意プロバイダー（provider）なしでレジストリを作る簡易版。
// `compat` は互換モード（旧ツール名・旧挙動を有効にするか）を表すフラグ【推測】で、impl_.rs にそのまま渡される。
pub fn build_registry(compat: bool) -> ToolRegistry {
    build_registry_with_provider(compat, None)
}

pub fn build_registry_with_provider(
    compat: bool,
    provider: Option<std::sync::Arc<dyn cua_driver_core::consent::ProtectedConsentProvider>>,
) -> ToolRegistry {
    // 【補足】`provider` は保護対象アプリへの操作前にユーザー同意を確認する仕組み
    // （ProtectedConsentProvider）。`Arc<dyn Trait>` は Java の「インターフェース型の共有参照」に近い。
    // Linux 以外では使わないため、`let _ = ...;` で「未使用変数」警告を抑えている。
    #[cfg(target_os = "linux")]
    return impl_::build_registry_with_provider(compat, provider);

    #[cfg(not(target_os = "linux"))]
    {
        let _ = compat;
        let _ = provider;
        stubs::build_registry()
    }
}

// Keep register_all as alias for backwards compat.
// 後方互換性のため register_all を別名として残す。
pub fn register_all() -> ToolRegistry {
    build_registry(false)
}
