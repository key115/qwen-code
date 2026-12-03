//! macOS TCC permission checks + first-launch CLI gate.
//!
//! Two layers:
//! - [`status`] — low-level booleans for Accessibility / Screen Recording.
//! - [`gate`]   — startup-time interactive flow that walks the user through
//!   granting the missing permissions before `serve` binds.
//!
//! The gate is a Rust port of Swift's `PermissionsGate` (SwiftUI panel).
//! Two presentation surfaces:
//! - native NSPanel (`panel`, Phase 1+) — used when the daemon is launched
//!   from the bundled `.app` and the env-var opt-out is not set;
//! - terminal banner (`gate::wait_for_grants`) — fallback for bare-binary
//!   invocations, headless environments, CI, and explicit opt-outs.
//!
//! Mirrors `packages/cua-driver/Sources/CuaDriverCore/Permissions/`:
//! - `Permissions.swift`      → `permissions::status`
//! - `PermissionsGate.swift`  → `permissions::gate` + `permissions::panel`
//!
//! macOS の TCC 許可状況の確認と、CLI 初回起動時の案内。
//!
//! 処理は次の2層に分かれる。
//! [`status`] は、アクセシビリティと画面収録の許可状態を真偽値で返す低レベルの処理。
//! [`gate`] は起動時の対話処理で、`serve` が待ち受けを
//! 始める前に、不足している権限の付与手順を利用者に案内する。
//!
//! SwiftUI パネルを使う Swift の `PermissionsGate` を Rust に
//! 移植したもの。次の2通りの方法で表示する。
//! ネイティブの NSPanel（`panel`、フェーズ 1 以降）は、同梱の `.app` から
//! デーモンを起動し、環境変数でこの表示を無効にしていない場合に使う。
//! 端末のバナー（`gate::wait_for_grants`）は、バイナリの直接起動、
//! ヘッドレス環境、CI、またはパネルの明示的な無効化時に代わりに使う。
//!
//! `packages/cua-driver/Sources/CuaDriverCore/Permissions/` の構成に対応する。
//! `Permissions.swift` の処理は `permissions::status` に対応する。
//! `PermissionsGate.swift` の処理は `permissions::gate`
//! と `permissions::panel` に対応する。

// 【補足】このファイルの役割:
// - permissions モジュールの入口（Java のパッケージの package-info + 公開 API の再エクスポートに相当）。
//   `pub use` で gate/status の主要な型・関数を `crate::permissions::...` から直接使えるようにしている。
// - 主な利用元: cua-driver/src/main.rs が起動時に run_if_needed_with_observer() で権限案内を実行し、
//   tools/check_permissions.rs や tools/health_report.rs が status の関数で現在の許可状態を読む。
// - `#[cfg(target_os = "macos")]` は条件付きコンパイル（macOS でビルドするときだけ panel を含める）。

pub mod gate;
pub mod status;

#[cfg(target_os = "macos")]
pub mod panel;

pub use gate::{
    run_if_needed, run_if_needed_with_observer, GateOpts, GateProgress, MissingPermission,
};
pub use status::{current_status, PermissionsStatus};

/// Crate-wide lock serializing tests that mutate process-global env vars.
/// Per-module locks are not enough: `gate` and `check_permissions` tests
/// share `CUA_DRIVER_EMBEDDED`.
///
/// プロセス全体の環境変数を変更するテストを直列化する、クレート共通のロック。
/// `gate` と `check_permissions` のテストが `CUA_DRIVER_EMBEDDED` を
/// 共有するので、モジュールごとにロックしても十分ではない。
// 【補足】OnceLock で一度だけ Mutex を作り、そのロックを返す。テスト中に別テストが panic して
// ロックが「ポイズン（poisoned）」状態になっても、into_inner() で中身を取り出して続行する。
#[cfg(test)]
pub(crate) fn test_env_lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
    // Poison carries no stale invariant (tests restore the vars they touch).
    // 各テストは変更した環境変数を元に戻すため、ロックが
    // ポイズン状態でも保護すべき不整合は残らない。
    LOCK.get_or_init(|| std::sync::Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}
