use cua_driver_sdk::{
    ConfiguredDriverOptions, DriverExecutionMode, EmbeddedDriverHostOptions,
    EmbeddedEnvironmentVariable, EmbeddedPermissionMode, PrivateWorkerOptions,
    RuntimeAuthorizationOptions, SessionPermissionMode, TrustedSessionOptions,
};

// 【補足】このファイルの役割: cua-driver-sdk（Rust SDK、他言語バインディングの土台）の 2 つの組み込み形態について、
// 「権限（authority）が正しい持ち主にだけ与えられる」ことを確認する統合テスト。
// - private worker（CuaDriver::create_private_worker）: SDK オブジェクトがドライバーを子プロセスとして直接起動し、
//   標準入出力だけでやり取りする形態。デーモンもソケットも作らず、他プロセスから再接続できる窓口が無い。
// - embedded service（EmbeddedCuaDriverHost）: ホストアプリがデーモンをソケット付きで起動する形態。
//   ソケットに届く同一ユーザーの別プロセスが「信頼済みセッション」を勝手に作れないことが重要。
// - trusted session（create_trusted_session）: ホストが権限モードや TTL（有効期限）を決めて発行するセッション。
//   その中のツール呼び出しは発行時の認可内容に固定され、引数で別セッション名を指定してすり替えることはできない。
// - #[tokio::test] は非同期（async）テストを tokio ランタイム上で実行する属性。`.await` は Java の Future.get() に近いが、
//   スレッドをブロックせずに待つ。

// 【補足】各テストで共通の private worker 設定。
// - binary_path: テスト対象のビルド済みドライバー。host_bundle_id: 権限の帰属先として報告されるホストの識別子。
// - authorization: このワーカーで許す権限モード（standard と unrestricted）。unrestricted_acknowledged=true は
//   危険モードの利用に同意済みであることを示す。セッションの最大寿命 60 秒・最大アイドル 30 秒。
fn worker_options() -> PrivateWorkerOptions {
    PrivateWorkerOptions {
        binary_path: env!("CARGO_BIN_EXE_qwen-cua-driver").to_owned(),
        host_bundle_id: "com.trycua.private-worker-test".into(),
        startup_timeout_ms: Some(10_000),
        shutdown_timeout_ms: Some(2_000),
        configured_driver: ConfiguredDriverOptions {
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
        },
        environment: Vec::new(),
        inherit_stderr: true,
    }
}

// 【補足】private worker の基本性質を確認する。手順:
// 1. 実行モードが PrivateWorker で、socket_path が空（再接続できるエンドポイントが無い）であること。
// 2. metadata().pid がテストプロセス自身の PID と異なる（別プロセスで動いている）こと。
// 3. ツール一覧が空でないこと（ランタイムが正常に起動している）。
// 4. 信頼済みセッションから health_report を呼ぶと permission_denied にならないこと。
// 5. 引数に {"session": "other"} を入れて別セッションになりすますと permission_denied になること。
// 6. shutdown 後は is_available() が false になること。
#[tokio::test]
async fn private_worker_owns_one_runtime_without_a_reconnect_endpoint() {
    let driver = cua_driver_sdk::CuaDriver::create_private_worker(worker_options()).unwrap();
    assert_eq!(driver.execution_mode(), DriverExecutionMode::PrivateWorker);
    assert!(driver.socket_path().is_empty());
    assert!(driver.is_available());

    let metadata = driver.metadata().await.unwrap();
    assert_ne!(metadata.pid, std::process::id());
    let tools: serde_json::Value =
        serde_json::from_str(&driver.list_tools_json().await.unwrap()).unwrap();
    assert!(tools["tools"]
        .as_array()
        .is_some_and(|tools| !tools.is_empty()));

    let session = driver
        .create_trusted_session(TrustedSessionOptions {
            public_session: "worker-trusted".into(),
            mode: SessionPermissionMode::Standard,
            ttl_seconds: 60,
            idle_ttl_seconds: 30,
            capability_manifest_path: None,
            bounded_manifest_path: None,
        })
        .unwrap();
    let healthy = session
        .call_tool("health_report".into(), "{}".into())
        .await
        .unwrap();
    assert_ne!(healthy.error_code.as_deref(), Some("permission_denied"));

    let substituted = session
        .call_tool(
            "health_report".into(),
            serde_json::json!({"session": "other"}).to_string(),
        )
        .await
        .unwrap();
    assert_eq!(substituted.error_code.as_deref(), Some("permission_denied"));

    session.close();
    driver.shutdown().await.unwrap();
    assert!(!driver.is_available());
}

// 【補足】macOS 専用。カーソルオーバーレイは AppKit のメインスレッドでしか動かせないため、
// private worker がそのためのアダプターを用意していること（facility_unavailable にならないこと）を確認する。
// あわせて check_permissions の結果で、権限の帰属先（source.attribution）がワーカー自身ではなく
// ホスト（host_bundle_id）として報告されることを確認する。macOS の TCC 権限はホストアプリに付くため。
#[cfg(target_os = "macos")]
#[tokio::test]
async fn private_worker_owns_the_macos_cursor_overlay_facility() {
    let driver = cua_driver_sdk::CuaDriver::create_private_worker(worker_options()).unwrap();
    let result = driver
        .call_tool(
            "get_agent_cursor_state".into(),
            serde_json::json!({"session": "worker-overlay"}).to_string(),
        )
        .await
        .unwrap();
    assert_ne!(
        result.error_code.as_deref(),
        Some("facility_unavailable"),
        "private worker did not install its AppKit main-thread adapter"
    );
    let permissions = driver
        .call_tool(
            "check_permissions".into(),
            serde_json::json!({"prompt": true}).to_string(),
        )
        .await
        .unwrap();
    let structured: serde_json::Value =
        serde_json::from_str(permissions.structured_json.as_deref().unwrap()).unwrap();
    assert_eq!(structured["direct_capture_status"], "not_checked");
    assert_eq!(structured["source"]["attribution"], "host");
    assert_eq!(
        structured["source"]["host_bundle_id"],
        "com.trycua.private-worker-test"
    );
    driver.shutdown().await.unwrap();
}

// 【補足】Linux 専用（CUA_REQUIRE_GUI=1 のときだけ実行、それ以外は即 return でスキップ）。
// private worker がホストの X11 ディスプレイ（DISPLAY 環境変数）を引き継いで画面を扱えることを確認する。
// 1. standard セッションで list_windows がエラーにならない（日常的な観測に特別な認可ホストは不要）。
// 2. unrestricted セッションで start_session に capture_scope="desktop" を指定し、実効スコープも desktop になる。
// 3. get_desktop_state が画像を返す（実際に X11 からキャプチャできた）。
// 4. end_session で後片付けできる。
#[cfg(target_os = "linux")]
#[tokio::test]
async fn private_worker_inherits_the_interactive_linux_display_scope() {
    if std::env::var("CUA_REQUIRE_GUI").as_deref() != Ok("1") {
        return;
    }
    let has_x11 = std::env::var("DISPLAY").is_ok_and(|display| !display.is_empty());
    assert!(has_x11, "canonical GUI E2E requires an X11 DISPLAY");

    let driver = cua_driver_sdk::CuaDriver::create_private_worker(worker_options()).unwrap();
    let standard = driver
        .create_trusted_session(TrustedSessionOptions {
            public_session: "worker-standard-display-scope".into(),
            mode: SessionPermissionMode::Standard,
            ttl_seconds: 60,
            idle_ttl_seconds: 30,
            capability_manifest_path: None,
            bounded_manifest_path: None,
        })
        .unwrap();
    let observed = standard
        .call_tool("list_windows".into(), "{}".into())
        .await
        .unwrap();
    assert!(
        !observed.is_error,
        "routine standard-mode observation must not require an authorization host: {}",
        observed.text
    );
    standard.close();

    let session = driver
        .create_trusted_session(TrustedSessionOptions {
            public_session: "worker-display-scope".into(),
            mode: SessionPermissionMode::Unrestricted,
            ttl_seconds: 60,
            idle_ttl_seconds: 30,
            capability_manifest_path: None,
            bounded_manifest_path: None,
        })
        .unwrap();
    let started = session
        .call_tool(
            "start_session".into(),
            serde_json::json!({
                "session": "worker-display-scope",
                "capture_scope": "desktop"
            })
            .to_string(),
        )
        .await
        .unwrap();
    assert!(
        !started.is_error,
        "worker could not declare the trusted desktop capture scope: {}",
        started.text
    );
    let started_structured: serde_json::Value = serde_json::from_str(
        started
            .structured_json
            .as_deref()
            .expect("start_session omitted structuredContent"),
    )
    .unwrap();
    assert_eq!(started_structured["capture_scope"], "desktop");
    assert_eq!(started_structured["effective_scope"], "desktop");
    let desktop = session
        .call_tool("get_desktop_state".into(), "{}".into())
        .await
        .unwrap();
    assert!(
        !desktop.images.is_empty(),
        "worker inherited no usable X11 capture scope: {}",
        desktop.text
    );
    let ended = session
        .call_tool(
            "end_session".into(),
            serde_json::json!({"session": "worker-display-scope"}).to_string(),
        )
        .await
        .unwrap();
    assert!(
        !ended.is_error,
        "worker could not end session: {}",
        ended.text
    );
    session.close();
    driver.shutdown().await.unwrap();
}

// 【補足】SDK オブジェクトを drop（Java でいえば参照を捨てて GC される／close される状況）すると、
// 子プロセスのワーカーも終了することを確認する。kill(pid, 0) はシグナルを送らずに「プロセスが存在するか」だけを
// 調べる Unix の定石で、0 が返る間は生存している。3 秒以内に消えなければ失敗（孤児プロセスが残る不具合）。
#[tokio::test]
async fn dropping_the_host_closes_and_terminates_the_private_worker() {
    let driver = cua_driver_sdk::CuaDriver::create_private_worker(worker_options()).unwrap();
    let pid = driver.metadata().await.unwrap().pid;
    drop(driver);

    #[cfg(unix)]
    {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while unsafe { libc::kill(pid as i32, 0) } == 0 && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert_ne!(
            unsafe { libc::kill(pid as i32, 0) },
            0,
            "private worker must not outlive its owning SDK object"
        );
    }
}

// 【補足】embedded service の権限が「起動したホストとの元の接続」に結び付いていることを確認する。手順:
// 1. EmbeddedCuaDriverHost でデーモンを起動し、そのソケットに接続して信頼済みセッションを作る（成功するはず）。
// 2. このテストバイナリ自身を子プロセスとして再実行し、下の service_untrusted_child_probe だけを走らせる。
//    子プロセスは同じユーザーで同じソケットに到達できるが、ホストのプロセスではない。
// 3. 子プロセスでの信頼済みセッション作成が拒否されれば（子のテストが成功すれば）合格。
// 「同じユーザーならソケットに触れる」だけで権限を得られると、同一ユーザーの任意プロセスに GUI 操作権を奪われるため。
#[tokio::test]
async fn embedded_service_binds_authority_to_the_original_host_connection() {
    let host = cua_driver_sdk::EmbeddedCuaDriverHost::with_options(EmbeddedDriverHostOptions {
        binary_path: env!("CARGO_BIN_EXE_qwen-cua-driver").to_owned(),
        host_bundle_id: "com.trycua.trusted-service-test".into(),
        socket_path: None,
        startup_timeout_ms: Some(10_000),
        shutdown_timeout_ms: Some(2_000),
        permission_mode: Some(EmbeddedPermissionMode::Standard),
        capability_manifest_path: None,
        approve_capability_manifest: false,
        session_policy_path: None,
        approve_session_policy: false,
        dangerously_bypass_approvals: false,
        environment: Vec::<EmbeddedEnvironmentVariable>::new(),
        inherit_stderr: true,
    })
    .unwrap();
    let connection = host.clone().start().await.unwrap();
    let driver = cua_driver_sdk::CuaDriver::connect(Some(connection.socket_path));
    let driver = driver.unwrap();
    let session = driver
        .create_trusted_session(TrustedSessionOptions {
            public_session: "service-trusted".into(),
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

    let child = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--ignored",
            "--exact",
            "service_untrusted_child_probe",
            "--nocapture",
        ])
        .env(
            "CUA_DRIVER_TEST_TRUSTED_SERVICE_SOCKET",
            driver.socket_path(),
        )
        .status()
        .unwrap();
    assert!(
        child.success(),
        "a non-parent same-user process must be refused before delegated authority is created"
    );

    session.close();
    host.stop().await.unwrap();
}

// 【補足】上のテストから子プロセスとしてのみ実行されるプローブ（#[ignore] なので通常実行では走らない）。
// 環境変数で受け取ったソケットに接続し、信頼済みセッションの作成が Err になることを確認する。
#[test]
#[ignore = "subprocess-only trusted-service authentication probe"]
fn service_untrusted_child_probe() {
    let socket = std::env::var("CUA_DRIVER_TEST_TRUSTED_SERVICE_SOCKET").unwrap();
    let driver = cua_driver_sdk::CuaDriver::connect(Some(socket)).unwrap();
    let result = driver.create_trusted_session(TrustedSessionOptions {
        public_session: "forged-service-session".into(),
        mode: SessionPermissionMode::Standard,
        ttl_seconds: 60,
        idle_ttl_seconds: 30,
        capability_manifest_path: None,
        bounded_manifest_path: None,
    });
    assert!(
        result.is_err(),
        "same-user reachability without embedded-host process identity is not authority"
    );
}
