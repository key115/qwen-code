//! Explicit permission-policy configuration must fail before a daemon exposes
//! an action endpoint.
//!
//! 明示した権限ポリシーの設定が拒否されるのは、デーモンが
//! 操作用エンドポイントを公開する前でなければならない。

// 【補足】このファイルの役割: `qwen-cua-driver serve`（デーモン起動）と `mcp`（MCP プロキシ起動）に、
// 不正・不完全な権限設定を渡したとき「ソケットを公開する前に」起動を失敗させることを確認する。
// - 言い換えると「設定エラーがあれば、操作を受け付ける窓口（ソケット/名前付きパイプ）を一瞬たりとも開かない」。
//   半端な権限設定のままデーモンが動くと、意図より緩い権限で GUI 操作を受け付けてしまう危険がある。
// - 各テストは実バイナリを子プロセスとして実行し、終了コードと stderr のメッセージ、
//   そして（Unix では）ソケットファイルが作られていないことを確認する。
// - 権限モード: standard（既定）/ bounded（capability manifest で許可範囲を限定、旧名 autonomous）/
//   unrestricted（承認を省略する危険モード。--dangerously-bypass-approvals が必須）。
// - env!("CARGO_BIN_EXE_qwen-cua-driver") は cargo がテストビルド時に埋め込む、ビルド済みバイナリのパス。

use std::process::{Command, Stdio};

// 【補足】テスト用のソケット名を作る。Unix では一時ディレクトリ内の .sock ファイル、
// Windows では名前付きパイプ（\\.\pipe\...）。PID を含めて並行実行時の衝突を避ける。
// #[cfg(unix)] / #[cfg(target_os = "windows")] のブロックはビルド対象 OS に応じてどちらか一方だけが残る。
fn test_socket(directory: &tempfile::TempDir, suffix: &str) -> String {
    #[cfg(unix)]
    {
        directory
            .path()
            .join(format!("{suffix}.sock"))
            .display()
            .to_string()
    }
    #[cfg(target_os = "windows")]
    {
        format!(r"\\.\pipe\cua-driver-{suffix}-{}", std::process::id())
    }
}

// 【補足】「拒否されるはずの」serve 起動を共通化したヘルパー。
// オーバーレイ表示・OS 権限ゲート・テレメトリを無効にし、検証したい権限フラグ（extra_args）だけを足して実行する。
// .output() は子プロセスの終了まで待ち、終了コード・stdout・stderr をまとめて返す。
fn rejected_serve(socket: &str, extra_args: &[&str]) -> std::process::Output {
    let mut command = Command::new(env!("CARGO_BIN_EXE_qwen-cua-driver"));
    command.args([
        "serve",
        "--socket",
        socket,
        "--no-overlay",
        "--no-permissions-gate",
    ]);
    command.args(extra_args);
    command
        .env("CUA_DRIVER_RS_PERMISSIONS_GATE", "0")
        .env("CUA_DRIVER_RS_TELEMETRY_ENABLED", "false")
        .output()
        .expect("run rejected cua-driver serve configuration")
}

// 【補足】権限系フラグは serve（デーモン側）専用。mcp サブコマンドに渡したら
// 終了コード 64（EX_USAGE: 使い方の誤り）で拒否し、代わりに環境変数 CUA_DRIVER_PERMISSION_MODE か
// `mcp --socket`（既存デーモンへ接続）を使うよう案内するメッセージを出すことを、フラグごとに確認する。
// プロキシ側でフラグを受け取って黙って無視すると、利用者は権限を絞ったつもりで実は絞れていない状態になる。
#[test]
fn mcp_rejects_serve_only_authorization_flags() {
    let cases: &[(&[&str], &str)] = &[
        (
            &["mcp", "--direct", "--permission-mode", "bounded"],
            "--permission-mode",
        ),
        (
            &["mcp", "--capability-manifest", "unused.yaml"],
            "--capability-manifest",
        ),
        (
            &["mcp", "--approve-capability-manifest"],
            "--approve-capability-manifest",
        ),
        (
            &["mcp", "--dangerously-bypass-approvals"],
            "--dangerously-bypass-approvals",
        ),
        (
            &["mcp", "--session-policy", "unused.yaml"],
            "--session-policy",
        ),
        (
            &["mcp", "--approve-session-policy"],
            "--approve-session-policy",
        ),
        (&["--permission-mode=bounded"], "--permission-mode"),
    ];

    for (args, rejected_flag) in cases {
        let output = Command::new(env!("CARGO_BIN_EXE_qwen-cua-driver"))
            .args(*args)
            .stdin(Stdio::null())
            .env("CUA_DRIVER_RS_TELEMETRY_ENABLED", "false")
            .output()
            .expect("run cua-driver mcp with a serve-only authorization flag");
        assert_eq!(output.status.code(), Some(64), "args={args:?}");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            stderr.contains(&format!("does not accept {rejected_flag}")),
            "args={args:?}, stderr={stderr}"
        );
        assert!(
            stderr.contains("CUA_DRIVER_PERMISSION_MODE"),
            "args={args:?}, stderr={stderr}"
        );
        assert!(
            stderr.contains("mcp --socket"),
            "args={args:?}, stderr={stderr}"
        );
    }
}

// 【補足】`mcp --direct`（デーモンを介さず単体で動く MCP）でも、環境変数からの権限モード指定は有効であることを確認する。
// bounded を指定して manifest を渡していないので、「requires --capability-manifest」で失敗するのが正しい挙動。
#[test]
fn direct_mcp_still_reads_permission_profile_from_environment() {
    let output = Command::new(env!("CARGO_BIN_EXE_qwen-cua-driver"))
        .args(["mcp", "--direct"])
        .stdin(Stdio::null())
        .env("CUA_DRIVER_PERMISSION_MODE", "bounded")
        .env("CUA_DRIVER_RS_TELEMETRY_ENABLED", "false")
        .output()
        .expect("run direct MCP with bounded profile from the environment");

    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("requires --capability-manifest"));
}

// 【補足】CUA_DRIVER_POLICY_FILE が存在しないパスを指している場合、ポリシー無しで黙って起動せず失敗すること、
// かつソケットをバインドする前に失敗していること（ソケットファイルが残っていない）を確認する。
#[test]
fn missing_configured_policy_prevents_daemon_startup() {
    let directory = tempfile::tempdir().expect("temporary policy test directory");
    let missing_policy = directory.path().join("missing-policy.yaml");

    let socket = test_socket(&directory, "missing-policy");
    let output = Command::new(env!("CARGO_BIN_EXE_qwen-cua-driver"))
        .args([
            "serve",
            "--socket",
            &socket,
            "--no-overlay",
            "--no-permissions-gate",
        ])
        .env("CUA_DRIVER_POLICY_FILE", &missing_policy)
        .env("CUA_DRIVER_RS_PERMISSIONS_GATE", "0")
        .env("CUA_DRIVER_RS_TELEMETRY_ENABLED", "false")
        .output()
        .expect("run cua-driver serve with a missing configured policy");

    assert!(
        !output.status.success(),
        "daemon unexpectedly started with a missing configured policy"
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("configured permission policy path does not exist"),
        "unexpected stderr: {stderr}"
    );

    #[cfg(unix)]
    assert!(
        !std::path::Path::new(&socket).exists(),
        "daemon bound its socket before rejecting the configured policy"
    );
}

// 【補足】管理者が配布する managed policy（CUA_DRIVER_MANAGED_POLICY_FILE）が見つからない場合も同様に起動を止める。
// stderr に「managed policy」と明記され、どちらのポリシーの問題か分かることも確認している。
#[test]
fn missing_managed_policy_prevents_daemon_startup() {
    let directory = tempfile::tempdir().expect("temporary managed policy test directory");
    let missing_policy = directory.path().join("missing-managed-policy.yaml");
    let socket = test_socket(&directory, "missing-managed-policy");
    let output = Command::new(env!("CARGO_BIN_EXE_qwen-cua-driver"))
        .args([
            "serve",
            "--socket",
            &socket,
            "--no-overlay",
            "--no-permissions-gate",
        ])
        .env("CUA_DRIVER_MANAGED_POLICY_FILE", &missing_policy)
        .env("CUA_DRIVER_RS_PERMISSIONS_GATE", "0")
        .env("CUA_DRIVER_RS_TELEMETRY_ENABLED", "false")
        .output()
        .expect("run cua-driver serve with a missing managed policy");

    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("managed policy")
            && stderr.contains("configured permission policy path does not exist"),
        "unexpected stderr: {stderr}"
    );
    #[cfg(unix)]
    assert!(!std::path::Path::new(&socket).exists());
}

// 【補足】unrestricted モードは危険なので、--dangerously-bypass-approvals による明示的な同意が無ければ起動しない。
#[test]
fn unrestricted_mode_requires_the_danger_acknowledgement_before_bind() {
    let directory = tempfile::tempdir().expect("temporary mode test directory");
    let socket = test_socket(&directory, "unrestricted-no-ack");
    let output = rejected_serve(&socket, &["--permission-mode", "unrestricted"]);

    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("requires --dangerously-bypass-approvals"),
        "unexpected stderr: {stderr}"
    );
    #[cfg(unix)]
    assert!(!std::path::Path::new(&socket).exists());
}

// 【補足】逆に standard モード指定と危険フラグを組み合わせるのも矛盾として拒否する。
// 「standard のつもりで危険フラグも付けた」曖昧な指定を、どちらかに解釈して進めないための確認。
#[test]
fn danger_acknowledgement_cannot_weaken_standard_mode() {
    let directory = tempfile::tempdir().expect("temporary mode test directory");
    let socket = test_socket(&directory, "standard-danger-ack");
    let output = rejected_serve(
        &socket,
        &[
            "--permission-mode",
            "standard",
            "--dangerously-bypass-approvals",
        ],
    );

    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("cannot be combined with a non-unrestricted --permission-mode"),
        "unexpected stderr: {stderr}"
    );
    #[cfg(unix)]
    assert!(!std::path::Path::new(&socket).exists());
}

// 【補足】--dangerously-bypass-approvals 単独なら unrestricted が選ばれるが、
// 管理者設定 CUA_DRIVER_DISABLE_UNRESTRICTED=1 があれば unrestricted 自体を禁止して起動失敗になることを確認する。
#[test]
fn danger_flag_alone_selects_unrestricted_and_managed_config_can_disable_it() {
    let directory = tempfile::tempdir().expect("temporary mode test directory");
    let socket = test_socket(&directory, "unrestricted-admin-disabled");
    let output = Command::new(env!("CARGO_BIN_EXE_qwen-cua-driver"))
        .args([
            "serve",
            "--socket",
            &socket,
            "--no-overlay",
            "--no-permissions-gate",
            "--dangerously-bypass-approvals",
        ])
        .env("CUA_DRIVER_DISABLE_UNRESTRICTED", "1")
        .env("CUA_DRIVER_RS_PERMISSIONS_GATE", "0")
        .env("CUA_DRIVER_RS_TELEMETRY_ENABLED", "false")
        .output()
        .expect("run administratively disabled unrestricted mode");

    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr)
        .contains("unrestricted is disabled by managed startup configuration"));
    #[cfg(unix)]
    assert!(!std::path::Path::new(&socket).exists());
}

// 【補足】bounded モード用の正しい capability manifest（version 3、有効期限 1 時間、アイドル 10 分で失効、
// セッション系ツールのみ許可）を一時ディレクトリに書き出し、そのパスを返す。
// r#"..."# は Rust の生文字列リテラル（エスケープ不要）で、Java のテキストブロック """ に近い。
fn write_valid_capability_manifest(directory: &tempfile::TempDir) -> String {
    let path = directory.path().join("capability-manifest.yaml");
    std::fs::write(
        &path,
        r#"
version: 3
expires_after: 1h
idle_timeout: 10m
resources: {}
allow:
  tools: [start_session, get_session_state, end_session]
deny:
  tools: [page]
"#,
    )
    .unwrap();
    path.display().to_string()
}

// 【補足】bounded モードは manifest が必須。無ければバインド前に失敗する。
#[test]
fn bounded_mode_requires_a_capability_manifest_before_bind() {
    let directory = tempfile::tempdir().expect("temporary bounded test directory");
    let socket = test_socket(&directory, "bounded-no-policy");
    let output = rejected_serve(&socket, &["--permission-mode", "bounded"]);
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("requires --capability-manifest"));
    #[cfg(unix)]
    assert!(!std::path::Path::new(&socket).exists());
}

// 【補足】manifest があっても、起動時の承認フラグ --approve-capability-manifest が無ければ失敗する。
// 「起動した人が manifest の内容を確認・承認した」ことを明示させるための二段構え。
#[test]
fn bounded_mode_requires_launch_time_manifest_approval_before_bind() {
    let directory = tempfile::tempdir().expect("temporary bounded test directory");
    let policy = write_valid_capability_manifest(&directory);
    let socket = test_socket(&directory, "bounded-no-approval");
    let output = rejected_serve(
        &socket,
        &[
            "--permission-mode",
            "bounded",
            "--capability-manifest",
            &policy,
        ],
    );
    assert!(!output.status.success());
    assert!(
        String::from_utf8_lossy(&output.stderr).contains("requires --approve-capability-manifest")
    );
    #[cfg(unix)]
    assert!(!std::path::Path::new(&socket).exists());
}

// 【補足】旧フラグ名 --session-policy / --approve-session-policy が新フラグの別名として今も効くことを確認する。
// わざと expires_after / idle_timeout の無い manifest を渡し、エラーが「フラグ不明」ではなく
// manifest の中身の検証（寿命フィールド不足）まで到達していることで、別名が正しく解釈されたと判断している。
#[test]
fn deprecated_session_policy_flags_remain_startup_aliases() {
    let directory = tempfile::tempdir().expect("temporary bounded alias test directory");
    let policy = directory.path().join("legacy-session-policy.yaml");
    std::fs::write(
        &policy,
        r#"
version: 3
resources: {}
allow:
  tools: [start_session]
"#,
    )
    .expect("write v3 manifest without bounded lifetime fields");
    let socket = test_socket(&directory, "bounded-deprecated-aliases");
    let output = rejected_serve(
        &socket,
        &[
            "--permission-mode",
            "bounded",
            "--session-policy",
            &policy.display().to_string(),
            "--approve-session-policy",
        ],
    );

    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("requires capability manifest expires_after and idle_timeout"),
        "deprecated aliases did not reach bounded manifest validation: {stderr}"
    );
    #[cfg(unix)]
    assert!(!std::path::Path::new(&socket).exists());
}

// 【補足】standard モードでも manifest を渡したなら承認フラグが必要（モードに関係なく、未承認の manifest は使わない）。
#[test]
fn capability_manifest_without_acknowledgement_fails_in_standard_mode() {
    let directory = tempfile::tempdir().expect("temporary standard test directory");
    let policy = write_valid_capability_manifest(&directory);
    let socket = test_socket(&directory, "standard-session-policy");
    let output = rejected_serve(
        &socket,
        &[
            "--permission-mode",
            "standard",
            "--capability-manifest",
            &policy,
        ],
    );
    assert!(!output.status.success());
    assert!(
        String::from_utf8_lossy(&output.stderr).contains("requires --approve-capability-manifest")
    );
    #[cfg(unix)]
    assert!(!std::path::Path::new(&socket).exists());
}

// 【補足】承認フラグだけあって manifest が無い場合も、安全側に倒して（fail closed）起動を失敗させる。
#[test]
fn capability_manifest_acknowledgement_without_manifest_fails_closed() {
    let directory = tempfile::tempdir().expect("temporary standard test directory");
    let socket = test_socket(&directory, "standard-manifest-ack-only");
    let output = rejected_serve(
        &socket,
        &[
            "--permission-mode",
            "standard",
            "--approve-capability-manifest",
        ],
    );
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("requires --capability-manifest"));
    #[cfg(unix)]
    assert!(!std::path::Path::new(&socket).exists());
}

// 【補足】旧モード名 autonomous は bounded の互換別名。エラーメッセージが bounded として出ることで確認している。
#[test]
fn autonomous_mode_name_remains_a_bounded_compatibility_alias() {
    let directory = tempfile::tempdir().expect("temporary mode alias test directory");
    let socket = test_socket(&directory, "autonomous-alias");
    let output = rejected_serve(&socket, &["--permission-mode", "autonomous"]);
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr)
        .contains("permission mode bounded requires --capability-manifest"));
    #[cfg(unix)]
    assert!(!std::path::Path::new(&socket).exists());
}
