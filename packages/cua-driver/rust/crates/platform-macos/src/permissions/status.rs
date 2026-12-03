//! Low-level TCC permission status probes.
//!
//! Mirrors Swift `Permissions.currentStatus()` / `Permissions.requestAccessibility()`
//! / `Permissions.requestScreenRecording()` — bare booleans, no UI.  Used by
//! both the `check_permissions` MCP tool and the startup permissions gate
//! (`super::gate`).
//!
//! TCC の許可状況を調べる低レベルの処理。
//!
//! Swift の `Permissions.currentStatus()`、`Permissions.requestAccessibility()`、
//! `Permissions.requestScreenRecording()` に対応する。UI を持たず、結果は真偽値で表す。
//! MCP ツールの `check_permissions` と、起動時に許可を確認する `super::gate` の両方から使う。

// 【補足】このファイルの役割:
// - macOS の権限（TCC）を OS の C API で直接確認・要求する最小限の関数群。UI は持たない。
// - 確認系: current_status() / accessibility_granted() / screen_recording_granted()
//   要求系: request_accessibility() / request_screen_recording()（未許可なら OS の許可ダイアログを出す）
// - 主な利用元: permissions/gate.rs（起動時の案内）、tools/check_permissions.rs（MCP ツール）、
//   tools/health_report.rs、pip/mod.rs（プレビュー撮影前の権限確認）。
// - `extern "C"` ブロックは C 関数の宣言（Java の JNI の native メソッド宣言に近い）。
//   呼び出しは安全性をコンパイラが保証できないため unsafe ブロックで囲む。

/// Snapshot of which TCC grants are active for the current process.
///
/// Field naming matches the JSON shape used by the `check_permissions`
/// MCP tool: `accessibility` + `screen_recording`.
///
/// 現在のプロセスで有効な TCC 権限のスナップショット。
///
/// フィールド名 `accessibility` と `screen_recording` は、
/// MCP ツール `check_permissions` が返す JSON の形式に揃える。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct PermissionsStatus {
    pub accessibility: bool,
    #[serde(rename = "screen_recording")]
    pub screen_recording: bool,
}

impl PermissionsStatus {
    /// True when **both** required TCC grants are active.
    ///
    /// 必須の TCC 権限が2つとも有効な場合だけ true。
    pub fn all_granted(self) -> bool {
        self.accessibility && self.screen_recording
    }
}

/// Read the live TCC status for both required grants.  Cheap to call
/// repeatedly — both probes are quick C-level calls into the system
/// TCC daemon.
///
/// Mirrors Swift `Permissions.currentStatus()`.  Difference: Swift uses
/// `SCShareableContent.excludingDesktopWindows` (ScreenCaptureKit) for
/// the screen recording probe, which is unavailable from Rust without
/// large bindings.  `CGPreflightScreenCaptureAccess` is Apple's
/// documented preflight API for the same grant and is accurate on
/// macOS 11+.
///
/// 必須の2つの権限について TCC の現在の状態を読み取る。いずれもシステムの TCC
/// デーモンに対する短い C API 呼び出しなので、繰り返し確認しても負荷は小さい。
///
/// Swift の `Permissions.currentStatus()` に対応する。Swift は画面収録の
/// 確認に `SCShareableContent.excludingDesktopWindows`（ScreenCaptureKit）を使うが、
/// Rust から使うには大きなバインディングが必要になる。`CGPreflightScreenCaptureAccess` は
/// 同じ権限について Apple が文書化した事前確認 API で、macOS 11 以降では正確な結果を返す。
pub fn current_status() -> PermissionsStatus {
    PermissionsStatus {
        accessibility: accessibility_granted(),
        screen_recording: screen_recording_granted(),
    }
}

/// Live AX trust state — `AXIsProcessTrusted()`.
///
/// AX の現在の信頼状態を `AXIsProcessTrusted()` で確認する。
pub fn accessibility_granted() -> bool {
    unsafe { crate::ax::bindings::AXIsProcessTrusted() }
}

/// Live Screen Recording grant state — `CGPreflightScreenCaptureAccess()`.
///
/// This is the only probe.  Earlier versions fell back to
/// `!all_windows().is_empty()` when preflight returned false, on the
/// theory that `CGWindowListCopyWindowInfo` returning real windows
/// implied the grant was active.  That theory is wrong:
/// `CGWindowListCopyWindowInfo` returns window IDs and bounds for **any**
/// process without requiring the Screen Recording grant — only window
/// titles are gated.  The fallback therefore returned `true` on any
/// populated desktop regardless of grant state, which (a) made
/// `check_permissions` report a false positive after `tccutil reset
/// ScreenCapture com.qwencode.cua-driver`, and (b) short-circuited the
/// startup permissions gate's prompt for users who had never granted SR.
///
/// 画面収録の現在の許可状態を `CGPreflightScreenCaptureAccess()` で事前確認する。
///
/// この状態判定に使うのは事前確認 API だけ。以前は false の場合に `!all_windows().is_empty()`
/// へフォールバックしていた。`CGWindowListCopyWindowInfo` が実際のウィンドウを
/// 返せば許可済みとみなせるという仮定だったが、`CGWindowListCopyWindowInfo` は
/// 画面収録の許可がなくても、どのプロセスに対してもウィンドウ ID と境界を返す。
/// 許可が必要なのはタイトルの取得だけである。そのため、ウィンドウのあるデスクトップなら
/// 常に `true` となり、`tccutil reset ScreenCapture com.qwencode.cua-driver` で
/// 許可をリセットしても `check_permissions` が誤って許可済みと報告していた。
/// また、一度も許可していない利用者に起動時の案内が表示されなくなっていた。
pub fn screen_recording_granted() -> bool {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightScreenCaptureAccess() -> bool;
    }
    unsafe { CGPreflightScreenCaptureAccess() }
}

/// Raise the Accessibility TCC prompt if not yet granted.  No-op when
/// already active.  Mirrors Swift `Permissions.requestAccessibility()`.
///
/// アクセシビリティをまだ許可していなければ TCC の許可ダイアログを表示する。
/// 許可済みなら何もしない。Swift の `Permissions.requestAccessibility()` と同じ動作。
pub fn request_accessibility() -> bool {
    use core_foundation::base::TCFType;
    use core_foundation::boolean::CFBoolean;
    use core_foundation::dictionary::CFDictionary;
    use core_foundation::string::CFString;

    // 【補足】オプション辞書 {AXTrustedCheckOptionPrompt: true} を渡すと、未許可の場合に OS が
    // 「システム設定でアクセシビリティを許可してください」というダイアログを出す。戻り値は現在の許可状態。
    let key = CFString::new("AXTrustedCheckOptionPrompt");
    let val = CFBoolean::true_value();
    let options = CFDictionary::from_CFType_pairs(&[(key.as_CFType(), val.as_CFType())]);
    unsafe { crate::ax::bindings::AXIsProcessTrustedWithOptions(options.as_concrete_TypeRef()) }
}

/// Raise the Screen Recording TCC prompt if not yet granted.
/// Mirrors Swift `Permissions.requestScreenRecording()`.
///
/// 画面収録をまだ許可していなければ TCC の許可ダイアログを表示する。
/// Swift の `Permissions.requestScreenRecording()` と同じ動作。
pub fn request_screen_recording() -> bool {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGRequestScreenCaptureAccess() -> bool;
    }
    unsafe { CGRequestScreenCaptureAccess() }
}
