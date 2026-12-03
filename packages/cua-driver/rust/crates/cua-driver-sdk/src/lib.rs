//! Canonical typed Cua Driver SDK and UniFFI export boundary.
//!
//! [`CuaDriver::create`] owns the platform runtime in the importing process.
//! [`CuaDriver::connect`] remains a temporary compatibility constructor for the
//! released daemon-client topology. Both paths expose the same typed operations;
//! MCP and daemon transports are downstream adapters rather than peer contracts.
//!
//! 型付き Cua Driver SDK の正規実装と、UniFFI を通じて公開する API の境界。
//!
//! [`CuaDriver::create`] は、SDK を読み込んだプロセス内でプラットフォームのランタイムを
//! 所有する。[`CuaDriver::connect`] はリリース済みのデーモンクライアント構成と
//! の互換性を保つ暫定コンストラクターである。どちらも同じ型付き操作を提供し、
//! MCP とデーモンの通信層はその契約を利用するアダプターとして動作する。

// 【補足】このファイルの役割: cua-driver-sdk クレートの入口（lib.rs）。デスクトップ操作（クリック、
// キー入力、スクリーンショット等）を行う「Cua Driver」を、型付き API の CuaDriver として公開する。
// - UniFFI（Rust から Python/TypeScript 等のバインディングを自動生成する仕組み）の
//   #[uniffi::export] / uniffi::Record / uniffi::Object で各言語へ公開される。
// - 実際の処理先（バックエンド）は 4 種類: Embedded（同一プロセス、embedded.rs/abi.rs）、
//   Daemon（ローカルソケット経由の常駐プロセス、互換用）、PrivateWorker（子プロセス、worker.rs）、
//   Remote（利用側が用意した通信路、remote.rs）。CuaDriver の各メソッドは match で振り分ける。
// - CuaDriverSession は「権限モードを固定したセッション」用の操作 API（信頼済みホストが作る）。
// - 結果は normalize_result() で ToolResult（テキスト・画像・構造化 JSON・ActionResult 等）に正規化する。
// Rust の基本: Arc<T> はスレッド安全な参照カウント付き共有ポインタ、Result<T, E> は
// 成功/失敗を表す戻り値型（Java の例外の代わり）、`?` は Err なら即 return する演算子。
use cua_driver_contract::{
    ActionResult, ClickInput, ClipboardReadInput, ClipboardWriteInput, DoubleClickInput, DragInput,
    EndSessionInput, EndSessionOutput, EscalateSessionInput, GetAgentCursorStateInput,
    GetCursorPositionInput, GetDesktopStateInput, GetScreenSizeInput, GetSessionInput,
    GetSessionStateInput, GetWindowStateInput, HotkeyInput, InvokeMenuInput, LaunchAppInput,
    ListAppsInput, ListSessionsInput, ListSessionsOutput, ListWindowsInput, MoveCursorInput,
    PasteInput, PerformSecondaryActionInput, PressKeyInput, RightClickInput, ScrollInput,
    SelectTextInput, SessionOutput, SessionStateOutput, SetAgentCursorEnabledInput,
    SetAgentCursorMotionInput, SetAgentCursorThemeInput, SetValueInput, SetWindowFrameInput,
    StartSessionInput, StartSessionOutput, ToolInput, TypeTextInput, VerifyStateInput,
    VerifyStateOutput, WindowClickInput, WindowDragInput, WindowHotkeyInput, WindowPressKeyInput,
    WindowScrollInput, WindowTypeTextInput,
};
use cua_driver_core::daemon::{
    is_daemon_listening, request_daemon_metadata, send_request, socket_path_for_namespace,
    DaemonClientKind, DaemonMetadata, DaemonRequest, ToolObservationOrigin,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::Arc;
use thiserror::Error;

// 【補足】mod は同じクレート内のサブモジュール宣言（src/<名前>.rs を読み込む）。
// pub mod は外部クレートからも参照可能、#[doc(hidden)] はドキュメントに出さないが公開はする指定。
// pub use で他モジュールの型をこのクレートのルートから再公開している（利用側は cua_driver_sdk::Xxx で使える）。
mod abi;
mod activity_observer;
mod authorization_host;
mod embedded;
pub mod remote;
mod runtime;
mod service_session;
#[doc(hidden)]
pub mod worker;
use abi::{NativeAbiDriver, NativeAbiSession};
pub use activity_observer::{DriverActivityEvent, DriverActivityKind, DriverActivityObserver};
pub use authorization_host::{
    DriverAuthorizationAction, DriverAuthorizationDecision, DriverAuthorizationHost,
    DriverAuthorizationHostError, DriverAuthorizationRequest,
};
pub use embedded::*;
use remote::{DriverEnvelopeChannel, RemoteBoundSession, RemoteDriverClient};
use runtime::RuntimeOptions;
use service_session::ServiceSessionClient;
use worker::{ActionCompletion, PrivateWorkerClient};

/// Host event-loop liveness only; this does not expose desktop state.
///
/// ホストのイベントループが動作しているかどうかだけを示す。デスクトップの状態は公開しない。
#[uniffi::export]
pub fn native_ui_needs_pump() -> bool {
    runtime::native_ui_needs_pump()
}

/// Constructor-scoped declaration by a host that services the native UI loop.
///
/// ネイティブ UI のイベントループを処理するホストがコンストラクターに渡す宣言。
#[uniffi::export]
pub fn set_native_ui_host_available(available: bool) -> bool {
    runtime::set_native_ui_host_available(available)
}

// 【補足】指定ランタイム（runtime_prefix で始まる内部 ID）に属するセッション一覧を、
// 信頼済みホスト向けの JSON（件数 + 各セッションの状態・経過秒数など）に変換する。
// 内部の runtime_id や所有者の通信 ID は含めず、公開ラベルだけを sanitize して出す（情報漏えい防止）。
// list_host_sessions_json() の Embedded 分岐から呼ばれる。
fn host_sessions_json_for_prefix(runtime_prefix: &str) -> Value {
    let sessions = cua_driver_core::session::list_session_snapshots_with_prefix(
        runtime_prefix,
        cua_driver_core::session::DEFAULT_SESSION_IDLE_TTL,
    )
    .into_iter()
    .map(|session| {
        let transport = match session.transport {
            cua_driver_core::session::SessionTransport::Cli => "cli",
            cua_driver_core::session::SessionTransport::Daemon => "daemon",
            cua_driver_core::session::SessionTransport::McpStdio => "mcp_stdio",
            cua_driver_core::session::SessionTransport::McpHttp => "mcp_http",
        };
        let client_kind = match session.client_kind {
            cua_driver_core::session::SessionClientKind::Cli => "cli",
            cua_driver_core::session::SessionClientKind::Direct => "direct",
            cua_driver_core::session::SessionClientKind::Mcp => "mcp",
            cua_driver_core::session::SessionClientKind::PythonSdk => "python_sdk",
            cua_driver_core::session::SessionClientKind::TypescriptSdk => "typescript_sdk",
        };
        serde_json::json!({
            "session": session.public_label.as_deref().and_then(cursor_overlay::sanitize_session_label),
            "implicit": session.implicit,
            "state": if session.ending { "ending" } else { "active" },
            "client_kind": client_kind,
            "transport": transport,
            "cursor_visible": cua_driver_core::session::cursor_visible(&session.runtime_id),
            "recording_active": cua_driver_core::session::recording_active(&session.runtime_id),
            "started_seconds_ago": session.started_for.as_secs(),
            "idle_seconds": session.idle.as_secs(),
            "expires_in_seconds": session.expires_in.as_secs(),
        })
    })
    .collect::<Vec<_>>();
    serde_json::json!({"count": sessions.len(), "sessions": sessions})
}

// 【補足】ツール結果に含まれる画像（スクリーンショット等）。data_base64 は Base64 文字列。
// uniffi::Record は「各言語へ値オブジェクト（DTO）として公開する」ための derive。
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct ImageContent {
    pub mime_type: String,
    pub data_base64: String,
}

// 【補足】主なフィールドの意味:
// - text: content 内のテキスト部分を改行で連結したもの
// - structured_json: MCP の structuredContent（JSON オブジェクト）を文字列化したもの
// - is_error / error_code: ツールがエラーを返したか、その機械可読コード（例: permission_denied）
// - action: 操作系ツールの場合の検証済み ActionResult（効果・経路・証拠）
// - verification: verify_state ツールの判定結果
// - degraded: 機能を落として動作した場合 true
// - raw_json: 正規化前の生の結果（デバッグや将来拡張用）
/// Transport-neutral result envelope used for open-ended tool calls and
/// desktop tools whose platform extensions are intentionally preserved as JSON.
///
/// 自由形式のツール呼び出しと、プラットフォーム独自の拡張を JSON のまま保持する
/// デスクトップツールが使う、通信方式に依存しない結果のエンベロープ。
#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct ToolResult {
    pub text: String,
    pub images: Vec<ImageContent>,
    pub structured_json: Option<String>,
    pub is_error: bool,
    pub error_code: Option<String>,
    pub action: Option<ActionResult>,
    pub verification: Option<VerifyStateOutput>,
    pub degraded: bool,
    pub raw_json: String,
}

/// Transport-independent daemon identity used to prove that standalone and
/// embedded SDK/MCP routes reached a compatible Rust implementation.
///
/// 単独実行と埋め込みの SDK・MCP の経路が互換性のある Rust 実装に
/// 到達したことを確認する、通信方式に依存しないデーモンの識別情報。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, uniffi::Record)]
pub struct DriverMetadata {
    pub driver_version: String,
    pub contract_version: String,
    pub tools_list_schema_version: String,
    pub capability_version: String,
    pub mcp_protocol_version: String,
    pub pid: u32,
    pub embedded: bool,
    pub host_bundle_id: Option<String>,
}

// 【補足】TCC は macOS のプライバシー許可の仕組み（Transparency, Consent, and Control）。
// accessibility（アクセシビリティ＝他アプリの UI 操作）と screen_recording（画面収録）の 2 つが必要。
// macOS 以外では下の関数は常に true を返す（#[cfg(...)] で OS ごとにコンパイル対象を切り替え）。
/// The TCC grants required by a macOS host application before it starts an
/// embedded driver. These probes execute in the importing SDK process so the
/// operating system attributes the request to the host application.
///
/// macOS のホストアプリが埋め込みドライバーを起動する前に
/// 必要な TCC の許可。OS がホストアプリからの要求として
/// 扱うよう、確認は SDK を読み込んだプロセス内で行う。
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Record)]
pub struct MacOsPermissionStatus {
    pub accessibility: bool,
    pub screen_recording: bool,
}

#[uniffi::export]
pub fn current_mac_os_permission_status() -> MacOsPermissionStatus {
    #[cfg(target_os = "macos")]
    {
        MacOsPermissionStatus {
            accessibility: mac_os_accessibility_granted(),
            screen_recording: mac_os_screen_recording_granted(),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        MacOsPermissionStatus {
            accessibility: true,
            screen_recording: true,
        }
    }
}

// 【補足】current_mac_os_permission_status は「確認のみ」、こちらは未許可ならシステムの許可ダイアログを出す。
#[uniffi::export]
pub fn request_mac_os_permissions() -> MacOsPermissionStatus {
    #[cfg(target_os = "macos")]
    {
        MacOsPermissionStatus {
            accessibility: request_mac_os_accessibility(),
            screen_recording: request_mac_os_screen_recording(),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        MacOsPermissionStatus {
            accessibility: true,
            screen_recording: true,
        }
    }
}

// 【補足】`open` コマンドで「システム設定 > プライバシーとセキュリティ > 画面収録」を開く。
// 画面収録はアプリから直接ダイアログで許可できないことが多いため、設定画面へ誘導する用途。
#[uniffi::export]
pub fn open_mac_os_screen_recording_settings() -> Result<(), DriverError> {
    #[cfg(target_os = "macos")]
    {
        let status = std::process::Command::new("open")
            .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")
            .status()
            .map_err(|error| DriverError::Protocol {
                reason: format!("open macOS Screen Recording settings: {error}"),
            })?;
        if !status.success() {
            return Err(DriverError::Protocol {
                reason: format!(
                    "open macOS Screen Recording settings exited with {:?}",
                    status.code()
                ),
            });
        }
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        Ok(())
    }
}

// 【補足】以下 4 関数は macOS のフレームワーク（C API）を extern "C" で直接呼ぶ FFI。
// unsafe はコンパイラが安全性を保証できない外部関数呼び出しであることの明示（Java の JNI に近い）。
#[cfg(target_os = "macos")]
fn mac_os_accessibility_granted() -> bool {
    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrusted() -> bool;
    }
    unsafe { AXIsProcessTrusted() }
}

#[cfg(target_os = "macos")]
fn request_mac_os_accessibility() -> bool {
    use core_foundation::base::TCFType as _;
    use core_foundation::boolean::CFBoolean;
    use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
    use core_foundation::string::CFString;

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrustedWithOptions(options: CFDictionaryRef) -> bool;
    }
    let key = CFString::new("AXTrustedCheckOptionPrompt");
    let value = CFBoolean::true_value();
    let options = CFDictionary::from_CFType_pairs(&[(key.as_CFType(), value.as_CFType())]);
    unsafe { AXIsProcessTrustedWithOptions(options.as_concrete_TypeRef()) }
}

#[cfg(target_os = "macos")]
fn mac_os_screen_recording_granted() -> bool {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightScreenCaptureAccess() -> bool;
    }
    unsafe { CGPreflightScreenCaptureAccess() }
}

#[cfg(target_os = "macos")]
fn request_mac_os_screen_recording() -> bool {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGRequestScreenCaptureAccess() -> bool;
    }
    unsafe { CGRequestScreenCaptureAccess() }
}

// 【補足】SDK が返すエラーの全種類。thiserror の #[error("...")] で Display（メッセージ文字列）を自動実装し、
// uniffi::Error で各言語の例外クラスとして公開される。
// 特に ActionInterrupted は「操作が途中で中断され、実行されたか不明（completion）」を表し、
// 呼び出し側が安易にリトライしてクリック等を二重実行しないための重要な区別。
#[derive(Debug, Error, uniffi::Error)]
pub enum DriverError {
    #[error("invalid SDK configuration: {reason}")]
    Configuration { reason: String },
    #[error("invalid arguments for {tool}: {reason}")]
    InvalidArguments { tool: String, reason: String },
    #[error("daemon transport error on {socket_path}: {reason}")]
    Transport { socket_path: String, reason: String },
    #[error("invalid daemon response: {reason}")]
    Protocol { reason: String },
    #[error("{tool} failed: {message}")]
    Tool {
        tool: String,
        message: String,
        error_code: String,
    },
    #[error("the Cua Driver SDK has been shut down")]
    Shutdown,
    #[error(
        "runtime_already_exists: one direct Cua Driver runtime is already active in this process"
    )]
    RuntimeAlreadyExists,
    #[error("private worker error: {reason}")]
    Worker { reason: String },
    #[error("remote Driver error: {reason}")]
    Remote { reason: String },
    #[error("driver action was interrupted ({completion:?}): {reason}")]
    ActionInterrupted {
        completion: ActionCompletion,
        reason: String,
    },
}

// 【補足】CuaDriver: SDK の中心オブジェクト。uniffi::Object なので各言語では参照型（クラス）として扱われる。
// backend が実際の処理先、client_kind はテレメトリ等でどの言語 SDK からの呼び出しかを示す種別。
#[derive(uniffi::Object)]
pub struct CuaDriver {
    backend: DriverBackend,
    client_kind: DaemonClientKind,
}

// 【補足】Rust の enum は各バリアントがデータを持てる「タグ付きユニオン」。
// Java の sealed interface + record 群に近い。match で網羅的に分岐し、追加漏れはコンパイルエラーになる。
enum DriverBackend {
    Embedded(Arc<NativeAbiDriver>),
    Daemon(Arc<DaemonBackend>),
    PrivateWorker(Arc<PrivateWorkerClient>),
    Remote(Arc<RemoteDriverClient>),
}

// 【補足】DaemonBackend: 既存のデーモン（cua-driver 常駐プロセス）にローカルソケットで接続する互換用バックエンド。
// transport_session はこの SDK インスタンスを識別する "sdk-<UUID>"。Drop 時に session_end を送って後始末する。
struct DaemonBackend {
    socket_path: String,
    transport_session: String,
}

impl DaemonBackend {
    fn new(socket_path: String) -> Arc<Self> {
        Arc::new(Self {
            socket_path,
            transport_session: format!("sdk-{}", uuid::Uuid::new_v4()),
        })
    }

    async fn compatible_metadata(&self) -> Result<DaemonMetadata, DriverError> {
        // Local socket paths can be rebound by a replacement daemon between
        // calls. Re-negotiate every action instead of caching a successful
        // result from an earlier process generation.
        // ローカルソケットのパスには、呼び出しの間に別のデーモンが
        // 再度バインドすることがある。以前のプロセス世代で成功した
        // 結果はキャッシュせず、操作ごとに改めてネゴシエーションする。
        let socket_path = self.socket_path.clone();
        let request_path = socket_path.clone();
        let metadata = tokio::task::spawn_blocking(move || request_daemon_metadata(&request_path))
            .await
            .map_err(|error| DriverError::Protocol {
                reason: format!("daemon compatibility task failed: {error}"),
            })?
            .map_err(|error| DriverError::Transport {
                socket_path,
                reason: error.to_string(),
            })?;
        validate_daemon_metadata(&metadata)?;
        Ok(metadata)
    }
}

impl Drop for DaemonBackend {
    fn drop(&mut self) {
        let request = DaemonRequest {
            method: "session_end".into(),
            name: None,
            args: None,
            session_id: Some(self.transport_session.clone()),
            observation_origin: Some(ToolObservationOrigin::Direct),
            client_kind: Some(DaemonClientKind::Unknown),
        };
        let _ = send_request(&self.socket_path, &request);
    }
}

// 【補足】デーモンが返したバージョン群（契約・ツール一覧スキーマ・機能・MCP プロトコル）が
// この SDK のビルド時の値と完全一致するかを検査する。1 つでも違えば操作を送る前に拒否する。
// 互換性のないデーモンに操作を送ると、引数や結果の解釈がずれて誤操作につながるため。
fn validate_daemon_metadata(metadata: &DaemonMetadata) -> Result<(), DriverError> {
    let mismatch = if metadata.contract_version != cua_driver_contract::CONTRACT_VERSION {
        Some(format!(
            "contract version {} does not match SDK {}",
            metadata.contract_version,
            cua_driver_contract::CONTRACT_VERSION
        ))
    } else if metadata.tools_list_schema_version != cua_driver_contract::TOOLS_LIST_SCHEMA_VERSION {
        Some(format!(
            "tools-list schema version {} does not match SDK {}",
            metadata.tools_list_schema_version,
            cua_driver_contract::TOOLS_LIST_SCHEMA_VERSION
        ))
    } else if metadata.capability_version != cua_driver_contract::CAPABILITY_VERSION {
        Some(format!(
            "capability version {} does not match SDK {}",
            metadata.capability_version,
            cua_driver_contract::CAPABILITY_VERSION
        ))
    } else if metadata.mcp_protocol_version != cua_driver_contract::MCP_PROTOCOL_VERSION {
        Some(format!(
            "MCP protocol version {} does not match SDK {}",
            metadata.mcp_protocol_version,
            cua_driver_contract::MCP_PROTOCOL_VERSION
        ))
    } else {
        None
    };
    mismatch.map_or(Ok(()), |reason| {
        Err(DriverError::Protocol {
            reason: format!("incompatible daemon: {reason}"),
        })
    })
}

/// Process topology used by this SDK object.
///
/// この SDK オブジェクトが使用するプロセス構成。
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum DriverExecutionMode {
    Embedded,
    Daemon,
    PrivateWorker,
    Remote,
}

/// Options for a same-process Cua Driver SDK runtime.
///
/// 同じプロセス内で動作する Cua Driver SDK ランタイムのオプション。
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, uniffi::Record)]
pub struct DriverOptions {
    /// Preserve the temporary reduced screenshot surface used by older Claude
    /// Code integrations. New applications should leave this false.
    ///
    /// 古い Claude Code 統合が使う、機能を限定した暫定的なスクリーンショット API を
    /// 維持する。新しいアプリケーションでは false のままにする。
    pub claude_code_compatibility: bool,
}

/// Permission mode chosen by trusted host code for a runtime or session.
///
/// 信頼済みのホストコードがランタイムまたはセッションに対して選ぶ権限モード。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, uniffi::Enum)]
#[serde(rename_all = "snake_case")]
pub enum SessionPermissionMode {
    Standard,
    Bounded,
    Unrestricted,
}

// 【補足】権限モード: Standard（標準・確認を伴う範囲）、Bounded（マニフェストで許可範囲を限定）、
// Unrestricted（無制限。unrestricted_acknowledged=true の明示的な承諾が必要）【推測: 各モードの詳細は cua_driver_core::authorization】。
// as_str はネイティブ層へ渡す JSON 用の文字列表現。
impl SessionPermissionMode {
    fn as_str(self) -> &'static str {
        match self {
            Self::Standard => "standard",
            Self::Bounded => "bounded",
            Self::Unrestricted => "unrestricted",
        }
    }
}

/// Immutable authorization ceiling supplied before a runtime accepts actions.
///
/// ランタイムが操作を受け付ける前に指定する、変更不能な権限の上限。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, uniffi::Record)]
pub struct RuntimeAuthorizationOptions {
    pub allowed_modes: Vec<SessionPermissionMode>,
    /// Mode inherited by calls made through the released `CuaDriver` object
    /// rather than a trusted session-bound action surface.
    ///
    /// 信頼済みのセッションに紐付いた操作 API を経由せず、リリース済み
    /// の `CuaDriver` オブジェクトから呼び出した場合に継承するモード。
    pub compatibility_mode: SessionPermissionMode,
    /// Optional in standard and unrestricted; required when compatibility mode is bounded.
    ///
    /// standard と unrestricted では省略できる。compatibility モードに制限を設ける場合は必須。
    #[uniffi(default = None)]
    pub compatibility_capability_manifest_path: Option<String>,
    /// Deprecated alias for `compatibility_capability_manifest_path`.
    ///
    /// `compatibility_capability_manifest_path` の非推奨の別名。
    pub compatibility_bounded_manifest_path: Option<String>,
    pub unrestricted_acknowledged: bool,
    /// Zero together with `max_idle_ttl_seconds` permits owner-lifetime sessions.
    ///
    /// この値と `max_idle_ttl_seconds` がともにゼロなら、所有者の存続期間をセッションの有効期間にできる。
    pub max_session_ttl_seconds: u64,
    /// Zero together with `max_session_ttl_seconds` permits owner-lifetime sessions.
    ///
    /// この値と `max_session_ttl_seconds` がともにゼロなら、所有者の存続期間をセッションの有効期間にできる。
    pub max_idle_ttl_seconds: u64,
}

/// Additive configured-runtime constructor options. Existing callers continue
/// to use [`DriverOptions`] and inherit the compatibility session.
///
/// 設定を明示してランタイムを作るコンストラクターに追加したオプション。既存の
/// 呼び出し元は引き続き [`DriverOptions`] を使い、互換セッションを継承する。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, uniffi::Record)]
pub struct ConfiguredDriverOptions {
    pub claude_code_compatibility: bool,
    pub authorization: RuntimeAuthorizationOptions,
}

// 【補足】ConfiguredDriverOptions を、ネイティブ ABI 層（abi.rs の NativeAbiDriver）が受け取る JSON 形式に変換する。
// create_configured 系コンストラクターから呼ばれる。
fn configured_driver_options_json(options: &ConfiguredDriverOptions) -> Value {
    let allowed_modes = options
        .authorization
        .allowed_modes
        .iter()
        .map(|mode| mode.as_str())
        .collect::<Vec<_>>();
    serde_json::json!({
        "claude_code_compatibility": options.claude_code_compatibility,
        "authorization": {
            "allowed_modes": allowed_modes,
            "compatibility_mode": options.authorization.compatibility_mode.as_str(),
            "compatibility_capability_manifest_path": options.authorization.compatibility_capability_manifest_path.clone(),
            "compatibility_bounded_manifest_path": options.authorization.compatibility_bounded_manifest_path.clone(),
            "unrestricted_acknowledged": options.authorization.unrestricted_acknowledged,
            "max_session_ttl_seconds": options.authorization.max_session_ttl_seconds,
            "max_idle_ttl_seconds": options.authorization.max_idle_ttl_seconds,
        }
    })
}

/// Trusted host request for one immutable, connection-bound action surface.
///
/// 一つの接続に紐付け、後から権限を変更できない操作 API を取得するための、信頼済みホストからの要求。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, uniffi::Record)]
pub struct TrustedSessionOptions {
    pub public_session: String,
    pub mode: SessionPermissionMode,
    /// Zero together with `idle_ttl_seconds` binds the session to owner lifetime.
    ///
    /// この値と `idle_ttl_seconds` がともにゼロなら、セッションは所有者の存続期間に従う。
    pub ttl_seconds: u64,
    /// Zero together with `ttl_seconds` disables idle expiration.
    ///
    /// この値と `ttl_seconds` がともにゼロなら、アイドル状態での失効を無効にする。
    pub idle_ttl_seconds: u64,
    #[uniffi(default = None)]
    pub capability_manifest_path: Option<String>,
    /// Deprecated alias for `capability_manifest_path`.
    ///
    /// `capability_manifest_path` の非推奨の別名。
    pub bounded_manifest_path: Option<String>,
}

// 【補足】CuaDriverSession: 信頼済みホストが create_trusted_session 等で作る、権限モード固定のセッション。
// CuaDriver と同じ操作メソッド（click 等）を持つが、すべてこのセッションの認可コンテキストで実行される。
// エージェントが引数で別セッション ID を指定しても差し替えられない（テスト
// trusted_session_is_bound_in_memory_and_rejects_public_id_substitution 参照）。
#[derive(uniffi::Object)]
pub struct CuaDriverSession {
    backend: SessionBackend,
}

enum SessionBackend {
    Embedded(Arc<NativeAbiSession>),
    PrivateWorker {
        client: Arc<PrivateWorkerClient>,
        session_handle: String,
        closed: std::sync::atomic::AtomicBool,
    },
    Service {
        client: Arc<ServiceSessionClient>,
        closed: std::sync::atomic::AtomicBool,
    },
    Remote(Arc<RemoteBoundSession>),
}

// 【補足】セッションの終了処理は 3 種類ある:
// - close_async: async 文脈から呼ぶ。ブロッキング処理は spawn_blocking で別スレッドに逃がして待つ
// - close: 同期版（呼び出しスレッドで完了まで待つ）
// - abandon: Drop（ファイナライザー）用。待たずに権限だけ取り消す／別スレッドに任せる
// どれも closed フラグを swap(true) して二重実行を防ぐ（冪等）。
impl SessionBackend {
    async fn close_async(&self) {
        match self {
            Self::Embedded(session) => session.close(),
            Self::PrivateWorker {
                client,
                session_handle,
                closed,
            } => {
                if !closed.swap(true, std::sync::atomic::Ordering::AcqRel) {
                    let client = client.clone();
                    let session_handle = session_handle.clone();
                    let _ = tokio::task::spawn_blocking(move || {
                        client.close_session(&session_handle);
                    })
                    .await;
                }
            }
            Self::Service { client, closed } => {
                if !closed.swap(true, std::sync::atomic::Ordering::AcqRel) {
                    let client = client.clone();
                    let _ = tokio::task::spawn_blocking(move || client.close()).await;
                }
            }
            Self::Remote(session) => session.close(),
        }
    }

    fn close(&self) {
        match self {
            Self::Embedded(session) => session.close(),
            Self::PrivateWorker {
                client,
                session_handle,
                closed,
            } => {
                if !closed.swap(true, std::sync::atomic::Ordering::AcqRel) {
                    client.close_session(session_handle);
                }
            }
            Self::Service { client, closed } => {
                if !closed.swap(true, std::sync::atomic::Ordering::AcqRel) {
                    client.close();
                }
            }
            Self::Remote(session) => session.close(),
        }
    }

    fn abandon(&self) {
        match self {
            Self::Embedded(session) => session.close(),
            Self::PrivateWorker {
                client,
                session_handle,
                closed,
            } => {
                if !closed.swap(true, std::sync::atomic::Ordering::AcqRel) {
                    let client = client.clone();
                    let session_handle = session_handle.clone();
                    std::thread::spawn(move || client.close_session(&session_handle));
                }
            }
            Self::Service { client, closed } => {
                if !closed.swap(true, std::sync::atomic::Ordering::AcqRel) {
                    client.abandon();
                }
            }
            Self::Remote(session) => session.close(),
        }
    }
}

impl Drop for CuaDriverSession {
    fn drop(&mut self) {
        // Language finalizers may run on arbitrary threads. They must revoke
        // local authority without waiting on a child, socket, or network peer.
        // 各言語のファイナライザーは任意のスレッドで実行され得る。子プロセスやソケット、
        // ネットワークの相手の応答を待たずにローカルの権限を取り消す必要がある。
        self.backend.abandon();
    }
}

/// Options for a directly supervised process-isolated runtime.
///
/// The child receives configuration and actions only over inherited stdio. It
/// exposes no socket and cannot be reconnected after the host channel closes.
///
/// 親が直接監督し、別プロセスに分離して動かすランタイムのオプション。
///
/// 子プロセスは継承した標準入出力だけを通じて設定と操作を受け取る。
/// ソケットは公開せず、ホストとの通信路が閉じれば再接続できない。
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct PrivateWorkerOptions {
    pub binary_path: String,
    pub host_bundle_id: String,
    pub startup_timeout_ms: Option<u64>,
    pub shutdown_timeout_ms: Option<u64>,
    pub configured_driver: ConfiguredDriverOptions,
    pub environment: Vec<EmbeddedEnvironmentVariable>,
    pub inherit_stderr: bool,
}

/// Rust-only host configuration used by the standalone daemon. Language
/// bindings intentionally receive the smaller [`DriverOptions`] record.
///
/// 単独デーモンが使用する Rust 専用のホスト設定。言語バインディングに
/// は、項目を絞った [`DriverOptions`] レコードを渡す。
pub struct DriverHostOptions {
    pub cursor: cursor_overlay::CursorConfig,
    /// The runtime owner is the embedding/direct host, so macOS permission
    /// checks are status-only and the host owns all request/restart UX.
    ///
    /// 埋め込み先または直接起動したホストがランタイムを所有するため、macOS の権限確認では
    /// 状態だけを調べる。許可を求める画面や再起動の案内はすべてホストが担当する。
    pub host_owns_permission_ux: bool,
    /// Advisory host identity shown in macOS permission diagnostics. It never
    /// grants authority and is carried as immutable runtime configuration so
    /// private workers do not mutate process-global environment state.
    ///
    /// macOS の権限診断に参考として表示するホストの識別情報。この値で
    /// 権限を付与することはない。非公開ワーカーがプロセス全体の環境を
    /// 書き換えずに済むよう、変更不能なランタイム設定として渡す。
    pub host_bundle_id: Option<String>,
    pub claude_code_compatibility: bool,
    pub prepare_desktop_environment: bool,
    /// Temporary compatibility hook for daemon-only administrative tools.
    /// Desktop operations must live behind the typed SDK contract instead.
    ///
    /// デーモン専用の管理ツールのための暫定的な互換フック。
    /// デスクトップ操作は型付きの SDK 契約を通じて提供する。
    pub register_host_tools: Option<fn(&mut cua_driver_core::tool::ToolRegistry)>,
    /// Constructor-only authorization surface supplied by a trusted Rust
    /// host. It is never exposed through UniFFI, MCP, CLI arguments, or
    /// transport metadata.
    ///
    /// 信頼済みの Rust ホストがコンストラクターに
    /// だけ渡せる認可設定。UniFFI、MCP、
    /// CLI 引数、通信メタデータからは公開しない。
    pub authorization_host: Option<Arc<dyn DriverAuthorizationHost>>,
    /// Optional content-free activity callback supplied by a trusted host.
    ///
    /// 信頼済みのホストが任意で指定する、操作内容を含まないアクティビティ通知用コールバック。
    pub activity_observer: Option<Arc<dyn DriverActivityObserver>>,
}

/// Runtime that imported the shared UniFFI SDK library. The language package
/// selects this automatically at its root entry point; callers do not need to
/// supply telemetry metadata.
///
/// 共有 UniFFI SDK ライブラリを読み込んだランタイム。
/// 各言語のパッケージがルートの入口で自動選択するため、
/// 呼び出し元はテレメトリのメタデータを指定する必要がない。
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum SdkClientKind {
    Python,
    Typescript,
}

impl From<SdkClientKind> for DaemonClientKind {
    fn from(value: SdkClientKind) -> Self {
        match value {
            SdkClientKind::Python => Self::PythonSdk,
            SdkClientKind::Typescript => Self::TypescriptSdk,
        }
    }
}

// 【補足】macro_rules! は Rust のマクロ（コンパイル時のコード生成）。
// desktop_tool_methods! は「メソッド名: 入力型」の一覧を 1 か所に持ち、受け取ったマクロ（$callback）へ渡す。
// これを下の 3 つのマクロに渡すことで、
//   1. CuaDriver の型付きメソッド（例: pub async fn click(&self, input: ClickInput)）
//   2. CuaDriverSession の同じメソッド群
//   3. テスト用の公開ツール名一覧 EXPORTED_TOOL_NAMES
// を同じ一覧から生成し、追加漏れを防いでいる（Java ならアノテーションプロセッサで生成するイメージ）。
macro_rules! desktop_tool_methods {
    ($callback:ident) => {
        $callback! {
            list_apps: ListAppsInput,
            launch_app: LaunchAppInput,
            list_windows: ListWindowsInput,
            get_desktop_state: GetDesktopStateInput,
            get_window_state: GetWindowStateInput,
            get_screen_size: GetScreenSizeInput,
            get_cursor_position: GetCursorPositionInput,
            verify_state: VerifyStateInput,
            move_cursor: MoveCursorInput,
            set_window_frame: SetWindowFrameInput,
            invoke_menu: InvokeMenuInput,
            click: ClickInput,
            window_click: WindowClickInput,
            double_click: DoubleClickInput,
            right_click: RightClickInput,
            drag: DragInput,
            window_drag: WindowDragInput,
            scroll: ScrollInput,
            window_scroll: WindowScrollInput,
            clipboard_read: ClipboardReadInput,
            clipboard_write: ClipboardWriteInput,
            type_text: TypeTextInput,
            window_type_text: WindowTypeTextInput,
            press_key: PressKeyInput,
            window_press_key: WindowPressKeyInput,
            hotkey: HotkeyInput,
            window_hotkey: WindowHotkeyInput,
            set_value: SetValueInput,
            paste: PasteInput,
            select_text: SelectTextInput,
            perform_secondary_action: PerformSecondaryActionInput,
            set_agent_cursor_enabled: SetAgentCursorEnabledInput,
            set_agent_cursor_motion: SetAgentCursorMotionInput,
            set_agent_cursor_theme: SetAgentCursorThemeInput,
            get_agent_cursor_state: GetAgentCursorStateInput,
        }
    };
}

macro_rules! define_desktop_tool_methods {
    ($($method:ident: $input:ty,)*) => {
        #[uniffi::export(async_runtime = "tokio")]
        impl CuaDriver {
            $(
                pub async fn $method(&self, input: $input) -> Result<ToolResult, DriverError> {
                    self.invoke_typed(<$input as ToolInput>::TOOL_NAME, input).await
                }
            )*
        }
    };
}

macro_rules! define_session_desktop_tool_methods {
    ($($method:ident: $input:ty,)*) => {
        #[uniffi::export(async_runtime = "tokio")]
        impl CuaDriverSession {
            $(
                pub async fn $method(&self, input: $input) -> Result<ToolResult, DriverError> {
                    self.invoke_typed(<$input as ToolInput>::TOOL_NAME, input).await
                }
            )*
        }
    };
}

macro_rules! define_exported_tool_names {
    ($($method:ident: $input:ty,)*) => {
        #[cfg(test)]
        const EXPORTED_TOOL_NAMES: &[&str] = &[
            <StartSessionInput as ToolInput>::TOOL_NAME,
            <EscalateSessionInput as ToolInput>::TOOL_NAME,
            <GetSessionInput as ToolInput>::TOOL_NAME,
            <ListSessionsInput as ToolInput>::TOOL_NAME,
            <GetSessionStateInput as ToolInput>::TOOL_NAME,
            <EndSessionInput as ToolInput>::TOOL_NAME,
            $(<$input as ToolInput>::TOOL_NAME,)*
        ];
    };
}

// 【補足】テスト exported_typed_methods_cover_every_published_contract が、契約（manifest）の全ツールに
// 型付きメソッドがあるかをこの一覧で検査する。
desktop_tool_methods!(define_exported_tool_names);

// 【補足】ここからコンストラクター群。#[uniffi::constructor] は各言語でのファクトリ（静的生成メソッド）になる。
// 大別すると:
// - create / create_configured*: 同一プロセス内の Embedded ランタイムを作る（推奨経路）
// - *_with_client_kind: 各言語パッケージ用。中身は同じで client_kind だけ差し替える
// - connect / connect_with_client_kind: 既存デーモンへの互換接続
// - create_private_worker*: 子プロセスに分離したランタイム
// runtime_scope_prefix は Embedded ランタイムの内部セッション ID 接頭辞（"__cua_runtime_<key>:"）を返す。
#[uniffi::export]
impl CuaDriver {
    #[doc(hidden)]
    pub fn runtime_scope_prefix(&self) -> Option<String> {
        match &self.backend {
            DriverBackend::Embedded(native) => {
                Some(format!("__cua_runtime_{}:", native.runtime_scope_key()))
            }
            DriverBackend::Daemon(_)
            | DriverBackend::PrivateWorker(_)
            | DriverBackend::Remote(_) => None,
        }
    }

    /// Create a same-process driver runtime. This constructor never launches
    /// `cua-driver` and never opens daemon IPC.
    ///
    /// 同じプロセス内にドライバーランタイムを作成する。この
    /// コンストラクターは `cua-driver` を起動せず、デーモンとの IPC も開かない。
    #[uniffi::constructor]
    pub fn create(options: Option<DriverOptions>) -> Result<Arc<Self>, DriverError> {
        cua_driver_core::authorization::validate_startup_authorization().map_err(|error| {
            DriverError::Configuration {
                reason: format!("authorization configuration is invalid: {error}"),
            }
        })?;
        let options = options.unwrap_or_default();
        Ok(Arc::new(Self {
            backend: DriverBackend::Embedded(Arc::new(NativeAbiDriver::create(
                options.claude_code_compatibility,
            )?)),
            client_kind: DaemonClientKind::Unknown,
        }))
    }

    /// Create a same-process runtime with an explicit immutable authorization
    /// ceiling. This is a trusted host constructor and is not exposed as an
    /// agent tool. Existing `create()` callers remain unchanged.
    ///
    /// 変更不能な権限の上限を明示し、同じプロセス内にランタイムを
    /// 作成する。信頼済みのホスト用で、エージェントのツールとして
    /// は公開しない。既存の `create()` の呼び出し方は従来どおり。
    #[uniffi::constructor]
    pub fn create_configured(options: ConfiguredDriverOptions) -> Result<Arc<Self>, DriverError> {
        let native_options = configured_driver_options_json(&options);
        Ok(Arc::new(Self {
            backend: DriverBackend::Embedded(Arc::new(NativeAbiDriver::create_configured(
                native_options,
            )?)),
            client_kind: DaemonClientKind::Unknown,
        }))
    }

    /// Create a configured same-process runtime with an optional residual
    /// authorization callback supplied by trusted embedding-host code.
    ///
    /// The callback object is immutable runtime configuration. Applications
    /// must not expose it to an agent or implement it using ordinary MCP
    /// elicitation, model-visible stdio, or an auto-accepting callback.
    ///
    /// 信頼済みの埋め込みホストが、通常の認可後に残る判断を扱うコールバックを
    /// 任意で指定して、同じプロセス内にランタイムを作成する。
    ///
    /// このコールバックは変更不能なランタイム設定の一部である。アプリケーションは
    /// エージェントに公開せず、通常の MCP の追加情報要求、モデルから
    /// 見える標準入出力、自動で承認するコールバックで実装してはならない。
    #[uniffi::constructor]
    pub fn create_configured_with_authorization_host(
        options: ConfiguredDriverOptions,
        host: Arc<dyn DriverAuthorizationHost>,
    ) -> Result<Arc<Self>, DriverError> {
        let provider = authorization_host::SdkDriverAuthorizationHost::new(host);
        Ok(Arc::new(Self {
            backend: DriverBackend::Embedded(Arc::new(
                NativeAbiDriver::create_configured_with_authorization_provider(
                    configured_driver_options_json(&options),
                    provider,
                    None,
                )?,
            )),
            client_kind: DaemonClientKind::Unknown,
        }))
    }

    /// Create a configured same-process runtime with a content-free activity
    /// observer supplied by trusted embedding-host code.
    ///
    /// 同じプロセス内にランタイムを作り、信頼済みの埋め込みホストが
    /// 操作内容を含まないアクティビティの監視処理を指定する。
    #[uniffi::constructor]
    pub fn create_configured_with_activity_observer(
        options: ConfiguredDriverOptions,
        observer: Arc<dyn DriverActivityObserver>,
    ) -> Result<Arc<Self>, DriverError> {
        Ok(Arc::new(Self {
            backend: DriverBackend::Embedded(Arc::new(
                NativeAbiDriver::create_configured_with_activity_observer(
                    configured_driver_options_json(&options),
                    observer,
                )?,
            )),
            client_kind: DaemonClientKind::Unknown,
        }))
    }

    /// Create a configured same-process runtime with both residual
    /// authorization and content-free activity callbacks.
    ///
    /// 同じプロセス内にランタイムを作り、残りの認可判断と、操作内容を
    /// 含まないアクティビティ通知の両方のコールバックを設定する。
    #[uniffi::constructor]
    pub fn create_configured_with_host_integrations(
        options: ConfiguredDriverOptions,
        host: Arc<dyn DriverAuthorizationHost>,
        observer: Arc<dyn DriverActivityObserver>,
    ) -> Result<Arc<Self>, DriverError> {
        let provider = authorization_host::SdkDriverAuthorizationHost::new(host);
        Ok(Arc::new(Self {
            backend: DriverBackend::Embedded(Arc::new(
                NativeAbiDriver::create_configured_with_authorization_provider(
                    configured_driver_options_json(&options),
                    provider,
                    Some(observer),
                )?,
            )),
            client_kind: DaemonClientKind::Unknown,
        }))
    }

    // 【補足】let-else 構文: パターンに一致しなければ else 節（ここでは unreachable! = 到達不能の宣言）を実行する。
    // 一度作った Embedded ランタイムを取り出し、client_kind だけ差し替えた新しい CuaDriver に包み直している。
    /// Language-package entry point for a configured protected-host runtime.
    ///
    /// 保護対象のホスト向けに設定したランタイムを作る言語パッケージの入口。
    #[uniffi::constructor]
    pub fn create_configured_with_authorization_host_and_client_kind(
        options: ConfiguredDriverOptions,
        host: Arc<dyn DriverAuthorizationHost>,
        client_kind: SdkClientKind,
    ) -> Result<Arc<Self>, DriverError> {
        let driver = Self::create_configured_with_authorization_host(options, host)?;
        let DriverBackend::Embedded(runtime) = &driver.backend else {
            unreachable!("protected-host constructor always returns an embedded runtime")
        };
        Ok(Arc::new(Self {
            backend: DriverBackend::Embedded(runtime.clone()),
            client_kind: client_kind.into(),
        }))
    }

    /// Language-package entry point for a configured activity-observer runtime.
    ///
    /// アクティビティ監視を設定したランタイムを作る言語パッケージの入口。
    #[uniffi::constructor]
    pub fn create_configured_with_activity_observer_and_client_kind(
        options: ConfiguredDriverOptions,
        observer: Arc<dyn DriverActivityObserver>,
        client_kind: SdkClientKind,
    ) -> Result<Arc<Self>, DriverError> {
        let driver = Self::create_configured_with_activity_observer(options, observer)?;
        let DriverBackend::Embedded(runtime) = &driver.backend else {
            unreachable!("activity-observer constructor always returns an embedded runtime")
        };
        Ok(Arc::new(Self {
            backend: DriverBackend::Embedded(runtime.clone()),
            client_kind: client_kind.into(),
        }))
    }

    /// Language-package entry point for both trusted host callbacks.
    ///
    /// 信頼済みホスト用の両方のコールバックを渡す言語パッケージの入口。
    #[uniffi::constructor]
    pub fn create_configured_with_host_integrations_and_client_kind(
        options: ConfiguredDriverOptions,
        host: Arc<dyn DriverAuthorizationHost>,
        observer: Arc<dyn DriverActivityObserver>,
        client_kind: SdkClientKind,
    ) -> Result<Arc<Self>, DriverError> {
        let driver = Self::create_configured_with_host_integrations(options, host, observer)?;
        let DriverBackend::Embedded(runtime) = &driver.backend else {
            unreachable!("host-integration constructor always returns an embedded runtime")
        };
        Ok(Arc::new(Self {
            backend: DriverBackend::Embedded(runtime.clone()),
            client_kind: client_kind.into(),
        }))
    }

    /// Language-package entry point for an explicitly configured runtime.
    ///
    /// 設定を明示してランタイムを作る言語パッケージの入口。
    #[uniffi::constructor]
    pub fn create_configured_with_client_kind(
        options: ConfiguredDriverOptions,
        client_kind: SdkClientKind,
    ) -> Result<Arc<Self>, DriverError> {
        let driver = Self::create_configured(options)?;
        let DriverBackend::Embedded(runtime) = &driver.backend else {
            unreachable!("create_configured always returns an embedded runtime")
        };
        Ok(Arc::new(Self {
            backend: DriverBackend::Embedded(runtime.clone()),
            client_kind: client_kind.into(),
        }))
    }

    /// Language-package entry point for the same-process runtime. The wrapper
    /// at each package root selects the client kind automatically.
    ///
    /// 同じプロセス内のランタイムを作る言語パッケージの入口。各パッケージの
    /// ルートにあるラッパーがクライアントの種類を自動選択する。
    #[uniffi::constructor]
    pub fn create_with_client_kind(
        options: Option<DriverOptions>,
        client_kind: SdkClientKind,
    ) -> Result<Arc<Self>, DriverError> {
        let driver = Self::create(options)?;
        let DriverBackend::Embedded(runtime) = &driver.backend else {
            unreachable!("create always returns an embedded runtime")
        };
        Ok(Arc::new(Self {
            backend: DriverBackend::Embedded(runtime.clone()),
            client_kind: client_kind.into(),
        }))
    }

    // 【補足】socket_path 省略時は名前空間 "qwen-cua-driver" の既定ソケットを使う。
    // この時点では接続しない（実際の通信は各操作時に compatible_metadata() から始まる）。
    /// Connect to the default installed daemon or an explicitly selected socket.
    /// This is the temporary compatibility path for released socket clients.
    ///
    /// インストール済みの既定デーモンまたは明示したソケットに接続する。
    /// リリース済みのソケットクライアント向けの暫定的な互換経路。
    #[uniffi::constructor]
    pub fn connect(socket_path: Option<String>) -> Result<Arc<Self>, DriverError> {
        let socket_path =
            socket_path.unwrap_or_else(|| socket_path_for_namespace("qwen-cua-driver"));
        if socket_path.trim().is_empty() {
            return Err(DriverError::Configuration {
                reason: "socket_path must not be empty".into(),
            });
        }
        Ok(Arc::new(Self {
            backend: DriverBackend::Daemon(DaemonBackend::new(socket_path)),
            client_kind: DaemonClientKind::Unknown,
        }))
    }

    /// Language-package entry point that preserves the public `connect` API
    /// while attaching a closed runtime category to daemon requests.
    ///
    /// 公開 `connect` API を維持しつつ、デーモン要求に
    /// 定義済みのランタイム種別を付加する言語パッケージの入口。
    #[uniffi::constructor]
    pub fn connect_with_client_kind(
        socket_path: Option<String>,
        client_kind: SdkClientKind,
    ) -> Result<Arc<Self>, DriverError> {
        let driver = Self::connect(socket_path)?;
        let DriverBackend::Daemon(daemon) = &driver.backend else {
            unreachable!("connect always returns a daemon client")
        };
        Ok(Arc::new(Self {
            backend: DriverBackend::Daemon(daemon.clone()),
            client_kind: client_kind.into(),
        }))
    }

    /// Create a process-isolated runtime owned by this SDK object.
    ///
    /// This constructor directly spawns the supplied Cua Driver binary and
    /// communicates only over inherited stdio. No daemon or reusable endpoint
    /// is created.
    ///
    /// この SDK オブジェクトが所有する、プロセスを分離したランタイムを作成する。
    ///
    /// 指定された Cua Driver のバイナリを直接起動し、
    /// 継承した標準入出力だけでやり取りする。
    /// デーモンや再利用可能なエンドポイントは作成しない。
    #[uniffi::constructor]
    pub fn create_private_worker(options: PrivateWorkerOptions) -> Result<Arc<Self>, DriverError> {
        create_private_worker_for_client(options, DaemonClientKind::Unknown)
    }

    /// Language-package entry point that preserves the worker constructor
    /// while attaching the importing SDK runtime category.
    ///
    /// ワーカーのコンストラクターを従来どおり利用できるようにし、
    /// SDK を読み込んだランタイムの種別を付加する言語パッケージの入口。
    #[uniffi::constructor]
    pub fn create_private_worker_with_client_kind(
        options: PrivateWorkerOptions,
        client_kind: SdkClientKind,
    ) -> Result<Arc<Self>, DriverError> {
        create_private_worker_for_client(options, client_kind.into())
    }

    pub fn execution_mode(&self) -> DriverExecutionMode {
        match &self.backend {
            DriverBackend::Embedded(_) => DriverExecutionMode::Embedded,
            DriverBackend::Daemon(_) => DriverExecutionMode::Daemon,
            DriverBackend::PrivateWorker(_) => DriverExecutionMode::PrivateWorker,
            DriverBackend::Remote(_) => DriverExecutionMode::Remote,
        }
    }

    /// Compatibility accessor. Embedded runtimes have no socket and return an
    /// empty string; new code should branch on [`Self::execution_mode`].
    ///
    /// 互換性のためのアクセサー。埋め込みランタイムにはソケットがないので空文字列を
    /// 返す。新しいコードでは [`Self::execution_mode`] に基づいて分岐する。
    pub fn socket_path(&self) -> String {
        match &self.backend {
            DriverBackend::Embedded(_) => String::new(),
            DriverBackend::Daemon(daemon) => daemon.socket_path.clone(),
            DriverBackend::PrivateWorker(_) => String::new(),
            DriverBackend::Remote(_) => String::new(),
        }
    }

    pub fn is_available(&self) -> bool {
        match &self.backend {
            DriverBackend::Embedded(runtime) => runtime.is_available(),
            DriverBackend::Daemon(daemon) => is_daemon_listening(&daemon.socket_path),
            DriverBackend::PrivateWorker(worker) => worker.is_available(),
            DriverBackend::Remote(remote) => remote.is_available(),
        }
    }
}

// 【補足】PrivateWorkerOptions を worker::validate_worker_options で検証してから、
// PrivateWorkerClient::spawn で子プロセスを起動する（worker.rs）。
fn create_private_worker_for_client(
    options: PrivateWorkerOptions,
    client_kind: DaemonClientKind,
) -> Result<Arc<CuaDriver>, DriverError> {
    let validated = worker::validate_worker_options(
        options.binary_path,
        options.host_bundle_id,
        options.startup_timeout_ms,
        options.shutdown_timeout_ms,
        options.configured_driver,
        options.environment,
        options.inherit_stderr,
    )?;
    Ok(Arc::new(CuaDriver {
        backend: DriverBackend::PrivateWorker(PrivateWorkerClient::spawn(validated)?),
        client_kind,
    }))
}

impl CuaDriver {
    /// Return the canonical platform tool inventory without creating an
    /// action-capable runtime.
    ///
    /// Rust transport adapters use this only for finite metadata commands such
    /// as `list-tools`, `describe`, and `dump-docs`. The returned definitions
    /// cannot dispatch actions, own sessions, or bypass interactive-desktop
    /// admission.
    ///
    /// 操作を実行できるランタイムを作成せず、
    /// プラットフォームの正規のツール一覧を返す。
    ///
    /// Rust の通信アダプターは `list-tools`、`describe`、
    /// `dump-docs` など、メタデータを取得して完了するコマンドに
    /// だけこれを使う。返された定義自体に操作の実行、セッションの
    /// 所有、対話的デスクトップの受付条件を迂回する能力はない。
    pub fn inspect_host_tools(options: DriverHostOptions) -> Value {
        runtime::tool_inventory(RuntimeOptions {
            cursor: options.cursor,
            host_owns_permission_ux: options.host_owns_permission_ux,
            host_bundle_id: options.host_bundle_id,
            compatibility_mode: options.claude_code_compatibility,
            prepare_desktop_environment: options.prepare_desktop_environment,
            register_host_tools: options.register_host_tools,
            authorization_ceiling: None,
            compatibility_authorization: None,
            authorization_host: authorization_host::SdkDriverAuthorizationHost::adapt(
                options.authorization_host,
            ),
            activity_observer: options.activity_observer,
        })
    }

    /// Rust-only constructor for a transport adapter that exchanges generated
    /// Driver envelopes over an authenticated asynchronous channel.
    ///
    /// 認証済みの非同期通信路で、生成された Driver エンベロープを
    /// やり取りする通信アダプター向けの Rust 専用コンストラクター。
    pub fn connect_remote(
        channel: Arc<dyn DriverEnvelopeChannel>,
    ) -> Result<Arc<Self>, DriverError> {
        Ok(Arc::new(Self {
            backend: DriverBackend::Remote(RemoteDriverClient::connect(channel)?),
            client_kind: DaemonClientKind::Unknown,
        }))
    }

    // 【補足】バックエンドごとのセッション作成方法:
    // - Embedded: ネイティブランタイムに JSON オプションを渡して同一プロセス内でセッションを作る
    // - PrivateWorker: 子プロセスにセッションを紐付け、ハンドル文字列を受け取る
    // - Daemon: ServiceSessionClient で新しい接続を張って認証・紐付けする（service_session.rs）
    // - Remote: async が必要なので create_remote_trusted_session を使うよう設定エラーにする
    /// Rust host API for an action surface already bound to one trusted
    /// immutable authorization context.
    ///
    /// 信頼済みで変更不能な一つの認可コンテキストに、すでに
    /// 紐付いている操作 API を取得する Rust ホスト用 API。
    pub fn create_trusted_session(
        &self,
        options: TrustedSessionOptions,
    ) -> Result<Arc<CuaDriverSession>, DriverError> {
        match &self.backend {
            DriverBackend::Embedded(runtime) => {
                let native_options = serde_json::json!({
                    "public_session": options.public_session,
                    "mode": options.mode.as_str(),
                    "ttl_seconds": options.ttl_seconds,
                    "idle_ttl_seconds": options.idle_ttl_seconds,
                    "capability_manifest_path": options.capability_manifest_path,
                    "bounded_manifest_path": options.bounded_manifest_path,
                });
                Ok(Arc::new(CuaDriverSession {
                    backend: SessionBackend::Embedded(Arc::new(
                        runtime.create_session(native_options)?,
                    )),
                }))
            }
            DriverBackend::PrivateWorker(worker) => {
                let session_handle = worker.bind_session(options)?;
                Ok(Arc::new(CuaDriverSession {
                    backend: SessionBackend::PrivateWorker {
                        client: worker.clone(),
                        session_handle,
                        closed: std::sync::atomic::AtomicBool::new(false),
                    },
                }))
            }
            DriverBackend::Daemon(daemon) => {
                let client = ServiceSessionClient::connect_and_bind(
                    daemon.socket_path.clone(),
                    options,
                    self.client_kind,
                )?;
                Ok(Arc::new(CuaDriverSession {
                    backend: SessionBackend::Service {
                        client,
                        closed: std::sync::atomic::AtomicBool::new(false),
                    },
                }))
            }
            DriverBackend::Remote(_) => Err(DriverError::Configuration {
                reason:
                    "remote trusted sessions require create_remote_trusted_session so the authenticated carrier can bind a new logical channel"
                        .into(),
            }),
        }
    }

    /// Daemon-host bridge for reconnecting one trusted host lease without
    /// exposing its transport identity through generated bindings.
    ///
    /// 生成バインディングに通信上の識別情報を公開せず、信頼済みホストの
    /// リースに再接続するためのデーモンホスト用ブリッジ。
    #[doc(hidden)]
    pub fn create_trusted_session_for_transport(
        &self,
        options: TrustedSessionOptions,
        transport_session: &str,
    ) -> Result<Arc<CuaDriverSession>, DriverError> {
        let DriverBackend::Embedded(runtime) = &self.backend else {
            return Err(DriverError::Configuration {
                reason:
                    "stable trusted-session transport binding requires an embedded host runtime"
                        .into(),
            });
        };
        if transport_session.trim().is_empty() {
            return Err(DriverError::Configuration {
                reason: "trusted-session transport identity must not be empty".into(),
            });
        }
        let native_options = serde_json::json!({
            "public_session": options.public_session,
            "mode": options.mode.as_str(),
            "ttl_seconds": options.ttl_seconds,
            "idle_ttl_seconds": options.idle_ttl_seconds,
            "capability_manifest_path": options.capability_manifest_path,
            "bounded_manifest_path": options.bounded_manifest_path,
            "transport_session": transport_session,
        });
        Ok(Arc::new(CuaDriverSession {
            backend: SessionBackend::Embedded(Arc::new(runtime.create_session(native_options)?)),
        }))
    }

    /// Bind a trusted session through an authenticated remote carrier without
    /// exposing serialized authority to the caller.
    ///
    /// シリアライズした権限情報を呼び出し元に公開せず、認証済みの
    /// リモート通信路を使って信頼済みセッションを紐付ける。
    pub async fn create_remote_trusted_session(
        &self,
        options: TrustedSessionOptions,
    ) -> Result<Arc<CuaDriverSession>, DriverError> {
        let DriverBackend::Remote(remote) = &self.backend else {
            return Err(DriverError::Configuration {
                reason: "create_remote_trusted_session requires a remote Driver backend".into(),
            });
        };
        Ok(Arc::new(CuaDriverSession {
            backend: SessionBackend::Remote(remote.bind_session(options).await?),
        }))
    }

    // 【補足】expect は失敗時にパニック（プロセス異常終了）する。ホスト用ランタイムを同じプロセスで
    // 二重に作ろうとすると失敗する（RuntimeAlreadyExists 等）ため、単独デーモンではそれをバグとして扱う。
    /// Construct the same SDK-owned runtime for the standalone daemon host.
    /// This Rust-only entry point keeps CLI presentation options out of the
    /// generated language contract.
    ///
    /// 単独デーモンのホスト用にも SDK が所有する同じランタイムを
    /// 構築する。この Rust 専用の入口により、CLI の
    /// 表示オプションが各言語向けの生成契約に入り込まない。
    pub fn create_for_host(options: DriverHostOptions) -> Arc<Self> {
        Self::try_create_for_host(options).expect(
            "standalone host attempted to create a second Cua Driver runtime in one process",
        )
    }

    /// Fallible host constructor used by adapters that must surface lifecycle
    /// conflicts instead of panicking. The compatibility wrapper above is
    /// retained for existing Rust callers.
    ///
    /// ライフサイクルの競合をパニックにせずエラーとして
    /// 返す必要があるアダプター向けのホストコンストラクター。
    /// 既存の Rust 呼び出し元には上の互換ラッパーを残す。
    pub fn try_create_for_host(options: DriverHostOptions) -> Result<Arc<Self>, DriverError> {
        Ok(Arc::new(Self {
            backend: DriverBackend::Embedded(Arc::new(NativeAbiDriver::create_for_host(
                RuntimeOptions {
                    cursor: options.cursor,
                    host_owns_permission_ux: options.host_owns_permission_ux,
                    host_bundle_id: options.host_bundle_id,
                    compatibility_mode: options.claude_code_compatibility,
                    prepare_desktop_environment: options.prepare_desktop_environment,
                    register_host_tools: options.register_host_tools,
                    authorization_ceiling: None,
                    compatibility_authorization: None,
                    authorization_host: authorization_host::SdkDriverAuthorizationHost::adapt(
                        options.authorization_host,
                    ),
                    activity_observer: options.activity_observer,
                },
            )?)),
            client_kind: DaemonClientKind::Unknown,
        }))
    }

    // 【補足】処理の流れ:
    //   1. 環境設定から現在の権限モード（configured_permission_mode）を読む
    //   2. 設定済みの capability マニフェスト（許可範囲の定義）があれば読む
    //   3. そのモードだけを上限とする SessionModeCeiling を作る（TTL は 0 = 所有者存続期間）
    //   4. 上限と互換認可を RuntimeOptions に入れて Embedded ランタイムを作る
    /// Construct a runtime for a service adapter that can bind trusted
    /// sessions after authenticating an accepted connection.
    ///
    /// The service's existing process mode remains the compatibility mode and
    /// the only delegated mode. Mixed ceilings require the explicit configured
    /// constructor and are never inferred from a caller request.
    ///
    /// 受け付けた接続を認証した後で信頼済みセッションを
    /// 紐付けられるサービスアダプター向けに、ランタイムを構築する。
    ///
    /// サービスの既存のプロセスモードを互換モードとし、委譲できるモードも
    /// これだけとする。複数の権限上限を扱う場合は設定を明示する
    /// コンストラクターを使い、呼び出し元の要求から上限を推定しない。
    pub fn try_create_service_for_host(
        options: DriverHostOptions,
    ) -> Result<Arc<Self>, DriverError> {
        let mode =
            cua_driver_core::authorization::configured_permission_mode().map_err(|error| {
                DriverError::Configuration {
                    reason: format!("authorization configuration is invalid: {error}"),
                }
            })?;
        let manifest = cua_driver_core::session_manifest::configured_capability_manifest()
            .map_err(|error| DriverError::Configuration { reason: error })?
            .cloned()
            .map(Arc::new);
        let ceiling =
            cua_driver_core::session_authorization::SessionModeCeiling::for_trusted_sessions(
                [mode],
                mode == cua_driver_core::authorization::PermissionMode::Unrestricted,
                std::time::Duration::ZERO,
                std::time::Duration::ZERO,
            )
            .map_err(|reason| DriverError::Configuration { reason })?;
        Ok(Arc::new(Self {
            backend: DriverBackend::Embedded(Arc::new(NativeAbiDriver::create_for_host(
                RuntimeOptions {
                    cursor: options.cursor,
                    host_owns_permission_ux: options.host_owns_permission_ux,
                    host_bundle_id: options.host_bundle_id,
                    compatibility_mode: options.claude_code_compatibility,
                    prepare_desktop_environment: options.prepare_desktop_environment,
                    register_host_tools: options.register_host_tools,
                    authorization_ceiling: Some(ceiling),
                    compatibility_authorization: Some((mode, manifest)),
                    authorization_host: authorization_host::SdkDriverAuthorizationHost::adapt(
                        options.authorization_host,
                    ),
                    activity_observer: options.activity_observer,
                },
            )?)),
            client_kind: DaemonClientKind::Unknown,
        }))
    }

    /// Construct an explicitly authorized runtime with native host facilities
    /// such as the cursor overlay. Directly supervised private workers use
    /// this Rust-only entry point; generated-language callers cannot inject
    /// host callbacks.
    ///
    /// カーソルオーバーレイなどのホストのネイティブ機能を使い、
    /// 認可を明示したランタイムを作成する。親が直接監督する
    /// 非公開ワーカーはこの Rust 専用の入口を使う。各言語の
    /// 生成 API からホストのコールバックを注入することはできない。
    pub fn try_create_configured_for_host(
        options: ConfiguredDriverOptions,
        host: DriverHostOptions,
    ) -> Result<Arc<Self>, DriverError> {
        let allowed_modes = options
            .authorization
            .allowed_modes
            .iter()
            .map(|mode| mode.as_str())
            .collect::<Vec<_>>();
        let native_options = serde_json::json!({
            "claude_code_compatibility": options.claude_code_compatibility,
            "authorization": {
                "allowed_modes": allowed_modes,
                "compatibility_mode": options.authorization.compatibility_mode.as_str(),
                "compatibility_capability_manifest_path": options.authorization.compatibility_capability_manifest_path,
                "compatibility_bounded_manifest_path": options.authorization.compatibility_bounded_manifest_path,
                "unrestricted_acknowledged": options.authorization.unrestricted_acknowledged,
                "max_session_ttl_seconds": options.authorization.max_session_ttl_seconds,
                "max_idle_ttl_seconds": options.authorization.max_idle_ttl_seconds,
            }
        });
        Ok(Arc::new(Self {
            backend: DriverBackend::Embedded(Arc::new(
                NativeAbiDriver::create_configured_for_host(
                    native_options,
                    host.cursor,
                    host.host_owns_permission_ux,
                    host.host_bundle_id,
                    host.prepare_desktop_environment,
                    host.register_host_tools,
                    authorization_host::SdkDriverAuthorizationHost::adapt(host.authorization_host),
                    host.activity_observer,
                )?,
            )),
            client_kind: DaemonClientKind::Unknown,
        }))
    }
}

/// Generated-language host factory for a session-bound action surface.
///
/// This remains a separate top-level capability instead of adding a required
/// method to the released `CuaDriverProtocol` / `CuaDriverLike` structural
/// interfaces.
///
/// セッションに紐付けた操作 API を生成する、言語バインディング向けのホストファクトリー。
///
/// リリース済みの構造的インターフェイス `CuaDriverProtocol`
/// と `CuaDriverLike` に必須メソッドを追加せず、
/// 独立したトップレベルの機能として提供する。
#[uniffi::export]
pub fn create_trusted_session(
    driver: Arc<CuaDriver>,
    options: TrustedSessionOptions,
) -> Result<Arc<CuaDriverSession>, DriverError> {
    driver.create_trusted_session(options)
}

// 【補足】create_trusted_session はブロッキング処理（子プロセスやソケットとの同期通信）を含むため、
// spawn_blocking で tokio のブロッキング用スレッドプールに逃がしてから await する。
// 非同期ランタイムのワーカースレッドを塞がないための定石。
#[uniffi::export(async_runtime = "tokio")]
pub async fn create_trusted_session_async(
    driver: Arc<CuaDriver>,
    options: TrustedSessionOptions,
) -> Result<Arc<CuaDriverSession>, DriverError> {
    tokio::task::spawn_blocking(move || driver.create_trusted_session(options))
        .await
        .map_err(|error| DriverError::Protocol {
            reason: format!("join trusted session creation: {error}"),
        })?
}

#[uniffi::export(async_runtime = "tokio")]
impl CuaDriver {
    pub async fn metadata(&self) -> Result<DriverMetadata, DriverError> {
        match &self.backend {
            DriverBackend::Embedded(runtime) => runtime.metadata(),
            DriverBackend::PrivateWorker(worker) => worker.metadata().await,
            DriverBackend::Remote(remote) => remote.metadata().await,
            DriverBackend::Daemon(daemon) => {
                let metadata = daemon.compatible_metadata().await?;
                Ok(DriverMetadata {
                    driver_version: metadata.driver_version,
                    contract_version: metadata.contract_version,
                    tools_list_schema_version: metadata.tools_list_schema_version,
                    capability_version: metadata.capability_version,
                    mcp_protocol_version: metadata.mcp_protocol_version,
                    pid: metadata.pid,
                    embedded: metadata.embedded,
                    host_bundle_id: metadata.host_bundle_id,
                })
            }
        }
    }

    /// Generic protocol-adapter surface. Ordinary applications should prefer
    /// typed methods; MCP and other open-ended adapters use this method so they
    /// remain downstream of the same public SDK runtime.
    ///
    /// プロトコルアダプター用の汎用 API。通常のアプリケーションに
    /// は型付きメソッドを推奨する。MCP など自由形式のアダプターは
    /// このメソッドを使い、共通の公開 SDK ランタイムを経由する。
    pub async fn call_tool(
        &self,
        name: String,
        arguments_json: String,
    ) -> Result<ToolResult, DriverError> {
        let mut arguments = parse_arguments(&name, &arguments_json)?;
        cua_driver_core::tool_args::sanitize_reserved_args(&mut arguments);
        self.invoke(&name, arguments).await
    }

    // 【補足】Daemon 分岐の手順（他の Daemon 系メソッドも同じ流れ）:
    //   1. compatible_metadata() でデーモンのバージョン互換性を毎回確認
    //   2. DaemonRequest（method="list"）を組み立てる
    //   3. send_request は同期 I/O なので spawn_blocking で実行
    //   4. JoinError は Protocol、ソケットエラーは Transport エラーに変換
    /// Canonical tool inventory for MCP and other protocol adapters.
    ///
    /// MCP などのプロトコルアダプターに提供する正規のツール一覧。
    pub async fn list_tools_json(&self) -> Result<String, DriverError> {
        let result = match &self.backend {
            DriverBackend::Embedded(runtime) => runtime.tools_list()?,
            DriverBackend::PrivateWorker(worker) => worker.list_tools().await?,
            DriverBackend::Remote(remote) => remote.list_tools().await?,
            DriverBackend::Daemon(daemon) => {
                daemon.compatible_metadata().await?;
                let socket_path = daemon.socket_path.clone();
                let request_path = socket_path.clone();
                let request = DaemonRequest {
                    method: "list".into(),
                    name: None,
                    args: None,
                    session_id: Some(daemon.transport_session.clone()),
                    observation_origin: Some(ToolObservationOrigin::Direct),
                    client_kind: Some(self.client_kind),
                };
                let response =
                    tokio::task::spawn_blocking(move || send_request(&request_path, &request))
                        .await
                        .map_err(|error| DriverError::Protocol {
                            reason: format!("list task failed: {error}"),
                        })?
                        .map_err(|error| DriverError::Transport {
                            socket_path,
                            reason: error.to_string(),
                        })?;
                if !response.ok {
                    return Err(DriverError::Protocol {
                        reason: response
                            .error
                            .unwrap_or_else(|| "list request failed".into()),
                    });
                }
                response.result.unwrap_or(Value::Null)
            }
        };
        serde_json::to_string(&result).map_err(|error| DriverError::Protocol {
            reason: error.to_string(),
        })
    }

    /// Content-free lifecycle summaries for the trusted host's runtime or
    /// host-lease namespace. This is deliberately separate from the
    /// agent-facing `list_sessions` tool, whose view is transport scoped.
    ///
    /// 信頼済みホストのランタイムまたはホストリースの名前空間について、
    /// 操作内容を含まないライフサイクルの概要を返す。通信路ごとに表示範囲を
    /// 限定するエージェント向けの `list_sessions` とは別に提供する。
    pub async fn list_host_sessions_json(&self) -> Result<String, DriverError> {
        let result = match &self.backend {
            DriverBackend::Embedded(runtime) => {
                let prefix = format!("__cua_runtime_{}:", runtime.runtime_scope_key());
                host_sessions_json_for_prefix(&prefix)
            }
            DriverBackend::PrivateWorker(worker) => worker.list_host_sessions().await?,
            DriverBackend::Remote(remote) => remote.list_host_sessions().await?,
            DriverBackend::Daemon(daemon) => {
                daemon.compatible_metadata().await?;
                let socket_path = daemon.socket_path.clone();
                let request_path = socket_path.clone();
                let request = DaemonRequest {
                    method: "sessions_list".into(),
                    name: None,
                    args: None,
                    session_id: None,
                    observation_origin: Some(ToolObservationOrigin::Direct),
                    client_kind: Some(self.client_kind),
                };
                let response =
                    tokio::task::spawn_blocking(move || send_request(&request_path, &request))
                        .await
                        .map_err(|error| DriverError::Protocol {
                            reason: format!("host session listing task failed: {error}"),
                        })?
                        .map_err(|error| DriverError::Transport {
                            socket_path,
                            reason: error.to_string(),
                        })?;
                if !response.ok {
                    return Err(DriverError::Protocol {
                        reason: response
                            .error
                            .unwrap_or_else(|| "host session listing failed".into()),
                    });
                }
                response.result.unwrap_or(Value::Null)
            }
        };
        serde_json::to_string(&result).map_err(|error| DriverError::Protocol {
            reason: error.to_string(),
        })
    }

    // 【補足】以下のセッション系メソッドは invoke_typed でツールを呼び、typed_success で
    // structuredContent を各出力型（StartSessionOutput 等）へデシリアライズして返す。
    pub async fn start_session(
        &self,
        input: StartSessionInput,
    ) -> Result<StartSessionOutput, DriverError> {
        self.invoke_typed(StartSessionInput::TOOL_NAME, input)
            .await?
            .typed_success(StartSessionInput::TOOL_NAME)
    }

    pub async fn escalate_session(
        &self,
        input: EscalateSessionInput,
    ) -> Result<SessionStateOutput, DriverError> {
        self.invoke_typed(EscalateSessionInput::TOOL_NAME, input)
            .await?
            .typed_success(EscalateSessionInput::TOOL_NAME)
    }

    pub async fn get_session_state(
        &self,
        input: GetSessionStateInput,
    ) -> Result<SessionStateOutput, DriverError> {
        self.invoke_typed(GetSessionStateInput::TOOL_NAME, input)
            .await?
            .typed_success(GetSessionStateInput::TOOL_NAME)
    }

    pub async fn get_session(&self, input: GetSessionInput) -> Result<SessionOutput, DriverError> {
        self.invoke_typed(GetSessionInput::TOOL_NAME, input)
            .await?
            .typed_success(GetSessionInput::TOOL_NAME)
    }

    pub async fn list_sessions(
        &self,
        input: ListSessionsInput,
    ) -> Result<ListSessionsOutput, DriverError> {
        self.invoke_typed(ListSessionsInput::TOOL_NAME, input)
            .await?
            .typed_success(ListSessionsInput::TOOL_NAME)
    }

    pub async fn end_session(
        &self,
        input: EndSessionInput,
    ) -> Result<EndSessionOutput, DriverError> {
        self.invoke_typed(EndSessionInput::TOOL_NAME, input)
            .await?
            .typed_success(EndSessionInput::TOOL_NAME)
    }

    /// Stop accepting new embedded operations. Repeated calls are harmless;
    /// daemon compatibility clients do not own the daemon and therefore no-op.
    ///
    /// 埋め込みランタイムで新しい操作の受付を止める。何度呼んでも問題はない。
    /// 互換デーモンクライアントはデーモンの所有者ではないため、この呼び出しでは何もしない。
    pub async fn shutdown(&self) -> Result<(), DriverError> {
        match &self.backend {
            DriverBackend::Embedded(runtime) => runtime.shutdown().await?,
            DriverBackend::PrivateWorker(worker) => worker.shutdown().await?,
            DriverBackend::Remote(remote) => remote.shutdown().await?,
            DriverBackend::Daemon(_) => {}
        }
        Ok(())
    }
}

// 【補足】ここで CuaDriver と CuaDriverSession のデスクトップ操作メソッド（click、type_text 等 35 個）が生成される。
desktop_tool_methods!(define_desktop_tool_methods);
desktop_tool_methods!(define_session_desktop_tool_methods);

#[uniffi::export(async_runtime = "tokio")]
impl CuaDriverSession {
    pub async fn close_async(&self) {
        self.backend.close_async().await;
    }

    pub async fn call_tool(
        &self,
        name: String,
        arguments_json: String,
    ) -> Result<ToolResult, DriverError> {
        let arguments = parse_arguments(&name, &arguments_json)?;
        self.invoke(&name, arguments).await
    }

    pub async fn start_session(
        &self,
        input: StartSessionInput,
    ) -> Result<StartSessionOutput, DriverError> {
        self.invoke_typed(StartSessionInput::TOOL_NAME, input)
            .await?
            .typed_success(StartSessionInput::TOOL_NAME)
    }

    pub async fn escalate_session(
        &self,
        input: EscalateSessionInput,
    ) -> Result<SessionStateOutput, DriverError> {
        self.invoke_typed(EscalateSessionInput::TOOL_NAME, input)
            .await?
            .typed_success(EscalateSessionInput::TOOL_NAME)
    }

    pub async fn get_session_state(
        &self,
        input: GetSessionStateInput,
    ) -> Result<SessionStateOutput, DriverError> {
        self.invoke_typed(GetSessionStateInput::TOOL_NAME, input)
            .await?
            .typed_success(GetSessionStateInput::TOOL_NAME)
    }

    pub async fn get_session(&self, input: GetSessionInput) -> Result<SessionOutput, DriverError> {
        self.invoke_typed(GetSessionInput::TOOL_NAME, input)
            .await?
            .typed_success(GetSessionInput::TOOL_NAME)
    }

    pub async fn list_sessions(
        &self,
        input: ListSessionsInput,
    ) -> Result<ListSessionsOutput, DriverError> {
        self.invoke_typed(ListSessionsInput::TOOL_NAME, input)
            .await?
            .typed_success(ListSessionsInput::TOOL_NAME)
    }

    // 【補足】セッション版 end_session は、ネイティブ側の処理がまだ残っている間は
    // error_code "session_cleanup_pending" が返るため、100ms 間隔で再試行して完了を待つ。
    // 完了（成功・または別のエラー）したらバックエンドを閉じて結果を返す。
    pub async fn end_session(
        &self,
        input: EndSessionInput,
    ) -> Result<EndSessionOutput, DriverError> {
        let result = loop {
            let result = self
                .invoke_typed(EndSessionInput::TOOL_NAME, input.clone())
                .await?
                .typed_success(EndSessionInput::TOOL_NAME);
            if !matches!(&result, Err(DriverError::Tool { error_code, .. }) if error_code == "session_cleanup_pending")
            {
                break result;
            }
            // Keep the bound handle alive until the in-flight native tail finishes.
            // 実行中のネイティブ処理が最後まで完了するまで、紐付け済みのハンドルを保持する。
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        };
        self.backend.close_async().await;
        result
    }
}

#[uniffi::export]
impl CuaDriverSession {
    /// Revoke the session-bound authority and release its native handle.
    ///
    /// This operation is idempotent. Dropping the object performs the same
    /// cleanup, but trusted hosts should call it at their lifecycle boundary.
    ///
    /// セッションに紐付けた権限を取り消し、ネイティブハンドルを解放する。
    ///
    /// この操作は冪等である。オブジェクトの破棄でも同じ後処理が走るが、
    /// 信頼済みのホストはライフサイクルの終了時に明示的に呼び出す。
    pub fn close(&self) {
        self.backend.close();
    }
}

impl CuaDriverSession {
    async fn invoke_typed<T: Serialize>(
        &self,
        name: &str,
        input: T,
    ) -> Result<ToolResult, DriverError> {
        let arguments =
            serde_json::to_value(input).map_err(|error| DriverError::InvalidArguments {
                tool: name.into(),
                reason: error.to_string(),
            })?;
        self.invoke(name, arguments).await
    }

    // 【補足】セッション経由のツール呼び出しの共通処理。引数が JSON オブジェクトか検査し、
    // バックエンドに応じて呼び先を切り替え、閉じ済みなら Shutdown を返す。最後に normalize_result で正規化する。
    async fn invoke(&self, name: &str, arguments: Value) -> Result<ToolResult, DriverError> {
        if !arguments.is_object() {
            return Err(DriverError::InvalidArguments {
                tool: name.into(),
                reason: "arguments must be a JSON object".into(),
            });
        }
        let raw = match &self.backend {
            SessionBackend::Embedded(runtime) => runtime.invoke(name, arguments).await?,
            SessionBackend::PrivateWorker {
                client,
                session_handle,
                closed,
            } => {
                if closed.load(std::sync::atomic::Ordering::Acquire) {
                    return Err(DriverError::Shutdown);
                }
                client
                    .invoke(name, arguments, Some(session_handle.clone()))
                    .await?
            }
            SessionBackend::Service { client, closed } => {
                if closed.load(std::sync::atomic::Ordering::Acquire) {
                    return Err(DriverError::Shutdown);
                }
                client.invoke(name, arguments).await?
            }
            SessionBackend::Remote(session) => session.invoke(name, arguments).await?,
        };
        normalize_result(name, raw)
    }
}

impl CuaDriver {
    // 【補足】call_tool との違い: call_tool は呼び出し元が渡した予約引数（"_" で始まる
    // _session_id 等）を必ず除去する。こちらは MCP サーバー等の信頼済みアダプターが付けた予約引数を
    // Embedded ランタイムへそのまま渡す。それ以外のバックエンドでは（PrivateWorker を除き）除去する。
    /// Rust-only ingress for a trusted protocol adapter that already removed
    /// caller-supplied reserved arguments before adding its own transport
    /// evidence. Public SDK callers must use [`Self::call_tool`].
    ///
    /// 呼び出し元が渡した予約済み引数を取り除いた後に、通信路を検証した
    /// 情報を独自に付加する信頼済みアダプター向けの Rust 専用入口。
    /// 公開 SDK の呼び出し元は [`Self::call_tool`] を使う。
    #[doc(hidden)]
    pub async fn call_tool_from_trusted_adapter(
        &self,
        name: &str,
        mut arguments: Value,
    ) -> Result<ToolResult, DriverError> {
        if !arguments.is_object() {
            return Err(DriverError::InvalidArguments {
                tool: name.into(),
                reason: "arguments must be a JSON object".into(),
            });
        }
        if let DriverBackend::Embedded(runtime) = &self.backend {
            let raw = runtime.invoke_from_trusted_adapter(name, arguments).await?;
            return normalize_result(name, raw);
        }

        // Trust evidence is local to the adapter/runtime boundary. A private
        // worker re-establishes it in the child; remote and daemon transports
        // derive their own evidence from their authenticated connection and
        // must never receive underscore-prefixed claims from this process.
        // 信頼の根拠となる情報は、アダプターとランタイムの境界内で
        // 扱う。非公開ワーカーでは子プロセスが改めて確立する。
        // リモートとデーモンの通信では、それぞれの認証済み接続から導く。
        // このプロセスから下線で始まる権限情報を渡してはならない。
        if !matches!(&self.backend, DriverBackend::PrivateWorker(_)) {
            cua_driver_core::tool_args::sanitize_reserved_args(&mut arguments);
        }
        self.invoke(name, arguments).await
    }

    async fn invoke_typed<T: Serialize>(
        &self,
        name: &str,
        input: T,
    ) -> Result<ToolResult, DriverError> {
        let arguments =
            serde_json::to_value(input).map_err(|error| DriverError::InvalidArguments {
                tool: name.into(),
                reason: error.to_string(),
            })?;
        self.invoke(name, arguments).await
    }

    // 【補足】CuaDriver の全ツール呼び出しが最終的に通る共通処理（call_tool・型付きメソッド共通）。
    // バックエンドごとに raw（MCP 形式の結果 JSON）を得て、normalize_result で ToolResult に変換する。
    // Daemon の場合、デーモンが ok=false を返したら exit_code を error_code として Tool エラーにする。
    async fn invoke(&self, name: &str, arguments: Value) -> Result<ToolResult, DriverError> {
        if !arguments.is_object() {
            return Err(DriverError::InvalidArguments {
                tool: name.into(),
                reason: "arguments must be a JSON object".into(),
            });
        }
        let raw = match &self.backend {
            DriverBackend::Embedded(runtime) => runtime.invoke(name, arguments).await?,
            DriverBackend::PrivateWorker(worker) => worker.invoke(name, arguments, None).await?,
            DriverBackend::Remote(remote) => remote.invoke(name, arguments).await?,
            DriverBackend::Daemon(daemon) => {
                daemon.compatible_metadata().await?;
                let socket_path = daemon.socket_path.clone();
                let request_path = socket_path.clone();
                let request = DaemonRequest {
                    method: "call".into(),
                    name: Some(name.into()),
                    args: Some(arguments),
                    session_id: Some(daemon.transport_session.clone()),
                    observation_origin: Some(ToolObservationOrigin::Direct),
                    client_kind: Some(self.client_kind),
                };
                let response =
                    tokio::task::spawn_blocking(move || send_request(&request_path, &request))
                        .await
                        .map_err(|error| DriverError::Protocol {
                            reason: format!("{name} transport task failed: {error}"),
                        })?
                        .map_err(|error| DriverError::Transport {
                            socket_path,
                            reason: error.to_string(),
                        })?;
                if !response.ok {
                    return Err(DriverError::Tool {
                        tool: name.into(),
                        message: response
                            .error
                            .unwrap_or_else(|| "daemon rejected the request".into()),
                        error_code: response
                            .exit_code
                            .map(|code| code.to_string())
                            .unwrap_or_default(),
                    });
                }
                response.result.ok_or_else(|| DriverError::Protocol {
                    reason: format!("{name} response omitted result"),
                })?
            }
        };
        normalize_result(name, raw)
    }
}

impl ToolResult {
    /// Typed action facts when this result came from an action tool.
    ///
    /// 操作用ツールが返した結果であれば、その操作で確定した事実を型付きで返す。
    pub fn action(&self) -> Option<&ActionResult> {
        self.action.as_ref()
    }

    /// Typed tri-state postcondition result when this result came from
    /// `verify_state`.
    ///
    /// `verify_state` が返した結果であれば、
    /// 三値で表した事後条件の判定を型付きで返す。
    pub fn verification(&self) -> Option<&VerifyStateOutput> {
        self.verification.as_ref()
    }

    // 【補足】ジェネリクス T: DeserializeOwned は「JSON から T を復元できる型」という制約（Java の <T extends ...> に相当）。
    // エラー結果なら Tool エラー、structuredContent がなければ Protocol エラーにする。
    fn typed_success<T: serde::de::DeserializeOwned>(self, tool: &str) -> Result<T, DriverError> {
        if self.is_error {
            return Err(DriverError::Tool {
                tool: tool.into(),
                message: self.text,
                error_code: self.error_code.unwrap_or_default(),
            });
        }
        let structured = self.structured_json.ok_or_else(|| DriverError::Protocol {
            reason: format!("{tool} response omitted structuredContent"),
        })?;
        serde_json::from_str(&structured).map_err(|error| DriverError::Protocol {
            reason: format!("{tool} returned an invalid typed result: {error}"),
        })
    }
}

fn parse_arguments(tool: &str, arguments_json: &str) -> Result<Value, DriverError> {
    let value: Value =
        serde_json::from_str(arguments_json).map_err(|error| DriverError::InvalidArguments {
            tool: tool.into(),
            reason: error.to_string(),
        })?;
    if !value.is_object() {
        return Err(DriverError::InvalidArguments {
            tool: tool.into(),
            reason: "arguments must be a JSON object".into(),
        });
    }
    Ok(value)
}

// 【補足】MCP 形式のツール結果 JSON（{content:[...], structuredContent:{...}, isError}）を ToolResult に変換する。手順:
//   1. content 配列から text と image を取り出す
//   2. structuredContent の code（または refusal.code）を error_code にする
//   3. computer_use=1 の汎用アプリ操作応答なら AppActionOutput として検証のみ行う（action は付けない）
//   4. 操作系ツール（is_action_tool）で成功なら、structuredContent を ActionResult として必ず検証する。
//      欠落・旧形式・証拠のない confirmed は Protocol エラー（fail closed: 疑わしければ失敗扱い）
//   5. verify_state なら VerifyStateOutput として解釈する
//   6. degraded フラグを読み取り、ToolResult を組み立てる
// 「操作が成功した」と誤って報告しないことが最重要なので、検証は厳しめにしている。
fn normalize_result(tool: &str, raw: Value) -> Result<ToolResult, DriverError> {
    let object = raw.as_object().ok_or_else(|| DriverError::Protocol {
        reason: "tool result must be a JSON object".into(),
    })?;
    let mut text_parts = Vec::new();
    let mut images = Vec::new();
    if let Some(content) = object.get("content").and_then(Value::as_array) {
        for item in content.iter().filter_map(Value::as_object) {
            match item.get("type").and_then(Value::as_str) {
                Some("text") => {
                    if let Some(text) = item.get("text").and_then(Value::as_str) {
                        text_parts.push(text.to_owned());
                    }
                }
                Some("image") => {
                    if let (Some(mime_type), Some(data_base64)) = (
                        item.get("mimeType").and_then(Value::as_str),
                        item.get("data").and_then(Value::as_str),
                    ) {
                        images.push(ImageContent {
                            mime_type: mime_type.into(),
                            data_base64: data_base64.into(),
                        });
                    }
                }
                _ => {}
            }
        }
    }

    let structured = object
        .get("structuredContent")
        .filter(|value| value.is_object());
    let error_code = structured.and_then(|value| {
        value
            .get("code")
            .and_then(Value::as_str)
            .or_else(|| value.get("refusal")?.get("code")?.as_str())
            .map(str::to_owned)
    });
    let is_error = object
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let app_action =
        structured.is_some_and(|value| value.get("computer_use") == Some(&serde_json::json!(1)));
    if !is_error && app_action {
        serde_json::from_value::<cua_driver_contract::computer_use::AppActionOutput>(
            structured.unwrap().clone(),
        )
        .and_then(|value| value.validate().map_err(serde::de::Error::custom))
        .map_err(|error| DriverError::Protocol {
            reason: format!("{tool} returned an invalid Computer Use acknowledgement: {error}"),
        })?;
    }
    let action = if !is_error && !app_action && cua_driver_core::action_record::is_action_tool(tool)
    {
        let structured = structured.ok_or_else(|| DriverError::Protocol {
            reason: format!("{tool} response omitted ActionResult"),
        })?;
        let action =
            serde_json::from_value::<ActionResult>(structured.clone()).map_err(|error| {
                DriverError::Protocol {
                    reason: format!("{tool} returned an invalid ActionResult: {error}"),
                }
            })?;
        action
            .validate_invariants()
            .map_err(|error| DriverError::Protocol {
                reason: format!("{tool} returned an invalid ActionResult: {error}"),
            })?;
        Some(action)
    } else {
        None
    };
    let verification = if !is_error && tool == VerifyStateInput::TOOL_NAME {
        let structured = structured.ok_or_else(|| DriverError::Protocol {
            reason: "verify_state response omitted VerifyStateOutput".into(),
        })?;
        Some(
            serde_json::from_value::<VerifyStateOutput>(structured.clone()).map_err(|error| {
                DriverError::Protocol {
                    reason: format!("verify_state returned an invalid VerifyStateOutput: {error}"),
                }
            })?,
        )
    } else {
        None
    };
    let degraded = structured
        .and_then(|value| value.get("degraded"))
        .and_then(Value::as_bool)
        .unwrap_or(false);

    Ok(ToolResult {
        text: text_parts.join("\n"),
        images,
        structured_json: structured.map(Value::to_string),
        is_error,
        error_code,
        action,
        verification,
        degraded,
        raw_json: raw.to_string(),
    })
}

// 【補足】UniFFI のバインディング生成に必要な土台コード（FFI 関数群）をこのクレートに生成するマクロ。
uniffi::setup_scaffolding!("cua_driver_sdk");

// 【補足】ここから単体テスト。#[cfg(test)] によりテストビルド時だけコンパイルされる。
// 多くのテストは TEST_RUNTIME_LOCK で直列化している（プロセス全体で共有されるランタイム/セッション状態を
// テスト間で干渉させないため【推測】）。
// serve_once は Unix ドメインソケットで偽デーモンを立てるヘルパー、Fake*/Uncertain*/... RemoteChannel は
// remote.rs の DriverEnvelopeChannel を実装したテスト用の偽通信路。
#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::io::{BufRead, BufReader, Write};
    #[cfg(unix)]
    use std::os::unix::net::UnixListener;

    // 【補足】connect(None) の既定ソケットが qwen 用の名前空間（qwen-cua-driver）になることを確認する。
    #[test]
    fn default_daemon_connection_uses_the_qwen_namespace() {
        let driver = CuaDriver::connect(None).unwrap();
        assert_eq!(
            driver.socket_path(),
            socket_path_for_namespace("qwen-cua-driver")
        );
    }

    // 【補足】契約 manifest に載っている全ツールに型付き SDK メソッドがあるか検査する（マクロ一覧の追加漏れ検出）。
    #[test]
    fn exported_typed_methods_cover_every_published_contract() {
        let expected = cua_driver_contract::manifest()
            .tools
            .into_iter()
            .map(|tool| tool.name)
            .collect::<std::collections::BTreeSet<_>>();
        let exported = EXPORTED_TOOL_NAMES
            .iter()
            .map(|name| (*name).to_owned())
            .collect::<std::collections::BTreeSet<_>>();
        let missing = expected.difference(&exported).cloned().collect::<Vec<_>>();
        assert!(
            missing.is_empty(),
            "typed SDK methods missing for {missing:?}"
        );
    }

    // 【補足】偽デーモン: 1 回目の接続で metadata 要求に現行メタデータを返し（互換性チェックを通す）、
    // 2 回目の接続で受け取った要求を記録して指定の response を返す。スレッドの戻り値で要求内容を検証できる。
    #[cfg(unix)]
    fn serve_once(response: Value) -> (tempfile::TempDir, String, std::thread::JoinHandle<Value>) {
        let directory = tempfile::tempdir().unwrap();
        let socket = directory.path().join("driver.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        let handle = std::thread::spawn(move || {
            let (metadata_stream, _) = listener.accept().unwrap();
            let mut metadata_line = String::new();
            BufReader::new(metadata_stream.try_clone().unwrap())
                .read_line(&mut metadata_line)
                .unwrap();
            let metadata_request: Value = serde_json::from_str(&metadata_line).unwrap();
            assert_eq!(metadata_request["method"], "metadata");
            let metadata_response = serde_json::json!({
                "ok": true,
                "result": cua_driver_core::daemon::current_daemon_metadata()
            });
            let mut metadata_writer = metadata_stream;
            writeln!(metadata_writer, "{}", metadata_response).unwrap();

            let (stream, _) = listener.accept().unwrap();
            let mut line = String::new();
            BufReader::new(stream.try_clone().unwrap())
                .read_line(&mut line)
                .unwrap();
            let request: Value = serde_json::from_str(&line).unwrap();
            let mut writer = stream;
            writeln!(writer, "{}", response).unwrap();
            request
        });
        (directory, socket.to_string_lossy().into_owned(), handle)
    }

    // 【補足】Standard モードのみ許可、TTL 60 秒・アイドル 30 秒の設定済みドライバーを作るテスト用ヘルパー。
    fn configured_standard_driver() -> Arc<CuaDriver> {
        CuaDriver::create_configured(ConfiguredDriverOptions {
            claude_code_compatibility: false,
            authorization: RuntimeAuthorizationOptions {
                allowed_modes: vec![SessionPermissionMode::Standard],
                compatibility_mode: SessionPermissionMode::Standard,
                compatibility_capability_manifest_path: None,
                compatibility_bounded_manifest_path: None,
                unrestricted_acknowledged: false,
                max_session_ttl_seconds: 60,
                max_idle_ttl_seconds: 30,
            },
        })
        .unwrap()
    }

    // 【補足】受け取ったアクティビティイベントを記録するだけのテスト用オブザーバー。
    #[derive(Default)]
    struct RecordingActivityObserver {
        events: std::sync::Mutex<Vec<DriverActivityEvent>>,
    }

    impl DriverActivityObserver for RecordingActivityObserver {
        fn on_activity(&self, event: DriverActivityEvent) {
            self.events.lock().unwrap().push(event);
        }
    }

    // 【補足】オブザーバーには認可済み操作の種別・ツール名・リスク区分だけが届き、
    // セッション名などの内容が含まれないことを検証する（ホストへの情報漏えい防止）。
    #[tokio::test]
    async fn activity_observer_receives_only_content_free_authorization_metadata() {
        let _runtime_test = crate::runtime::TEST_RUNTIME_LOCK.lock().unwrap();
        let observer = Arc::new(RecordingActivityObserver::default());
        let driver = CuaDriver::create_configured_with_activity_observer(
            ConfiguredDriverOptions {
                claude_code_compatibility: false,
                authorization: RuntimeAuthorizationOptions {
                    allowed_modes: vec![SessionPermissionMode::Standard],
                    compatibility_mode: SessionPermissionMode::Standard,
                    compatibility_capability_manifest_path: None,
                    compatibility_bounded_manifest_path: None,
                    unrestricted_acknowledged: false,
                    max_session_ttl_seconds: 60,
                    max_idle_ttl_seconds: 30,
                },
            },
            observer.clone(),
        )
        .unwrap();

        driver
            .call_tool("health_report".into(), "{}".into())
            .await
            .unwrap();

        let events = observer.events.lock().unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, DriverActivityKind::AuthorizedAction);
        assert_eq!(events[0].tool_name, "health_report");
        assert_eq!(events[0].risk_class, "r0");
        assert!(events[0].public_session.is_none());
        assert!(events[0].refusal_code.is_none());
    }

    #[cfg(target_os = "macos")]
    fn configured_unrestricted_driver() -> Arc<CuaDriver> {
        CuaDriver::create_configured(ConfiguredDriverOptions {
            claude_code_compatibility: false,
            authorization: RuntimeAuthorizationOptions {
                allowed_modes: vec![SessionPermissionMode::Unrestricted],
                compatibility_mode: SessionPermissionMode::Unrestricted,
                compatibility_capability_manifest_path: None,
                compatibility_bounded_manifest_path: None,
                unrestricted_acknowledged: true,
                max_session_ttl_seconds: 60,
                max_idle_ttl_seconds: 30,
            },
        })
        .unwrap()
    }

    // 【補足】SlowHostTool: 実行開始を通知した後、解放通知が来るまで待ち続けるテスト用ツール。
    // 「shutdown が実行中の呼び出しの完了を待つか」を検証するために使う。static の Notify で外部から制御する。
    struct SlowHostTool;

    static SLOW_HOST_TOOL_DEF: std::sync::OnceLock<cua_driver_core::tool::ToolDef> =
        std::sync::OnceLock::new();
    static SLOW_HOST_TOOL_STARTED: std::sync::OnceLock<tokio::sync::Notify> =
        std::sync::OnceLock::new();
    static SLOW_HOST_TOOL_RELEASE: std::sync::OnceLock<tokio::sync::Notify> =
        std::sync::OnceLock::new();

    #[async_trait::async_trait]
    impl cua_driver_core::tool::Tool for SlowHostTool {
        fn def(&self) -> &cua_driver_core::tool::ToolDef {
            SLOW_HOST_TOOL_DEF.get_or_init(|| cua_driver_core::tool::ToolDef {
                // Replace a reviewed R0 operation so the test exercises
                // lifecycle draining rather than the unknown-tool fail-closed
                // authorization path.
                // テストで審査済みの R0 操作を置き換え、不明なツールを
                // 認可せず拒否する経路ではなく、ライフサイクルの
                // 終了時に処理の完了を待つ挙動を検証する。
                name: "health_report".into(),
                description: "test-only admitted-call drain probe".into(),
                input_schema: serde_json::json!({"type": "object"}),
                read_only: true,
                destructive: false,
                idempotent: true,
                open_world: false,
            })
        }

        async fn invoke(&self, _args: Value) -> cua_driver_core::protocol::ToolResult {
            SLOW_HOST_TOOL_STARTED
                .get_or_init(tokio::sync::Notify::new)
                .notify_one();
            SLOW_HOST_TOOL_RELEASE
                .get_or_init(tokio::sync::Notify::new)
                .notified()
                .await;
            cua_driver_core::protocol::ToolResult::text("drained")
        }
    }

    fn register_slow_host_tool(registry: &mut cua_driver_core::tool::ToolRegistry) {
        registry.register(Box::new(SlowHostTool));
    }

    // 【補足】inspect_host_tools はランタイムを作らずにツール一覧を返すので、その後に create() しても
    // RuntimeAlreadyExists にならないことを確認する。
    #[cfg(not(target_os = "windows"))]
    #[tokio::test]
    async fn host_tool_inspection_does_not_acquire_runtime_ownership() {
        let _runtime_test = crate::runtime::TEST_RUNTIME_LOCK.lock().unwrap();
        let inventory = CuaDriver::inspect_host_tools(DriverHostOptions {
            cursor: cursor_overlay::CursorConfig {
                enabled: false,
                ..cursor_overlay::CursorConfig::default()
            },
            host_owns_permission_ux: false,
            host_bundle_id: None,
            claude_code_compatibility: false,
            prepare_desktop_environment: false,
            register_host_tools: None,
            authorization_host: None,
            activity_observer: None,
        });
        assert!(inventory["tools"]
            .as_array()
            .is_some_and(|tools| tools.iter().any(|tool| tool["name"] == "click")));

        let driver = CuaDriver::create(None).unwrap();
        driver.shutdown().await.unwrap();
    }

    // 【補足】Embedded ランタイムがソケットなし・同一 PID で動き、computer_use のツールを全て公開し
    // （録画やブラウザ系は非公開）、shutdown を 2 回呼んでも問題なく、以後は Shutdown エラーになることを検証する。
    #[tokio::test]
    async fn embedded_runtime_owns_tools_without_daemon_ipc_and_shuts_down_idempotently() {
        let _runtime_test = crate::runtime::TEST_RUNTIME_LOCK.lock().unwrap();
        let driver = CuaDriver::create(None).unwrap();
        assert_eq!(driver.execution_mode(), DriverExecutionMode::Embedded);
        assert!(driver.socket_path().is_empty());
        assert!(driver.is_available());

        let metadata = driver.metadata().await.unwrap();
        assert!(metadata.embedded);
        assert_eq!(metadata.pid, std::process::id());
        let listed: Value = serde_json::from_str(&driver.list_tools_json().await.unwrap()).unwrap();
        let names = listed["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|tool| tool["name"].as_str())
            .collect::<std::collections::BTreeSet<_>>();
        for spec in cua_driver_contract::computer_use::tools() {
            assert!(names.contains(spec.name), "missing {}", spec.name);
        }
        assert!(!names.contains("start_recording"));
        assert!(!names.contains("get_browser_state"));

        driver.shutdown().await.unwrap();
        driver.shutdown().await.unwrap();
        assert!(!driver.is_available());
        assert!(matches!(
            driver.list_tools_json().await,
            Err(DriverError::Shutdown)
        ));
    }

    // 【補足】list_host_sessions_json が自ランタイムのセッションを列挙し、owner_transport や runtime_id
    // といった内部識別子を露出しないことを検証する。
    #[tokio::test]
    async fn trusted_host_listing_spans_its_runtime_without_exposing_owner_keys() {
        let _runtime_test = crate::runtime::TEST_RUNTIME_LOCK.lock().unwrap();
        let driver = CuaDriver::create(None).unwrap();
        let public = format!("host-listing-{}", uuid::Uuid::new_v4());
        driver
            .start_session(StartSessionInput {
                session: Some(public.clone()),
                capture_scope: None,
                cursor_theme: None,
            })
            .await
            .unwrap();

        let listed: Value =
            serde_json::from_str(&driver.list_host_sessions_json().await.unwrap()).unwrap();
        let session = listed["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|session| {
                session["session"]
                    .as_str()
                    .is_some_and(|label| label.starts_with("host-listing-"))
            })
            .unwrap_or_else(|| {
                panic!("host-scoped listing omitted its live named session: {listed}")
            });
        assert_eq!(session["implicit"], false);
        assert!(session.get("owner_transport").is_none());
        assert!(session.get("runtime_id").is_none());

        driver
            .end_session(EndSessionInput {
                session: Some(public),
            })
            .await
            .unwrap();
        driver.shutdown().await.unwrap();
    }

    // 【補足】受付済みの呼び出しが実行中の間は shutdown が完了せず、呼び出しの完了後に終わること
    // （ドレイン）を SlowHostTool で検証する。
    #[tokio::test]
    async fn shutdown_drains_an_already_admitted_call() {
        let _runtime_test = crate::runtime::TEST_RUNTIME_LOCK.lock().unwrap();
        let driver = CuaDriver::try_create_for_host(DriverHostOptions {
            cursor: cursor_overlay::CursorConfig {
                enabled: false,
                ..cursor_overlay::CursorConfig::default()
            },
            host_owns_permission_ux: false,
            host_bundle_id: None,
            claude_code_compatibility: false,
            prepare_desktop_environment: false,
            register_host_tools: Some(register_slow_host_tool),
            authorization_host: None,
            activity_observer: None,
        })
        .unwrap();
        let action_driver = driver.clone();
        let action = tokio::spawn(async move {
            action_driver
                .call_tool("health_report".into(), "{}".into())
                .await
        });
        SLOW_HOST_TOOL_STARTED
            .get_or_init(tokio::sync::Notify::new)
            .notified()
            .await;
        let shutdown_driver = driver.clone();
        let shutdown = tokio::spawn(async move { shutdown_driver.shutdown().await });
        tokio::task::yield_now().await;
        assert!(
            !shutdown.is_finished(),
            "shutdown returned before the admitted call completed"
        );
        SLOW_HOST_TOOL_RELEASE
            .get_or_init(tokio::sync::Notify::new)
            .notify_one();
        assert_eq!(action.await.unwrap().unwrap().text, "drained");
        shutdown.await.unwrap().unwrap();
    }

    // 【補足】Windows の Session 0（サービス用の非対話セッション）ではデスクトップ操作ができないため、
    // ランタイム生成自体を拒否することを検証する（Session 0 以外の環境ではスキップ）。
    #[cfg(target_os = "windows")]
    #[test]
    fn session_zero_refuses_runtime_creation_before_platform_dispatch() {
        if platform_windows::diagnostics::current_session_id() != Some(0) {
            return;
        }
        let error = match CuaDriver::create(None) {
            Ok(_) => panic!("Session 0 unexpectedly created a desktop runtime"),
            Err(error) => error,
        };
        assert!(error.to_string().contains("Session 0"));
    }

    // 【補足】認可設定なしの create() でクリックすると、OS への操作送出前に permission_denied で拒否されることを検証する。
    #[tokio::test]
    async fn embedded_runtime_enforces_authorization_before_platform_dispatch() {
        let _runtime_test = crate::runtime::TEST_RUNTIME_LOCK.lock().unwrap();
        let driver = CuaDriver::create(None).unwrap();
        let result = driver
            .call_tool(
                "click".into(),
                serde_json::json!({
                    "pid": std::process::id(),
                    "x": 1,
                    "y": 1
                })
                .to_string(),
            )
            .await
            .unwrap();

        assert!(result.is_error);
        assert_eq!(result.error_code.as_deref(), Some("permission_denied"));
        assert!(result.text.contains("authorization process"));
        let structured: Value =
            serde_json::from_str(result.structured_json.as_deref().unwrap()).unwrap();
        assert_eq!(
            structured.pointer("/refusal/code"),
            Some(&Value::String("permission_denied".into()))
        );
    }

    // 【補足】同一プロセスの 2 つのランタイムが同じ公開ラベルのセッションを持っても互いに独立し、
    // 片方を shutdown しても他方のセッション・録画状態・GUI アクセスが維持されることを検証する。
    // CUA_REQUIRE_GUI=1 のときだけ実際の GUI 操作（list_windows）も確認する。
    #[tokio::test]
    async fn direct_runtimes_have_independent_sessions_and_shutdown() {
        let _runtime_test = crate::runtime::TEST_RUNTIME_LOCK.lock().unwrap();
        let hook_baseline = cua_driver_core::session::session_end_hook_count();
        let first = configured_standard_driver();
        let second = CuaDriver::create_configured(ConfiguredDriverOptions {
            claude_code_compatibility: false,
            authorization: RuntimeAuthorizationOptions {
                allowed_modes: vec![
                    SessionPermissionMode::Standard,
                    SessionPermissionMode::Unrestricted,
                ],
                compatibility_mode: SessionPermissionMode::Standard,
                compatibility_capability_manifest_path: None,
                compatibility_bounded_manifest_path: None,
                unrestricted_acknowledged: true,
                max_session_ttl_seconds: 60,
                max_idle_ttl_seconds: 30,
            },
        })
        .unwrap();
        let first_session = first
            .create_trusted_session(TrustedSessionOptions {
                public_session: "same-public-label".into(),
                mode: SessionPermissionMode::Standard,
                ttl_seconds: 60,
                idle_ttl_seconds: 30,
                capability_manifest_path: None,
                bounded_manifest_path: None,
            })
            .unwrap();
        let second_session = second
            .create_trusted_session(TrustedSessionOptions {
                public_session: "same-public-label".into(),
                mode: SessionPermissionMode::Unrestricted,
                ttl_seconds: 60,
                idle_ttl_seconds: 30,
                capability_manifest_path: None,
                bounded_manifest_path: None,
            })
            .unwrap();

        let first_started = first_session
            .call_tool(
                "start_session".into(),
                serde_json::json!({
                    "session": "same-public-label",
                    "capture_scope": "auto"
                })
                .to_string(),
            )
            .await
            .unwrap();
        let second_started = second_session
            .call_tool(
                "start_session".into(),
                serde_json::json!({
                    "session": "same-public-label",
                    "capture_scope": "window"
                })
                .to_string(),
            )
            .await
            .unwrap();
        assert!(first_started.text.contains("'same-public-label'"));
        assert!(second_started.text.contains("'same-public-label'"));
        assert!(!first_started.text.contains("__cua_runtime_"));
        assert!(!second_started.text.contains("__cua_runtime_"));
        assert!(
            !cua_driver_core::session::has_session_activity("same-public-label"),
            "transport-visible labels must never become process-global activity keys"
        );

        if std::env::var("CUA_REQUIRE_GUI").as_deref() == Ok("1") {
            let standard_windows = first_session
                .call_tool("list_windows".into(), "{}".into())
                .await
                .unwrap();
            assert!(
                !standard_windows.is_error,
                "promptless standard mode could not inspect the GUI: code={:?} text={}",
                standard_windows.error_code, standard_windows.text
            );

            let unrestricted_windows = second_session
                .call_tool("list_windows".into(), "{}".into())
                .await
                .unwrap();
            assert!(
                !unrestricted_windows.is_error,
                "explicitly acknowledged unrestricted runtime could not inspect the GUI: {}",
                unrestricted_windows.text
            );
        }

        let second_recording_dir = tempfile::tempdir().unwrap();
        let recording_started = second_session
            .call_tool(
                "start_recording".into(),
                serde_json::json!({
                    "session": "same-public-label",
                    "output_dir": second_recording_dir.path(),
                    "record_video": false
                })
                .to_string(),
            )
            .await
            .unwrap();
        assert!(!recording_started.is_error);

        first_session
            .call_tool(
                "end_session".into(),
                serde_json::json!({"session": "same-public-label"}).to_string(),
            )
            .await
            .unwrap();
        first.shutdown().await.unwrap();
        drop(first);

        let second_state = second_session
            .call_tool(
                "get_session_state".into(),
                serde_json::json!({"session": "same-public-label"}).to_string(),
            )
            .await
            .unwrap();
        assert!(!second_state.is_error);
        let structured: Value =
            serde_json::from_str(second_state.structured_json.as_deref().unwrap()).unwrap();
        assert_eq!(structured["session"], "same-public-label");
        assert_eq!(structured["capture_scope"], "window");
        let recording_state = second_session
            .call_tool(
                "get_recording_state".into(),
                serde_json::json!({"session": "same-public-label"}).to_string(),
            )
            .await
            .unwrap();
        let recording: Value =
            serde_json::from_str(recording_state.structured_json.as_deref().unwrap()).unwrap();
        assert_eq!(recording["enabled"], true);
        if std::env::var("CUA_REQUIRE_GUI").as_deref() == Ok("1") {
            let windows_after_other_shutdown = second_session
                .call_tool("list_windows".into(), "{}".into())
                .await
                .unwrap();
            assert!(
                !windows_after_other_shutdown.is_error,
                "runtime B lost GUI access after runtime A shut down: {}",
                windows_after_other_shutdown.text
            );
        }

        second_session
            .call_tool(
                "stop_recording".into(),
                serde_json::json!({"session": "same-public-label"}).to_string(),
            )
            .await
            .unwrap();

        second_session.close();
        second.shutdown().await.unwrap();
        drop(first_session);
        drop(second_session);
        drop(second);
        assert_eq!(
            cua_driver_core::session::session_end_hook_count(),
            hook_baseline
        );
    }

    // 【補足】信頼済みセッションに指定した idle_ttl_seconds が、実際のセッションの残り時間に反映されることを検証する。
    #[tokio::test]
    async fn trusted_session_idle_ttl_reaches_the_lifecycle_contract() {
        let _runtime_test = crate::runtime::TEST_RUNTIME_LOCK.lock().unwrap();
        let driver = configured_standard_driver();
        let session = driver
            .create_trusted_session(TrustedSessionOptions {
                public_session: "trusted-lifecycle-ttl".into(),
                mode: SessionPermissionMode::Standard,
                ttl_seconds: 60,
                idle_ttl_seconds: 2,
                capability_manifest_path: None,
                bounded_manifest_path: None,
            })
            .unwrap();

        let started = session
            .call_tool("start_session".into(), "{}".into())
            .await
            .unwrap();
        assert!(!started.is_error, "{}", started.text);

        let inspected = session
            .call_tool("get_session".into(), "{}".into())
            .await
            .unwrap();
        assert!(!inspected.is_error, "{}", inspected.text);
        let lifecycle: Value =
            serde_json::from_str(inspected.structured_json.as_deref().unwrap()).unwrap();
        let expires_in = lifecycle["expires_in_seconds"].as_u64().unwrap();
        assert!(
            expires_in <= 2,
            "trusted lifecycle TTL was not applied: {lifecycle}"
        );
        assert_eq!(lifecycle["session"], "trusted-lifecycle-ttl");

        session.close();
        driver.shutdown().await.unwrap();
    }

    // 【補足】ネイティブ処理の残り（tail）がある間は end_session が終わらず後始末も走らないこと、
    // 残りが解放された後に後始末が 1 回だけ走り、失敗時は session_cleanup_partial エラーになることを検証する。
    #[tokio::test]
    async fn typed_end_session_waits_for_native_tail_and_reports_cleanup_failure() {
        let _runtime_test = crate::runtime::TEST_RUNTIME_LOCK.lock().unwrap();
        for fail_cleanup in [false, true] {
            let driver = configured_standard_driver();
            let public = format!("pending-close-{}", uuid::Uuid::new_v4());
            let session = driver
                .create_trusted_session(TrustedSessionOptions {
                    public_session: public.clone(),
                    mode: SessionPermissionMode::Standard,
                    ttl_seconds: 60,
                    idle_ttl_seconds: 30,
                    capability_manifest_path: None,
                    bounded_manifest_path: None,
                })
                .unwrap();
            let started = session
                .call_tool("start_session".into(), "{}".into())
                .await
                .unwrap();
            assert!(!started.is_error, "{}", started.text);
            let snapshot = cua_driver_core::session::list_session_snapshots_with_prefix(
                "__cua_runtime_",
                std::time::Duration::from_secs(30),
            )
            .into_iter()
            .find(|snapshot| snapshot.public_label.as_deref() == Some(public.as_str()))
            .unwrap();
            let tail = cua_driver_core::session::begin_session_dispatch(
                &snapshot.runtime_id,
                Some(&public),
                &snapshot.owner_transport,
                snapshot.implicit,
                snapshot.transport,
                snapshot.client_kind,
            )
            .unwrap();
            let hook_session = snapshot.runtime_id.clone();
            let cleanup_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let calls = cleanup_calls.clone();
            let hook = cua_driver_core::session::register_scoped_fallible_session_end_hook(
                "typed-close-fixture",
                move |ended| {
                    if ended != hook_session {
                        return Ok(());
                    }
                    calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    if fail_cleanup {
                        Err("synthetic final cleanup failure".into())
                    } else {
                        Ok(())
                    }
                },
            );
            let closing_session = session.clone();
            let closing = tokio::spawn(async move {
                closing_session
                    .end_session(EndSessionInput { session: None })
                    .await
            });
            tokio::time::sleep(std::time::Duration::from_millis(150)).await;
            let returned_before_tail = closing.is_finished();
            let cleanup_before_tail = cleanup_calls.load(std::sync::atomic::Ordering::SeqCst);
            drop(tail);
            let ended = tokio::time::timeout(std::time::Duration::from_secs(3), closing)
                .await
                .expect("end_session did not finish after native dispatch released")
                .unwrap();
            session.close();
            driver.shutdown().await.unwrap();
            drop(hook);
            drop(session);
            drop(driver);
            assert!(
                !returned_before_tail,
                "returned a pending cleanup result as terminal"
            );
            assert_eq!(cleanup_before_tail, 0, "cleanup raced the native tail");
            if fail_cleanup {
                assert!(
                    matches!(ended, Err(DriverError::Tool { error_code, .. }) if error_code == "session_cleanup_partial")
                );
            } else {
                assert!(!ended.unwrap().active);
                assert_eq!(cleanup_calls.load(std::sync::atomic::Ordering::SeqCst), 1);
            }
        }
    }

    // 【補足】TTL を両方 0 にすると所有者の存続期間に従い、既定の有限 TTL が適用されないことを検証する。
    #[tokio::test]
    async fn owner_lifetime_trusted_session_has_no_timer_expiration() {
        let _runtime_test = crate::runtime::TEST_RUNTIME_LOCK.lock().unwrap();
        let driver = CuaDriver::create_configured(ConfiguredDriverOptions {
            claude_code_compatibility: false,
            authorization: RuntimeAuthorizationOptions {
                allowed_modes: vec![SessionPermissionMode::Standard],
                compatibility_mode: SessionPermissionMode::Standard,
                compatibility_capability_manifest_path: None,
                compatibility_bounded_manifest_path: None,
                unrestricted_acknowledged: false,
                max_session_ttl_seconds: 0,
                max_idle_ttl_seconds: 0,
            },
        })
        .unwrap();
        let session = driver
            .create_trusted_session(TrustedSessionOptions {
                public_session: "owner-lifetime-session".into(),
                mode: SessionPermissionMode::Standard,
                ttl_seconds: 0,
                idle_ttl_seconds: 0,
                capability_manifest_path: None,
                bounded_manifest_path: None,
            })
            .unwrap();

        let started = session
            .call_tool("start_session".into(), "{}".into())
            .await
            .unwrap();
        assert!(!started.is_error, "{}", started.text);
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        let inspected = session
            .call_tool("get_session".into(), "{}".into())
            .await
            .unwrap();
        assert!(!inspected.is_error, "{}", inspected.text);
        let lifecycle: Value =
            serde_json::from_str(inspected.structured_json.as_deref().unwrap()).unwrap();
        assert!(
            lifecycle["expires_in_seconds"].as_u64().unwrap() > 24 * 60 * 60,
            "owner-lifetime session inherited a finite default TTL: {lifecycle}"
        );

        session.close();
        driver.shutdown().await.unwrap();
    }

    // 【補足】close したセッションと同じ公開ラベルで、新しい信頼済みセッションを作り直せることを検証する。
    #[tokio::test]
    async fn trusted_session_can_rebind_its_public_label_after_close() {
        let _runtime_test = crate::runtime::TEST_RUNTIME_LOCK.lock().unwrap();
        let driver = configured_standard_driver();
        let options = TrustedSessionOptions {
            public_session: "trusted-reconnect".into(),
            mode: SessionPermissionMode::Standard,
            ttl_seconds: 60,
            idle_ttl_seconds: 30,
            capability_manifest_path: None,
            bounded_manifest_path: None,
        };
        let first = driver.create_trusted_session(options.clone()).unwrap();
        first.close();

        let replacement = driver.create_trusted_session(options).unwrap();
        let result = replacement
            .call_tool("health_report".into(), "{}".into())
            .await
            .unwrap();
        assert!(!result.is_error, "{}", result.text);

        replacement.close();
        driver.shutdown().await.unwrap();
    }

    // 【補足】片方のランタイムのセッションが期限切れ（authorization_context_expired）になっても、
    // 同じラベルを持つ別ランタイムのセッションは影響を受けないことを検証する。
    #[tokio::test]
    async fn authorization_expiry_in_one_runtime_does_not_affect_another() {
        let _runtime_test = crate::runtime::TEST_RUNTIME_LOCK.lock().unwrap();
        let expiring = CuaDriver::create_configured(ConfiguredDriverOptions {
            claude_code_compatibility: false,
            authorization: RuntimeAuthorizationOptions {
                allowed_modes: vec![SessionPermissionMode::Standard],
                compatibility_mode: SessionPermissionMode::Standard,
                compatibility_capability_manifest_path: None,
                compatibility_bounded_manifest_path: None,
                unrestricted_acknowledged: false,
                max_session_ttl_seconds: 2,
                max_idle_ttl_seconds: 2,
            },
        })
        .unwrap();
        let stable = configured_standard_driver();
        let expiring_session = expiring
            .create_trusted_session(TrustedSessionOptions {
                public_session: "expiry-isolation".into(),
                mode: SessionPermissionMode::Standard,
                ttl_seconds: 1,
                idle_ttl_seconds: 1,
                capability_manifest_path: None,
                bounded_manifest_path: None,
            })
            .unwrap();
        let stable_session = stable
            .create_trusted_session(TrustedSessionOptions {
                public_session: "expiry-isolation".into(),
                mode: SessionPermissionMode::Standard,
                ttl_seconds: 60,
                idle_ttl_seconds: 30,
                capability_manifest_path: None,
                bounded_manifest_path: None,
            })
            .unwrap();

        tokio::time::sleep(std::time::Duration::from_millis(1_100)).await;
        let expired = expiring_session
            .call_tool("health_report".into(), "{}".into())
            .await
            .unwrap();
        assert_eq!(
            expired.error_code.as_deref(),
            Some("authorization_context_expired")
        );
        let live = stable_session
            .call_tool("health_report".into(), "{}".into())
            .await
            .unwrap();
        assert_ne!(live.error_code.as_deref(), Some("permission_denied"));

        stable_session.close();
        expiring_session.close();
        stable.shutdown().await.unwrap();
        expiring.shutdown().await.unwrap();
    }

    // 【補足】close と invoke を Barrier で同時に開始する競合を 64 回繰り返し、結果が「成功」か
    // 「Shutdown」のどちらかに必ずなる（不正なハンドルでクラッシュしない）ことを検証する。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn native_session_close_can_race_with_invoke_without_invalidating_the_handle() {
        let _runtime_test = crate::runtime::TEST_RUNTIME_LOCK.lock().unwrap();
        let driver = configured_standard_driver();

        for iteration in 0..64 {
            let session = driver
                .create_trusted_session(TrustedSessionOptions {
                    public_session: format!("close-race-{iteration}"),
                    mode: SessionPermissionMode::Standard,
                    ttl_seconds: 60,
                    idle_ttl_seconds: 30,
                    capability_manifest_path: None,
                    bounded_manifest_path: None,
                })
                .unwrap();
            let barrier = Arc::new(tokio::sync::Barrier::new(3));
            let invoke_session = session.clone();
            let invoke_barrier = barrier.clone();
            let invoke = tokio::spawn(async move {
                invoke_barrier.wait().await;
                invoke_session
                    .call_tool("health_report".into(), "{}".into())
                    .await
            });
            let close_session = session.clone();
            let close_barrier = barrier.clone();
            let close = tokio::spawn(async move {
                close_barrier.wait().await;
                close_session.close();
            });

            barrier.wait().await;
            close.await.unwrap();
            match invoke.await.unwrap() {
                Ok(result) => {
                    assert_ne!(result.error_code.as_deref(), Some("permission_denied"));
                }
                Err(DriverError::Shutdown) => {}
                Err(error) => panic!("unexpected close-race error: {error}"),
            }
        }

        driver.shutdown().await.unwrap();
    }

    // 【補足】セキュリティ検証: セッションは作成時の認可コンテキストにメモリ上で固定されており、
    // 引数 session で別 ID を指定すると拒否、予約引数（_session_id 等）は除去されて無害、
    // 同じラベルで別モードのセッションは作れない、shutdown 後の呼び出しは Shutdown になることを確認する。
    #[tokio::test]
    async fn trusted_session_is_bound_in_memory_and_rejects_public_id_substitution() {
        let _runtime_test = crate::runtime::TEST_RUNTIME_LOCK.lock().unwrap();
        let driver = CuaDriver::create_configured(ConfiguredDriverOptions {
            claude_code_compatibility: false,
            authorization: RuntimeAuthorizationOptions {
                allowed_modes: vec![
                    SessionPermissionMode::Standard,
                    SessionPermissionMode::Unrestricted,
                ],
                compatibility_mode: SessionPermissionMode::Standard,
                compatibility_capability_manifest_path: None,
                compatibility_bounded_manifest_path: None,
                unrestricted_acknowledged: true,
                max_session_ttl_seconds: 60,
                max_idle_ttl_seconds: 30,
            },
        })
        .unwrap();
        let session = driver
            .create_trusted_session(TrustedSessionOptions {
                public_session: "trusted-a".into(),
                mode: SessionPermissionMode::Standard,
                ttl_seconds: 60,
                idle_ttl_seconds: 30,
                capability_manifest_path: None,
                bounded_manifest_path: None,
            })
            .unwrap();

        let result = session
            .call_tool("health_report".into(), "{}".into())
            .await
            .unwrap();
        assert_ne!(result.error_code.as_deref(), Some("permission_denied"));

        let substituted = session
            .call_tool(
                "health_report".into(),
                serde_json::json!({"session": "other"}).to_string(),
            )
            .await
            .unwrap();
        assert_eq!(substituted.error_code.as_deref(), Some("permission_denied"));
        assert!(substituted.text.contains("substitution"));

        let reserved_substitution = session
            .call_tool(
                "health_report".into(),
                serde_json::json!({
                    "_session_id": "other",
                    "_transport_session_id": "other"
                })
                .to_string(),
            )
            .await
            .unwrap();
        assert_ne!(
            reserved_substitution.error_code.as_deref(),
            Some("permission_denied")
        );

        assert!(matches!(
            driver.create_trusted_session(TrustedSessionOptions {
                public_session: "trusted-a".into(),
                mode: SessionPermissionMode::Unrestricted,
                ttl_seconds: 60,
                idle_ttl_seconds: 30,
                capability_manifest_path: None,
                bounded_manifest_path: None,
            }),
            Err(DriverError::Configuration { .. })
        ));
        let unrestricted = driver
            .create_trusted_session(TrustedSessionOptions {
                public_session: "trusted-b".into(),
                mode: SessionPermissionMode::Unrestricted,
                ttl_seconds: 60,
                idle_ttl_seconds: 30,
                capability_manifest_path: None,
                bounded_manifest_path: None,
            })
            .unwrap();
        let unrestricted_result = unrestricted
            .call_tool("health_report".into(), "{}".into())
            .await
            .unwrap();
        assert_ne!(
            unrestricted_result.error_code.as_deref(),
            Some("permission_denied")
        );
        driver.shutdown().await.unwrap();
        assert!(matches!(
            session.call_tool("health_report".into(), "{}".into()).await,
            Err(DriverError::Shutdown)
        ));
        session.close();
        session.close();
        unrestricted.close();
    }

    // 【補足】型付きメソッドが入力型を正しい JSON 引数に直列化し（None のフィールドは省略）、
    // client_kind や observation_origin を付けてデーモンへ送り、結果のテキスト・画像を正規化することを検証する。
    #[tokio::test]
    #[cfg(unix)]
    async fn typed_desktop_call_serializes_contract_and_normalizes_result() {
        let response = serde_json::json!({
            "ok": true,
            "result": {
                "content": [
                    {"type": "text", "text": "captured"},
                    {"type": "image", "mimeType": "image/png", "data": "cG5n"}
                ],
                "structuredContent": {"screenshot_width": 2},
                "isError": false
            }
        });
        let (_directory, socket, server) = serve_once(response);
        let driver =
            CuaDriver::connect_with_client_kind(Some(socket), SdkClientKind::Python).unwrap();
        let result = driver
            .get_desktop_state(GetDesktopStateInput {
                session: Some("run-1".into()),
                screenshot_out_file: None,
            })
            .await
            .unwrap();
        assert_eq!(result.text, "captured");
        assert_eq!(result.images[0].mime_type, "image/png");
        assert!(result.action().is_none());
        assert!(result.verification().is_none());

        let request = server.join().unwrap();
        assert_eq!(request["method"], "call");
        assert_eq!(request["name"], "get_desktop_state");
        assert_eq!(request["args"], serde_json::json!({"session": "run-1"}));
        assert_eq!(request["observation_origin"], "direct");
        assert_eq!(request["client_kind"], "python_sdk");
    }

    // 【補足】normalize_result が操作系ツールでは action を、verify_state では verification を埋めることを検証する。
    #[test]
    fn result_normalization_exposes_typed_action_and_verification_views() {
        let action = normalize_result(
            "type_text",
            serde_json::json!({
                "content": [{"type": "text", "text": "Action outcome"}],
                "structuredContent": {
                    "effect": "confirmed",
                    "route": "accessibility",
                    "delivery": {"mode": "background"},
                    "evidence": [{"kind": "value_readback"}]
                },
                "isError": false
            }),
        )
        .unwrap();
        assert_eq!(
            action.action().map(|value| value.effect),
            Some(cua_driver_contract::ActionEffect::Confirmed)
        );
        assert!(action.verification().is_none());

        let verification = normalize_result(
            "verify_state",
            serde_json::json!({
                "content": [{"type": "text", "text": "satisfied"}],
                "structuredContent": {
                    "status": "satisfied",
                    "stable": true,
                    "elapsed_ms": 42,
                    "samples": 2,
                    "predicates": []
                },
                "isError": false
            }),
        )
        .unwrap();
        assert_eq!(
            verification.verification().map(|value| value.status),
            Some(cua_driver_contract::VerificationStatus::Satisfied)
        );
        assert!(verification.action().is_none());
    }

    // 【補足】証拠（evidence）なしに effect=confirmed を主張する結果を Protocol エラーで拒否することを検証する。
    #[test]
    fn result_normalization_rejects_an_unsubstantiated_confirmation() {
        let error = normalize_result(
            "browser_click",
            serde_json::json!({
                "content": [{"type": "text", "text": "claimed success"}],
                "structuredContent": {
                    "effect": "confirmed",
                    "route": "trusted_input"
                },
                "isError": false
            }),
        )
        .unwrap_err();
        assert!(matches!(
            error,
            DriverError::Protocol { reason }
                if reason.contains("confirmed effect requires evidence")
        ));
    }

    // 【補足】旧形式（path/verified）や ActionResult 欠落の操作結果を成功扱いせずエラーにすることを検証する。
    #[test]
    fn result_normalization_fails_closed_on_legacy_or_missing_action_payloads() {
        let legacy = normalize_result(
            "click",
            serde_json::json!({
                "content": [{"type": "text", "text": "legacy click"}],
                "structuredContent": {
                    "path": "ax",
                    "verified": true
                },
                "isError": false
            }),
        )
        .unwrap_err();
        assert!(matches!(
            legacy,
            DriverError::Protocol { reason }
                if reason.contains("invalid ActionResult")
        ));

        let missing = normalize_result(
            "click",
            serde_json::json!({
                "content": [{"type": "text", "text": "missing payload"}],
                "isError": false
            }),
        )
        .unwrap_err();
        assert!(matches!(
            missing,
            DriverError::Protocol { reason }
                if reason.contains("omitted ActionResult")
        ));
    }

    // 【補足】computer_use の汎用応答（送信したが未確認）では action を付けず、成功を主張しないことを検証する。
    #[test]
    fn generic_app_action_acknowledgement_does_not_claim_a_legacy_action_effect() {
        let result = normalize_result("click", serde_json::json!({"content":[{"type":"text","text":"Sent but not confirmed."}],"structuredContent":{"computer_use":1,"sent":true}})).unwrap();
        assert!(result.action.is_none());
        assert_eq!(result.text, "Sent but not confirmed.");
    }

    // 【補足】Daemon 経由の list_tools_json が method="list" の要求を送り、client_kind 未指定なら unknown になることを検証する。
    #[tokio::test]
    #[cfg(unix)]
    async fn tool_discovery_uses_the_shared_direct_daemon_protocol() {
        let response = serde_json::json!({
            "ok": true,
            "result": [{"name": "get_desktop_state"}]
        });
        let (_directory, socket, server) = serve_once(response);
        let driver = CuaDriver::connect(Some(socket)).unwrap();
        let tools: Value = serde_json::from_str(&driver.list_tools_json().await.unwrap()).unwrap();
        assert_eq!(tools[0]["name"], "get_desktop_state");

        let request = server.join().unwrap();
        assert_eq!(request["method"], "list");
        assert_eq!(request["observation_origin"], "direct");
        assert_eq!(request["client_kind"], "unknown");
    }

    // 【補足】偽デーモンが不一致の contract_version を返すと、ツール要求の接続自体が行われず
    // "incompatible daemon" エラーになることを検証する（互換性ゲートの確認）。
    #[tokio::test]
    #[cfg(unix)]
    async fn daemon_version_mismatch_is_refused_before_action_dispatch() {
        let directory = tempfile::tempdir().unwrap();
        let socket = directory.path().join("incompatible.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        let action_dispatched = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let observed_action = action_dispatched.clone();
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut line = String::new();
            BufReader::new(stream.try_clone().unwrap())
                .read_line(&mut line)
                .unwrap();
            let request: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(request["method"], "metadata");
            let mut metadata = cua_driver_core::daemon::current_daemon_metadata();
            metadata.contract_version = "incompatible-test-contract".into();
            let mut writer = stream;
            writeln!(
                writer,
                "{}",
                serde_json::json!({"ok": true, "result": metadata})
            )
            .unwrap();

            listener.set_nonblocking(true).unwrap();
            for _ in 0..20 {
                match listener.accept() {
                    Ok(_) => {
                        observed_action.store(true, std::sync::atomic::Ordering::Release);
                        break;
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                    Err(error) => panic!("accept after incompatible metadata: {error}"),
                }
            }
        });
        let driver = CuaDriver::connect(Some(socket.to_string_lossy().into_owned())).unwrap();
        let error = driver
            .call_tool("health_report".into(), "{}".into())
            .await
            .unwrap_err();
        assert!(matches!(error, DriverError::Protocol { .. }));
        assert!(error.to_string().contains("incompatible daemon"));
        server.join().unwrap();
        assert!(
            !action_dispatched.load(std::sync::atomic::Ordering::Acquire),
            "tool request crossed the compatibility gate"
        );
    }

    // 【補足】start_session が structuredContent を StartSessionOutput として型付きで返すことを検証する。
    #[tokio::test]
    #[cfg(unix)]
    async fn session_method_returns_the_canonical_typed_output() {
        let response = serde_json::json!({
            "ok": true,
            "result": {
                "content": [{"type": "text", "text": "started"}],
                "structuredContent": {
                    "session": "run-2",
                    "capture_scope": "auto",
                    "effective_scope": "window",
                    "desktop_unlocked": false,
                    "escalation_reason": null,
                    "escalation_detail": null,
                    "active": true,
                    "revived": false
                },
                "isError": false
            }
        });
        let (_directory, socket, server) = serve_once(response);
        let driver = CuaDriver::connect(Some(socket)).unwrap();
        let output = driver
            .start_session(StartSessionInput {
                session: Some("run-2".into()),
                capture_scope: Some(cua_driver_contract::CaptureScope::Auto),
                cursor_theme: None,
            })
            .await
            .unwrap();
        assert!(output.active);
        assert_eq!(output.state.session, "run-2");
        server.join().unwrap();
    }

    // 【補足】FakeRemoteChannel: 正常動作する偽リモート通信路。bound=true（bind_session 後）かどうかで
    // call の応答テキストを変え、セッション経由の呼び出しが紐付け済み通信路を使っているか判別できるようにする。
    struct FakeRemoteChannel {
        bound: bool,
    }

    #[async_trait::async_trait]
    impl remote::DriverEnvelopeChannel for FakeRemoteChannel {
        async fn negotiate(&self) -> Result<remote::DriverChannelCapabilities, String> {
            Ok(remote::DriverChannelCapabilities {
                minimum_envelope_version: remote::DRIVER_ENVELOPE_VERSION,
                maximum_envelope_version: remote::DRIVER_ENVELOPE_VERSION,
                supports_cancellation: true,
            })
        }

        async fn exchange(
            &self,
            request: remote::DriverRequestEnvelope,
        ) -> Result<remote::DriverResponseEnvelope, String> {
            let result = match request.operation.as_str() {
                "metadata" => serde_json::to_value(DriverMetadata {
                    driver_version: env!("CARGO_PKG_VERSION").into(),
                    contract_version: cua_driver_contract::CONTRACT_VERSION.into(),
                    tools_list_schema_version: cua_driver_contract::TOOLS_LIST_SCHEMA_VERSION
                        .into(),
                    capability_version: cua_driver_contract::CAPABILITY_VERSION.into(),
                    mcp_protocol_version: cua_driver_contract::MCP_PROTOCOL_VERSION.into(),
                    pid: 42,
                    embedded: false,
                    host_bundle_id: None,
                })
                .unwrap(),
                "list" => serde_json::json!({"tools": []}),
                "call" => serde_json::json!({
                    "content": [{"type": "text", "text": if self.bound { "bound" } else { "compatibility" }}],
                    "structuredContent": {"ok": true},
                    "isError": false,
                }),
                other => return Err(format!("unexpected operation {other}")),
            };
            Ok(remote::DriverResponseEnvelope {
                envelope_version: remote::DRIVER_ENVELOPE_VERSION,
                request_id: request.request_id,
                ok: true,
                result: Some(result),
                error: None,
                error_code: None,
                completion_known: true,
            })
        }

        async fn bind_session(
            &self,
            _options: TrustedSessionOptions,
        ) -> Result<Arc<dyn remote::DriverEnvelopeChannel>, String> {
            Ok(Arc::new(Self { bound: true }))
        }

        async fn close(&self) -> Result<(), String> {
            Ok(())
        }

        async fn cancel(&self, _request_id: &str) -> Result<(), String> {
            Ok(())
        }

        fn authenticated_principal(&self) -> &str {
            "test-principal"
        }

        fn connection_generation(&self) -> &str {
            "test-generation"
        }
    }

    // 【補足】Remote バックエンドでも metadata・call_tool・セッション作成が同じ型付き API で動くことを検証する。
    #[tokio::test]
    async fn remote_carrier_uses_generated_envelopes_behind_the_typed_sdk() {
        let driver = CuaDriver::connect_remote(Arc::new(FakeRemoteChannel { bound: false }))
            .expect("authenticated carrier");
        assert_eq!(driver.execution_mode(), DriverExecutionMode::Remote);
        assert_eq!(driver.metadata().await.unwrap().pid, 42);
        assert_eq!(
            driver
                .call_tool("health_report".into(), "{}".into())
                .await
                .unwrap()
                .text,
            "compatibility"
        );

        let session = driver
            .create_remote_trusted_session(TrustedSessionOptions {
                public_session: "remote-bound".into(),
                mode: SessionPermissionMode::Standard,
                ttl_seconds: 60,
                idle_ttl_seconds: 30,
                capability_manifest_path: None,
                bounded_manifest_path: None,
            })
            .await
            .unwrap();
        assert_eq!(
            session
                .call_tool("health_report".into(), "{}".into())
                .await
                .unwrap()
                .text,
            "bound"
        );
        session.close();
        driver.shutdown().await.unwrap();
    }

    // 【補足】UncertainRemoteChannel: 通信エラー、または completion_known=false の応答を返す偽通信路。
    struct UncertainRemoteChannel {
        transport_error: bool,
    }

    #[async_trait::async_trait]
    impl remote::DriverEnvelopeChannel for UncertainRemoteChannel {
        async fn negotiate(&self) -> Result<remote::DriverChannelCapabilities, String> {
            Ok(remote::DriverChannelCapabilities {
                minimum_envelope_version: remote::DRIVER_ENVELOPE_VERSION,
                maximum_envelope_version: remote::DRIVER_ENVELOPE_VERSION,
                supports_cancellation: true,
            })
        }

        async fn exchange(
            &self,
            request: remote::DriverRequestEnvelope,
        ) -> Result<remote::DriverResponseEnvelope, String> {
            if self.transport_error {
                return Err("carrier lost the action response".into());
            }
            Ok(remote::DriverResponseEnvelope {
                envelope_version: remote::DRIVER_ENVELOPE_VERSION,
                request_id: request.request_id,
                ok: true,
                result: Some(serde_json::json!({
                    "content": [{"type": "text", "text": "untrusted success"}],
                    "isError": false,
                })),
                error: None,
                error_code: None,
                completion_known: false,
            })
        }

        async fn bind_session(
            &self,
            _options: TrustedSessionOptions,
        ) -> Result<Arc<dyn remote::DriverEnvelopeChannel>, String> {
            Err("not used".into())
        }

        async fn close(&self) -> Result<(), String> {
            Ok(())
        }

        async fn cancel(&self, _request_id: &str) -> Result<(), String> {
            Ok(())
        }

        fn authenticated_principal(&self) -> &str {
            "test-principal"
        }

        fn connection_generation(&self) -> &str {
            "test-generation"
        }
    }

    // 【補足】どちらの場合も ActionInterrupted(Unknown) になり、「失敗したから再試行して安全」と見えないことを検証する。
    #[tokio::test]
    async fn remote_action_transport_failures_never_look_safe_to_retry() {
        for transport_error in [true, false] {
            let driver =
                CuaDriver::connect_remote(Arc::new(UncertainRemoteChannel { transport_error }))
                    .unwrap();
            assert!(matches!(
                driver
                    .call_tool("click".into(), serde_json::json!({}).to_string())
                    .await,
                Err(DriverError::ActionInterrupted {
                    completion: ActionCompletion::Unknown,
                    ..
                })
            ));
        }
    }

    // 【補足】macOS の直接ランタイムではエージェントカーソル機能が使えないため、関連ツールが
    // 偽の成功ではなく facility_unavailable を返し、権限確認の出所が host になることを検証する。
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn direct_macos_runtime_reports_cursor_overlay_facility_unavailable() {
        let _runtime_test = crate::runtime::TEST_RUNTIME_LOCK.lock().unwrap();
        // This test is about the unavailable host-owned cursor facility, not
        // protected input admission. Use an explicitly acknowledged
        // unrestricted runtime so the call reaches that platform invariant.
        // このテストの対象はホストのカーソル機能が利用できない場合の動作である。
        // 保護対象の入力に関する受付判定で止まらず、そのプラットフォームの
        // 条件まで到達するよう、明示的に許諾された unrestricted ランタイムを使う。
        let driver = configured_unrestricted_driver();
        for (tool, arguments) in [
            (
                "set_agent_cursor_enabled",
                serde_json::json!({"enabled": true, "session": "direct-test"}),
            ),
            (
                "get_agent_cursor_state",
                serde_json::json!({"session": "direct-test"}),
            ),
            (
                "move_cursor",
                serde_json::json!({
                    "x": 10,
                    "y": 20,
                    "scope": "window",
                    "session": "direct-test"
                }),
            ),
        ] {
            let result = driver
                .call_tool(tool.into(), arguments.to_string())
                .await
                .unwrap();
            assert!(result.is_error, "{tool} reported false success");
            assert_eq!(
                result.error_code.as_deref(),
                Some("facility_unavailable"),
                "{tool} returned the wrong structured refusal"
            );
        }
        let permissions = driver
            .call_tool(
                "check_permissions".into(),
                serde_json::json!({"prompt": true}).to_string(),
            )
            .await
            .unwrap();
        let structured: Value =
            serde_json::from_str(permissions.structured_json.as_deref().unwrap()).unwrap();
        assert_eq!(structured["direct_capture_status"], "not_checked");
        assert_eq!(structured["screen_recording_capturable"], Value::Null);
        assert_eq!(structured["source"]["attribution"], "host");
        assert_eq!(structured["source"]["direct_runtime"], true);
        driver.shutdown().await.unwrap();
    }

    // 【補足】IncompatibleRemoteChannel: 対応バージョンが SDK より新しい（範囲外）偽通信路。exchange は呼ばれたらパニックする。
    struct IncompatibleRemoteChannel;

    #[async_trait::async_trait]
    impl remote::DriverEnvelopeChannel for IncompatibleRemoteChannel {
        async fn negotiate(&self) -> Result<remote::DriverChannelCapabilities, String> {
            Ok(remote::DriverChannelCapabilities {
                minimum_envelope_version: remote::DRIVER_ENVELOPE_VERSION + 1,
                maximum_envelope_version: remote::DRIVER_ENVELOPE_VERSION + 1,
                supports_cancellation: true,
            })
        }

        async fn exchange(
            &self,
            _request: remote::DriverRequestEnvelope,
        ) -> Result<remote::DriverResponseEnvelope, String> {
            panic!("incompatible carrier must be refused before envelope dispatch")
        }

        async fn bind_session(
            &self,
            _options: TrustedSessionOptions,
        ) -> Result<Arc<dyn remote::DriverEnvelopeChannel>, String> {
            Err("not used".into())
        }

        async fn close(&self) -> Result<(), String> {
            Ok(())
        }

        async fn cancel(&self, _request_id: &str) -> Result<(), String> {
            Ok(())
        }

        fn authenticated_principal(&self) -> &str {
            "test-principal"
        }

        fn connection_generation(&self) -> &str {
            "test-generation"
        }
    }

    // 【補足】バージョン範囲外の通信路では、metadata もセッション紐付けも送出前に Protocol エラーになることを検証する。
    #[tokio::test]
    async fn remote_carrier_negotiates_before_dispatch() {
        let driver = CuaDriver::connect_remote(Arc::new(IncompatibleRemoteChannel)).unwrap();
        let error = driver.metadata().await.unwrap_err();
        assert!(matches!(error, DriverError::Protocol { .. }));
        assert!(error.to_string().contains("outside carrier range"));
        let error = match driver
            .create_remote_trusted_session(TrustedSessionOptions {
                public_session: "must-not-bind".into(),
                mode: SessionPermissionMode::Standard,
                ttl_seconds: 60,
                idle_ttl_seconds: 30,
                capability_manifest_path: None,
                bounded_manifest_path: None,
            })
            .await
        {
            Ok(_) => panic!("incompatible carrier unexpectedly bound a session"),
            Err(error) => error,
        };
        assert!(matches!(error, DriverError::Protocol { .. }));
    }

    // 【補足】LegacyRemoteChannel: negotiate と cancel を実装しない旧版トレイト実装。既定実装が使われる。
    struct LegacyRemoteChannel;

    #[async_trait::async_trait]
    impl remote::DriverEnvelopeChannel for LegacyRemoteChannel {
        async fn exchange(
            &self,
            _request: remote::DriverRequestEnvelope,
        ) -> Result<remote::DriverResponseEnvelope, String> {
            panic!("legacy carrier must be refused before envelope dispatch")
        }

        async fn bind_session(
            &self,
            _options: TrustedSessionOptions,
        ) -> Result<Arc<dyn remote::DriverEnvelopeChannel>, String> {
            Err("not used".into())
        }

        async fn close(&self) -> Result<(), String> {
            Ok(())
        }

        fn authenticated_principal(&self) -> &str {
            "legacy-principal"
        }

        fn connection_generation(&self) -> &str {
            "legacy-generation"
        }
    }

    // 【補足】旧実装もコンパイルは通るが、キャンセル非対応のため送出前に拒否される（fail closed）ことを検証する。
    #[tokio::test]
    async fn legacy_remote_trait_implementors_compile_but_fail_closed_before_dispatch() {
        let driver = CuaDriver::connect_remote(Arc::new(LegacyRemoteChannel)).unwrap();
        let error = driver.metadata().await.unwrap_err();
        assert!(matches!(error, DriverError::Protocol { .. }));
        assert!(error
            .to_string()
            .contains("does not support request cancellation"));
    }

    // 【補足】CancellableRemoteChannel: exchange が永遠に終わらず（pending）、cancel が呼ばれたら記録する偽通信路。
    struct CancellableRemoteChannel {
        started: Arc<tokio::sync::Notify>,
        cancelled: Arc<std::sync::atomic::AtomicBool>,
    }

    #[async_trait::async_trait]
    impl remote::DriverEnvelopeChannel for CancellableRemoteChannel {
        async fn negotiate(&self) -> Result<remote::DriverChannelCapabilities, String> {
            Ok(remote::DriverChannelCapabilities {
                minimum_envelope_version: remote::DRIVER_ENVELOPE_VERSION,
                maximum_envelope_version: remote::DRIVER_ENVELOPE_VERSION,
                supports_cancellation: true,
            })
        }

        async fn exchange(
            &self,
            _request: remote::DriverRequestEnvelope,
        ) -> Result<remote::DriverResponseEnvelope, String> {
            self.started.notify_one();
            std::future::pending().await
        }

        async fn bind_session(
            &self,
            _options: TrustedSessionOptions,
        ) -> Result<Arc<dyn remote::DriverEnvelopeChannel>, String> {
            Err("not used".into())
        }

        async fn close(&self) -> Result<(), String> {
            Ok(())
        }

        async fn cancel(&self, _request_id: &str) -> Result<(), String> {
            self.cancelled
                .store(true, std::sync::atomic::Ordering::Release);
            Ok(())
        }

        fn authenticated_principal(&self) -> &str {
            "test-principal"
        }

        fn connection_generation(&self) -> &str {
            "test-generation"
        }
    }

    // 【補足】実行中の call_tool タスクを abort すると、RemoteCancellationGuard の Drop により
    // リモートへ cancel が転送されることを検証する。
    #[tokio::test]
    async fn dropping_remote_action_future_cancels_its_request_identity() {
        let started = Arc::new(tokio::sync::Notify::new());
        let cancelled = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let driver = CuaDriver::connect_remote(Arc::new(CancellableRemoteChannel {
            started: started.clone(),
            cancelled: cancelled.clone(),
        }))
        .unwrap();
        let action_driver = driver.clone();
        let action =
            tokio::spawn(async move { action_driver.call_tool("click".into(), "{}".into()).await });
        started.notified().await;
        action.abort();
        let _ = action.await;
        for _ in 0..50 {
            if cancelled.load(std::sync::atomic::Ordering::Acquire) {
                return;
            }
            tokio::task::yield_now().await;
        }
        panic!("remote request cancellation was not forwarded");
    }
}
