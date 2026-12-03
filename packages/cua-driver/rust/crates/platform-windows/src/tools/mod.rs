//! Windows tool implementations.
//!
//! On Windows, delegates to real win32/uia/input/capture implementations.
//! On other platforms, returns "not implemented" stubs so the crate still compiles.
//!
//! Windows 用ツールの実装。
//!
//! Windows 上では win32、uia、input、capture の各実装に委譲する。他の
//! プラットフォームでもクレートをビルドできるよう、「未実装」を返すスタブを使う。

// 【補足】このファイルの役割: platform-windows クレートの「ツール（tool）」モジュールの入口。
// AI エージェントが MCP / CLI 経由で呼ぶ click・type_text・get_window_state などのツールを
// ToolRegistry（名前→実装の対応表）にまとめて返す。
// - Windows でビルドした場合: impl_.rs の本実装を登録する（page.rs / page_bookmark.rs はブラウザページ操作用）。
// - それ以外の OS: stubs.rs のスタブ（呼ぶと「未実装」エラーを返すだけ）を登録する。
// `#[cfg(target_os = "windows")]` は Rust の条件付きコンパイル属性で、Java には無い仕組み。
// 条件に合わない側のコードはコンパイル対象から丸ごと外れる（実行時分岐ではない）。
// 【推測】呼び出し元はドライバー本体（cua-driver のバイナリ crate）の起動処理で、OS ごとの platform クレートを選んで呼ぶ。

use cua_driver_core::tool::ToolRegistry;

#[cfg(target_os = "windows")]
mod impl_;
#[cfg(target_os = "windows")]
pub(crate) mod page;
#[cfg(target_os = "windows")]
pub(crate) mod page_bookmark;

#[cfg(not(target_os = "windows"))]
mod stubs;

// 【補足】同意プロバイダー（ProtectedConsentProvider）なしでレジストリを作る簡易版。
// compat はツール名やスキーマの互換モードを切り替えるフラグ【推測】（詳細は impl_.rs 側を参照）。
pub fn build_registry(compat: bool) -> ToolRegistry {
    build_registry_with_provider(compat, None)
}

// 【補足】provider は保護対象アプリを操作する前にユーザー同意を確認する仕組み（consent）を差し込むための引数。
// `Option<Arc<dyn Trait>>` は「null 許容の、スレッド間で共有できるインターフェース参照」で、
// Java の `@Nullable SomeInterface` に近い。非 Windows では使わないため `let _ = ...;` で
// 「未使用変数」の警告だけを抑止している。
pub fn build_registry_with_provider(
    compat: bool,
    provider: Option<std::sync::Arc<dyn cua_driver_core::consent::ProtectedConsentProvider>>,
) -> ToolRegistry {
    #[cfg(target_os = "windows")]
    return impl_::build_registry_with_provider(compat, provider);

    #[cfg(not(target_os = "windows"))]
    {
        let _ = compat;
        let _ = provider;
        stubs::build_registry()
    }
}
