//! CLI subcommand parsing and execution.
//!
//! Subcommand dispatch (mirrors the upstream Swift Cua Driver CLI):
//!
//!   qwen-cua-driver                              → mcp server (default)
//!   qwen-cua-driver mcp                     → mcp server (explicit)
//!   qwen-cua-driver list-tools                   → print all tool names + descriptions
//!   qwen-cua-driver describe <tool>              → print tool schema
//!   qwen-cua-driver call <tool> [json-args]      → invoke tool, print result
//!   qwen-cua-driver <tool> [json-args]           → shorthand for call (snake_case names)
//!
//! Cursor-overlay flags (--cursor-theme, --no-overlay, etc.) are consumed by
//! `CursorConfig::from_args()` and are ignored here.
//!
//! 日本語
//! CLI のサブコマンドを解析して実行するモジュール。
//!
//! サブコマンドの振り分け（上流の Swift 版 Cua Driver CLI と同じ構成）:
//!
//!   qwen-cua-driver                         → MCP サーバー（既定）
//!   qwen-cua-driver mcp                     → MCP サーバー（明示指定）
//!   qwen-cua-driver list-tools              → 全ツールの名前と説明を表示
//!   qwen-cua-driver describe <tool>         → ツールのスキーマを表示
//!   qwen-cua-driver call <tool> [json-args] → ツールを呼び出して結果を表示
//!   qwen-cua-driver <tool> [json-args]      → call の省略形（snake_case のツール名）
//!
//! カーソルオーバーレイ用のフラグ（--cursor-theme、--no-overlay など）は
//! `CursorConfig::from_args()` が処理するので、ここでは無視する。
//!
//! 【補足】このファイルの役割:
//! - `parse_command()` が argv を `Command` 列挙型に変換し、`main.rs` の main() がその値で
//!   各処理（MCP サーバー起動、デーモン serve、ツール単発呼び出し、設定・更新・診断など）へ振り分ける。
//! - `finite_*_from_argv()` 群は、`main.rs` の maybe_wrap_finite_command() から呼ばれ、
//!   テレメトリ（利用統計）用に「どのコマンドが実行されたか」を固定の分類値だけで返す。
//!   任意の引数値を外部に漏らさないことが設計上の要点。
//! - 後半の `run_*` 関数群は各サブコマンドの実装本体（デーモンへのソケット接続、
//!   デーモンの自動起動 `launch_daemon_and_wait`、権限確認、MCP 設定スニペット出力など）。
//! - Java で例えるなら、`Command` は各サブコマンドのフィールドを持つ sealed クラス階層、
//!   `match` は網羅性チェック付きの switch に相当する。

use std::process;

/// Which CLI command was requested.
/// （要求された CLI コマンドの種類）
///
/// 【補足】Rust の enum は各バリアントがフィールドを持てる「直和型」で、Java の
/// sealed interface + record の組み合わせに近い。`parse_command()` が生成し、
/// `main.rs` の main() が `match` で受けて処理を振り分ける。
pub enum Command {
    Mcp {
        /// Select an explicit daemon socket/pipe path. Without one, Windows
        /// and Linux own a direct runtime while macOS uses the default app
        /// daemon to preserve TCC attribution.
        ///
        /// 日本語
        /// 接続するデーモンのソケット/名前付きパイプのパスを明示する。未指定なら Windows と
        /// Linux はこのプロセス内でランタイムを直接持ち、macOS は TCC（プライバシー権限）の
        /// 帰属先を保つため既定のアプリ側デーモンを使う。
        socket: Option<String>,
        /// Own the runtime in this MCP process. On macOS this is an explicit
        /// TCC-attribution choice; it is mutually exclusive with `--socket`.
        /// （この MCP プロセス自身がランタイムを持つ。macOS では TCC の帰属先を明示的に
        /// 選ぶことを意味し、`--socket` とは同時に指定できない）
        direct: bool,
        /// `--claude-code-computer-use-compat`: register the compat
        /// `screenshot` tool (window-scoped, JPEG @ 85%, pid + window_id
        /// both required) instead of the full-featured one. Used when
        /// the MCP server is wired up as `cua-computer-use` in Claude
        /// Code, where this is the documented best-practice install.
        ///
        /// 日本語
        /// 高機能版の代わりに互換版の `screenshot` ツール（ウィンドウ単位、JPEG 品質 85%、
        /// pid と window_id の両方が必須）を登録する。Claude Code に `cua-computer-use` として
        /// 組み込む場合に使い、そこではこれが推奨の導入方法として文書化されている。
        claude_code_compat: bool,
        /// Repeatable trusted launch grants for residual standard-mode
        /// boundaries, for example `--grant existing-profile`.
        /// （standard モードで残る制限を解除するための、起動時に与える信頼済みの許可。
        /// 複数回指定できる。例: `--grant existing-profile`）
        grants: Vec<String>,
    },
    ListTools,
    Describe(String),
    Call {
        tool: String,
        json_args: Option<serde_json::Value>,
        screenshot_out_file: Option<String>,
        /// Override the required daemon socket/pipe path (matches `--socket`
        /// semantics for `serve` / `status` / `stop`). Defaults to
        /// `serve::default_socket_path()` when None.
        /// （接続先デーモンのソケット/パイプのパスを上書きする。意味は `serve` / `status` /
        /// `stop` の `--socket` と同じ。None なら `serve::default_socket_path()` を使う）
        socket: Option<String>,
    },
    McpConfig {
        client: Option<String>,
    },
    Serve {
        socket: Option<String>,
        /// Immutable agent-authorization mode selected at trusted daemon
        /// startup. This is distinct from the macOS OS-permissions gate.
        /// （信頼された起動元がデーモン起動時に選ぶ、エージェント認可モード。起動後は変更できない。
        /// macOS の OS 権限ゲートとは別物）
        permission_mode: Option<String>,
        /// Deliberate unrestricted-mode selector and risk acknowledgement.
        /// （制限なしモードを意図的に選び、そのリスクを了承したことを示す）
        dangerously_bypass_approvals: bool,
        /// Immutable narrow-only capability manifest selected by the trusted
        /// launcher. Required in bounded mode and optional in other profiles.
        /// （信頼された起動元が選ぶ、権限を絞る方向にしか働かない能力マニフェスト。起動後は不変。
        /// bounded モードでは必須、他のプロファイルでは任意）
        capability_manifest: Option<String>,
        /// Deliberate launch-time confirmation that the manifest was reviewed.
        /// （マニフェストを確認済みであることを起動時に明示的に表明する）
        approve_capability_manifest: bool,
        /// True when `--no-permissions-gate` is on argv.  The env-var
        /// `CUA_DRIVER_RS_PERMISSIONS_GATE=0` short-circuits the gate too
        /// (checked inside the gate itself), so the flag is only one of
        /// two opt-out signals.
        ///
        /// 日本語
        /// argv に `--no-permissions-gate` があれば true。環境変数
        /// `CUA_DRIVER_RS_PERMISSIONS_GATE=0` でもゲートは省略される（判定はゲート自身の中で行う）
        /// ため、このフラグは 2 つある無効化手段の片方にすぎない。
        no_permissions_gate: bool,
        /// True when `--claude-code-computer-use-compat` is on argv. The MCP
        /// proxy forwards this flag to a daemon it auto-launches (see
        /// `launch_daemon_and_wait`) so that daemon registers the requested
        /// compatibility surface.
        ///
        /// 日本語
        /// argv に `--claude-code-computer-use-compat` があれば true。MCP プロキシは自動起動する
        /// デーモンにこのフラグを引き継ぎ（`launch_daemon_and_wait` を参照）、デーモン側でも
        /// 要求された互換ツール群が登録されるようにする。
        claude_code_compat: bool,
        /// Repeatable trusted launch grants.
        /// （複数回指定できる、起動時の信頼済み許可）
        grants: Vec<String>,
    },
    Stop {
        socket: Option<String>,
    },
    Revoke {
        socket: Option<String>,
        session: Option<String>,
        all: bool,
    },
    Status {
        socket: Option<String>,
    },
    /// `qwen-cua-driver sessions list [--json]` — content-free operator view of
    /// the live sessions owned by the selected daemon runtime.
    /// （選択したデーモンランタイムが持つ稼働中セッションを、中身を含めずに運用者向けに一覧する）
    Sessions {
        json: bool,
        socket: Option<String>,
    },
    Recording {
        subcommand: String,
        args: Vec<String>,
        socket: Option<String>,
    },
    DumpDocs {
        pretty: bool,
        doc_type: String,
    },
    Update {
        apply: bool,
        json: bool,
    },
    /// `qwen-cua-driver check-update [--json] [--no-cache]` — pure check verb.
    /// Never installs; the apply path stays on `update --apply` so the
    /// "did anything change on disk?" question is unambiguous from argv.
    /// Mirror of the `check_for_update` MCP tool — both routes share
    /// `crate::version_check::check_update_state`.
    ///
    /// 日本語
    /// 更新の有無を確認するだけのコマンド。インストールは一切せず、適用は `update --apply` に
    /// 分けてあるので、argv を見れば「ディスク上で何か変わったか」が一目で分かる。
    /// MCP ツール `check_for_update` と対になり、両者は
    /// `crate::version_check::check_update_state` を共有する。
    CheckUpdate {
        json: bool,
        no_cache: bool,
    },
    /// Persist or inspect the stable/nightly release preference.
    /// （stable / nightly のどちらのリリースを使うかの設定を保存・確認する）
    Channel {
        subcommand: String,
        value: Option<String>,
        json: bool,
    },
    Doctor {
        json: bool,
    },
    Diagnose,
    /// `qwen-cua-driver permissions status|grant [--json]` — report TCC status
    /// (with source attribution + a live capture probe) or raise the
    /// correctly-attributed grant by launching CuaDriver via LaunchServices.
    ///
    /// 日本語
    /// macOS の TCC 権限の状態（どこに帰属しているかと、実際に画面キャプチャを試した結果）を
    /// 報告するか、LaunchServices 経由で CuaDriver アプリを起動して正しい帰属先で権限付与を
    /// 求める。
    Permissions {
        subcommand: String,
        json: bool,
    },
    Config {
        /// `show` | `get` | `set` | `reset` (None → show)
        /// （サブコマンド。None なら show）
        subcommand: Option<String>,
        /// key arg for `get`/`set`
        /// （`get`/`set` のキー引数）
        key: Option<String>,
        /// value arg for `set`
        /// （`set` の値引数）
        value: Option<String>,
        socket: Option<String>,
    },
    /// Content-free telemetry preference, inspection, and installer hooks.
    /// （内容を含まないテレメトリの有効/無効設定、送信内容の確認、インストーラー用フック）
    Telemetry(TelemetryCommand),
    /// `qwen-cua-driver autostart {enable|disable|status|kick}` —
    /// platform-native auto-start so `qwen-cua-driver serve` comes up on
    /// every logon. Windows: Scheduled Task with LogonType=Interactive
    /// (lands in Session 1+). macOS / Linux: not yet implemented; the
    /// stub returns a helpful "use install-local.sh --autostart"
    /// message. See `crates/cua-driver/src/autostart.rs`.
    ///
    /// 日本語
    /// OS 標準の自動起動を設定し、ログオンのたびに `qwen-cua-driver serve` が立ち上がるように
    /// する。Windows では LogonType=Interactive のスケジュールタスク（Session 1 以降で動く）。
    /// macOS / Linux は未実装で、スタブが「install-local.sh --autostart を使ってほしい」という
    /// 案内を返す。`crates/cua-driver/src/autostart.rs` を参照。
    Autostart {
        subcommand: String,
    },
    /// `qwen-cua-driver manifest` — emit a stable JSON description of the CLI
    /// surface (subcommands, args, MCP invocation, version).
    ///
    /// Designed for downstream consumers (Hermes, Claude Code, future
    /// SDKs) so they can drop hardcoded launch argv such as
    /// `_CUA_DRIVER_ARGS = ["mcp"]` and read the canonical invocation
    /// from the binary itself. `schema_version` keys the manifest shape
    /// so consumers can branch on additive changes.
    ///
    /// Mirrors the existing `dump-docs` shape (read-only inspection
    /// subcommand) and is purely additive: never removes a field,
    /// never renames an existing one.
    ///
    /// 日本語
    /// CLI の外部仕様（サブコマンド、引数、MCP の起動方法、バージョン）を安定した JSON で出力する。
    ///
    /// 下流の利用者（Hermes、Claude Code、今後の SDK）が `_CUA_DRIVER_ARGS = ["mcp"]` のような
    /// 起動引数のハードコードをやめ、正式な起動方法をバイナリ自身から読めるようにするためのもの。
    /// `schema_version` でマニフェストの形を識別し、利用者は追加的な変更に応じて分岐できる。
    ///
    /// 既存の `dump-docs`（読み取り専用の確認用サブコマンド）と同じ位置づけで、変更は追加のみ。
    /// フィールドの削除や既存フィールドの改名は決して行わない。
    Manifest {
        pretty: bool,
    },
    /// `qwen-cua-driver skills {install|update|uninstall|status|path}` —
    /// agent skill-pack management. The verb is the ONLY way a user
    /// installs or updates the qwen-cua-driver skill pack into their agent
    /// dirs (Claude Code / Codex / Prime Agent / OpenClaw / OpenCode); the install
    /// scripts never touch ~/.claude/skills/ etc. directly. `install`
    /// fetches the matching versioned release asset
    /// (`cua-driver-rs-v<v>-skills.tar.gz` — the asset filename keeps
    /// the legacy `-rs` for backward-compat with pinned URLs) from
    /// GitHub, places it under `<HomeDir>/skills/cua-driver/`, and
    /// symlinks into each detected agent's `skills/` dir. See
    /// `crates/cua-driver/src/skills.rs`.
    ///
    /// 日本語
    /// エージェント向けスキルパックの管理。ユーザーが qwen-cua-driver のスキルパックを各エージェント
    /// （Claude Code / Codex / Prime Agent / OpenClaw / OpenCode）のディレクトリに導入・更新する
    /// 唯一の手段で、インストールスクリプトが ~/.claude/skills/ などを直接触ることはない。
    /// `install` はバージョンに対応するリリース資産（`cua-driver-rs-v<v>-skills.tar.gz`。固定 URL
    /// との後方互換のため資産名には旧来の `-rs` が残る）を GitHub から取得し、
    /// `<HomeDir>/skills/cua-driver/` に配置して、検出した各エージェントの `skills/` ディレクトリへ
    /// シンボリックリンクを張る。`crates/cua-driver/src/skills.rs` を参照。
    Skills {
        subcommand: String,
        flags: Vec<String>,
    },
    /// Trusted local cursor-theme authoring and installation workflow. The
    /// actual parser/compiler is a separate short-lived executable so Lottie,
    /// ZIP, and JSON are not linked into the privileged daemon.
    ///
    /// 日本語
    /// ローカルでカーソルテーマを作成・インストールするための信頼済みワークフロー。実際の解析・
    /// コンパイルは短時間だけ動く別の実行ファイルが行い、Lottie・ZIP・JSON の処理コードを
    /// 権限を持つデーモンに組み込まないようにしている（攻撃対象面を減らすため）。
    CursorTheme {
        args: Vec<String>,
    },
}

// 【補足】`qwen-cua-driver telemetry <サブコマンド>` の種類。main.rs の
// run_telemetry_command() が受け取り、telemetry.rs の各関数に振り分ける。
pub enum TelemetryCommand {
    InstallEvent,
    Enable,
    Disable,
    Status { json: bool },
    ResetId,
    Inspect { event: String },
}

/// Flags whose next token is a value (not a subcommand).
/// We skip both the flag and its value when scanning for the subcommand.
///
/// 日本語
/// 次のトークンを値として取るフラグ（その値はサブコマンドではない）。
/// サブコマンドを探すときは、フラグとその値の両方を読み飛ばす。
///
/// 【補足】ここに無い値付きフラグを追加すると、その値がサブコマンドやツール名と誤認される
/// （例: `--foo bar list-tools` の bar がツール名扱いになる）。新しい値付きフラグは必ずここに足す。
const VALUE_FLAGS: &[&str] = &[
    "--cursor-theme",
    "--cursor-reduced-motion",
    "--glide-ms",
    "--dwell-ms",
    "--idle-hide-ms",
    "--screenshot-out-file",
    "--client",
    "--socket",
    "--permission-mode",
    "--grant",
    "--session-policy",
    "--capability-manifest",
    "--pid-file",
    "--type",
    "--host-bundle-id",
    "--pid",
    "--strategy",
    "--window-id",
    "--session",
    "--profile-mode",
    "--profile-name",
    // Experimental PiP preview — value flag for the optional geometry
    // override (--experimental-pip itself is a bare flag and doesn't
    // need to be listed here).
    // 実験的な PiP（ピクチャー・イン・ピクチャー）プレビューの、任意の位置・サイズ上書き用の値付きフラグ
    // （--experimental-pip 自体は値を取らないので、ここに並べる必要はない）。
    "--experimental-pip-geometry",
];

/// Authorization selectors are trusted-daemon startup inputs. Direct MCP
/// accepts their environment-variable equivalents, while a daemon-backed MCP
/// client inherits the already-fixed profile through `--socket`. Silently
/// consuming these flags on `mcp` would leave the default profile active while
/// telling the operator nothing.
///
/// 日本語
/// 認可の選択フラグは、信頼されたデーモンの起動時にだけ与える入力である。直接実行の MCP は
/// 同等の環境変数を受け付け、デーモン経由の MCP クライアントは `--socket` 先で既に確定した
/// プロファイルを引き継ぐ。`mcp` でこれらを黙って読み捨てると、既定のプロファイルのまま動くのに
/// 運用者には何も伝わらない（だから検出してエラーにする）。
const SERVE_ONLY_AUTHORIZATION_FLAGS: &[&str] = &[
    "--permission-mode",
    "--capability-manifest",
    "--approve-capability-manifest",
    "--session-policy",
    "--approve-session-policy",
    "--dangerously-bypass-approvals",
    "--no-permissions-gate",
];

// 【補足】argv に serve 専用の認可フラグ（`--flag` 形式または `--flag=値` 形式）が含まれていれば、
// 最初に見つかったフラグ名を返す。parse_command() の `mcp` 分岐でエラー表示に使う。
fn serve_only_authorization_flag(args: &[String]) -> Option<&'static str> {
    SERVE_ONLY_AUTHORIZATION_FLAGS.iter().copied().find(|flag| {
        args.iter().any(|arg| {
            arg == flag
                || arg
                    .strip_prefix(flag)
                    .is_some_and(|remainder| remainder.starts_with('='))
        })
    })
}

/// Classify the requested finite command without parsing its arguments. The
/// parent process uses this before `parse_command` so invalid JSON and other
/// parser exits are still observed as completed failures.
///
/// 日本語
/// 要求された「終了するコマンド」（常駐しないコマンド）を、引数を解析せずに分類する。
/// 親プロセスは `parse_command` より前にこれを呼ぶので、JSON 不正などパーサー内での終了も
/// 「完了した失敗」として観測できる。
///
/// 【補足】main.rs の maybe_wrap_finite_command() から呼ばれる。None を返すと
/// （mcp / serve のような常駐系、--help/--version、telemetry 自体）テレメトリ用の子プロセス
/// ラップは行われない。
pub fn finite_command_name_from_argv() -> Option<&'static str> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    finite_command_name_from_args(&args)
}

// 【補足】argv からフラグ（と VALUE_FLAGS の値）を除いた位置引数だけを順に返す。
// parse_command() 内の同等ループと同じ規則で、テレメトリ用の分類関数が共有する。
fn positional_args(args: &[String]) -> Vec<&str> {
    let mut positionals = Vec::new();
    let mut index = 0;
    while index < args.len() {
        let arg = args[index].as_str();
        if VALUE_FLAGS.contains(&arg) {
            index += 2;
        } else if arg.starts_with('-') {
            index += 1;
        } else {
            positionals.push(arg);
            index += 1;
        }
    }
    positionals
}

// 【補足】戻り値は `&'static str`（プログラム中に埋め込まれた固定文字列）なので、ユーザー入力が
// そのままテレメトリに流れることはない。未知の先頭引数は暗黙の call（ツール呼び出し）とみなす。
fn finite_command_name_from_args(args: &[String]) -> Option<&'static str> {
    if args
        .iter()
        .any(|arg| matches!(arg.as_str(), "--help" | "-h" | "--version" | "-V"))
    {
        return None;
    }
    let positionals = positional_args(args);
    match positionals.first().copied() {
        None | Some("mcp" | "serve" | "telemetry") => None,
        Some("list-tools") => Some("list_tools"),
        Some("describe") => Some("describe"),
        Some("mcp-config") => Some("mcp_config"),
        Some("manifest") => Some("manifest"),
        Some("call") => Some("call"),
        Some("stop") => Some("stop"),
        Some("revoke") => Some("revoke"),
        Some("status") => Some("status"),
        Some("sessions") => Some("sessions"),
        Some("recording") => Some("recording"),
        Some("dump-docs") => Some("dump_docs"),
        Some("update") => Some("update"),
        Some("check-update") => Some("check_update"),
        Some("channel") => Some("channel"),
        Some("doctor") => Some("doctor"),
        Some("diagnose") => Some("diagnose"),
        Some("permissions") => Some("permissions"),
        Some("autostart") => Some("autostart"),
        Some("skills") => Some("skills"),
        Some("cursor-theme") => Some("cursor_theme"),
        Some("config") => Some("config"),
        Some(_) => Some("call"),
    }
}

/// Return the candidate tool for a finite `call` command. The telemetry layer
/// maps this through its fixed registry allowlist before anything is emitted.
/// （終了するコマンドが `call` のとき、対象ツール名の候補を返す。テレメトリ層は送信前に
/// 固定のツール登録一覧（許可リスト）と照合するので、任意の文字列がそのまま送られることはない）
pub fn finite_tool_name_from_argv() -> Option<String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    finite_tool_name_from_args(&args)
}

/// Return whether a finite `call` targets a fixed computer-action category.
/// JSON is inspected only long enough to classify the closed `page.action`
/// vocabulary and is never retained or passed to telemetry.
///
/// 日本語
/// 終了する `call` が、固定の「コンピューター操作」カテゴリ（クリックや入力など）に当たるかを返す。
/// JSON は閉じた語彙である `page.action` を分類するのに必要な間だけ調べ、保持したり
/// テレメトリに渡したりすることはない。
pub fn finite_computer_action_from_argv() -> bool {
    let args: Vec<String> = std::env::args().skip(1).collect();
    finite_computer_action_from_args(&args)
}

// 【補足】`call <tool> <json>` と省略形 `<tool> <json>` の両方から JSON 引数を取り出し、
// cua_driver_core の tool_operation() / is_computer_action() に判定を委ねる。
// スライスパターン `["call", _, json, ..]` は「先頭が "call" で 3 要素以上」に一致する Rust の構文。
fn finite_computer_action_from_args(args: &[String]) -> bool {
    let Some(tool_name) = finite_tool_name_from_args(args) else {
        return false;
    };
    let positionals = positional_args(args);
    let json_arg = match positionals.as_slice() {
        ["call", _, json, ..] | [_, json, ..] => Some(*json),
        _ => None,
    };
    let parsed_args = json_arg.and_then(|json| serde_json::from_str(json).ok());
    let operation = cua_driver_core::server::tool_operation(&tool_name, parsed_args.as_ref());
    cua_driver_core::server::is_computer_action(&tool_name, operation)
}

/// Return the bounded sub-operation for a finite command. This classifier
/// reads only the command verb, a reviewed subcommand, and the presence of
/// `--apply`; arbitrary values never leave this function.
///
/// 日本語
/// 終了するコマンドについて、範囲の決まったサブ操作名を返す。この分類は、コマンド名、
/// 確認済みのサブコマンド、`--apply` の有無だけを読み、任意の値はこの関数の外に出ない。
///
/// 【補足】未知のサブコマンドはすべて "other"、サブ操作を持たないコマンドは "not_applicable" に
/// まとめる。サブコマンド省略時の既定値（例: recording → status）は parse_command() の既定と合わせてある。
pub fn finite_operation_from_argv() -> &'static str {
    let args: Vec<String> = std::env::args().skip(1).collect();
    finite_operation_from_args(&args)
}

fn finite_operation_from_args(args: &[String]) -> &'static str {
    let command = finite_command_name_from_args(args);
    let positionals = positional_args(args);
    let subcommand = positionals.get(1).copied();
    match command {
        Some("recording") => match subcommand.unwrap_or("status") {
            "start" => "start",
            "stop" => "stop",
            "status" => "status",
            "render" => "render",
            _ => "other",
        },
        Some("permissions") => match subcommand.unwrap_or("status") {
            "status" => "status",
            "grant" => "grant",
            _ => "other",
        },
        Some("config") => match subcommand.unwrap_or("show") {
            "show" => "show",
            "get" => "get",
            "set" => "set",
            "reset" => "reset",
            _ => "other",
        },
        Some("sessions") => match subcommand.unwrap_or("list") {
            "list" => "list",
            _ => "other",
        },
        Some("autostart") => match subcommand.unwrap_or("") {
            "enable" => "enable",
            "disable" => "disable",
            "status" => "status",
            "kick" => "kick",
            _ => "other",
        },
        Some("skills") => match subcommand.unwrap_or("status") {
            "install" => "install",
            "update" => "update",
            "uninstall" => "uninstall",
            "status" => "status",
            "path" => "path",
            _ => "other",
        },
        Some("update") if args.iter().any(|arg| arg == "--apply") => "apply",
        Some("update") => "check_only",
        Some("channel") => match subcommand.unwrap_or("status") {
            "status" => "status",
            "set" => "set",
            _ => "other",
        },
        _ => "not_applicable",
    }
}

/// Return the configured MCP client as a closed category. Raw `--client`
/// values are mapped to `other` before the detached worker is spawned.
/// （設定対象の MCP クライアントを閉じたカテゴリで返す。`--client` の生の値は、独立した
/// 送信ワーカーを起動する前に、既知の名前以外を `other` へ変換する）
pub fn finite_client_kind_from_argv() -> &'static str {
    let args: Vec<String> = std::env::args().skip(1).collect();
    finite_client_kind_from_args(&args)
}

fn finite_client_kind_from_args(args: &[String]) -> &'static str {
    if finite_command_name_from_args(args) != Some("mcp_config") {
        return "not_applicable";
    }
    let value = args
        .iter()
        .position(|arg| arg == "--client")
        .and_then(|index| args.get(index + 1))
        .map(String::as_str)
        .unwrap_or("");
    match value {
        "" => "generic",
        "claude" | "claude-code" => "claude_code",
        "codex" => "codex",
        "cursor" => "cursor",
        "openclaw" => "openclaw",
        "opencode" => "opencode",
        "hermes" => "hermes",
        "pi" => "pi",
        "prime-agent" => "prime_agent",
        "antigravity" | "gemini" => "antigravity",
        "qwen" | "qwen-code" => "qwen_code",
        "droid" | "factory" => "factory_droid",
        "zcode" => "zcode",
        _ => "other",
    }
}

fn finite_tool_name_from_args(args: &[String]) -> Option<String> {
    if finite_command_name_from_args(args) != Some("call") {
        return None;
    }
    let positionals = positional_args(args);
    match positionals.as_slice() {
        ["call", tool, ..] => Some((*tool).to_owned()),
        [tool, ..] => Some((*tool).to_owned()),
        _ => None,
    }
}

/// Parse the first non-flag positional argument from argv to determine which
/// subcommand to run.  Cursor-overlay flags are consumed by `CursorConfig`
/// independently; we only care about the first non-`--` arg here.
///
/// 日本語
/// argv から最初のフラグでない位置引数を取り出し、どのサブコマンドを実行するかを決める。
/// カーソルオーバーレイ用のフラグは `CursorConfig` が別途処理するので、ここでは `--` で始まらない
/// 最初の引数だけを見る。
///
/// 【補足】main.rs の main() から呼ばれる。処理の流れ:
/// 1. --version / --help を最優先で処理して即終了する。
/// 2. --socket など必要な名前付きフラグの値を集める。
/// 3. フラグを除いた位置引数を作り、先頭でサブコマンドを判定して `Command` を組み立てる。
/// 4. 引数エラーはここで標準エラーにメッセージを出して `process::exit` する（Result は返さない）。
pub fn parse_command() -> Command {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cli_name = crate::bundle::cli_name();
    let app_name = crate::bundle::app_name();
    let bundle_id = crate::bundle::bundle_id();

    // Handle --version / -V before any other parsing so they are never
    // silently stripped as "bare flags" and swallowed by MCP mode.
    // --version と -V は他の引数より先に処理する。
    // 値を取らないフラグとして黙って取り除かれ、MCP モードに入ってしまうことを防ぐ。
    if args.iter().any(|a| a == "--version" || a == "-V") {
        println!("{cli_name} {}", env!("CARGO_PKG_VERSION"));
        std::process::exit(0);
    }
    if args.iter().any(|a| a == "--help" || a == "-h") {
        println!(
            "{cli_name} {} — cross-platform computer-use automation driver",
            env!("CARGO_PKG_VERSION")
        );
        println!("Usage: {cli_name} [SUBCOMMAND] [OPTIONS]");
        println!("Subcommands: mcp, list-tools, describe, call, serve, stop, revoke, status, config, telemetry, recording, update, check-update, doctor, diagnose, permissions, autostart, skills, manifest, channel, cursor-theme, sessions");
        println!();
        println!("permissions options (macOS):");
        println!("  {cli_name} permissions status   Report Accessibility + Screen Recording status. Read-only (no prompt).");
        println!("                                  Answers via a running daemon, so the result carries the {app_name}");
        println!("                                  identity ({bundle_id}). If no daemon is running it reports");
        println!("                                  `unknown` rather than your terminal's grants. Add --json for the payload.");
        println!("  {cli_name} permissions grant    Launch {app_name} via LaunchServices so dialogs attribute to the app,");
        println!("                                  explain and request Accessibility, Screen Recording, and Tahoe's");
        println!("                                  direct-capture consent, then verify live capture. This is the correct");
        println!("                                  way to grant; the read-only status command never triggers that probe.");
        println!();
        println!("Updating {cli_name}:");
        println!("  {cli_name} check-update         Ask GitHub whether a newer release is available. Read-only.");
        println!("                                  Default output is human-friendly text.");
        println!("    --json                        Emit a machine-readable JSON payload (same shape as the");
        println!("                                  check_for_update MCP tool). Hermes branches on update_available.");
        println!("    --no-cache                    Skip the 20h on-disk cache and force a fresh GitHub round-trip.");
        println!("  {cli_name} update               Same check as above, then suggest --apply if outdated.");
        println!("    --apply                       Download + install the latest release via the canonical installer.");
        println!("    --json                        Emit the structured check payload (does not change --apply behaviour).");
        println!("  {cli_name} channel status      Show the saved stable/nightly update channel.");
        println!("  {cli_name} channel set <name>  Save stable or nightly; run update --apply to switch binaries.");
        println!("    --json                        Emit machine-readable channel state.");
        println!();
        println!("autostart options (Windows-only today):");
        println!("  qwen-cua-driver autostart enable     Register a logon Scheduled Task so serve starts at every interactive logon.");
        println!("  qwen-cua-driver autostart disable    Remove the autostart entry. No-op if not registered.");
        println!("  qwen-cua-driver autostart status     Print whether the entry is registered + whether the daemon is running.");
        println!("  qwen-cua-driver autostart kick       Start the entry now without re-logging.");
        println!();
        println!("skills options (agent skill-pack management, opt-in):");
        println!("  {cli_name} skills install       Fetch the versioned skill pack from GitHub Releases and symlink it");
        println!("                                  into each detected agent's skills/ dir (Claude Code, Codex, Prime Agent,");
        println!("                                  OpenClaw, OpenCode). Idempotent. Never overwrites existing user links.");
        println!("  {cli_name} skills update        Re-fetch the skill pack from GitHub, refreshing the local copy + links.");
        println!("  {cli_name} skills uninstall     Remove the agent symlinks. Add --all to also delete the local copy.");
        println!("  {cli_name} skills status        Report local install state + per-agent link state. Read-only.");
        println!("  {cli_name} skills path          Print where the local skill pack lives.");
        println!("  --from main                     (install only) Fetch latest from main branch instead of the tagged release.");
        println!();
        println!("agent authorization (serve only):");
        println!("  --permission-mode <mode>        standard (default), bounded, or unrestricted.");
        println!(
            "  --grant existing-profile       Pre-authorize existing logged-in Chromium attachment"
        );
        println!("                                  for this runtime. Repeatable for future grant types.");
        println!(
            "  --dangerously-bypass-approvals  Select unrestricted mode and acknowledge its risk."
        );
        println!("                                  The mode is fixed for the daemon lifetime and cannot");
        println!("                                  be changed by a tool call.");
        println!("                                  This is separate from --no-permissions-gate, which only");
        println!(
            "                                  controls the macOS OS-permission onboarding UI."
        );
        println!(
            "  --capability-manifest <path>    Narrow-only tool/resource manifest; required in bounded mode."
        );
        println!("  --approve-capability-manifest   Required with --capability-manifest; the trusted launcher asserts");
        println!("                                  that the human reviewed this exact manifest at startup.");
        println!("  --session-policy <path>         Deprecated alias for --capability-manifest.");
        println!(
            "  --approve-session-policy        Deprecated alias for --approve-capability-manifest."
        );
        println!();
        println!("authorization revocation:");
        println!("  qwen-cua-driver revoke --session <id>  Stop and revoke one session's grants.");
        println!("  qwen-cua-driver revoke --all           Stop and revoke every live session.");
        println!("                                      Revocation is deny-only and never needs a token.");
        println!();
        println!("mcp options:");
        println!("  --direct                Own the runtime in this MCP process. On macOS this");
        println!("                          deliberately attributes TCC to the invoking host.");
        println!("                          Mutually exclusive with --socket.");
        println!("  --embedded              Declare embedding-host mode (also:");
        println!("                          CUA_DRIVER_EMBEDDED=1). Without --direct, the host");
        println!(
            "                          must start `qwen-cua-driver serve --embedded` and pass"
        );
        println!("                          its private endpoint with --socket.");
        println!("                          See Skills/cua-driver/EMBEDDING.md.");
        println!(
            "  --host-bundle-id <id>   Advisory host bundle id label for check_permissions output."
        );
        println!("  --socket <path>         Select an explicit daemon socket/pipe endpoint.");
        println!("  --claude-code-computer-use-compat");
        println!("                          Select the Claude Code computer-use compat surface.");
        println!(
            "                          Now forwarded to the proxy-launched daemon (was a no-op"
        );
        println!(
            "                          on the proxy path — the path you actually run — because"
        );
        println!("                          the daemon hardcoded compat=false). Note: the compat");
        println!(
            "                          screenshot tool itself was removed in #1692, so the flag"
        );
        println!(
            "                          has no tool-surface effect today; the wiring is in place"
        );
        println!("                          for any future compat-gated tool.");
        println!();
        println!("agent cursor overlay (serve only — needs the daemon UI runloop):");
        println!("  The overlay is ON by default: every MCP session automatically gets its own");
        println!(
            "  cursor (keyed by session id) that shows where the agent acts without moving the"
        );
        println!("  real pointer. It is removed when the session ends. A pure accessibility (AX)");
        println!(
            "  action snaps the cursor with a brief pulse on its first action instead of a long"
        );
        println!("  glide, so it can be easy to miss — do a pixel click or move_cursor first");
        println!("  for a visibly gliding demo. These flags tune the overlay on `serve`/`mcp`:");
        println!("  --no-overlay            Disable the cursor overlay entirely for this daemon.");
        println!("  --cursor-theme <id>     Select an installed theme (default: cua.default).");
        println!("  --cursor-reduced-motion <auto|on|off>");
        println!("                          Follow the OS setting, force stills, or allow motion.");
        println!(
            "  Set these on `qwen-cua-driver serve`; MCP and one-shot CLI processes are clients"
        );
        println!("  and do not own the daemon's overlay configuration or UI runloop.");
        println!();
        println!("cursor-theme options (trusted local workflow):");
        println!("  qwen-cua-driver cursor-theme validate <source.lottie>");
        println!("  qwen-cua-driver cursor-theme build <source.lottie> --output <theme.cua-theme>");
        println!("  qwen-cua-driver cursor-theme inspect <theme.cua-theme> [--json]");
        println!("  qwen-cua-driver cursor-theme preview <theme.cua-theme> --output <directory>");
        println!("  qwen-cua-driver cursor-theme install <theme.cua-theme>");
        println!("  qwen-cua-driver cursor-theme list [--json]");
        println!("  qwen-cua-driver cursor-theme uninstall <theme-id>");
        println!("                                  Theme installation is local-only and is never an agent tool.");
        println!();
        println!("manifest options:");
        println!("  qwen-cua-driver manifest             Emit a stable JSON description of this CLI's surface");
        println!("                                  (subcommands, args, MCP invocation, version). Read-only.");
        println!(
            "                                  Consumers (Hermes, Claude Code, …) read it to drop"
        );
        println!("                                  hardcoded launch argv like _CUA_DRIVER_ARGS = [\"mcp\"].");
        println!("    --pretty / -p                 Pretty-print the JSON.");
        println!();
        println!("doctor options:");
        println!("  --json                  Emit the probe report as JSON for scripting.");
        println!();
        println!("window preview options (macOS, enabled by default):");
        println!("  --no-pip                    Disable local live window previews.");
        println!("  --experimental-pip / --pip  Enable previews; retained compatibility aliases.");
        println!(
            "  --experimental-pip-geometry WxH[+X+Y]   Preview size and optional top-left origin."
        );
        println!(
            "                                          Maximum card size; defaults to 400x300, near the lower-right."
        );
        std::process::exit(0);
    }

    // Collect named flag values we care about.
    // 必要な名前付きフラグの値を集める。
    let screenshot_out_file = flag_value(&args, "--screenshot-out-file");
    let mcp_client = flag_value(&args, "--client");
    let socket = flag_value(&args, "--socket");
    let approval_session = flag_value(&args, "--session");
    let grants = flag_values(&args, "--grant");

    // `--embedded` / `--host-bundle-id` export to the environment rather
    // than threading through `Command`: all consumers read
    // `cua_driver_core::embedded_mode()` and children inherit the mode.
    // `--embedded` と `--host-bundle-id` は `Command` に通さず環境変数に書き出す。
    // 利用側はすべて `cua_driver_core::embedded_mode()` を読み、子プロセスもこのモードを引き継ぐ。
    if args.iter().any(|a| a == "--embedded") {
        std::env::set_var(cua_driver_core::EMBEDDED_ENV, "1");
    }
    if let Some(id) = flag_value(&args, "--host-bundle-id") {
        std::env::set_var(cua_driver_core::HOST_BUNDLE_ID_ENV, id);
    }
    // Internal host/daemon lifetime contract. The daemon reads from a
    // dedicated inherited stdin pipe and shuts down on EOF. The core helper
    // additionally requires embedded mode, so this can never reinterpret an
    // ordinary MCP proxy's JSON-RPC stdin.
    // ホスト（組み込み元）とデーモンの寿命を結び付ける内部的な取り決め。デーモンは引き継いだ専用の
    // 標準入力パイプを読み、EOF（ホスト側が閉じた/終了した）で終了する。core 側の処理は
    // embedded モードであることも条件にしているので、通常の MCP プロキシの JSON-RPC 用標準入力を
    // 誤ってこの用途と解釈することはない。
    if args.iter().any(|a| a == "--parent-liveness-stdio") {
        std::env::set_var(cua_driver_core::PARENT_LIVENESS_STDIN_ENV, "1");
    }

    // Strip cursor-overlay flags (and their values) to expose the subcommand.
    // サブコマンドを取り出すため、カーソルオーバーレイ用のフラグとその値を取り除く。
    let mut positionals: Vec<&str> = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if VALUE_FLAGS.contains(&a) {
            i += 2; // skip flag + value （フラグと値の両方を読み飛ばす）
        } else if a.starts_with('-') {
            i += 1; // skip bare flag （値を取らないフラグを読み飛ばす）
        } else {
            positionals.push(a);
            i += 1;
        }
    }

    // 【補足】MCP 起動（引数なし or `mcp`）に serve 専用の認可フラグが付いていたら、黙って無視せず
    // 終了コード 64（EX_USAGE: 使い方の誤り）で止める。理由は SERVE_ONLY_AUTHORIZATION_FLAGS の説明を参照。
    if matches!(positionals.first().copied(), None | Some("mcp")) {
        if let Some(flag) = serve_only_authorization_flag(&args) {
            eprintln!("qwen-cua-driver mcp does not accept {flag}; authorization flags belong to `qwen-cua-driver serve`.");
            eprintln!("For direct MCP, use CUA_DRIVER_PERMISSION_MODE and the related CUA_DRIVER_* environment variables.");
            eprintln!("Otherwise start a configured daemon and connect with `qwen-cua-driver mcp --socket <path>`." );
            process::exit(64);
        }
    }

    let claude_code_compat = args
        .iter()
        .any(|a| a == "--claude-code-computer-use-compat");

    let mut pos = positionals.into_iter();
    match pos.next() {
        None => {
            // Bare `qwen-cua-driver` defaults to MCP, which reads JSON-RPC from
            // stdin forever. From a terminal that looks like a hang. If
            // stdin is a TTY (i.e. interactive shell, no client piping
            // stdio), surface a hint and exit. Piped / redirected stdin —
            // the normal MCP client case — falls through to MCP mode.
            // Explicit `qwen-cua-driver mcp` bypasses the check entirely.
            // 引数なしの qwen-cua-driver は既定で MCP に入り、標準入力から JSON-RPC を待ち続ける。
            // 端末では応答が止まったように見えるので、標準入力が TTY の場合、つまりクライアントが
            // パイプで接続していない対話シェルの場合は、案内を出して終了する。
            // 通常の MCP クライアントのように標準入力がパイプやリダイレクトなら MCP モードに進む。
            // mcp を明示した場合はこの判定自体を省く。
            use std::io::IsTerminal as _;
            if std::io::stdin().is_terminal() {
                eprintln!(
                    "qwen-cua-driver: bare invocation defaults to the MCP server, which reads"
                );
                eprintln!("JSON-RPC from stdin. From a terminal that looks like a hang.");
                eprintln!();
                eprintln!("You probably meant one of:");
                eprintln!(
                    "  qwen-cua-driver list-tools                           # available tools"
                );
                eprintln!(
                    "  qwen-cua-driver status                               # check the daemon"
                );
                eprintln!("  qwen-cua-driver mcp-config --client claude-code # wire into a client");
                eprintln!(
                    "  qwen-cua-driver --help                               # everything else"
                );
                eprintln!();
                eprintln!("To run the MCP server explicitly (and pipe JSON-RPC by hand):");
                eprintln!("  qwen-cua-driver mcp");
                std::process::exit(0);
            }
            Command::Mcp {
                socket: socket.clone(),
                direct: args.iter().any(|a| a == "--direct"),
                claude_code_compat,
                grants: grants.clone(),
            }
        }
        Some("mcp") => Command::Mcp {
            socket: socket.clone(),
            direct: args.iter().any(|a| a == "--direct"),
            claude_code_compat,
            grants: grants.clone(),
        },
        Some("list-tools") => Command::ListTools,
        Some("mcp-config") => Command::McpConfig { client: mcp_client },
        Some("serve") => Command::Serve {
            socket,
            permission_mode: flag_value(&args, "--permission-mode"),
            dangerously_bypass_approvals: args
                .iter()
                .any(|a| a == "--dangerously-bypass-approvals"),
            capability_manifest: aliased_flag_value(
                &args,
                "--capability-manifest",
                "--session-policy",
            ),
            approve_capability_manifest: args
                .iter()
                .any(|a| a == "--approve-capability-manifest" || a == "--approve-session-policy"),
            // Bare flag — present anywhere on argv counts as "skip the gate".
            // 値を取らないフラグで、argv のどこにあっても「ゲートを省略する」とみなす。
            no_permissions_gate: args.iter().any(|a| a == "--no-permissions-gate"),
            claude_code_compat,
            grants,
        },
        Some("stop") => Command::Stop { socket },
        Some("revoke") => {
            // 【補足】`all == approval_session.is_some()` は「両方指定」か「両方未指定」のときに真になる。
            // --session と --all のちょうど片方だけを要求するための排他チェック。
            let all = args.iter().any(|a| a == "--all");
            if all == approval_session.is_some() {
                eprintln!("revoke requires exactly one of --session <id> or --all");
                process::exit(64);
            }
            Command::Revoke {
                socket,
                session: approval_session,
                all,
            }
        }
        Some("status") => Command::Status { socket },
        Some("sessions") => {
            let subcommand = pos.next().unwrap_or("list");
            if subcommand != "list" {
                eprintln!("Unknown sessions subcommand '{subcommand}'. Valid: list");
                process::exit(64);
            }
            Command::Sessions {
                json: args.iter().any(|arg| arg == "--json"),
                socket,
            }
        }
        Some("recording") => {
            let subcommand = pos.next().unwrap_or("status").to_string();
            let rest: Vec<String> = pos.map(str::to_owned).collect();
            Command::Recording {
                subcommand,
                args: rest,
                socket,
            }
        }
        Some("dump-docs") => {
            let pretty = args.iter().any(|a| a == "--pretty" || a == "-p");
            let doc_type = flag_value(&args, "--type").unwrap_or_else(|| "all".to_owned());
            Command::DumpDocs { pretty, doc_type }
        }
        Some("manifest") => {
            // Default to compact output to match other JSON-emitting commands
            // (`check-update --json`, `doctor --json`); `--pretty` is opt-in for
            // shell-debug use.
            // JSON を出す他のコマンドとそろえ、既定では詰めた形式で出力する。
            // シェルでデバッグする場合は --pretty を指定すると整形できる。
            let pretty = args.iter().any(|a| a == "--pretty" || a == "-p");
            Command::Manifest { pretty }
        }
        Some("update") => {
            let apply = args.iter().any(|a| a == "--apply");
            let json = args.iter().any(|a| a == "--json");
            Command::Update { apply, json }
        }
        Some("check-update") => {
            let json = args.iter().any(|a| a == "--json");
            let no_cache = args.iter().any(|a| a == "--no-cache");
            Command::CheckUpdate { json, no_cache }
        }
        Some("channel") => {
            let subcommand = pos.next().unwrap_or("status").to_owned();
            let value = pos.next().map(str::to_owned);
            if !matches!(subcommand.as_str(), "status" | "set") {
                eprintln!("Unknown channel subcommand '{subcommand}'. Valid: status, set");
                process::exit(64);
            }
            if subcommand == "set" && value.is_none() {
                eprintln!("Usage: qwen-cua-driver channel set <stable|nightly>");
                process::exit(64);
            }
            Command::Channel {
                subcommand,
                value,
                json: args.iter().any(|arg| arg == "--json"),
            }
        }
        Some("doctor") => {
            // `--json` switches to machine-readable output for scripting.
            // Bare flag — no value, position-independent.
            // --json はスクリプトで読める形式に出力を切り替える。
            // 値を取らないフラグで、引数のどの位置にあってもよい。
            let json = args.iter().any(|a| a == "--json");
            Command::Doctor { json }
        }
        Some("diagnose") => Command::Diagnose,
        Some("permissions") => {
            let subcommand = pos.next().unwrap_or("status").to_string();
            let json = args.iter().any(|a| a == "--json");
            Command::Permissions { subcommand, json }
        }
        Some("config") => {
            let subcommand = pos.next().map(str::to_owned);
            let key = pos.next().map(str::to_owned);
            let value = pos.next().map(str::to_owned);
            Command::Config {
                subcommand,
                key,
                value,
                socket,
            }
        }
        Some("describe") => {
            let name = pos.next().unwrap_or("").to_string();
            Command::Describe(name)
        }
        Some("call") => {
            let tool = pos.next().unwrap_or("").to_string();
            // Differentiate "no positional arg" (fall back to stdin) from
            // "positional arg given but didn't parse as JSON" (surface the
            // error instead of silently falling back to stdin and letting
            // the tool's required-field validator emit a misleading
            // "missing field X" later). See #1637.
            //
            // The common cause of an unparseable positional arg is
            // PowerShell 5.1's native-command-arg quote-stripping on
            // multi-field JSON — `'{"a":1,"b":2}'` arrives as `{a:1,b:2}`
            // which serde_json rejects. The error message points users at
            // the stdin-pipe workaround.
            // 位置引数を省略した場合と、指定した位置引数を JSON として解析できなかった場合を区別する。
            // 前者では標準入力を使い、後者では解析エラーを表示する。
            // 後者でも黙って標準入力に切り替えると、後で必須フィールドの
            // 検証が通らず、原因とは違うフィールド不足のメッセージが出る。
            // #1637 を参照。
            //
            // 位置引数を解析できないよくある原因は、複数フィールドを持つ JSON を
            // PowerShell 5.1 からネイティブコマンドに渡すと引用符が取り除かれること。
            // キーが引用符なしで届くと serde_json は受け付けない。
            // エラーメッセージでは、標準入力のパイプで渡す方法を案内する。
            let json_args = match pos.next() {
                Some(s) => match serde_json::from_str(s) {
                    Ok(v) => Some(v),
                    Err(e) => {
                        eprintln!(
                            "error: positional JSON arg to 'qwen-cua-driver call' did not parse: {e}"
                        );
                        eprintln!("       received: {s}");
                        eprintln!();
                        eprintln!("hint: PowerShell 5.1 strips quotes around JSON field names in");
                        eprintln!("      multi-field args. Pipe the JSON via stdin instead:");
                        eprintln!(
                            "        '{{\"pid\":1234,\"window_id\":5678}}' | qwen-cua-driver call {}",
                            tool
                        );
                        eprintln!();
                        eprintln!("      Or use PowerShell 7+ (pwsh) which preserves the quotes.");
                        process::exit(2);
                    }
                },
                None => read_stdin_json(),
            };
            Command::Call {
                tool,
                json_args,
                screenshot_out_file,
                socket: socket.clone(),
            }
        }
        Some("telemetry") => match pos.next() {
            Some("install-event") => Command::Telemetry(TelemetryCommand::InstallEvent),
            Some("enable") => Command::Telemetry(TelemetryCommand::Enable),
            Some("disable") => Command::Telemetry(TelemetryCommand::Disable),
            Some("status") => Command::Telemetry(TelemetryCommand::Status {
                json: args.iter().any(|arg| arg == "--json"),
            }),
            Some("reset-id") => Command::Telemetry(TelemetryCommand::ResetId),
            Some("inspect") => {
                let event = pos.next().unwrap_or("").to_owned();
                if event.is_empty() {
                    eprintln!("Usage: qwen-cua-driver telemetry inspect <event> --json");
                    process::exit(64);
                }
                Command::Telemetry(TelemetryCommand::Inspect { event })
            }
            _ => {
                eprintln!("Usage: qwen-cua-driver telemetry {{enable|disable|status [--json]|reset-id|inspect <event> --json}}");
                process::exit(64);
            }
        },
        Some("autostart") => {
            // No `qwen-cua-driver autostart` (no subcommand) shortcut today —
            // every operation is destructive enough that we want the
            // user to be explicit about which one.
            // 現時点では、autostart の後に操作名を省略する呼び方は用意していない。
            // いずれも状態の変更を伴うため、ユーザーにどの操作を行うか明示してもらう。
            let subcommand = pos.next().unwrap_or("").to_string();
            if subcommand.is_empty() {
                eprintln!("Usage: qwen-cua-driver autostart {{enable|disable|status|kick}}");
                process::exit(64);
            }
            Command::Autostart { subcommand }
        }
        Some("skills") => {
            // Skills subcommand. Default is `status` so plain `qwen-cua-driver
            // skills` is a read-only probe — won't ever modify user state.
            // skills サブコマンドの既定は status。
            // 引数なしの qwen-cua-driver skills は状態の読み取りだけを行い、ユーザーの状態を変えない。
            let subcommand = pos.next().unwrap_or("status").to_string();
            // Pass through any other flags / args after the subcommand for
            // the verb's own parsing (e.g. `--force`, `--from main`,
            // `--agent claude-code`, `--local`, `--all`). Collect from `pos`
            // and dotted long-form flags from the raw args too.
            // サブコマンドの後にある残りのフラグや引数はそのまま渡し、各操作側で解析する。
            // たとえば --force、--from main、--agent claude-code、--local、--all がある。
            // pos から集めるほか、元の引数にあるドット付きの長い形式のフラグも取り込む。
            let mut flags: Vec<String> = pos.map(str::to_owned).collect();
            for a in &args {
                if a.starts_with("--") && !flags.contains(a) {
                    flags.push(a.clone());
                }
            }
            Command::Skills { subcommand, flags }
        }
        Some("cursor-theme") => {
            // 【補足】cursor-theme は独自の引数体系（--output など）を持つ別実行ファイルに処理を任せるため、
            // フラグを除いた位置引数ではなく、元の argv の "cursor-theme" より後ろを丸ごと渡す。
            let index = args
                .iter()
                .position(|value| value == "cursor-theme")
                .expect("cursor-theme positional is present");
            Command::CursorTheme {
                args: args[index + 1..].to_vec(),
            }
        }
        Some(first) => {
            // Implicit call: unrecognised first positional → treat as tool name.
            // Same parse-error handling as the explicit `call` branch above. See #1637.
            // 最初の位置引数が既知のコマンドでなければツール名として扱い、暗黙に呼び出す。
            // 解析エラーは上の明示的な call と同じ扱いにする。
            // #1637 を参照。
            let tool = first.to_string();
            let json_args = match pos.next() {
                Some(s) => match serde_json::from_str(s) {
                    Ok(v) => Some(v),
                    Err(e) => {
                        eprintln!(
                            "error: positional JSON arg to 'qwen-cua-driver {tool}' did not parse: {e}"
                        );
                        eprintln!("       received: {s}");
                        eprintln!();
                        eprintln!("hint: PowerShell 5.1 strips quotes around JSON field names in");
                        eprintln!("      multi-field args. Pipe the JSON via stdin instead:");
                        eprintln!(
                            "        '{{\"pid\":1234,\"window_id\":5678}}' | qwen-cua-driver {}",
                            tool
                        );
                        eprintln!();
                        eprintln!("      Or use PowerShell 7+ (pwsh) which preserves the quotes.");
                        process::exit(2);
                    }
                },
                None => read_stdin_json(),
            };
            Command::Call {
                tool,
                json_args,
                screenshot_out_file,
                socket: socket.clone(),
            }
        }
    }
}

/// Return the value of `--flag value` from argv, or `None`.
/// （argv から `--flag value` の値を返す。無ければ `None`。同じフラグが複数あれば最初の値）
fn flag_value(args: &[String], flag: &str) -> Option<String> {
    let mut it = args.iter();
    while let Some(a) = it.next() {
        if a == flag {
            return it.next().cloned();
        }
        // Also handle --flag=value form.
        // --flag=value 形式にも対応する。
        if let Some(rest) = a.strip_prefix(flag) {
            if let Some(val) = rest.strip_prefix('=') {
                return Some(val.to_owned());
            }
        }
    }
    None
}

// 【補足】新名フラグ（preferred）と非推奨の旧名フラグ（deprecated）の両方を受け付ける。
// 両方が異なる値で指定されたら曖昧なので終了コード 64 で止め、それ以外は新名を優先して返す。
// 例: --capability-manifest と旧名 --session-policy。
fn aliased_flag_value(args: &[String], preferred: &str, deprecated: &str) -> Option<String> {
    let preferred_value = flag_value(args, preferred);
    let deprecated_value = flag_value(args, deprecated);
    if preferred_value.is_some()
        && deprecated_value.is_some()
        && preferred_value != deprecated_value
    {
        eprintln!("{preferred} conflicts with deprecated {deprecated}");
        process::exit(64);
    }
    preferred_value.or(deprecated_value)
}

/// Return every value of a repeatable `--flag value` or `--flag=value`.
/// （複数回指定できる `--flag value` / `--flag=value` の値をすべて返す。`--grant` で使う）
fn flag_values(args: &[String], flag: &str) -> Vec<String> {
    let mut values = Vec::new();
    let mut index = 0;
    while index < args.len() {
        let argument = &args[index];
        if argument == flag {
            if let Some(value) = args.get(index + 1) {
                values.push(value.clone());
            }
            index += 2;
            continue;
        }
        if let Some(value) = argument
            .strip_prefix(flag)
            .and_then(|rest| rest.strip_prefix('='))
        {
            values.push(value.to_owned());
        }
        index += 1;
    }
    values
}

/// Print all tools in the registry, one per line: `name: first sentence`.
/// （登録済みの全ツールを 1 行 1 件、`名前: 説明の最初の 1 文` の形式で表示する）
///
/// 【補足】`tools_list` は MCP の tools/list 応答と同じ形の JSON（`{"tools":[{name, description, ...}]}`）。
/// main.rs の `Command::ListTools` 分岐から呼ばれる。
pub fn run_list_tools(tools_list: &serde_json::Value) {
    // Sort alphabetically by name to match Swift's
    // `ListToolsCommand.run()` `tools.sorted(by: { $0.name < $1.name })`.
    // Swift の ListToolsCommand.run() と同じ順序になるよう、ツール名のアルファベット順に並べる。
    let mut entries = tools_list
        .get("tools")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .collect::<Vec<_>>();
    entries.sort_by_key(|tool| tool.get("name").and_then(serde_json::Value::as_str));
    for tool in entries {
        let Some(name) = tool.get("name").and_then(serde_json::Value::as_str) else {
            continue;
        };
        let description = tool
            .get("description")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("");
        let summary = first_sentence(description);
        if summary.is_empty() {
            println!("{name}");
        } else {
            println!("{name}: {summary}");
        }
    }
}

/// Print a tool's full description and JSON input schema.
/// Exits 64 (EX_USAGE) if the tool is unknown.
/// （ツールの説明全文と JSON 入力スキーマを表示する。未知のツールなら利用可能な一覧を出して
/// 終了コード 64（EX_USAGE）で終了する）
pub fn run_describe(tools_list: &serde_json::Value, name: &str) {
    let tools = tools_list
        .get("tools")
        .and_then(serde_json::Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    match tools
        .iter()
        .find(|tool| tool.get("name").and_then(serde_json::Value::as_str) == Some(name))
    {
        None => {
            eprintln!("Unknown tool: {name}");
            eprintln!("Available tools:");
            // Sort alphabetically to match Swift's `printUnknownTool`
            // (`registry.allTools.map(\.name).sorted()`).
            // Swift の printUnknownTool に合わせ、ツール名のアルファベット順に並べる。
            let mut names = tools
                .iter()
                .filter_map(|tool| tool.get("name").and_then(serde_json::Value::as_str))
                .collect::<Vec<_>>();
            names.sort();
            for n in names {
                eprintln!("  {n}");
            }
            process::exit(64);
        }
        Some(tool) => {
            let description = tool
                .get("description")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            println!("name: {name}");
            if !description.is_empty() {
                print!("\ndescription:\n{description}");
                if !description.ends_with('\n') {
                    println!();
                }
            }
            print!("\ninput_schema:\n");
            let input_schema = tool
                .get("inputSchema")
                .cloned()
                .unwrap_or_else(|| serde_json::json!({"type": "object"}));
            let pretty = serde_json::to_string_pretty(&input_schema)
                .unwrap_or_else(|_| input_schema.to_string());
            println!("{pretty}");
        }
    }
}

/// Launch the release or local app through LaunchServices so the daemon uses
/// the matching TCC identity and namespace.
/// the daemon under `LaunchServices` (so it inherits the bundle's
/// TCC attribution), then poll the socket for up to `timeout_secs`
/// seconds. Returns Err with a diagnostic message if `open` failed
/// or the daemon never came up.
///
/// Mirror of Swift `MCPCommand.launchDaemonViaOpen` +
/// `waitForDaemon`. Split into one Rust function because we don't
/// need the post-launch probe separation Swift has.
///
/// 日本語
/// リリース版またはローカル版のアプリを LaunchServices 経由で起動し、デーモンが対応する
/// TCC の識別情報と名前空間を使うようにする。デーモンを `LaunchServices` の下で起動し
/// （アプリバンドルの TCC 帰属を引き継ぐため）、その後最大 `timeout_secs` 秒ソケットを
/// ポーリングする。`open` が失敗した場合やデーモンが立ち上がらなかった場合は、診断メッセージ付きの
/// Err を返す。
///
/// Swift の `MCPCommand.launchDaemonViaOpen` + `waitForDaemon` に相当する。Swift のように
/// 起動後の確認処理を分ける必要がないので、Rust では 1 つの関数にまとめている。
///
/// 【注意: 実装との差異】この説明は内容から見て下の `launch_daemon_and_wait()` のためのもので、
/// 直後の `LaunchDaemonErrorKind` の説明ではない（位置がずれている）。また 2 文目の冒頭は
/// 文が途中から始まっており、編集の名残と思われる。
#[cfg(target_os = "macos")]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LaunchDaemonErrorKind {
    Failed,
    Timeout,
}

#[cfg(target_os = "macos")]
#[derive(Debug)]
pub struct LaunchDaemonError {
    pub kind: LaunchDaemonErrorKind,
    message: String,
}

#[cfg(target_os = "macos")]
impl std::fmt::Display for LaunchDaemonError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

#[cfg(target_os = "macos")]
impl std::error::Error for LaunchDaemonError {}

// 【補足】自プロセスの argv から、ネイティブ UI（カーソルオーバーレイ、PiP プレビュー）に関わる
// フラグだけを抜き出す。launch_daemon_and_wait() が `open ... --args serve` に付け足し、
// MCP 側で指定した UI 設定を自動起動するデーモンへ引き継ぐために使う。
// `#[cfg(any(target_os = "macos", test))]` は「macOS 向けビルドかテスト時だけコンパイルする」という条件付きコンパイル。
#[cfg(any(target_os = "macos", test))]
fn native_ui_args(args: impl Iterator<Item = String>) -> Vec<String> {
    let mut args = args;
    let mut forwarded = Vec::new();
    while let Some(argument) = args.next() {
        match argument.as_str() {
            "--no-overlay" | "--no-pip" | "--experimental-pip" | "--pip" => {
                forwarded.push(argument)
            }
            "--experimental-pip-geometry" => {
                forwarded.push(argument);
                if let Some(value) = args.next() {
                    forwarded.push(value);
                }
            }
            _ => {}
        }
    }
    forwarded
}

#[cfg(target_os = "macos")]
pub fn launch_daemon_and_wait(
    socket_path: &str,
    timeout_secs: u64,
    claude_code_compat: bool,
    grants: &[String],
) -> Result<(), LaunchDaemonError> {
    use std::process::{Command as Cmd, Stdio};
    use std::time::{Duration, Instant};

    // Forward `--socket <path>` to the relaunched daemon when the caller
    // passed a non-default socket via `qwen-cua-driver mcp --socket /path`.
    // Without this the daemon would listen on `default_socket_path()`,
    // and the proxy would block forever waiting for a daemon on the
    // user-supplied path that never comes up. Only added when the path
    // actually differs from the default, so the common case keeps the
    // shorter `open` argv (and matches Swift's invocation byte-for-byte).
    // 呼び出し元が `qwen-cua-driver mcp --socket /path` で既定以外のソケットを指定した場合は、
    // 起動し直すデーモンにも `--socket <path>` を渡す。これがないとデーモンは
    // `default_socket_path()` で待ち受け、プロキシはユーザー指定のパスに現れないデーモンを
    // 永遠に待ち続けてしまう。既定と異なる場合だけ追加するので、通常は `open` の引数が短いまま
    // （Swift 版の呼び出しとバイト単位で一致する）。
    let pass_socket = socket_path != crate::serve::default_socket_path();
    let app_name = crate::bundle::app_name();
    let app_path = crate::bundle::app_bundle_path();
    let mut open_args: Vec<&str> = vec!["-n", "-g", "-a", app_name, "--args", "serve"];
    if pass_socket {
        open_args.push("--socket");
        open_args.push(socket_path);
    }
    // Thread the Claude-Code compat flag through to the daemon. Without this
    // the proxy-spawned daemon always called build_macos_registry() (compat
    // hardcoded false), so `qwen-cua-driver mcp --claude-code-computer-use-compat`
    // SILENTLY DROPPED the flag on the proxy path — the path users actually
    // run on an installed bundle. Today this is latent: the compat screenshot
    // tool was removed in #1692, so `register_all(compat)` ignores the flag and
    // the served surface is identical either way. But the flag was being lost
    // before reaching the daemon at all, so the moment any compat-gated tool is
    // re-introduced the proxy path would not honour it. This makes the flag
    // travel end-to-end. Only honoured on a freshly-launched daemon — a
    // pre-existing daemon keeps whatever surface it launched with.
    // Claude Code 互換フラグをデーモンまで通す。以前はこれがなく、プロキシが起動したデーモンは
    // 常に build_macos_registry() を（compat=false 固定で）呼んでいたため、
    // `qwen-cua-driver mcp --claude-code-computer-use-compat` のフラグはプロキシ経路
    // （インストール済みバンドルで実際に使われる経路）で黙って失われていた。現状は表に出ない問題で、
    // 互換版 screenshot ツールは #1692 で削除済みのため `register_all(compat)` はフラグを無視し、
    // どちらでも提供されるツール群は同じ。ただしフラグがデーモンに届いていなかったので、互換モード
    // 限定のツールが再導入されるとプロキシ経路では反映されない。この処理でフラグが端から端まで
    // 届くようにする。反映されるのは新しく起動したデーモンだけで、既存のデーモンは起動時の構成のまま。
    if claude_code_compat {
        open_args.push("--claude-code-computer-use-compat");
    }
    let ui_flags = native_ui_args(std::env::args());
    for flag in &ui_flags {
        open_args.push(flag.as_str());
    }
    for grant in grants {
        open_args.push("--grant");
        open_args.push(grant.as_str());
    }

    let status = Cmd::new("/usr/bin/open")
        // `-n` forces a new instance: QwenCuaDriver.app might already be
        // running from a previous MCP session, and without `-n`, `open
        // -a` would re-use it and drop our `--args serve`, leaving no
        // daemon up. `-g` keeps the new instance backgrounded —
        // LSUIElement=true in Info.plist already does this but the
        // flag makes it explicit and matches Swift's invocation.
        // `-n` は新しいインスタンスを強制する。前回の MCP セッションから QwenCuaDriver.app が
        // 動いている可能性があり、`-n` がないと `open -a` は既存のものを再利用して `--args serve` を
        // 捨ててしまい、デーモンが起動しない。`-g` は新しいインスタンスをバックグラウンドのままにする。
        // Info.plist の LSUIElement=true で既にそうなるが、フラグで明示し Swift 版の呼び出しとそろえる。
        .args(&open_args)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();

    let status = status.map_err(|error| LaunchDaemonError {
        kind: LaunchDaemonErrorKind::Failed,
        message: format!("failed to exec `/usr/bin/open`: {error}"),
    })?;

    if !status.success() {
        return Err(LaunchDaemonError {
            kind: LaunchDaemonErrorKind::Failed,
            message: format!(
                "`open -n -g -a {app_name} --args serve{}` exited {:?}. \
             Check that `{app_path}` is installed.",
                if pass_socket {
                    format!(" --socket {socket_path}")
                } else {
                    String::new()
                },
                status.code()
            ),
        });
    }

    // Poll the UDS until the daemon answers a probe or we time out.
    // 100ms tick matches Swift's `usleep(100_000)`.
    // デーモンが確認要求に応答するか、タイムアウトするまで UDS（Unix ドメインソケット）をポーリングする。
    // 100ms 間隔は Swift 版の `usleep(100_000)` と同じ。
    let deadline = Instant::now() + Duration::from_secs(timeout_secs);
    while Instant::now() < deadline {
        if crate::serve::is_daemon_listening(socket_path) {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(100));
    }

    Err(LaunchDaemonError {
        kind: LaunchDaemonErrorKind::Timeout,
        message: format!(
            "daemon did not appear on {socket_path} within {timeout_secs}s. If this \
         is the first launch, grant Accessibility + Screen Recording to \
         {app_name}.app in System Settings and retry."
        ),
    })
}

/// Run the MCP proxy path: ensure a daemon is up (spawning via
/// `open` if needed), then `crate::proxy::run_proxy` against its
/// socket. Builds its own tokio runtime — same shape as the other
/// `run_*` helpers in this file that own their event loop.
///
/// 日本語
/// MCP をプロキシ経由で動かす。デーモンが起動していることを確認し（必要なら `open` で起動）、
/// そのソケットに対して `crate::proxy::run_proxy` を実行する。このファイルの他の `run_*` と同様、
/// 自前の tokio ランタイム（非同期処理の実行基盤）を作る。
///
/// 【注意: 実装との差異】この説明は下の `run_mcp_via_daemon_proxy()` のためのもので、直後の
/// `McpDaemonStartup`（デーモン起動結果の分類。テレメトリ用）の説明ではない。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(dead_code)] // Some outcomes are platform-specific. （プラットフォーム固有の結果もある）
pub enum McpDaemonStartup {
    AlreadyRunning,
    Launched,
    LaunchFailed,
    LaunchTimeout,
    Unreachable,
    UnsupportedRelaunch,
}

impl McpDaemonStartup {
    pub const fn telemetry_value(self) -> &'static str {
        match self {
            Self::AlreadyRunning => "already_running",
            Self::Launched => "launched",
            Self::LaunchFailed => "launch_failed",
            Self::LaunchTimeout => "launch_timeout",
            Self::Unreachable => "unreachable",
            Self::UnsupportedRelaunch => "unsupported_relaunch",
        }
    }
}

// 【補足】main.rs の `Command::Mcp` 分岐から呼ばれる（macOS 既定、または --socket 指定時）。
// `on_startup` はデーモンの起動結果を一度だけ受け取るコールバック（Java の Consumer に近い）で、
// 第 2 引数は「プロキシに進めたか」。`Option` に入れて `take()` することで、どの経路でも
// 最大 1 回しか呼ばれないことを型で保証している（FnOnce は 1 回しか呼べないクロージャ型）。
// 処理の流れ:
// 1. 既にデーモンが待ち受けていれば、それに接続する（ただし --grant は新規起動時にしか効かないのでエラー）。
// 2. 待ち受けていなければ、embedded モードではエラー（ホストの TCC 識別を奪わないため）。
// 3. macOS なら launch_daemon_and_wait() でアプリ経由のデーモンを起動、他 OS ではエラーで案内を出す。
// 4. tokio ランタイム上で proxy::run_proxy() を動かし、stdio の MCP をソケットへ中継する。
pub fn run_mcp_via_daemon_proxy<F>(
    socket: Option<String>,
    claude_code_compat: bool,
    grants: &[String],
    on_startup: F,
) -> anyhow::Result<()>
where
    F: FnOnce(McpDaemonStartup, bool),
{
    let mut on_startup = Some(on_startup);
    // The UIAccess helper is a daemon-internal privilege boundary. Public MCP
    // clients always enter through the canonical service authorization path;
    // they must never select the helper merely because its pipe exists.
    // UIAccess ヘルパー（Windows の UI 操作用の特権プロセス）は、デーモン内部の権限境界である。
    // 公開の MCP クライアントは常に正規のサービス認可経路から入り、パイプが存在するというだけで
    // ヘルパーを選んではならない（だから既定のソケットパスだけを使う）。
    let socket_path = socket.unwrap_or_else(crate::serve::default_socket_path);

    let already_running = crate::serve::is_daemon_listening(&socket_path);
    if already_running && !grants.is_empty() {
        if let Some(on_startup) = on_startup.take() {
            on_startup(McpDaemonStartup::AlreadyRunning, false);
        }
        anyhow::bail!(
            "--grant configures a newly launched runtime and cannot modify the daemon already listening on {socket_path}; restart it with the same --grant option"
        );
    }
    let mut daemon = McpDaemonStartup::AlreadyRunning;
    if !already_running {
        // Never replace an embedded host's TCC identity by launching the
        // standalone QwenCuaDriver.app daemon.
        // 単体の QwenCuaDriver.app デーモンを起動して、組み込み元ホストの TCC 識別を置き換えることは決してしない。
        if cua_driver_core::embedded_mode() {
            if let Some(on_startup) = on_startup.take() {
                on_startup(McpDaemonStartup::Unreachable, false);
            }
            anyhow::bail!(
                "no Qwen Cua Driver daemon listening on {socket_path}. Start one with \
                 `qwen-cua-driver serve --socket {socket_path}` and retry. Embedded hosts \
                 must spawn `qwen-cua-driver serve --embedded` before starting the MCP proxy."
            );
        }
        #[cfg(target_os = "macos")]
        {
            let app_name = crate::bundle::app_name();
            let socket_suffix = if socket_path != crate::serve::default_socket_path() {
                format!(" --socket {socket_path}")
            } else {
                String::new()
            };
            eprintln!(
                "{}: mcp launched without {app_name}.app's TCC grants; \
                 auto-launching the daemon via `open -n -g -a {app_name} --args serve{socket_suffix}` \
                 and proxying MCP requests through it.",
                crate::bundle::cli_name()
            );
            if let Err(error) = launch_daemon_and_wait(&socket_path, 10, claude_code_compat, grants)
            {
                if let Some(on_startup) = on_startup.take() {
                    on_startup(
                        if error.kind == LaunchDaemonErrorKind::Timeout {
                            McpDaemonStartup::LaunchTimeout
                        } else {
                            McpDaemonStartup::LaunchFailed
                        },
                        false,
                    );
                }
                return Err(error.into());
            }
            daemon = McpDaemonStartup::Launched;
        }
        #[cfg(not(target_os = "macos"))]
        let _ = claude_code_compat;
        // On Linux / Windows there's no equivalent `open -a QwenCuaDriver`
        // mechanism to spawn a daemon attributed to the user's
        // interactive session. The caller is expected to have one running
        // already (e.g. via `qwen-cua-driver autostart enable && kick` on Windows).
        // Linux / Windows には、ユーザーの対話セッションに帰属するデーモンを起動する
        // `open -a QwenCuaDriver` に相当する仕組みがない。呼び出し側で事前にデーモンを動かしておく
        // 前提である（例: Windows なら `qwen-cua-driver autostart enable && kick`）。
        #[cfg(not(target_os = "macos"))]
        {
            if let Some(on_startup) = on_startup.take() {
                on_startup(McpDaemonStartup::UnsupportedRelaunch, false);
            }
            anyhow::bail!(
                "no Qwen Cua Driver daemon listening on {socket_path}. Start one in \
                 your interactive session — on Windows run \
                 `qwen-cua-driver autostart enable && qwen-cua-driver autostart kick`; \
                 on Linux run `qwen-cua-driver serve &` in the user's session. \
                 Then re-run `qwen-cua-driver mcp`."
            );
        }
    }

    if let Some(on_startup) = on_startup.take() {
        on_startup(daemon, true);
    }

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    rt.block_on(crate::proxy::run_proxy(socket_path))
}

/// Emit a stable, machine-readable JSON description of the qwen-cua-driver CLI
/// surface — subcommands, their args, the canonical MCP invocation, version.
///
/// The shape is purely additive — `schema_version` is bumped on breaking
/// changes; new fields appear without a bump. Designed so downstream
/// consumers (Hermes, Claude Code, future SDKs) can drop their hardcoded
/// `_CUA_DRIVER_ARGS = ["mcp"]` and read the canonical invocation from the
/// binary itself.
///
/// Mirrors the read-only inspection shape of `dump-docs` and `mcp-config`.
///
/// 日本語
/// qwen-cua-driver CLI の外部仕様（サブコマンド、その引数、正式な MCP 起動方法、バージョン）を、
/// 安定した機械可読の JSON で出力する。
///
/// 形式は追加のみで変化し、互換性を壊す変更のときだけ `schema_version` を上げる。新しい
/// フィールドは番号を上げずに追加される。下流の利用者（Hermes、Claude Code、今後の SDK）が
/// ハードコードした `_CUA_DRIVER_ARGS = ["mcp"]` をやめ、正式な起動方法をバイナリ自身から
/// 読めるようにするためのもの。
///
/// `dump-docs` や `mcp-config` と同じく、読み取り専用の確認用コマンドの形をとる。
pub fn run_manifest(pretty: bool) {
    let manifest = build_manifest();
    let out = if pretty {
        serde_json::to_string_pretty(&manifest).unwrap_or_else(|_| manifest.to_string())
    } else {
        manifest.to_string()
    };
    println!("{out}");
}

/// Build the JSON manifest document. Pure function — surfaced separately
/// from `run_manifest` so tests can introspect the shape without going
/// through stdout.
/// （マニフェストの JSON 文書を組み立てる。副作用のない純粋関数で、テストが標準出力を経由せずに
/// 形を検査できるよう `run_manifest` から分けてある）
pub fn build_manifest() -> serde_json::Value {
    // Resolve the binary path the way `run_mcp_config` already does so the
    // emitted `mcp_invocation.command` is the actually-runnable path, not
    // a bare "qwen-cua-driver" the caller has to resolve.
    // run_mcp_config と同じ方法でバイナリのパスを解決する。
    // 出力する mcp_invocation.command に、呼び出し元で検索する必要の
    // ある実行ファイル名だけでなく、そのまま実行できるパスを設定するため。
    let binary = std::env::current_exe()
        .ok()
        .and_then(|p| p.to_str().map(str::to_owned))
        .unwrap_or_else(|| crate::bundle::cli_name().to_owned());

    serde_json::json!({
        // `schema_version` is bumped only on a breaking change to the
        // manifest shape itself. Additive field changes don't bump it.
        // Consumers branch on this when reading the document.
        // schema_version を上げるのはマニフェストの構造自体に互換性を壊す変更がある場合だけ。
        // フィールドの追加では上げない。
        // 利用側は文書を読むとき、この値で処理を切り替える。
        "schema_version": "1",
        "binary_version": env!("CARGO_PKG_VERSION"),
        "binary_path": binary,
        "mcp_invocation": {
            "command": binary,
            "args": ["mcp"]
        },
        // Subcommand catalog — keep in sync with `parse_command` above.
        // `args` is a hint shape for consumers; the canonical source is
        // `--help` text. Each entry follows the same JSON shape so the
        // consumer can render uniformly.
        // サブコマンドの一覧は上の parse_command と一致させる。
        // args は利用側のための目安で、正式な引数の説明は --help の文面。
        // どの項目も同じ JSON 形式にし、利用側が一様に表示できるようにする。
        "subcommands": [
            { "name": "mcp",
              "description": "Run the MCP stdio server: direct runtime on Windows/Linux, app-daemon proxy on macOS, or explicit service with --socket.",
              "args": [
                  { "name": "--socket", "type": "string", "description": "Select an explicit daemon socket or named-pipe endpoint." },
                  { "name": "--direct", "type": "flag", "description": "Own the runtime in the MCP process; on macOS this explicitly accepts host TCC attribution. Mutually exclusive with --socket." },
                  { "name": "--claude-code-computer-use-compat", "type": "flag", "description": "Select the Claude Code computer-use compat tool surface." },
                  { "name": "--embedded", "type": "flag", "description": "Declare embedding-host mode. Without --direct, requires the host's private service through --socket instead of auto-launching the standalone app." },
                  { "name": "--host-bundle-id", "type": "string", "description": "Advisory host bundle id label echoed in check_permissions output." },
                  { "name": "--grant", "type": "repeatable-string", "description": "Pre-authorize a residual standard-mode boundary for a newly launched runtime. Supported value: existing-profile." }
              ] },
            { "name": "serve",
              "description": "Run the long-lived daemon — backs the proxy/auto-relaunch path on macOS and the autostart Session 1+ daemon on Windows.",
              "args": [
                  { "name": "--socket", "type": "string", "description": "Override the listen socket path." },
                  { "name": "--permission-mode", "type": "string", "description": "Immutable daemon authorization mode: standard, bounded, or unrestricted." },
                  { "name": "--grant", "type": "repeatable-string", "description": "Pre-authorize a residual standard-mode boundary. Supported value: existing-profile." },
                  { "name": "--dangerously-bypass-approvals", "type": "flag", "description": "Select unrestricted mode and acknowledge its risk." },
                  { "name": "--capability-manifest", "type": "string", "description": "Optional narrow-only tool/resource ceiling; required in bounded mode." },
                  { "name": "--approve-capability-manifest", "type": "flag", "description": "Trusted-launcher confirmation that the exact capability manifest was reviewed." },
                  { "name": "--session-policy", "type": "string", "description": "Deprecated alias for --capability-manifest." },
                  { "name": "--approve-session-policy", "type": "flag", "description": "Deprecated alias for --approve-capability-manifest." },
                  { "name": "--no-permissions-gate", "type": "flag", "description": "Skip the macOS TCC first-launch gate." },
                  { "name": "--claude-code-computer-use-compat", "type": "flag", "description": "Forwarded by the MCP proxy when the client asked for the compat surface." },
                  { "name": "--embedded", "type": "flag", "description": "Run embedded inside a host app: inherit the host's TCC grants, never prompt or relaunch. Also CUA_DRIVER_EMBEDDED=1." },
                  { "name": "--host-bundle-id", "type": "string", "description": "Advisory host bundle id label echoed in check_permissions output." }
              ] },
            { "name": "stop",
              "description": "Stop a running daemon by sending it a shutdown request.",
              "args": [ { "name": "--socket", "type": "string", "description": "Override the daemon socket path." } ] },
            { "name": "revoke",
              "description": "Revoke one session or every live authorization scope without minting new authority.",
              "args": [
                  { "name": "--session", "type": "string", "description": "Exact session id to stop and revoke." },
                  { "name": "--all", "type": "flag", "description": "Stop and revoke every live session." },
                  { "name": "--socket", "type": "string", "description": "Override the daemon socket path." }
              ] },
            { "name": "status",
              "description": "Report daemon status (running / not / unhealthy).",
              "args": [ { "name": "--socket", "type": "string", "description": "Override the daemon socket path." } ] },
            { "name": "sessions",
              "description": "List content-free lifecycle summaries for sessions owned by the daemon runtime.",
              "args": [
                  { "name": "subcommand", "type": "positional-string", "description": "Only: list. Default: list." },
                  { "name": "--json", "type": "flag", "description": "Emit the machine-readable session summary." },
                  { "name": "--socket", "type": "string", "description": "Override the daemon socket path." }
              ] },
            { "name": "list-tools",
              "description": "Print the canonical tool name + one-line summary for every registered MCP tool.",
              "args": [] },
            { "name": "describe",
              "description": "Print a single tool's full description + JSON input schema.",
              "args": [ { "name": "tool", "type": "positional-string", "description": "Tool name." } ] },
            { "name": "call",
              "description": "Invoke a single tool through the required running daemon.",
              "args": [
                  { "name": "tool", "type": "positional-string", "description": "Tool name." },
                  { "name": "json-args", "type": "positional-json", "description": "Tool input JSON (or read from stdin)." },
                  { "name": "--screenshot-out-file", "type": "string", "description": "Write image content to this path instead of emitting base64." },
                  { "name": "--socket", "type": "string", "description": "Override the required daemon socket path." }
              ] },
            { "name": "mcp-config",
              "description": "Print client-specific connection guidance (MCP config where supported).",
              "args": [ { "name": "--client", "type": "string", "description": "One of: claude, codex, cursor, hermes, antigravity, openclaw, opencode, pi, prime-agent, qwen, droid, zcode. Omit for the generic snippet." } ] },
            { "name": "manifest",
              "description": "Emit this machine-readable description of the CLI surface.",
              "args": [ { "name": "--pretty", "type": "flag", "description": "Pretty-print the JSON." } ] },
            { "name": "recording",
              "description": "Recording sub-API: start | stop | status | render.",
              "args": [
                  { "name": "subcommand", "type": "positional-string", "description": "One of: start, stop, status, render. Default: status." },
                  { "name": "--socket", "type": "string", "description": "Override the daemon socket path." }
              ] },
            { "name": "dump-docs",
              "description": "Dump every registered tool's docs as one document (markdown by default, JSON with --type json).",
              "args": [
                  { "name": "--pretty", "type": "flag", "description": "Pretty-print." },
                  { "name": "--type", "type": "string", "description": "Output type." }
              ] },
            { "name": "update",
              "description": "Check GitHub for a newer release; with --apply, download and install via the canonical installer.",
              "args": [
                  { "name": "--apply", "type": "flag", "description": "Apply the update." },
                  { "name": "--json", "type": "flag", "description": "Emit the structured check payload." }
              ] },
            { "name": "check-update",
              "description": "Read-only release-check verb (mirror of the check_for_update MCP tool).",
              "args": [
                  { "name": "--json", "type": "flag", "description": "Emit the structured check payload." },
                  { "name": "--no-cache", "type": "flag", "description": "Force a fresh GitHub round-trip." }
              ] },
            { "name": "channel",
              "description": "Inspect or persist the stable/nightly release channel.",
              "args": [
                  { "name": "subcommand", "type": "positional-string", "description": "status | set. Default: status." },
                  { "name": "channel", "type": "positional-string", "description": "stable | nightly (required for set)." },
                  { "name": "--json", "type": "flag", "description": "Emit machine-readable channel state." }
              ] },
            { "name": "doctor",
              "description": "Self-diagnose probes for runtime prerequisites (permissions, accessibility, capture, etc.).",
              "args": [ { "name": "--json", "type": "flag", "description": "Machine-readable doctor report." } ] },
            { "name": "diagnose",
              "description": "Emit a developer-focused diagnostic dump suitable for bug reports.",
              "args": [] },
            { "name": "permissions",
              "description": "Inspect / raise TCC permission grants (macOS).",
              "args": [
                  { "name": "subcommand", "type": "positional-string", "description": "status | grant" },
                  { "name": "--json", "type": "flag", "description": "Machine-readable payload." }
              ] },
            { "name": "config",
              "description": "Read / write the persistent driver config.",
              "args": [
                  { "name": "subcommand", "type": "positional-string", "description": "show | get | set | reset" },
                  { "name": "key", "type": "positional-string", "description": "Config key (for get/set)." },
                  { "name": "value", "type": "positional-string", "description": "Config value (for set)." },
                  { "name": "--socket", "type": "string", "description": "Override the daemon socket path." }
              ] },
            { "name": "telemetry",
              "description": "Inspect or change content-free telemetry and its pseudonymous installation identity.",
              "args": [
                  { "name": "subcommand", "type": "positional-string", "description": "enable | disable | status | reset-id | inspect" },
                  { "name": "event", "type": "positional-string", "description": "Fixed event name for inspect." },
                  { "name": "--json", "type": "flag", "description": "Emit machine-readable status or inspection output." }
              ] },
            { "name": "autostart",
              "description": "Platform-native auto-start so `qwen-cua-driver serve` comes up on every logon.",
              "args": [ { "name": "subcommand", "type": "positional-string", "description": "enable | disable | status | kick" } ] },
            { "name": "skills",
              "description": "Manage the qwen-cua-driver agent skill pack (install / update / uninstall / status / path).",
              "args": [ { "name": "subcommand", "type": "positional-string", "description": "install | update | uninstall | status | path. Default: status." } ] }
        ]
    })
}

/// Print client-specific connection guidance (MCP config where supported).
///
/// `--client <name>` selects one of: claude, codex, cursor, hermes,
/// antigravity, openclaw, opencode, pi, prime-agent, qwen, droid, zcode.
/// Omit for the generic JSON snippet.
///
/// 日本語
/// クライアント別の接続手順（対応していれば MCP 設定）を表示する。
///
/// `--client <name>` で claude、codex、cursor、hermes、antigravity、openclaw、opencode、pi、
/// prime-agent、qwen、droid、zcode のいずれかを選ぶ。省略すると汎用の JSON 断片を出す。
///
/// 【補足】ここは設定を「表示する」だけで、各クライアントの設定ファイルを書き換えはしない。
/// ユーザーが出力されたコマンドを実行するか、JSON を貼り付けて登録する。どの例でも MCP の
/// 起動コマンドは `<このバイナリの絶対パス> mcp` になる。
pub fn run_mcp_config(client: Option<&str>) {
    let binary = std::env::current_exe()
        .ok()
        .and_then(|p| p.to_str().map(str::to_owned))
        .unwrap_or_else(|| crate::bundle::cli_name().to_owned());

    match client {
        None | Some("") => {
            println!(
                r#"{{
  "mcpServers": {{
    "cua-driver": {{
      "command": "{binary}",
      "args": ["mcp"]
    }}
  }}
}}"#
            );
        }
        Some("claude") | Some("claude-code") => {
            // Claude Code wants the MCP server registered as
            // `cua-computer-use` — the bare key "computer-use" is
            // reserved, so external stdio registrations use a distinct
            // key. We emit `--scope user` so the entry lands in
            // `~/.claude.json` and is visible from every Claude Code
            // session regardless of cwd. Without it, `claude mcp add`
            // defaults to the per-project config (`<cwd>/.claude.json`),
            // which is the source of the "registered qwen-cua-driver but
            // Claude Code doesn't see it" surprise users hit.
            //
            // The `--claude-code-computer-use-compat` flag is NOT
            // emitted: the only tool it ever gated (the compat
            // screenshot) was removed in #1692, so the flag is a no-op
            // today on every code path. Carrying it confused Claude
            // Code's tool indexer in observed sessions; dropping it
            // makes the registration shape match what `--client codex`,
            // `--client cursor`, etc. already produce.
            //
            // Why `add-json` instead of `add -- BIN --flag`? PowerShell's
            // native-command arg parser mangles long flags after a bare
            // `--`, so the canonical `claude mcp add NAME -- BIN mcp
            // --extra-flag` form errors with "unknown option …" on
            // Windows. `add-json` takes the whole config as one JSON
            // string, sidestepping the bare-dash issue.
            //
            // Why a per-OS escape on the JSON literal? PowerShell 5.1's
            // native-command arg passing strips the inner `"` characters
            // when crossing the PS → exe boundary unless they're
            // backslash-escaped inside the single-quoted literal. The
            // bash form keeps the raw quotes. The two escapings are
            // mutually exclusive — verified by piping each into the
            // other shell — so we emit per-host.
            //
            // Forward slashes in the binary path because Windows accepts
            // them and avoid backslash-soup inside the JSON literal.
            //
            // 日本語
            // Claude Code では MCP サーバーを `cua-computer-use` という名前で登録する。素の
            // "computer-use" は予約済みなので、外部の stdio 登録には別のキーを使う。
            // `--scope user` を付けてエントリを `~/.claude.json` に入れ、カレントディレクトリに
            // 関係なくすべての Claude Code セッションから見えるようにする。付けないと `claude mcp add`
            // はプロジェクト単位の設定（`<cwd>/.claude.json`）に書き込み、「登録したのに Claude Code
            // から見えない」という、ユーザーがよく遭遇する混乱の原因になる。
            //
            // `--claude-code-computer-use-compat` フラグは出力しない。このフラグが制御していた唯一の
            // ツール（互換版 screenshot）は #1692 で削除され、現在はどの経路でも効果がない。付けると
            // 実際のセッションで Claude Code のツール索引処理が混乱したため、外して `--client codex`
            // や `--client cursor` などと同じ登録形にそろえた。
            //
            // なぜ `add -- BIN --flag` ではなく `add-json` を使うのか。PowerShell のネイティブコマンド
            // 引数パーサーは単独の `--` の後ろにある長いフラグを壊すので、正式な
            // `claude mcp add NAME -- BIN mcp --extra-flag` 形式は Windows で "unknown option …" の
            // エラーになる。`add-json` は設定全体を 1 つの JSON 文字列で受け取るため、この問題を避けられる。
            //
            // なぜ JSON リテラルのエスケープを OS ごとに変えるのか。PowerShell 5.1 は PS → exe の
            // 境界を越えるとき、単一引用符リテラル内の `"` をバックスラッシュでエスケープしていないと
            // 取り除いてしまう。bash 形式では生の引用符のままにする。2 つのエスケープ方法は両立しない
            // （それぞれを他方のシェルに流して確認済み）ので、ホストごとに出し分ける。
            //
            // バイナリのパスをスラッシュ区切りにするのは、Windows でも受け付けられ、JSON リテラル内が
            // バックスラッシュだらけになるのを避けられるから。
            let normalised = binary.replace('\\', "/");
            let cfg = serde_json::json!({
                "command": normalised,
                "args": ["mcp"],
            });
            let json = cfg.to_string();
            #[cfg(windows)]
            let json = json.replace('"', "\\\"");
            println!(
                "claude mcp add-json --scope user cua-computer-use '{}'",
                json
            );
        }
        Some("codex") => {
            println!("codex mcp add qwen-cua-driver -- {binary} mcp");
        }
        Some("cursor") => {
            println!(
                r#"{{
  "mcpServers": {{
    "cua-driver": {{
      "command": "{binary}",
      "args": ["mcp"],
      "type": "stdio"
    }}
  }}
}}"#
            );
        }
        Some("openclaw") => {
            println!(
                "openclaw mcp set qwen-cua-driver '{{\"command\":\"{binary}\",\"args\":[\"mcp\"]}}'"
            );
        }
        Some("opencode") => {
            println!(
                r#"// paste under "mcp" in opencode.json:
{{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {{
    "cua-driver": {{
      "type": "local",
      "command": ["{binary}", "mcp"],
      "enabled": true
    }}
  }}
}}"#
            );
        }
        Some("hermes") => {
            println!("# paste under mcp_servers in ~/.hermes/config.yaml,");
            println!("# then run /reload-mcp inside Hermes:");
            println!("mcp_servers:");
            println!("  cua-driver:");
            println!("    command: \"{binary}\"");
            println!("    args: [\"mcp\"]");
        }
        Some("antigravity") | Some("gemini") => {
            // Google Antigravity CLI (the `agy` binary, successor to Gemini
            // CLI as of May 2026 — Gemini CLI support sunsets 2026-06-18 for
            // consumers per the developers.googleblog.com transition post)
            // has no `agy mcp add` subcommand: MCP servers are registered by
            // editing JSON directly. Both Antigravity CLI and Antigravity
            // IDE read from the SAME mcp_config.json at:
            //
            //   Unix:    ~/.gemini/config/mcp_config.json
            //   Windows: %USERPROFILE%\.gemini\config\mcp_config.json
            //
            // (Antigravity inherited the `.gemini` directory tree from the
            // old Gemini CLI install path on purpose — same config carries
            // over.) An additional CLI-only path at
            // ~/.gemini/antigravity-cli/mcp_config.json takes precedence
            // for CLI when present; we register at the shared path so the
            // IDE picks the same server up.
            //
            // Reload after edit: restart `agy` (Antigravity CLI has no
            // mid-session config-reload hook).
            //
            // The `gemini` client alias points at the same instructions
            // so anyone with old muscle memory typing `--client gemini`
            // gets the right (forward-compatible) config.
            //
            // 日本語
            // Google Antigravity CLI（`agy` バイナリ。2026 年 5 月時点で Gemini CLI の後継。
            // developers.googleblog.com の移行告知によると、一般向けの Gemini CLI サポートは
            // 2026-06-18 に終了）には `agy mcp add` サブコマンドがなく、MCP サーバーは JSON を直接
            // 編集して登録する。Antigravity CLI と Antigravity IDE はどちらも同じ mcp_config.json を読む:
            //
            //   Unix:    ~/.gemini/config/mcp_config.json
            //   Windows: %USERPROFILE%\.gemini\config\mcp_config.json
            //
            // （Antigravity は旧 Gemini CLI のインストール先 `.gemini` ディレクトリ構成を意図的に
            // 引き継いでおり、同じ設定がそのまま使える。）CLI 専用の
            // ~/.gemini/antigravity-cli/mcp_config.json があれば CLI ではそちらが優先されるが、
            // IDE からも同じサーバーが見えるよう共有パスに登録する。
            //
            // 編集後の再読み込み: `agy` を再起動する（Antigravity CLI にはセッション中に設定を
            // 再読み込みする仕組みがない）。
            //
            // `gemini` という別名も同じ案内を指すので、習慣で `--client gemini` と打っても
            // 正しい（今後も使える）設定が得られる。
            let normalised = binary.replace('\\', "/");
            // Emit the full mcp_config.json envelope so the user can paste
            // it verbatim into a fresh file (or merge under "mcpServers" in
            // an existing one). Single pretty-printed JSON object keeps
            // both shapes — full file and merge fragment — useful.
            // mcp_config.json 全体の形で出力し、新規ファイルにそのまま貼るか、既存ファイルなら
            // "mcpServers" の下にマージできるようにする。整形済みの 1 つの JSON オブジェクトなら、
            // ファイル全体としてもマージ用の断片としても使える。
            let full = serde_json::json!({
                "mcpServers": {
                    "cua-driver": {
                        "command": normalised,
                        "args": ["mcp"],
                    }
                }
            });
            let pretty = serde_json::to_string_pretty(&full).unwrap_or_else(|_| full.to_string());
            println!(
                "# Antigravity CLI (the `agy` binary) reads MCP server configs from:\n\
                 #   ~/.gemini/config/mcp_config.json   (Unix)\n\
                 #   %USERPROFILE%\\.gemini\\config\\mcp_config.json   (Windows)\n\
                 #\n\
                 # No `agy` subcommand for this — drop the JSON below into that file (or\n\
                 # merge under the existing top-level \"mcpServers\" object if it already\n\
                 # exists), then restart `agy` to pick up the change.\n\
                 #\n\
                 # The same file is shared with the Antigravity IDE.\n\
                 {pretty}",
            );
        }
        Some("pi") => {
            println!(
                "Pi (badlogic/pi-mono) does not support MCP natively — the author\n\
                 has stated MCP support will not be added for context-budget reasons.\n\n\
                 Use qwen-cua-driver as a plain CLI from inside Pi instead:\n\n\
                     {binary} list_apps\n\
                     {binary} click  '{{\"pid\": 1234, \"x\": 100, \"y\": 200}}'\n\
                     {binary} --help        # full tool catalog\n\n\
                 Each call is one-shot and returns JSON / text on stdout, which is\n\
                 exactly the shape Pi is designed around."
            );
        }
        Some("prime-agent") => {
            println!(
                "Prime Agent loads Agent Skills and can call cua-driver directly from its\n\
                 persistent IPython control environment. No MCP registration is required.\n\n\
                 Install and verify the Cua Driver skill pack:\n\n\
                     {binary} skills install\n\
                     {binary} skills status\n\n\
                 Then run /reload in Prime Agent (or start a new session) and ask it to\n\
                 use the Cua Driver skill. Use /skill:cua-driver to invoke it explicitly.\n\
                 The skill calls the cua-driver CLI with a snapshot/action/verify workflow."
            );
        }
        Some("qwen") | Some("qwen-code") => {
            // Qwen Code (Alibaba's open-source coding CLI, a Gemini-CLI fork).
            // Config: ~/.qwen/settings.json (user) or .qwen/settings.json
            // (project), top-level "mcpServers" keyed by name. It also ships a
            // CLI: `qwen mcp add <name> <command> [args...]`.
            // Qwen Code（Alibaba のオープンソースのコーディング CLI。Gemini CLI からのフォーク）。
            // 設定は ~/.qwen/settings.json（ユーザー）または .qwen/settings.json（プロジェクト）の
            // トップレベル "mcpServers" に名前をキーとして書く。CLI の
            // `qwen mcp add <name> <command> [args...]` も用意されている。
            println!("qwen mcp add qwen-cua-driver {binary} mcp");
        }
        Some("droid") | Some("factory") => {
            // Factory Droid CLI. Config: ~/.factory/mcp.json (user) or
            // .factory/mcp.json (folder/project), top-level "mcpServers" with
            // "type":"stdio". The CLI takes command+args as one quoted string.
            // Factory Droid CLI。設定は ~/.factory/mcp.json（ユーザー）または .factory/mcp.json
            // （フォルダ/プロジェクト）のトップレベル "mcpServers" に "type":"stdio" で書く。
            // CLI はコマンドと引数を引用符で囲んだ 1 つの文字列として受け取る。
            println!("droid mcp add qwen-cua-driver \"{binary} mcp\"");
        }
        Some("zcode") => {
            // ZCode by Z.ai (GLM coding harness) — a GUI app. MCP servers are
            // added in Settings -> MCP Servers -> New MCP Server (type: stdio),
            // or by pasting JSON under "Full configuration". No CLI and no
            // documented config-file path, so emit the JSON to paste. (Z.ai's
            // separate `zai` CLI does have `zai mcp add` — noted below.)
            // Z.ai の ZCode（GLM 向けコーディング環境）は GUI アプリ。MCP サーバーは
            // Settings -> MCP Servers -> New MCP Server（type: stdio）で追加するか、
            // "Full configuration" に JSON を貼り付けて追加する。CLI も文書化された設定ファイルの
            // パスもないので、貼り付け用の JSON を出す。（Z.ai の別ツール `zai` CLI には
            // `zai mcp add` があるので、出力の中で併記する。）
            let normalised = binary.replace('\\', "/");
            let full = serde_json::json!({
                "mcpServers": {
                    "cua-driver": {
                        "command": normalised,
                        "args": ["mcp"],
                        "type": "stdio",
                    }
                }
            });
            let pretty = serde_json::to_string_pretty(&full).unwrap_or_else(|_| full.to_string());
            println!(
                "# ZCode (Z.ai) is a GUI app — add via Settings -> MCP Servers ->\n\
                 # New MCP Server (type: stdio), or paste this under \"Full\n\
                 # configuration\". If you use Z.ai's `zai` CLI instead, run:\n\
                 #   zai mcp add qwen-cua-driver --transport stdio --command \"{binary}\" --args mcp\n\
                 {pretty}",
            );
        }
        Some(other) => {
            eprintln!("Unknown client '{other}'. Valid: claude, codex, cursor, antigravity, openclaw, opencode, hermes, pi, prime-agent, qwen, droid, zcode.");
            process::exit(2);
        }
    }
}

/// Invoke a tool through the required running daemon. Prints result to stdout
/// on success and stderr on failure. Exits non-zero when the daemon is absent,
/// unreachable, or the tool returns an error.
/// When `screenshot_out_file` is provided, image content is written there
/// instead of emitted as base64 on stdout.
///
/// `socket` — override the daemon socket path (from --socket flag).
///
/// 日本語
/// 起動済みである必要のあるデーモンを通じてツールを呼び出す。成功時は結果を標準出力に、失敗時は
/// 標準エラーに出す。デーモンが無い、接続できない、またはツールがエラーを返した場合は 0 以外で終了する。
/// `screenshot_out_file` を指定すると、画像は base64 で標準出力に出す代わりにそのファイルへ書き込む。
///
/// `socket` — デーモンのソケットパスを上書きする（--socket フラグ由来）。
///
/// 【注意: 実装との差異】この説明は後方の `run_call()` のためのもので、直後の
/// `ensure_compatible_daemon()` の説明ではない。`ensure_compatible_daemon()` 自体は、SDK で
/// デーモンに接続して metadata を取得し、プロトコル互換性を確かめるだけの関数。
fn ensure_compatible_daemon(socket_path: &str) -> Result<(), String> {
    let driver = cua_driver_sdk::CuaDriver::connect(Some(socket_path.to_owned()))
        .map_err(|error| error.to_string())?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|error| format!("create compatibility runtime: {error}"))?;
    runtime
        .block_on(driver.metadata())
        .map(|_| ())
        .map_err(|error| error.to_string())
}

// 【補足】互換性チェックに失敗したら、メッセージを出して終了コード 1 でプロセスを終える版。
// 古い/新しすぎるデーモンに対して意味の通らない要求を送るのを防ぐ。
fn require_compatible_daemon(socket_path: &str) {
    if let Err(error) = ensure_compatible_daemon(socket_path) {
        eprintln!("Qwen Cua Driver daemon on {socket_path} is incompatible: {error}");
        process::exit(1);
    }
}

#[cfg(all(test, unix))]
mod daemon_compatibility_tests {
    // 【補足】ensure_compatible_daemon() のテスト（Unix のみ）。一時ディレクトリに UnixListener で
    // 偽デーモンを立て、metadata 要求に「互換性のない契約バージョン」を返させる。CLI のツール呼び出しが
    // 送られる前に、互換性チェックの段階でエラーになることを確認する。
    use super::ensure_compatible_daemon;
    use std::io::{BufRead, BufReader, Write};
    use std::os::unix::net::UnixListener;

    #[test]
    fn incompatible_daemon_is_refused_before_a_cli_action_can_dispatch() {
        let directory = tempfile::tempdir().unwrap();
        let socket = directory.path().join("driver.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut request_line = String::new();
            BufReader::new(stream.try_clone().unwrap())
                .read_line(&mut request_line)
                .unwrap();
            let request: serde_json::Value = serde_json::from_str(&request_line).unwrap();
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
        });

        let error = ensure_compatible_daemon(socket.to_str().unwrap()).unwrap_err();
        assert!(error.contains("incompatible daemon"), "{error}");
        server.join().unwrap();
    }
}

// 【補足】`qwen-cua-driver call <tool> [json]`（と省略形 `<tool> [json]`）の実装。main.rs の
// `Command::Call` 分岐から呼ばれる。処理の流れ:
// 1. ソケット先でデーモンが待ち受けているか、互換性があるかを確認する（無ければ終了コード 1）。
// 2. 引数 JSON から予約済みの引数を取り除き（sanitize_reserved_args）、"call" 要求を送る。
// 3. 名前付きセッションでなければ、使い捨てセッションを "session_end" で後片付けする。
// 4. 応答の content から画像を拾い、ファイルに保存するか structuredContent に統合して表示する。
//    structuredContent が無ければ text 要素をそのまま表示する。
// 5. ツールがエラーを返したら、デーモンが指定した終了コード（無ければ 1）で終了する。
pub fn run_call(
    tool: &str,
    json_args: Option<serde_json::Value>,
    screenshot_out_file: Option<String>,
    socket_override: Option<String>,
) {
    // One-shot public calls remain service-backed so policy, session state,
    // AppStateEngine caches, and platform identity have one enforcement point.
    // The Windows UIAccess helper is daemon-internal: routing an untrusted CLI
    // directly to it would bypass this authorization path.
    // 単発の公開呼び出しも必ずサービス（デーモン）を経由させ、ポリシー、セッション状態、
    // AppStateEngine のキャッシュ、プラットフォーム上の識別情報を一か所で強制できるようにする。
    // Windows の UIAccess ヘルパーはデーモン内部専用で、信頼できない CLI を直接そこへ送ると
    // この認可経路を迂回してしまう。
    //
    // When `socket_override` is Some (i.e. caller passed `--socket <path>`),
    // route directly to that path and skip the platform default. Used by
    // integration tests to drive a tempfile-socketed daemon.
    // 呼び出し元が --socket でパスを指定し、socket_override が Some なら、
    // そのパスへ直接接続し、プラットフォームの既定値を使わない。
    // 統合テストで一時ファイルのソケットを使うデーモンを操作する際に利用する。
    let socket_path = socket_override.unwrap_or_else(crate::serve::default_socket_path);
    if !crate::serve::is_daemon_listening(&socket_path) {
        eprintln!(
            "Qwen Cua Driver daemon is not running on {socket_path}.\n\
             Start it first with: qwen-cua-driver serve --socket {socket_path}"
        );
        process::exit(1);
    }
    require_compatible_daemon(&socket_path);

    {
        let mut args_for_daemon = json_args
            .clone()
            .unwrap_or(serde_json::Value::Object(serde_json::Map::new()));
        cua_driver_core::tool_args::sanitize_reserved_args(&mut args_for_daemon);
        let named_session = args_for_daemon
            .get("session")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|session| !session.is_empty() && session != "default");
        // One-shot CLI processes share one daemon-scoped ownership namespace
        // for explicit public labels. The daemon adds its runtime prefix, so
        // this cannot attach to another daemon generation or transport kind.
        // Anonymous calls keep their disposable per-process lease below.
        // 単発の CLI プロセス同士は、明示的な公開ラベル（"default" 以外の session 名）について、
        // デーモン単位の所有名前空間を 1 つ共有する。デーモンが自分のランタイム接頭辞を付けるので、
        // 別世代のデーモンや別の通信方式のセッションに紐付くことはない。名前のない呼び出しは、
        // 下で作るプロセスごとの使い捨てセッション（UUID 付き）を使う。
        let transport_session = if named_session {
            "cli-explicit".to_owned()
        } else {
            format!("cli-{}", uuid::Uuid::new_v4())
        };
        let req = crate::serve::DaemonRequest {
            method: "call".into(),
            name: Some(tool.to_owned()),
            args: Some(args_for_daemon),
            // Every one-shot call owns one disposable implicit transport
            // session. The daemon closes all lifecycle state attached to it
            // synchronously after the response is received.
            // 単発の呼び出しごとに、その呼び出し専用の暗黙の一時セッションを一つ持つ。
            // 応答の受け取り後、デーモンがそのセッションに紐付く状態をすべて同期的に閉じる。
            session_id: Some(transport_session.clone()),
            observation_origin: Some(crate::serve::ToolObservationOrigin::Direct),
            client_kind: Some(cua_driver_core::daemon::DaemonClientKind::Cli),
        };
        let response = crate::serve::send_request(&socket_path, &req);
        if !named_session {
            let cleanup = crate::serve::DaemonRequest {
                method: "session_end".into(),
                name: None,
                args: None,
                session_id: Some(transport_session),
                observation_origin: None,
                client_kind: Some(cua_driver_core::daemon::DaemonClientKind::Cli),
            };
            let cleanup_result = crate::serve::send_request(&socket_path, &cleanup);
            if let Err(error) = cleanup_result {
                eprintln!("warning: disposable session cleanup failed: {error}");
            }
        }
        match response {
            Ok(resp) => {
                if resp.ok {
                    if let Some(result) = resp.result {
                        // Walk the content array once: pick up any Image
                        // payloads (either to write to --screenshot-out-file
                        // or to merge into structuredContent below).
                        // content 配列を一度だけ走査して画像のペイロードを取り出す。
                        // 画像は --screenshot-out-file の指定先に書くか、下で structuredContent に統合する。
                        let mut printed = false;
                        let mut image_b64: Option<(String, String)> = None;
                        if let Some(content) = result.get("content").and_then(|v| v.as_array()) {
                            for item in content {
                                if item.get("type").and_then(|v| v.as_str()) == Some("image") {
                                    let b64 = item
                                        .get("data")
                                        .and_then(|v| v.as_str())
                                        .map(str::to_owned);
                                    let mime = item
                                        .get("mimeType")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("image/png")
                                        .to_owned();
                                    if let Some(b64) = b64 {
                                        if let Some(ref path) = screenshot_out_file {
                                            use base64::Engine as _;
                                            match base64::engine::general_purpose::STANDARD
                                                .decode(&b64)
                                            {
                                                Ok(bytes) => {
                                                    if let Err(e) = std::fs::write(path, &bytes) {
                                                        eprintln!("--screenshot-out-file: failed to write {path}: {e}");
                                                    }
                                                }
                                                Err(e) => {
                                                    eprintln!("--screenshot-out-file: base64 decode failed: {e}");
                                                }
                                            }
                                        } else {
                                            // Stash for the structuredContent merge below.
                                            // 下で structuredContent に統合できるよう、一時的に保持する。
                                            image_b64 = Some((b64, mime));
                                        }
                                    }
                                }
                            }
                        }
                        if let Some(sc) = result.get("structuredContent") {
                            // Merge image data into the structured payload so
                            // `qwen-cua-driver call screenshot` over
                            // the daemon socket still emits
                            // `screenshot_png_b64`. Previously this path
                            // dropped the image entirely when no
                            // --screenshot-out-file was given.
                            // 画像データを構造化したペイロードに統合し、デーモンのソケット経由で call
                            // screenshot を実行したときも screenshot_png_b64 を出力できるようにする。
                            // 以前は --screenshot-out-file を指定しないと、この経路では画像が丸ごと失われていた。
                            let mut obj = sc.clone();
                            if let Some((b64, mime)) = image_b64 {
                                if let serde_json::Value::Object(ref mut map) = obj {
                                    map.insert(
                                        "screenshot_png_b64".into(),
                                        serde_json::Value::String(b64),
                                    );
                                    map.insert(
                                        "screenshot_mime_type".into(),
                                        serde_json::Value::String(mime),
                                    );
                                }
                            }
                            let pretty = serde_json::to_string_pretty(&obj)
                                .unwrap_or_else(|_| obj.to_string());
                            println!("{pretty}");
                            printed = true;
                        }
                        if !printed {
                            if let Some(content) = result.get("content").and_then(|v| v.as_array())
                            {
                                for item in content {
                                    if item.get("type").and_then(|v| v.as_str()) == Some("text") {
                                        if let Some(text) =
                                            item.get("text").and_then(|v| v.as_str())
                                        {
                                            println!("{text}");
                                        }
                                    }
                                }
                            }
                        }
                    }
                } else {
                    if let Some(err) = resp.error {
                        eprintln!("{err}");
                    }
                    let exit_code = resp.exit_code.unwrap_or(1);
                    process::exit(exit_code);
                }
            }
            Err(e) => {
                eprintln!("Qwen Cua Driver daemon request on {socket_path} failed: {e}");
                process::exit(1);
            }
        }
    }
}

/// `qwen-cua-driver recording <start|stop|status>` — wrapper around
/// `start_recording` / `stop_recording` / `get_recording_state` tools
/// on the running daemon.
///
/// Requires a running daemon (`qwen-cua-driver serve`) because recording
/// state lives in the daemon.
///
/// 日本語
/// 起動中デーモンの `start_recording` / `stop_recording` / `get_recording_state` ツールを
/// 呼び出すラッパー。録画状態はデーモン内にあるので、デーモン（`qwen-cua-driver serve`）の
/// 起動が必要（ただし render だけはデーモン不要）。
///
/// 【補足】ここでの「録画」は、エージェントの操作の各ターン（スクリーンショットや操作ログ）を
/// 出力ディレクトリに連番で保存する機能。`next_turn` は次に書き込むターン番号。
pub fn run_recording_cmd(subcommand: &str, args: &[String], socket: Option<&str>) {
    // `render` is pure file-to-file work that doesn't need the daemon;
    // dispatch it before the daemon-running check so it works without
    // a running `qwen-cua-driver serve`.
    // render はファイルを読み込んで別のファイルに書き出すだけで、デーモンを必要としない。
    // qwen-cua-driver serve を起動していなくても使えるよう、デーモンの稼働確認より先に処理する。
    if subcommand == "render" {
        run_recording_render(args);
        return;
    }

    let socket_path = socket
        .map(str::to_owned)
        .unwrap_or_else(crate::serve::default_socket_path);

    if !crate::serve::is_daemon_listening(&socket_path) {
        eprintln!(
            "Qwen Cua Driver daemon is not running.\n\
             Start it first with: qwen-cua-driver serve"
        );
        process::exit(1);
    }
    require_compatible_daemon(&socket_path);

    match subcommand {
        "start" => {
            let output_dir = match args.first() {
                Some(d) => {
                    // Expand ~ manually.
                    // チルダを明示的に展開する。
                    if d.starts_with('~') {
                        let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".into());
                        d.replacen('~', &home, 1)
                    } else {
                        d.clone()
                    }
                }
                None => {
                    eprintln!("Usage: qwen-cua-driver recording start <output-dir>");
                    process::exit(64);
                }
            };

            // Create the directory if it doesn't exist.
            // ディレクトリがなければ作成する。
            if let Err(e) = std::fs::create_dir_all(&output_dir) {
                eprintln!("Failed to create output directory {output_dir}: {e}");
                process::exit(1);
            }

            let req = crate::serve::DaemonRequest {
                method: "call".into(),
                name: Some("start_recording".into()),
                args: Some(serde_json::json!({
                    "output_dir": output_dir
                })),
                // CLI `recording start` is anonymous — the recording is owned by
                // nobody, so only an unconditional stop (CLI / manual) reaps it.
                // CLI の recording start は匿名で、記録に所有者を設定しない。
                // そのため、この記録を終了できるのは CLI からの手動停止など、所有者を条件にしない停止操作だけ。
                session_id: None,
                observation_origin: Some(crate::serve::ToolObservationOrigin::Direct),
                client_kind: Some(cua_driver_core::daemon::DaemonClientKind::Cli),
            };
            match crate::serve::send_request(&socket_path, &req) {
                Ok(resp) if resp.ok => {
                    println!("Recording started → {output_dir}");
                    // Query state to show next_turn.
                    // next_turn を表示するために状態を照会する。
                    let state_req = crate::serve::DaemonRequest {
                        method: "call".into(),
                        name: Some("get_recording_state".into()),
                        args: Some(serde_json::json!({})),
                        session_id: None,
                        observation_origin: Some(crate::serve::ToolObservationOrigin::Direct),
                        client_kind: Some(cua_driver_core::daemon::DaemonClientKind::Cli),
                    };
                    if let Ok(sr) = crate::serve::send_request(&socket_path, &state_req) {
                        if let Some(result) = sr.result {
                            let sc = result
                                .get("structuredContent")
                                .or_else(|| result.get("structured_content"));
                            if let Some(next_turn) =
                                sc.and_then(|s| s.get("next_turn")).and_then(|v| v.as_u64())
                            {
                                println!("Next turn: {next_turn:05}");
                            }
                        }
                    }
                }
                Ok(resp) => {
                    if let Some(e) = resp.error {
                        eprintln!("{e}");
                    }
                    process::exit(1);
                }
                Err(e) => {
                    eprintln!("recording start: {e}");
                    process::exit(1);
                }
            }
        }

        "stop" => {
            let req = crate::serve::DaemonRequest {
                method: "call".into(),
                name: Some("stop_recording".into()),
                args: Some(serde_json::json!({})),
                session_id: None,
                observation_origin: Some(crate::serve::ToolObservationOrigin::Direct),
                client_kind: Some(cua_driver_core::daemon::DaemonClientKind::Cli),
            };
            match crate::serve::send_request(&socket_path, &req) {
                Ok(resp) if resp.ok => println!("Recording stopped."),
                Ok(resp) => {
                    if let Some(e) = resp.error {
                        eprintln!("{e}");
                    }
                    process::exit(1);
                }
                Err(e) => {
                    eprintln!("recording stop: {e}");
                    process::exit(1);
                }
            }
        }

        "status" | "" => {
            let req = crate::serve::DaemonRequest {
                method: "call".into(),
                name: Some("get_recording_state".into()),
                args: Some(serde_json::json!({})),
                session_id: None,
                observation_origin: Some(crate::serve::ToolObservationOrigin::Direct),
                client_kind: Some(cua_driver_core::daemon::DaemonClientKind::Cli),
            };
            match crate::serve::send_request(&socket_path, &req) {
                Ok(resp) if resp.ok => {
                    if let Some(result) = resp.result {
                        let sc = result
                            .get("structuredContent")
                            .or_else(|| result.get("structured_content"))
                            .cloned()
                            .unwrap_or(serde_json::json!({}));
                        let enabled = sc.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
                        let out_dir = sc
                            .get("output_dir")
                            .and_then(|v| v.as_str())
                            .unwrap_or("(none)");
                        let next_turn = sc.get("next_turn").and_then(|v| v.as_u64()).unwrap_or(0);
                        println!(
                            "Recording: {}",
                            if enabled { "enabled" } else { "disabled" }
                        );
                        if enabled {
                            println!("  output_dir: {out_dir}");
                            println!("  next_turn:  {next_turn:05}");
                        }
                    }
                }
                Ok(resp) => {
                    if let Some(e) = resp.error {
                        eprintln!("{e}");
                    }
                    process::exit(1);
                }
                Err(e) => {
                    eprintln!("recording status: {e}");
                    process::exit(1);
                }
            }
        }

        other => {
            eprintln!("Unknown recording subcommand '{other}'. Valid: start <dir>, stop, status, render <dir> --output <out.mp4>");
            process::exit(64);
        }
    }
}

/// `qwen-cua-driver recording render <input-dir> <out.mp4> [--no-zoom] [--scale N]`
/// Pure file-to-file work — does NOT go through the daemon.
///
/// Note on flag parsing: the global qwen-cua-driver CLI parser strips
/// recognised flags before this subcommand sees them, leaving only
/// positionals. So instead of `--output <out>` (which the parser
/// would consume and lose) we accept the output path as the second
/// positional. `--no-zoom` and `--scale N` survive because their
/// values are inline (no separate value token).
///
/// 日本語
/// 録画ディレクトリを MP4 動画に変換する。ファイルからファイルへの処理だけで、デーモンは経由しない。
///
/// フラグ解析についての注意: qwen-cua-driver 全体の CLI パーサーは、このサブコマンドに渡す前に
/// 認識したフラグを取り除き、位置引数だけを残す。そのため（パーサーに消費されて失われる）
/// `--output <out>` ではなく、出力パスを 2 番目の位置引数として受け取る。`--no-zoom` と
/// `--scale N` は値が同じトークン内にある（別の値トークンを持たない）ので残る。
///
/// 【注意: 実装との差異】parse_command() は `-` で始まる引数をすべて位置引数から除き、
/// main.rs は位置引数の残りだけを `args` として渡すため、`--no-zoom` や `--scale` はここまで
/// 届かないように見える（`--scale 3` の `3` は 3 番目の位置引数として残るだけ）。
/// また下のコードは `--scale` の値を次のトークンから読んでおり、「値が同じトークン内」という
/// 説明とも一致しない。【推測】現状これらのオプションは CLI からは効かない。
fn run_recording_render(args: &[String]) {
    // First positional = input dir, second positional = output mp4.
    // 1番目の位置引数が入力ディレクトリ、2番目が出力先の MP4。
    let positionals: Vec<&String> = args.iter().filter(|s| !s.starts_with("--")).collect();
    let input_dir = match positionals.first() {
        Some(s) if !s.is_empty() => std::path::PathBuf::from(s),
        _ => {
            eprintln!(
                "Usage: qwen-cua-driver recording render <input-dir> <out.mp4> [--no-zoom] [--scale N]"
            );
            process::exit(64);
        }
    };
    let output_path = match positionals.get(1) {
        Some(s) if !s.is_empty() => std::path::PathBuf::from(s),
        _ => {
            eprintln!(
                "Usage: qwen-cua-driver recording render <input-dir> <out.mp4> [--no-zoom] [--scale N]"
            );
            eprintln!("(second positional argument is the output path)");
            process::exit(64);
        }
    };
    let mut no_zoom = false;
    let mut scale: f64 = 2.0;
    let mut iter = args.iter();
    while let Some(a) = iter.next() {
        match a.as_str() {
            "--no-zoom" => no_zoom = true,
            "--scale" => {
                if let Some(v) = iter.next() {
                    if let Ok(f) = v.parse::<f64>() {
                        scale = f;
                    }
                }
            }
            _ => {}
        }
    }

    let opts = cua_driver_core::recording_render::RenderOptions {
        no_zoom,
        default_scale: scale,
    };
    println!(
        "Rendering {} -> {}{}",
        input_dir.display(),
        output_path.display(),
        if no_zoom { " (no-zoom baseline)" } else { "" }
    );
    match cua_driver_core::recording_render::render(&input_dir, &output_path, &opts) {
        Ok(res) => {
            println!("✅ Wrote {}", res.output_path.display());
            println!("   input_duration_ms: {:.0}", res.input_duration_ms);
            println!("   zoom_region_count: {}", res.zoom_region_count);
        }
        Err(e) => {
            eprintln!("Render failed: {e}");
            process::exit(1);
        }
    }
}

/// `qwen-cua-driver update [--apply]` — check for a newer release and optionally apply it.
///
/// Shares the GitHub releases fetch with the startup banner via
/// [`crate::version_check::fetch_latest_version`] so both code paths agree on
/// tag filtering and HTTP semantics. `--apply` delegates to the canonical
/// installer script — see [`crate::updater`] for why we go through the script
/// instead of re-implementing the asset resolution + atomic swap + GC in Rust.
///
/// 日本語
/// 新しいリリースがあるか確認し、必要なら適用する。
///
/// GitHub Releases からの取得処理は起動時バナーと [`crate::version_check::fetch_latest_version`]
/// を共有し、タグの絞り込みや HTTP の扱いが両経路で一致するようにしている。`--apply` は正式な
/// インストーラースクリプトに処理を任せる。資産の特定、アトミックな入れ替え、古いファイルの掃除を
/// Rust で作り直さずスクリプト経由にする理由は [`crate::updater`] を参照。
///
/// 【補足】ローカル開発版（install-local で入れたもの）では、リリース版インストーラーで上書きしない
/// よう `--apply` を拒否する。適用前にデーモンが動いていたかを記録し、インストール後の
/// 「デーモンを再起動して」という案内の表示とテレメトリに使う。
pub fn run_update_cmd(apply: bool, json: bool) {
    if apply && crate::bundle::is_local_installation() {
        eprintln!(
            "qwen-cua-driver-local is managed by scripts/install-local.sh (or install-local.ps1); \
             refusing to run the release installer from the local product."
        );
        process::exit(2);
    }
    let apply_started_at = std::time::Instant::now();
    let daemon_was_running = apply && crate::updater::daemon_is_running();
    // `--json` short-circuits the text path entirely so scripted callers
    // get a parseable payload regardless of `--apply`. The check itself
    // routes through the same `check_update_state` the `check-update`
    // verb and the MCP tool use, so all three surfaces agree.
    // --json を指定するとテキスト表示の経路をすべて省き、
    // --apply の有無にかかわらずスクリプトで解析できる結果を返す。
    // 更新確認には check-update と MCP ツールと同じ check_update_state を
    // 使うため、三つの呼び出し方で結果が一致する。
    if json {
        let state = crate::version_check::check_update_state(false);
        let val = serde_json::to_value(&state).unwrap_or_else(|_| serde_json::json!({}));
        let pretty = serde_json::to_string_pretty(&val).unwrap_or_else(|_| val.to_string());
        println!("{pretty}");
        // `--apply` still installs when JSON is on — the JSON is just the
        // pre-install snapshot. Returning here when apply is false keeps
        // the existing "check + suggest" behaviour off the JSON path.
        // --json の指定時も --apply があればインストールする。
        // JSON が示すのはインストール前の状態だけ。
        // apply が false ならここで戻り、従来の確認結果と提案を返す処理が JSON の経路で実行されないようにする。
        if !apply {
            crate::version_check::capture_update_state(
                &state,
                crate::telemetry::UpdateCheckSource::Cli,
            );
            return;
        }
    }

    let current = env!("CARGO_PKG_VERSION");
    let selected_channel = crate::release_channel::selected().unwrap_or_else(|error| {
        eprintln!("Cannot read release channel: {error}");
        eprintln!(
            "Repair it with `qwen-cua-driver channel set stable` or `qwen-cua-driver channel set nightly`."
        );
        process::exit(1);
    });
    let current_channel = crate::release_channel::ReleaseChannel::from_version(current);
    if !json {
        println!("Current version: {current}");
        println!("Checking for updates…");
    }

    let latest = crate::version_check::fetch_latest_version();
    match latest {
        Err(e) => {
            crate::telemetry::capture_update_checked(
                crate::telemetry::UpdateCheckSource::Cli,
                crate::telemetry::UpdateCheckOutcome::Unavailable,
                None,
                false,
            );
            if apply {
                crate::telemetry::capture_update_apply_completed(
                    None,
                    crate::telemetry::UpdateApplyOutcome::Failed,
                    crate::telemetry::UpdateFailureClass::CheckFailed,
                    daemon_was_running,
                    apply_started_at.elapsed(),
                );
            }
            // The shared helper returns a human-readable error string for
            // the CLI surface — pass it through so the user can see why
            // (timeout, parse error, etc.) instead of just "unreachable".
            // 共通の補助関数が CLI 向けに人が読めるエラーを返す。
            // そのまま表示し、単に接続不能とするのではなく、タイムアウトや解析エラーなどの理由が分かるようにする。
            tracing::debug!(target: "cua_driver::update", "fetch failed: {e}");
            if !json {
                println!("Could not reach GitHub — check your connection and try again.");
            }
            process::exit(1);
        }
        Ok(v)
            if !crate::version_check::update_is_available(
                &v,
                current,
                current_channel,
                selected_channel,
            ) =>
        {
            crate::telemetry::capture_update_checked(
                crate::telemetry::UpdateCheckSource::Cli,
                crate::telemetry::UpdateCheckOutcome::UpToDate,
                Some(&v),
                false,
            );
            if apply {
                crate::telemetry::capture_update_apply_completed(
                    Some(&v),
                    crate::telemetry::UpdateApplyOutcome::AlreadyCurrent,
                    crate::telemetry::UpdateFailureClass::None,
                    daemon_was_running,
                    apply_started_at.elapsed(),
                );
            }
            if !json {
                println!("Already up to date.");
            }
        }
        Ok(v) => {
            crate::telemetry::capture_update_checked(
                crate::telemetry::UpdateCheckSource::Cli,
                crate::telemetry::UpdateCheckOutcome::Available,
                Some(&v),
                false,
            );
            if !json {
                println!("New version available: {v}");
            }

            if !apply {
                if !json {
                    println!();
                    println!("Run with --apply to download and install it:");
                    println!("  qwen-cua-driver update --apply");
                    println!();
                    println!("Or reinstall directly:");
                    println!("  {}", crate::updater::manual_install_one_liner());
                }
                return;
            }

            if !json {
                println!("Downloading and installing qwen-cua-driver {v}…");
            }
            crate::telemetry::capture_update_apply_started(&v, daemon_was_running);
            match crate::updater::run_install_script(&v) {
                Ok(s) if s.success() => {
                    crate::telemetry::capture_update_apply_completed(
                        Some(&v),
                        crate::telemetry::UpdateApplyOutcome::Installed,
                        crate::telemetry::UpdateFailureClass::None,
                        daemon_was_running,
                        apply_started_at.elapsed(),
                    );
                    if !json {
                        println!("Installed qwen-cua-driver {v}.");
                    }
                    if daemon_was_running {
                        // The atomic swap (symlink retarget / junction flip)
                        // means the running daemon kept executing the old
                        // binary — restart picks up the new one.
                        // アトミックな入れ替え（シンボリックリンクの付け替え / ジャンクションの切り替え）
                        // なので、稼働中のデーモンは古いバイナリのまま動き続ける。再起動すれば新しい方が使われる。
                        println!();
                        println!("A daemon was running before the install. Restart it to pick up the new binary:");
                        println!("  qwen-cua-driver stop && qwen-cua-driver serve");
                    }
                }
                Ok(s) => {
                    crate::telemetry::capture_update_apply_completed(
                        Some(&v),
                        crate::telemetry::UpdateApplyOutcome::Failed,
                        crate::telemetry::UpdateFailureClass::InstallerExit,
                        daemon_was_running,
                        apply_started_at.elapsed(),
                    );
                    eprintln!(
                        "Installation failed (exit {}). Re-run install manually:",
                        s.code().unwrap_or(1)
                    );
                    eprintln!("  {}", crate::updater::manual_install_one_liner());
                    process::exit(s.code().unwrap_or(1));
                }
                Err(e) => {
                    crate::telemetry::capture_update_apply_completed(
                        Some(&v),
                        crate::telemetry::UpdateApplyOutcome::Failed,
                        crate::telemetry::UpdateFailureClass::InstallerLaunch,
                        daemon_was_running,
                        apply_started_at.elapsed(),
                    );
                    eprintln!("Failed to launch installer: {e}");
                    #[cfg(windows)]
                    eprintln!("  (is powershell.exe on PATH?)");
                    #[cfg(not(windows))]
                    eprintln!("  (is bash + curl on PATH?)");
                    process::exit(1);
                }
            }
        }
    }
}

/// `qwen-cua-driver permissions status|grant`.
/// （permissions サブコマンドの振り分け。main.rs の `Command::Permissions` 分岐から呼ばれる）
pub fn run_permissions_cmd(subcommand: &str, json: bool) {
    match subcommand {
        "status" => run_permissions_status(json),
        "grant" => run_permissions_grant(),
        other => {
            eprintln!("unknown permissions subcommand '{other}'. Valid: status, grant.");
            process::exit(2);
        }
    }
}

/// Report the CuaDriver daemon's TCC status — reliably, or not at all.
///
/// macOS attributes Accessibility / Screen-Recording to the *responsible
/// process*, so the ONLY process that can read the Qwen app's real
/// grants is the daemon running as its own responsible process. When the
/// daemon is up we query it and report its
/// `driver-daemon`-attributed answer. When it is NOT up we deliberately
/// report `unknown` rather than fall back to an in-process check — that
/// fallback would report the *calling terminal's* grants and could print
/// `✅ granted` while the driver itself has none. An honest "unknown" beats a
/// confident lie. To grant + verify, use `qwen-cua-driver permissions grant`.
/// Never raises a prompt.
///
/// 日本語
/// CuaDriver デーモンの TCC（macOS のプライバシー権限）状態を報告する。確実に分かる場合だけ報告し、
/// 分からなければ報告しない。
///
/// macOS はアクセシビリティ / 画面収録の権限を「責任プロセス（responsible process）」に帰属させる。
/// そのため Qwen アプリの本当の許可状態を読めるのは、自分自身が責任プロセスとして動いている
/// デーモンだけである。デーモンが起動していれば問い合わせて、`driver-daemon` に帰属した回答を
/// 報告する。起動していなければ、プロセス内での確認にフォールバックせず、あえて `unknown` を返す。
/// フォールバックすると「呼び出した端末」の許可状態を報告してしまい、ドライバー自体には権限が
/// 無いのに `✅ granted` と表示しかねない。自信満々の嘘より正直な「不明」の方がよい。
/// 許可の付与と確認には `qwen-cua-driver permissions grant` を使う。このコマンドは許可ダイアログを出さない。
fn run_permissions_status(json: bool) {
    let socket = crate::serve::default_socket_path();
    let cli_name = crate::bundle::cli_name();
    let app_name = crate::bundle::app_name();
    let bundle_id = crate::bundle::bundle_id();

    // Only a listening daemon can answer for the Qwen app identity. A failed/!ok
    // response (e.g. daemon mid-re-exec during the gate's recheck window) is
    // treated the same as "no daemon" → unknown.
    // Qwen アプリの識別情報で答えられるのは、待ち受け中のデーモンだけ。失敗または ok でない応答
    // （例: 権限ゲートの再確認中にデーモンが自身を再実行している最中）は「デーモンなし」と同じく unknown 扱い。
    let daemon_status: Option<serde_json::Value> = if crate::serve::is_daemon_listening(&socket) {
        let req = crate::serve::DaemonRequest {
            method: "call".into(),
            name: Some("check_permissions".into()),
            args: Some(serde_json::json!({ "prompt": false })),
            session_id: None,
            observation_origin: Some(crate::serve::ToolObservationOrigin::Direct),
            client_kind: Some(cua_driver_core::daemon::DaemonClientKind::Cli),
        };
        crate::serve::send_request(&socket, &req)
            .ok()
            .filter(|r| r.ok)
            .and_then(|r| r.result)
            .and_then(|res| res.get("structuredContent").cloned())
            // Trust the booleans ONLY when the answering daemon is its own
            // responsible process (`driver-daemon`). Otherwise those grants
            // belong to the launching app, so we discard them and fall through
            // to `unknown`. A missing `source` (non-macOS, no TCC) is trusted
            // as-is.
            // 応答したデーモン自身が責任プロセス（`driver-daemon`）である場合だけ真偽値を信用する。
            // そうでなければその許可は起動元アプリのものなので捨てて `unknown` に進む。
            // `source` が無い場合（macOS 以外で TCC がない）はそのまま信用する。
            .filter(|s| {
                s.get("source")
                    .and_then(|src| src.get("attribution"))
                    .and_then(|v| v.as_str())
                    .map(|a| a == "driver-daemon")
                    .unwrap_or(true)
            })
    } else {
        None
    };

    let Some(structured) = daemon_status else {
        // No reliable answer. Emit NO accessibility/screen_recording booleans —
        // nothing downstream can misread a false `granted: true`.
        // 信頼できる回答がない。accessibility/screen_recording の真偽値は一切出さず、
        // 後続の処理が誤った `granted: true` を読み取ってしまう余地をなくす。
        if json {
            let payload = serde_json::json!({
                "daemon_running": false,
                "status": "unknown",
                "reason": format!("no {app_name} daemon is running under the driver's own identity \
                           ({bundle_id}), so its real TCC status can't be read from this \
                           process. Run `{cli_name} permissions grant` to grant + verify."),
            });
            println!(
                "{}",
                serde_json::to_string_pretty(&payload).unwrap_or_else(|_| payload.to_string())
            );
            return;
        }
        println!("Accessibility:    ❓ unknown");
        println!("Screen Recording: ❓ unknown");
        println!(
            "No {app_name} daemon is running under the driver's own identity ({bundle_id}), \
             so its real TCC status can't be read."
        );
        println!(
            "(A status check from this terminal would report the terminal's grants, not the \
             driver's.)"
        );
        println!("  → Run `{cli_name} permissions grant` to grant + verify, or start the daemon");
        println!("    (`open -n -g -a {app_name} --args serve`) and re-run this command.");
        return;
    };

    if json {
        println!(
            "{}",
            serde_json::to_string_pretty(&structured).unwrap_or_else(|_| structured.to_string())
        );
        return;
    }

    let b = |k: &str| structured.get(k).and_then(|v| v.as_bool()).unwrap_or(false);
    let ax = b("accessibility");
    let sr = b("screen_recording");
    let cap = structured
        .get("screen_recording_capturable")
        .and_then(|v| v.as_bool());
    let attribution = structured
        .get("source")
        .and_then(|s| s.get("attribution"))
        .and_then(|v| v.as_str())
        .unwrap_or("driver-daemon");

    println!(
        "Accessibility:    {}",
        if ax { "✅ granted" } else { "❌ not granted" }
    );
    println!(
        "Screen Recording: {}",
        if sr { "✅ granted" } else { "❌ not granted" }
    );
    match cap {
        Some(true) => println!("Direct Capture:     ✅ ready"),
        Some(false) => {
            println!("Direct Capture:     ❌ unavailable");
            if sr {
                println!(
                    "  ⚠️  preflight reports granted, but the explicit live capture probe failed."
                );
            }
        }
        None => println!(
            "Direct Capture:     ❓ not checked (status is read-only; run `{cli_name} permissions grant`)"
        ),
    }
    println!("Source: {attribution}");
    if !(ax && sr) {
        println!("  → To grant for the driver, run: {cli_name} permissions grant");
    }
}

// 【補足】以下 4 つは permissions grant 用の小さなヘルパー。check_permissions ツールの
// structuredContent（JSON）から真偽値を読む（無ければ false）、全権限が揃ったかの判定、
// 「画面収録は許可済みだが直接キャプチャ（Tahoe の追加同意）が未完了」の判定、
// プロンプトを出さない状態確認リクエストの生成を行う。
fn permission_flag(structured: &serde_json::Value, key: &str) -> bool {
    structured
        .get(key)
        .and_then(|value| value.as_bool())
        .unwrap_or(false)
}

fn permission_grant_is_ready(structured: &serde_json::Value) -> bool {
    permission_flag(structured, "accessibility")
        && permission_flag(structured, "screen_recording")
        && permission_flag(structured, "screen_recording_capturable")
}

fn permission_grant_needs_direct_capture(structured: &serde_json::Value) -> bool {
    permission_flag(structured, "screen_recording")
        && !permission_flag(structured, "screen_recording_capturable")
}

fn permission_status_request() -> crate::serve::DaemonRequest {
    crate::serve::DaemonRequest {
        method: "call".into(),
        name: Some("check_permissions".into()),
        args: Some(serde_json::json!({
            "prompt": false,
            "probe_direct_capture": false,
        })),
        session_id: None,
        observation_origin: Some(crate::serve::ToolObservationOrigin::Direct),
        client_kind: Some(cua_driver_core::daemon::DaemonClientKind::Cli),
    }
}

/// Handle the private LaunchServices child used by `permissions grant`.
///
/// This runs before ordinary CLI wrapping and never opens a daemon socket. The
/// app bundle asks macOS for the grants under its own responsible-process
/// identity, and macOS remains the only surface that can approve them.
///
/// 日本語
/// `permissions grant` が使う、LaunchServices 経由で起動される非公開の子プロセスとしての処理を行う。
///
/// これは通常の CLI ラップより前に実行され、デーモンのソケットは一切開かない。アプリバンドル自身が
/// 責任プロセスとしての識別情報で macOS に権限を要求し、承認できるのは引き続き macOS の UI だけである。
///
/// 【補足】main.rs の main() 冒頭から呼ばれ、argv の先頭が専用の引数でなければ None（通常の CLI 処理へ）。
/// 該当すれば権限要求を行い、結果を `--result-file` の JSON に書いて終了コードを Some で返す。
/// 結果ファイルの安全対策:
/// 1. 名前が `cua-driver-permissions-*.json` で、親ディレクトリが OS の一時ディレクトリであることを確認。
/// 2. `O_NOFOLLOW` でシンボリックリンクを辿らずに開き（リンクを使った別ファイル上書き攻撃を防ぐ）、権限を 0600 にする。
/// 終了コードは sysexits 慣例（64=使い方誤り、70=内部エラー、74=I/O エラー、77=権限なし）。
#[cfg(target_os = "macos")]
pub fn run_permissions_host_request_if_requested() -> Option<i32> {
    use std::io::Write as _;
    use std::os::unix::fs::{OpenOptionsExt as _, PermissionsExt as _};

    let args = std::env::args().skip(1).collect::<Vec<_>>();
    if args.first().map(String::as_str) != Some(platform_macos::tools::PERMISSIONS_HOST_REQUEST_ARG)
    {
        return None;
    }
    if !crate::bundle::is_executable_inside_cuadriver_app() {
        eprintln!("permission host request requires the installed CuaDriver app bundle");
        return Some(77);
    }
    let result_file = args
        .windows(2)
        .find(|pair| pair[0] == "--result-file")
        .map(|pair| pair[1].clone());
    let Some(result_file) = result_file else {
        eprintln!("permission host request omitted --result-file");
        return Some(64);
    };
    let result_path = std::path::Path::new(&result_file);
    let expected_parent = std::fs::canonicalize(std::env::temp_dir()).ok();
    let actual_parent = result_path.parent().and_then(|parent| {
        std::fs::canonicalize(parent)
            .ok()
            .or_else(|| Some(parent.to_path_buf()))
    });
    let valid_name = result_path
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.starts_with("cua-driver-permissions-") && name.ends_with(".json"));
    if !valid_name || expected_parent != actual_parent {
        eprintln!("permission host result path is outside the private temporary-file namespace");
        return Some(64);
    }
    let probe_direct_capture = args.iter().any(|arg| arg == "--probe-direct-capture");
    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("permission host runtime failed: {error}");
            return Some(70);
        }
    };
    let result = runtime.block_on(
        platform_macos::tools::request_permissions_from_launchservices_host(probe_direct_capture),
    );
    let payload = match serde_json::to_vec(&result) {
        Ok(payload) => payload,
        Err(error) => {
            eprintln!("permission host result serialization failed: {error}");
            return Some(70);
        }
    };
    let write_result = std::fs::OpenOptions::new()
        .write(true)
        .truncate(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(result_path)
        .and_then(|mut file| {
            file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
            file.write_all(&payload)
        });
    match write_result {
        Ok(()) => Some(0),
        Err(error) => {
            eprintln!("permission host result write failed: {error}");
            Some(74)
        }
    }
}

// 【補足】run_permissions_host_request_if_requested() の「親」側。処理の流れ:
// 1. 一時ディレクトリに推測しにくい名前（PID + ナノ秒）の結果ファイルを create_new + 0600 で作る。
// 2. `/usr/bin/open -n -W -g <アプリ> --args <専用引数> --result-file <パス>` でアプリを起動する
//    （-W はアプリ終了まで待つ指定。ユーザーがダイアログを操作する時間を見込み、最大 180 秒）。
// 3. 子が成功したら結果ファイルを読み、必ず削除してから JSON の structuredContent を返す。
#[cfg(target_os = "macos")]
fn request_permissions_via_launchservices(
    probe_direct_capture: bool,
) -> Result<serde_json::Value, String> {
    use std::fs::OpenOptions;
    use std::os::unix::fs::{OpenOptionsExt as _, PermissionsExt as _};
    use std::process::{Command as ProcessCommand, Stdio};
    use std::time::{SystemTime, UNIX_EPOCH};

    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| format!("system clock unavailable: {error}"))?
        .as_nanos();
    let result_file = std::env::temp_dir().join(format!(
        "cua-driver-permissions-{}-{nonce}.json",
        std::process::id()
    ));
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&result_file)
        .map_err(|error| format!("create permission result file: {error}"))?;
    file.set_permissions(std::fs::Permissions::from_mode(0o600))
        .map_err(|error| format!("secure permission result file: {error}"))?;

    let app_name = crate::bundle::app_name();
    let app_path = crate::bundle::app_bundle_path();
    let mut args = vec![
        "-n".to_owned(),
        "-W".to_owned(),
        "-g".to_owned(),
        app_path.to_owned(),
        "--args".to_owned(),
        platform_macos::tools::PERMISSIONS_HOST_REQUEST_ARG.to_owned(),
        "--result-file".to_owned(),
        result_file.to_string_lossy().into_owned(),
    ];
    if probe_direct_capture {
        args.push("--probe-direct-capture".to_owned());
    }
    let mut child = ProcessCommand::new("/usr/bin/open")
        .args(&args)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| format!("launch {app_name} permission host: {error}"))?;
    let status = {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(180);
        loop {
            match child.try_wait() {
                Ok(Some(status)) => break Ok(status),
                Ok(None) if std::time::Instant::now() < deadline => {
                    std::thread::sleep(std::time::Duration::from_millis(100));
                }
                Ok(None) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    break Err(format!(
                        "{app_name} permission host timed out after 180 seconds"
                    ));
                }
                Err(error) => break Err(format!("wait for {app_name} permission host: {error}")),
            }
        }
    };
    let payload = status.and_then(|status| {
        if !status.success() {
            return Err(format!(
                "{app_name} permission host exited with {:?}",
                status.code()
            ));
        }
        std::fs::read(&result_file).map_err(|error| format!("read permission host result: {error}"))
    });
    let _ = std::fs::remove_file(&result_file);
    let payload = payload?;
    let result: serde_json::Value = serde_json::from_slice(&payload)
        .map_err(|error| format!("parse permission host result: {error}"))?;
    result
        .get("structuredContent")
        .cloned()
        .ok_or_else(|| "permission host returned no structured status".to_owned())
}

/// Launch QwenCuaDriver via LaunchServices so the permission prompt attributes
/// to the Qwen bundle id, wait (user-paced) for the daemon to come up — its socket
/// only appears once the permissions gate passes, i.e. the grant was given —
/// then report the driver's own status.
///
/// 日本語
/// LaunchServices 経由で QwenCuaDriver を起動して権限ダイアログが Qwen のバンドル ID に帰属する
/// ようにし、デーモンが立ち上がるまで（ユーザーの操作ペースで）待つ。デーモンのソケットは権限ゲートを
/// 通過した後、つまり許可が与えられた後にだけ現れる。その後ドライバー自身の状態を報告する。
///
/// 【補足】大まかな手順:
/// 1. デーモンが無ければ launch_daemon_and_wait() で起動（最大 180 秒）。
/// 2. 専用の子プロセスでアクセシビリティ / 画面収録を要求し、デーモンに 2 秒間隔で状態を問い合わせる。
/// 3. 両方揃ったら、直接キャプチャ（macOS Tahoe の追加同意）を説明したうえで要求・検証する。
/// 4. どこかで不足すれば、設定画面での操作や `tccutil reset` の手順を案内して終了コード 1。
///
/// 【注意: 実装との差異】説明では「ソケットは許可後にだけ現れる」とあるが、下のコメントにある
/// とおり #1761 以降デーモンは権限ゲート完了前にソケットを開くため、実際には状態をポーリングして判定している。
fn run_permissions_grant() {
    #[cfg(target_os = "macos")]
    {
        let cli_name = crate::bundle::cli_name();
        let app_name = crate::bundle::app_name();
        let app_path = crate::bundle::app_bundle_path();
        let bundle_id = crate::bundle::bundle_id();
        let socket = crate::serve::default_socket_path();
        let daemon_already_running = crate::serve::is_daemon_listening(&socket);
        if daemon_already_running {
            println!("{app_name} daemon already running — checking its permissions…");
            println!(
                "Requesting any missing Accessibility and Screen Recording grants now. \
                 macOS may show a prompt or add {app_name} to System Settings."
            );
        } else {
            println!("Launching {app_name} to request permissions.");
            println!(
                "A dialog for {app_name} will appear — approve Accessibility \
                 and Screen Recording in System Settings, then this command continues."
            );
            // Permissions-grant launch never needs the compat screenshot surface.
            // 権限付与のための起動では、互換版 screenshot ツールは不要（compat=false で起動する）。
            if let Err(e) = launch_daemon_and_wait(&socket, 180, false, &[]) {
                eprintln!("\nDidn't detect the {app_name} daemon: {e}");
                eprintln!(
                    "If you haven't yet, grant Accessibility + Screen Recording to {app_name} \
                     in System Settings, then re-run `{cli_name} permissions grant`."
                );
                process::exit(1);
            }
        }
        // Since #1761 the daemon binds its socket IMMEDIATELY — before the
        // permissions gate completes — so the first `check_permissions`
        // query returns "pending" while the grant is still missing. First poll
        // only the non-prompting TCC preflight booleans. Direct
        // ScreenCaptureKit access has its own Tahoe consent and is requested
        // explicitly below, after we explain the system dialog.
        //
        // The gate re-execs the daemon (~every 25s) to pick up an
        // Accessibility grant — `AXIsProcessTrusted` is cached per process
        // and only a fresh process image sees a later grant. During each
        // restart the socket briefly disappears, so tolerate transient
        // connection failures rather than bailing on the first one.
        //
        // 日本語
        // #1761 以降、デーモンは権限ゲートの完了前にすぐソケットを開くので、許可がまだ無い間の
        // 最初の `check_permissions` 問い合わせは "pending" を返す。最初はプロンプトを出さない
        // TCC の事前確認（preflight）の真偽値だけをポーリングする。ScreenCaptureKit による直接アクセスには
        // Tahoe 独自の同意が別に必要で、システムのダイアログについて説明した後、下で明示的に要求する。
        //
        // 権限ゲートはアクセシビリティの許可を反映するため、デーモンを（約 25 秒ごとに）再実行する。
        // `AXIsProcessTrusted` の結果はプロセスごとにキャッシュされ、後から与えた許可は新しい
        // プロセスイメージでないと見えないため。再起動のたびにソケットが一瞬消えるので、一時的な
        // 接続失敗で即座に諦めず、許容して続ける。
        let req = permission_status_request();
        // A dedicated LaunchServices child requests the grants under the
        // CuaDriver app identity. No prompt-capable method exists on the
        // agent-reachable daemon socket.
        // 専用の LaunchServices 子プロセスが、CuaDriver アプリの識別情報で権限を要求する。
        // エージェントから届くデーモンのソケットには、プロンプトを出せるメソッドは存在しない
        // （エージェントが勝手に権限ダイアログを出せないようにするため）。
        let staged_status = request_permissions_via_launchservices(false).ok();
        let poll_deadline = std::time::Instant::now() + std::time::Duration::from_secs(180);
        let mut ax = staged_status
            .as_ref()
            .is_some_and(|status| permission_flag(status, "accessibility"));
        let mut sr = staged_status
            .as_ref()
            .is_some_and(|status| permission_flag(status, "screen_recording"));
        loop {
            if let Some(structured) = crate::serve::send_request(&socket, &req)
                .ok()
                .filter(|r| r.ok)
                .and_then(|r| r.result)
                .and_then(|res| res.get("structuredContent").cloned())
            {
                ax = permission_flag(&structured, "accessibility");
                sr = permission_flag(&structured, "screen_recording");
                if ax && sr {
                    break;
                }
            }
            // `send_request` failing (None / !ok) means the daemon is
            // mid-restart (re-exec) or briefly down — keep polling.
            // `send_request` の失敗（None / ok でない）は、デーモンが再起動（再実行）中か一時的に
            // 落ちていることを意味するので、ポーリングを続ける。
            if std::time::Instant::now() >= poll_deadline {
                break;
            }
            std::thread::sleep(std::time::Duration::from_secs(2));
        }
        if !(ax && sr) {
            let missing = match (ax, sr) {
                (false, false) => "Accessibility + Screen Recording",
                (false, true) => "Accessibility",
                (true, false) => "Screen Recording",
                (true, true) => unreachable!(),
            };
            println!("\n⚠️  Timed out waiting on: {missing}.");
            println!(
                "Approve {app_name} in System Settings \u{2192} Privacy & Security, then \
                 re-run `{cli_name} permissions grant`."
            );
            if !sr {
                println!(
                    "If {app_name} is missing from Screen & System Audio Recording, click +, \
                     add {app_path}, enable it, then re-run the command."
                );
            }
            process::exit(1);
        }

        println!("\nAccessibility and Screen Recording are granted.");
        println!(
            "macOS may now ask {app_name} to bypass the system private window picker and \
             directly access your screen and audio. This is the expected consent for exact \
             screenshots and recordings without a picker. Qwen Cua Driver's current recorder \
             captures screen video only; it does not enable system-audio capture. This \
             consent does not authorize browser profiles, browser data, or CDP attachment."
        );
        println!("Choose Allow to request and verify direct capture now…");

        let direct_status = request_permissions_via_launchservices(true).ok();
        if direct_status
            .as_ref()
            .is_some_and(permission_grant_is_ready)
        {
            println!(
                "\n✅ {app_name} has Accessibility, Screen Recording, and direct capture access. You're set."
            );
            return;
        }

        eprintln!("\n❌ {app_name} still cannot use direct ScreenCaptureKit capture.");
        if direct_status
            .as_ref()
            .is_some_and(permission_grant_needs_direct_capture)
        {
            eprintln!(
                "Screen Recording is granted, but the private-window-picker bypass consent \
                 was denied or the live probe failed."
            );
        }
        eprintln!(
            "In System Settings \u{2192} Privacy & Security \u{2192} Screen & System Audio Recording, \
             allow {app_name} ({bundle_id}), then re-run `{cli_name} permissions grant`."
        );
        eprintln!("If it is already allowed, reset the stale decision and retry:");
        eprintln!("  tccutil reset ScreenCapture {bundle_id}");
        eprintln!("  {cli_name} stop");
        eprintln!("  {cli_name} permissions grant");
        process::exit(1);
    }
    #[cfg(not(target_os = "macos"))]
    {
        eprintln!("`qwen-cua-driver permissions grant` is macOS-only.");
        process::exit(1);
    }
}

/// `qwen-cua-driver check-update [--json] [--no-cache]` — pure check, never installs.
///
/// Mirror of the `check_for_update` MCP tool. Both routes call into
/// [`crate::version_check::check_update_state`] so the CLI and MCP
/// surfaces never disagree on which release is "latest".
///
/// Exit codes (mirror `brew outdated` / `npm outdated`):
///   * `0` — the check itself succeeded (regardless of `update_available`)
///   * `1` — the check failed (network down, parse error, GitHub 5xx)
///
/// We deliberately do NOT use a non-zero exit to mean "outdated" — that
/// would conflict with every shell script's "non-zero means error"
/// assumption. Hermes parses JSON; humans read text; the signal lives in
/// the payload.
///
/// 日本語
/// 更新の確認だけを行い、インストールは決してしない。
///
/// MCP ツール `check_for_update` と対になり、両方とも
/// [`crate::version_check::check_update_state`] を呼ぶので、CLI と MCP で「最新」のリリースの
/// 判断が食い違うことはない。
///
/// 終了コード（`brew outdated` / `npm outdated` にならう）:
///   * `0` — 確認自体が成功した（`update_available` の値には関係しない）
///   * `1` — 確認に失敗した（ネットワーク断、解析エラー、GitHub の 5xx）
///
/// 「古い」ことを 0 以外の終了コードで表すことは意図的にしない。シェルスクリプトの「0 以外は
/// エラー」という前提と衝突するため。Hermes は JSON を解析し、人はテキストを読む。判断材料は
/// 出力内容の中にある。
pub fn run_check_update_cmd(json: bool, no_cache: bool) {
    let state = crate::version_check::check_update_state(no_cache);
    crate::version_check::capture_update_state(&state, crate::telemetry::UpdateCheckSource::Cli);

    if json {
        let val = serde_json::to_value(&state).unwrap_or_else(|_| serde_json::json!({}));
        let pretty = serde_json::to_string_pretty(&val).unwrap_or_else(|_| val.to_string());
        println!("{pretty}");
    } else {
        println!("Current: {}", state.current_version);
        match (&state.latest_version, &state.error) {
            (Some(latest), _) => {
                println!("Latest:  {latest}");
                if state.update_available {
                    println!();
                    println!("Update available. Run `qwen-cua-driver update --apply` to install.");
                    if let Some(url) = &state.release_notes_url {
                        println!("Release notes: {url}");
                    }
                } else {
                    println!();
                    println!("You're on the latest release.");
                }
            }
            (None, Some(err)) => {
                println!("Latest:  <unavailable>");
                println!();
                println!("Could not reach GitHub: {err}");
            }
            (None, None) => {
                // Network failed AND no cache existed — `error` should be set;
                // fall through with a generic message in case it isn't.
                // 通信に失敗し、キャッシュも存在しない。
                // 通常は error が設定されるが、設定されていない場合も後続の汎用メッセージで扱う。
                println!("Latest:  <unavailable>");
            }
        }
    }

    if state.error.is_some() && state.latest_version.is_none() {
        process::exit(1);
    }
}

/// Inspect or persist the release channel. Selection never installs by itself;
/// replacement remains explicit through `qwen-cua-driver update --apply`.
/// （リリースチャンネルを確認・保存する。選ぶだけではインストールは行わず、バイナリの入れ替えは
/// 引き続き `qwen-cua-driver update --apply` で明示的に行う）
///
/// 【補足】`current_channel` は実行中バイナリのバージョン文字列から推定したチャンネル（判定できなければ
/// development）。保存したチャンネルと異なれば update --apply を促す。
pub fn run_channel_cmd(subcommand: &str, value: Option<&str>, json: bool) {
    let result = match subcommand {
        "status" => crate::release_channel::selected(),
        "set" => {
            let channel = value
                .unwrap_or_default()
                .parse::<crate::release_channel::ReleaseChannel>()
                .unwrap_or_else(|error| {
                    eprintln!("{error}");
                    process::exit(64);
                });
            if let Err(error) = crate::release_channel::set(channel) {
                eprintln!("Failed to save release channel: {error}");
                process::exit(1);
            }
            Ok(channel)
        }
        _ => unreachable!("validated by parse_command"),
    };

    let selected = result.unwrap_or_else(|error| {
        eprintln!("Failed to read release channel: {error}");
        eprintln!(
            "Repair it with `qwen-cua-driver channel set stable` or `qwen-cua-driver channel set nightly`."
        );
        process::exit(1);
    });
    let current = crate::release_channel::ReleaseChannel::from_version(env!("CARGO_PKG_VERSION"));

    if json {
        println!(
            "{}",
            serde_json::json!({
                "selected_channel": selected.as_str(),
                "current_channel": current.map(|channel| channel.as_str()),
                "current_version": env!("CARGO_PKG_VERSION"),
            })
        );
    } else {
        println!("Selected channel: {selected}");
        match current {
            Some(channel) => println!("Current channel:  {channel}"),
            None => println!("Current channel:  development"),
        }
        if subcommand == "set" && current != Some(selected) {
            println!(
                "Run `qwen-cua-driver update --apply` to install the latest {selected} release."
            );
        }
    }
}

// 【補足】`dump-docs` 用に、CLI の全サブコマンドの説明・引数・オプションを JSON 文書として組み立てる。
// run_dump_docs_with_type() から呼ばれる。--help の文面と内容をそろえておく必要がある。
fn cli_docs_json() -> serde_json::Value {
    let cli_name = crate::bundle::cli_name();
    let app_name = crate::bundle::app_name();
    let no_args: Vec<serde_json::Value> = Vec::new();
    let no_options: Vec<serde_json::Value> = Vec::new();
    let no_flags: Vec<serde_json::Value> = Vec::new();
    let no_subcommands: Vec<serde_json::Value> = Vec::new();

    serde_json::json!({
        "name": cli_name,
        "version": env!("CARGO_PKG_VERSION"),
        "abstract": "Cross-platform computer-use automation driver.",
        "commands": [
            {
                "name": "mcp",
                "abstract": "Run the stdio MCP server.",
                "discussion": format!("On Windows and Linux, bare {cli_name} mcp owns its runtime directly and shuts it down on stdin EOF. On macOS it proxies to {app_name}.app so desktop permissions retain the app identity. Pass --direct to make the macOS MCP process own the runtime and TCC attribution, or --socket to select an explicit daemon endpoint."),
                "arguments": no_args,
                "options": [
                    {"name":"socket","short_name":null,"help":"Select an explicit daemon socket or named-pipe endpoint.","type":"String","default_value":null,"is_optional":true},
                    {"name":"host-bundle-id","short_name":null,"help":"Advisory host bundle id label echoed in check_permissions output (embedded mode).","type":"String","default_value":null,"is_optional":true},
                    {"name":"cursor-theme","short_name":null,"help":"Select an installed cursor theme id.","type":"String","default_value":"cua.default","is_optional":true},
                    {"name":"cursor-reduced-motion","short_name":null,"help":"Follow the OS setting, force still frames, or allow animation: auto, on, or off.","type":"String","default_value":"auto","is_optional":true},
                    {"name":"grant","short_name":null,"help":"Pre-authorize a residual standard-mode boundary for a newly launched runtime. Repeatable; supported value: existing-profile.","type":"String","default_value":null,"is_optional":true,"is_repeatable":true}
                ],
                "flags": [
                    {"name":"direct","short_name":null,"help":"Own the runtime in this MCP process; mutually exclusive with --socket.","default_value":false},
                    {"name":"claude-code-computer-use-compat","short_name":null,"help":"Accepted for older Claude Code setup snippets; no standalone screenshot tool — use get_window_state for window screenshots.","default_value":false},
                    {"name":"embedded","short_name":null,"help":"Declare embedding-host mode. Without --direct, require the host's private service through --socket instead of auto-launching the standalone app.","default_value":false}
                ],
                "subcommands": no_subcommands
            },
            {
                "name": "list-tools",
                "abstract": "List every registered MCP tool with a one-line description.",
                "discussion": "",
                "arguments": no_args,
                "options": no_options,
                "flags": no_flags,
                "subcommands": no_subcommands
            },
            {
                "name": "describe",
                "abstract": "Print a tool's full description and JSON input schema.",
                "discussion": "",
                "arguments": [{"name":"tool-name","help":"Name of the MCP tool to describe.","type":"String","is_optional":false}],
                "options": no_options,
                "flags": no_flags,
                "subcommands": no_subcommands
            },
            {
                "name": "call",
                "abstract": "Invoke an MCP tool through the running daemon.",
                "discussion": "Requires a Qwen Cua Driver daemon. JSON arguments may be passed as a positional JSON object or through stdin.",
                "arguments": [
                    {"name":"tool-name","help":"Name of the MCP tool to invoke.","type":"String","is_optional":false},
                    {"name":"json-args","help":"JSON object for the tool input schema. If omitted, stdin is read when piped.","type":"String","is_optional":true}
                ],
                "options": [
                    {"name":"screenshot-out-file","short_name":null,"help":"Write the first image content block from the response to this path.","type":"String","default_value":null,"is_optional":true},
                    {"name":"socket","short_name":null,"help":"Override the daemon socket or named-pipe path.","type":"String","default_value":null,"is_optional":true}
                ],
                "flags": no_flags,
                "subcommands": no_subcommands
            },
            {
                "name": "serve",
                "abstract": "Run Qwen Cua Driver as a long-running daemon.",
                "discussion": "The daemon owns per-process state such as element-index caches, recording state, and cursor overlay state.",
                "arguments": no_args,
                "options": [
                    {"name":"socket","short_name":null,"help":"Override the daemon socket or named-pipe path.","type":"String","default_value":null,"is_optional":true},
                    {"name":"pid-file","short_name":null,"help":"Override the pid-file path on Unix targets.","type":"String","default_value":null,"is_optional":true},
                    {"name":"permission-mode","short_name":null,"help":"Immutable agent authorization mode: standard, bounded, or unrestricted.","type":"String","default_value":"standard","is_optional":true},
                    {"name":"grant","short_name":null,"help":"Pre-authorize a residual standard-mode boundary. Repeatable; supported value: existing-profile.","type":"String","default_value":null,"is_optional":true,"is_repeatable":true},
                    {"name":"capability-manifest","short_name":null,"help":"Optional narrow-only tool/resource ceiling; required in bounded mode.","type":"String","default_value":null,"is_optional":true},
                    {"name":"session-policy","short_name":null,"help":"Deprecated alias for capability-manifest.","type":"String","default_value":null,"is_optional":true},
                    {"name":"host-bundle-id","short_name":null,"help":"Advisory host bundle id label echoed in check_permissions output (embedded mode).","type":"String","default_value":null,"is_optional":true}
                ],
                "flags": [
                    {"name":"dangerously-bypass-approvals","short_name":null,"help":"Select unrestricted mode and acknowledge its risk.","default_value":false},
                    {"name":"approve-capability-manifest","short_name":null,"help":"Trusted-launcher confirmation that the exact capability manifest was reviewed.","default_value":false},
                    {"name":"approve-session-policy","short_name":null,"help":"Deprecated alias for approve-capability-manifest.","default_value":false},
                    {"name":"no-permissions-gate","short_name":null,"help":"Skip the macOS first-launch permissions gate.","default_value":false},
                    {"name":"embedded","short_name":null,"help":"Run embedded inside a host app: inherit the host's TCC grants, never prompt or relaunch. Also CUA_DRIVER_EMBEDDED=1.","default_value":false},
                    {"name":"no-overlay","short_name":null,"help":"Disable the agent cursor overlay for this daemon.","default_value":false},
                    {"name":"no-pip","short_name":null,"help":"Disable local live window previews on macOS.","default_value":false}
                ],
                "subcommands": no_subcommands
            },
            {
                "name": "stop",
                "abstract": "Ask the running daemon to exit gracefully.",
                "discussion": "",
                "arguments": no_args,
                "options": [{"name":"socket","short_name":null,"help":"Override the daemon socket or named-pipe path.","type":"String","default_value":null,"is_optional":true}],
                "flags": no_flags,
                "subcommands": no_subcommands
            },
            {
                "name": "revoke",
                "abstract": "Revoke one or all live authorization/session scopes.",
                "discussion": "Revocation is deny-only and never accepts an approval token.",
                "arguments": no_args,
                "options": [
                    {"name":"session","short_name":null,"help":"Exact session id to stop and revoke.","type":"String","default_value":null,"is_optional":true},
                    {"name":"socket","short_name":null,"help":"Override the daemon socket or named-pipe path.","type":"String","default_value":null,"is_optional":true}
                ],
                "flags": [
                    {"name":"all","short_name":null,"help":"Stop and revoke every live session.","default_value":false}
                ],
                "subcommands": no_subcommands
            },
            {
                "name": "status",
                "abstract": "Report whether a Qwen Cua Driver daemon is running.",
                "discussion": "",
                "arguments": no_args,
                "options": [
                    {"name":"socket","short_name":null,"help":"Override the daemon socket or named-pipe path.","type":"String","default_value":null,"is_optional":true},
                    {"name":"pid-file","short_name":null,"help":"Override the pid-file path on Unix targets.","type":"String","default_value":null,"is_optional":true}
                ],
                "flags": no_flags,
                "subcommands": no_subcommands
            },
            {
                "name": "mcp-config",
                "abstract": "Print client-specific connection guidance (MCP config where supported).",
                "discussion": "Supported clients include claude, codex, cursor, antigravity, openclaw, opencode, hermes, pi, prime-agent, qwen, droid, and zcode.",
                "arguments": no_args,
                "options": [{"name":"client","short_name":null,"help":"Client name to print configuration for.","type":"String","default_value":null,"is_optional":true}],
                "flags": no_flags,
                "subcommands": no_subcommands
            },
            {
                "name": "recording",
                "abstract": "Control trajectory recording on a running daemon.",
                "discussion": "Recording state lives in the required daemon and survives client reconnects.",
                "arguments": no_args,
                "options": [{"name":"socket","short_name":null,"help":"Override the daemon socket or named-pipe path.","type":"String","default_value":null,"is_optional":true}],
                "flags": no_flags,
                "subcommands": [
                    {
                        "name":"start",
                        "abstract":"Start trajectory recording to a directory.",
                        "discussion":"",
                        "arguments":[{"name":"output-dir","help":"Directory to write turn folders into.","type":"String","is_optional":false}],
                        "options":[],
                        "flags":[],
                        "subcommands":[]
                    },
                    {
                        "name":"stop",
                        "abstract":"Stop trajectory recording.",
                        "discussion":"",
                        "arguments":[],
                        "options":[],
                        "flags":[],
                        "subcommands":[]
                    },
                    {
                        "name":"status",
                        "abstract":"Print the current recording state.",
                        "discussion":"",
                        "arguments":[],
                        "options":[],
                        "flags":[],
                        "subcommands":[]
                    },
                    {
                        "name":"render",
                        "abstract":"Render a recorded trajectory directory to an MP4.",
                        "discussion":"This pure file-to-file path does not require a running daemon.",
                        "arguments":[
                            {"name":"input-dir","help":"Trajectory directory containing recorded turn folders.","type":"String","is_optional":false},
                            {"name":"out-mp4","help":"Output MP4 path.","type":"String","is_optional":false}
                        ],
                        "options":[{"name":"scale","short_name":null,"help":"Scale factor for rendered frames.","type":"Number","default_value":null,"is_optional":true}],
                        "flags":[{"name":"no-zoom","short_name":null,"help":"Disable cursor/action zoom effects in the rendered video.","default_value":false}],
                        "subcommands":[]
                    }
                ]
            },
            {
                "name": "config",
                "abstract": "Read or mutate persistent driver configuration.",
                "discussion": "Without a subcommand, prints the full config.",
                "arguments": no_args,
                "options": [{"name":"socket","short_name":null,"help":"Override the daemon socket or named-pipe path.","type":"String","default_value":null,"is_optional":true}],
                "flags": no_flags,
                "subcommands": [
                    {"name":"show","abstract":"Print the full config.","discussion":"","arguments":[],"options":[],"flags":[],"subcommands":[]},
                    {"name":"get","abstract":"Print one config key.","discussion":"","arguments":[{"name":"key","help":"Config key to read.","type":"String","is_optional":false}],"options":[],"flags":[],"subcommands":[]},
                    {"name":"set","abstract":"Set one config key.","discussion":"","arguments":[{"name":"key","help":"Config key to write.","type":"String","is_optional":false},{"name":"value","help":"Value to store.","type":"String","is_optional":false}],"options":[],"flags":[],"subcommands":[]},
                    {"name":"reset","abstract":"Reset config to defaults.","discussion":"","arguments":[],"options":[],"flags":[],"subcommands":[]}
                ]
            },
            {
                "name": "telemetry",
                "abstract": "Inspect or change content-free product telemetry.",
                "discussion": "Telemetry is default-on. Disable retains the pseudonymous installation ID; reset-id erases the ID and event markers while preserving the preference.",
                "arguments": no_args,
                "options": no_options,
                "flags": no_flags,
                "subcommands": [
                    {"name":"enable","abstract":"Persistently enable telemetry.","discussion":"","arguments":[],"options":[],"flags":[],"subcommands":[]},
                    {"name":"disable","abstract":"Persistently disable every telemetry request.","discussion":"Retains the local installation ID.","arguments":[],"options":[],"flags":[],"subcommands":[]},
                    {"name":"status","abstract":"Show the effective setting and redacted identity state.","discussion":"","arguments":[],"options":[],"flags":[{"name":"json","short_name":null,"help":"Emit JSON.","default_value":false}],"subcommands":[]},
                    {"name":"reset-id","abstract":"Erase the installation ID and event markers.","discussion":"The persisted enabled/disabled preference is retained.","arguments":[],"options":[],"flags":[],"subcommands":[]},
                    {"name":"inspect","abstract":"Build a fixed event payload without sending it.","discussion":"The distinct ID is replaced with a redacted placeholder.","arguments":[{"name":"event","help":"Fixed telemetry event name.","type":"String","is_optional":false}],"options":[],"flags":[{"name":"json","short_name":null,"help":"Emit JSON.","default_value":true}],"subcommands":[]}
                ]
            },
            {
                "name": "check-update",
                "abstract": "Check whether a newer qwen-cua-driver release is available.",
                "discussion": "Read-only. Uses the same update-state payload as the check_for_update MCP tool.",
                "arguments": no_args,
                "options": no_options,
                "flags": [
                    {"name":"json","short_name":null,"help":"Emit a machine-readable JSON payload.","default_value":false},
                    {"name":"no-cache","short_name":null,"help":"Skip the 20-hour on-disk cache and force a GitHub request.","default_value":false}
                ],
                "subcommands": no_subcommands
            },
            {
                "name": "update",
                "abstract": "Check for an update and optionally apply it.",
                "discussion": "The apply path delegates to the canonical platform installer scripts.",
                "arguments": no_args,
                "options": no_options,
                "flags": [
                    {"name":"apply","short_name":null,"help":"Download and install the latest release when one is available.","default_value":false},
                    {"name":"json","short_name":null,"help":"Emit the structured update-state payload.","default_value":false}
                ],
                "subcommands": no_subcommands
            },
            {
                "name": "channel",
                "abstract": "Inspect or change the stable/nightly update channel.",
                "discussion": "Selection is persistent but never installs by itself; use qwen-cua-driver update --apply after changing it.",
                "arguments": no_args,
                "options": no_options,
                "flags": no_flags,
                "subcommands": [
                    {"name":"status","abstract":"Show selected and current release channels.","discussion":"","arguments":[],"options":[],"flags":[{"name":"json","short_name":null,"help":"Emit machine-readable channel state.","default_value":false}],"subcommands":[]},
                    {"name":"set","abstract":"Save stable or nightly as the update channel.","discussion":"","arguments":[{"name":"channel","help":"stable or nightly","type":"String","is_optional":false}],"options":[],"flags":[{"name":"json","short_name":null,"help":"Emit machine-readable channel state.","default_value":false}],"subcommands":[]}
                ]
            },
            {
                "name": "doctor",
                "abstract": "Run platform-aware diagnostic probes.",
                "discussion": "Exit code is non-zero when any probe is an error.",
                "arguments": no_args,
                "options": no_options,
                "flags": [{"name":"json","short_name":null,"help":"Emit the probe report as JSON.","default_value":false}],
                "subcommands": no_subcommands
            },
            {
                "name": "diagnose",
                "abstract": "Print a pasteable install-layout and permission-attribution report.",
                "discussion": "",
                "arguments": no_args,
                "options": no_options,
                "flags": no_flags,
                "subcommands": no_subcommands
            },
            {
                "name": "autostart",
                "abstract": "Manage platform-native daemon autostart.",
                "discussion": "Windows registers a logon Scheduled Task. macOS and Linux currently print manual-recipe guidance.",
                "arguments": no_args,
                "options": no_options,
                "flags": no_flags,
                "subcommands": [
                    {"name":"enable","abstract":"Register the autostart entry.","discussion":"","arguments":[],"options":[],"flags":[],"subcommands":[]},
                    {"name":"disable","abstract":"Remove the autostart entry.","discussion":"","arguments":[],"options":[],"flags":[],"subcommands":[]},
                    {"name":"status","abstract":"Print whether autostart is registered and running.","discussion":"`not-registered` is emitted only when Task Scheduler explicitly reports that the named task does not exist. If the task cannot be inspected, the command exits non-zero and reports `permission-denied` or `unknown` together with the original diagnostic.","arguments":[],"options":[],"flags":[],"subcommands":[]},
                    {"name":"kick","abstract":"Start the autostart entry now without re-logging.","discussion":"","arguments":[],"options":[],"flags":[],"subcommands":[]}
                ]
            },
            {
                "name": "skills",
                "abstract": "Install, update, inspect, or remove the optional agent skill pack.",
                "discussion": "The install script never touches agent skill directories automatically.",
                "arguments": no_args,
                "options": no_options,
                "flags": no_flags,
                "subcommands": [
                    {"name":"install","abstract":"Fetch the versioned skill pack and link detected agents.","discussion":"","arguments":[],"options":[{"name":"agent","short_name":null,"help":"Restrict linking to one agent.","type":"String","default_value":null,"is_optional":true},{"name":"from","short_name":null,"help":"Fetch from a source such as main instead of the tagged release.","type":"String","default_value":null,"is_optional":true}],"flags":[{"name":"all-platforms","short_name":null,"help":"Keep platform-specific skill files for every platform.","default_value":false}],"subcommands":[]},
                    {"name":"update","abstract":"Refresh the local skill pack and links.","discussion":"","arguments":[],"options":[],"flags":[],"subcommands":[]},
                    {"name":"uninstall","abstract":"Remove agent skill links.","discussion":"","arguments":[],"options":[],"flags":[{"name":"all","short_name":null,"help":"Also delete the local skill-pack copy.","default_value":false}],"subcommands":[]},
                    {"name":"status","abstract":"Report local skill-pack and per-agent link state.","discussion":"","arguments":[],"options":[],"flags":[],"subcommands":[]},
                    {"name":"path","abstract":"Print the local skill-pack path.","discussion":"","arguments":[],"options":[],"flags":[],"subcommands":[]}
                ]
            },
            {
                "name": "manifest",
                "abstract": "Emit a stable JSON description of the CLI surface.",
                "discussion": "Consumers can use this instead of hardcoding launch arguments such as the MCP invocation.",
                "arguments": no_args,
                "options": no_options,
                "flags": [{"name":"pretty","short_name":"p","help":"Pretty-print JSON.","default_value":false}],
                "subcommands": no_subcommands
            },
            {
                "name": "cursor-theme",
                "abstract": "Validate, compile, inspect, preview, install, or remove a local cursor theme.",
                "discussion": "This is a trusted local authoring workflow. Agent-facing tools may select an installed theme id, but cannot install source or compiled theme data.",
                "arguments": no_args,
                "options": no_options,
                "flags": no_flags,
                "subcommands": [
                    {"name":"validate","abstract":"Validate a bounded dotLottie source archive.","discussion":"","arguments":[{"name":"source","help":"Path to the source .lottie archive.","type":"String","is_optional":false}],"options":[],"flags":[{"name":"development","short_name":null,"help":"Allow the reserved com.example development namespace.","default_value":false}],"subcommands":[]},
                    {"name":"build","abstract":"Compile a validated dotLottie archive into a bounded .cua-theme artifact.","discussion":"","arguments":[{"name":"source","help":"Path to the source .lottie archive.","type":"String","is_optional":false}],"options":[{"name":"output","short_name":null,"help":"Output .cua-theme path.","type":"String","default_value":null,"is_optional":false}],"flags":[{"name":"development","short_name":null,"help":"Allow the reserved com.example development namespace.","default_value":false}],"subcommands":[]},
                    {"name":"inspect","abstract":"Inspect metadata in a compiled .cua-theme artifact.","discussion":"","arguments":[{"name":"theme","help":"Path to the compiled .cua-theme artifact.","type":"String","is_optional":false}],"options":[],"flags":[{"name":"json","short_name":null,"help":"Emit machine-readable JSON.","default_value":false}],"subcommands":[]},
                    {"name":"preview","abstract":"Render a compiled theme's representative still frames to a directory.","discussion":"","arguments":[{"name":"theme","help":"Path to the compiled .cua-theme artifact.","type":"String","is_optional":false}],"options":[{"name":"output","short_name":null,"help":"Preview output directory.","type":"String","default_value":null,"is_optional":false}],"flags":[],"subcommands":[]},
                    {"name":"install","abstract":"Install a compiled theme into the current user's theme store.","discussion":"","arguments":[{"name":"theme","help":"Path to the compiled .cua-theme artifact.","type":"String","is_optional":false}],"options":[],"flags":[],"subcommands":[]},
                    {"name":"list","abstract":"List the built-in and installed cursor themes.","discussion":"","arguments":[],"options":[],"flags":[{"name":"json","short_name":null,"help":"Emit machine-readable JSON.","default_value":false}],"subcommands":[]},
                    {"name":"uninstall","abstract":"Remove a custom theme from the current user's theme store.","discussion":"The built-in cua.default theme cannot be removed.","arguments":[{"name":"theme-id","help":"Installed custom theme id.","type":"String","is_optional":false}],"options":[],"flags":[],"subcommands":[]}
                ]
            },
            {
                "name": "dump-docs",
                "abstract": "Output machine-readable CLI and MCP documentation JSON.",
                "discussion": "Used by the docs generator to keep reference pages in sync with the live binary.",
                "arguments": no_args,
                "options": [{"name":"type","short_name":null,"help":"Which docs to emit: all, cli, or mcp.","type":"String","default_value":"all","is_optional":true}],
                "flags": [{"name":"pretty","short_name":"p","help":"Pretty-print JSON.","default_value":false}],
                "subcommands": no_subcommands
            }
        ]
    })
}

/// Output documentation as JSON.  `doc_type` is one of:
/// - `"mcp"` — only MCP tool docs (`{version, tools: [...]}`)
/// - `"cli"` — CLI docs
/// - `"all"` — `{cli, mcp}` matching Swift `CombinedDocs`
///
/// 日本語
/// ドキュメントを JSON で出力する。`doc_type` は次のいずれか:
/// - `"mcp"` — MCP ツールのドキュメントのみ（`{version, tools: [...]}`）
/// - `"cli"` — CLI のドキュメント
/// - `"all"` — Swift の `CombinedDocs` と同じ `{cli, mcp}`（未知の値もこれとして扱う）
pub fn run_dump_docs_with_type(tools_list: &serde_json::Value, pretty: bool, doc_type: &str) {
    // Each MCP tool: `{name, description, input_schema}` (Swift's MCPToolDoc
    // shape — Rust adds read_only/destructive/idempotent as intentional
    // extras).
    // 各 MCP ツールの項目は、Swift の MCPToolDoc と同じ name、description、input_schema を持つ。
    // Rust 版では追加情報として read_only、destructive、idempotent も意図的に出力する。
    let tools: Vec<serde_json::Value> = tools_list
        .get("tools")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .map(|tool| {
            let annotations = tool.get("annotations").unwrap_or(&serde_json::Value::Null);
            serde_json::json!({
                "name":         tool.get("name").cloned().unwrap_or(serde_json::Value::Null),
                "description":  tool.get("description").cloned().unwrap_or(serde_json::Value::String(String::new())),
                "input_schema": tool.get("inputSchema").cloned().unwrap_or_else(|| serde_json::json!({"type": "object"})),
                "read_only":    annotations.get("readOnlyHint").cloned().unwrap_or(serde_json::Value::Bool(false)),
                "destructive":  annotations.get("destructiveHint").cloned().unwrap_or(serde_json::Value::Bool(false)),
                "idempotent":   annotations.get("idempotentHint").cloned().unwrap_or(serde_json::Value::Bool(false)),
            })
        })
        .collect();
    let mcp = serde_json::json!({
        "version": env!("CARGO_PKG_VERSION"),
        "tools":   tools,
    });

    let cli_docs = cli_docs_json();

    let doc = match doc_type {
        "cli" => cli_docs,
        "mcp" => mcp,
        _ => serde_json::json!({ "cli": cli_docs, "mcp": mcp }),
    };
    let out = if pretty {
        serde_json::to_string_pretty(&doc)
    } else {
        serde_json::to_string(&doc)
    };
    println!("{}", out.unwrap_or_else(|_| "{}".into()));
}

/// `qwen-cua-driver diagnose` — print a paste-able bundle-path / install-layout / TCC report.
///
/// Mirrors Swift `DiagnoseCommand`. Covers:
///   - running process identity (path, pid, version)
///   - codesign info (cdhash, team-id, authority) via `codesign -dvvv`
///   - AX + screen recording TCC status (check_permissions tool)
///   - install layout (/Applications/QwenCuaDriver.app, ~/.local/bin/qwen-cua-driver)
///   - TCC DB rows for the Qwen bundle id (sqlite3, best-effort)
///   - config + state paths with existence booleans
///
/// 日本語
/// バンドルのパス、インストール構成、TCC の状態を、そのまま貼り付けられるレポートとして出力する
/// （不具合報告に添付する用途）。
///
/// Swift の `DiagnoseCommand` に相当する。含める内容:
///   - 実行中プロセスの識別情報（パス、pid、バージョン）
///   - `codesign -dvvv` による署名情報（cdhash、team-id、authority）
///   - アクセシビリティと画面収録の TCC 状態（check_permissions ツール）
///   - インストール構成（/Applications/QwenCuaDriver.app、~/.local/bin/qwen-cua-driver）
///   - Qwen のバンドル ID に対する TCC データベースの行（sqlite3 を使用、可能な範囲で）
///   - 設定と状態のパス、およびそれぞれ存在するかの真偽値
///
/// 【補足】各セクションは下の `diagnose_*_section()` が文字列で返し、空行区切りで連結して表示する。
pub fn run_diagnose_cmd() {
    let sections = [
        diagnose_runtime_section(),
        diagnose_signature_section(),
        diagnose_tcc_section(),
        diagnose_install_layout_section(),
        diagnose_tcc_db_section(),
        diagnose_config_paths_section(),
    ];
    println!("{}", sections.join("\n\n"));
}

fn diagnose_runtime_section() -> String {
    let exe = std::env::current_exe()
        .ok()
        .and_then(|p| p.to_str().map(str::to_owned))
        .unwrap_or_else(|| "<unknown>".into());
    let argv0 = std::env::args()
        .next()
        .unwrap_or_else(|| "<unknown>".into());
    let pid = std::process::id();
    let version = env!("CARGO_PKG_VERSION");
    format!(
        "## running process\n\
         version:        {version}\n\
         argv[0]:        {argv0}\n\
         executablePath: {exe}\n\
         pid:            {pid}"
    )
}

fn diagnose_signature_section() -> String {
    let exe = std::env::current_exe()
        .ok()
        .and_then(|p| p.to_str().map(str::to_owned))
        .unwrap_or_default();

    let out = std::process::Command::new("codesign")
        .args(["-dvvv", &exe])
        .output();

    let mut cdhash = "<unknown>".to_owned();
    let mut team_id = "<none — ad-hoc signed?>".to_owned();
    let mut authority = "<none — ad-hoc signed?>".to_owned();

    if let Ok(out) = out {
        // codesign prints to stderr
        // codesign は標準エラー出力に書き出す。
        let text = String::from_utf8_lossy(&out.stderr);
        for line in text.lines() {
            if let Some(rest) = line.strip_prefix("CDHash=") {
                cdhash = rest.trim().to_owned();
            } else if let Some(rest) = line.strip_prefix("TeamIdentifier=") {
                team_id = rest.trim().to_owned();
            } else if let Some(rest) = line.strip_prefix("Authority=") {
                // Only take the first (leaf certificate) authority line.
                // 証明機関を示す行のうち、末端の証明書に対応する先頭行だけを使う。
                if authority == "<none — ad-hoc signed?>" {
                    authority = rest.trim().to_owned();
                }
            }
        }
    }

    format!(
        "## running process signature\n\
         cdhash:    {cdhash}\n\
         teamID:    {team_id}\n\
         authority: {authority}"
    )
}

// 【補足】TCC の状態はデーモン経由でのみ問い合わせる（理由は run_permissions_status() の説明と同じで、
// この CLI プロセス自身で調べると端末側の権限が出てしまうため）。デーモンが無ければ unknown と表示する。
fn diagnose_tcc_section() -> String {
    let socket = crate::serve::default_socket_path();
    let status = crate::serve::is_daemon_listening(&socket)
        .then(|| crate::serve::DaemonRequest {
            method: "call".into(),
            name: Some("check_permissions".into()),
            args: Some(serde_json::json!({ "prompt": false })),
            session_id: None,
            observation_origin: Some(crate::serve::ToolObservationOrigin::Direct),
            client_kind: Some(cua_driver_core::daemon::DaemonClientKind::Cli),
        })
        .and_then(|request| crate::serve::send_request(&socket, &request).ok())
        .filter(|response| response.ok)
        .and_then(|response| response.result)
        .and_then(|result| result.get("structuredContent").cloned());
    let display = |key: &str| {
        status
            .as_ref()
            .and_then(|value| value.get(key))
            .and_then(serde_json::Value::as_bool)
            .map(|value| value.to_string())
            .unwrap_or_else(|| "unknown (daemon unavailable)".to_owned())
    };
    let ax = display("accessibility");
    let sr = display("screen_recording");
    let direct = status
        .as_ref()
        .and_then(|value| value.get("direct_capture_status"))
        .and_then(serde_json::Value::as_str)
        .unwrap_or("unknown (daemon unavailable)");

    format!(
        "## tcc probes (daemon)\n\
         accessibility     (AXIsProcessTrusted): {ax}\n\
         screen recording  (CGPreflightScreenCaptureAccess): {sr}\n\
         direct capture    (prompt-capable probe): {direct}\n\n\
         diagnose is read-only and never runs the direct ScreenCaptureKit probe;\n\
         use `{} permissions grant` to request and verify it explicitly.",
        crate::bundle::cli_name()
    )
}

fn diagnose_install_layout_section() -> String {
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".into());
    let mut lines = vec!["## install layout".to_owned()];

    let app_path = crate::bundle::app_bundle_path();
    let app_exists = std::path::Path::new(&app_path).exists();
    lines.push(format!("bundle:  {app_path}   exists={app_exists}"));
    if app_exists {
        // Codesign info for the bundle.
        // バンドルのコード署名情報。
        if let Ok(out) = std::process::Command::new("codesign")
            .args(["-dvvv", &app_path])
            .output()
        {
            let text = String::from_utf8_lossy(&out.stderr);
            let mut cdhash = "<unknown>";
            let mut team_id = "<none>";
            let mut authority = "<none>";
            for line in text.lines() {
                if let Some(r) = line.strip_prefix("CDHash=") {
                    cdhash = r.trim();
                } else if let Some(r) = line.strip_prefix("TeamIdentifier=") {
                    team_id = r.trim();
                } else if line.starts_with("Authority=") && authority == "<none>" {
                    authority = line.trim_start_matches("Authority=").trim();
                }
            }
            lines.push(format!("  cdhash:    {cdhash}"));
            lines.push(format!("  teamID:    {team_id}"));
            lines.push(format!("  authority: {authority}"));
        }
    }

    let cli_paths = [
        (
            "symlink",
            format!("{home}/.local/bin/{}", crate::bundle::cli_name()),
        ),
        (
            "legacy symlink",
            format!("/usr/local/bin/{}", crate::bundle::cli_name()),
        ),
    ];
    for (label, path) in &cli_paths {
        let exists = std::path::Path::new(path).exists();
        lines.push(format!("{label}: {path}   exists={exists}"));
        if exists {
            if let Ok(target) = std::fs::read_link(path) {
                lines.push(format!("  resolves to: {}", target.display()));
            }
        }
    }

    let stale = format!("{home}/Applications/{}.app", crate::bundle::app_name());
    if std::path::Path::new(&stale).exists() {
        lines.push(format!(
            "stale:   {stale}   \u{2190} old install-local.sh path, consider removing"
        ));
    }

    lines.join("\n")
}

// 【補足】ユーザー領域の TCC.db（macOS の権限付与記録の SQLite DB）を sqlite3 コマンドで直接読む。
// bundle_id はビルド時に決まる固定値なので SQL に埋め込んでも注入の心配はない。システム側の DB は
// フルディスクアクセス（FDA）が無いと読めないため、「可能な範囲で」の診断情報にとどまる。
fn diagnose_tcc_db_section() -> String {
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".into());
    let db = format!("{home}/Library/Application Support/com.apple.TCC/TCC.db");
    let bundle_id = crate::bundle::bundle_id();
    let sql = format!(
        "SELECT service, client, client_type, auth_value, auth_reason, \
         hex(csreq) AS csreq_hex FROM access WHERE client='{bundle_id}';"
    );

    let mut lines = vec![format!("## tcc database rows for {bundle_id}")];
    lines.push(format!(
        "(reading {db} — best-effort; system TCC DB requires FDA)"
    ));
    lines.push(String::new());

    match std::process::Command::new("sqlite3")
        .args(["-header", "-column", &db, &sql])
        .output()
    {
        Ok(out) => {
            let stdout = String::from_utf8_lossy(&out.stdout);
            let stderr = String::from_utf8_lossy(&out.stderr);
            let trimmed = stdout.trim();
            if !trimmed.is_empty() {
                lines.push(trimmed.to_owned());
            } else if out.status.code() != Some(0) && !stderr.trim().is_empty() {
                lines.push(format!("(sqlite3 failed: {})", stderr.trim()));
            } else {
                lines.push("(no rows — either grants never made it to TCC, or they live".into());
                lines.push(" in the system DB which requires Full Disk Access to read.)".into());
            }
        }
        Err(e) => {
            lines.push(format!("(could not launch sqlite3: {e})"));
        }
    }

    lines.push(String::new());
    lines.push("# auth_value legend: 0=denied  2=allowed".into());
    lines.push("# services: kTCCServiceAccessibility, kTCCServiceScreenCapture".into());
    lines.join("\n")
}

fn diagnose_config_paths_section() -> String {
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".into());
    let paths: &[(&str, String)] = &[
        (
            "user data dir",
            format!("{home}/{}", crate::bundle::user_home_subdirectory()),
        ),
        (
            "config cache",
            format!("{home}/Library/Caches/{}", crate::bundle::state_namespace()),
        ),
        (
            "telemetry id",
            format!(
                "{home}/{}/.telemetry_id",
                crate::bundle::user_home_subdirectory()
            ),
        ),
        (
            "updater plist",
            format!("{home}/Library/LaunchAgents/com.qwencode.qwen_cua_driver_updater.plist"),
        ),
        (
            "daemon plist",
            format!("{home}/Library/LaunchAgents/com.qwencode.qwen_cua_driver_daemon.plist"),
        ),
    ];
    let mut lines = vec!["## config + state paths".to_owned()];
    for (label, path) in paths {
        let exists = std::path::Path::new(path).exists();
        lines.push(format!("{:<18} exists={exists}   {path}", label));
    }
    lines.join("\n")
}

/// `qwen-cua-driver config [show|get|set|reset] [key] [value]`
///
/// Thin daemon-only wrapper around the `get_config` / `set_config` tools.
/// （`get_config` / `set_config` ツールを呼ぶだけの薄いラッパー。デーモンが必要）
pub fn run_config_cmd(
    subcommand: Option<&str>,
    key: Option<&str>,
    value: Option<&str>,
    socket: Option<&str>,
) {
    let socket_path = socket
        .map(str::to_owned)
        .unwrap_or_else(crate::serve::default_socket_path);

    if !crate::serve::is_daemon_listening(&socket_path) {
        eprintln!(
            "Qwen Cua Driver daemon is not running on {socket_path}.\n\
             Start it first with: qwen-cua-driver serve --socket {socket_path}"
        );
        process::exit(1);
    }
    require_compatible_daemon(&socket_path);

    let call = |tool: &str, args: serde_json::Value| -> serde_json::Value {
        let req = crate::serve::DaemonRequest {
            method: "call".into(),
            name: Some(tool.to_owned()),
            args: Some(args),
            session_id: None,
            observation_origin: Some(crate::serve::ToolObservationOrigin::Direct),
            client_kind: Some(cua_driver_core::daemon::DaemonClientKind::Cli),
        };
        let response = crate::serve::send_request(&socket_path, &req).unwrap_or_else(|error| {
            eprintln!("Qwen Cua Driver daemon request on {socket_path} failed: {error}");
            process::exit(1);
        });
        if !response.ok {
            eprintln!(
                "{}",
                response
                    .error
                    .unwrap_or_else(|| format!("daemon rejected {tool}"))
            );
            process::exit(response.exit_code.unwrap_or(1));
        }
        response.result.unwrap_or_else(|| {
            eprintln!("{tool}: daemon returned no result");
            process::exit(1);
        })
    };

    let get_config = || -> serde_json::Value {
        let result = call("get_config", serde_json::json!({}));
        result.get("structuredContent").cloned().unwrap_or_else(|| {
            eprintln!("get_config: no structured content returned");
            process::exit(1);
        })
    };

    match subcommand.unwrap_or("show") {
        "show" | "" => {
            let config = get_config();
            println!(
                "{}",
                serde_json::to_string_pretty(&config).unwrap_or_else(|_| config.to_string())
            );
        }

        "get" => {
            let key = match key {
                Some(k) => k,
                None => {
                    eprintln!("Usage: qwen-cua-driver config get <key>");
                    eprintln!("Keys: capture_mode, max_image_dimension, version, platform");
                    process::exit(64);
                }
            };
            if key == "capture_scope" {
                eprintln!(
                    "config key 'capture_scope' is retired; select a window or desktop target on each action"
                );
                process::exit(64);
            }
            let config = get_config();
            // Support dotted key paths like "agent_cursor.enabled".
            // agent_cursor.enabled のようにドットで区切ったキーパスを扱う。
            let v = if key.contains('.') {
                let (parent, child) = key.split_once('.').unwrap();

                config
                    .get(parent)
                    .and_then(|object| object.get(child))
                    .cloned()
            } else {
                config.get(key).cloned()
            };
            if let Some(v) = v {
                println!(
                    "{}",
                    match &v {
                        serde_json::Value::String(s) => s.clone(),
                        other => other.to_string(),
                    }
                );
            } else {
                eprintln!("Unknown config key: {key}");
                eprintln!("Available keys: capture_mode, max_image_dimension, version, platform, agent_cursor.enabled");
                process::exit(64);
            }
        }

        "set" => {
            let key = match key {
                Some(k) => k,
                None => {
                    eprintln!("Usage: qwen-cua-driver config set <key> <value>");
                    process::exit(64);
                }
            };
            if key == "capture_scope" {
                eprintln!(
                    "config key 'capture_scope' is retired; select a window or desktop target on each action"
                );
                process::exit(64);
            }
            let value = match value {
                Some(v) => v,
                None => {
                    eprintln!("Usage: qwen-cua-driver config set {key} <value>");
                    process::exit(64);
                }
            };
            // Parse value: try JSON, fall back to string.
            // 値はまず JSON として解析し、解析できなければ文字列として扱う。
            let parsed_value: serde_json::Value = serde_json::from_str(value)
                .unwrap_or_else(|_| serde_json::Value::String(value.to_owned()));
            call("set_config", serde_json::json!({ key: parsed_value }));
            println!("Config updated.");
            let config = get_config();
            println!(
                "{}",
                serde_json::to_string_pretty(&config).unwrap_or_else(|_| config.to_string())
            );
        }

        "reset" => {
            // Reset to defaults by calling set_config with empty args.
            // The set_config tool keeps existing values if keys are absent,
            // so we send the known defaults explicitly.
            // 引数を空にして set_config を呼び出し、既定値に戻す。
            // set_config はキーを省略すると既存値を維持するため、分かっている既定値は明示的に渡す。
            let defaults = serde_json::json!({
                "capture_mode": "ax",
                "max_image_dimension": 0
            });
            call("set_config", defaults);
            println!("Config reset to defaults.");
            let config = get_config();
            println!(
                "{}",
                serde_json::to_string_pretty(&config).unwrap_or_else(|_| config.to_string())
            );
        }

        other => {
            eprintln!("Unknown config subcommand '{other}'. Valid: show, get <key>, set <key> <value>, reset");
            process::exit(64);
        }
    }
}

/// `qwen-cua-driver doctor` — run platform-aware diagnostic probes and emit a
/// structured report.
///
/// See [`crate::doctor`] for the probe catalog. Output is plain text by
/// default; `--json` switches to a machine-readable shape for scripting.
/// Exit code is `0` when every probe is `[ok]` or `[warn]`, non-zero when
/// at least one `[err]` probe failed (e.g. the binary cannot resolve its
/// own install dir).
///
/// 日本語
/// プラットフォームに応じた診断プローブを実行し、構造化したレポートを出力する。
///
/// プローブの一覧は [`crate::doctor`] を参照。既定の出力はプレーンテキストで、`--json` で
/// スクリプト向けの機械可読な形に切り替わる。すべてのプローブが `[ok]` か `[warn]` なら終了コード `0`、
/// `[err]` のプローブが 1 つでもあれば 0 以外（例: バイナリが自分のインストール先を特定できない）。
pub fn run_doctor_cmd(json: bool) {
    let report = crate::doctor::run();

    if json {
        let val = report.to_json();
        let out = serde_json::to_string_pretty(&val).unwrap_or_else(|_| val.to_string());
        println!("{out}");
    } else {
        print!("{}", report.to_text());
    }

    if report.has_errors() {
        process::exit(1);
    }
}

// ── helpers ──────────────────────────────────────────────────────────────────
// 補助処理（ヘルパー関数）をまとめた区画。

/// Read JSON from stdin when stdin is a pipe (non-interactive). Returns `None`
/// when stdin is a terminal or the input isn't valid JSON.
/// Matches Swift's "If omitted, reads from stdin when stdin is a pipe."
///
/// Strips a leading UTF-8 BOM (`U+FEFF`, bytes `EF BB BF`) before parsing.
/// Without this, payloads written via PowerShell 5.1's
/// `Set-Content -Encoding utf8` (which silently prepends a BOM) parse as
/// invalid JSON and the call falls through to default-args, producing
/// confusing "Missing required integer field" errors despite the caller
/// having sent a valid-looking payload. See the 2026-05-23 dogfood journal.
///
/// 日本語
/// 標準入力がパイプ（非対話）なら、そこから JSON を読む。標準入力が端末の場合や、入力が正しい JSON で
/// ない場合は `None` を返す。Swift 版の「省略した場合、標準入力がパイプならそこから読む」と同じ動作。
///
/// 解析前に先頭の UTF-8 BOM（`U+FEFF`、バイト列 `EF BB BF`）を取り除く。これがないと、
/// PowerShell 5.1 の `Set-Content -Encoding utf8`（黙って BOM を付ける）で書いたデータが不正な
/// JSON とみなされ、呼び出しが既定の引数で進んでしまう。その結果、呼び出し側は正しそうなデータを
/// 送ったのに「Missing required integer field」という紛らわしいエラーが出る。2026-05-23 の
/// 社内試用記録（dogfood journal）を参照。
///
/// 【補足】parse_command() の `call` / 暗黙 call 分岐で、位置引数の JSON が省略されたときに呼ばれる。
fn read_stdin_json() -> Option<serde_json::Value> {
    use std::io::{self, IsTerminal, Read};
    let stdin = io::stdin();
    if stdin.is_terminal() {
        return None;
    }
    let mut buf = String::new();
    stdin.lock().read_to_string(&mut buf).ok()?;
    let trimmed = buf.trim();
    // U+FEFF is one character (3 bytes UTF-8) — `str::strip_prefix` matches by
    // chars, so a single `'\u{feff}'` is the right comparand.
    // U+FEFF は1文字で、UTF-8 では3バイト。
    // str::strip_prefix は文字単位で照合するので、比較対象はこの1文字でよい。
    let stripped = trimmed.strip_prefix('\u{feff}').unwrap_or(trimmed);
    serde_json::from_str(stripped).ok()
}

#[cfg(test)]
mod stdin_bom_tests {
    /// Manual cross-check that the BOM-stripping logic round-trips correctly
    /// without needing a real stdin pipe.
    /// （本物の標準入力パイプを使わずに、BOM 除去の処理が正しく機能するかを手作業で照合する。
    /// read_stdin_json() と同じ strip_prefix 式を再現し、BOM 付き JSON が解析できることを確かめる。
    /// 次のテストは BOM が無い場合に何も変わらないことを確認する）
    #[test]
    fn strip_prefix_handles_utf8_bom() {
        let with_bom = "\u{feff}{\"pid\":42}";
        let stripped = with_bom.strip_prefix('\u{feff}').unwrap_or(with_bom);
        assert_eq!(stripped, "{\"pid\":42}");
        let v: serde_json::Value = serde_json::from_str(stripped).unwrap();
        assert_eq!(v["pid"], 42);
    }

    #[test]
    fn strip_prefix_no_op_when_no_bom() {
        let plain = "{\"pid\":7}";
        let stripped = plain.strip_prefix('\u{feff}').unwrap_or(plain);
        assert_eq!(stripped, plain);
    }
}

/// Normalise a user-provided tool name into a safe PostHog event suffix.
///
/// Tool names are concatenated onto `cua_driver_api_` to build per-tool
/// telemetry event names. The raw string is user-controlled (any CLI
/// arg or MCP request can specify it), so we:
///
/// 1. ASCII-lowercase
/// 2. Keep only `[a-z0-9_]` — drop punctuation, slashes, dots, anything else
/// 3. Truncate to 64 chars (event names are a dashboard axis, not free text)
/// 4. Fall back to `"unknown"` when the result is empty (e.g. all non-ASCII
///    input), so we still record *that* a call happened without inventing
///    a per-payload event name.
///
/// 日本語
/// ユーザーが指定したツール名を、PostHog（テレメトリ収集サービス）のイベント名の接尾辞として
/// 安全な形に正規化する。
///
/// ツール名は `cua_driver_api_` の後ろに連結され、ツールごとのテレメトリイベント名になる。元の文字列は
/// ユーザーが自由に指定できる（任意の CLI 引数や MCP 要求で指定可能）ので、次の処理をする:
///
/// 1. ASCII の小文字にする
/// 2. `[a-z0-9_]` だけを残す（句読点、スラッシュ、ドットなどはすべて捨てる）
/// 3. 64 文字で切り詰める（イベント名はダッシュボードの集計軸であり、自由記述ではない）
/// 4. 結果が空なら（例: すべて非 ASCII の入力）`"unknown"` にする。呼び出しがあったこと自体は記録しつつ、
///    データごとにイベント名を作り出すことはしない。
///
/// 【補足】`#[cfg(test)]` が付いているので、現在はテストビルドでのみコンパイルされる。本番のテレメトリは
/// finite_tool_name_from_argv() の説明にあるとおり、固定の登録一覧（許可リスト）との照合で安全性を確保している。
#[cfg(test)]
fn sanitize_tool_name(name: &str) -> String {
    const MAX_LEN: usize = 64;
    const FALLBACK: &str = "unknown";

    let cleaned: String = name
        .chars()
        .filter_map(|c| {
            let lc = c.to_ascii_lowercase();
            if lc.is_ascii_alphanumeric() || lc == '_' {
                Some(lc)
            } else {
                None
            }
        })
        .take(MAX_LEN)
        .collect();

    if cleaned.is_empty() {
        FALLBACK.to_owned()
    } else {
        cleaned
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】このテストモジュールは argv 解析・テレメトリ分類・権限判定・マニフェスト形式を検証する。
    // `args()` は &str の配列を argv と同じ Vec<String> に変換するテスト用ヘルパー。
    fn args(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_owned()).collect()
    }

    // 【補足】native_ui_args() が UI 系フラグだけを順序どおり抜き出し、--experimental-pip-geometry の値
    // （負の座標を含む）も一緒に引き継ぐこと、--socket など無関係なフラグは渡さないことを確認する。
    // これが崩れると、MCP 側で指定した PiP/オーバーレイ設定が自動起動デーモンに届かない。
    #[test]
    fn native_ui_arguments_preserve_geometry_and_toggle_order() {
        let argv = args(&[
            "mcp",
            "--no-pip",
            "--experimental-pip-geometry",
            "600x400+-100+25",
            "--pip",
        ]);
        assert_eq!(
            native_ui_args(argv.into_iter()),
            args(&[
                "--no-pip",
                "--experimental-pip-geometry",
                "600x400+-100+25",
                "--pip"
            ])
        );
        assert_eq!(
            native_ui_args(args(&["mcp", "--no-overlay", "--socket", "/tmp/socket"]).into_iter()),
            args(&["--no-overlay"])
        );
    }

    // 【補足】旧名 --session-policy が --capability-manifest の別名として引き続き使えること、
    // 両方に同じ値を（=形式と空白区切りで）指定しても衝突エラーにならないことを確認する（後方互換）。
    #[test]
    fn deprecated_session_policy_flag_remains_a_capability_manifest_alias() {
        let argv = args(&["serve", "--session-policy", "/tmp/legacy.yaml"]);
        assert_eq!(
            aliased_flag_value(&argv, "--capability-manifest", "--session-policy"),
            Some("/tmp/legacy.yaml".to_owned())
        );

        let identical = args(&[
            "serve",
            "--capability-manifest=/tmp/shared.yaml",
            "--session-policy",
            "/tmp/shared.yaml",
        ]);
        assert_eq!(
            aliased_flag_value(&identical, "--capability-manifest", "--session-policy"),
            Some("/tmp/shared.yaml".to_owned())
        );
    }

    // 【補足】テレメトリ用のツール名抽出が、`call <tool>` 形式と省略形 `<tool>` 形式（値付きフラグを
    // 読み飛ばした後）の両方で動くことを確認する。
    #[test]
    fn finite_call_tool_extraction_supports_subcommand_and_legacy_forms() {
        assert_eq!(
            finite_tool_name_from_args(&args(&["call", "click", r#"{\"x\":1}"#])),
            Some("click".into())
        );
        assert_eq!(
            finite_tool_name_from_args(&args(&["--socket", "/tmp/test", "click", "{}"])),
            Some("click".into())
        );
    }

    // 【補足】describe や mcp のような call 以外のコマンドでは、ツール名を返さない（誤計上しない）ことを確認する。
    #[test]
    fn finite_call_tool_extraction_ignores_non_call_commands() {
        assert_eq!(
            finite_tool_name_from_args(&args(&["describe", "click"])),
            None
        );
        assert_eq!(finite_tool_name_from_args(&args(&["mcp"])), None);
    }

    // 【補足】「コンピューター操作」判定が、click や page の insert_text は真、page の query_dom は偽、
    // 不正 JSON は偽となることを確認する。"private" という値は分類にだけ使われ外に出ないことを想定したデータ。
    #[test]
    fn finite_computer_action_discards_arguments_after_fixed_classification() {
        assert!(finite_computer_action_from_args(&args(&[
            "call",
            "click",
            r#"{"x":1,"private":"discarded"}"#,
        ])));
        assert!(finite_computer_action_from_args(&args(&[
            "call",
            "page",
            r#"{"action":"insert_text","text":"private"}"#,
        ])));
        assert!(!finite_computer_action_from_args(&args(&[
            "call",
            "page",
            r#"{"action":"query_dom","selector":"private"}"#,
        ])));
        assert!(!finite_computer_action_from_args(&args(&[
            "call", "page", "not-json",
        ])));
    }

    // 【補足】サブ操作の分類が閉じた語彙だけを返し、パスや設定キーなど任意の値（"private-..."）を
    // 決して返さないこと、省略時の既定値（skills→status、sessions→list など）が正しいことを確認する。
    // テレメトリで個人情報を送らないためのプライバシー上の回帰テスト。
    #[test]
    fn finite_operations_are_closed_and_ignore_values() {
        assert_eq!(
            finite_operation_from_args(&args(&["recording", "start", "/private/path"])),
            "start"
        );
        assert_eq!(
            finite_operation_from_args(&args(&["config", "set", "private.key", "private-value"])),
            "set"
        );
        assert_eq!(finite_operation_from_args(&args(&["skills"])), "status");
        assert_eq!(finite_operation_from_args(&args(&["sessions"])), "list");
        assert_eq!(
            finite_operation_from_args(&args(&["sessions", "private-value"])),
            "other"
        );
        assert_eq!(
            finite_operation_from_args(&args(&["update", "--apply"])),
            "apply"
        );
        assert_eq!(finite_operation_from_args(&args(&["update"])), "check_only");
        assert_eq!(finite_operation_from_args(&args(&["channel"])), "status");
        assert_eq!(
            finite_operation_from_args(&args(&["channel", "set", "private-value"])),
            "set"
        );
        assert_eq!(
            finite_operation_from_args(&args(&["doctor", "private-value"])),
            "not_applicable"
        );
        assert_eq!(
            finite_operation_from_args(&args(&["recording", "private-value"])),
            "other"
        );
    }

    // 【補足】--client の値が既知の分類名に変換され、未知の値（パス風の文字列など）は "other" になること、
    // mcp-config 以外のコマンドでは "not_applicable" になることを確認する。
    #[test]
    fn finite_mcp_config_clients_are_closed_before_worker_handoff() {
        assert_eq!(
            finite_client_kind_from_args(&args(&["mcp-config"])),
            "generic"
        );
        assert_eq!(
            finite_client_kind_from_args(&args(&["mcp-config", "--client", "claude-code"])),
            "claude_code"
        );
        assert_eq!(
            finite_client_kind_from_args(&args(&["mcp-config", "--client", "antigravity"])),
            "antigravity"
        );
        assert_eq!(
            finite_client_kind_from_args(&args(&["mcp-config", "--client", "prime-agent"])),
            "prime_agent"
        );
        assert_eq!(
            finite_client_kind_from_args(&args(&["mcp-config", "--client", "/private/client"])),
            "other"
        );
        assert_eq!(
            finite_client_kind_from_args(&args(&["doctor", "--client", "claude"])),
            "not_applicable"
        );
    }

    // 【補足】以下 3 つは権限判定ヘルパーのテスト。TCC の事前確認では許可済みでも、実際のキャプチャ確認
    // （screen_recording_capturable）が失敗・欠落していれば「準備完了」とみなさないことを確認する。
    // 古い許可情報を信じて「✅」と表示してしまう誤りを防ぐため。
    #[test]
    fn permission_grant_requires_live_capture_probe() {
        let stale = serde_json::json!({
            "accessibility": true,
            "screen_recording": true,
            "screen_recording_capturable": false
        });

        assert!(!permission_grant_is_ready(&stale));
        assert!(permission_grant_needs_direct_capture(&stale));
    }

    #[test]
    fn permission_grant_accepts_all_live_checks() {
        let ready = serde_json::json!({
            "accessibility": true,
            "screen_recording": true,
            "screen_recording_capturable": true
        });

        assert!(permission_grant_is_ready(&ready));
        assert!(!permission_grant_needs_direct_capture(&ready));
    }

    #[test]
    fn permission_grant_missing_live_probe_is_not_ready() {
        let incomplete = serde_json::json!({
            "accessibility": true,
            "screen_recording": true
        });

        assert!(!permission_grant_is_ready(&incomplete));
    }

    // 【補足】状態確認リクエストが prompt=false・probe_direct_capture=false（ダイアログを出さない読み取り専用）で、
    // 公開ツール check_permissions を "call" で呼ぶ形になっていることを確認する。
    #[test]
    fn permission_status_request_is_read_only_and_uses_the_public_tool_route() {
        let status = permission_status_request();
        assert_eq!(status.method, "call");
        assert_eq!(status.name.as_deref(), Some("check_permissions"));
        let args = status.args.expect("status request args");
        assert_eq!(args.get("prompt"), Some(&serde_json::json!(false)));
        assert_eq!(
            args.get("probe_direct_capture"),
            Some(&serde_json::json!(false))
        );
    }

    // 【補足】以下 5 つは sanitize_tool_name() のテスト。正規の名前はそのまま（大文字は小文字化）、記号やパス区切りは除去、
    // 非 ASCII や空になる入力は "unknown"、長さは 64 文字で打ち切ることをそれぞれ確認する。
    #[test]
    fn sanitize_tool_name_passes_through_canonical_names() {
        assert_eq!(sanitize_tool_name("click"), "click");
        assert_eq!(sanitize_tool_name("move_mouse"), "move_mouse");
        assert_eq!(sanitize_tool_name("ScrollUp"), "scrollup");
    }

    #[test]
    fn sanitize_tool_name_strips_punctuation_and_path_separators() {
        // Path-like input would otherwise leak directory names into event
        // names — strip everything that's not [a-z0-9_].
        // パスのような入力をそのまま使うとイベント名にディレクトリ名が
        // 漏れるため、ASCII の小文字、数字、アンダースコア以外を取り除く。
        assert_eq!(sanitize_tool_name("foo.bar/baz"), "foobarbaz");
        assert_eq!(sanitize_tool_name("../etc/passwd"), "etcpasswd");
        assert_eq!(sanitize_tool_name("click-element!"), "clickelement");
    }

    #[test]
    fn sanitize_tool_name_falls_back_when_non_ascii() {
        // Non-ASCII characters are dropped entirely — without a fallback
        // we'd emit `cua_driver_api_` (empty suffix), which collides with
        // the bare `cua_driver_call` event.
        // ASCII 以外の文字はすべて除く。
        // 代替の名前がなければ接尾辞が空の cua_driver_api_ が
        // 出力され、単独の cua_driver_call イベントと衝突する。
        assert_eq!(sanitize_tool_name("クリック"), "unknown");
        assert_eq!(sanitize_tool_name("🚀"), "unknown");
    }

    #[test]
    fn sanitize_tool_name_falls_back_on_empty_or_all_stripped() {
        assert_eq!(sanitize_tool_name(""), "unknown");
        assert_eq!(sanitize_tool_name("---"), "unknown");
        assert_eq!(sanitize_tool_name("///"), "unknown");
    }

    #[test]
    fn sanitize_tool_name_caps_length_at_64() {
        let long_name = "a".repeat(200);
        let sanitized = sanitize_tool_name(&long_name);
        assert_eq!(sanitized.len(), 64);
        assert!(sanitized.chars().all(|c| c == 'a'));
    }

    // ── Surface 8: manifest shape ───────────────────────────────────────────
    // Surface 8 のマニフェストの構造。

    // 【補足】以下 3 つはマニフェストの形式（外部ツールが依存する公開仕様）が壊れていないことを守る回帰テスト。
    /// The manifest must carry the four documented top-level keys so a
    /// consumer can branch on `schema_version` and read the canonical
    /// MCP invocation without sniffing argv defaults.
    /// （マニフェストは文書化された 4 つのトップレベルキーを持たなければならない。利用側は
    /// `schema_version` で分岐し、argv の既定値を推測せずに正式な MCP 起動方法を読めるようにするため）
    #[test]
    fn manifest_has_documented_top_level_shape() {
        let m = build_manifest();
        let obj = m.as_object().expect("manifest is an object");

        // schema_version — stable string; consumers branch on this.
        // schema_version は安定した文字列で、利用側はこの値で処理を分ける。
        assert_eq!(
            obj.get("schema_version").and_then(|v| v.as_str()),
            Some("1")
        );

        // binary_version — must equal CARGO_PKG_VERSION (current build).
        // binary_version は現在のビルドの CARGO_PKG_VERSION と一致しなければならない。
        let bv = obj
            .get("binary_version")
            .and_then(|v| v.as_str())
            .expect("binary_version present and a string");
        assert_eq!(bv, env!("CARGO_PKG_VERSION"));

        // mcp_invocation — { command: <bin path>, args: ["mcp"] }
        // mcp_invocation には実行ファイルのパスを表す command と、mcp を指定する args 配列が入る。
        let inv = obj
            .get("mcp_invocation")
            .and_then(|v| v.as_object())
            .expect("mcp_invocation is an object");
        assert!(
            inv.get("command").and_then(|v| v.as_str()).is_some(),
            "mcp_invocation.command must be a string"
        );
        let args = inv
            .get("args")
            .and_then(|v| v.as_array())
            .expect("mcp_invocation.args is an array");
        assert_eq!(args.len(), 1);
        assert_eq!(args[0].as_str(), Some("mcp"));

        // subcommands — non-empty array with the canonical entries.
        // subcommands は正規のサブコマンドを並べた空でない配列。
        let subs = obj
            .get("subcommands")
            .and_then(|v| v.as_array())
            .expect("subcommands is an array");
        let names: Vec<&str> = subs
            .iter()
            .filter_map(|s| s.get("name").and_then(|v| v.as_str()))
            .collect();
        for need in [
            "mcp",
            "list-tools",
            "describe",
            "call",
            "serve",
            "stop",
            "revoke",
            "status",
            "mcp-config",
            "manifest",
        ] {
            assert!(names.contains(&need), "missing subcommand '{need}'");
        }
    }

    /// Every subcommand entry has the same JSON shape — name + description
    /// + args[] — so consumers can render the catalog uniformly without
    ///
    /// per-subcommand branching.
    /// （どのサブコマンドの項目も name + description + args[] という同じ JSON 形を持つので、利用側は
    /// サブコマンドごとに分岐せず一様に一覧を表示できる）
    #[test]
    fn manifest_subcommands_have_uniform_shape() {
        let m = build_manifest();
        let subs = m
            .get("subcommands")
            .and_then(|v| v.as_array())
            .expect("subcommands");
        for entry in subs {
            let obj = entry.as_object().expect("each subcommand is an object");
            assert!(
                obj.get("name").and_then(|v| v.as_str()).is_some(),
                "subcommand missing name: {entry}"
            );
            assert!(
                obj.get("description").and_then(|v| v.as_str()).is_some(),
                "subcommand missing description: {entry}"
            );
            assert!(
                obj.get("args").and_then(|v| v.as_array()).is_some(),
                "subcommand missing args[]: {entry}"
            );
        }
    }

    /// Hermes / Codex / Claude Code can read `mcp_invocation` and drop
    /// their hardcoded `["mcp"]` defaults. The invocation must point at
    /// an executable path, and the `args` array MUST be `["mcp"]` — no
    /// `--something` flag drift, no rename, no removal.
    /// （Hermes / Codex / Claude Code は `mcp_invocation` を読んで、ハードコードした `["mcp"]` を
    /// やめられる。起動方法は実行ファイルのパスを指し、`args` 配列は必ず `["mcp"]` でなければならない。
    /// フラグの追加、改名、削除は許されない）
    #[test]
    fn manifest_mcp_invocation_is_stable() {
        let m = build_manifest();
        let inv = m.get("mcp_invocation").expect("mcp_invocation");
        let args: Vec<&str> = inv
            .get("args")
            .and_then(|v| v.as_array())
            .expect("args[] array")
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert_eq!(args, vec!["mcp"]);
    }
}

// 【補足】ツール説明文から最初の 1 文を取り出す（run_list_tools() の 1 行表示用）。手順:
// 1. 最初の段落（空行まで）だけを取り、改行を空白に置き換えて 1 行にする。
// 2. 「. / ? / !」の直後に空白が来た位置で切る（"e.g. foo" のような略語でも切れる簡易判定）。
// 3. 末尾のピリオドを 1 つ取り除く。例: "Click a point. Returns ok." → "Click a point"
fn first_sentence(text: &str) -> String {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let flat: String = trimmed
        .split("\n\n")
        .next()
        .unwrap_or(trimmed)
        .split('\n')
        .collect::<Vec<_>>()
        .join(" ");
    let mut sentence = String::new();
    let mut prev = ' ';
    for ch in flat.chars() {
        if (prev == '.' || prev == '?' || prev == '!') && ch == ' ' {
            break;
        }
        sentence.push(ch);
        prev = ch;
    }
    let mut s = sentence.trim().to_string();
    if s.ends_with('.') {
        s.pop();
    }
    s
}
