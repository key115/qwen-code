//! Public tool transports must fail closed when no daemon is reachable.
//!
//! どのデーモンにも接続できなければ、ツールを公開する
//! 各トランスポートは処理を拒否しなければならない。

// 【補足】このファイルの役割:
// - cua-driver は「常駐デーモン（daemon）」がツール実行・権限判定・セッション状態を一手に持つ設計。
//   `qwen-cua-driver call ...`（CLI）や `qwen-cua-driver mcp --embedded`（埋め込み MCP）は
//   デーモンに処理を中継するだけのクライアントである。
// - このテストは主に 2 点を確かめる:
//   1. デーモンに繋がらないとき、クライアントが勝手に自前で処理（＝権限チェックを素通り）せず、
//      エラーで止まること（fail closed: 安全側に倒して失敗する）。
//   2. デーモン経由のとき、名前付きセッション・権限モード（standard / unrestricted / bounded）・
//      能力マニフェスト（capability manifest）による許可/拒否が正しく効くこと。
// - `env!("CARGO_BIN_EXE_qwen-cua-driver")` は Cargo がテスト時に埋め込む、ビルド済みバイナリの
//   絶対パス。CliDriver（cua-driver-testkit/src/cli.rs）はテスト専用デーモンを起動し、
//   ツール呼び出しごとに CLI プロセスを 1 つ起動する。
// - GUI デスクトップが要らないため `#[ignore]` は付いておらず、通常の cargo test で動く。

// 【補足】`use std::io::Write as _;` はトレイトを名前を付けずに取り込む書き方。writeln! で
// stdin に書くためのメソッドを有効にするだけが目的（Java の import と違い、Rust ではトレイトを
// スコープに入れないとそのメソッドが呼べない）。macOS では使うテストが無いので cfg で除外している。
#[cfg(not(target_os = "macos"))]
use std::io::Write as _;
use std::process::Command;

use cua_driver_testkit::{CliDriver, Driver};

// 【補足】「誰も待ち受けていない」デーモン接続先を作る。
// - Unix: 空の一時ディレクトリ内の存在しないソケットパス。TempDir を一緒に返すのは、
//   呼び出し側が変数（`_directory`）で保持している間はディレクトリが削除されないようにするため
//   （Rust では値がスコープを抜けると Drop で自動削除される）。
// - Windows: プロセス ID 入りの名前付きパイプ名（他テストと衝突しない、存在しない名前）。
// /tmp を明示するのは、macOS の既定一時ディレクトリはパスが長く、Unix ソケットのパス長上限
// （約 104 バイト）を超えやすいため【推測】。
fn missing_socket() -> (String, Option<tempfile::TempDir>) {
    #[cfg(unix)]
    {
        let directory = tempfile::Builder::new()
            .prefix("cua-missing-")
            .tempdir_in("/tmp")
            .expect("temporary socket directory");
        let socket = directory.path().join("missing.sock").display().to_string();
        (socket, Some(directory))
    }
    #[cfg(target_os = "windows")]
    {
        (
            format!(r"\\.\pipe\cua-driver-missing-{}", std::process::id()),
            None,
        )
    }
    #[cfg(not(any(unix, target_os = "windows")))]
    {
        (format!("cua-driver-missing-{}", std::process::id()), None)
    }
}

// 【補足】CLI の `call` は、デーモンが無ければ list_apps をローカル実行せず
// "daemon is not running" で失敗することを確認する。
#[test]
fn cli_call_does_not_execute_without_daemon() {
    let (socket, _directory) = missing_socket();
    let output = Command::new(env!("CARGO_BIN_EXE_qwen-cua-driver"))
        .args(["call", "list_apps", "--socket", &socket])
        .output()
        .expect("run cua-driver call");

    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("daemon is not running"),
        "unexpected stderr: {stderr}"
    );
}

// 【補足】`mcp --embedded`（ホストアプリに埋め込まれる MCP サーバー）は、指定ソケットに
// デーモンが居なければ自前ランタイムへフォールバックせずに失敗する。フォールバックすると
// デーモン側の権限判定を迂回できてしまうため、ここで禁止を固定している。
// テレメトリ（利用統計送信）はテスト中の外部通信を避けるため無効化する。
#[test]
fn embedded_mcp_does_not_fall_back_without_daemon() {
    let (socket, _directory) = missing_socket();
    let output = Command::new(env!("CARGO_BIN_EXE_qwen-cua-driver"))
        .args(["mcp", "--embedded", "--socket", &socket])
        .env("CUA_DRIVER_RS_TELEMETRY_ENABLED", "false")
        .output()
        .expect("run cua-driver mcp");

    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("no Qwen Cua Driver daemon listening"),
        "unexpected stderr: {stderr}"
    );
}

// 【補足】対照的に、オプション無しの `mcp`（直接実行モード）はデーモン無しでも自分で
// ランタイムを持って動く。手順:
// 1. 子プロセスとして起動し、MCP（JSON-RPC 2.0）の `initialize` 要求を stdin に 1 行書く。
// 2. stdin を閉じて EOF を送り、サーバーに終了させる（drop(child.stdin.take())）。
// 3. 正常終了と、応答の serverInfo.name が "cua-driver" であることを確認する。
// macOS は直接実行モードの扱いが異なるため対象外【推測】。
#[cfg(not(target_os = "macos"))]
#[test]
fn default_mcp_owns_a_runtime_without_a_daemon() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_qwen-cua-driver"))
        .arg("mcp")
        .env("CUA_DRIVER_RS_TELEMETRY_ENABLED", "false")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .expect("spawn direct MCP");
    let request = serde_json::json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2024-11-05",
            "clientInfo": {"name": "direct-runtime-test", "version": "0"}
        }
    });
    writeln!(
        child.stdin.as_mut().expect("direct MCP stdin"),
        "{}",
        request
    )
    .expect("write initialize");
    drop(child.stdin.take());
    let output = child.wait_with_output().expect("wait for direct MCP EOF");
    assert!(
        output.status.success(),
        "direct MCP failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let response: serde_json::Value =
        serde_json::from_slice(&output.stdout).expect("initialize response JSON");
    assert_eq!(response["result"]["serverInfo"]["name"], "cua-driver");
}

// 【補足】管理者が CUA_DRIVER_DISABLE_UNRESTRICTED=1 で unrestricted（無制限）モードを
// 禁止している場合、利用者が unrestricted + 承認バイパスを指定しても起動時点で拒否されること。
// stdout が空であることまで確認するのは、「MCP の応答を 1 つでも返してから拒否」では遅く、
// プロトコル処理より前に権限チェックが走ることを保証したいため。
#[cfg(not(target_os = "macos"))]
#[test]
fn direct_mcp_rejects_admin_disabled_unrestricted_mode_before_requests() {
    let output = Command::new(env!("CARGO_BIN_EXE_qwen-cua-driver"))
        .arg("mcp")
        .env("CUA_DRIVER_PERMISSION_MODE", "unrestricted")
        .env("CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS", "1")
        .env("CUA_DRIVER_DISABLE_UNRESTRICTED", "1")
        .env("CUA_DRIVER_RS_TELEMETRY_ENABLED", "false")
        .stdin(std::process::Stdio::null())
        .output()
        .expect("run direct MCP with managed lock");
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("unrestricted is disabled"),
        "unexpected stderr: {stderr}"
    );
    assert!(
        output.stdout.is_empty(),
        "authorization rejection must precede protocol output"
    );
}

// 【補足】`--embedded` なのに接続先（--socket）を渡さない場合も、既定のデーモンを推測で
// 探したりせず失敗する。埋め込みホストは自分専用のエンドポイントを必ず指定する契約。
#[test]
fn embedded_mcp_without_private_endpoint_fails_closed() {
    let output = Command::new(env!("CARGO_BIN_EXE_qwen-cua-driver"))
        .args(["mcp", "--embedded"])
        .env("CUA_DRIVER_RS_TELEMETRY_ENABLED", "false")
        .output()
        .expect("run embedded MCP without endpoint");
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("must provide their private service endpoint"),
        "unexpected stderr: {stderr}"
    );
}

// 【補足】ここから下はデーモンありの正常系。まずテスト専用デーモン経由で
// get_config が成功し、構造化結果（JSON オブジェクト）が返る基本経路を確認する。
#[test]
fn cli_call_succeeds_through_test_owned_daemon() {
    let mut driver = CliDriver::new();
    assert!(driver.available(), "test daemon failed to start");

    let response = driver.call("get_config", serde_json::json!({}));
    assert!(!response.is_error(), "CLI call failed: {}", response.text());
    assert!(response.structured().is_object());
}

// 【補足】CLI は呼び出しごとに別プロセスだが、名前付きセッションの状態はデーモンが持つため
// プロセスをまたいで残ることを確認する。
// 1. start_session で開始 → 2. 別の CLI プロセスから get_session_state で見える
// 3. `sessions list --json` で件数 1 → 4. end_session 後は件数 0（片付けも確認）。
// セッション名に PID を入れるのは、並列実行される他テストと名前が衝突しないようにするため。
#[test]
fn named_session_survives_across_one_shot_cli_calls() {
    let mut driver = CliDriver::new();
    assert!(driver.available(), "test daemon failed to start");
    let session = format!("synthetic-cli-lifecycle-{}", std::process::id());

    let started = driver.call(
        "start_session",
        serde_json::json!({"session": session, "capture_scope": "window"}),
    );
    assert!(!started.is_error(), "start failed: {}", started.text());

    let state = driver.call("get_session_state", serde_json::json!({"session": session}));
    assert!(
        !state.is_error(),
        "named session did not survive the next CLI process: {}",
        state.text()
    );
    assert_eq!(state.structured()["session"], session);

    let sessions = Command::new(env!("CARGO_BIN_EXE_qwen-cua-driver"))
        .args([
            "sessions",
            "list",
            "--json",
            "--socket",
            driver.daemon_socket().expect("test daemon socket"),
        ])
        .output()
        .expect("list live sessions");
    assert!(
        sessions.status.success(),
        "session list failed: {}",
        String::from_utf8_lossy(&sessions.stderr)
    );
    let sessions: serde_json::Value =
        serde_json::from_slice(&sessions.stdout).expect("session list JSON");
    assert_eq!(sessions["count"], 1);

    let ended = driver.call("end_session", serde_json::json!({"session": session}));
    assert!(!ended.is_error(), "end failed: {}", ended.text());

    let sessions = Command::new(env!("CARGO_BIN_EXE_qwen-cua-driver"))
        .args([
            "sessions",
            "list",
            "--json",
            "--socket",
            driver.daemon_socket().expect("test daemon socket"),
        ])
        .output()
        .expect("list ended sessions");
    assert!(
        sessions.status.success(),
        "session list failed: {}",
        String::from_utf8_lossy(&sessions.stderr)
    );
    let sessions: serde_json::Value =
        serde_json::from_slice(&sessions.stdout).expect("session list JSON");
    assert_eq!(sessions["count"], 0);
}

// 【補足】start_session を呼ばず、通常のツール呼び出しに session 名を付けただけで
// セッションが暗黙に開始され、その後の別プロセスからも参照できることを確認する。
#[test]
fn implicitly_started_named_session_survives_across_one_shot_cli_calls() {
    let mut driver = CliDriver::new();
    assert!(driver.available(), "test daemon failed to start");
    let session = format!("synthetic-cli-implicit-{}", std::process::id());

    let first_action = driver.call("get_config", serde_json::json!({"session": session}));
    assert!(
        !first_action.is_error(),
        "implicit first action failed: {}",
        first_action.text()
    );

    let state = driver.call("get_session_state", serde_json::json!({"session": session}));
    assert!(
        !state.is_error(),
        "implicitly started session did not survive the next CLI process: {}",
        state.text()
    );
    assert_eq!(state.structured()["session"], session);

    let ended = driver.call("end_session", serde_json::json!({"session": session}));
    assert!(!ended.is_error(), "end failed: {}", ended.text());
}

// 【補足】セッションの後始末が他セッションに波及しないこと（分離性）を確認する。
// セッション A・B を開始 → A を終了 → セッション名なしの匿名呼び出し（これも終了時に後始末される）
// → それでも B が生きていること。後始末処理が「全セッション削除」になっていると検出できる。
#[test]
fn named_cli_session_cleanup_is_isolated() {
    let mut driver = CliDriver::new();
    assert!(driver.available(), "test daemon failed to start");
    let first = format!("synthetic-cli-isolation-a-{}", std::process::id());
    let second = format!("synthetic-cli-isolation-b-{}", std::process::id());

    for session in [&first, &second] {
        let started = driver.call(
            "start_session",
            serde_json::json!({"session": session, "capture_scope": "window"}),
        );
        assert!(!started.is_error(), "start failed: {}", started.text());
    }

    let ended = driver.call("end_session", serde_json::json!({"session": first}));
    assert!(!ended.is_error(), "first end failed: {}", ended.text());

    let anonymous = driver.call("get_config", serde_json::json!({}));
    assert!(
        !anonymous.is_error(),
        "anonymous one-shot call failed: {}",
        anonymous.text()
    );

    let state = driver.call("get_session_state", serde_json::json!({"session": second}));
    assert!(
        !state.is_error(),
        "ending another named session or cleaning an anonymous call ended the survivor: {}",
        state.text()
    );
    assert_eq!(state.structured()["session"], second);

    let ended = driver.call("end_session", serde_json::json!({"session": second}));
    assert!(!ended.is_error(), "second end failed: {}", ended.text());
}

// 【補足】`qwen-cua-driver revoke --session <名前>` で許可を取り消すと、そのセッションが
// 終了し、以後 get_session_state がエラーになることを確認する（利用者が操作を即座に止める手段）。
#[test]
fn revoke_cli_ends_the_exact_live_session() {
    let mut driver = CliDriver::new();
    assert!(driver.available(), "test daemon failed to start");
    let session = format!("revoke-cli-{}", std::process::id());
    let started = driver.call(
        "start_session",
        serde_json::json!({"session": session, "capture_scope": "window"}),
    );
    assert!(!started.is_error(), "start failed: {}", started.text());

    let output = Command::new(env!("CARGO_BIN_EXE_qwen-cua-driver"))
        .args([
            "revoke",
            "--session",
            &session,
            "--socket",
            driver.daemon_socket().expect("test daemon socket"),
        ])
        .output()
        .expect("run authorization revoke command");
    assert!(
        output.status.success(),
        "revoke failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );

    let state = driver.call("get_session_state", serde_json::json!({"session": session}));
    assert!(state.is_error());
}

// 【補足】standard（標準）モードでは、利用者の既存ブラウザープロファイル（ログイン情報や
// Cookie を含む）への接続 `existing_profile` は、起動時の明示的な許可（--grant existing-profile）
// が無ければ browser_consent_required で拒否される。ツール引数だけで許可を偽装できないことを確かめる
// （セッション名が "forged-..." なのはその意図）。拒否メッセージに対処方法が書かれていることも確認する。
#[test]
fn standard_mode_refuses_existing_profile_without_a_launch_grant() {
    let mut driver = CliDriver::new();
    assert!(driver.available(), "test daemon failed to start");

    let response = driver.call(
        "browser_prepare",
        serde_json::json!({
            "pid": 42,
            "window_id": 7,
            "session": "forged-standard-attach",
            "strategy": { "kind": "existing_profile" }
        }),
    );

    assert_eq!(response.structured()["status"], "refused");
    assert_eq!(
        response.structured()["refusal"]["code"],
        "browser_consent_required"
    );
    assert!(
        response.structured()["refusal"]["message"]
            .as_str()
            .is_some_and(|message| {
                message.contains("--grant existing-profile")
                    && message.contains("embedding authorization host")
            }),
        "unexpected refusal: {}",
        response.structured()
    );
}

// 【補足】unrestricted モードでは実行時の同意確認を省略することを確認する。
// pid に i64::MAX（存在しない PID）を渡しているので結局は refused になるが、その理由が
// browser_consent_required「ではない」こと＝同意チェックを通過して先に進んだことを検証している。
#[test]
fn unrestricted_mode_skips_runtime_existing_profile_consent() {
    let mut driver = CliDriver::with_daemon_env(&[
        ("CUA_DRIVER_PERMISSION_MODE", "unrestricted"),
        ("CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS", "1"),
    ]);
    assert!(
        driver.available(),
        "unrestricted test daemon failed to start"
    );

    let response = driver.call(
        "browser_prepare",
        serde_json::json!({
            "pid": i64::MAX,
            "window_id": 7,
            "session": "unrestricted-attach",
            "strategy": { "kind": "existing_profile" }
        }),
    );

    assert_eq!(response.structured()["status"], "refused");
    assert_ne!(
        response.structured()["refusal"]["code"],
        "browser_consent_required",
        "unrestricted attach unexpectedly requested runtime consent: {}",
        response.structured()
    );
}

// 【補足】bounded（範囲限定）モードのポリシーファイルが「既定拒否（deny by default）」として働くこと。
// YAML で allow: get_config / deny: list_apps を宣言し、デーモン起動時の環境変数で読み込ませる。
// - get_config → 許可（明示 allow）
// - list_apps → 拒否（明示 deny）
// - get_screen_size → 拒否（どちらにも書かれていない＝マニフェスト外なので既定で拒否）
// `r#"..."#` は Rust の raw 文字列リテラル（エスケープ不要、Java のテキストブロックに近い）。
#[test]
fn bounded_manifest_is_an_immutable_deny_by_default_layer() {
    let directory = tempfile::tempdir().expect("temporary bounded policy directory");
    let policy_path = directory.path().join("bounded.yaml");
    std::fs::write(
        &policy_path,
        r#"
version: 1
mode: bounded
expires_after: 1h
idle_timeout: 10m
resources: {}
allow:
  tools: [get_config]
deny:
  tools: [list_apps]
"#,
    )
    .expect("write bounded policy");
    let policy = policy_path.display().to_string();
    let mut driver = CliDriver::with_daemon_env(&[
        ("CUA_DRIVER_PERMISSION_MODE", "bounded"),
        ("CUA_DRIVER_SESSION_POLICY_FILE", &policy),
        ("CUA_DRIVER_SESSION_POLICY_APPROVED", "1"),
    ]);
    assert!(driver.available(), "bounded test daemon failed to start");

    let allowed = driver.call("get_config", serde_json::json!({}));
    assert!(
        !allowed.is_error(),
        "allowed call failed: {}",
        allowed.text()
    );

    let denied = driver.call("list_apps", serde_json::json!({}));
    assert!(denied.is_error());
    assert!(denied
        .text()
        .contains("capability manifest denies tool 'list_apps'"));

    let undeclared = driver.call("get_screen_size", serde_json::json!({}));
    assert!(undeclared.is_error());
    assert!(undeclared
        .text()
        .contains("outside the capability manifest"));
}

// 【補足】能力マニフェスト（version 3 形式）は standard モードの許可範囲を「狭める」方向にだけ働く。
// 許可リストにある get_config だけが通り、list_apps（明示拒否）と get_screen_size（未記載）は拒否される。
// *_APPROVED=1 は、マニフェストを利用者が承認済みであることを示す起動設定。
#[test]
fn capability_manifest_narrows_standard_mode() {
    let directory = tempfile::tempdir().expect("temporary capability manifest directory");
    let manifest_path = directory.path().join("standard-v3.yaml");
    std::fs::write(
        &manifest_path,
        "version: 3\nallow:\n  tools: [get_config]\ndeny:\n  tools: [list_apps]\n",
    )
    .expect("write standard capability manifest");
    let manifest = manifest_path.display().to_string();
    let mut driver = CliDriver::with_daemon_env(&[
        ("CUA_DRIVER_PERMISSION_MODE", "standard"),
        ("CUA_DRIVER_CAPABILITY_MANIFEST_FILE", &manifest),
        ("CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED", "1"),
    ]);
    assert!(
        driver.available(),
        "standard manifest daemon failed to start"
    );
    assert!(!driver.call("get_config", serde_json::json!({})).is_error());
    assert!(driver.call("list_apps", serde_json::json!({})).is_error());
    assert!(driver
        .call("get_screen_size", serde_json::json!({}))
        .is_error());
}

// 【補足】unrestricted モードでも能力マニフェストは優先されて範囲を狭める（無制限モードが
// マニフェストの制限を上書きしない）ことを確認する。期待値は standard の場合と同じ。
#[test]
fn capability_manifest_narrows_unrestricted_mode() {
    let directory = tempfile::tempdir().expect("temporary capability manifest directory");
    let manifest_path = directory.path().join("unrestricted-v3.yaml");
    std::fs::write(
        &manifest_path,
        "version: 3\nallow:\n  tools: [get_config]\ndeny:\n  tools: [list_apps]\n",
    )
    .expect("write unrestricted capability manifest");
    let manifest = manifest_path.display().to_string();
    let mut driver = CliDriver::with_daemon_env(&[
        ("CUA_DRIVER_PERMISSION_MODE", "unrestricted"),
        ("CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS", "1"),
        ("CUA_DRIVER_CAPABILITY_MANIFEST_FILE", &manifest),
        ("CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED", "1"),
    ]);
    assert!(
        driver.available(),
        "unrestricted manifest daemon failed to start"
    );
    assert!(!driver.call("get_config", serde_json::json!({})).is_error());
    assert!(driver.call("list_apps", serde_json::json!({})).is_error());
    assert!(driver
        .call("get_screen_size", serde_json::json!({}))
        .is_error());
}
