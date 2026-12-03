#![recursion_limit = "256"]

//! cua-driver-rs — cross-platform background computer-use automation daemon.
//!
//! Runs a daemon-backed MCP JSON-RPC 2.0 proxy over stdio. The platform
//! backend lives in the `serve` daemon selected at compile time.
//!
//! Extra CLI flags (consumed here, not by MCP):
//!   --cursor-theme <installed-theme-id>   installed cursor theme
//!   --cursor-reduced-motion <auto|on|off> accessibility motion preference
//!   --no-overlay                          start with overlay disabled
//!   --glide-ms     <f64>                  glide duration override
//!   --dwell-ms     <f64>                  post-click dwell override
//!   --idle-hide-ms <f64>                  idle-hide timeout override
//!
//! On macOS, `serve` keeps AppKit work on the main thread while its socket loop
//! runs in the background. MCP and CLI client processes never initialize the
//! platform tool registry.
//!
//! cua-driver-rs は、複数のプラットフォームで
//! バックグラウンドのコンピューター操作を自動化するデーモン。
//!
//! デーモンをバックエンドとし、MCP の JSON-RPC 2.0 プロキシを標準入出力で動かす。
//! プラットフォーム固有のバックエンドは、コンパイル時に選択した `serve` デーモンにある。
//!
//! 上に挙げた追加の CLI フラグは MCP へ渡さず、ここで処理する。順に、インストール済みの
//! カーソルテーマ、動きを抑えるアクセシビリティ設定、オーバーレイを無効にしての起動、
//! 滑らかな移動の時間、クリック後の待機時間、操作がないときに非表示にするまでの時間を指定する。
//!
//! macOS では `serve` が AppKit の処理をメインスレッドに置き、
//! ソケットループはバックグラウンドで動かす。MCP と CLI の
//! クライアントプロセスはプラットフォームのツールレジストリを初期化しない。

// 【補足】このファイルの役割: `qwen-cua-driver` バイナリのエントリーポイント（Java の main クラスに相当）。
// cua-driver は、AI エージェントが PC の画面を見てマウス・キーボードを操作する（CUA: Computer Use Agent）
// ためのドライバーで、MCP サーバーとして AI クライアントから使われる。main() の処理順:
//   1. ログ初期化 → 特殊な起動モードの判定（プライベートワーカー `__private-worker`、テレメトリ送信用の
//      裏方ワーカー、macOS の権限ヘルパーなど）。該当すればそれを実行して終了する
//   2. maybe_wrap_finite_command: 短時間で終わる CLI コマンドを子プロセスで実行し、終了結果を記録
//   3. cli::parse_command() で引数を解析し、サブコマンド（serve / mcp / call / doctor / update など）に振り分け
// main() は macOS 用と非 macOS 用の 2 つがあり、`#[cfg(target_os = "macos")]`（条件付きコンパイル。
// C の #ifdef に相当）でどちらか一方だけがビルドされる。macOS 版は AppKit（GUI）をメインスレッドで
// 動かす必要があるため、デーモン処理を別スレッドに逃がす構成になっている。
// 下の `mod xxx;` は同じディレクトリの xxx.rs をモジュールとして取り込む宣言（Java の package 内クラスに近い）。

mod autostart;
mod bundle;
mod check_update_tool;
mod cli;
mod doctor;
mod mcp_http;
mod private_worker;
mod proxy;
mod release_channel;
mod responsibility;
mod sdk_adapter;
mod serve;
mod skills;
mod telemetry;
mod updater;
mod version_check;

use std::sync::Arc;

// 【補足】ログ出力の初期化。標準エラーに出力し（標準出力は MCP の JSON-RPC 通信に使うため汚せない）、
// 環境変数 CUA_LOG でレベルを指定できる（既定は WARN 以上）。テレメトリ用の stdio 監視も登録する。
fn init_logging() {
    use tracing_subscriber::EnvFilter;
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(EnvFilter::from_env("CUA_LOG").add_directive(tracing::Level::WARN.into()))
        .init();
    telemetry::register_stdio_observer();
}

// 【補足】起動時の権限モード関連の CLI フラグを、環境変数に変換して設定する。
// 権限判定の本体（cua_driver_core::authorization）は環境変数を読むため、CLI 経由でも環境変数経由でも
// 同じ経路で判定できるようにしている。手順:
//   1. --permission-mode があればそれを、無く --dangerously-bypass-approvals があれば "unrestricted" を設定
//   2. 危険フラグ・ケイパビリティマニフェスト（許可する機能の一覧ファイル）とその承認を環境変数に設定
//   3. 最終的なモードを読み直し、--grant（起動時の個別許可）は standard モードでしか使えないことを検証
//   4. 起動時の認可設定全体を検証し、unrestricted モードなら標準エラーに強い警告を表示
// 呼び出し元: main() の Serve 分岐と Mcp 分岐（直接ランタイムを使う場合）。
fn configure_startup_permission_mode(
    permission_mode: Option<&str>,
    dangerously_bypass_approvals: bool,
    capability_manifest: Option<&str>,
    approve_capability_manifest: bool,
    grants: &[String],
) -> anyhow::Result<()> {
    if let Some(mode) = permission_mode {
        std::env::set_var(cua_driver_core::authorization::PERMISSION_MODE_ENV, mode);
    } else if dangerously_bypass_approvals
        && std::env::var_os(cua_driver_core::authorization::PERMISSION_MODE_ENV).is_none()
    {
        // The alarming CLI flag is both the unrestricted-mode selector and
        // the user's explicit launch-time risk acknowledgement. Embedded and
        // environment-driven launchers retain the two-part mode + acceptance
        // contract because they do not pass through this CLI normalization.
        // 危険そうな名前のこの CLI フラグは、無制限モードの選択と、利用者が起動時に
        // リスクを明示的に承諾したことの両方を兼ねる。埋め込みや環境変数で起動する側は
        // この CLI の正規化を通らないため、「モード指定」と「承諾」の 2 段階の取り決めを維持する。
        std::env::set_var(
            cua_driver_core::authorization::PERMISSION_MODE_ENV,
            "unrestricted",
        );
    }
    if dangerously_bypass_approvals {
        std::env::set_var(cua_driver_core::authorization::DANGEROUS_BYPASS_ENV, "1");
    }
    if let Some(path) = capability_manifest {
        std::env::set_var(
            cua_driver_core::session_manifest::CAPABILITY_MANIFEST_FILE_ENV,
            path,
        );
    }
    if approve_capability_manifest {
        std::env::set_var(
            cua_driver_core::session_manifest::CAPABILITY_MANIFEST_APPROVED_ENV,
            "1",
        );
    }
    let mode =
        cua_driver_core::authorization::configured_permission_mode().map_err(anyhow::Error::msg)?;
    if !grants.is_empty() && mode != cua_driver_core::authorization::PermissionMode::Standard {
        anyhow::bail!("--grant is valid only in standard permission mode");
    }
    cua_driver_core::authorization::configure_launch_grants(grants).map_err(anyhow::Error::msg)?;
    cua_driver_core::authorization::validate_startup_authorization()?;
    if cua_driver_core::authorization::configured_permission_mode()
        .is_ok_and(|mode| mode == cua_driver_core::authorization::PermissionMode::Unrestricted)
    {
        eprintln!(
            "DANGER: Qwen Cua Driver is running in unrestricted mode. Runtime approval prompts are disabled; prompt injection or unintended input may act with every capability allowed by the built-in, managed, and user policy ceilings. Use only in a disposable or fully trusted environment."
        );
    }
    Ok(())
}

/// Execute finite commands in a child so the parent can observe every exit,
/// including validation failures and legacy `process::exit` paths. Delivery is
/// delegated to a detached, no-output worker after the child exits, so network
/// latency is never added to the foreground command.
///
/// 実行後に終了するコマンドは子プロセスで動かし、検証失敗や従来の `process::exit` 経路を
/// 含むすべての終了結果を親が観測できるようにする。子の終了後、配信は出力しない独立の
/// ワーカーに委譲するため、フォアグラウンドのコマンドにネットワークの待ち時間は加わらない。
// 【補足】具体的な流れ（テレメトリ有効時のみ）:
//   1. 親プロセスが自分自身を同じ引数 + 「ラップ済み子」の目印の環境変数付きで子プロセスとして起動
//   2. 子は通常どおりコマンドを実行（目印があるので再度ラップはしない）
//   3. 親は子の終了コードと所要時間を取得し、送信用ワーカーを切り離して起動してから同じ終了コードで exit
// 長時間動く serve / mcp などは対象外（cli::finite_command_name_from_argv が None を返す）。
fn maybe_wrap_finite_command() {
    if telemetry::is_wrapped_cli_child() {
        return;
    }
    let Some(command_name) = cli::finite_command_name_from_argv() else {
        return;
    };
    if !telemetry::is_enabled() {
        return;
    }
    let tool_name = cli::finite_tool_name_from_argv();
    let computer_action = cli::finite_computer_action_from_argv();
    let operation = cli::finite_operation_from_argv();
    let client_kind = cli::finite_client_kind_from_argv();
    telemetry::spawn_first_run_registration_worker();
    let Ok(executable) = std::env::current_exe() else {
        return;
    };
    let started_at = std::time::Instant::now();
    let status = std::process::Command::new(executable)
        .args(std::env::args_os().skip(1))
        .env(telemetry::cli_wrapped_child_env(), "1")
        .status();
    let Ok(status) = status else {
        return;
    };
    let exit_code = status.code().unwrap_or(1);
    telemetry::spawn_cli_completion_worker(
        command_name,
        tool_name.as_deref(),
        computer_action,
        operation,
        client_kind,
        exit_code,
        started_at.elapsed(),
    );
    std::process::exit(exit_code);
}

// 【補足】`telemetry` サブコマンド（有効化・無効化・状態表示・ID リセット・送信内容の確認など）の処理。
fn run_telemetry_command(command: cli::TelemetryCommand) {
    match command {
        cli::TelemetryCommand::InstallEvent => telemetry::capture_install(),
        cli::TelemetryCommand::Enable => match telemetry::set_enabled(true) {
            Ok(()) => println!("Telemetry enabled. The retained installation ID will be reused."),
            Err(error) => {
                eprintln!("qwen-cua-driver: failed to enable telemetry: {error}");
                std::process::exit(1);
            }
        },
        cli::TelemetryCommand::Disable => match telemetry::set_enabled(false) {
            Ok(()) => println!("Telemetry disabled. The local installation ID was retained; run `qwen-cua-driver telemetry reset-id` to erase it."),
            Err(error) => {
                eprintln!("qwen-cua-driver: failed to disable telemetry: {error}");
                std::process::exit(1);
            }
        },
        cli::TelemetryCommand::Status { json } => {
            let status = telemetry::status();
            if json {
                println!("{}", serde_json::to_string_pretty(&status).expect("serialize telemetry status"));
            } else {
                println!("Telemetry: {} (source: {})", if status.enabled { "enabled" } else { "disabled" }, status.source);
                println!("Installation ID: {}", status.installation_id.as_deref().unwrap_or("not created"));
                println!("Registration recorded: {}", status.registration_recorded);
                println!("Current release recorded: {}", status.current_release_recorded);
            }
        }
        cli::TelemetryCommand::ResetId => match telemetry::reset_id() {
            Ok(()) => println!("Telemetry installation ID and event markers erased. The enable/disable preference was retained."),
            Err(error) => {
                eprintln!("qwen-cua-driver: failed to reset telemetry ID: {error}");
                std::process::exit(1);
            }
        },
        cli::TelemetryCommand::Inspect { event } => match telemetry::inspect_event(&event) {
            Ok(payload) => println!("{}", serde_json::to_string_pretty(&payload).expect("serialize telemetry payload")),
            Err(error) => {
                eprintln!("qwen-cua-driver: {error}");
                std::process::exit(64);
            }
        },
    }
}

// 【補足】`cursor-theme` サブコマンド。実処理は同じディレクトリにある別バイナリ（サイドカー）
// `cua-cursor-theme` に引数をそのまま渡して実行し、その終了コードで終了する。
// 戻り値型 `!` は「決して戻らない」（必ず exit する）ことを表す Rust の型。
fn run_cursor_theme_command(args: &[String]) -> ! {
    let executable = match std::env::current_exe() {
        Ok(path) => path,
        Err(error) => {
            eprintln!("qwen-cua-driver: cannot locate cursor-theme compiler: {error}");
            std::process::exit(1);
        }
    };
    let binary_name = if cfg!(target_os = "windows") {
        "cua-cursor-theme.exe"
    } else {
        "cua-cursor-theme"
    };
    let sidecar = executable
        .parent()
        .unwrap_or_else(|| std::path::Path::new("."))
        .join(binary_name);
    let status = match std::process::Command::new(&sidecar).args(args).status() {
        Ok(status) => status,
        Err(error) => {
            eprintln!(
                "qwen-cua-driver: cursor-theme compiler is unavailable at {}: {error}",
                sidecar.display()
            );
            eprintln!("Reinstall Qwen Cua Driver so the matching authoring sidecar is present.");
            std::process::exit(1);
        }
    };
    std::process::exit(status.code().unwrap_or(1));
}

// ── Public SDK runtime host ──────────────────────────────────────────────
// 公開 SDK のランタイムホスト。

/// Construct the canonical SDK-owned runtime for the CLI or daemon host.
/// The private socket and MCP layers consume this object downstream.
///
/// CLI またはデーモンホスト向けに、SDK が所有する標準のランタイムを構築する。
/// 内部ソケットと MCP の各層は後続の処理でこのオブジェクトを使用する。
// 【補足】引数: cursor = エージェントカーソル表示の設定、compatibility_mode = Claude Code の
// computer-use 互換モード、host_owns_permission_ux = 権限ダイアログの UX をホスト側が担うか。
// check_update ツール（更新確認）もここでホスト固有ツールとして登録する。
fn build_driver(
    cursor: cursor_overlay::CursorConfig,
    compatibility_mode: bool,
    host_owns_permission_ux: bool,
) -> Result<Arc<cua_driver_sdk::CuaDriver>, cua_driver_sdk::DriverError> {
    cua_driver_sdk::CuaDriver::try_create_service_for_host(cua_driver_sdk::DriverHostOptions {
        cursor,
        host_owns_permission_ux,
        host_bundle_id: std::env::var(cua_driver_core::HOST_BUNDLE_ID_ENV).ok(),
        claude_code_compatibility: compatibility_mode,
        prepare_desktop_environment: true,
        register_host_tools: Some(check_update_tool::register_into),
        authorization_host: None,
        activity_observer: None,
    })
}

// 【補足】テスト用: カーソル表示を無効にしたドライバー（mcp_http.rs などのテストから使う）。
#[cfg(test)]
fn build_driver_without_cursor() -> Arc<cua_driver_sdk::CuaDriver> {
    build_driver(
        cursor_overlay::CursorConfig {
            enabled: false,
            ..cursor_overlay::CursorConfig::default()
        },
        false,
        false,
    )
    .expect("test host requires an available desktop runtime")
}

/// Load the canonical SDK inventory without constructing an action runtime.
///
/// Finite metadata commands remain usable from non-interactive Windows
/// sessions, while `serve`, MCP, and direct SDK creation still fail closed
/// before accepting desktop actions.
///
/// 操作を実行するランタイムを作らずに、標準の SDK の一覧を読み込む。
///
/// 実行後に終了するメタデータ照会コマンドは、Windows の非対話型
/// セッションでも使用できる。一方、`serve`、MCP、SDK の直接生成では、
/// 引き続きデスクトップ操作を受け付ける前に安全側の判定で停止する。
fn inspect_tools_without_runtime() -> serde_json::Value {
    cua_driver_sdk::CuaDriver::inspect_host_tools(cua_driver_sdk::DriverHostOptions {
        cursor: cursor_overlay::CursorConfig {
            enabled: false,
            ..cursor_overlay::CursorConfig::default()
        },
        host_owns_permission_ux: false,
        host_bundle_id: None,
        claude_code_compatibility: false,
        prepare_desktop_environment: false,
        register_host_tools: Some(check_update_tool::register_into),
        authorization_host: None,
        activity_observer: None,
    })
}

// 【補足】テスト用のグローバルロック。コアのセッション状態はプロセス全体で共有されるため、
// ドライバーを生成するテスト同士を直列化して干渉を防ぐ。OnceLock は初回アクセス時に一度だけ
// 初期化される（Java の遅延初期化シングルトンに相当）。
#[cfg(test)]
fn test_runtime_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

// 【補足】デーモンを介さず、この MCP プロセス自身がドライバーランタイムを持って stdio で MCP を処理する
// （proxy::run_direct）。macOS でネイティブ UI の処理が必要な場合は、AppKit のメインループを
// メインスレッドで回し、MCP 処理は "cua-mcp" スレッドで行う。
fn run_mcp_direct(compatibility_mode: bool) -> anyhow::Result<()> {
    // Validate immutable process policy before platform initialization. The
    // adapter repeats this check before reading stdin as defense in depth.
    // プラットフォームの初期化前に、不変のプロセスポリシーを検証する。
    // 多層防御のため、アダプターも標準入力を読む前にこの検証を繰り返す。
    cua_driver_core::authorization::validate_startup_authorization()?;
    cua_driver_core::policy::validate_configured_policy()?;
    let cursor = cursor_overlay::CursorConfig::from_args();
    let driver = build_driver(cursor, compatibility_mode, true)?;
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    #[cfg(target_os = "macos")]
    if cua_driver_sdk::native_ui_needs_pump() {
        std::thread::Builder::new()
            .name("cua-mcp".into())
            .spawn(move || {
                let result = runtime.block_on(proxy::run_direct(driver));
                if let Err(error) = &result {
                    eprintln!("qwen-cua-driver: {error}");
                }
                std::process::exit(if result.is_ok() { 0 } else { 1 });
            })?;
        platform_macos::pip::run_appkit_main_loop();
        return Ok(());
    }
    runtime.block_on(proxy::run_direct(driver))
}

fn mcp_uses_direct_runtime(socket: Option<&str>, direct: bool) -> anyhow::Result<bool> {
    mcp_uses_direct_runtime_for(
        cua_driver_core::embedded_mode(),
        socket,
        cfg!(target_os = "macos"),
        direct,
    )
}

// 【補足】`mcp` サブコマンドがランタイムを自分で持つ（true）か、デーモンへのプロキシになる（false）かの判定:
//   - --direct と --socket の同時指定 → エラー
//   - --direct → true
//   - 埋め込みモードで --socket なし → エラー（ホストが用意した専用エンドポイントを必須にする）
//   - macOS → false（TCC 権限をデーモン = アプリとして起動したプロセスに紐づけるため）
//   - Linux / Windows → --socket が無ければ true、あればそのサービスへのプロキシ
fn mcp_uses_direct_runtime_for(
    embedded: bool,
    socket: Option<&str>,
    macos: bool,
    direct: bool,
) -> anyhow::Result<bool> {
    if direct && socket.is_some() {
        anyhow::bail!("--direct and --socket are mutually exclusive");
    }
    if direct {
        return Ok(true);
    }
    if embedded && socket.is_none() {
        anyhow::bail!("embedded hosts must provide their private service endpoint with --socket");
    }
    if macos {
        // Preserve LaunchServices/TCC attribution for normal macOS clients.
        // 通常の macOS クライアントでは、LaunchServices と TCC の責任主体を保持する。
        Ok(false)
    } else {
        Ok(socket.is_none())
    }
}

// 【補足】mcp_uses_direct_runtime_for の判定表をプラットフォーム・モード別に確認するテスト群。
// 埋め込みモードで接続先が無い場合に安全側（エラー）に倒れること、macOS ではサービス境界を保つことなどを検証する。
#[cfg(test)]
mod mcp_runtime_selection_tests {
    use super::mcp_uses_direct_runtime_for;

    #[test]
    fn embedded_host_without_private_endpoint_fails_closed() {
        let error = mcp_uses_direct_runtime_for(true, None, false, false).unwrap_err();
        assert!(error.to_string().contains("--socket"));
        let error = mcp_uses_direct_runtime_for(true, None, true, false).unwrap_err();
        assert!(error.to_string().contains("--socket"));
    }

    #[test]
    fn normal_linux_and_windows_stdio_own_the_runtime() {
        assert!(mcp_uses_direct_runtime_for(false, None, false, false).unwrap());
        assert!(!mcp_uses_direct_runtime_for(false, Some("service"), false, false).unwrap());
    }

    #[test]
    fn normal_macos_stdio_preserves_the_service_boundary() {
        assert!(!mcp_uses_direct_runtime_for(false, None, true, false).unwrap());
        assert!(!mcp_uses_direct_runtime_for(false, Some("service"), true, false).unwrap());
    }

    #[test]
    fn explicit_direct_owns_the_runtime_on_macos_and_in_embedded_hosts() {
        assert!(mcp_uses_direct_runtime_for(false, None, true, true).unwrap());
        assert!(mcp_uses_direct_runtime_for(true, None, true, true).unwrap());
        assert!(mcp_uses_direct_runtime_for(true, None, false, true).unwrap());
        let error = mcp_uses_direct_runtime_for(false, Some("service"), true, true).unwrap_err();
        assert!(error.to_string().contains("mutually exclusive"));
    }
}

// ── macOS entry-point ─────────────────────────────────────────────────────
// macOS のエントリーポイント。

// 【補足】macOS 版 main。プライベートワーカーとして起動された場合は、画面へのアクセスがあれば
// カーソルオーバーレイと PiP（ピクチャーインピクチャーのプレビュー）を初期化し、ワーカー処理を別スレッドで
// 実行する。初期化成功が通知されたらメインスレッドで AppKit のイベントループを回す（GUI はメインスレッド必須）。
#[cfg(target_os = "macos")]
fn main() {
    init_logging();
    if let Some(code) = cli::run_permissions_host_request_if_requested() {
        std::process::exit(code);
    }
    if let Some(generation) = private_worker::requested_generation() {
        if platform_macos::session::has_graphic_access() {
            platform_macos::cursor::overlay::init(cursor_overlay::CursorConfig::from_args());
            if let Err(error) = platform_macos::cursor::overlay::start_on_main_thread() {
                eprintln!("qwen-cua-driver: cursor unavailable: {error}");
            }
            let config = pip_preview::default_config_path()
                .map(|path| pip_preview::PipConfig::from_args_and_file(&path))
                .unwrap_or_else(pip_preview::PipConfig::from_args);
            if let Err(error) = platform_macos::pip::initialize(&config) {
                eprintln!("qwen-cua-driver: preview unavailable: {error}");
            }
        }
        let (initialized_tx, initialized_rx) = std::sync::mpsc::sync_channel(1);
        let worker = std::thread::spawn(move || {
            let code = match private_worker::run(generation, Some(initialized_tx)) {
                Ok(()) => 0,
                Err(error) => {
                    eprintln!("qwen-cua-driver private worker: {error}");
                    1
                }
            };
            // AppKit's event loop is process-long. This directly supervised
            // child has no reusable endpoint, so protocol completion owns the
            // worker process lifetime.
            // AppKit のイベントループはプロセスが存在する間ずっと続く。
            // 直接監督されるこの子には再利用可能なエンドポイントがないため、
            // ワーカープロセスの寿命はプロトコルの完了時点で決まる。
            std::process::exit(code);
        });
        if initialized_rx.recv().unwrap_or(false) && platform_macos::session::has_graphic_access() {
            platform_macos::pip::run_appkit_main_loop();
        } else {
            let _ = worker.join();
        }
        return;
    }
    if telemetry::run_cli_completion_worker_if_requested() {
        return;
    }
    if telemetry::run_lifecycle_worker_if_requested() {
        return;
    }
    if telemetry::run_update_event_worker_if_requested() {
        return;
    }
    maybe_wrap_finite_command();

    // ── CLI subcommand dispatch ──────────────────────────────────────────────
    // Handled before AppKit init so `list-tools` / `describe` / `call` exit
    // cleanly without starting the overlay or NSApplication.
    // CLI サブコマンドの振り分け。AppKit の初期化前に処理し、`list-tools`、`describe`、
    // `call` がオーバーレイや NSApplication を起動せず終了できるようにする。
    let command = cli::parse_command();
    if !telemetry::is_wrapped_cli_child() && !matches!(&command, cli::Command::Telemetry(_)) {
        telemetry::spawn_first_run_registration_worker();
    }
    match command {
        cli::Command::Telemetry(command) => {
            run_telemetry_command(command);
        }
        cli::Command::ListTools => {
            let tools = inspect_tools_without_runtime();
            cli::run_list_tools(&tools);
        }
        cli::Command::Describe(name) => {
            let tools = inspect_tools_without_runtime();
            cli::run_describe(&tools, &name);
        }
        cli::Command::McpConfig { client } => {
            cli::run_mcp_config(client.as_deref());
        }
        cli::Command::Manifest { pretty } => {
            // Surface 8: machine-readable CLI manifest. Read-only — no
            // registry build needed, no daemon contact.
            // Surface 8 の機械判読可能な CLI マニフェスト。読み取り専用なので
            // レジストリの構築もデーモンへの問い合わせも不要。
            cli::run_manifest(pretty);
        }
        cli::Command::Call {
            tool,
            json_args,
            screenshot_out_file,
            socket,
        } => {
            cli::run_call(&tool, json_args, screenshot_out_file, socket);
        }
        cli::Command::Serve {
            socket,
            permission_mode,
            dangerously_bypass_approvals,
            capability_manifest,
            approve_capability_manifest,
            no_permissions_gate,
            claude_code_compat,
            grants,
        } => {
            if let Err(error) = configure_startup_permission_mode(
                permission_mode.as_deref(),
                dangerously_bypass_approvals,
                capability_manifest.as_deref(),
                approve_capability_manifest,
                &grants,
            ) {
                eprintln!("qwen-cua-driver: authorization startup error: {error}");
                std::process::exit(64);
            }
            responsibility::reexec_disclaimed_if_needed();
            let gate_opts =
                platform_macos::permissions::GateOpts::from_env_and_flag(no_permissions_gate);
            if let Some((progress, context)) =
                platform_macos::permissions::gate::prepare_telemetry_context(gate_opts.opt_out)
            {
                if progress == platform_macos::permissions::GateProgress::Started {
                    telemetry::capture_permissions_gate_started(
                        context.missing_accessibility,
                        context.missing_screen_recording,
                    );
                }
            }
            if !platform_macos::permissions::gate::is_gate_reexec() {
                telemetry::capture_start(
                    telemetry::event::SERVE_START_LEGACY,
                    telemetry::Transport::Daemon,
                );
            }
            // Long-running daemon — kick off the background update check
            // before any blocking work so the banner can land on stderr
            // early in the serve lifecycle.
            // 常駐デーモンでは、ブロッキング処理に入る前にバックグラウンドで更新確認を開始する。
            // serve のライフサイクルの早い段階で標準エラーにバナーを出せるようにするためである。
            version_check::maybe_announce_update();
            let pip_cfg = match pip_preview::default_config_path() {
                Some(p) => pip_preview::PipConfig::from_args_and_file(&p),
                None => pip_preview::PipConfig::from_args(),
            };

            // Agent-cursor overlay. The DAEMON is the process that actually
            // performs clicks / AX presses, so the overlay NSWindow + render
            // loop must run HERE. The MCP proxy never renders, so the daemon
            // owns every cursor command and window. Init the channel before spawning
            // the serve thread so `run_on_main_thread()` always finds it ready.
            // エージェントカーソルのオーバーレイ。クリックや AX の押下を実際に行うのは
            // デーモンなので、オーバーレイの NSWindow と描画ループもここで動かす必要がある。
            // MCP プロキシは描画せず、カーソルに関するすべてのコマンドとウィンドウは
            // デーモンが所有する。`run_on_main_thread()` から必ず準備済みのチャネルを
            // 参照できるよう、serve のスレッドを起動する前にチャネルを初期化する。
            let cursor_cfg = cursor_overlay::CursorConfig::from_args();

            // Honour the compat flag forwarded by the MCP proxy
            // (launch_daemon_and_wait passes `serve
            // --claude-code-computer-use-compat`). The Serve arm is the daemon
            // the proxy talks to, so without this the proxy path always served
            // the full screenshot tool regardless of the client's request.
            // MCP プロキシが渡した互換フラグを反映する（launch_daemon_and_wait が
            // `serve --claude-code-computer-use-compat` を渡す）。Serve 分岐はプロキシの
            // 接続先デーモンである。これがないと、プロキシ経由ではクライアント側の要求に
            // かかわらず、常に通常の全機能版のスクリーンショットツールを提供していた。
            let driver = match build_driver(
                cursor_cfg.clone(),
                claude_code_compat,
                cua_driver_core::embedded_mode(),
            ) {
                Ok(driver) => driver,
                Err(error) => {
                    eprintln!("qwen-cua-driver: cannot create desktop runtime: {error}");
                    std::process::exit(1);
                }
            };
            let sp = socket.unwrap_or_else(serve::default_socket_path);
            let pid_path = serve::default_pid_file_path();

            // Bind the Unix socket FIRST, on a background thread, BEFORE
            // running the (blocking) permissions gate (#1761).
            //
            // The gate's `wait_for_grants` blocks while the Qwen bundle
            // is ungranted — it prompts and re-exec-loops until the user
            // grants or the deadline elapses. If serve ran after the gate,
            // the daemon's socket wouldn't appear for minutes on first
            // launch, so `permissions grant` / MCP clients launched via
            // `open -n -g -a QwenCuaDriver --args serve` (the correct-TCC-
            // attribution path) couldn't reach the daemon to even report
            // "pending". Binding the socket first makes the daemon
            // reachable within ~1s while the gate works toward the grant.
            //
            // A Unix socket + tokio accept loop has no main-thread
            // requirement, so serve runs on a background thread. The gate
            // stays on the MAIN thread: its prompt APIs
            // (`request_accessibility` / `request_screen_recording`) and
            // the NSPanel must run on main. On grant, the gate's
            // `reexec_self()` execvp's the whole daemon — the socket
            // re-binds fast on restart (run_serve unlinks the stale socket
            // file first) and stabilizes once the grant sticks.
            // ブロッキングする権限チェックを実行する前に、
            // バックグラウンドスレッドでまず Unix ソケットをバインドする（#1761）。
            //
            // Qwen バンドルに許可が付与されていない間、権限チェックの `wait_for_grants` は待機する。
            // 利用者が許可するか期限が来るまで、同意を求めて再実行する。ソケットの起動をその後にすると、
            // 初回は数分間もソケットが現れず、`open -n -g -a QwenCuaDriver --args serve`（正しい TCC の
            // 責任主体で起動する経路）経由で起動した `permissions grant` や MCP クライアントは、
            // 保留中の状態を表示するためにデーモンへ接続することすらできない。ソケットを
            // 先にバインドすれば、権限チェックの進行中も約1秒でデーモンに接続できる。
            //
            // Unix ソケットと tokio の接続受け付けループはメインスレッドを必要としないため、
            // serve はバックグラウンドスレッドで動く。権限チェックはメインスレッドに残す。
            // プロンプト用 API（`request_accessibility` と `request_screen_recording`）と NSPanel は
            // メインスレッドで動かす必要があるためである。許可されると権限チェックの
            // `reexec_self()` が execvp でデーモン全体を置き換える。再起動時には run_serve が
            // まず古いソケットファイルを取り除き、すぐに再バインドし、許可が定着すると安定する。
            let serve_handle = std::thread::Builder::new()
                .name("cua-serve".into())
                .spawn(move || {
                    serve::run_serve_cmd(driver, &sp, Some(&pid_path));
                    std::process::exit(0);
                })
                .expect("spawn serve thread");

            // Socket is binding/bound now → daemon reachable while we gate.
            //
            // First-launch permissions gate (Swift PermissionsGate parity).
            // Runs on every `serve` start; no-op when both grants are
            // already active.  Honors --no-permissions-gate and
            // CUA_DRIVER_RS_PERMISSIONS_GATE=0 for CI / headless.
            //
            // Failures (e.g. deadline elapsed without grants) are logged
            // and the daemon continues to serve — individual tool calls
            // will then fail with the underlying TCC error, mirroring
            // Swift's "user closed the panel" fallback.
            // この時点でソケットをバインド中、またはすでに
            // バインド済み。権限チェックの間もデーモンに接続できる。
            //
            // 許可されないまま期限が来た場合などは失敗をログに記録し、デーモンは
            // サービスを継続する。個別のツール呼び出しは元の TCC エラーで失敗する。
            // Swift 版で利用者がパネルを閉じた場合の動作に合わせている。
            let gate_result = platform_macos::permissions::run_if_needed_with_observer(
                gate_opts,
                |progress, context| match progress {
                    platform_macos::permissions::GateProgress::Started => {
                        telemetry::capture_permissions_gate_started(
                            context.missing_accessibility,
                            context.missing_screen_recording,
                        );
                    }
                    platform_macos::permissions::GateProgress::Dismissed => {
                        telemetry::capture_permissions_gate_dismissed(
                            context.missing_accessibility,
                            context.missing_screen_recording,
                            context.elapsed,
                        );
                    }
                },
            );
            let gate_context = platform_macos::permissions::gate::telemetry_context();
            if gate_context.engaged {
                telemetry::capture_permissions_gate_completed(
                    gate_context.missing_accessibility,
                    gate_context.missing_screen_recording,
                    gate_context.panel_shown,
                    gate_context.dismissed,
                    telemetry::permissions_gate_resolution(
                        gate_result.is_err(),
                        gate_context.dismissed,
                    ),
                    gate_context.elapsed,
                );
            }
            if let Err(e) = gate_result {
                eprintln!("[qwen-cua-driver] permissions gate: {e}");
                eprintln!(
                    "[qwen-cua-driver] continuing — tool calls touching AX or \
                           Screen Recording fail until you grant the missing TCC \
                           permissions."
                );
            }

            // Keep the main thread alive for the daemon.
            //
            // PiP needs the AppKit main run loop to process the
            // dispatch_async_f calls that push frames into NSImageView;
            // Both UI surfaces share AppKit's main-thread event loop.
            // デーモンのためにメインスレッドを存続させる。
            //
            // PiP は NSImageView にフレームを渡す dispatch_async_f の
            // 呼び出しを処理するため、AppKit のメインランループを必要とする。
            // 二つの UI は AppKit のメインスレッドのイベントループを共有する。
            if (pip_cfg.enabled || cursor_cfg.enabled)
                && platform_macos::session::has_graphic_access()
            {
                platform_macos::pip::run_appkit_main_loop();
            } else {
                let _ = serve_handle.join();
            }
        }
        cli::Command::Stop { socket } => {
            let sp = socket.unwrap_or_else(serve::default_socket_path);
            serve::run_stop_cmd(&sp);
        }
        cli::Command::Revoke {
            socket,
            session,
            all,
        } => {
            let sp = socket.unwrap_or_else(serve::default_socket_path);
            serve::run_revoke_cmd(&sp, session.as_deref(), all);
        }
        cli::Command::Status { socket } => {
            let sp = socket.unwrap_or_else(serve::default_socket_path);
            let pid_path = serve::default_pid_file_path();
            serve::run_status_cmd(&sp, &pid_path);
        }
        cli::Command::Sessions { json, socket } => {
            let sp = socket.unwrap_or_else(serve::default_socket_path);
            serve::run_sessions_list_cmd(&sp, json);
        }
        cli::Command::Recording {
            subcommand,
            args,
            socket,
        } => {
            cli::run_recording_cmd(&subcommand, &args, socket.as_deref());
        }
        cli::Command::DumpDocs { pretty, doc_type } => {
            let tools = inspect_tools_without_runtime();
            cli::run_dump_docs_with_type(&tools, pretty, &doc_type);
        }
        cli::Command::Update { apply, json } => {
            cli::run_update_cmd(apply, json);
        }
        cli::Command::CheckUpdate { json, no_cache } => {
            cli::run_check_update_cmd(json, no_cache);
        }
        cli::Command::Channel {
            subcommand,
            value,
            json,
        } => {
            cli::run_channel_cmd(&subcommand, value.as_deref(), json);
        }
        cli::Command::Doctor { json } => {
            // Long-running interactive entry point — kick off the
            // background "new version available?" check so the banner
            // can land on stderr if the user is on an outdated install.
            // Skip the banner in --json mode so output stays parseable.
            // 長時間動く対話型のエントリーポイントでは、インストール済みバージョンが古いとき
            // に標準エラーへバナーを出せるよう、新しいバージョンの有無をバックグラウンドで
            // 確認し始める。--json モードは解析可能な出力を保つため、バナーを省く。
            if !json {
                version_check::maybe_announce_update();
            }
            cli::run_doctor_cmd(json);
        }
        cli::Command::Diagnose => {
            cli::run_diagnose_cmd();
        }
        cli::Command::Permissions { subcommand, json } => {
            cli::run_permissions_cmd(&subcommand, json);
        }
        cli::Command::Autostart { subcommand } => {
            autostart::run_autostart_cmd(&subcommand);
        }
        cli::Command::Skills { subcommand, flags } => {
            skills::run(&subcommand, &flags);
        }
        cli::Command::CursorTheme { args } => {
            run_cursor_theme_command(&args);
        }
        cli::Command::Config {
            subcommand,
            key,
            value,
            socket,
        } => {
            cli::run_config_cmd(
                subcommand.as_deref(),
                key.as_deref(),
                value.as_deref(),
                socket.as_deref(),
            );
        }
        cli::Command::Mcp {
            socket,
            direct,
            claude_code_compat,
            grants,
        } => {
            let startup_started = std::time::Instant::now();
            // Long-running MCP proxy — kick off the background update check
            // before connecting to or launching the daemon.
            // 常駐する MCP プロキシでは、デーモンに接続または
            // 起動する前に、バックグラウンドで更新確認を開始する。
            version_check::maybe_announce_update();
            let result = match mcp_uses_direct_runtime(socket.as_deref(), direct) {
                Ok(true) => {
                    if let Err(error) =
                        configure_startup_permission_mode(None, false, None, false, &grants)
                    {
                        Err(error)
                    } else {
                        telemetry::capture_mcp_startup_completed(
                            "sdk_owned_runtime",
                            "not_applicable",
                            true,
                            startup_started.elapsed(),
                        );
                        run_mcp_direct(claude_code_compat)
                    }
                }
                Err(error) => Err(error),
                Ok(false) => cli::run_mcp_via_daemon_proxy(
                    socket,
                    claude_code_compat,
                    &grants,
                    |daemon, success| {
                        telemetry::capture_mcp_startup_completed(
                            "daemon_proxy",
                            daemon.telemetry_value(),
                            success,
                            startup_started.elapsed(),
                        )
                    },
                ),
            };
            if let Err(e) = result {
                eprintln!("qwen-cua-driver: {e}");
                telemetry::flush_pending(std::time::Duration::from_millis(750));
                std::process::exit(1);
            }
            telemetry::flush_pending(std::time::Duration::from_millis(750));
        }
    }
}

// ── Non-macOS entry-point ─────────────────────────────────────────────────
// macOS 以外のエントリーポイント。

// 【補足】Windows / Linux 版 main。macOS 版と同じくワーカー判定 → ラップ → サブコマンド振り分けの順だが、
// AppKit が無いので Serve でもメインスレッドの制約は無い。`anyhow::Result` を返すので、
// `?` で伝播したエラーはプロセスの終了コード 1 とエラーメッセージになる。
#[cfg(not(target_os = "macos"))]
fn main() -> anyhow::Result<()> {
    #[cfg(windows)]
    if let Some(code) =
        platform_windows::standard_user_launch::run_shell_launch_helper_if_requested()
    {
        std::process::exit(code);
    }
    init_logging();
    if let Some(generation) = private_worker::requested_generation() {
        return private_worker::run(generation, None);
    }
    if telemetry::run_cli_completion_worker_if_requested() {
        return Ok(());
    }
    if telemetry::run_lifecycle_worker_if_requested() {
        return Ok(());
    }
    if telemetry::run_update_event_worker_if_requested() {
        return Ok(());
    }
    maybe_wrap_finite_command();

    // ── CLI subcommand dispatch ──────────────────────────────────────────────
    // These commands create their own tokio runtimes internally, so they must
    // run on a plain OS thread — not inside a #[tokio::main] context which
    // would cause nested block_on panics.
    // CLI サブコマンドの振り分け。これらのコマンドは内部で独自の tokio ランタイムを
    // 作るため、通常の OS スレッドで動かす必要がある。#[tokio::main] の
    // コンテキスト内で実行すると block_on が入れ子になってパニックする。
    let command = cli::parse_command();
    if !telemetry::is_wrapped_cli_child() && !matches!(&command, cli::Command::Telemetry(_)) {
        telemetry::spawn_first_run_registration_worker();
    }
    match command {
        cli::Command::Telemetry(command) => {
            run_telemetry_command(command);
            return Ok(());
        }
        cli::Command::ListTools => {
            let tools = inspect_tools_without_runtime();
            cli::run_list_tools(&tools);
            return Ok(());
        }
        cli::Command::Describe(name) => {
            let tools = inspect_tools_without_runtime();
            cli::run_describe(&tools, &name);
            return Ok(());
        }
        cli::Command::McpConfig { client } => {
            cli::run_mcp_config(client.as_deref());
            return Ok(());
        }
        cli::Command::Manifest { pretty } => {
            // Surface 8: machine-readable CLI manifest. Read-only — no
            // registry build needed.
            // Surface 8 の機械判読可能な CLI マニフェスト。読み取り専用でレジストリの構築は不要。
            cli::run_manifest(pretty);
            return Ok(());
        }
        cli::Command::Call {
            tool,
            json_args,
            screenshot_out_file,
            socket,
        } => {
            cli::run_call(&tool, json_args, screenshot_out_file, socket);
            return Ok(());
        }
        cli::Command::Serve {
            socket,
            permission_mode,
            dangerously_bypass_approvals,
            capability_manifest,
            approve_capability_manifest,
            no_permissions_gate,
            claude_code_compat,
            grants,
        } => {
            configure_startup_permission_mode(
                permission_mode.as_deref(),
                dangerously_bypass_approvals,
                capability_manifest.as_deref(),
                approve_capability_manifest,
                &grants,
            )?;
            responsibility::reexec_disclaimed_if_needed();
            telemetry::capture_start(
                telemetry::event::SERVE_START_LEGACY,
                telemetry::Transport::Daemon,
            );
            // Long-running daemon — kick off the background update check
            // before any blocking work so the banner can land on stderr.
            // 常駐デーモンでは、標準エラーにバナーを出せるよう、
            // ブロッキング処理に入る前にバックグラウンドの更新確認を開始する。
            version_check::maybe_announce_update();
            // The Rust permissions gate is macOS-only (TCC concept).
            // On Windows / Linux the flag is silently accepted for
            // CLI uniformity and ignored. The Claude-Code compat screenshot
            // surface is accepted on every platform for CLI uniformity.
            // Rust 実装の権限チェックは macOS 固有の TCC のためのもの。CLI をプラットフォーム間で
            // そろえるために、Windows と Linux もこのフラグを受け付けるが、そのまま無視する。
            // Claude Code 互換のスクリーンショット機能は同じ理由ですべてのプラットフォームが受け付ける。
            let _ = no_permissions_gate;
            // Serve mode needs the cursor overlay just like MCP mode.
            // Serve モードでも MCP モードと同様にカーソルオーバーレイが必要。
            let cursor_cfg = cursor_overlay::CursorConfig::from_args();
            let driver = build_driver(
                cursor_cfg,
                claude_code_compat,
                cua_driver_core::embedded_mode(),
            )?;
            let sp = socket.unwrap_or_else(serve::default_socket_path);
            let pid_path = serve::default_pid_file_path();
            // run_serve_cmd builds its own runtime; must run on a fresh thread.
            // run_serve_cmd は独自のランタイムを構築するため、新しいスレッドで実行する必要がある。
            std::thread::spawn(move || {
                serve::run_serve_cmd(driver, &sp, Some(&pid_path));
            })
            .join()
            .ok();
            return Ok(());
        }
        cli::Command::Stop { socket } => {
            let sp = socket.unwrap_or_else(serve::default_socket_path);
            serve::run_stop_cmd(&sp);
            return Ok(());
        }
        cli::Command::Revoke {
            socket,
            session,
            all,
        } => {
            let sp = socket.unwrap_or_else(serve::default_socket_path);
            serve::run_revoke_cmd(&sp, session.as_deref(), all);
            return Ok(());
        }
        cli::Command::Status { socket } => {
            let sp = socket.unwrap_or_else(serve::default_socket_path);
            let pid_path = serve::default_pid_file_path();
            serve::run_status_cmd(&sp, &pid_path);
            return Ok(());
        }
        cli::Command::Sessions { json, socket } => {
            let sp = socket.unwrap_or_else(serve::default_socket_path);
            serve::run_sessions_list_cmd(&sp, json);
            return Ok(());
        }
        cli::Command::Recording {
            subcommand,
            args,
            socket,
        } => {
            cli::run_recording_cmd(&subcommand, &args, socket.as_deref());
            return Ok(());
        }
        cli::Command::DumpDocs { pretty, doc_type } => {
            let tools = inspect_tools_without_runtime();
            cli::run_dump_docs_with_type(&tools, pretty, &doc_type);
            return Ok(());
        }
        cli::Command::Update { apply, json } => {
            cli::run_update_cmd(apply, json);
            return Ok(());
        }
        cli::Command::CheckUpdate { json, no_cache } => {
            cli::run_check_update_cmd(json, no_cache);
            return Ok(());
        }
        cli::Command::Channel {
            subcommand,
            value,
            json,
        } => {
            cli::run_channel_cmd(&subcommand, value.as_deref(), json);
            return Ok(());
        }
        cli::Command::Doctor { json } => {
            // Long-running interactive entry point — kick off the
            // background update check so the banner can land on stderr.
            // Skip the banner in --json mode so output stays parseable.
            // 長時間動く対話型のエントリーポイントでは、標準エラーにバナーを出せるようバックグラウンドで
            // 更新確認を開始する。--json モードは解析可能な出力を保つため、バナーを省く。
            if !json {
                version_check::maybe_announce_update();
            }
            cli::run_doctor_cmd(json);
            return Ok(());
        }
        cli::Command::Diagnose => {
            cli::run_diagnose_cmd();
            return Ok(());
        }
        cli::Command::Permissions { subcommand, json } => {
            cli::run_permissions_cmd(&subcommand, json);
            return Ok(());
        }
        cli::Command::Autostart { subcommand } => {
            autostart::run_autostart_cmd(&subcommand);
            return Ok(());
        }
        cli::Command::Skills { subcommand, flags } => {
            skills::run(&subcommand, &flags);
            return Ok(());
        }
        cli::Command::CursorTheme { args } => {
            run_cursor_theme_command(&args);
        }
        cli::Command::Config {
            subcommand,
            key,
            value,
            socket,
        } => {
            cli::run_config_cmd(
                subcommand.as_deref(),
                key.as_deref(),
                value.as_deref(),
                socket.as_deref(),
            );
            return Ok(());
        }
        cli::Command::Mcp {
            socket,
            direct,
            claude_code_compat,
            grants,
        } => {
            let startup_started = std::time::Instant::now();
            // Long-running MCP proxy — kick off the background update check
            // before connecting to the daemon.
            // 常駐する MCP プロキシでは、デーモンに接続する
            // 前にバックグラウンドで更新確認を開始する。
            version_check::maybe_announce_update();
            let result = match mcp_uses_direct_runtime(socket.as_deref(), direct) {
                Ok(true) => {
                    configure_startup_permission_mode(None, false, None, false, &grants)?;
                    telemetry::capture_mcp_startup_completed(
                        "sdk_owned_runtime",
                        "not_applicable",
                        true,
                        startup_started.elapsed(),
                    );
                    run_mcp_direct(claude_code_compat)
                }
                Err(error) => Err(error),
                Ok(false) => cli::run_mcp_via_daemon_proxy(
                    socket,
                    claude_code_compat,
                    &grants,
                    |daemon, success| {
                        telemetry::capture_mcp_startup_completed(
                            "daemon_proxy",
                            daemon.telemetry_value(),
                            success,
                            startup_started.elapsed(),
                        )
                    },
                ),
            };
            if let Err(e) = result {
                eprintln!("qwen-cua-driver: {e}");
                telemetry::flush_pending(std::time::Duration::from_millis(750));
                std::process::exit(1);
            }
            telemetry::flush_pending(std::time::Duration::from_millis(750));
            return Ok(());
        }
    }
}
