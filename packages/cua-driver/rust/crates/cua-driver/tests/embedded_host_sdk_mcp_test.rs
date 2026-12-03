//! One embedded daemon, two public client models.
//!
//! The SDK route uses the generated UniFFI implementation crate directly; the
//! agent route uses the ordinary stdio MCP proxy returned by the same host.
//!
//! 組み込みデーモン一つに対して、公開されている 2 通りのクライアントの使い方を検証する。
//!
//! SDK 経由では生成された UniFFI 実装クレートを直接使い、
//! エージェント経由では同じホストが返す通常の標準入出力 MCP プロキシを使う。

// 【補足】このファイルの役割:
// - cua-driver-sdk の EmbeddedCuaDriverHost（crates/cua-driver-sdk/src/embedded.rs）を検証する。
//   これは「ホストアプリが cua-driver デーモンを子プロセスとして抱え込む」ための部品で、
//   起動・準備待ち・停止・再起動・異常終了時の後始末を Rust 側で一元管理する。
// - 1 つのデーモンに対し、クライアントは 2 通り:
//   (a) SDK（CuaDriver 型。UniFFI で Python/Swift 等にも公開される API）から直接呼ぶ
//   (b) AI エージェント向けに、ホストが返すコマンドで MCP プロキシ（stdio 上の JSON-RPC）を起動して呼ぶ
//   両者で見えるツール一覧（契約）が一致することと、セッションが接続ごとに分離されることを確かめる。
// - 後半はライフサイクルのテスト: ホスト破棄で孤児デーモンが残らない／同時 start が 1 回に集約される／
//   起動中の stop でキャンセルされる／子が即終了したら Stopped に戻る。
// - `#[tokio::test]` は非同期（async）テスト。tokio は Rust の非同期ランタイム（Java の
//   ExecutorService + CompletableFuture に近い）で、`.await` で非同期処理の完了を待つ。

use std::collections::BTreeSet;
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use cua_driver_contract::{CaptureScope, GetSessionStateInput, StartSessionInput};
use cua_driver_sdk::{CuaDriver, DriverError, EmbeddedCuaDriverHost, EmbeddedDriverHostState};
use cua_driver_testkit::{spawn_in_job, ChildReaper};
use serde_json::{json, Value};

// 【補足】MCP の stdio トランスポートは「1 行 = 1 JSON メッセージ」なので、1 行読んで JSON として解析する。
fn read_json(reader: &mut BufReader<std::process::ChildStdout>) -> Value {
    let mut line = String::new();
    reader.read_line(&mut line).expect("read MCP response");
    serde_json::from_str(line.trim()).expect("parse MCP response")
}

// 【補足】tools/list の結果からツール名だけを集合で取り出す。BTreeSet（Java の TreeSet 相当）にするのは、
// 順序に依存せず SDK 側と MCP 側の一覧を assert_eq! で比較するため。
fn tool_names(value: &Value, field: &str) -> BTreeSet<String> {
    value[field]
        .as_array()
        .expect("tools array")
        .iter()
        .map(|tool| tool["name"].as_str().expect("tool name").to_owned())
        .collect()
}

#[cfg(unix)]
fn process_is_alive(pid: u32) -> bool {
    // Signal zero performs existence/permission validation without delivering
    // a signal. The child has the same uid, so EPERM cannot mask a live child.
    // シグナル番号 0 は実際にはシグナルを送らずにプロセスの存在と
    // 権限を確認する。子プロセスの uid は呼び出し元と同じなので、
    // 生存中の子プロセスを EPERM のせいで見落とすことはない。
    unsafe { libc::kill(pid as i32, 0) == 0 }
}

#[cfg(not(unix))]
fn process_is_alive(_pid: u32) -> bool {
    // Named-pipe disappearance remains the portable assertion. Windows CI
    // additionally runs the host in a kill-on-close Job Object.
    // 名前付きパイプが消えることはプラットフォームに共通の判定条件である。Windows CI では
    // さらに、閉じると所属プロセスを終了する Job Object 内でホストを実行する。
    false
}

// 【補足】本物のドライバーの代わりに使う「偽ドライバー」シェルスクリプトを書き出し、実行権限を付ける。
// 後半のテストで「永遠に準備完了にならない」「すぐ終了する」といった異常系を再現するのに使う。
#[cfg(unix)]
fn write_test_shell_script(path: &std::path::Path, body: &str) {
    use std::os::unix::fs::PermissionsExt as _;

    // Nix build sandboxes intentionally do not provide `/bin/sh`. Resolve the
    // shell supplied by the test environment so these lifecycle fixtures test
    // the host behavior instead of the host filesystem layout.
    // Nix のビルドサンドボックスは意図的に `/bin/sh` を提供しない。テスト環境が
    // 用意したシェルを探して使い、これらのライフサイクルテストがホストの
    // ファイルシステム配置に左右されずにホストの挙動を検証できるようにする。
    let shell = std::env::var_os("SHELL")
        .map(std::path::PathBuf::from)
        .filter(|candidate| candidate.is_file())
        .or_else(|| {
            std::env::var_os("PATH").and_then(|path| {
                std::env::split_paths(&path)
                    .map(|directory| directory.join("sh"))
                    .find(|candidate| candidate.is_file())
            })
        })
        .expect("test environment must provide a shell");
    std::fs::write(path, format!("#!{}\n{body}\n", shell.display())).unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).unwrap();
}

// 【補足】メインの契約テスト。手順:
// 1. ビルド済みドライバーを指定してホストを作り、start() で起動 → 状態が Ready になる。
// 2. SDK で接続し、メタデータ（埋め込みか・PID・契約バージョン・ホストのバンドル ID）が
//    start() の返した接続情報と一致することを確認。SDK 側のツール一覧も取得しておく。
// 3. 接続情報に入っている command/args/environment で MCP プロキシを起動し、MCP の手順どおり
//    initialize → notifications/initialized → tools/list を送る。ツール一覧が SDK と完全一致すること。
// 4. SDK で "embedded-sdk-window"（window 範囲）、MCP で "embedded-mcp-desktop"（desktop 範囲）の
//    セッションをそれぞれ開始する。
// 5. SDK から MCP 側のセッションは見えない（session_not_started）こと、MCP からは自分のセッションが
//    見えることを確認する（接続＝トランスポート単位でセッションが分離されている）。
// 6. stop() で停止 → 状態 Stopped、ソケットファイルも削除されていること。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn embedded_host_serves_sdk_and_mcp_with_one_contract() {
    let host = EmbeddedCuaDriverHost::new(
        env!("CARGO_BIN_EXE_qwen-cua-driver").into(),
        "com.trycua.embedded-contract-test".into(),
    )
    .expect("construct host");
    let connection = host.clone().start().await.expect("start embedded host");
    assert_eq!(host.state(), EmbeddedDriverHostState::Ready);

    let sdk = CuaDriver::connect(Some(connection.socket_path.clone())).expect("connect SDK");
    let metadata = sdk.metadata().await.expect("SDK metadata handshake");
    assert!(metadata.embedded);
    assert_eq!(metadata.pid, connection.pid);
    assert_eq!(metadata.contract_version, connection.contract_version);
    assert_eq!(
        metadata.host_bundle_id.as_deref(),
        Some("com.trycua.embedded-contract-test")
    );
    let sdk_tools: Value =
        serde_json::from_str(&sdk.list_tools_json().await.expect("SDK tools/list")).unwrap();

    let mut proxy_command = Command::new(&connection.mcp.command);
    proxy_command
        .args(&connection.mcp.args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    for variable in &connection.mcp.environment {
        proxy_command.env(&variable.name, &variable.value);
    }
    let mut proxy = spawn_in_job(&mut proxy_command).expect("spawn MCP proxy");
    let mut stdin = proxy.stdin.take().unwrap();
    let mut stdout = BufReader::new(proxy.stdout.take().unwrap());

    writeln!(
        stdin,
        "{}",
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": connection.mcp_protocol_version,
                "capabilities": {},
                "clientInfo": {"name": "embedded-contract-test", "version": "1"}
            }
        })
    )
    .unwrap();
    stdin.flush().unwrap();
    let initialize = read_json(&mut stdout);
    assert_eq!(initialize["id"], 1);
    assert!(initialize.get("result").is_some(), "{initialize:?}");

    writeln!(
        stdin,
        "{}",
        json!({"jsonrpc":"2.0","method":"notifications/initialized","params":{}})
    )
    .unwrap();
    writeln!(
        stdin,
        "{}",
        json!({"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}})
    )
    .unwrap();
    stdin.flush().unwrap();
    let listed = read_json(&mut stdout);
    let mcp_tools = tool_names(&listed["result"], "tools");
    assert_eq!(mcp_tools, tool_names(&sdk_tools, "tools"));
    assert!(mcp_tools.contains("get_desktop_state"));
    assert!(mcp_tools.contains("start_session"));

    let sdk_session = sdk
        .start_session(StartSessionInput {
            session: Some("embedded-sdk-window".into()),
            capture_scope: Some(CaptureScope::Window),
            cursor_theme: None,
        })
        .await
        .expect("start SDK-owned session");
    assert_eq!(sdk_session.state.capture_scope, CaptureScope::Window);

    writeln!(
        stdin,
        "{}",
        json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "start_session",
                "arguments": {
                    "session": "embedded-mcp-desktop",
                    "capture_scope": "desktop"
                }
            }
        })
    )
    .unwrap();
    stdin.flush().unwrap();
    let mcp_started = read_json(&mut stdout);
    assert_eq!(
        mcp_started["result"]["structuredContent"]["capture_scope"],
        "desktop"
    );

    // Session policy belongs to the session and ordinary lifecycle inspection
    // is transport-scoped: the SDK and MCP connections can each inspect their
    // own session without enumerating the other's label.
    // 方針は個々のセッションに属し、通常のライフサイクルの照会は
    // 接続するトランスポートの範囲に限定される。SDK と MCP の各接続は、
    // 相手のセッションのラベルを列挙せずに自身のセッションを照会できる。
    let sdk_state = sdk
        .get_session_state(GetSessionStateInput {
            session: Some("embedded-sdk-window".into()),
        })
        .await
        .expect("read SDK session");
    let foreign = sdk
        .get_session_state(GetSessionStateInput {
            session: Some("embedded-mcp-desktop".into()),
        })
        .await
        .expect_err("SDK transport must not inspect an MCP-created session");
    assert_eq!(sdk_state.capture_scope, CaptureScope::Window);
    assert!(matches!(
        foreign,
        DriverError::Tool { error_code, .. } if error_code == "session_not_started"
    ));

    writeln!(
        stdin,
        "{}",
        json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "get_session",
                "arguments": {"session": "embedded-mcp-desktop"}
            }
        })
    )
    .unwrap();
    stdin.flush().unwrap();
    let mcp_state = read_json(&mut stdout);
    assert_eq!(
        mcp_state["result"]["structuredContent"]["session"],
        "embedded-mcp-desktop"
    );

    // 【補足】stdin を閉じてプロキシに終了を促し、プロセスは reaper に預けて関数終了時に確実に回収する。
    drop(stdin);
    let mut reaper = ChildReaper::new();
    reaper.push(proxy);
    host.clone().stop().await.expect("stop embedded host");
    assert_eq!(host.state(), EmbeddedDriverHostState::Stopped);
    assert!(!std::path::Path::new(&connection.socket_path).exists());
}

// 【補足】stop() を呼ばずにホストを drop（破棄）しただけでも、3 秒以内にデーモンが終了し
// （接続できない かつ プロセスが存在しない）、孤児プロセスが残らないことを確認する。
// ホストアプリがクラッシュ・終了処理漏れをしても、利用者の PC に操作権限を持つデーモンが残らないための保証。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dropping_the_host_cannot_orphan_its_daemon() {
    let host = EmbeddedCuaDriverHost::new(
        env!("CARGO_BIN_EXE_qwen-cua-driver").into(),
        "com.trycua.embedded-drop-test".into(),
    )
    .expect("construct host");
    let connection = host.clone().start().await.expect("start embedded host");
    drop(host);

    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        if !CuaDriver::connect(Some(connection.socket_path.clone()))
            .unwrap()
            .is_available()
            && !process_is_alive(connection.pid)
        {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!(
        "embedded daemon survived host drop: pid={}, endpoint={}",
        connection.pid, connection.socket_path
    );
}

// 【補足】ライフサイクルの並行制御を確認する。
// 1. tokio::join! で start() を 3 つ同時に走らせても、デーモンは 1 つだけ起動され、
//    3 つとも同じ接続情報を受け取る（重複起動の防止＝coalesce）。
// 2. restart() すると generation（起動ごとに振られる UUID）が変わり、connection() も新しい値になる。
//    古い接続情報を持ち続けているクライアントを見分けるための識別子。
// 3. stop() 後、wait_for_exit でその世代のデーモンが正常終了（success）したことを確認する。
//    「lifetime pipe」はホストがデーモンの stdin を握っておき、閉じることで終了を伝える仕組み。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_start_coalesces_and_restart_rotates_generation() {
    let host = EmbeddedCuaDriverHost::new(
        env!("CARGO_BIN_EXE_qwen-cua-driver").into(),
        "com.trycua.embedded-lifecycle-test".into(),
    )
    .expect("construct host");

    let (left, right, third) = tokio::join!(
        host.clone().start(),
        host.clone().start(),
        host.clone().start()
    );
    let left = left.expect("first start");
    let right = right.expect("second start");
    let third = third.expect("third start");
    assert_eq!(left, right);
    assert_eq!(left, third);

    let first_generation = left.generation.clone();
    let restarted = host.clone().restart().await.expect("restart host");
    assert_ne!(restarted.generation, first_generation);
    assert_eq!(host.connection().as_ref(), Some(&restarted));

    host.clone().stop().await.expect("stop host");
    let exit = host
        .clone()
        .wait_for_exit(restarted.generation.clone())
        .await
        .expect("observe stopped generation");
    assert_eq!(exit.generation, restarted.generation);
    assert!(
        exit.success,
        "graceful lifetime-pipe shutdown should succeed"
    );
}

// 【補足】「stdin を読んで待ち続けるだけ（read _）」の偽ドライバーで、永遠に準備完了にならない状況を作る。
// start() を別タスク（tokio::spawn）で走らせ、状態が Starting になるまで待ってから stop() を呼ぶ。
// start() 側が StartupCancelled エラーで抜け、状態が Stopped になること＝起動待ちの呼び出し元が
// 起動タイムアウトまでブロックされ続けないことを確認する。
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stop_cancels_startup_and_unblocks_every_waiter() {
    let directory = tempfile::tempdir().unwrap();
    let binary = directory.path().join("never-ready-driver");
    write_test_shell_script(&binary, "read _");
    let host = EmbeddedCuaDriverHost::new(
        binary.to_string_lossy().into_owned(),
        "com.trycua.embedded-cancel-test".into(),
    )
    .expect("construct host");

    let starting = tokio::spawn(host.clone().start());
    let deadline = Instant::now() + Duration::from_secs(2);
    while host.state() != EmbeddedDriverHostState::Starting && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(host.state(), EmbeddedDriverHostState::Starting);

    host.clone().stop().await.expect("cancel startup");
    let start_error = starting.await.unwrap().unwrap_err();
    assert!(matches!(
        start_error,
        cua_driver_sdk::EmbeddedDriverError::StartupCancelled
    ));
    assert_eq!(host.state(), EmbeddedDriverHostState::Stopped);
}

// 【補足】起動直後に終了コード 7 で落ちる偽ドライバーを使う。start() が ExitedBeforeReady { code: Some(7) }
// を返し、毎回状態が Stopped に戻る（Starting のまま固まらない）ことを 64 回繰り返して確認する。
// 繰り返すのは、子の終了検知と状態遷移の間の競合（タイミング依存のバグ）を炙り出すため。
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn early_child_exit_resets_the_host_to_stopped() {
    let directory = tempfile::tempdir().unwrap();
    let binary = directory.path().join("early-exit-driver");
    write_test_shell_script(&binary, "exit 7");
    let host = EmbeddedCuaDriverHost::new(
        binary.to_string_lossy().into_owned(),
        "com.trycua.embedded-early-exit-test".into(),
    )
    .expect("construct host");
    for attempt in 1..=64 {
        let error = host.clone().start().await.unwrap_err();
        assert!(
            matches!(
                &error,
                cua_driver_sdk::EmbeddedDriverError::ExitedBeforeReady { code: Some(7) }
            ),
            "attempt {attempt}/64 returned {error:?}"
        );
        assert_eq!(
            host.state(),
            EmbeddedDriverHostState::Stopped,
            "attempt {attempt}/64 did not reset the host after {error:?}"
        );
    }
}
