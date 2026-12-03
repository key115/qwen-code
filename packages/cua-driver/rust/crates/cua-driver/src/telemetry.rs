//! Content-free product telemetry for Qwen Cua Driver.
//!
//! Routine telemetry is disabled by default in the Qwen distribution. An
//! explicit environment or persisted opt-in enables the upstream content-free
//! event stream; disabling it stops every request while retaining the local
//! installation ID.
//! Normal uninstall also retains telemetry state; `telemetry reset-id` and
//! `uninstall --purge` are the explicit identity-erasure paths.
//!
//! Event builders in this module accept only fixed event names and bounded
//! properties. They never receive prompts, tool arguments/results, typed text,
//! screenshots, accessibility trees, application/window names, URLs, paths,
//! raw cursor identifiers/configuration values, or raw errors.
//!
//! Qwen Cua Driver の利用状況を、利用者が扱った内容を含めずに記録するテレメトリ。
//!
//! Qwen 配布版では通常のテレメトリは既定で無効。環境変数または永続設定で
//! 明示的に同意すると、上流の、利用者が扱った内容を含まないイベント配信を
//! 有効にする。無効にするとローカルのインストール ID を残したまま、すべての
//! リクエストを止める。通常のアンインストールでも状態を保持し、識別情報の
//! 明示的な削除には `telemetry reset-id` または `uninstall --purge` を使う。
//!
//! このモジュールのイベント構築処理は、決まったイベント名と値の範囲が限定された
//! プロパティだけを受け付ける。プロンプト、ツールの引数や結果、入力テキスト、
//! スクリーンショット、アクセシビリティツリー、アプリ名やウィンドウ名、
//! URL、パス、カーソルの生の識別子や設定値、生のエラーは受け取らない。

// 【補足】このファイルの役割: qwen-cua-driver（画面操作をする Computer Use エージェント用のドライバー）の
// 利用統計を PostHog（製品分析 SaaS）へ送るテレメトリ（telemetry）モジュール。
// 主な呼び出し元:
// - main.rs: 起動直後に run_*_worker_if_requested() で「隠しワーカー」モードか判定し、
//   register_stdio_observer() で MCP/セッションの観測者を登録、終了前に flush_pending() を呼ぶ。
// - cli.rs: `telemetry status/enable/disable/reset-id/inspect` サブコマンド、CLI 完了・更新イベントの記録。
// - serve.rs / mcp_http.rs / version_check.rs: デーモン起動、HTTP 版 MCP、更新確認のイベント記録。
// 設計の柱は 3 つ: (1) 既定で無効（オプトイン）、(2) 送る値はすべて固定語彙かバケット化した数値
// （内容を絶対に含めない）、(3) ネットワークが遅くても本体の処理を待たせない（切り離したワーカー・
// 短いタイムアウト・バックグラウンドスレッド）。
// Java でいえば、static なユーティリティクラスに「静的フィールドのシングルトン状態（OnceLock）」を
// 持たせた構成に近い。
use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs::{File, OpenOptions, TryLockError};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

// 【補足】送信先と送信ポリシーの定数群。POSTHOG_API_KEY は PostHog の「公開用（書き込み専用）」
// プロジェクトキーで、秘密情報ではない（クライアント配布物に埋め込む前提のキー）。
// LIFECYCLE_RETRY_BACKOFF_SECS: インストール登録の送信に失敗したら 15 分は再試行しない。
// TOOL_TELEMETRY_LIMIT_PER_HOUR: ツール完了イベントは 1 時間あたり 1000 件まで（大量送信の防止）。
const POSTHOG_CAPTURE_URL: &str = "https://eu.i.posthog.com/capture/";
const POSTHOG_API_KEY: &str = "phc_eSkLnbLxsnYFaXksif1ksbrNzYlJShr35miFLDppF14";
const POSTHOG_TIMEOUT_SECS: u64 = 3;
const LIFECYCLE_RETRY_BACKOFF_SECS: u64 = 15 * 60;
const TOOL_TELEMETRY_LIMIT_PER_HOUR: usize = 1_000;
const TOOL_TELEMETRY_WINDOW: Duration = Duration::from_secs(60 * 60);

// 【補足】ローカル状態の保存場所（~/.cua-driver 配下）のファイル名群。
// - config.json の telemetry_enabled: `telemetry enable/disable` で永続化される同意設定
// - .telemetry_id: インストールごとのランダム ID（個人を特定しない匿名 ID）
// - *.lock: 複数プロセスが同時に ID 作成・登録送信しないための排他ロック用ファイル
// - .installation_recorded / .release_installed/<version>: 「送信済み」マーカー（二重送信防止）
// - .telemetry_retry_after: 送信失敗時の再試行禁止期限
// LEGACY_HOME_SUBDIRECTORY（~/.cua-driver-rs）は旧名で、migrate_legacy_telemetry_home() で移行する。
const HOME_SUBDIRECTORY: &str = ".cua-driver";
const LEGACY_HOME_SUBDIRECTORY: &str = ".cua-driver-rs";
const CONFIG_FILE_NAME: &str = "config.json";
const CONFIG_ENABLED_KEY: &str = "telemetry_enabled";
const TELEMETRY_ID_FILE_NAME: &str = ".telemetry_id";
const TELEMETRY_IDENTITY_LOCK_FILE_NAME: &str = ".telemetry_identity.lock";
const TELEMETRY_LIFECYCLE_LOCK_FILE_NAME: &str = ".telemetry_lifecycle.lock";
const TELEMETRY_RETRY_AFTER_FILE_NAME: &str = ".telemetry_retry_after";
const TELEMETRY_INSTALL_CHANNEL_FILE_NAME: &str = ".telemetry_install_channel";
const INSTALLATION_RECORDED_FILE_NAME: &str = ".installation_recorded";
const RELEASE_RECORDED_DIRECTORY: &str = ".release_installed";

// 【補足】環境変数名の定数群。前半は利用者向け（有効化・デバッグ出力・合成イベント印・保存先変更）。
// ENV_CLI_* / ENV_LIFECYCLE_WORKER / ENV_UPDATE_* は「自分自身を子プロセスとして再起動し、
// 送信だけを担当させる隠しワーカー」へ値を渡すための内部用。子側では値を再検証してから使う
// （環境変数は外部から改ざんできるので、固定語彙以外がペイロードに入らないようにするため）。
pub const ENV_TELEMETRY_ENABLED: &str = "CUA_DRIVER_RS_TELEMETRY_ENABLED";
const ENV_TELEMETRY_ENABLED_COMPAT: &str = "CUA_TELEMETRY_ENABLED";
const ENV_TELEMETRY_DEBUG: &str = "CUA_DRIVER_RS_TELEMETRY_DEBUG";
const ENV_TELEMETRY_SYNTHETIC: &str = "CUA_DRIVER_TELEMETRY_SYNTHETIC";
const ENV_TELEMETRY_HOME: &str = "CUA_DRIVER_TELEMETRY_HOME";
const ENV_CLI_WRAPPED_CHILD: &str = "CUA_DRIVER_CLI_TELEMETRY_CHILD";
const ENV_CLI_COMPLETION_WORKER: &str = "CUA_DRIVER_CLI_TELEMETRY_WORKER";
const ENV_CLI_COMPLETION_COMMAND: &str = "CUA_DRIVER_CLI_TELEMETRY_COMMAND";
const ENV_CLI_COMPLETION_TOOL: &str = "CUA_DRIVER_CLI_TELEMETRY_TOOL";
const ENV_CLI_COMPLETION_COMPUTER_ACTION: &str = "CUA_DRIVER_CLI_TELEMETRY_COMPUTER_ACTION";
const ENV_CLI_COMPLETION_OPERATION: &str = "CUA_DRIVER_CLI_TELEMETRY_OPERATION";
const ENV_CLI_COMPLETION_CLIENT_KIND: &str = "CUA_DRIVER_CLI_TELEMETRY_CLIENT_KIND";
const ENV_CLI_COMPLETION_EXIT_CODE: &str = "CUA_DRIVER_CLI_TELEMETRY_EXIT_CODE";
const ENV_CLI_COMPLETION_DURATION_MS: &str = "CUA_DRIVER_CLI_TELEMETRY_DURATION_MS";
const ENV_LIFECYCLE_WORKER: &str = "CUA_DRIVER_LIFECYCLE_TELEMETRY_WORKER";
const ENV_UPDATE_EVENT_WORKER: &str = "CUA_DRIVER_UPDATE_TELEMETRY_WORKER";
const ENV_UPDATE_EVENT_NAME: &str = "CUA_DRIVER_UPDATE_TELEMETRY_EVENT";
const ENV_UPDATE_SOURCE: &str = "CUA_DRIVER_UPDATE_TELEMETRY_SOURCE";
const ENV_UPDATE_OUTCOME: &str = "CUA_DRIVER_UPDATE_TELEMETRY_OUTCOME";
const ENV_UPDATE_TARGET_VERSION: &str = "CUA_DRIVER_UPDATE_TELEMETRY_TARGET_VERSION";
const ENV_UPDATE_CACHE_HIT: &str = "CUA_DRIVER_UPDATE_TELEMETRY_CACHE_HIT";
const ENV_UPDATE_DAEMON_WAS_RUNNING: &str = "CUA_DRIVER_UPDATE_TELEMETRY_DAEMON_RUNNING";
const ENV_UPDATE_FAILURE_CLASS: &str = "CUA_DRIVER_UPDATE_TELEMETRY_FAILURE_CLASS";
const ENV_UPDATE_DURATION_MS: &str = "CUA_DRIVER_UPDATE_TELEMETRY_DURATION_MS";
pub const ENV_INSTALL_CHANNEL: &str = "CUA_DRIVER_INSTALL_CHANNEL";
pub const ENV_RELEASE_VERSION: &str = "CUA_DRIVER_RELEASE_VERSION";

// 【補足】送信するイベント名の一覧（固定語彙）。イベント名はここに定義した定数以外は使わない。
// Rust の `pub mod` は Java のネストした static クラスに近い名前空間。
pub mod event {
    pub const INSTALLATION_REGISTERED: &str = "cua_driver_installation_registered";
    pub const RELEASE_INSTALLED: &str = "cua_driver_release_installed";
    pub const SERVE_START_LEGACY: &str = "cua_driver_serve";
    pub const CLI_COMPLETED: &str = "cua_driver_cli_completed";
    pub const MCP_SESSION_STARTED: &str = "cua_driver_mcp_session_started";
    pub const MCP_TOOL_COMPLETED: &str = "cua_driver_mcp_tool_completed";
    pub const MCP_STARTUP_COMPLETED: &str = "cua_driver_mcp_startup_completed";
    pub const AGENT_SESSION_STARTED: &str = "cua_driver_agent_session_started";
    pub const AGENT_SESSION_ENDED: &str = "cua_driver_agent_session_ended";
    pub const PERMISSIONS_GATE_STARTED: &str = "cua_driver_permissions_gate_started";
    pub const PERMISSIONS_GATE_DISMISSED: &str = "cua_driver_permissions_gate_dismissed";
    pub const PERMISSIONS_GATE_COMPLETED: &str = "cua_driver_permissions_gate_completed";
    pub const UPDATE_CHECKED: &str = "cua_driver_update_checked";
    pub const UPDATE_APPLY_STARTED: &str = "cua_driver_update_apply_started";
    pub const UPDATE_APPLY_COMPLETED: &str = "cua_driver_update_apply_completed";
}

// 【補足】`telemetry inspect <event>` で送信内容のサンプルを表示できるイベント一覧。
// inspect_event() が、ここにない名前を拒否するために使う。
const INSPECTABLE_EVENTS: &[&str] = &[
    event::INSTALLATION_REGISTERED,
    event::RELEASE_INSTALLED,
    event::SERVE_START_LEGACY,
    event::CLI_COMPLETED,
    event::MCP_SESSION_STARTED,
    event::MCP_TOOL_COMPLETED,
    event::MCP_STARTUP_COMPLETED,
    event::AGENT_SESSION_STARTED,
    event::AGENT_SESSION_ENDED,
    event::PERMISSIONS_GATE_STARTED,
    event::PERMISSIONS_GATE_DISMISSED,
    event::PERMISSIONS_GATE_COMPLETED,
    event::UPDATE_CHECKED,
    event::UPDATE_APPLY_STARTED,
    event::UPDATE_APPLY_COMPLETED,
];

// 【補足】以下 4 つの enum は更新確認・更新適用イベントの「値として許される語彙」を型で表したもの。
// as_str() で固定の文字列に変換するので、任意文字列がペイロードに入る余地がない。
// `pub(crate)` は「同じクレート（Java のモジュール/パッケージ群に近い単位）内だけで公開」の意味。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum UpdateCheckSource {
    Background,
    Cli,
    Mcp,
}

impl UpdateCheckSource {
    fn as_str(self) -> &'static str {
        match self {
            Self::Background => "background",
            Self::Cli => "cli",
            Self::Mcp => "mcp",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum UpdateCheckOutcome {
    UpToDate,
    Available,
    Unavailable,
}

impl UpdateCheckOutcome {
    fn as_str(self) -> &'static str {
        match self {
            Self::UpToDate => "up_to_date",
            Self::Available => "available",
            Self::Unavailable => "unavailable",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum UpdateApplyOutcome {
    Installed,
    AlreadyCurrent,
    Failed,
}

impl UpdateApplyOutcome {
    fn as_str(self) -> &'static str {
        match self {
            Self::Installed => "installed",
            Self::AlreadyCurrent => "already_current",
            Self::Failed => "failed",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum UpdateFailureClass {
    None,
    CheckFailed,
    InstallerExit,
    InstallerLaunch,
}

impl UpdateFailureClass {
    fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::CheckFailed => "check_failed",
            Self::InstallerExit => "installer_exit",
            Self::InstallerLaunch => "installer_launch",
        }
    }
}

// 【補足】イベントがどの経路で発生したか（CLI 単発実行 / 常駐デーモン / 標準入出力の MCP / HTTP の MCP）。
// ペイロードの transport プロパティになる。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Transport {
    Cli,
    Daemon,
    McpStdio,
    McpHttp,
}

impl Transport {
    fn as_str(self) -> &'static str {
        match self {
            Self::Cli => "cli",
            Self::Daemon => "daemon",
            Self::McpStdio => "mcp_stdio",
            Self::McpHttp => "mcp_http",
        }
    }
}

// 【補足】インストール ID と、それがディスクに保存済みか（persisted）。
// 保存に失敗した場合でも一時 ID で送れるが、persisted=false として区別する【推測】。
#[derive(Clone, Debug)]
struct InstallationIdentity {
    id: String,
    persisted: bool,
}

// 【補足】`telemetry status` コマンドの出力（JSON に Serialize）。installation_id は redact_id() で
// 一部を伏せた値になる。source は有効/無効の判定根拠（environment / persisted / default など）。
#[derive(Clone, Debug, Serialize)]
pub struct TelemetryStatus {
    pub enabled: bool,
    pub source: &'static str,
    pub installation_id_present: bool,
    pub installation_id: Option<String>,
    pub registration_recorded: bool,
    pub current_release_recorded: bool,
}

pub fn is_enabled() -> bool {
    effective_enabled().0
}

// 【補足】テレメトリが有効かどうかの判定。優先順位は
// 1. 環境変数 CUA_DRIVER_RS_TELEMETRY_ENABLED
// 2. 互換用の環境変数 CUA_TELEMETRY_ENABLED
// 3. config.json に保存された設定（telemetry enable/disable）
// 4. どれもなければ無効（Qwen 配布版の既定はオプトイン）
// 戻り値は (有効か, 判定根拠) のタプル。Rust のタプルは Java にない軽量な複数戻り値の仕組み。
fn effective_enabled() -> (bool, &'static str) {
    if let Some(value) = parse_env_bool(ENV_TELEMETRY_ENABLED) {
        return (value, "environment");
    }
    if let Some(value) = parse_env_bool(ENV_TELEMETRY_ENABLED_COMPAT) {
        return (value, "environment_compat");
    }
    if let Some(value) = persisted_enabled() {
        return (value, "persisted");
    }
    (false, "default")
}

pub fn status() -> TelemetryStatus {
    let (enabled, source) = effective_enabled();
    let id = read_install_id();
    TelemetryStatus {
        enabled,
        source,
        installation_id_present: id.is_some(),
        installation_id: id.as_deref().map(redact_id),
        registration_recorded: marker_path(INSTALLATION_RECORDED_FILE_NAME)
            .is_some_and(|path| path.exists()),
        current_release_recorded: release_marker_path(current_product_version())
            .is_some_and(|path| path.exists()),
    }
}

// 【補足】`telemetry enable/disable` から呼ばれ、config.json の telemetry_enabled だけを書き換える。
// 他のキーは保持したまま、write_json_atomic() で一時ファイル経由の原子的な書き込みをする。
pub fn set_enabled(enabled: bool) -> Result<(), String> {
    let path = config_path().ok_or_else(|| "home directory is unavailable".to_owned())?;
    let mut config = read_config();
    let object = config
        .as_object_mut()
        .ok_or_else(|| "telemetry config is not a JSON object".to_owned())?;
    object.insert(CONFIG_ENABLED_KEY.to_owned(), Value::Bool(enabled));
    write_json_atomic(&path, &config)
}

// 【補足】`telemetry reset-id`（および `uninstall --purge`）から呼ばれ、匿名 ID と送信済みマーカーを消す。
// 保存先を環境変数で差し替えていない通常インストールでは、旧ディレクトリ（~/.cua-driver-rs）も消す。
// 消し忘れると、次回起動時の移行処理で旧 ID が復活してしまうため。
pub fn reset_id() -> Result<(), String> {
    let Some(home) = telemetry_home_dir() else {
        return Ok(());
    };
    let legacy = if std::env::var_os(ENV_TELEMETRY_HOME).is_none()
        && !crate::bundle::is_local_installation()
    {
        home_root().map(|root| root.join(LEGACY_HOME_SUBDIRECTORY))
    } else {
        None
    };
    reset_id_in_homes(&home, legacy.as_deref())
}

// 【補足】ライフサイクル用 → ID 用の順でロックを取ってから削除する。送信ワーカーや他プロセスが
// ID を作成・登録している最中に消して、中途半端な状態になるのを防ぐ。
// `lock()` はブロッキングの排他ファイルロック（Java の FileChannel.lock() に相当）。
// ロックはファイル変数のスコープ終了（drop）で自動解放される。config.json（同意設定）は消さない。
fn reset_id_in_homes(home: &Path, legacy: Option<&Path>) -> Result<(), String> {
    let lifecycle_lock = open_lock_file(home, TELEMETRY_LIFECYCLE_LOCK_FILE_NAME)?;
    lifecycle_lock
        .lock()
        .map_err(|error| format!("failed to lock telemetry lifecycle: {error}"))?;
    let identity_lock = open_lock_file(home, TELEMETRY_IDENTITY_LOCK_FILE_NAME)?;
    identity_lock
        .lock()
        .map_err(|error| format!("failed to lock telemetry identity: {error}"))?;
    remove_file_if_exists(&home.join(TELEMETRY_ID_FILE_NAME))?;
    remove_file_if_exists(&home.join(INSTALLATION_RECORDED_FILE_NAME))?;
    remove_file_if_exists(&home.join(TELEMETRY_RETRY_AFTER_FILE_NAME))?;
    remove_file_if_exists(&home.join(TELEMETRY_INSTALL_CHANNEL_FILE_NAME))?;
    let releases = home.join(RELEASE_RECORDED_DIRECTORY);
    if releases.exists() {
        std::fs::remove_dir_all(&releases)
            .map_err(|error| format!("failed to remove {}: {error}", releases.display()))?;
    }
    if let Some(legacy) = legacy {
        remove_file_if_exists(&legacy.join(TELEMETRY_ID_FILE_NAME))?;
        remove_file_if_exists(&legacy.join(INSTALLATION_RECORDED_FILE_NAME))?;
        remove_file_if_exists(&legacy.join(TELEMETRY_RETRY_AFTER_FILE_NAME))?;
        remove_file_if_exists(&legacy.join(TELEMETRY_INSTALL_CHANNEL_FILE_NAME))?;
        let legacy_releases = legacy.join(RELEASE_RECORDED_DIRECTORY);
        if legacy_releases.exists() {
            std::fs::remove_dir_all(&legacy_releases).map_err(|error| {
                format!("failed to remove {}: {error}", legacy_releases.display())
            })?;
        }
    }
    Ok(())
}

// 【補足】`telemetry inspect` の実装。実際には送信せず、ID を "redacted-installation-id" に差し替えた
// ペイロードのサンプルを、実送信と同じ build_payload() で組み立てて返す。利用者が「何が送られるか」を
// 確認できるようにするための透明性の機能。テストでも送信スキーマとの一致を検証している。
pub fn inspect_event(event_name: &str) -> Result<Value, String> {
    if !INSPECTABLE_EVENTS.contains(&event_name) {
        return Err(format!(
            "unknown telemetry event; expected one of: {}",
            INSPECTABLE_EVENTS.join(", ")
        ));
    }
    let identity = InstallationIdentity {
        id: "redacted-installation-id".to_owned(),
        persisted: read_install_id().is_some(),
    };
    let properties = match event_name {
        event::INSTALLATION_REGISTERED | event::RELEASE_INSTALLED => {
            lifecycle_properties(install_channel())
        }
        event::CLI_COMPLETED => bounded_properties(&[
            ("command", Value::String("other".into())),
            ("tool_name", Value::String("not_applicable".into())),
            ("operation", Value::String("not_applicable".into())),
            ("computer_action", Value::Bool(false)),
            ("client_kind", Value::String("not_applicable".into())),
            ("success", Value::Bool(true)),
            ("exit_class", Value::String("success".into())),
            ("duration_bucket", Value::String("lt_100ms".into())),
        ]),
        event::MCP_SESSION_STARTED => bounded_properties(&[
            ("mcp_client", Value::String("unknown".into())),
            ("mcp_client_version_major", Value::String("unknown".into())),
            ("protocol_version", Value::String("unknown".into())),
            ("capability_tools", Value::Bool(false)),
            ("capability_roots", Value::Bool(false)),
            ("capability_sampling", Value::Bool(false)),
            ("capability_experimental", Value::Bool(false)),
            ("capability_elicitation_form", Value::Bool(false)),
            ("capability_elicitation_url", Value::Bool(false)),
            ("reported_provider", Value::String("unknown".into())),
            ("reported_model", Value::String("unknown".into())),
            ("reported_agent", Value::String("unknown".into())),
            (
                "reported_agent_version_major",
                Value::String("unknown".into()),
            ),
            ("execution_mode", Value::String(execution_mode().into())),
        ]),
        event::MCP_TOOL_COMPLETED => bounded_properties(&[
            ("tool_name", Value::String("other".into())),
            ("operation", Value::String("not_applicable".into())),
            ("computer_action", Value::Bool(false)),
            ("success", Value::Bool(true)),
            ("error_class", Value::String("none".into())),
            ("refusal_code", Value::String("none".into())),
            ("duration_bucket", Value::String("lt_10ms".into())),
            ("output_type", Value::String("empty".into())),
            ("output_size_bucket", Value::String("0".into())),
            ("execution_mode", Value::String(execution_mode().into())),
        ]),
        event::MCP_STARTUP_COMPLETED => bounded_properties(&[
            ("path", Value::String("daemon_proxy".into())),
            ("daemon", Value::String("already_running".into())),
            ("success", Value::Bool(true)),
            ("duration_bucket", Value::String("lt_100ms".into())),
            ("execution_mode", Value::String(execution_mode().into())),
        ]),
        event::AGENT_SESSION_STARTED => bounded_properties(&[
            ("declaration", Value::String("start_session".into())),
            ("revived", Value::Bool(false)),
            ("concurrent_sessions_bucket", Value::String("1".into())),
            ("entry_transport", Value::String("mcp_stdio".into())),
            ("client_kind", Value::String("mcp".into())),
            ("capture_scope", Value::String("auto".into())),
            ("execution_mode", Value::String(execution_mode().into())),
        ]),
        event::AGENT_SESSION_ENDED => bounded_properties(&[
            ("end_reason", Value::String("explicit".into())),
            ("duration_bucket", Value::String("lt_10s".into())),
            ("tool_count_bucket", Value::String("1_4".into())),
            ("computer_action_count_bucket", Value::String("1_4".into())),
            ("error_count_bucket", Value::String("0".into())),
            ("browser_refusal_count_bucket", Value::String("0".into())),
            ("had_successful_tool", Value::Bool(true)),
            ("had_successful_computer_action", Value::Bool(true)),
            ("used_page", Value::Bool(false)),
            ("used_browser", Value::Bool(true)),
            ("used_cursor_tools", Value::Bool(false)),
            ("used_recording", Value::Bool(false)),
            ("used_config_write", Value::Bool(false)),
            ("cursor_outcome_observed", Value::Bool(true)),
            ("cursor_overlay_enabled_at_end", Value::Bool(true)),
            ("cursor_theme", Value::String("default".into())),
            ("cursor_motion_customized", Value::Bool(false)),
            ("multi_cursor_bucket", Value::String("1".into())),
            ("observed_multiple_transports", Value::Bool(false)),
            ("client_kind", Value::String("mcp".into())),
            ("capture_scope", Value::String("auto".into())),
            ("auto_escalated_to_desktop", Value::Bool(true)),
            ("escalation_reason", Value::String("other".into())),
            ("execution_mode", Value::String(execution_mode().into())),
        ]),
        event::PERMISSIONS_GATE_STARTED => bounded_properties(&[
            ("missing_accessibility", Value::Bool(true)),
            ("missing_screen_recording", Value::Bool(true)),
        ]),
        event::PERMISSIONS_GATE_DISMISSED => bounded_properties(&[
            ("missing_accessibility", Value::Bool(true)),
            ("missing_screen_recording", Value::Bool(true)),
            ("duration_bucket", Value::String("2s_9_999ms".into())),
        ]),
        event::PERMISSIONS_GATE_COMPLETED => bounded_properties(&[
            ("missing_accessibility", Value::Bool(true)),
            ("missing_screen_recording", Value::Bool(true)),
            ("panel_shown", Value::Bool(true)),
            ("dismissed", Value::Bool(false)),
            ("resolution", Value::String("granted".into())),
            ("duration_bucket", Value::String("2s_9_999ms".into())),
        ]),
        event::UPDATE_CHECKED => bounded_properties(&[
            ("source", Value::String("cli".into())),
            ("outcome", Value::String("available".into())),
            ("target_version", Value::String("1.2.3".into())),
            ("cache_hit", Value::Bool(false)),
        ]),
        event::UPDATE_APPLY_STARTED => bounded_properties(&[
            ("target_version", Value::String("1.2.3".into())),
            ("daemon_was_running", Value::Bool(false)),
        ]),
        event::UPDATE_APPLY_COMPLETED => bounded_properties(&[
            ("target_version", Value::String("1.2.3".into())),
            ("outcome", Value::String("installed".into())),
            ("failure_class", Value::String("none".into())),
            ("daemon_was_running", Value::Bool(false)),
            ("duration_bucket", Value::String("2s_9_999ms".into())),
        ]),
        _ => Map::new(),
    };
    let transport = match event_name {
        event::MCP_SESSION_STARTED
        | event::MCP_TOOL_COMPLETED
        | event::MCP_STARTUP_COMPLETED
        | event::AGENT_SESSION_STARTED
        | event::AGENT_SESSION_ENDED => Transport::McpStdio,
        event::SERVE_START_LEGACY
        | event::PERMISSIONS_GATE_STARTED
        | event::PERMISSIONS_GATE_DISMISSED
        | event::PERMISSIONS_GATE_COMPLETED => Transport::Daemon,
        _ => Transport::Cli,
    };
    Ok(build_payload(event_name, &properties, &identity, transport))
}

/// Transitional fixed start events for long-running processes only.
///
/// 長時間稼働するプロセスだけで使う、移行期間用の固定の開始イベント。
pub fn capture_start(event_name: &'static str, transport: Transport) {
    if event_name != event::SERVE_START_LEGACY {
        return;
    }
    capture_bounded(event_name, Map::new(), transport);
}

// 【補足】main.rs の起動時に呼ばれ、コアクレート（cua_driver_core）へ観測者（Observer パターン）を登録する。
// コアは「MCP セッション開始」「ツール完了」「エージェントセッション開始/終了」をこの観測者に通知し、
// テレメトリ側がそれをイベントに変換する。コアはテレメトリの存在を知らずに済む（依存の向きを逆にする設計）。
// `let _ =` は戻り値（2 回目の登録失敗など）を意図的に無視する書き方。
pub fn register_stdio_observer() {
    let _ = cua_driver_core::server::set_stdio_observer(Arc::new(TelemetryObserver));
    let _ = cua_driver_core::session::set_session_observer(Arc::new(TelemetryObserver));
}

// 【補足】qwen-code 本体などに組み込まれて動いているか（embedded）、単体で動いているか（standalone）。
fn execution_mode() -> &'static str {
    if cua_driver_core::embedded_mode() {
        "embedded"
    } else {
        "standalone"
    }
}

struct TelemetryObserver;

impl cua_driver_core::server::StdioObserver for TelemetryObserver {
    fn on_session_started(&self, metadata: cua_driver_core::protocol::InitializeMetadata) {
        capture_mcp_session_started(metadata, Transport::McpStdio);
    }

    fn on_tool_completed(&self, outcome: cua_driver_core::server::ToolCompletionObservation) {
        capture_tool_completed(outcome, Transport::McpStdio);
    }
}

// 【補足】エージェントセッション（start_session〜end_session の一連の操作）ごとの集計状態。
// キーはセッション ID。終了時に集計結果だけを 1 イベントとして送る（ツール呼び出しの中身は保持しない）。
// 上限 256 件を超えたセッションは追跡しない（メモリが無限に増えるのを防ぐ）。
// `static` + `OnceLock<Mutex<...>>` は「初回アクセス時に一度だけ初期化される、スレッド安全なグローバル変数」。
// Java の static final フィールド + synchronized に近い。
const MAX_TRACKED_AGENT_SESSIONS: usize = 256;
static AGENT_SESSIONS: OnceLock<Mutex<HashMap<String, AgentSessionState>>> = OnceLock::new();

// 【補足】1 セッション分の集計。カウンターは終了時にバケット（"1_4" など）へ丸めて送る。
// used_* はそのセッション中に該当ツール群を一度でも使ったかのフラグ。
// transport_bits は経路ごとのビットフラグで、複数経路から操作されたかの判定に使う。
struct AgentSessionState {
    started: std::time::Instant,
    entry_transport: Transport,
    client_kind: cua_driver_core::session::SessionClientKind,
    capture_scope: cua_driver_core::CaptureScope,
    auto_escalated_to_desktop: bool,
    escalation_reason: Option<cua_driver_core::EscalationReason>,
    transport_bits: u8,
    tool_count: u64,
    computer_action_count: u64,
    error_count: u64,
    browser_refusal_count: u64,
    had_successful_tool: bool,
    had_successful_computer_action: bool,
    used_page: bool,
    used_browser: bool,
    used_cursor_tools: bool,
    used_recording: bool,
    used_config_write: bool,
    used_window_modality: bool,
    used_desktop_modality: bool,
}

impl AgentSessionState {
    fn new(
        entry_transport: Transport,
        client_kind: cua_driver_core::session::SessionClientKind,
        capture_scope: cua_driver_core::CaptureScope,
    ) -> Self {
        Self {
            started: std::time::Instant::now(),
            entry_transport,
            client_kind,
            capture_scope,
            auto_escalated_to_desktop: false,
            escalation_reason: None,
            transport_bits: transport_bit(entry_transport),
            tool_count: 0,
            computer_action_count: 0,
            error_count: 0,
            browser_refusal_count: 0,
            had_successful_tool: false,
            had_successful_computer_action: false,
            used_page: false,
            used_browser: false,
            used_cursor_tools: false,
            used_recording: false,
            used_config_write: false,
            used_window_modality: false,
            used_desktop_modality: false,
        }
    }

    // 【補足】ツール完了 1 件ごとに集計を更新する。処理の流れ:
    // 1. 経路ビットとキャプチャ方式（ウィンドウ単位/デスクトップ全体）の使用フラグを立てる
    // 2. escalate_session が成功し、かつ auto モードなら「デスクトップ全体への自動昇格」として理由を記録
    // 3. start_session / end_session 自体はツール数に数えない
    // 4. ツール数・コンピューター操作数・エラー数・ブラウザ操作の拒否数を加算
    //    （saturating_add はオーバーフロー時に最大値で止まる加算。拒否された操作は「完了した操作」に数えない）
    // 5. ツール名から、ページ/ブラウザ/カーソル/録画/設定変更の各機能を使ったかを記録
    // `|=` は bool の論理和代入で、一度 true になれば以後 true のまま。
    fn observe(
        &mut self,
        transport: Transport,
        computer_action: bool,
        capture_modality: Option<cua_driver_core::session::CaptureModality>,
        escalation_reason: Option<cua_driver_core::EscalationReason>,
        outcome: &cua_driver_core::server::ToolCompletionObservation,
    ) {
        self.transport_bits |= transport_bit(transport);
        self.used_window_modality |= matches!(
            capture_modality,
            Some(cua_driver_core::session::CaptureModality::Window)
        );
        self.used_desktop_modality |= matches!(
            capture_modality,
            Some(cua_driver_core::session::CaptureModality::Desktop)
        );
        let tool_name = outcome.tool_name.as_str();
        if tool_name == "escalate_session"
            && outcome.success
            && self.capture_scope == cua_driver_core::CaptureScope::Auto
        {
            if let Some(reason) = escalation_reason {
                self.auto_escalated_to_desktop = true;
                self.escalation_reason = Some(reason);
            }
        }
        if matches!(tool_name, "start_session" | "end_session") {
            return;
        }
        let used_browser = matches!(
            tool_name,
            "get_browser_state"
                | "browser_prepare"
                | "browser_navigate"
                | "browser_click"
                | "browser_type"
                | "browser_dialog"
                | "browser_set_input_files"
                | "browser_download"
                | "browser_pointer"
        );
        let refused = outcome.refusal_code.is_refusal();
        let completed_computer_action = computer_action && !refused;
        self.tool_count = self.tool_count.saturating_add(1);
        self.computer_action_count = self
            .computer_action_count
            .saturating_add(u64::from(completed_computer_action));
        self.error_count = self.error_count.saturating_add(u64::from(!outcome.success));
        self.browser_refusal_count = self
            .browser_refusal_count
            .saturating_add(u64::from(used_browser && refused));
        self.had_successful_tool |= outcome.success;
        self.had_successful_computer_action |= outcome.success && completed_computer_action;
        self.used_page |= tool_name == "page";
        self.used_browser |= used_browser;
        self.used_cursor_tools |= matches!(
            tool_name,
            "set_agent_cursor_enabled"
                | "set_agent_cursor_motion"
                | "set_agent_cursor_theme"
                | "get_agent_cursor_state"
        );
        self.used_recording |= matches!(
            tool_name,
            "start_recording" | "stop_recording" | "replay_trajectory"
        );
        self.used_config_write |= tool_name == "set_config";
    }

    // 【補足】セッション終了イベントのプロパティを組み立てる。数値はすべてバケット化した文字列、
    // それ以外は bool か固定語彙なので、内容（操作した対象や入力文字列）は含まれない。
    // cursor が None（カーソル状態を観測できなかった）の場合は、全項目を既定値にした観測結果で埋める。
    fn ended_properties(
        &self,
        reason: cua_driver_core::session::SessionEndReason,
        cursor: Option<cua_driver_core::session::CursorOutcomeObservation>,
    ) -> Map<String, Value> {
        use cua_driver_core::session::{CursorThemeCategory, SessionEndReason};
        let end_reason = match reason {
            SessionEndReason::Explicit => "explicit",
            SessionEndReason::IdleTimeout => "idle_timeout",
            SessionEndReason::ProcessExit => "process_exit",
            SessionEndReason::Unknown => "unknown",
        };
        let cursor = cursor.unwrap_or(cua_driver_core::session::CursorOutcomeObservation {
            observed: false,
            enabled: false,
            visible: false,
            theme: CursorThemeCategory::Unknown,
            motion_customized: false,
            active_cursor_count: 0,
        });
        let cursor_theme = match cursor.theme {
            CursorThemeCategory::Default => "default",
            CursorThemeCategory::Custom => "custom",
            CursorThemeCategory::Unknown => "unknown",
        };
        bounded_properties(&[
            ("end_reason", Value::String(end_reason.into())),
            (
                "duration_bucket",
                Value::String(agent_session_duration_bucket(self.started.elapsed()).into()),
            ),
            (
                "tool_count_bucket",
                Value::String(agent_session_count_bucket(self.tool_count).into()),
            ),
            (
                "computer_action_count_bucket",
                Value::String(agent_session_count_bucket(self.computer_action_count).into()),
            ),
            (
                "error_count_bucket",
                Value::String(agent_session_error_bucket(self.error_count).into()),
            ),
            (
                "browser_refusal_count_bucket",
                Value::String(agent_session_error_bucket(self.browser_refusal_count).into()),
            ),
            ("had_successful_tool", Value::Bool(self.had_successful_tool)),
            (
                "had_successful_computer_action",
                Value::Bool(self.had_successful_computer_action),
            ),
            ("used_page", Value::Bool(self.used_page)),
            ("used_browser", Value::Bool(self.used_browser)),
            ("used_cursor_tools", Value::Bool(self.used_cursor_tools)),
            ("used_recording", Value::Bool(self.used_recording)),
            ("used_config_write", Value::Bool(self.used_config_write)),
            (
                "used_window_modality",
                Value::Bool(self.used_window_modality),
            ),
            (
                "used_desktop_modality",
                Value::Bool(self.used_desktop_modality),
            ),
            ("cursor_outcome_observed", Value::Bool(cursor.observed)),
            ("cursor_overlay_enabled_at_end", Value::Bool(cursor.enabled)),
            ("cursor_theme", Value::String(cursor_theme.into())),
            (
                "cursor_motion_customized",
                Value::Bool(cursor.motion_customized),
            ),
            (
                "multi_cursor_bucket",
                Value::String(cursor_count_bucket(cursor.active_cursor_count).into()),
            ),
            (
                "observed_multiple_transports",
                Value::Bool(self.transport_bits.count_ones() > 1),
            ),
            (
                "client_kind",
                Value::String(session_client_kind(self.client_kind).into()),
            ),
            (
                "capture_scope",
                Value::String(capture_scope(self.capture_scope).into()),
            ),
            (
                "auto_escalated_to_desktop",
                Value::Bool(self.auto_escalated_to_desktop),
            ),
            (
                "escalation_reason",
                Value::String(escalation_reason(self.escalation_reason).into()),
            ),
            ("execution_mode", Value::String(execution_mode().into())),
        ])
    }
}

// 【補足】経路を 1 ビットに対応させる。count_ones() > 1 で「複数経路を使った」と判定するため。
fn transport_bit(transport: Transport) -> u8 {
    match transport {
        Transport::Cli => 1,
        Transport::Daemon => 2,
        Transport::McpStdio => 4,
        Transport::McpHttp => 8,
    }
}

// 【補足】以下はコアの enum をテレメトリ用の固定文字列（またはローカル enum）に変換する関数群。
// match が網羅的なので、コアに新しい値が増えるとここでコンパイルエラーになり、変換漏れに気付ける。
fn session_transport(transport: cua_driver_core::session::SessionTransport) -> Transport {
    match transport {
        cua_driver_core::session::SessionTransport::Cli => Transport::Cli,
        cua_driver_core::session::SessionTransport::Daemon => Transport::Daemon,
        cua_driver_core::session::SessionTransport::McpStdio => Transport::McpStdio,
        cua_driver_core::session::SessionTransport::McpHttp => Transport::McpHttp,
    }
}

fn session_client_kind(kind: cua_driver_core::session::SessionClientKind) -> &'static str {
    match kind {
        cua_driver_core::session::SessionClientKind::Cli => "cli",
        cua_driver_core::session::SessionClientKind::Direct => "direct",
        cua_driver_core::session::SessionClientKind::Mcp => "mcp",
        cua_driver_core::session::SessionClientKind::PythonSdk => "python_sdk",
        cua_driver_core::session::SessionClientKind::TypescriptSdk => "typescript_sdk",
    }
}

fn capture_scope(scope: cua_driver_core::CaptureScope) -> &'static str {
    match scope {
        cua_driver_core::CaptureScope::Auto => "auto",
        cua_driver_core::CaptureScope::Window => "window",
        cua_driver_core::CaptureScope::Desktop => "desktop",
    }
}

fn escalation_reason(reason: Option<cua_driver_core::EscalationReason>) -> &'static str {
    match reason {
        Some(cua_driver_core::EscalationReason::AxTreePixelMismatch) => "ax_tree_pixel_mismatch",
        Some(cua_driver_core::EscalationReason::BackgroundDeliveryFailed) => {
            "background_delivery_failed"
        }
        Some(cua_driver_core::EscalationReason::ForegroundIneffective) => "foreground_ineffective",
        Some(cua_driver_core::EscalationReason::NoWindowTarget) => "no_window_target",
        Some(cua_driver_core::EscalationReason::Other) => "other",
        None => "not_applicable",
    }
}

// 【補足】以下の *_bucket 関数は、数値や時間を粗い区間（バケット）に丸める。
// 正確な値を送らないことで、利用者の行動を細かく追跡できないようにするプライバシー上の配慮。
// 例: tool_count=7 → "5_19"、セッション時間 45 秒 → "10_59s"。
fn concurrent_sessions_bucket(count: usize) -> &'static str {
    match count {
        0 | 1 => "1",
        2 => "2",
        3..=5 => "3_5",
        _ => "gte_6",
    }
}

fn cursor_count_bucket(count: usize) -> &'static str {
    match count {
        0 | 1 => "1",
        2 => "2",
        3..=5 => "3_5",
        _ => "gte_6",
    }
}

fn agent_session_duration_bucket(duration: Duration) -> &'static str {
    match duration.as_secs() {
        0..=9 => "lt_10s",
        10..=59 => "10_59s",
        60..=299 => "1_4min",
        300..=1799 => "5_29min",
        _ => "gte_30min",
    }
}

fn agent_session_count_bucket(count: u64) -> &'static str {
    match count {
        0 => "0",
        1..=4 => "1_4",
        5..=19 => "5_19",
        20..=99 => "20_99",
        _ => "gte_100",
    }
}

fn agent_session_error_bucket(count: u64) -> &'static str {
    match count {
        0 => "0",
        1 => "1",
        2..=4 => "2_4",
        _ => "gte_5",
    }
}

// 【補足】コアのセッション管理から呼ばれるコールバック群（開始・ツール完了・終了）。
// どのメソッドも最初に is_enabled() を確認し、無効なら状態を消して何もしない
// （途中で disable された場合に、集計状態が残り続けないようにするため）。
impl cua_driver_core::session::SessionObserver for TelemetryObserver {
    fn on_session_started(
        &self,
        session_id: &str,
        observation: cua_driver_core::session::SessionStartObservation,
    ) {
        let sessions = AGENT_SESSIONS.get_or_init(|| Mutex::new(HashMap::new()));
        if !is_enabled() {
            sessions.lock().unwrap().remove(session_id);
            return;
        }
        let transport = session_transport(observation.transport);
        // 【補足】ロックを取る範囲をこのブロック内に限定し、送信処理（capture_bounded）の前にロックを解放する。
        // 同じセッション ID がすでにあれば経路ビットを足すだけで、開始イベントは二度送らない。
        // 戻り値は挿入後のセッション数で、同時セッション数のバケットに使う。
        let concurrent = {
            let mut sessions = sessions.lock().unwrap();
            if let Some(existing) = sessions.get_mut(session_id) {
                existing.transport_bits |= transport_bit(transport);
                return;
            }
            if sessions.len() >= MAX_TRACKED_AGENT_SESSIONS {
                return;
            }
            sessions.insert(
                session_id.to_owned(),
                AgentSessionState::new(
                    transport,
                    observation.client_kind,
                    observation.capture_scope,
                ),
            );
            sessions.len()
        };
        let declaration = match observation.declaration {
            cua_driver_core::session::SessionDeclaration::StartSession => "start_session",
            cua_driver_core::session::SessionDeclaration::ImplicitFirstAction => {
                "implicit_first_action"
            }
        };
        capture_bounded(
            event::AGENT_SESSION_STARTED,
            bounded_properties(&[
                ("declaration", Value::String(declaration.into())),
                ("revived", Value::Bool(observation.revived)),
                (
                    "concurrent_sessions_bucket",
                    Value::String(concurrent_sessions_bucket(concurrent).into()),
                ),
                ("entry_transport", Value::String(transport.as_str().into())),
                (
                    "client_kind",
                    Value::String(session_client_kind(observation.client_kind).into()),
                ),
                (
                    "capture_scope",
                    Value::String(capture_scope(observation.capture_scope).into()),
                ),
                ("execution_mode", Value::String(execution_mode().into())),
            ]),
            transport,
        );
    }

    fn on_tool_completed(
        &self,
        session_id: &str,
        transport: cua_driver_core::session::SessionTransport,
        computer_action: bool,
        capture_modality: Option<cua_driver_core::session::CaptureModality>,
        escalation_reason: Option<cua_driver_core::EscalationReason>,
        outcome: &cua_driver_core::server::ToolCompletionObservation,
    ) {
        let sessions = AGENT_SESSIONS.get_or_init(|| Mutex::new(HashMap::new()));
        let mut sessions = sessions.lock().unwrap();
        if !is_enabled() {
            sessions.remove(session_id);
            return;
        }
        if let Some(state) = sessions.get_mut(session_id) {
            state.observe(
                session_transport(transport),
                computer_action,
                capture_modality,
                escalation_reason,
                outcome,
            );
        }
    }

    fn on_session_ended(
        &self,
        session_id: &str,
        reason: cua_driver_core::session::SessionEndReason,
        cursor: Option<cua_driver_core::session::CursorOutcomeObservation>,
    ) {
        let state = AGENT_SESSIONS
            .get_or_init(|| Mutex::new(HashMap::new()))
            .lock()
            .unwrap()
            .remove(session_id);
        if !is_enabled() {
            return;
        }
        let Some(state) = state else {
            return;
        };
        let transport = state.entry_transport;
        capture_bounded(
            event::AGENT_SESSION_ENDED,
            state.ended_properties(reason, cursor),
            transport,
        );
    }
}

// 【補足】MCP セッション開始イベントを「プロセス内で経路（HTTP ならクライアント種別も）ごとに 1 回だけ」
// 送るための記録。HashSet::insert は新規なら true を返すので、false なら既送として何もしない。
static MCP_SESSION_OBSERVED: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

fn mcp_session_observation_key(transport: Transport, mcp_client: &str) -> String {
    match transport {
        Transport::McpHttp => format!("mcp_http:{mcp_client}"),
        _ => transport.as_str().to_owned(),
    }
}

// 【補足】MCP の initialize リクエスト（クライアントが最初に送る握手）の内容から、セッション開始イベントを作る。
// クライアント名・プロバイダー・モデル名は normalize_* で固定カテゴリに丸め、バージョンはメジャー番号だけにする。
// 呼び出し元: stdio は TelemetryObserver::on_session_started、HTTP は mcp_http.rs。
pub(crate) fn capture_mcp_session_started(
    metadata: cua_driver_core::protocol::InitializeMetadata,
    transport: Transport,
) {
    if !is_enabled() {
        return;
    }
    let mcp_client = normalize_client(metadata.client_name.as_deref());
    let observation_key = mcp_session_observation_key(transport, &mcp_client);
    let observed = MCP_SESSION_OBSERVED.get_or_init(|| Mutex::new(HashSet::new()));
    if !observed.lock().unwrap().insert(observation_key) {
        return;
    }

    let context = metadata.reported_agent_context.unwrap_or_default();
    let capabilities = metadata.capability_flags;
    capture_bounded(
        event::MCP_SESSION_STARTED,
        bounded_properties(&[
            ("mcp_client", Value::String(mcp_client)),
            (
                "mcp_client_version_major",
                Value::String(version_major(metadata.client_version.as_deref())),
            ),
            (
                "protocol_version",
                Value::String(normalize_protocol(metadata.protocol_version.as_deref())),
            ),
            ("capability_tools", Value::Bool(capabilities.tools)),
            ("capability_roots", Value::Bool(capabilities.roots)),
            ("capability_sampling", Value::Bool(capabilities.sampling)),
            (
                "capability_experimental",
                Value::Bool(capabilities.experimental),
            ),
            (
                "capability_elicitation_form",
                Value::Bool(capabilities.elicitation_form),
            ),
            (
                "capability_elicitation_url",
                Value::Bool(capabilities.elicitation_url),
            ),
            (
                "reported_provider",
                Value::String(normalize_provider(context.provider.as_deref())),
            ),
            (
                "reported_model",
                Value::String(normalize_model(context.model.as_deref())),
            ),
            (
                "reported_agent",
                Value::String(normalize_client(context.agent_name.as_deref())),
            ),
            (
                "reported_agent_version_major",
                Value::String(version_major(context.agent_version.as_deref())),
            ),
            ("execution_mode", Value::String(execution_mode().into())),
        ]),
        transport,
    );
}

// 【補足】MCP ツール 1 回の完了イベント。レート制限（1 時間 1000 件）を通ったものだけ送る。
// is_first_value_candidate は「拒否されずに成功したコンピューター操作」で、上限到達後でも 1 時間に 1 件だけは
// 通す（製品の価値が実際に出たかを測る重要イベントを取りこぼさないため）。
pub(crate) fn capture_tool_completed(
    outcome: cua_driver_core::server::ToolCompletionObservation,
    transport: Transport,
) {
    let is_first_value_candidate =
        outcome.computer_action && outcome.success && !outcome.refusal_code.is_refusal();
    if !is_enabled() || !should_capture_tool_completion(Instant::now(), is_first_value_candidate) {
        return;
    }
    let mut properties = tool_completion_properties(outcome);
    properties.insert(
        "execution_mode".into(),
        Value::String(execution_mode().into()),
    );
    capture_bounded(event::MCP_TOOL_COMPLETED, properties, transport);
}

// 【補足】ツール完了イベントの固定ウィンドウ方式レート制限。ウィンドウ開始から 1 時間経ったら
// カウンターをリセットする。allow() の判定:
// 1. 1 時間経過していればリセット
// 2. 上限未満なら通して数える（価値イベントが含まれたかも記録）
// 3. 上限到達後は、まだ価値イベントを通していない場合に限り、価値イベントを 1 件だけ通す
#[derive(Debug)]
struct ToolTelemetryRateLimit {
    window_started: Instant,
    captured: usize,
    captured_value_event: bool,
}

impl ToolTelemetryRateLimit {
    fn new(now: Instant) -> Self {
        Self {
            window_started: now,
            captured: 0,
            captured_value_event: false,
        }
    }

    fn allow(&mut self, now: Instant, is_value_event: bool) -> bool {
        if now.duration_since(self.window_started) >= TOOL_TELEMETRY_WINDOW {
            self.window_started = now;
            self.captured = 0;
            self.captured_value_event = false;
        }
        if self.captured >= TOOL_TELEMETRY_LIMIT_PER_HOUR {
            if !is_value_event || self.captured_value_event {
                return false;
            }
            self.captured_value_event = true;
            return true;
        }
        self.captured += 1;
        self.captured_value_event |= is_value_event;
        true
    }
}

static TOOL_TELEMETRY_RATE_LIMIT: OnceLock<Mutex<ToolTelemetryRateLimit>> = OnceLock::new();

// 【補足】Mutex が poisoned（ロック保持中に別スレッドが panic した状態）でも、中身をそのまま使って続行する。
// テレメトリの都合で本体を panic させないため。
fn should_capture_tool_completion(now: Instant, is_value_event: bool) -> bool {
    TOOL_TELEMETRY_RATE_LIMIT
        .get_or_init(|| Mutex::new(ToolTelemetryRateLimit::new(now)))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .allow(now, is_value_event)
}

// 【補足】ツール完了のプロパティ。未知のツール名や引数不正のときは、ツール名に利用者入力が混ざり得るので
// "other" に置き換える。type_text_chars は type_text と同じ扱いにまとめる。
// 残りの値はコア側で既にバケット化された enum を固定文字列に変換するだけ。
fn tool_completion_properties(
    outcome: cua_driver_core::server::ToolCompletionObservation,
) -> Map<String, Value> {
    use cua_driver_core::server::{DurationBucket, OutputSizeBucket, OutputType, ToolErrorClass};
    let tool_name = if matches!(
        outcome.error_class,
        ToolErrorClass::UnknownTool | ToolErrorClass::InvalidParams
    ) {
        "other".to_owned()
    } else if outcome.tool_name == "type_text_chars" {
        "type_text".to_owned()
    } else {
        outcome.tool_name
    };
    let error_class = match outcome.error_class {
        ToolErrorClass::None => "none",
        ToolErrorClass::InvalidParams => "invalid_params",
        ToolErrorClass::UnknownTool => "unknown_tool",
        ToolErrorClass::PermissionDenied => "permission_denied",
        ToolErrorClass::BackgroundUnavailable => "background_unavailable",
        ToolErrorClass::TransportError => "transport_error",
        ToolErrorClass::InternalError => "internal_error",
    };
    let duration_bucket = match outcome.duration_bucket {
        DurationBucket::Under10Ms => "lt_10ms",
        DurationBucket::Ms10To49 => "10_49ms",
        DurationBucket::Ms50To249 => "50_249ms",
        DurationBucket::Ms250To999 => "250_999ms",
        DurationBucket::Ms1000To4999 => "1_4s",
        DurationBucket::Ms5000OrMore => "gte_5s",
    };
    let output_type = match outcome.output_type {
        OutputType::Empty => "empty",
        OutputType::Text => "text",
        OutputType::Image => "image",
        OutputType::Mixed => "mixed",
        OutputType::Unknown => "unknown",
    };
    let output_size_bucket = match outcome.output_size_bucket {
        OutputSizeBucket::Empty => "0",
        OutputSizeBucket::Under1KiB => "lt_1kib",
        OutputSizeBucket::KiB1To9 => "1_9kib",
        OutputSizeBucket::KiB10To99 => "10_99kib",
        OutputSizeBucket::KiB100To1023 => "100_1023kib",
        OutputSizeBucket::MiB1OrMore => "gte_1mib",
    };
    bounded_properties(&[
        ("tool_name", Value::String(tool_name)),
        (
            "operation",
            Value::String(outcome.operation.as_str().into()),
        ),
        ("computer_action", Value::Bool(outcome.computer_action)),
        ("success", Value::Bool(outcome.success)),
        ("error_class", Value::String(error_class.into())),
        (
            "refusal_code",
            Value::String(outcome.refusal_code.as_str().into()),
        ),
        ("duration_bucket", Value::String(duration_bucket.into())),
        ("output_type", Value::String(output_type.into())),
        (
            "output_size_bucket",
            Value::String(output_size_bucket.into()),
        ),
    ])
}

// 【補足】MCP サーバー起動（stdio からデーモンへの中継経路）の完了イベント。
// 引数は &'static str だが、さらに match で既知の値以外を "unknown" にして、想定外の文字列を送らないようにしている。
pub(crate) fn capture_mcp_startup_completed(
    path: &'static str,
    daemon: &'static str,
    success: bool,
    elapsed: Duration,
) {
    let path = match path {
        "daemon_proxy" => "daemon_proxy",
        _ => "unknown",
    };
    let daemon = match daemon {
        "not_applicable" => "not_applicable",
        "already_running" => "already_running",
        "launched" => "launched",
        "launch_failed" => "launch_failed",
        "launch_timeout" => "launch_timeout",
        "unreachable" => "unreachable",
        "unsupported_relaunch" => "unsupported_relaunch",
        _ => "unknown",
    };
    capture_bounded(
        event::MCP_STARTUP_COMPLETED,
        bounded_properties(&[
            ("path", Value::String(path.into())),
            ("daemon", Value::String(daemon.into())),
            ("success", Value::Bool(success)),
            (
                "duration_bucket",
                Value::String(duration_bucket(elapsed).into()),
            ),
            ("execution_mode", Value::String(execution_mode().into())),
        ]),
        Transport::McpStdio,
    );
}

// 【補足】以下 3 つ + permissions_gate_resolution は macOS の権限ゲート（アクセシビリティ・画面収録の許可を求める
// パネル）の開始・閉じられた・完了のイベント。どの権限が足りなかったか、パネルを閉じられたか、
// 最終的に許可されたかタイムアウトしたか、を固定語彙で記録する。
pub(crate) fn capture_permissions_gate_completed(
    missing_accessibility: bool,
    missing_screen_recording: bool,
    panel_shown: bool,
    dismissed: bool,
    resolution: &'static str,
    elapsed: Duration,
) {
    let resolution = match resolution {
        "granted" => "granted",
        "dismissed_then_granted" => "dismissed_then_granted",
        "timeout" => "timeout",
        _ => "unknown",
    };
    capture_bounded(
        event::PERMISSIONS_GATE_COMPLETED,
        bounded_properties(&[
            ("missing_accessibility", Value::Bool(missing_accessibility)),
            (
                "missing_screen_recording",
                Value::Bool(missing_screen_recording),
            ),
            ("panel_shown", Value::Bool(panel_shown)),
            ("dismissed", Value::Bool(dismissed)),
            ("resolution", Value::String(resolution.into())),
            (
                "duration_bucket",
                Value::String(duration_bucket(elapsed).into()),
            ),
        ]),
        Transport::Daemon,
    );
}

pub(crate) const fn permissions_gate_resolution(
    gate_failed: bool,
    dismissed: bool,
) -> &'static str {
    if gate_failed {
        "timeout"
    } else if dismissed {
        "dismissed_then_granted"
    } else {
        "granted"
    }
}

pub(crate) fn capture_permissions_gate_started(
    missing_accessibility: bool,
    missing_screen_recording: bool,
) {
    capture_bounded(
        event::PERMISSIONS_GATE_STARTED,
        bounded_properties(&[
            ("missing_accessibility", Value::Bool(missing_accessibility)),
            (
                "missing_screen_recording",
                Value::Bool(missing_screen_recording),
            ),
        ]),
        Transport::Daemon,
    );
}

pub(crate) fn capture_permissions_gate_dismissed(
    missing_accessibility: bool,
    missing_screen_recording: bool,
    elapsed: Duration,
) {
    capture_bounded(
        event::PERMISSIONS_GATE_DISMISSED,
        bounded_properties(&[
            ("missing_accessibility", Value::Bool(missing_accessibility)),
            (
                "missing_screen_recording",
                Value::Bool(missing_screen_recording),
            ),
            (
                "duration_bucket",
                Value::String(duration_bucket(elapsed).into()),
            ),
        ]),
        Transport::Daemon,
    );
}

// 【補足】MCP クライアント名（例: "Claude Code 2.1"）を既知のカテゴリ（claude_code, cursor など）に丸める。
// 部分一致で判定し、該当しなければ "other"、空なら "unknown"。自由文字列をそのまま送らないための変換。
// "pi" は短すぎて部分一致だと誤判定するので、完全一致か "pi/" "pi " で始まる場合だけにしている。
fn normalize_client(value: Option<&str>) -> String {
    let normalized = value.unwrap_or("").trim().to_ascii_lowercase();
    for (needle, canonical) in [
        ("claude", "claude_code"),
        ("codex", "codex"),
        ("cursor", "cursor"),
        ("windsurf", "windsurf"),
        ("vscode", "vscode"),
        ("visual studio code", "vscode"),
        ("zed", "zed"),
        ("openclaw", "openclaw"),
        ("opencode", "opencode"),
        ("hermes", "hermes"),
    ] {
        if normalized.contains(needle) {
            return canonical.into();
        }
    }
    if normalized == "pi" || normalized.starts_with("pi/") || normalized.starts_with("pi ") {
        return "pi".into();
    }
    if normalized.is_empty() {
        "unknown".into()
    } else {
        "other".into()
    }
}

// 【補足】エージェントが自己申告した LLM プロバイダー名を固定カテゴリへ。未知は "custom"。
fn normalize_provider(value: Option<&str>) -> String {
    match value.unwrap_or("").trim().to_ascii_lowercase().as_str() {
        "anthropic" => "anthropic".into(),
        "openai" => "openai".into(),
        "google" | "google-ai" | "google_vertex" => "google".into(),
        "xai" | "x.ai" => "xai".into(),
        "amazon" | "aws" | "bedrock" => "amazon".into(),
        "microsoft" | "azure" | "azure-openai" => "microsoft".into(),
        "" => "unknown".into(),
        _ => "custom".into(),
    }
}

// 【補足】モデル名（例: "claude-sonnet-4-5-20250929"）を粗いファミリー（claude_sonnet など）に丸める。
// 細かいバージョンや社内のカスタムモデル名は送らない。gpt-4.1 / gpt-4o を gpt-4 より先に判定しているのは、
// 前方一致だと "gpt-4" が先に当たってしまうため（if-else の順序が意味を持つ）。
fn normalize_model(value: Option<&str>) -> String {
    let raw = value.unwrap_or("").trim().to_ascii_lowercase();
    if raw.is_empty() {
        return "unknown".into();
    }
    let category = if raw.starts_with("claude-") {
        if raw.contains("opus") {
            "claude_opus"
        } else if raw.contains("sonnet") {
            "claude_sonnet"
        } else if raw.contains("haiku") {
            "claude_haiku"
        } else {
            "claude_other"
        }
    } else if raw.starts_with("gpt-5") {
        "gpt_5"
    } else if raw.starts_with("gpt-4.1") {
        "gpt_4_1"
    } else if raw.starts_with("gpt-4o") {
        "gpt_4o"
    } else if raw.starts_with("gpt-4") {
        "gpt_4"
    } else if raw == "o1" || raw.starts_with("o1-") {
        "openai_o1"
    } else if raw == "o3" || raw.starts_with("o3-") {
        "openai_o3"
    } else if raw == "o4" || raw.starts_with("o4-") {
        "openai_o4"
    } else if raw.starts_with("gemini-") {
        if raw.contains("flash") {
            "gemini_flash"
        } else if raw.contains("pro") {
            "gemini_pro"
        } else {
            "gemini_other"
        }
    } else if raw.starts_with("grok-") {
        "grok"
    } else if raw.starts_with("nova-") {
        "amazon_nova"
    } else if raw.starts_with("phi-") {
        "microsoft_phi"
    } else {
        "custom"
    };
    category.into()
}

// 【補足】MCP プロトコルバージョンは既知の日付文字列だけを通す。`value @ (...)` は「パターンに一致した値を value に束縛」する Rust の構文。
fn normalize_protocol(value: Option<&str>) -> String {
    match value {
        Some(value @ ("2024-11-05" | "2025-03-26" | "2025-06-18" | "2025-11-25")) => {
            value.to_owned()
        }
        _ => "unknown".into(),
    }
}

// 【補足】バージョン文字列から最初の数字の並び（メジャー番号）だけを取り出す。"v2.3.1" → "2"。
// 5 桁以上は不自然な値として "unknown" にする（日付や ID が紛れ込むのを防ぐ）。
fn version_major(value: Option<&str>) -> String {
    let major = value
        .unwrap_or("")
        .split(|character: char| !character.is_ascii_digit())
        .find(|part| !part.is_empty())
        .unwrap_or("unknown");
    if major.len() <= 4 {
        major.to_owned()
    } else {
        "unknown".into()
    }
}

// 【補足】初回起動時（または新しいリリースの初回起動時）にインストール登録イベントを送る。
// 呼び出し元は run_lifecycle_worker_if_requested()（隠しワーカー内）。手順:
// 1. 無効 / 既に記録済み / 再試行待ち期間中なら何もしない（ロックを取る前の安価な事前判定）
// 2. ライフサイクルロックを非ブロッキングで取る。他プロセスが処理中なら諦める
// 3. ロック取得後にもう一度判定する（ダブルチェック。事前判定からロック取得までの間に他プロセスが終えている可能性）
// 4. 有効化されている旨を標準エラーに表示し、capture_install_locked() で送信
// `let Some(x) = ... else { return; };` は「値がなければ早期リターン」する let-else 構文。
pub fn ensure_first_run_registration() {
    if !is_enabled() || lifecycle_is_current() || lifecycle_retry_deferred() {
        return;
    }
    let Some(home) = telemetry_home_dir() else {
        return;
    };
    let Some(_lifecycle_lock) = try_lifecycle_lock(&home) else {
        return;
    };
    if !is_enabled() || lifecycle_retry_deferred() {
        return;
    }
    if lifecycle_is_current() {
        let _ = remove_file_if_exists(&home.join(TELEMETRY_INSTALL_CHANNEL_FILE_NAME));
        return;
    }
    eprintln!(
        "Qwen Cua Driver telemetry was explicitly enabled. Run `qwen-cua-driver telemetry disable` to stop it; `qwen-cua-driver telemetry status` shows the current setting."
    );
    capture_install_locked(&home, &mut post_to_posthog);
}

/// Run lifecycle delivery in a hidden worker before CLI parsing. The normal
/// process only spawns this worker, so a blackholed telemetry endpoint cannot
/// delay MCP initialization, daemon startup, or finite CLI commands.
///
/// CLI の引数解析前に、ライフサイクルイベントの配信を非公開ワーカーで実行する。通常の
/// プロセスはこのワーカーを起動するだけなので、テレメトリの送信先から一切応答がなくても、
/// MCP の初期化、デーモンの起動、実行後に終了する CLI コマンドのいずれも遅延しない。
pub(crate) fn run_lifecycle_worker_if_requested() -> bool {
    if !parse_env_bool(ENV_LIFECYCLE_WORKER).unwrap_or(false) {
        return false;
    }
    ensure_first_run_registration();
    true
}

// 【補足】main.rs から起動時に呼ばれる。登録が必要そうなら、自分自身の実行ファイルを
// ENV_LIFECYCLE_WORKER=1 付きで子プロセスとして起動し、待たずに戻る（spawn は起動だけで終了を待たない）。
// 子プロセスは main.rs 冒頭の run_lifecycle_worker_if_requested() で送信だけして終了する。
// 標準入出力を null にしているのは、子の出力が利用者の端末や MCP の stdio 通信に混ざらないようにするため。
pub(crate) fn spawn_first_run_registration_worker() {
    if !is_enabled() || lifecycle_is_current() || lifecycle_retry_deferred() {
        return;
    }
    eprintln!(
        "Qwen Cua Driver telemetry was explicitly enabled. Run `qwen-cua-driver telemetry disable` to stop it; `qwen-cua-driver telemetry status` shows the current setting."
    );
    let Ok(executable) = std::env::current_exe() else {
        return;
    };
    let _ = std::process::Command::new(executable)
        .env(ENV_LIFECYCLE_WORKER, "1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
}

// 【補足】`telemetry install-event`（インストールスクリプトから呼ばれる隠しコマンド【推測】）の実装。
// 同期的に登録イベントを送る。
pub fn capture_install() {
    capture_install_with_poster(post_to_posthog);
}

// 【補足】送信関数 post を引数で受け取る（依存性注入）ことで、テストでは実際の HTTP の代わりに
// 記録用のクロージャを渡せる。`F: FnMut(...)` は「呼び出しごとに内部状態を変更できる関数」を表すジェネリクス制約で、
// Java の関数型インターフェース（BiFunction など）を型パラメータで受けるイメージ。
fn capture_install_with_poster<F>(mut post: F)
where
    F: FnMut(&Value) -> Result<u16, String>,
{
    if !is_enabled() || lifecycle_retry_deferred() {
        return;
    }
    let Some(home) = telemetry_home_dir() else {
        return;
    };
    let Some(_lifecycle_lock) = try_lifecycle_lock(&home) else {
        return;
    };
    if !is_enabled() || lifecycle_is_current() || lifecycle_retry_deferred() {
        return;
    }
    capture_install_locked(&home, &mut post);
}

// 【補足】ライフサイクルロック保持中に呼ぶ前提の登録処理。2 段階:
// 1. インストール登録（installation_registered）: マーカーがなければ送信し、2xx ならマーカーを書く
// 2. リリース登録（release_installed）: このバージョンのマーカーがなければ送信し、2xx ならマーカーを書く
// どちらかで送信失敗・マーカー書き込み失敗があれば defer_lifecycle_retry() で 15 分間の再試行禁止を記録する。
// マーカーは「成功してから書く」ので、失敗時に送ったことにされて二度と送られない、という事態を防ぐ。
// 最後に成功したら、再試行期限ファイルとインストール経路ファイルを片付ける。
fn capture_install_locked<F>(home: &Path, post: &mut F)
where
    F: FnMut(&Value) -> Result<u16, String>,
{
    let Some(identity) = get_or_create_install_id() else {
        return;
    };
    let channel = install_channel();
    let registration_marker = home.join(INSTALLATION_RECORDED_FILE_NAME);

    if !registration_marker.exists() {
        let payload = build_payload(
            event::INSTALLATION_REGISTERED,
            &lifecycle_properties(channel),
            &identity,
            Transport::Cli,
        );
        if post_success(post, &payload, event::INSTALLATION_REGISTERED) {
            if write_marker(&registration_marker).is_err() {
                defer_lifecycle_retry(home);
                return;
            }
        } else {
            defer_lifecycle_retry(home);
            return;
        }
    }

    let version = release_version();
    let Some(release_marker) = release_marker_path(&version) else {
        return;
    };
    if release_marker.exists() {
        return;
    }
    let payload = build_payload(
        event::RELEASE_INSTALLED,
        &lifecycle_properties(channel),
        &identity,
        Transport::Cli,
    );
    if post_success(post, &payload, event::RELEASE_INSTALLED) {
        if write_marker(&release_marker).is_ok() {
            let _ = remove_file_if_exists(&home.join(TELEMETRY_RETRY_AFTER_FILE_NAME));
            let _ = remove_file_if_exists(&home.join(TELEMETRY_INSTALL_CHANNEL_FILE_NAME));
        } else {
            defer_lifecycle_retry(home);
        }
    } else {
        defer_lifecycle_retry(home);
    }
}

// 【補足】インストール登録と現在のリリース登録の両方が送信済みなら true（もう何も送る必要がない）。
fn lifecycle_is_current() -> bool {
    let registered = marker_path(INSTALLATION_RECORDED_FILE_NAME).is_some_and(|path| path.exists());
    let release = release_marker_path(&release_version()).is_some_and(|path| path.exists());
    registered && release
}

// 【補足】再試行禁止期間中かどうか。ファイルに書かれた UNIX 時刻（秒）が現在より未来で、かつ
// 残り時間が 15 分以内なら true。時計が巻き戻った等で極端に先の時刻が書かれていても、永遠に送信が止まらないよう
// 上限で判定している。
fn lifecycle_retry_deferred() -> bool {
    let Some(path) = marker_path(TELEMETRY_RETRY_AFTER_FILE_NAME) else {
        return false;
    };
    let Some(retry_after) = std::fs::read_to_string(path)
        .ok()
        .and_then(|value| value.trim().parse::<u64>().ok())
    else {
        return false;
    };
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(retry_after);
    retry_after > now && retry_after.saturating_sub(now) <= LIFECYCLE_RETRY_BACKOFF_SECS
}

fn defer_lifecycle_retry(home: &Path) {
    let retry_after = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| {
            duration
                .as_secs()
                .saturating_add(LIFECYCLE_RETRY_BACKOFF_SECS)
        });
    if let Ok(retry_after) = retry_after {
        let _ = std::fs::write(
            home.join(TELEMETRY_RETRY_AFTER_FILE_NAME),
            retry_after.to_string(),
        );
    }
}

// 【補足】送信して HTTP 2xx だったかを返す。失敗理由はデバッグログにだけ出し、利用者には表示しない。
// `Ok(status) if ...` は match のガード節（条件付きパターン）。
fn post_success<F>(post: &mut F, payload: &Value, event_name: &str) -> bool
where
    F: FnMut(&Value) -> Result<u16, String>,
{
    match post(payload) {
        Ok(status) if (200..300).contains(&status) => true,
        Ok(status) => {
            debug_log(format_args!(
                "{event_name} returned {status}; marker not written"
            ));
            false
        }
        Err(error) => {
            debug_log(format_args!(
                "{event_name} failed: {error}; marker not written"
            ));
            false
        }
    }
}

// 【補足】通常のイベント送信の入口。プロパティは呼び出し側で固定語彙・バケット化済みの前提。
// 有効時のみ ID を用意してペイロードを組み立て、spawn_payload() でバックグラウンド送信する（呼び出し元は待たない）。
// 長時間動くプロセス（デーモン・MCP サーバー）向け。単発 CLI では送信前にプロセスが終わる恐れがあるので、
// 別経路（隠しワーカー）を使う。
pub(crate) fn capture_bounded(
    event_name: &'static str,
    properties: Map<String, Value>,
    transport: Transport,
) {
    if !is_enabled() {
        return;
    }
    let Some(identity) = get_or_create_install_id() else {
        return;
    };
    let payload = build_payload(event_name, &properties, &identity, transport);
    spawn_payload(event_name, payload);
}

/// Record an explicit or freshness-bounded update check. A detached worker
/// owns delivery because CLI checks are one-shot processes and must not wait
/// on PostHog before returning to the user.
///
/// 明示的な更新確認、または前回の確認からの経過時間を条件とする更新確認を
/// 記録する。CLI の確認は単発で実行されるため、PostHog の応答を待たずに
/// 利用者に結果を返す必要がある。配信は切り離したワーカーが担当する。
pub(crate) fn capture_update_checked(
    source: UpdateCheckSource,
    outcome: UpdateCheckOutcome,
    target_version: Option<&str>,
    cache_hit: bool,
) {
    spawn_update_event_worker(
        event::UPDATE_CHECKED,
        Some(source.as_str()),
        Some(outcome.as_str()),
        target_version,
        Some(cache_hit),
        None,
        None,
        None,
    );
}

// 【補足】cli.rs の `update --apply` から、インストーラー起動直前に呼ばれる。
// daemon_was_running は更新前にデーモンが動いていたか（再起動案内の要否の分析用）。
pub(crate) fn capture_update_apply_started(target_version: &str, daemon_was_running: bool) {
    spawn_update_event_worker(
        event::UPDATE_APPLY_STARTED,
        None,
        None,
        Some(target_version),
        None,
        Some(daemon_was_running),
        None,
        None,
    );
}

// 【補足】更新適用の結果（installed / already_current / failed と失敗分類、所要時間）を記録する。
pub(crate) fn capture_update_apply_completed(
    target_version: Option<&str>,
    outcome: UpdateApplyOutcome,
    failure_class: UpdateFailureClass,
    daemon_was_running: bool,
    elapsed: Duration,
) {
    spawn_update_event_worker(
        event::UPDATE_APPLY_COMPLETED,
        None,
        Some(outcome.as_str()),
        target_version,
        None,
        Some(daemon_was_running),
        Some(failure_class.as_str()),
        Some(elapsed),
    );
}

// 【補足】更新イベントを、自分自身を子プロセスとして起動して送らせる。値は環境変数で渡す。
// target_version は strict_release_version() で SemVer として正しいものだけを渡す。
// 子側（run_update_event_worker_if_requested）でもう一度すべて検証する二重チェックの設計。
#[allow(clippy::too_many_arguments)]
fn spawn_update_event_worker(
    event_name: &'static str,
    source: Option<&str>,
    outcome: Option<&str>,
    target_version: Option<&str>,
    cache_hit: Option<bool>,
    daemon_was_running: Option<bool>,
    failure_class: Option<&str>,
    elapsed: Option<Duration>,
) {
    if !is_enabled() {
        return;
    }
    let Ok(executable) = std::env::current_exe() else {
        return;
    };
    let mut worker = std::process::Command::new(executable);
    worker
        .env(ENV_UPDATE_EVENT_WORKER, "1")
        .env(ENV_UPDATE_EVENT_NAME, event_name)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(source) = source {
        worker.env(ENV_UPDATE_SOURCE, source);
    }
    if let Some(outcome) = outcome {
        worker.env(ENV_UPDATE_OUTCOME, outcome);
    }
    if let Some(version) = target_version.and_then(strict_release_version) {
        worker.env(ENV_UPDATE_TARGET_VERSION, version);
    }
    if let Some(cache_hit) = cache_hit {
        worker.env(ENV_UPDATE_CACHE_HIT, if cache_hit { "1" } else { "0" });
    }
    if let Some(daemon_was_running) = daemon_was_running {
        worker.env(
            ENV_UPDATE_DAEMON_WAS_RUNNING,
            if daemon_was_running { "1" } else { "0" },
        );
    }
    if let Some(failure_class) = failure_class {
        worker.env(ENV_UPDATE_FAILURE_CLASS, failure_class);
    }
    if let Some(elapsed) = elapsed {
        worker.env(ENV_UPDATE_DURATION_MS, elapsed.as_millis().to_string());
    }
    let _ = worker.spawn();
}

/// Run the hidden update-event delivery worker before CLI parsing. Every
/// environment value is revalidated into a closed enum or strict SemVer before
/// it can enter a payload.
///
/// CLI の引数解析前に更新イベント配信用の非公開ワーカーを実行する。環境変数の値はすべて、
/// ペイロードに入れる前に、定義済みの列挙値または厳密な SemVer として再検証する。
pub(crate) fn run_update_event_worker_if_requested() -> bool {
    if !parse_env_bool(ENV_UPDATE_EVENT_WORKER).unwrap_or(false) {
        return false;
    }
    let event_name = std::env::var(ENV_UPDATE_EVENT_NAME).unwrap_or_default();
    let target_version = std::env::var(ENV_UPDATE_TARGET_VERSION)
        .ok()
        .and_then(|value| strict_release_version(&value))
        .unwrap_or_else(|| "unknown".into());
    // 【補足】イベント名ごとに、環境変数の値を固定語彙へ照合し直す。想定外の値が 1 つでもあれば
    // `return true`（ワーカーとしては処理済みとして終了し、何も送らない）。
    let properties = match event_name.as_str() {
        event::UPDATE_CHECKED => {
            let source = match std::env::var(ENV_UPDATE_SOURCE).as_deref() {
                Ok("background") => "background",
                Ok("cli") => "cli",
                Ok("mcp") => "mcp",
                _ => return true,
            };
            let outcome = match std::env::var(ENV_UPDATE_OUTCOME).as_deref() {
                Ok("up_to_date") => "up_to_date",
                Ok("available") => "available",
                Ok("unavailable") => "unavailable",
                _ => return true,
            };
            bounded_properties(&[
                ("source", Value::String(source.into())),
                ("outcome", Value::String(outcome.into())),
                ("target_version", Value::String(target_version)),
                (
                    "cache_hit",
                    Value::Bool(parse_env_bool(ENV_UPDATE_CACHE_HIT).unwrap_or(false)),
                ),
            ])
        }
        event::UPDATE_APPLY_STARTED => bounded_properties(&[
            ("target_version", Value::String(target_version)),
            (
                "daemon_was_running",
                Value::Bool(parse_env_bool(ENV_UPDATE_DAEMON_WAS_RUNNING).unwrap_or(false)),
            ),
        ]),
        event::UPDATE_APPLY_COMPLETED => {
            let outcome = match std::env::var(ENV_UPDATE_OUTCOME).as_deref() {
                Ok("installed") => "installed",
                Ok("already_current") => "already_current",
                Ok("failed") => "failed",
                _ => return true,
            };
            let failure_class = match std::env::var(ENV_UPDATE_FAILURE_CLASS).as_deref() {
                Ok("none") => "none",
                Ok("check_failed") => "check_failed",
                Ok("installer_exit") => "installer_exit",
                Ok("installer_launch") => "installer_launch",
                _ => return true,
            };
            let elapsed = std::env::var(ENV_UPDATE_DURATION_MS)
                .ok()
                .and_then(|value| value.parse::<u64>().ok())
                .map(Duration::from_millis)
                .unwrap_or_default();
            bounded_properties(&[
                ("target_version", Value::String(target_version)),
                ("outcome", Value::String(outcome.into())),
                ("failure_class", Value::String(failure_class.into())),
                (
                    "daemon_was_running",
                    Value::Bool(parse_env_bool(ENV_UPDATE_DAEMON_WAS_RUNNING).unwrap_or(false)),
                ),
                (
                    "duration_bucket",
                    Value::String(duration_bucket(elapsed).into()),
                ),
            ])
        }
        _ => return true,
    };
    if !is_enabled() {
        return true;
    }
    let Some(identity) = get_or_create_install_id() else {
        return true;
    };
    let payload = build_payload(&event_name, &properties, &identity, Transport::Cli);
    if let Err(error) =
        post_to_posthog_with_timeout(&payload, Duration::from_secs(POSTHOG_TIMEOUT_SECS))
    {
        debug_log(format_args!("{event_name} failed: {error}"));
    }
    true
}

/// Record a finite CLI command only after its outcome is known. This is
/// synchronous with a short timeout because one-shot processes may exit before
/// a detached request is delivered.
///
/// 実行後に終了する CLI コマンドは、結果が確定してから記録する。単発プロセスは切り離した
/// リクエストの配信前に終了することがあるので、短いタイムアウトを設けて同期的に処理する。
pub(crate) fn capture_cli_completed(
    command: &'static str,
    tool_name: Option<&str>,
    computer_action: bool,
    operation: &str,
    client_kind: &str,
    exit_code: i32,
    elapsed: Duration,
) {
    if !is_enabled() {
        return;
    }
    // 【補足】以下、コマンド名・ツール名・操作名・クライアント種別をそれぞれ固定語彙へ照合し、終了コードを分類する。
    // 終了コード 64 は BSD の sysexits.h の EX_USAGE（使い方の誤り）に由来する慣習値で、ここでは invalid_input 扱い。
    // 送信は同期で、タイムアウトは 3 秒（隠しワーカー内で呼ばれるので、利用者の操作は待たせない）。
    let command = match command {
        "list_tools" => "list_tools",
        "describe" => "describe",
        "mcp_config" => "mcp_config",
        "manifest" => "manifest",
        "call" => "call",
        "stop" => "stop",
        "status" => "status",
        "recording" => "recording",
        "dump_docs" => "dump_docs",
        "update" => "update",
        "check_update" => "check_update",
        "doctor" => "doctor",
        "diagnose" => "diagnose",
        "permissions" => "permissions",
        "autostart" => "autostart",
        "skills" => "skills",
        "config" => "config",
        _ => "other",
    };
    let success = exit_code == 0;
    let tool_name = if command == "call" {
        fixed_tool_name(tool_name.unwrap_or(""))
    } else {
        "not_applicable".into()
    };
    let operation = fixed_cli_operation(command, operation);
    let client_kind = fixed_cli_client_kind(command, client_kind);
    let exit_class = match exit_code {
        0 => "success",
        1 => "tool_error",
        64 => "invalid_input",
        _ => "other",
    };
    let Some(identity) = get_or_create_install_id() else {
        return;
    };
    let payload = build_payload(
        event::CLI_COMPLETED,
        &bounded_properties(&[
            ("command", Value::String(command.into())),
            ("tool_name", Value::String(tool_name)),
            ("operation", Value::String(operation.into())),
            (
                "computer_action",
                Value::Bool(command == "call" && computer_action),
            ),
            ("client_kind", Value::String(client_kind.into())),
            ("success", Value::Bool(success)),
            ("exit_class", Value::String(exit_class.into())),
            (
                "duration_bucket",
                Value::String(duration_bucket(elapsed).into()),
            ),
        ]),
        &identity,
        Transport::Cli,
    );
    if let Err(error) =
        post_to_posthog_with_timeout(&payload, Duration::from_secs(POSTHOG_TIMEOUT_SECS))
    {
        debug_log(format_args!("{} failed: {error}", event::CLI_COMPLETED));
    }
}

// 【補足】main.rs の maybe_wrap_finite_command() が使う。単発 CLI コマンドは、テレメトリ有効時に
// 「親が自分自身を子として再実行し、子の終了コードを見て記録する」構成になっている。
// この 2 関数は「自分がその子プロセスか」の判定と、目印の環境変数名の受け渡しを担う。
pub(crate) fn is_wrapped_cli_child() -> bool {
    parse_env_bool(ENV_CLI_WRAPPED_CHILD).unwrap_or(false)
}

pub(crate) fn cli_wrapped_child_env() -> &'static str {
    ENV_CLI_WRAPPED_CHILD
}

/// Run the hidden delivery worker before CLI parsing. The foreground parent
/// never waits on this process, so telemetry delivery cannot add network
/// latency to one-shot commands.
///
/// CLI の引数解析前に配信用の非公開ワーカーを実行する。
/// フォアグラウンドの親プロセスはワーカーを待たないので、単発コマンドに
/// テレメトリ配信のネットワーク待ち時間が加わることはない。
pub(crate) fn run_cli_completion_worker_if_requested() -> bool {
    if !parse_env_bool(ENV_CLI_COMPLETION_WORKER).unwrap_or(false) {
        return false;
    }
    let command = std::env::var(ENV_CLI_COMPLETION_COMMAND).unwrap_or_default();
    let exit_code = std::env::var(ENV_CLI_COMPLETION_EXIT_CODE)
        .ok()
        .and_then(|value| value.parse::<i32>().ok())
        .unwrap_or(1);
    let elapsed = std::env::var(ENV_CLI_COMPLETION_DURATION_MS)
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .map(Duration::from_millis)
        .unwrap_or_default();
    let command = fixed_cli_command(&command);
    let tool_name = std::env::var(ENV_CLI_COMPLETION_TOOL).ok();
    let computer_action = parse_env_bool(ENV_CLI_COMPLETION_COMPUTER_ACTION).unwrap_or(false);
    let operation = std::env::var(ENV_CLI_COMPLETION_OPERATION).unwrap_or_default();
    let client_kind = std::env::var(ENV_CLI_COMPLETION_CLIENT_KIND).unwrap_or_default();
    capture_cli_completed(
        command,
        tool_name.as_deref(),
        computer_action,
        &operation,
        &client_kind,
        exit_code,
        elapsed,
    );
    true
}

// 【補足】main.rs の maybe_wrap_finite_command() から、子コマンドの終了後に呼ばれる。
// すべての値を固定語彙に変換してから環境変数で送信用ワーカーへ渡し、待たずに戻る（親はすぐ exit できる）。
pub(crate) fn spawn_cli_completion_worker(
    command: &'static str,
    tool_name: Option<&str>,
    computer_action: bool,
    operation: &str,
    client_kind: &str,
    exit_code: i32,
    elapsed: Duration,
) {
    if !is_enabled() {
        return;
    }
    let Ok(executable) = std::env::current_exe() else {
        return;
    };
    let mut worker = std::process::Command::new(executable);
    worker
        .env(ENV_CLI_COMPLETION_WORKER, "1")
        .env(ENV_CLI_COMPLETION_COMMAND, fixed_cli_command(command))
        .env(
            ENV_CLI_COMPLETION_COMPUTER_ACTION,
            if computer_action { "1" } else { "0" },
        )
        .env(
            ENV_CLI_COMPLETION_OPERATION,
            fixed_cli_operation(command, operation),
        )
        .env(
            ENV_CLI_COMPLETION_CLIENT_KIND,
            fixed_cli_client_kind(command, client_kind),
        )
        .env(ENV_CLI_COMPLETION_EXIT_CODE, exit_code.to_string())
        .env(
            ENV_CLI_COMPLETION_DURATION_MS,
            elapsed.as_millis().to_string(),
        );
    if let Some(tool_name) = tool_name {
        worker.env(ENV_CLI_COMPLETION_TOOL, fixed_tool_name(tool_name));
    }
    let _ = worker
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
}

// 【補足】以下の fixed_* 関数は、CLI 引数由来の文字列を固定語彙（&'static str = プログラム中の定数文字列）に
// 変換する。引数は利用者が自由に入力できるので、未知の値は必ず "other" に落とす。
fn fixed_cli_command(command: &str) -> &'static str {
    match command {
        "list_tools" => "list_tools",
        "describe" => "describe",
        "mcp_config" => "mcp_config",
        "manifest" => "manifest",
        "call" => "call",
        "stop" => "stop",
        "status" => "status",
        "recording" => "recording",
        "dump_docs" => "dump_docs",
        "update" => "update",
        "check_update" => "check_update",
        "doctor" => "doctor",
        "diagnose" => "diagnose",
        "permissions" => "permissions",
        "autostart" => "autostart",
        "skills" => "skills",
        "config" => "config",
        _ => "other",
    }
}

// 【補足】ツール名は、コアのツール登録表（default_capabilities_for）に存在するものだけをそのまま使う。
fn fixed_tool_name(tool_name: &str) -> String {
    if tool_name == "type_text_chars" {
        return "type_text".into();
    }
    if cua_driver_core::tool::default_capabilities_for(tool_name).is_empty() {
        "other".into()
    } else {
        // Every canonical tool is asserted by cua-driver-core tests to have a
        // capability entry. Returning the original value is therefore safe:
        // arbitrary argv can reach this branch only when it matches that
        // compile-time registry vocabulary exactly.
        // コアのテストで、正式なツールはすべて機能の一覧に登録されていることを確認し
        // ている。そのため元の値を返しても安全で、任意の argv の値がこの分岐に到達する
        // のは、コンパイル時に決まるレジストリの語彙と完全に一致するときだけである。
        tool_name.to_owned()
    }
}

fn fixed_cli_operation(command: &str, operation: &str) -> &'static str {
    match command {
        "recording" => match operation {
            "start" => "start",
            "stop" => "stop",
            "status" => "status",
            "render" => "render",
            _ => "other",
        },
        "permissions" => match operation {
            "status" => "status",
            "grant" => "grant",
            _ => "other",
        },
        "config" => match operation {
            "show" => "show",
            "get" => "get",
            "set" => "set",
            "reset" => "reset",
            _ => "other",
        },
        "autostart" => match operation {
            "enable" => "enable",
            "disable" => "disable",
            "status" => "status",
            "kick" => "kick",
            _ => "other",
        },
        "skills" => match operation {
            "install" => "install",
            "update" => "update",
            "uninstall" => "uninstall",
            "status" => "status",
            "path" => "path",
            _ => "other",
        },
        "update" => match operation {
            "apply" => "apply",
            "check_only" => "check_only",
            _ => "other",
        },
        _ => "not_applicable",
    }
}

fn fixed_cli_client_kind(command: &str, client_kind: &str) -> &'static str {
    if command != "mcp_config" {
        return "not_applicable";
    }
    match client_kind {
        "generic" => "generic",
        "claude_code" => "claude_code",
        "codex" => "codex",
        "cursor" => "cursor",
        "openclaw" => "openclaw",
        "opencode" => "opencode",
        "hermes" => "hermes",
        "pi" => "pi",
        "antigravity" => "antigravity",
        "qwen_code" => "qwen_code",
        "factory_droid" => "factory_droid",
        "zcode" => "zcode",
        _ => "other",
    }
}

// 【補足】(キー, 値) の配列を JSON オブジェクト（serde_json の Map）に変換する小さなヘルパー。
// 名前の bounded は「呼び出し側で値を限定済みのプロパティ」という意味合い。
pub(crate) fn bounded_properties(entries: &[(&str, Value)]) -> Map<String, Value> {
    entries
        .iter()
        .map(|(key, value)| ((*key).to_owned(), value.clone()))
        .collect()
}

fn lifecycle_properties(channel: &'static str) -> Map<String, Value> {
    bounded_properties(&[
        ("install_channel", Value::String(channel.to_owned())),
        ("product_version", Value::String(release_version())),
    ])
}

// 【補足】PostHog の capture API に送る JSON 全体を組み立てる。全イベント共通のプロパティを追加する:
// schema バージョン(3)、製品バージョン、OS 系統・メジャー版、CPU アーキテクチャ、CI 環境か、合成イベントか、
// 経路、プロセス単位のセッション ID、ID 永続化の有無。
// `$process_person_profile: false` は PostHog に人物プロファイルを作らせない指定、`$lib` は送信元ライブラリ名。
// IP アドレスやクライアント側タイムスタンプは自分では送らない（PostHog 側のサーバーでの GeoIP 推定のみ許容。テスト参照）。
// distinct_id には匿名のインストール ID を使う。
fn build_payload(
    event_name: &str,
    properties: &Map<String, Value>,
    identity: &InstallationIdentity,
    transport: Transport,
) -> Value {
    let mut event_properties = properties.clone();
    event_properties.insert("telemetry_schema_version".into(), Value::from(3));
    event_properties
        .entry("product_version")
        .or_insert_with(|| Value::String(current_product_version().into()));
    event_properties.insert("os_family".into(), Value::String(os_family().into()));
    event_properties.insert("os_major".into(), Value::String(os_major()));
    event_properties.insert("arch".into(), Value::String(arch().into()));
    event_properties.insert("is_ci".into(), Value::Bool(is_ci()));
    event_properties.insert(
        "is_synthetic".into(),
        Value::Bool(parse_env_bool(ENV_TELEMETRY_SYNTHETIC).unwrap_or(false)),
    );
    event_properties.insert("transport".into(), Value::String(transport.as_str().into()));
    event_properties.insert(
        "process_session_id".into(),
        Value::String(process_session_id()),
    );
    event_properties.insert("id_persisted".into(), Value::Bool(identity.persisted));
    event_properties.insert("$process_person_profile".into(), Value::Bool(false));
    event_properties.insert("$lib".into(), Value::String("cua-driver-rs".into()));
    event_properties.insert(
        "$lib_version".into(),
        Value::String(current_product_version().into()),
    );

    serde_json::json!({
        "api_key": POSTHOG_API_KEY,
        "event": event_name,
        "distinct_id": identity.id,
        "properties": event_properties,
    })
}

// 【補足】送信をバックグラウンドで実行する。手順:
// 1. 送信中カウンター PENDING_SENDS を +1（flush_pending() が待つ対象）
// 2. tokio ランタイム上なら spawn_blocking（同期 HTTP を非同期ランタイムのワーカーで直接動かすと
//    他の非同期タスクを止めるため、ブロッキング専用スレッドプールで実行）、そうでなければ専用スレッドを起動
// 3. 送信終了時、PendingSendGuard の drop（Java の try-finally に相当する RAII）でカウンターを -1
// スレッド起動自体に失敗した場合は、その場でカウンターを戻す。
// `move ||` は payload などの所有権をクロージャへ移すラムダ式。
fn spawn_payload(event_name: &'static str, payload: Value) {
    PENDING_SENDS.fetch_add(1, Ordering::SeqCst);
    let task = move || {
        let _pending = PendingSendGuard;
        if let Err(error) = post_to_posthog(&payload) {
            debug_log(format_args!("{event_name} failed: {error}"));
        }
    };
    if tokio::runtime::Handle::try_current().is_ok() {
        tokio::task::spawn_blocking(task);
    } else {
        if std::thread::Builder::new()
            .name("cua-telemetry".into())
            .spawn(task)
            .is_err()
        {
            finish_pending_send();
        }
    }
}

// 【補足】送信中の件数と、flush_pending() で待ち合わせるための条件変数（Condvar = Java の wait/notify 相当）。
static PENDING_SENDS: AtomicUsize = AtomicUsize::new(0);
static PENDING_WAIT: OnceLock<(Mutex<()>, Condvar)> = OnceLock::new();

// 【補足】スコープを抜けると（正常終了でも panic でも）drop が呼ばれ、送信中カウンターを減らすガード。
struct PendingSendGuard;

impl Drop for PendingSendGuard {
    fn drop(&mut self) {
        finish_pending_send();
    }
}

// 【補足】待ち合わせ用の Condvar がまだ作られていなければ（誰も待っていない）、カウンターを減らすだけ。
// 作られていれば、ロックを取ってから減らして通知する。ロック下で減らすのは、待機側の「カウンター確認 → wait」の
// 隙間で通知が失われる（lost wakeup）のを防ぐため。
fn finish_pending_send() {
    if let Some((lock, ready)) = PENDING_WAIT.get() {
        let _guard = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        PENDING_SENDS.fetch_sub(1, Ordering::SeqCst);
        ready.notify_all();
    } else {
        PENDING_SENDS.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Give already-enqueued telemetry a bounded chance to finish when a
/// long-running MCP process is about to force-exit.
///
/// 長時間稼働した MCP プロセスを強制終了する直前に、すでにキューに
/// 入っているテレメトリの送信を、上限時間の範囲で完了させる。
pub(crate) fn flush_pending(timeout: Duration) {
    if PENDING_SENDS.load(Ordering::SeqCst) == 0 {
        return;
    }
    // 【補足】締め切りまで、送信中カウンターが 0 になるのを条件変数で待つ。
    // wait_timeout はロックを手放して待ち、通知かタイムアウトで再取得して戻る。main.rs では 750ms で呼ばれる。
    let wait = PENDING_WAIT.get_or_init(|| (Mutex::new(()), Condvar::new()));
    let deadline = std::time::Instant::now() + timeout;
    let mut guard = wait
        .0
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    while PENDING_SENDS.load(Ordering::SeqCst) > 0 {
        let now = std::time::Instant::now();
        if now >= deadline {
            break;
        }
        let (next, result) = wait
            .1
            .wait_timeout(guard, deadline - now)
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard = next;
        if result.timed_out() {
            break;
        }
    }
}

fn post_to_posthog(payload: &Value) -> Result<u16, String> {
    post_to_posthog_with_timeout(payload, Duration::from_secs(POSTHOG_TIMEOUT_SECS))
}

// 【補足】ureq（同期 HTTP クライアント）で PostHog に JSON を POST し、HTTP ステータスを返す。
// timeout_global は接続から応答受信までの全体の上限。送信先が応答しない場合でもここで打ち切られる。
fn post_to_posthog_with_timeout(payload: &Value, timeout: Duration) -> Result<u16, String> {
    let agent = ureq::Agent::config_builder()
        .timeout_global(Some(timeout))
        .build()
        .new_agent();
    match agent
        .post(POSTHOG_CAPTURE_URL)
        .header("Content-Type", "application/json")
        .send_json(payload)
    {
        Ok(response) => Ok(response.status().as_u16()),
        Err(error) => Err(error.to_string()),
    }
}

// 【補足】状態ファイルの保存ディレクトリ。環境変数 CUA_DRIVER_TELEMETRY_HOME があれば最優先（テストで隔離に使う）、
// なければホーム配下の bundle 依存のサブディレクトリ。Option はホームが分からない場合に None（Java の Optional 相当）。
fn telemetry_home_dir() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os(ENV_TELEMETRY_HOME) {
        return Some(PathBuf::from(path));
    }
    home_root().map(|home| home.join(crate::bundle::user_home_subdirectory()))
}

fn home_root() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

fn config_path() -> Option<PathBuf> {
    telemetry_home_dir().map(|home| home.join(CONFIG_FILE_NAME))
}

fn marker_path(name: &str) -> Option<PathBuf> {
    telemetry_home_dir().map(|home| home.join(name))
}

// 【補足】バージョン文字列をそのままファイル名に使うと "../" などでパストラバーサルが起き得るので、
// 英数字と . - _ だけを残し、80 文字に切り詰めてからパスにする。
fn release_marker_path(version: &str) -> Option<PathBuf> {
    let safe: String = version
        .chars()
        .filter(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '.' | '-' | '_')
        })
        .take(80)
        .collect();
    telemetry_home_dir().map(|home| home.join(RELEASE_RECORDED_DIRECTORY).join(safe))
}

// 【補足】config.json を読む。存在しない・壊れている・オブジェクトでない場合は空オブジェクトとして扱う（エラーにしない）。
fn read_config() -> Value {
    config_path()
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|json| serde_json::from_str(&json).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| Value::Object(Map::new()))
}

fn persisted_enabled() -> Option<bool> {
    read_config()
        .get(CONFIG_ENABLED_KEY)
        .and_then(Value::as_bool)
}

// 【補足】一時ファイルに書いてから rename で置き換える、原子的な書き込み。途中でクラッシュしても
// 壊れた config.json が残らない。Windows の rename は既存ファイルを上書きできないので、先に削除している。
// `?` 演算子は Err ならその場で呼び出し元へ返す（Java の throws による伝播に近い）。
fn write_json_atomic(path: &Path, value: &Value) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "invalid config path".to_owned())?;
    std::fs::create_dir_all(parent)
        .map_err(|error| format!("failed to create {}: {error}", parent.display()))?;
    let temporary = path.with_extension(format!("tmp-{}", uuid::Uuid::new_v4()));
    let json = serde_json::to_vec_pretty(value).map_err(|error| error.to_string())?;
    std::fs::write(&temporary, json)
        .map_err(|error| format!("failed to write {}: {error}", temporary.display()))?;
    #[cfg(windows)]
    if path.exists() {
        std::fs::remove_file(path)
            .map_err(|error| format!("failed to replace {}: {error}", path.display()))?;
    }
    std::fs::rename(&temporary, path)
        .map_err(|error| format!("failed to replace {}: {error}", path.display()))
}

fn remove_file_if_exists(path: &Path) -> Result<(), String> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("failed to remove {}: {error}", path.display())),
    }
}

fn write_marker(path: &Path) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("failed to create {}: {error}", parent.display()))?;
    }
    std::fs::write(path, "1")
        .map_err(|error| format!("failed to write {}: {error}", path.display()))
}

// 【補足】ロック専用ファイルを開く（なければ作る、中身は消さない）。ファイルの中身は使わず、OS のファイルロックだけを利用する。
fn open_lock_file(home: &Path, name: &str) -> Result<File, String> {
    std::fs::create_dir_all(home)
        .map_err(|error| format!("failed to create {}: {error}", home.display()))?;
    OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(home.join(name))
        .map_err(|error| format!("failed to open telemetry state lock: {error}"))
}

// 【補足】非ブロッキングでライフサイクルロックを取る。他プロセスが保持中（WouldBlock）なら None を返し、
// 登録処理はそちらに任せる。返した File を保持している間だけロックが有効。
fn try_lifecycle_lock(home: &Path) -> Option<File> {
    let file = match open_lock_file(home, TELEMETRY_LIFECYCLE_LOCK_FILE_NAME) {
        Ok(file) => file,
        Err(error) => {
            debug_log(format_args!("lifecycle lock unavailable: {error}"));
            return None;
        }
    };
    match file.try_lock() {
        Ok(()) => Some(file),
        Err(TryLockError::WouldBlock) => {
            debug_log(format_args!("lifecycle registration already in progress"));
            None
        }
        Err(TryLockError::Error(error)) => {
            debug_log(format_args!("failed to lock telemetry lifecycle: {error}"));
            None
        }
    }
}

// 【補足】旧ディレクトリ ~/.cua-driver-rs から ID と登録マーカーを新ディレクトリへ移す。
// ID ロックを取ってから、移動先に無いファイルだけを rename する。最後に旧ディレクトリの削除を試みる
// （remove_dir は空でないと失敗するので、他のファイルが残っていれば消えない）。
// 保存先を環境変数で指定している場合やローカルインストールでは移行しない。
fn migrate_legacy_telemetry_home() {
    if std::env::var_os(ENV_TELEMETRY_HOME).is_some() || crate::bundle::is_local_installation() {
        return;
    }
    let Some(root) = home_root() else {
        return;
    };
    let legacy = root.join(LEGACY_HOME_SUBDIRECTORY);
    let current = root.join(HOME_SUBDIRECTORY);
    if !legacy.is_dir() {
        return;
    }
    let _ = std::fs::create_dir_all(&current);
    let Ok(identity_lock) = open_lock_file(&current, TELEMETRY_IDENTITY_LOCK_FILE_NAME) else {
        return;
    };
    if identity_lock.lock().is_err() {
        return;
    }
    for name in [TELEMETRY_ID_FILE_NAME, INSTALLATION_RECORDED_FILE_NAME] {
        let source = legacy.join(name);
        let destination = current.join(name);
        if source.exists() && !destination.exists() {
            let _ = std::fs::rename(&source, &destination);
        }
    }
    let _ = std::fs::remove_dir(&legacy);
}

fn read_install_id() -> Option<String> {
    migrate_legacy_telemetry_home();
    let path = marker_path(TELEMETRY_ID_FILE_NAME)?;
    read_install_id_path(&path)
}

// 【補足】ファイルの中身が UUID として正しい場合だけ ID として採用する（壊れた・改ざんされた値は使わない）。
fn read_install_id_path(path: &Path) -> Option<String> {
    let value = std::fs::read_to_string(path).ok()?;
    let trimmed = value.trim();
    if uuid::Uuid::parse_str(trimmed).is_ok() {
        Some(trimmed.to_owned())
    } else {
        None
    }
}

fn get_or_create_install_id() -> Option<InstallationIdentity> {
    load_or_create_install_id_uncached()
}

// 【補足】インストール ID を取得、なければ作成する。
// 1. 既存 ID があればそれを使う（persisted=true）
// 2. 保存先パスすら決められない（ホーム不明）なら、プロセス内だけの一時 ID を使う（persisted=false）
// 3. それ以外は新しい UUID v4 を候補として persist_install_id_if_absent() で保存（他プロセスが先に作っていればそちらを採用）
fn load_or_create_install_id_uncached() -> Option<InstallationIdentity> {
    if let Some(id) = read_install_id() {
        return Some(InstallationIdentity {
            id,
            persisted: true,
        });
    }
    let Some(path) = marker_path(TELEMETRY_ID_FILE_NAME) else {
        static EPHEMERAL_ID: OnceLock<String> = OnceLock::new();
        return Some(InstallationIdentity {
            id: EPHEMERAL_ID
                .get_or_init(|| uuid::Uuid::new_v4().to_string())
                .clone(),
            persisted: false,
        });
    };
    let candidate = uuid::Uuid::new_v4().to_string();
    match persist_install_id_if_absent(&path, &candidate) {
        Ok(id) => Some(InstallationIdentity {
            id,
            persisted: true,
        }),
        Err(error) => {
            debug_log(format_args!("installation identity unavailable: {error}"));
            None
        }
    }
}

// 【補足】複数プロセスが同時に初回起動しても ID が 1 つに定まるようにする処理:
// 1. ID ロック（ブロッキング）を取る
// 2. ロック後にもう一度読み、既に誰かが作っていればその ID を返す
// 3. なければ一時ファイルに書いて sync_data（ディスクへ確実に書き出し）し、rename で本来のパスに置く
// 4. 失敗したら一時ファイルを消す
// `(|| { ... })()` はクロージャを即時実行する書き方で、内部の `?` による早期リターンをこのブロック内に閉じ込め、
// 後始末（一時ファイル削除）を共通化するためのもの。
fn persist_install_id_if_absent(path: &Path, candidate: &str) -> Result<String, String> {
    let home = path
        .parent()
        .ok_or_else(|| "invalid telemetry identity path".to_owned())?;
    let identity_lock = open_lock_file(home, TELEMETRY_IDENTITY_LOCK_FILE_NAME)?;
    identity_lock
        .lock()
        .map_err(|error| format!("failed to lock telemetry identity: {error}"))?;

    if let Some(id) = read_install_id_path(path) {
        return Ok(id);
    }

    let temporary = home.join(format!(".telemetry-id-{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| {
        let mut file = File::create(&temporary)
            .map_err(|error| format!("failed to write telemetry identity: {error}"))?;
        file.write_all(candidate.as_bytes())
            .map_err(|error| format!("failed to write telemetry identity: {error}"))?;
        file.sync_data()
            .map_err(|error| format!("failed to sync telemetry identity: {error}"))?;

        #[cfg(windows)]
        if path.exists() {
            std::fs::remove_file(path)
                .map_err(|error| format!("failed to replace telemetry identity: {error}"))?;
        }
        std::fs::rename(&temporary, path)
            .map_err(|error| format!("failed to persist telemetry identity: {error}"))?;
        Ok(candidate.to_owned())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result
}

// 【補足】`telemetry status` 表示用に、ID の先頭 8 文字だけ残して残りを省略する。
fn redact_id(id: &str) -> String {
    format!("{}…", id.chars().take(8).collect::<String>())
}

fn current_product_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

// 【補足】登録イベントに使うバージョン。インストーラーが CUA_DRIVER_RELEASE_VERSION を渡していればそれ（検証済みのもの）、
// なければビルド時のバージョン（env! マクロでコンパイル時に Cargo.toml から埋め込まれる値）。
fn release_version() -> String {
    std::env::var(ENV_RELEASE_VERSION)
        .ok()
        .and_then(|value| strict_release_version(&value))
        .unwrap_or_else(|| current_product_version().to_owned())
}

// 【補足】厳密な SemVer（例: "0.2.18", "1.0.0-beta.1"）だけを受け付ける検証。先頭の "v" は取り除く。
// 長さの上限、ビルドメタデータ（+...）の禁止、各数値部の桁数上限、プレリリース部の文字種を確認する。
// 外部から来た文字列をペイロードやファイル名に安全に使うため。
fn strict_release_version(raw: &str) -> Option<String> {
    let value = raw.trim().strip_prefix('v').unwrap_or(raw.trim());
    if value.is_empty() || value.len() > 64 || value.contains('+') {
        return None;
    }
    let (core, prerelease) = value
        .split_once('-')
        .map_or((value, None), |(core, suffix)| (core, Some(suffix)));
    let components: Vec<&str> = core.split('.').collect();
    if components.len() != 3
        || components.iter().any(|part| {
            part.is_empty() || part.len() > 6 || !part.chars().all(|c| c.is_ascii_digit())
        })
    {
        return None;
    }
    if prerelease.is_some_and(|suffix| {
        suffix.is_empty()
            || suffix.len() > 32
            || suffix.split('.').any(|part| part.is_empty())
            || !suffix
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-'))
    }) {
        return None;
    }
    Some(value.to_owned())
}

fn duration_bucket(elapsed: Duration) -> &'static str {
    match elapsed.as_millis() {
        0..=99 => "lt_100ms",
        100..=499 => "100_499ms",
        500..=1_999 => "500ms_1_999ms",
        2_000..=9_999 => "2s_9_999ms",
        _ => "gte_10s",
    }
}

// 【補足】インストール経路（install_script / update_apply / python_package / manual_binary / first_run）。
// 環境変数 → 保存済みファイル → 既定値 first_run の順で決める。保存ファイルは、インストーラーが書いた経路を
// 後の登録送信まで覚えておくためのもの（テスト persisted_install_channel_prevents_first_run_attribution_race 参照）。
fn install_channel() -> &'static str {
    std::env::var(ENV_INSTALL_CHANNEL)
        .ok()
        .and_then(|value| normalize_install_channel(&value))
        .or_else(|| {
            marker_path(TELEMETRY_INSTALL_CHANNEL_FILE_NAME)
                .and_then(|path| std::fs::read_to_string(path).ok())
                .and_then(|value| normalize_install_channel(&value))
        })
        .unwrap_or("first_run")
}

fn normalize_install_channel(value: &str) -> Option<&'static str> {
    match value.trim() {
        "install_script" => Some("install_script"),
        "update_apply" => Some("update_apply"),
        "python_package" => Some("python_package"),
        "manual_binary" => Some("manual_binary"),
        "first_run" => Some("first_run"),
        _ => None,
    }
}

// 【補足】プロセスごとにランダムな ID を 1 つだけ作り、同じプロセス内のイベントをまとめるのに使う。ディスクには保存しない。
fn process_session_id() -> String {
    static ID: OnceLock<String> = OnceLock::new();
    ID.get_or_init(|| uuid::Uuid::new_v4().to_string()).clone()
}

// 【補足】環境変数を真偽値として解釈。未設定や解釈できない値は None（「指定なし」として次の判定に回す）。
fn parse_env_bool(name: &str) -> Option<bool> {
    let value = std::env::var(name).ok()?;
    match value.trim().to_ascii_lowercase().as_str() {
        "0" | "false" | "no" | "off" => Some(false),
        "1" | "true" | "yes" | "on" => Some(true),
        _ => None,
    }
}

fn debug_enabled() -> bool {
    parse_env_bool(ENV_TELEMETRY_DEBUG).unwrap_or(false)
}

// 【補足】CUA_DRIVER_RS_TELEMETRY_DEBUG が有効なら標準エラーへ、そうでなければ tracing のデバッグログへ出す。
// format_args! で渡すので、ログを出さない場合は文字列の組み立てコストがかからない。
fn debug_log(args: std::fmt::Arguments<'_>) {
    if debug_enabled() {
        eprintln!("[telemetry] {args}");
    } else {
        tracing::debug!(target: "cua_driver::telemetry", "{args}");
    }
}

fn os_family() -> &'static str {
    match std::env::consts::OS {
        "macos" => "macos",
        "windows" => "windows",
        "linux" => "linux",
        _ => "other",
    }
}

// 【補足】OS バージョン文字列から最初の数字の並び（メジャー番号）だけを取り出し、プロセス内でキャッシュする
// （OS バージョン取得は外部コマンド実行を伴い遅いため）。
fn os_major() -> String {
    static OS_MAJOR: OnceLock<String> = OnceLock::new();
    OS_MAJOR
        .get_or_init(|| {
            let raw = os_version();
            let start = raw.find(|character: char| character.is_ascii_digit());
            let Some(start) = start else {
                return "unknown".into();
            };
            raw[start..]
                .split(|character: char| !character.is_ascii_digit())
                .next()
                .filter(|value| !value.is_empty())
                .unwrap_or("unknown")
                .to_owned()
        })
        .clone()
}

// 【補足】OS ごとにバージョンを取得する。#[cfg(...)] はコンパイル時の条件分岐（対象 OS のコードだけがビルドされる）。
// macOS は sw_vers、Windows は `cmd /c ver` の出力、Linux は /etc/os-release の VERSION_ID。
fn os_version() -> String {
    #[cfg(target_os = "macos")]
    let command = std::process::Command::new("sw_vers")
        .arg("-productVersion")
        .output();
    #[cfg(target_os = "windows")]
    let command = std::process::Command::new("cmd")
        .args(["/c", "ver"])
        .output();
    #[cfg(target_os = "linux")]
    {
        return std::fs::read_to_string("/etc/os-release")
            .ok()
            .and_then(|contents| {
                contents
                    .lines()
                    .find_map(|line| line.strip_prefix("VERSION_ID=").map(str::to_owned))
            })
            .map(|value| value.trim_matches('"').to_owned())
            .unwrap_or_else(|| "unknown".into());
    }
    #[cfg(not(target_os = "linux"))]
    command
        .ok()
        .filter(|output| output.status.success())
        .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_owned())
        .unwrap_or_else(|| "unknown".into())
}

fn arch() -> &'static str {
    match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x86_64",
        "x86" => "x86",
        _ => "other",
    }
}

// 【補足】代表的な CI サービスの環境変数が 1 つでもあれば CI 環境とみなす。分析時に CI 実行を人間の利用と区別するため。
fn is_ci() -> bool {
    const VARIABLES: &[&str] = &[
        "CI",
        "CONTINUOUS_INTEGRATION",
        "GITHUB_ACTIONS",
        "GITLAB_CI",
        "JENKINS_URL",
        "CIRCLECI",
        "BUILDKITE",
        "TF_BUILD",
        "TEAMCITY_VERSION",
        "TRAVIS",
        "APPVEYOR",
        "BITBUCKET_BUILD_NUMBER",
        "CODEBUILD_BUILD_ID",
        "DRONE",
        "HUDSON_URL",
        "CI_NAME",
    ];
    VARIABLES
        .iter()
        .any(|name| std::env::var_os(name).is_some())
}

// 【補足】単体テスト。#[cfg(test)] は `cargo test` のときだけコンパイルされるモジュール（Java の src/test に相当するが同じファイル内に書く）。
// テストは主に (1) 複数プロセス間の排他（ID 作成・登録送信）、(2) 有効/無効の優先順位、(3) 送信成功時だけ
// マーカーを書くこと、(4) ペイロードに内容（プロンプト・パス・URL 等）が入らないこと、(5) バケット境界、を検証する。
#[cfg(test)]
mod tests {
    use super::*;
    use std::process::{Child, Command};
    use std::sync::Mutex;
    use std::time::Instant;

    // 【補足】Rust のテストは既定で並列実行されるが、環境変数はプロセス全体で共有されるため、
    // 環境変数を書き換えるテストは ENV_LOCK を取って直列化する。TEST_CHILD_* は子プロセス版テストへの指示用。
    static ENV_LOCK: Mutex<()> = Mutex::new(());
    const TEST_CHILD_KIND: &str = "CUA_DRIVER_TELEMETRY_TEST_CHILD_KIND";
    const TEST_CHILD_ROOT: &str = "CUA_DRIVER_TELEMETRY_TEST_CHILD_ROOT";
    const TEST_CHILD_INDEX: &str = "CUA_DRIVER_TELEMETRY_TEST_CHILD_INDEX";
    const TEST_CHILD_CANDIDATE: &str = "CUA_DRIVER_TELEMETRY_TEST_CHILD_CANDIDATE";

    // 【補足】一時ディレクトリを作って CUA_DRIVER_TELEMETRY_HOME をそこに向け、有効化の環境変数を消してからテスト本体を実行し、
    // 終わったら片付けて環境変数を元に戻す。実ユーザーのホームを汚さないための隔離。
    // `unsafe` ブロック: set_var/remove_var はマルチスレッドでの競合の恐れから Rust 2024 エディションで unsafe 扱いになった。
    // このクレートは edition 2021 なので必須ではないが、【推測】将来の移行に備えて囲んでいる。
    fn with_isolated_home<R>(test: impl FnOnce(&Path) -> R) -> R {
        let root = std::env::temp_dir().join(format!("cua-telemetry-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let telemetry_home = root.join(HOME_SUBDIRECTORY);
        let old_telemetry_home = std::env::var_os(ENV_TELEMETRY_HOME);
        unsafe {
            std::env::set_var(ENV_TELEMETRY_HOME, &telemetry_home);
            std::env::remove_var(ENV_TELEMETRY_ENABLED);
            std::env::remove_var(ENV_TELEMETRY_ENABLED_COMPAT);
        }
        let result = test(&root);
        let _ = std::fs::remove_dir_all(&root);
        unsafe {
            match old_telemetry_home {
                Some(value) => std::env::set_var(ENV_TELEMETRY_HOME, value),
                None => std::env::remove_var(ENV_TELEMETRY_HOME),
            }
        }
        result
    }

    // 【補足】以下はプロセス間の同期用ヘルパー。ファイルの出現を合図として使い、10ms 間隔でポーリングする
    // （ready-N: 子の準備完了、go: 一斉スタート、winner-ready / release-winner: 勝者プロセスの一時停止と再開）。
    fn wait_for_path(path: &Path, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if path.exists() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        path.exists()
    }

    fn wait_for_children_ready(directory: &Path, count: usize, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            let ready = std::fs::read_dir(directory)
                .ok()
                .into_iter()
                .flatten()
                .filter_map(Result::ok)
                .filter(|entry| entry.file_name().to_string_lossy().starts_with("ready-"))
                .count();
            if ready == count {
                return true;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        false
    }

    fn wait_for_child(child: &mut Child, timeout: Duration) -> Option<std::process::ExitStatus> {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if let Some(status) = child.try_wait().expect("poll test child") {
                return Some(status);
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        child.try_wait().expect("poll test child")
    }

    // 【補足】テスト実行ファイル自身を、特定のテスト関数だけ（--exact）実行する子プロセスとして起動する。
    // 本当に別プロセスを立てることで、ファイルロックによる排他がプロセス間で効くかを検証できる。
    fn spawn_test_child(kind: &str, root: &Path, index: usize) -> Child {
        let mut command = Command::new(std::env::current_exe().expect("current test executable"));
        command
            .arg(match kind {
                "identity" => "telemetry::tests::identity_process_child",
                "lifecycle-winner" | "lifecycle-contender" => {
                    "telemetry::tests::lifecycle_process_child"
                }
                _ => panic!("unknown test child kind"),
            })
            .arg("--exact")
            .arg("--nocapture")
            .env(TEST_CHILD_KIND, kind)
            .env(TEST_CHILD_ROOT, root)
            .env(TEST_CHILD_INDEX, index.to_string())
            .env(TEST_CHILD_CANDIDATE, uuid::Uuid::new_v4().to_string());
        if kind.starts_with("lifecycle-") {
            command.env(ENV_TELEMETRY_ENABLED, "true");
        }
        command.spawn().expect("spawn telemetry test child")
    }

    // 【補足】子プロセス側の処理（TEST_CHILD_KIND=identity のときだけ動き、通常のテスト実行では即 return）。
    // 準備完了を知らせ、go の合図を待ってから一斉に ID 作成を試み、結果の ID をファイルに書く。
    #[test]
    fn identity_process_child() {
        if std::env::var(TEST_CHILD_KIND).ok().as_deref() != Some("identity") {
            return;
        }
        let root = PathBuf::from(std::env::var_os(TEST_CHILD_ROOT).expect("test child root"));
        let index = std::env::var(TEST_CHILD_INDEX).expect("test child index");
        let candidate = std::env::var(TEST_CHILD_CANDIDATE).expect("test child candidate");
        std::fs::write(root.join(format!("ready-{index}")), "1").expect("signal ready");
        assert!(wait_for_path(&root.join("go"), Duration::from_secs(15)));
        let path = marker_path(TELEMETRY_ID_FILE_NAME).expect("identity path");
        let id = persist_install_id_if_absent(&path, &candidate).expect("persist identity");
        std::fs::write(root.join(format!("result-{index}")), id).expect("write result");
    }

    // 【補足】子プロセス側の処理（lifecycle-winner / lifecycle-contender）。送信関数をモックに差し替え、送ったイベントを
    // ファイルに記録して常に 200 を返す。winner は 1 件目の送信中に親の合図（release-winner）が来るまで止まり、
    // その間ロックを保持し続ける。
    #[test]
    fn lifecycle_process_child() {
        let Ok(kind) = std::env::var(TEST_CHILD_KIND) else {
            return;
        };
        if !matches!(kind.as_str(), "lifecycle-winner" | "lifecycle-contender") {
            return;
        }
        let root = PathBuf::from(std::env::var_os(TEST_CHILD_ROOT).expect("test child root"));
        let index = std::env::var(TEST_CHILD_INDEX).expect("test child index");
        let mut call = 0usize;
        capture_install_with_poster(|payload| {
            call += 1;
            std::fs::write(
                root.join(format!("event-{index}-{call}.json")),
                serde_json::to_vec(payload).expect("serialize captured event"),
            )
            .expect("write captured event");
            if kind == "lifecycle-winner" && call == 1 {
                std::fs::write(root.join("winner-ready"), "1").expect("signal winner ready");
                if !wait_for_path(&root.join("release-winner"), Duration::from_secs(15)) {
                    return Err("parent did not release lifecycle winner".to_owned());
                }
            }
            Ok(200)
        });
        std::fs::write(
            root.join(format!("observed-id-{index}")),
            read_install_id().unwrap_or_default(),
        )
        .expect("write observed identity");
    }

    // 【補足】8 プロセスが同時に ID を作ろうとしても、全員が同じ 1 つの ID を得ることを検証（ID ロック + 再読込の効果）。
    #[test]
    fn installation_identity_creation_is_atomic_across_processes() {
        let _guard = ENV_LOCK.lock().unwrap();
        with_isolated_home(|root| {
            const CHILDREN: usize = 8;
            let mut children: Vec<_> = (0..CHILDREN)
                .map(|index| spawn_test_child("identity", root, index))
                .collect();
            assert!(wait_for_children_ready(
                root,
                CHILDREN,
                Duration::from_secs(15)
            ));
            std::fs::write(root.join("go"), "1").unwrap();
            for child in &mut children {
                let status = wait_for_child(child, Duration::from_secs(15));
                if status.is_none() {
                    let _ = child.kill();
                    let _ = child.wait();
                }
                assert!(
                    status.is_some_and(|status| status.success()),
                    "identity child must finish successfully"
                );
            }

            let persisted = read_install_id().expect("persisted identity");
            assert!(uuid::Uuid::parse_str(&persisted).is_ok());
            for index in 0..CHILDREN {
                let observed = std::fs::read_to_string(root.join(format!("result-{index}")))
                    .expect("child result");
                assert_eq!(observed, persisted);
            }
        });
    }

    // 【補足】winner が送信中（ロック保持中）に contender を起動し、contender が待たずに（5 秒以内に）終了すること、
    // そして登録イベントとリリースイベントがそれぞれ 1 回だけ、同じ ID で送られることを検証する。
    // ネットワークが遅くても他のプロセスが巻き込まれて止まらないことの保証。
    #[test]
    fn lifecycle_registration_is_single_writer_and_non_blocking_across_processes() {
        let _guard = ENV_LOCK.lock().unwrap();
        with_isolated_home(|root| {
            let mut winner = spawn_test_child("lifecycle-winner", root, 0);
            assert!(wait_for_path(
                &root.join("winner-ready"),
                Duration::from_secs(15)
            ));

            let mut contender = spawn_test_child("lifecycle-contender", root, 1);
            let contender_status = wait_for_child(&mut contender, Duration::from_secs(5));
            if contender_status.is_none() {
                let _ = std::fs::write(root.join("release-winner"), "1");
                let _ = contender.kill();
                let _ = winner.kill();
            }
            assert!(
                contender_status.is_some_and(|status| status.success()),
                "contender must skip a busy lifecycle lock without waiting for network delivery"
            );

            std::fs::write(root.join("release-winner"), "1").unwrap();
            let winner_status = wait_for_child(&mut winner, Duration::from_secs(15));
            if winner_status.is_none() {
                let _ = winner.kill();
                let _ = winner.wait();
            }
            assert!(
                winner_status.is_some_and(|status| status.success()),
                "lifecycle winner must finish successfully"
            );

            let mut events = std::fs::read_dir(root)
                .unwrap()
                .filter_map(Result::ok)
                .filter(|entry| entry.file_name().to_string_lossy().starts_with("event-"))
                .map(|entry| {
                    serde_json::from_slice::<Value>(&std::fs::read(entry.path()).unwrap()).unwrap()
                })
                .collect::<Vec<_>>();
            events.sort_by_key(|event| event["event"].as_str().unwrap_or_default().to_owned());
            assert_eq!(events.len(), 2);
            assert_eq!(
                events
                    .iter()
                    .filter(|item| item["event"] == event::INSTALLATION_REGISTERED)
                    .count(),
                1
            );
            assert_eq!(
                events
                    .iter()
                    .filter(|item| item["event"] == event::RELEASE_INSTALLED)
                    .count(),
                1
            );
            let persisted = read_install_id().expect("persisted identity");
            assert!(events.iter().all(|item| item["distinct_id"] == persisted));
            for index in 0..=1 {
                assert_eq!(
                    std::fs::read_to_string(root.join(format!("observed-id-{index}"))).unwrap(),
                    persisted
                );
            }
            assert!(root
                .join(HOME_SUBDIRECTORY)
                .join(INSTALLATION_RECORDED_FILE_NAME)
                .exists());
            assert!(release_marker_path(current_product_version())
                .unwrap()
                .exists());
        });
    }

    // 【補足】有効判定の優先順位（環境変数 > 保存設定 > 既定の無効）を検証。
    #[test]
    fn precedence_is_environment_then_persisted_then_disabled_default() {
        let _guard = ENV_LOCK.lock().unwrap();
        with_isolated_home(|_| {
            assert_eq!(effective_enabled(), (false, "default"));
            set_enabled(false).unwrap();
            assert_eq!(effective_enabled(), (false, "persisted"));
            unsafe {
                std::env::set_var(ENV_TELEMETRY_ENABLED, "true");
            }
            assert_eq!(effective_enabled(), (true, "environment"));
            unsafe {
                std::env::remove_var(ENV_TELEMETRY_ENABLED);
            }
        });
    }

    // 【補足】インストール経路は環境変数 > 保存ファイル > first_run の順で決まり、不正な値は無視されることを検証。
    // 保存ファイルがあることで、インストーラー終了後の登録送信でも正しい経路を報告できる（first_run と誤記録しない）。
    #[test]
    fn persisted_install_channel_prevents_first_run_attribution_race() {
        let _guard = ENV_LOCK.lock().unwrap();
        with_isolated_home(|root| {
            let home = root.join(HOME_SUBDIRECTORY);
            std::fs::create_dir_all(&home).unwrap();
            std::fs::write(
                home.join(TELEMETRY_INSTALL_CHANNEL_FILE_NAME),
                "install_script",
            )
            .unwrap();
            assert_eq!(install_channel(), "install_script");

            unsafe {
                std::env::set_var(ENV_INSTALL_CHANNEL, "update_apply");
            }
            assert_eq!(install_channel(), "update_apply");
            unsafe {
                std::env::remove_var(ENV_INSTALL_CHANNEL);
            }

            std::fs::write(home.join(TELEMETRY_INSTALL_CHANNEL_FILE_NAME), "invalid").unwrap();
            assert_eq!(install_channel(), "first_run");
        });
    }

    // 【補足】無効時は送信関数が一度も呼ばれず、マーカーも作られず、既存の ID も消されないことを検証。
    #[test]
    fn disabled_install_makes_no_request_or_marker_and_keeps_existing_id() {
        let _guard = ENV_LOCK.lock().unwrap();
        with_isolated_home(|root| {
            let home = root.join(HOME_SUBDIRECTORY);
            std::fs::create_dir_all(&home).unwrap();
            let id = uuid::Uuid::new_v4().to_string();
            std::fs::write(home.join(TELEMETRY_ID_FILE_NAME), &id).unwrap();
            set_enabled(false).unwrap();
            unsafe {
                std::env::set_var(ENV_TELEMETRY_ENABLED, "false");
            }
            let mut calls = 0;
            capture_install_with_poster(|_| {
                calls += 1;
                Ok(200)
            });
            assert_eq!(calls, 0);
            assert_eq!(read_install_id().as_deref(), Some(id.as_str()));
            assert!(!home.join(INSTALLATION_RECORDED_FILE_NAME).exists());
            assert!(!home.join(TELEMETRY_RETRY_AFTER_FILE_NAME).exists());
            unsafe {
                std::env::remove_var(ENV_TELEMETRY_ENABLED);
            }
        });
    }

    // 【補足】無効時に権限ゲートのイベント関数を呼んでも、ID ファイルが作られないこと（無効なら痕跡を残さない）を検証。
    #[test]
    fn disabled_permissions_events_do_not_create_an_installation_id() {
        let _guard = ENV_LOCK.lock().unwrap();
        with_isolated_home(|_| {
            set_enabled(false).unwrap();
            capture_permissions_gate_started(true, false);
            capture_permissions_gate_dismissed(true, false, Duration::from_secs(3));
            capture_permissions_gate_completed(
                true,
                false,
                true,
                true,
                "dismissed_then_granted",
                Duration::from_secs(3),
            );
            assert!(read_install_id().is_none());
        });
    }

    // 【補足】権限ゲートの結果分類の全組み合わせ。失敗（タイムアウト）は閉じたかどうかに関係なく timeout。
    #[test]
    fn permissions_resolution_covers_grant_dismissal_recovery_and_timeout() {
        assert_eq!(permissions_gate_resolution(false, false), "granted");
        assert_eq!(
            permissions_gate_resolution(false, true),
            "dismissed_then_granted"
        );
        assert_eq!(permissions_gate_resolution(true, false), "timeout");
        assert_eq!(permissions_gate_resolution(true, true), "timeout");
    }

    // 【補足】登録は 200、リリースは 500 を返すモックで、登録マーカーだけが書かれることを検証。
    // 再試行禁止ファイルを消して再実行すると、リリースのマーカーも書かれる（イベントごとに独立して成功を記録する）。
    #[test]
    fn lifecycle_markers_are_written_only_after_each_2xx() {
        let _guard = ENV_LOCK.lock().unwrap();
        with_isolated_home(|root| {
            set_enabled(true).unwrap();
            let home = root.join(HOME_SUBDIRECTORY);
            let mut calls = 0;
            capture_install_with_poster(|_| {
                calls += 1;
                if calls == 1 {
                    Ok(200)
                } else {
                    Ok(500)
                }
            });
            assert!(home.join(INSTALLATION_RECORDED_FILE_NAME).exists());
            assert!(!release_marker_path(current_product_version())
                .unwrap()
                .exists());

            remove_file_if_exists(&home.join(TELEMETRY_RETRY_AFTER_FILE_NAME)).unwrap();
            capture_install_with_poster(|_| Ok(200));
            assert!(release_marker_path(current_product_version())
                .unwrap()
                .exists());
        });
    }

    // 【補足】503 で失敗すると再試行禁止期間に入り、マーカーは書かれず、直後の再実行では送信されないことを検証。
    // 送信先が落ちているときに、コマンドを実行するたびにネットワーク待ちが発生するのを防ぐため。
    #[test]
    fn failed_lifecycle_delivery_defers_retries_without_marking_success() {
        let _guard = ENV_LOCK.lock().unwrap();
        with_isolated_home(|root| {
            set_enabled(true).unwrap();
            let home = root.join(HOME_SUBDIRECTORY);
            let mut calls = 0;
            capture_install_with_poster(|_| {
                calls += 1;
                Ok(503)
            });
            assert_eq!(calls, 1);
            assert!(lifecycle_retry_deferred());
            assert!(!home.join(INSTALLATION_RECORDED_FILE_NAME).exists());

            capture_install_with_poster(|_| {
                calls += 1;
                Ok(200)
            });
            assert_eq!(
                calls, 1,
                "retry backoff must prevent per-command network stalls"
            );
        });
    }

    // 【補足】reset-id で ID とマーカーは消えるが、有効/無効の設定は残ることを検証。
    #[test]
    fn reset_erases_identity_and_markers_but_preserves_preference() {
        let _guard = ENV_LOCK.lock().unwrap();
        with_isolated_home(|root| {
            set_enabled(false).unwrap();
            let home = root.join(HOME_SUBDIRECTORY);
            std::fs::write(
                home.join(TELEMETRY_ID_FILE_NAME),
                uuid::Uuid::new_v4().to_string(),
            )
            .unwrap();
            write_marker(&home.join(INSTALLATION_RECORDED_FILE_NAME)).unwrap();
            write_marker(&release_marker_path("1.2.3").unwrap()).unwrap();
            reset_id().unwrap();
            assert_eq!(persisted_enabled(), Some(false));
            assert!(read_install_id().is_none());
            assert!(!home.join(INSTALLATION_RECORDED_FILE_NAME).exists());
        });
    }

    // 【補足】旧ディレクトリの ID も消されることを検証（消さないと次回の移行処理で旧 ID が復活してしまう）。
    #[test]
    fn reset_erases_legacy_identity_before_migration_can_restore_it() {
        let _guard = ENV_LOCK.lock().unwrap();
        let root =
            std::env::temp_dir().join(format!("cua-telemetry-reset-{}", uuid::Uuid::new_v4()));
        let current = root.join(HOME_SUBDIRECTORY);
        let legacy = root.join(LEGACY_HOME_SUBDIRECTORY);
        std::fs::create_dir_all(&legacy).unwrap();
        let legacy_id = uuid::Uuid::new_v4().to_string();
        std::fs::write(legacy.join(TELEMETRY_ID_FILE_NAME), &legacy_id).unwrap();
        std::fs::write(legacy.join(INSTALLATION_RECORDED_FILE_NAME), "1").unwrap();

        reset_id_in_homes(&current, Some(&legacy)).unwrap();
        assert!(!current.join(TELEMETRY_ID_FILE_NAME).exists());
        assert!(!legacy.join(TELEMETRY_ID_FILE_NAME).exists());
        assert!(!legacy.join(INSTALLATION_RECORDED_FILE_NAME).exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    // 【補足】スキーマ v3 のペイロードについて、必須の共通プロパティがすべてあること、IP やクライアント時刻、
    // GeoIP 無効化フラグを含まないこと、プロンプト・URL・パス等の禁止語が JSON 全体に一切現れないことを検証。
    #[test]
    fn v3_payload_allows_server_geoip_without_sending_an_ip_or_client_timestamp() {
        let _guard = ENV_LOCK.lock().unwrap();
        let identity = InstallationIdentity {
            id: "test-id".into(),
            persisted: true,
        };
        let payload = build_payload(
            event::MCP_TOOL_COMPLETED,
            &bounded_properties(&[
                ("tool_name", Value::String("click".into())),
                ("success", Value::Bool(true)),
            ]),
            &identity,
            Transport::McpStdio,
        );
        assert!(payload.get("timestamp").is_none());
        let properties = payload["properties"].as_object().unwrap();
        for required in [
            "telemetry_schema_version",
            "product_version",
            "os_family",
            "os_major",
            "arch",
            "is_ci",
            "is_synthetic",
            "transport",
            "process_session_id",
            "id_persisted",
            "$process_person_profile",
            "$lib",
            "$lib_version",
            "tool_name",
            "success",
        ] {
            assert!(properties.contains_key(required), "missing {required}");
        }
        assert_eq!(properties["telemetry_schema_version"], 3);
        assert_eq!(properties["is_synthetic"], false);
        assert!(!properties.contains_key("$geoip_disable"));
        assert!(!properties.contains_key("$ip"));
        let serialized = serde_json::to_string(&payload)
            .unwrap()
            .to_ascii_lowercase();
        for forbidden in [
            "prompt",
            "task_text",
            "arguments",
            "result_text",
            "typed_text",
            "clipboard",
            "screenshot",
            "accessibility_tree",
            "window_title",
            "application_name",
            "file_path",
            "url",
            "raw_error",
            "stack_trace",
            "initialize_payload",
        ] {
            assert!(
                !serialized.contains(forbidden),
                "payload contains {forbidden}: {serialized}"
            );
        }
    }

    // 【補足】CUA_DRIVER_TELEMETRY_SYNTHETIC を設定すると is_synthetic=true になる（テスト・検証用の送信を本番集計から除外するための印）。
    #[test]
    fn synthetic_marker_is_explicit_and_common_to_all_events() {
        let _guard = ENV_LOCK.lock().unwrap();
        let original = std::env::var_os(ENV_TELEMETRY_SYNTHETIC);
        unsafe {
            std::env::set_var(ENV_TELEMETRY_SYNTHETIC, "true");
        }
        let payload = inspect_event(event::MCP_TOOL_COMPLETED).unwrap();
        assert_eq!(payload["properties"]["is_synthetic"], true);
        unsafe {
            match original {
                Some(value) => std::env::set_var(ENV_TELEMETRY_SYNTHETIC, value),
                None => std::env::remove_var(ENV_TELEMETRY_SYNTHETIC),
            }
        }
    }

    // 【補足】`telemetry inspect` のサンプルが、実際の送信スキーマ（プロパティ名・固定値・経路）と一致し、禁止語を含まないことを検証。
    #[test]
    fn inspect_events_match_the_emitted_bounded_schema() {
        let session = inspect_event(event::MCP_SESSION_STARTED).unwrap();
        let session_properties = session["properties"].as_object().unwrap();
        for field in [
            "mcp_client",
            "mcp_client_version_major",
            "protocol_version",
            "capability_tools",
            "capability_roots",
            "capability_sampling",
            "capability_experimental",
            "capability_elicitation_form",
            "capability_elicitation_url",
            "reported_provider",
            "reported_model",
            "reported_agent",
            "reported_agent_version_major",
            "execution_mode",
        ] {
            assert!(session_properties.contains_key(field), "missing {field}");
        }

        let tool = inspect_event(event::MCP_TOOL_COMPLETED).unwrap();
        assert_eq!(tool["properties"]["duration_bucket"], "lt_10ms");
        assert_eq!(tool["properties"]["operation"], "not_applicable");
        assert_eq!(tool["properties"]["refusal_code"], "none");
        assert_eq!(tool["properties"]["computer_action"], false);
        assert!(matches!(
            tool["properties"]["execution_mode"].as_str(),
            Some("embedded" | "standalone")
        ));
        let mcp_start = inspect_event(event::MCP_STARTUP_COMPLETED).unwrap();
        assert_eq!(mcp_start["properties"]["transport"], "mcp_stdio");
        assert_eq!(mcp_start["properties"]["path"], "daemon_proxy");
        assert_eq!(
            mcp_start["properties"]["execution_mode"],
            tool["properties"]["execution_mode"]
        );
        let permissions_started = inspect_event(event::PERMISSIONS_GATE_STARTED).unwrap();
        assert_eq!(permissions_started["properties"]["transport"], "daemon");
        assert_eq!(
            permissions_started["properties"]["missing_accessibility"],
            true
        );
        assert_eq!(
            permissions_started["properties"]["missing_screen_recording"],
            true
        );
        assert!(permissions_started["properties"]
            .get("duration_bucket")
            .is_none());
        let permissions_dismissed = inspect_event(event::PERMISSIONS_GATE_DISMISSED).unwrap();
        assert_eq!(permissions_dismissed["properties"]["transport"], "daemon");
        assert_eq!(
            permissions_dismissed["properties"]["duration_bucket"],
            "2s_9_999ms"
        );
        let permissions = inspect_event(event::PERMISSIONS_GATE_COMPLETED).unwrap();
        assert_eq!(permissions["properties"]["resolution"], "granted");
        for payload in [permissions_started, permissions_dismissed, permissions] {
            assert_eq!(payload["properties"]["telemetry_schema_version"], 3);
            assert!(payload.get("timestamp").is_none());
            let serialized = serde_json::to_string(&payload)
                .unwrap()
                .to_ascii_lowercase();
            for forbidden in [
                "prompt",
                "arguments",
                "result_text",
                "typed_text",
                "screenshot",
                "accessibility_tree",
                "window_title",
                "application_name",
                "file_path",
                "socket",
                "raw_error",
                "stack_trace",
                "$ip",
            ] {
                assert!(
                    !serialized.contains(forbidden),
                    "permissions payload contains {forbidden}: {serialized}"
                );
            }
        }
        let serve_start = inspect_event(event::SERVE_START_LEGACY).unwrap();
        assert_eq!(serve_start["properties"]["transport"], "daemon");
    }

    // 【補足】更新確認 → 適用開始 → 適用完了（ファネル）の各イベントのサンプルが、決められたプロパティだけを持つことを検証。
    #[test]
    fn update_events_expose_only_bounded_funnel_properties() {
        let checked = inspect_event(event::UPDATE_CHECKED).unwrap();
        assert_eq!(checked["properties"]["source"], "cli");
        assert_eq!(checked["properties"]["outcome"], "available");
        assert_eq!(checked["properties"]["target_version"], "1.2.3");
        assert_eq!(checked["properties"]["cache_hit"], false);

        let started = inspect_event(event::UPDATE_APPLY_STARTED).unwrap();
        assert_eq!(started["properties"]["target_version"], "1.2.3");
        assert_eq!(started["properties"]["daemon_was_running"], false);

        let completed = inspect_event(event::UPDATE_APPLY_COMPLETED).unwrap();
        assert_eq!(completed["properties"]["outcome"], "installed");
        assert_eq!(completed["properties"]["failure_class"], "none");
        assert_eq!(completed["properties"]["duration_bucket"], "2s_9_999ms");

        for payload in [checked, started, completed] {
            let serialized = serde_json::to_string(&payload)
                .unwrap()
                .to_ascii_lowercase();
            for forbidden in [
                "raw_error",
                "exit_code",
                "install_command",
                "release_notes_url",
                "file_path",
                "arguments",
                "prompt",
                "$ip",
            ] {
                assert!(
                    !serialized.contains(forbidden),
                    "update payload contains {forbidden}: {serialized}"
                );
            }
        }
    }

    // 【補足】MCP セッション開始の重複排除キーは、stdio なら経路だけ、HTTP なら経路 + クライアントカテゴリになることを検証。
    #[test]
    fn session_observation_keys_are_bounded_by_transport_and_client_category() {
        assert_eq!(
            mcp_session_observation_key(Transport::McpStdio, "claude_code"),
            "mcp_stdio"
        );
        assert_eq!(
            mcp_session_observation_key(Transport::McpHttp, "claude_code"),
            "mcp_http:claude_code"
        );
        assert_eq!(
            mcp_session_observation_key(Transport::McpHttp, "other"),
            "mcp_http:other"
        );
    }

    // 【補足】組み込みモードの判定は、コアの環境変数がちょうど "1" のときだけ（"true" では standalone）であることを検証。
    #[test]
    fn execution_mode_requires_the_exact_embedded_sentinel() {
        let _guard = ENV_LOCK.lock().unwrap();
        let name = cua_driver_core::EMBEDDED_ENV;
        let original = std::env::var_os(name);
        unsafe {
            std::env::remove_var(name);
        }
        assert_eq!(execution_mode(), "standalone");
        unsafe {
            std::env::set_var(name, "1");
        }
        assert_eq!(execution_mode(), "embedded");
        unsafe {
            std::env::set_var(name, "true");
        }
        assert_eq!(execution_mode(), "standalone");
        unsafe {
            match original {
                Some(value) => std::env::set_var(name, value),
                None => std::env::remove_var(name),
            }
        }
    }

    // 【補足】click（成功）・escalate_session（auto で昇格）・page（失敗）の 3 回のツール完了を観測させ、
    // 終了イベントのバケット値・各フラグ・複数経路判定・自動昇格の理由が正しく、セッション ID などの内容が入らないことを検証。
    #[test]
    fn agent_session_aggregate_is_bounded_content_free_and_multi_transport() {
        use cua_driver_core::server::{
            DurationBucket, OutputSizeBucket, OutputType, ToolCompletionObservation, ToolErrorClass,
        };

        let mut state = AgentSessionState::new(
            Transport::McpStdio,
            cua_driver_core::session::SessionClientKind::PythonSdk,
            cua_driver_core::CaptureScope::Auto,
        );
        state.started = std::time::Instant::now() - Duration::from_secs(75);
        state.observe(
            Transport::McpHttp,
            true,
            Some(cua_driver_core::session::CaptureModality::Window),
            None,
            &ToolCompletionObservation {
                tool_name: "click".into(),
                operation: cua_driver_core::server::ToolOperation::NotApplicable,
                computer_action: true,
                success: true,
                error_class: ToolErrorClass::None,
                refusal_code: cua_driver_core::server::ToolRefusalCode::None,
                duration_bucket: DurationBucket::Under10Ms,
                output_type: OutputType::Text,
                output_size_bucket: OutputSizeBucket::Under1KiB,
            },
        );
        state.observe(
            Transport::McpHttp,
            false,
            None,
            Some(cua_driver_core::EscalationReason::NoWindowTarget),
            &ToolCompletionObservation {
                tool_name: "escalate_session".into(),
                operation: cua_driver_core::server::ToolOperation::NotApplicable,
                computer_action: false,
                success: true,
                error_class: ToolErrorClass::None,
                refusal_code: cua_driver_core::server::ToolRefusalCode::None,
                duration_bucket: DurationBucket::Under10Ms,
                output_type: OutputType::Text,
                output_size_bucket: OutputSizeBucket::Under1KiB,
            },
        );
        state.observe(
            Transport::McpHttp,
            false,
            Some(cua_driver_core::session::CaptureModality::Desktop),
            None,
            &ToolCompletionObservation {
                tool_name: "page".into(),
                operation: cua_driver_core::server::ToolOperation::QueryDom,
                computer_action: false,
                success: false,
                error_class: ToolErrorClass::InternalError,
                refusal_code: cua_driver_core::server::ToolRefusalCode::None,
                duration_bucket: DurationBucket::Ms50To249,
                output_type: OutputType::Empty,
                output_size_bucket: OutputSizeBucket::Empty,
            },
        );
        let properties = state.ended_properties(
            cua_driver_core::session::SessionEndReason::Explicit,
            Some(cua_driver_core::session::CursorOutcomeObservation {
                observed: true,
                enabled: true,
                visible: true,
                theme: cua_driver_core::session::CursorThemeCategory::Custom,
                motion_customized: true,
                active_cursor_count: 3,
            }),
        );
        assert_eq!(properties["duration_bucket"], "1_4min");
        assert_eq!(properties["tool_count_bucket"], "1_4");
        assert_eq!(properties["computer_action_count_bucket"], "1_4");
        assert_eq!(properties["error_count_bucket"], "1");
        assert_eq!(properties["had_successful_tool"], true);
        assert_eq!(properties["had_successful_computer_action"], true);
        assert_eq!(properties["used_page"], true);
        assert_eq!(properties["used_browser"], false);
        assert_eq!(properties["browser_refusal_count_bucket"], "0");
        assert_eq!(properties["cursor_theme"], "custom");
        assert_eq!(properties["cursor_motion_customized"], true);
        assert_eq!(properties["multi_cursor_bucket"], "3_5");
        assert_eq!(properties["observed_multiple_transports"], true);
        assert_eq!(properties["client_kind"], "python_sdk");
        assert_eq!(properties["used_window_modality"], true);
        assert_eq!(properties["used_desktop_modality"], true);
        assert_eq!(properties["capture_scope"], "auto");
        assert_eq!(properties["auto_escalated_to_desktop"], true);
        assert_eq!(properties["escalation_reason"], "no_window_target");

        let serialized = serde_json::to_string(&properties)
            .unwrap()
            .to_ascii_lowercase();
        for forbidden in [
            "private-session-id",
            "arguments",
            "selector",
            "typed_text",
            "screenshot",
            "window_title",
            "file_path",
            "raw_error",
        ] {
            assert!(
                !serialized.contains(forbidden),
                "aggregate contains {forbidden}: {serialized}"
            );
        }
    }

    // 【補足】escalate_session が失敗した場合や、最初から desktop モードの場合は「自動昇格」として数えないことを検証。
    #[test]
    fn failed_or_non_auto_escalation_is_not_counted() {
        use cua_driver_core::server::{
            DurationBucket, OutputSizeBucket, OutputType, ToolCompletionObservation,
            ToolErrorClass, ToolOperation, ToolRefusalCode,
        };

        let failed = ToolCompletionObservation {
            tool_name: "escalate_session".into(),
            operation: ToolOperation::NotApplicable,
            computer_action: false,
            success: false,
            error_class: ToolErrorClass::InvalidParams,
            refusal_code: ToolRefusalCode::None,
            duration_bucket: DurationBucket::Under10Ms,
            output_type: OutputType::Text,
            output_size_bucket: OutputSizeBucket::Under1KiB,
        };
        let mut auto = AgentSessionState::new(
            Transport::Daemon,
            cua_driver_core::session::SessionClientKind::TypescriptSdk,
            cua_driver_core::CaptureScope::Auto,
        );
        auto.observe(
            Transport::Daemon,
            false,
            None,
            Some(cua_driver_core::EscalationReason::Other),
            &failed,
        );
        let properties =
            auto.ended_properties(cua_driver_core::session::SessionEndReason::Explicit, None);
        assert_eq!(properties["auto_escalated_to_desktop"], false);
        assert_eq!(properties["escalation_reason"], "not_applicable");

        let mut desktop = AgentSessionState::new(
            Transport::Daemon,
            cua_driver_core::session::SessionClientKind::PythonSdk,
            cua_driver_core::CaptureScope::Desktop,
        );
        let mut successful = failed;
        successful.success = true;
        successful.error_class = ToolErrorClass::None;
        desktop.observe(
            Transport::Daemon,
            false,
            None,
            Some(cua_driver_core::EscalationReason::Other),
            &successful,
        );
        let properties =
            desktop.ended_properties(cua_driver_core::session::SessionEndReason::Explicit, None);
        assert_eq!(properties["auto_escalated_to_desktop"], false);
        assert_eq!(properties["escalation_reason"], "not_applicable");
    }

    // 【補足】ブラウザ操作が拒否された場合（success=true だが refusal_code あり）、ツールイベントには拒否コードが出る一方、
    // セッション集計では「完了したコンピューター操作」に数えず、拒否数として数えることを検証。
    #[test]
    fn browser_refusal_is_bounded_and_not_a_completed_computer_action() {
        use cua_driver_core::server::{
            DurationBucket, OutputSizeBucket, OutputType, ToolCompletionObservation,
            ToolErrorClass, ToolOperation, ToolRefusalCode,
        };

        let outcome = ToolCompletionObservation {
            tool_name: "browser_click".into(),
            operation: ToolOperation::BrowserClickTrusted,
            computer_action: true,
            success: true,
            error_class: ToolErrorClass::None,
            refusal_code: ToolRefusalCode::BrowserInputTrustUnavailable,
            duration_bucket: DurationBucket::Ms50To249,
            output_type: OutputType::Text,
            output_size_bucket: OutputSizeBucket::Under1KiB,
        };
        let event_properties = tool_completion_properties(outcome.clone());
        assert_eq!(event_properties["success"], true);
        assert_eq!(event_properties["error_class"], "none");
        assert_eq!(
            event_properties["refusal_code"],
            "browser_input_trust_unavailable"
        );
        assert_eq!(event_properties["operation"], "browser_click_trusted");

        let mut state = AgentSessionState::new(
            Transport::McpStdio,
            cua_driver_core::session::SessionClientKind::Mcp,
            cua_driver_core::CaptureScope::Window,
        );
        state.observe(Transport::McpStdio, true, None, None, &outcome);
        let session_properties =
            state.ended_properties(cua_driver_core::session::SessionEndReason::Explicit, None);
        assert_eq!(session_properties["computer_action_count_bucket"], "0");
        assert_eq!(session_properties["error_count_bucket"], "0");
        assert_eq!(session_properties["browser_refusal_count_bucket"], "1");
        assert_eq!(session_properties["had_successful_tool"], true);
        assert_eq!(session_properties["had_successful_computer_action"], false);
        assert_eq!(session_properties["used_browser"], true);
    }

    // 【補足】各ブラウザ系ツールで used_browser が立ち、引数由来の値（保存先・入力テキスト・ファイルパス）が集計に残らないことを検証。
    #[test]
    fn every_browser_tool_marks_the_session_without_retaining_arguments() {
        use cua_driver_core::server::{
            DurationBucket, OutputSizeBucket, OutputType, ToolCompletionObservation,
            ToolErrorClass, ToolOperation, ToolRefusalCode,
        };

        for (tool_name, operation) in [
            ("browser_dialog", ToolOperation::BrowserDialogAccept),
            (
                "browser_set_input_files",
                ToolOperation::BrowserSetInputFiles,
            ),
            ("browser_download", ToolOperation::BrowserDownload),
            (
                "browser_pointer",
                ToolOperation::BrowserPointerDoubleClickDomEvent,
            ),
        ] {
            let mut state = AgentSessionState::new(
                Transport::McpStdio,
                cua_driver_core::session::SessionClientKind::Mcp,
                cua_driver_core::CaptureScope::Window,
            );
            state.observe(
                Transport::McpStdio,
                true,
                None,
                None,
                &ToolCompletionObservation {
                    tool_name: tool_name.into(),
                    operation,
                    computer_action: true,
                    success: true,
                    error_class: ToolErrorClass::None,
                    refusal_code: ToolRefusalCode::None,
                    duration_bucket: DurationBucket::Under10Ms,
                    output_type: OutputType::Text,
                    output_size_bucket: OutputSizeBucket::Under1KiB,
                },
            );
            let properties =
                state.ended_properties(cua_driver_core::session::SessionEndReason::Explicit, None);
            assert_eq!(properties["used_browser"], true, "tool={tool_name}");
            assert_eq!(
                properties["had_successful_computer_action"], true,
                "tool={tool_name}"
            );
            let serialized = serde_json::to_string(&properties).unwrap();
            assert!(!serialized.contains("destination_root"));
            assert!(!serialized.contains("prompt_text"));
            assert!(!serialized.contains("file_paths"));
        }
    }

    // 【補足】回数バケットの境界値（0, 1, 4, 5, 19, 20, 99, 100 など）が仕様どおりかを検証。
    #[test]
    fn agent_session_buckets_have_fixed_boundaries() {
        for (count, expected) in [
            (0, "0"),
            (1, "1_4"),
            (4, "1_4"),
            (5, "5_19"),
            (19, "5_19"),
            (20, "20_99"),
            (99, "20_99"),
            (100, "gte_100"),
        ] {
            assert_eq!(agent_session_count_bucket(count), expected);
        }
        for (count, expected) in [(0, "0"), (1, "1"), (2, "2_4"), (4, "2_4"), (5, "gte_5")] {
            assert_eq!(agent_session_error_bucket(count), expected);
        }
    }

    // 【補足】エージェントセッションのサンプルに、セッション ID やカーソル ID などの識別子キーが含まれないことを検証。
    #[test]
    fn agent_session_inspect_samples_expose_only_the_contract() {
        for event_name in [event::AGENT_SESSION_STARTED, event::AGENT_SESSION_ENDED] {
            let payload = inspect_event(event_name).unwrap();
            assert_eq!(payload["properties"]["telemetry_schema_version"], 3);
            let properties = payload["properties"].as_object().unwrap();
            for forbidden_key in ["session", "session_id", "agent_session_id", "cursor_id"] {
                assert!(!properties.contains_key(forbidden_key));
            }
            let serialized = serde_json::to_string(&payload)
                .unwrap()
                .to_ascii_lowercase();
            for forbidden in [
                "arguments",
                "result_text",
                "file_path",
                "socket",
                "raw_error",
                "$ip",
            ] {
                assert!(
                    !serialized.contains(forbidden),
                    "inspect payload contains {forbidden}: {serialized}"
                );
            }
        }
    }

    // 【補足】無効時にセッション開始やツール完了が通知されても、集計状態も ID も作られないことを検証。
    #[test]
    fn disabled_agent_session_observation_creates_no_state_or_identity() {
        use cua_driver_core::server::{
            DurationBucket, OutputSizeBucket, OutputType, ToolCompletionObservation,
            ToolErrorClass, ToolOperation, ToolRefusalCode,
        };
        use cua_driver_core::session::{
            SessionDeclaration, SessionObserver, SessionStartObservation, SessionTransport,
        };

        let _guard = ENV_LOCK.lock().unwrap();
        with_isolated_home(|_| {
            set_enabled(false).unwrap();
            let session_id = "private-disabled-session-telemetry-test";
            TelemetryObserver.on_session_started(
                session_id,
                SessionStartObservation {
                    declaration: SessionDeclaration::StartSession,
                    revived: false,
                    transport: SessionTransport::McpStdio,
                    client_kind: cua_driver_core::session::SessionClientKind::Mcp,
                    capture_scope: cua_driver_core::CaptureScope::Auto,
                },
            );
            capture_tool_completed(
                ToolCompletionObservation {
                    tool_name: "browser_prepare".into(),
                    operation: ToolOperation::BrowserPrepareExistingProfile,
                    computer_action: false,
                    success: true,
                    error_class: ToolErrorClass::None,
                    refusal_code: ToolRefusalCode::BrowserConsentRevoked,
                    duration_bucket: DurationBucket::Ms50To249,
                    output_type: OutputType::Text,
                    output_size_bucket: OutputSizeBucket::Under1KiB,
                },
                Transport::McpStdio,
            );
            assert!(!AGENT_SESSIONS
                .get_or_init(|| Mutex::new(HashMap::new()))
                .lock()
                .unwrap()
                .contains_key(session_id));
            assert!(read_install_id().is_none());
        });
    }

    // 【補足】1000 件で通常イベントが止まり、価値イベントは 1 件だけ追加で通り、1 時間後にリセットされることを検証。
    #[test]
    fn tool_completion_rate_limit_resets_after_one_hour() {
        let started = Instant::now();
        let mut limit = ToolTelemetryRateLimit::new(started);

        for _ in 0..TOOL_TELEMETRY_LIMIT_PER_HOUR {
            assert!(limit.allow(started, false));
        }
        assert!(!limit.allow(started, false));
        assert!(limit.allow(started, true));
        assert!(!limit.allow(started, true));
        assert!(limit.allow(started + TOOL_TELEMETRY_WINDOW, false));
    }

    // 【補足】HTTP 経路のツール完了が、最終ペイロードで transport=mcp_http として出ることを検証。
    #[test]
    fn http_tool_completion_reaches_the_final_payload_as_mcp_http() {
        use cua_driver_core::server::{
            DurationBucket, OutputSizeBucket, OutputType, ToolCompletionObservation, ToolErrorClass,
        };

        let properties = tool_completion_properties(ToolCompletionObservation {
            tool_name: "click".into(),
            operation: cua_driver_core::server::ToolOperation::NotApplicable,
            computer_action: true,
            success: true,
            error_class: ToolErrorClass::None,
            refusal_code: cua_driver_core::server::ToolRefusalCode::None,
            duration_bucket: DurationBucket::Under10Ms,
            output_type: OutputType::Text,
            output_size_bucket: OutputSizeBucket::Under1KiB,
        });
        let payload = build_payload(
            event::MCP_TOOL_COMPLETED,
            &properties,
            &InstallationIdentity {
                id: "test-id".into(),
                persisted: true,
            },
            Transport::McpHttp,
        );

        assert_eq!(payload["properties"]["transport"], "mcp_http");
        assert_eq!(payload["properties"]["tool_name"], "click");
        assert_eq!(payload["properties"]["operation"], "not_applicable");
        assert_eq!(payload["properties"]["computer_action"], true);
        assert_eq!(payload["properties"]["success"], true);
    }

    // 【補足】page ツールの操作種別が固定値（insert_text）として出て、セレクターや入力テキストが含まれないことを検証。
    #[test]
    fn compound_tool_operation_reaches_payload_as_a_fixed_value() {
        use cua_driver_core::server::{
            DurationBucket, OutputSizeBucket, OutputType, ToolCompletionObservation,
            ToolErrorClass, ToolOperation,
        };
        let properties = tool_completion_properties(ToolCompletionObservation {
            tool_name: "page".into(),
            operation: ToolOperation::InsertText,
            computer_action: true,
            success: true,
            error_class: ToolErrorClass::None,
            refusal_code: cua_driver_core::server::ToolRefusalCode::None,
            duration_bucket: DurationBucket::Under10Ms,
            output_type: OutputType::Text,
            output_size_bucket: OutputSizeBucket::Under1KiB,
        });
        assert_eq!(properties["operation"], "insert_text");
        assert_eq!(properties["computer_action"], true);
        let serialized = serde_json::to_string(&properties).unwrap();
        for forbidden in ["selector", "private typed text", "script"] {
            assert!(!serialized.contains(forbidden));
        }
    }

    // 【補足】CLI 引数のツール名のうち、登録済みのものだけが残り、パスや URL のような任意文字列は "other" になることを検証。
    #[test]
    fn cli_tool_names_are_fixed_and_content_free() {
        assert_eq!(fixed_tool_name("click"), "click");
        assert_eq!(fixed_tool_name("type_text_chars"), "type_text");
        assert_eq!(fixed_tool_name("../../private/secret"), "other");
        assert_eq!(fixed_tool_name("https://example.com/private"), "other");
    }

    // 【補足】操作名・クライアント種別も固定語彙に照合され、対象外のコマンドでは not_applicable になることを検証。
    #[test]
    fn cli_operations_and_client_kinds_are_revalidated_in_the_worker() {
        assert_eq!(fixed_cli_operation("recording", "start"), "start");
        assert_eq!(fixed_cli_operation("recording", "/private/path"), "other");
        assert_eq!(fixed_cli_operation("doctor", "start"), "not_applicable");
        assert_eq!(
            fixed_cli_client_kind("mcp_config", "claude_code"),
            "claude_code"
        );
        assert_eq!(
            fixed_cli_client_kind("mcp_config", "/private/client"),
            "other"
        );
        assert_eq!(
            fixed_cli_client_kind("doctor", "claude_code"),
            "not_applicable"
        );
    }

    // 【補足】プロセスセッション ID は同じプロセス内で不変で、ディスクに保存されないことを検証。
    #[test]
    fn process_session_id_is_stable_and_not_written_to_disk() {
        let _guard = ENV_LOCK.lock().unwrap();
        with_isolated_home(|root| {
            assert_eq!(process_session_id(), process_session_id());
            let on_disk = std::fs::read_dir(root.join(HOME_SUBDIRECTORY))
                .ok()
                .into_iter()
                .flatten()
                .filter_map(Result::ok)
                .any(|entry| entry.file_name().to_string_lossy().contains("session"));
            assert!(!on_disk);
        });
    }

    // 【補足】不正なリリースバージョン（パストラバーサルやトークンを含む文字列）が環境変数で渡されても、
    // ビルド時のバージョンにフォールバックし、ペイロードやマーカーのパスに入らないことを検証。
    #[test]
    fn release_version_is_bounded_and_safe_for_payloads_and_marker_paths() {
        let _guard = ENV_LOCK.lock().unwrap();
        let previous = std::env::var_os(ENV_RELEASE_VERSION);
        unsafe {
            std::env::set_var(
                ENV_RELEASE_VERSION,
                "v1.2.3/../../private path?token=secret-and-more",
            );
        }
        assert_eq!(release_version(), current_product_version());
        assert!(!release_version().contains("secret"));
        unsafe {
            match previous {
                Some(value) => std::env::set_var(ENV_RELEASE_VERSION, value),
                None => std::env::remove_var(ENV_RELEASE_VERSION),
            }
        }
    }

    // 【補足】所要時間バケットの境界値を検証。
    #[test]
    fn cli_duration_buckets_have_fixed_boundaries() {
        assert_eq!(duration_bucket(Duration::from_millis(99)), "lt_100ms");
        assert_eq!(duration_bucket(Duration::from_millis(100)), "100_499ms");
        assert_eq!(duration_bucket(Duration::from_millis(500)), "500ms_1_999ms");
        assert_eq!(duration_bucket(Duration::from_secs(2)), "2s_9_999ms");
        assert_eq!(duration_bucket(Duration::from_secs(10)), "gte_10s");
    }

    // 【補足】SemVer 検証: 先頭 v の除去、プレリリースの許可、2 要素やビルドメタデータの拒否。
    #[test]
    fn release_versions_accept_strict_semver_and_drop_leading_v() {
        assert_eq!(strict_release_version("v1.2.3"), Some("1.2.3".into()));
        assert_eq!(
            strict_release_version("1.2.3-rc.1"),
            Some("1.2.3-rc.1".into())
        );
        assert_eq!(strict_release_version("1.2"), None);
        assert_eq!(strict_release_version("1.2.3+private"), None);
    }

    // 【補足】モデル名が粗いカテゴリに丸められ、未知の名前の一部（"secret" など）が漏れないことを検証。
    #[test]
    fn reported_models_are_coarse_fixed_categories() {
        assert_eq!(normalize_model(Some("claude-opus-4-1")), "claude_opus");
        assert_eq!(normalize_model(Some("gpt-5.2-codex")), "gpt_5");
        assert_eq!(normalize_model(Some("gpt-private_secret")), "custom");
        assert!(!normalize_model(Some("gpt-private_secret")).contains("secret"));
    }

    // 【補足】送信中カウンターを人工的に 1 にし、別スレッドが 20ms 後に完了させたとき、flush_pending() がそれを待って戻ることを検証。
    #[test]
    fn pending_send_flush_waits_for_bounded_delivery() {
        let _guard = ENV_LOCK.lock().unwrap();
        assert_eq!(PENDING_SENDS.load(Ordering::SeqCst), 0);
        PENDING_SENDS.fetch_add(1, Ordering::SeqCst);
        std::thread::spawn(|| {
            std::thread::sleep(Duration::from_millis(20));
            finish_pending_send();
        });
        flush_pending(Duration::from_secs(1));
        assert_eq!(PENDING_SENDS.load(Ordering::SeqCst), 0);
    }

    // 【補足】CLI コマンド名が固定語彙に照合され、未知の名前は "other" になることを検証。
    #[test]
    fn cli_command_values_are_fixed() {
        assert_eq!(fixed_cli_command("call"), "call");
        assert_eq!(fixed_cli_command("private-customer-command"), "other");
    }
}
