//! Rust-owned lifecycle for a host-embedded Cua Driver daemon.
//!
//! Language bindings deliberately expose this object rather than reimplementing
//! process, endpoint, readiness, authorization, and cleanup logic per runtime.
//!
//! ホストに埋め込んだ Cua Driver デーモンのライフサイクルを Rust で管理する。
//!
//! 各言語のバインディングでプロセス、接続先、準備状態、認可、
//! 後始末を実装し直さず、このオブジェクトを公開して共通の処理を使う。

// 【補足】このファイルの役割: ホストアプリ（例: デスクトップアプリ）が cua-driver の実行ファイルを
// 子プロセス（デーモン）として起動・監視・停止するための `EmbeddedCuaDriverHost` を提供する。
// UniFFI で Python / Kotlin / Swift などにも公開される（`uniffi::Object` 等の属性）。
// 起動から接続までの流れ（perform_start）:
//   1. ソケットパス（Unix ドメインソケット / Windows 名前付きパイプ）を決め、古いソケットを安全に片付ける。
//   2. `cua-driver serve --embedded ...` を環境変数を絞った状態（env_clear + 許可リスト）で起動する。
//   3. ソケットが現れるまで 50ms 間隔でポーリングし、メタデータ（pid・契約バージョン等）を問い合わせる。
//   4. pid やバージョンが一致することを確認し、MCP クライアント用の接続設定を返す。
// 停止は「子の標準入力を閉じる（親が生きている合図をやめる）→ 待つ → 応答がなければ kill」。
// 利用例: crates/cua-driver/tests/embedded_host_sdk_mcp_test.rs。

use cua_driver_contract::{
    CAPABILITY_VERSION, CONTRACT_VERSION, MCP_PROTOCOL_VERSION, TOOLS_LIST_SCHEMA_VERSION,
};
use cua_driver_core::daemon::{request_daemon_metadata, DaemonMetadata};
use std::collections::BTreeMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use thiserror::Error;
use tokio::io::AsyncWriteExt as _;
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::Notify;
use uuid::Uuid;

const DEFAULT_STARTUP_TIMEOUT_MS: u64 = 10_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS: u64 = 2_000;
const HANDSHAKE_ATTEMPT_TIMEOUT_MS: u64 = 500;

// 【補足】デーモンの権限モード。Standard=通常（危険操作は都度承認）、Bounded=能力マニフェストで
// 許可された範囲だけ、Unrestricted=承認なし（dangerously_bypass_approvals の明示が必須）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum EmbeddedPermissionMode {
    Standard,
    Bounded,
    Unrestricted,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct EmbeddedEnvironmentVariable {
    pub name: String,
    pub value: String,
}

// 【補足】ホストが指定する起動オプション。binary_path は cua-driver 実行ファイルの絶対パス、
// host_bundle_id はホストアプリの識別子（例: com.example.app）、environment は子プロセスへ渡す
// 追加の環境変数（許可リストにあるものだけ有効）、inherit_stderr はデーモンのログを親に流すか。
#[derive(Debug, Clone, uniffi::Record)]
pub struct EmbeddedDriverHostOptions {
    pub binary_path: String,
    pub host_bundle_id: String,
    pub socket_path: Option<String>,
    pub startup_timeout_ms: Option<u64>,
    pub shutdown_timeout_ms: Option<u64>,
    pub permission_mode: Option<EmbeddedPermissionMode>,
    #[uniffi(default = None)]
    pub capability_manifest_path: Option<String>,
    #[uniffi(default = false)]
    pub approve_capability_manifest: bool,
    /// Deprecated aliases retained for compatibility.
    ///
    /// 互換性のために残している非推奨の別名。
    pub session_policy_path: Option<String>,
    pub approve_session_policy: bool,
    pub dangerously_bypass_approvals: bool,
    pub environment: Vec<EmbeddedEnvironmentVariable>,
    pub inherit_stderr: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct EmbeddedMcpConfiguration {
    pub command: String,
    pub args: Vec<String>,
    pub environment: Vec<EmbeddedEnvironmentVariable>,
}

// 【補足】起動成功時に返す接続情報。generation は起動ごとに振る UUID で、再起動後に古い接続情報や
// 終了通知を取り違えないための世代番号。mcp は MCP クライアントの設定（command/args）にそのまま使える。
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct EmbeddedDriverConnection {
    pub socket_path: String,
    pub pid: u32,
    pub generation: String,
    pub driver_version: String,
    pub contract_version: String,
    pub mcp_protocol_version: String,
    pub mcp: EmbeddedMcpConfiguration,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum EmbeddedDriverHostState {
    Stopped,
    Starting,
    Ready,
    Stopping,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct EmbeddedDriverExit {
    pub generation: String,
    pub code: Option<i32>,
    pub success: bool,
}

#[derive(Debug, Error, uniffi::Error)]
pub enum EmbeddedDriverError {
    #[error("invalid embedded host configuration: {reason}")]
    Configuration { reason: String },
    #[error("embedded endpoint conflict at {path}: {reason}")]
    EndpointConflict { path: String, reason: String },
    #[error("failed to spawn embedded cua-driver at {binary_path}: {reason}")]
    Spawn { binary_path: String, reason: String },
    #[error("embedded cua-driver startup was cancelled")]
    StartupCancelled,
    #[error("embedded cua-driver did not become ready within {timeout_ms}ms")]
    StartupTimeout { timeout_ms: u64 },
    #[error("embedded cua-driver exited before readiness (code={code:?})")]
    ExitedBeforeReady { code: Option<i32> },
    #[error("embedded daemon is incompatible: {reason}")]
    IncompatibleDaemon { reason: String },
    #[error("embedded host lifecycle error: {reason}")]
    Lifecycle { reason: String },
}

#[derive(Debug, Clone)]
struct ValidatedOptions {
    binary_path: String,
    host_bundle_id: String,
    socket_path: Option<String>,
    startup_timeout: Duration,
    shutdown_timeout: Duration,
    permission_mode: EmbeddedPermissionMode,
    session_policy_path: Option<String>,
    approve_session_policy: bool,
    dangerously_bypass_approvals: bool,
    environment: Vec<EmbeddedEnvironmentVariable>,
    inherit_stderr: bool,
}

// 【補足】ソケットファイルの同一性（デバイス番号＋inode）。後片付けで削除する際、同じパスに
// 別プロセスが作った別のソケットを誤って消さないよう、自分が作ったものか照合するために使う。
#[cfg(unix)]
#[derive(Debug, Clone)]
struct EndpointIdentity {
    device: u64,
    inode: u64,
}

#[cfg(not(unix))]
#[derive(Debug, Clone)]
struct EndpointIdentity;

struct RunningProcess {
    connection: EmbeddedDriverConnection,
    child: Child,
    liveness: Option<ChildStdin>,
    endpoint_identity: EndpointIdentity,
}

// 【補足】ホストの状態機械（ステートマシン）: Stopped → Starting → Ready → Stopping → Stopped。
// Starting は cancel フラグを持ち、起動中に stop() が呼ばれたら途中で中止できる。
enum HostPhase {
    Stopped,
    Starting {
        generation: String,
        cancel: Arc<AtomicBool>,
    },
    Ready(Box<RunningProcess>),
    Stopping {
        generation: String,
    },
}

struct HostInner {
    phase: HostPhase,
    last_exit: Option<EmbeddedDriverExit>,
}

// 【補足】公開オブジェクト本体。inner（状態）を Mutex で保護し、状態が変わるたびに changed（Notify）で
// 待機中の start()/stop() を起こす。同時に start と stop が呼ばれても状態が壊れない設計。
#[derive(uniffi::Object)]
pub struct EmbeddedCuaDriverHost {
    options: ValidatedOptions,
    inner: Mutex<HostInner>,
    changed: Notify,
}

// 【補足】状態遷移のガード（RAII）。起動・停止処理の途中で Future が破棄されたり（呼び出し側が
// キャンセル）、エラーで早期 return した場合でも、Drop で状態を Stopped に戻し後片付けする。
// 正常に完了したときは disarm() で無効化し、Drop 時に何もしないようにする。
struct StartupTransitionGuard {
    host: Arc<EmbeddedCuaDriverHost>,
    generation: String,
    armed: bool,
}

struct StopTransitionGuard {
    host: Arc<EmbeddedCuaDriverHost>,
    running: Option<RunningProcess>,
    armed: bool,
}

impl StopTransitionGuard {
    fn running_mut(&mut self) -> &mut RunningProcess {
        self.running
            .as_mut()
            .expect("stop transition must own its process")
    }

    fn disarm(&mut self) -> RunningProcess {
        self.armed = false;
        self.running
            .take()
            .expect("stop transition must own its process")
    }
}

impl Drop for StopTransitionGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let Some(mut running) = self.running.take() else {
            return;
        };
        let generation = running.connection.generation.clone();
        drop(running.liveness.take());
        let _ = running.child.start_kill();
        cleanup_owned_endpoint(&running.connection.socket_path, &running.endpoint_identity);
        // Drop the kill-on-drop child before waking a concurrent starter.
        // 並行して起動を待つ処理に通知する前に、破棄時に終了される子プロセスを解放する。
        drop(running);

        let mut inner = self.host.inner.lock().unwrap();
        if matches!(
            &inner.phase,
            HostPhase::Stopping { generation: current } if current == &generation
        ) {
            inner.phase = HostPhase::Stopped;
        }
        drop(inner);
        self.host.changed.notify_waiters();
    }
}

impl StartupTransitionGuard {
    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for StartupTransitionGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let mut inner = self.host.inner.lock().unwrap();
        if matches!(
            &inner.phase,
            HostPhase::Starting { generation, .. } if generation == &self.generation
        ) {
            inner.phase = HostPhase::Stopped;
            drop(inner);
            self.host.changed.notify_waiters();
        }
    }
}

#[uniffi::export(async_runtime = "tokio")]
impl EmbeddedCuaDriverHost {
    #[uniffi::constructor]
    pub fn new(
        binary_path: String,
        host_bundle_id: String,
    ) -> Result<Arc<Self>, EmbeddedDriverError> {
        Self::with_options(EmbeddedDriverHostOptions {
            binary_path,
            host_bundle_id,
            socket_path: None,
            startup_timeout_ms: None,
            shutdown_timeout_ms: None,
            permission_mode: None,
            capability_manifest_path: None,
            approve_capability_manifest: false,
            session_policy_path: None,
            approve_session_policy: false,
            dangerously_bypass_approvals: false,
            environment: Vec::new(),
            inherit_stderr: true,
        })
    }

    #[uniffi::constructor]
    pub fn with_options(
        options: EmbeddedDriverHostOptions,
    ) -> Result<Arc<Self>, EmbeddedDriverError> {
        Ok(Arc::new(Self {
            options: validate_options(options)?,
            inner: Mutex::new(HostInner {
                phase: HostPhase::Stopped,
                last_exit: None,
            }),
            changed: Notify::new(),
        }))
    }

    pub fn state(&self) -> EmbeddedDriverHostState {
        let mut inner = self.inner.lock().unwrap();
        self.refresh_exit_locked(&mut inner);
        match inner.phase {
            HostPhase::Stopped => EmbeddedDriverHostState::Stopped,
            HostPhase::Starting { .. } => EmbeddedDriverHostState::Starting,
            HostPhase::Ready(_) => EmbeddedDriverHostState::Ready,
            HostPhase::Stopping { .. } => EmbeddedDriverHostState::Stopping,
        }
    }

    pub fn connection(&self) -> Option<EmbeddedDriverConnection> {
        let mut inner = self.inner.lock().unwrap();
        self.refresh_exit_locked(&mut inner);
        match &inner.phase {
            HostPhase::Ready(running) => Some(running.connection.clone()),
            _ => None,
        }
    }

    // 【補足】起動要求。Ready なら既存の接続情報を返し、Stopped なら Starting に遷移して起動処理へ、
    // Starting / Stopping 中なら状態変化を待ってからやり直す（ループ）。notified() をロック前に
    // 作っておくことで、確認と待機の間に来た通知を取りこぼさない。
    pub async fn start(self: Arc<Self>) -> Result<EmbeddedDriverConnection, EmbeddedDriverError> {
        loop {
            let notified = self.changed.notified();
            let transition = {
                let mut inner = self.inner.lock().unwrap();
                self.refresh_exit_locked(&mut inner);
                match &inner.phase {
                    HostPhase::Ready(running) => return Ok(running.connection.clone()),
                    HostPhase::Stopped => {
                        let generation = Uuid::new_v4().to_string();
                        let cancel = Arc::new(AtomicBool::new(false));
                        inner.phase = HostPhase::Starting {
                            generation: generation.clone(),
                            cancel: cancel.clone(),
                        };
                        Some((generation, cancel))
                    }
                    HostPhase::Starting { .. } | HostPhase::Stopping { .. } => None,
                }
            };
            if let Some((generation, cancel)) = transition {
                return self.clone().perform_start(generation, cancel).await;
            }
            notified.await;
        }
    }

    // 【補足】停止要求。Starting 中なら cancel フラグを立てて起動側の中止を待ち、Ready なら
    // Stopping に遷移して finish_stop() で実際の停止を行う。Stopped なら何もしない（冪等）。
    pub async fn stop(self: Arc<Self>) -> Result<(), EmbeddedDriverError> {
        loop {
            let notified = self.changed.notified();
            enum Action {
                Done,
                Wait,
                Stop(Box<RunningProcess>),
            }
            let action = {
                let mut inner = self.inner.lock().unwrap();
                self.refresh_exit_locked(&mut inner);
                match &mut inner.phase {
                    HostPhase::Stopped => Action::Done,
                    HostPhase::Starting { cancel, .. } => {
                        cancel.store(true, Ordering::Release);
                        Action::Wait
                    }
                    HostPhase::Stopping { .. } => Action::Wait,
                    HostPhase::Ready(_) => {
                        let phase = std::mem::replace(&mut inner.phase, HostPhase::Stopped);
                        let HostPhase::Ready(running) = phase else {
                            unreachable!()
                        };
                        inner.phase = HostPhase::Stopping {
                            generation: running.connection.generation.clone(),
                        };
                        Action::Stop(running)
                    }
                }
            };
            match action {
                Action::Done => return Ok(()),
                Action::Wait => notified.await,
                Action::Stop(running) => return self.clone().finish_stop(*running).await,
            }
        }
    }

    pub async fn restart(self: Arc<Self>) -> Result<EmbeddedDriverConnection, EmbeddedDriverError> {
        self.clone().stop().await?;
        self.start().await
    }

    // 【補足】指定した世代（generation）のデーモンが終了するまで 50ms 間隔で待ち、終了コードを返す。
    // その世代がすでに存在しない（別の世代に入れ替わった等）場合はエラー。
    pub async fn wait_for_exit(
        self: Arc<Self>,
        generation: String,
    ) -> Result<EmbeddedDriverExit, EmbeddedDriverError> {
        loop {
            {
                let mut inner = self.inner.lock().unwrap();
                self.refresh_exit_locked(&mut inner);
                if let Some(exit) = &inner.last_exit {
                    if exit.generation == generation {
                        return Ok(exit.clone());
                    }
                }
                let still_live = match &inner.phase {
                    HostPhase::Starting {
                        generation: current,
                        ..
                    }
                    | HostPhase::Stopping {
                        generation: current,
                    } => current == &generation,
                    HostPhase::Ready(running) => running.connection.generation == generation,
                    HostPhase::Stopped => false,
                };
                if !still_live {
                    return Err(EmbeddedDriverError::Lifecycle {
                        reason: format!("generation {generation} is not live or recently exited"),
                    });
                }
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
}

impl EmbeddedCuaDriverHost {
    async fn perform_start(
        self: Arc<Self>,
        generation: String,
        cancel: Arc<AtomicBool>,
    ) -> Result<EmbeddedDriverConnection, EmbeddedDriverError> {
        let mut transition_guard = StartupTransitionGuard {
            host: self.clone(),
            generation: generation.clone(),
            armed: true,
        };
        let socket_path = self
            .options
            .socket_path
            .clone()
            .unwrap_or_else(|| default_socket_path(&generation));
        prepare_endpoint(&socket_path)?;

        // 【補足】env_clear() で親の環境変数をすべて消し、safe_environment() の許可リストに
        // 合うものだけを渡す。API キー等の秘密情報がデーモンへ漏れるのを防ぐため。
        // stdin は「親の生存確認用パイプ」（--parent-liveness-stdio）で、親が死ぬとパイプが閉じ、
        // デーモンが自動終了する。kill_on_drop は Child が破棄されたら子を kill する指定。
        let mut command = Command::new(&self.options.binary_path);
        command
            .args(self.serve_args(&socket_path))
            .env_clear()
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(if self.options.inherit_stderr {
                Stdio::inherit()
            } else {
                Stdio::null()
            })
            .kill_on_drop(true);
        #[cfg(target_os = "windows")]
        prevent_console_window(&mut command);
        for variable in safe_environment(&self.options.environment) {
            command.env(variable.name, variable.value);
        }
        command.env(
            "CUA_DRIVER_EMBEDDED_HOST_PID",
            std::process::id().to_string(),
        );

        let mut child = command
            .spawn()
            .map_err(|error| EmbeddedDriverError::Spawn {
                binary_path: self.options.binary_path.clone(),
                reason: error.to_string(),
            })?;
        let pid = child.id().ok_or_else(|| EmbeddedDriverError::Spawn {
            binary_path: self.options.binary_path.clone(),
            reason: "spawned process has no pid".into(),
        })?;
        let mut liveness = child
            .stdin
            .take()
            .ok_or_else(|| EmbeddedDriverError::Spawn {
                binary_path: self.options.binary_path.clone(),
                reason: "failed to create parent-liveness stdin pipe".into(),
            })?;

        // 【補足】準備完了待ちループ。毎回「キャンセルされたか」「子が既に終了したか」「期限切れか」を
        // 確認し、ソケットが現れていればメタデータ要求（同期 I/O なので spawn_blocking）を最大 500ms 試す。
        // `Ok(Ok(Ok(metadata)))` はタイムアウト・スレッド結合・要求それぞれの Result が全部成功した場合。
        let deadline = tokio::time::Instant::now() + self.options.startup_timeout;
        let metadata = loop {
            if cancel.load(Ordering::Acquire) {
                terminate_startup_child(&mut child, &mut liveness).await;
                return Err(EmbeddedDriverError::StartupCancelled);
            }
            if let Some(status) =
                child
                    .try_wait()
                    .map_err(|error| EmbeddedDriverError::Lifecycle {
                        reason: format!("inspect startup child: {error}"),
                    })?
            {
                return Err(EmbeddedDriverError::ExitedBeforeReady {
                    code: status.code(),
                });
            }
            if tokio::time::Instant::now() >= deadline {
                terminate_startup_child(&mut child, &mut liveness).await;
                return Err(EmbeddedDriverError::StartupTimeout {
                    timeout_ms: self.options.startup_timeout.as_millis() as u64,
                });
            }

            if endpoint_may_be_ready(&socket_path) {
                let path = socket_path.clone();
                let attempt = tokio::task::spawn_blocking(move || request_daemon_metadata(&path));
                match tokio::time::timeout(
                    Duration::from_millis(HANDSHAKE_ATTEMPT_TIMEOUT_MS),
                    attempt,
                )
                .await
                {
                    Ok(Ok(Ok(metadata))) => break metadata,
                    Ok(Ok(Err(_))) => {}
                    Ok(Err(join_error)) => {
                        terminate_startup_child(&mut child, &mut liveness).await;
                        return Err(EmbeddedDriverError::Lifecycle {
                            reason: format!("daemon metadata task failed: {join_error}"),
                        });
                    }
                    Err(_) => {
                        terminate_startup_child(&mut child, &mut liveness).await;
                        return Err(EmbeddedDriverError::StartupTimeout {
                            timeout_ms: self.options.startup_timeout.as_millis() as u64,
                        });
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        };

        let endpoint_identity = match capture_endpoint_identity(&socket_path) {
            Ok(identity) => identity,
            Err(error) => {
                terminate_startup_child(&mut child, &mut liveness).await;
                return Err(error);
            }
        };
        if let Err(error) = validate_metadata(&metadata, pid, &self.options.host_bundle_id) {
            terminate_startup_child(&mut child, &mut liveness).await;
            cleanup_owned_endpoint(&socket_path, &endpoint_identity);
            return Err(error);
        }
        let connection = EmbeddedDriverConnection {
            socket_path: socket_path.clone(),
            pid,
            generation: generation.clone(),
            driver_version: metadata.driver_version,
            contract_version: metadata.contract_version,
            mcp_protocol_version: metadata.mcp_protocol_version,
            mcp: self.mcp_configuration(&socket_path),
        };

        if cancel.load(Ordering::Acquire) {
            terminate_startup_child(&mut child, &mut liveness).await;
            cleanup_owned_endpoint(&socket_path, &endpoint_identity);
            return Err(EmbeddedDriverError::StartupCancelled);
        }
        let mut pending = Some(RunningProcess {
            connection: connection.clone(),
            child,
            liveness: Some(liveness),
            endpoint_identity,
        });
        // 【補足】ロックを取り直して、まだ同じ世代の Starting であることを確認してから Ready にする。
        // 起動処理の間に stop() が割り込んでいたら、作ったプロセスを片付けて StartupCancelled を返す。
        let still_starting = {
            let mut inner = self.inner.lock().unwrap();
            let still_starting = matches!(
                &inner.phase,
                HostPhase::Starting { generation: current, .. } if current == &generation
            );
            if still_starting {
                inner.last_exit = None;
                inner.phase = HostPhase::Ready(Box::new(pending.take().unwrap()));
            }
            still_starting
        };
        if !still_starting {
            let mut running = pending.unwrap();
            let mut liveness = running.liveness.take().unwrap();
            terminate_startup_child(&mut running.child, &mut liveness).await;
            cleanup_owned_endpoint(&socket_path, &running.endpoint_identity);
            return Err(EmbeddedDriverError::StartupCancelled);
        }
        transition_guard.disarm();
        self.changed.notify_waiters();
        Ok(connection)
    }

    async fn finish_stop(
        self: Arc<Self>,
        running: RunningProcess,
    ) -> Result<(), EmbeddedDriverError> {
        let mut transition_guard = StopTransitionGuard {
            host: self.clone(),
            running: Some(running),
            armed: true,
        };
        if let Some(mut liveness) = transition_guard.running_mut().liveness.take() {
            // Closing the write side is the primary graceful shutdown signal.
            // 書き込み側を閉じることが正常終了を求める主な合図となる。
            let _ = liveness.shutdown().await;
            drop(liveness);
        }
        let status = {
            let running = transition_guard.running_mut();
            match tokio::time::timeout(self.options.shutdown_timeout, running.child.wait()).await {
                Ok(result) => result.map_err(|error| EmbeddedDriverError::Lifecycle {
                    reason: format!("wait for embedded daemon: {error}"),
                }),
                Err(_) => {
                    match running.child.start_kill() {
                        Ok(()) => running.child.wait().await.map_err(|error| {
                            EmbeddedDriverError::Lifecycle {
                                reason: format!("reap force-killed embedded daemon: {error}"),
                            }
                        }),
                        Err(error) => Err(EmbeddedDriverError::Lifecycle {
                            reason: format!("force-kill embedded daemon: {error}"),
                        }),
                    }
                }
            }
        };
        let running = transition_guard.disarm();
        cleanup_owned_endpoint(&running.connection.socket_path, &running.endpoint_identity);
        {
            let mut inner = self.inner.lock().unwrap();
            inner.phase = HostPhase::Stopped;
            if let Ok(status) = &status {
                inner.last_exit = Some(EmbeddedDriverExit {
                    generation: running.connection.generation,
                    code: status.code(),
                    success: status.success(),
                });
            }
        }
        self.changed.notify_waiters();
        status.map(|_| ())
    }

    // 【補足】デーモン起動時のコマンドライン引数を組み立てる。例:
    //   cua-driver serve --embedded --parent-liveness-stdio --no-permissions-gate
    //     --socket /tmp/qwen-cua-123-abcd1234.sock --host-bundle-id com.example.app
    //     --permission-mode standard
    // --no-permissions-gate は OS 権限の確認 UI をホスト側が担うため、デーモン側では出さない指定【推測】。
    fn serve_args(&self, socket_path: &str) -> Vec<String> {
        let mut args = vec![
            "serve".into(),
            "--embedded".into(),
            "--parent-liveness-stdio".into(),
            "--no-permissions-gate".into(),
            "--socket".into(),
            socket_path.into(),
            "--host-bundle-id".into(),
            self.options.host_bundle_id.clone(),
            "--permission-mode".into(),
            match self.options.permission_mode {
                EmbeddedPermissionMode::Standard => "standard",
                EmbeddedPermissionMode::Bounded => "bounded",
                EmbeddedPermissionMode::Unrestricted => "unrestricted",
            }
            .into(),
        ];
        if let Some(path) = &self.options.session_policy_path {
            args.extend(["--capability-manifest".into(), path.clone()]);
        }
        if self.options.approve_session_policy {
            args.push("--approve-capability-manifest".into());
        }
        if self.options.dangerously_bypass_approvals {
            args.push("--dangerously-bypass-approvals".into());
        }
        args
    }

    fn mcp_configuration(&self, socket_path: &str) -> EmbeddedMcpConfiguration {
        EmbeddedMcpConfiguration {
            command: self.options.binary_path.clone(),
            args: vec![
                "mcp".into(),
                "--embedded".into(),
                "--socket".into(),
                socket_path.into(),
                "--host-bundle-id".into(),
                self.options.host_bundle_id.clone(),
            ],
            // Arguments carry the complete embedded routing contract. Keeping
            // this empty avoids leaking daemon-only authorization state into
            // the generic MCP proxy process.
            // 埋め込み時のルーティングに必要な情報はすべて引数で
            // 渡す。ここを空に保つことで、デーモン専用の
            // 認可状態が汎用 MCP プロキシプロセスに渡るのを防ぐ。
            environment: Vec::new(),
        }
    }

    // 【補足】Ready 中の子プロセスが勝手に終了していないか確認し、終了していれば Stopped に戻して
    // 終了情報（last_exit）を記録する。state()/connection()/start() などの冒頭で毎回呼ばれる。
    // 呼び出し側がすでにロックを持っている前提（_locked の名前の由来）。
    fn refresh_exit_locked(&self, inner: &mut HostInner) {
        let phase = std::mem::replace(&mut inner.phase, HostPhase::Stopped);
        match phase {
            HostPhase::Ready(mut running) => match running.child.try_wait() {
                Ok(Some(status)) => {
                    cleanup_owned_endpoint(
                        &running.connection.socket_path,
                        &running.endpoint_identity,
                    );
                    inner.last_exit = Some(EmbeddedDriverExit {
                        generation: running.connection.generation,
                        code: status.code(),
                        success: status.success(),
                    });
                }
                Ok(None) | Err(_) => inner.phase = HostPhase::Ready(running),
            },
            other => inner.phase = other,
        }
    }
}

impl Drop for EmbeddedCuaDriverHost {
    fn drop(&mut self) {
        let mut inner = self.inner.lock().unwrap();
        let phase = std::mem::replace(&mut inner.phase, HostPhase::Stopped);
        match phase {
            HostPhase::Starting { cancel, .. } => cancel.store(true, Ordering::Release),
            HostPhase::Ready(mut running) => {
                drop(running.liveness.take());
                let _ = running.child.start_kill();
                cleanup_owned_endpoint(&running.connection.socket_path, &running.endpoint_identity);
            }
            HostPhase::Stopped | HostPhase::Stopping { .. } => {}
        }
    }
}

// 【補足】起動オプションの検証。主なルール:
//   - binary_path は絶対パス、host_bundle_id は 1〜255 文字で空白・制御文字なし。
//   - タイムアウトは正の値。マニフェストのパスと承認フラグは必ずセットで指定する。
//   - Standard では承認バイパス不可、Bounded はマニフェスト必須、Unrestricted はバイパスの明示が必須。
//   - 追加の環境変数は許可リストにある名前だけ。
// 危険な設定を「うっかり」有効にできないよう、組み合わせが不正なら Configuration エラーにする。
fn validate_options(
    options: EmbeddedDriverHostOptions,
) -> Result<ValidatedOptions, EmbeddedDriverError> {
    if options.binary_path.trim().is_empty() {
        return configuration_error("binary_path must not be empty");
    }
    if !std::path::Path::new(&options.binary_path).is_absolute() {
        return configuration_error("binary_path must be absolute");
    }
    if options.host_bundle_id.trim().is_empty()
        || options.host_bundle_id.len() > 255
        || options
            .host_bundle_id
            .chars()
            .any(|character| character.is_control() || character.is_whitespace())
    {
        return configuration_error(
            "host_bundle_id must be 1-255 non-whitespace, non-control characters",
        );
    }
    let startup_timeout_ms = options
        .startup_timeout_ms
        .unwrap_or(DEFAULT_STARTUP_TIMEOUT_MS);
    let shutdown_timeout_ms = options
        .shutdown_timeout_ms
        .unwrap_or(DEFAULT_SHUTDOWN_TIMEOUT_MS);
    if startup_timeout_ms == 0 || shutdown_timeout_ms == 0 {
        return configuration_error("startup and shutdown timeouts must be positive");
    }
    let permission_mode = options
        .permission_mode
        .unwrap_or(EmbeddedPermissionMode::Standard);
    if options.capability_manifest_path.is_some()
        && options.session_policy_path.is_some()
        && options.capability_manifest_path != options.session_policy_path
    {
        return configuration_error(
            "capability_manifest_path conflicts with deprecated session_policy_path",
        );
    }
    let capability_manifest_path = options
        .capability_manifest_path
        .clone()
        .or_else(|| options.session_policy_path.clone());
    let capability_manifest_approved =
        options.approve_capability_manifest || options.approve_session_policy;
    let manifest_configured = capability_manifest_path
        .as_deref()
        .is_some_and(|path| !path.trim().is_empty());
    if capability_manifest_path.is_some() && !manifest_configured {
        return configuration_error("capability manifest path must not be empty");
    }
    if manifest_configured != capability_manifest_approved {
        return configuration_error(
            "capability manifest path and approval acknowledgement must be supplied together",
        );
    }
    match permission_mode {
        EmbeddedPermissionMode::Standard => {
            if options.dangerously_bypass_approvals {
                return configuration_error(
                    "dangerously_bypass_approvals is valid only in unrestricted mode",
                );
            }
        }
        EmbeddedPermissionMode::Bounded => {
            if !manifest_configured {
                return configuration_error("bounded mode requires a capability manifest");
            }
            if options.dangerously_bypass_approvals {
                return configuration_error("bounded mode cannot bypass runtime approvals");
            }
        }
        EmbeddedPermissionMode::Unrestricted => {
            if !options.dangerously_bypass_approvals {
                return configuration_error(
                    "unrestricted mode requires dangerously_bypass_approvals=true",
                );
            }
        }
    }
    for variable in &options.environment {
        if !allowed_environment_name(&variable.name)
            || variable.name.contains('=')
            || variable.name.contains('\0')
            || variable.value.contains('\0')
        {
            return configuration_error(format!(
                "environment variable {} is not in the embedded safe allowlist",
                variable.name
            ));
        }
    }
    if let Some(socket_path) = &options.socket_path {
        validate_socket_path(socket_path)?;
    }
    Ok(ValidatedOptions {
        binary_path: options.binary_path,
        host_bundle_id: options.host_bundle_id,
        socket_path: options.socket_path,
        startup_timeout: Duration::from_millis(startup_timeout_ms),
        shutdown_timeout: Duration::from_millis(shutdown_timeout_ms),
        permission_mode,
        session_policy_path: capability_manifest_path,
        approve_session_policy: capability_manifest_approved,
        dangerously_bypass_approvals: options.dangerously_bypass_approvals,
        environment: options.environment,
        inherit_stderr: options.inherit_stderr,
    })
}

fn configuration_error<T>(reason: impl Into<String>) -> Result<T, EmbeddedDriverError> {
    Err(EmbeddedDriverError::Configuration {
        reason: reason.into(),
    })
}

// 【補足】デーモンへ渡してよい環境変数名の許可リスト（大文字小文字を区別しない）。
// OS の基本変数（PATH, HOME など）、ロケール（LC_*）、Linux の画面接続（DISPLAY, XAUTHORITY など）、
// ログ・テレメトリ設定のみ。
pub(crate) fn allowed_environment_name(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    upper.starts_with("LC_")
        || matches!(
            upper.as_str(),
            "PATH"
                | "HOME"
                | "USER"
                | "LOGNAME"
                | "SHELL"
                | "TMPDIR"
                | "TMP"
                | "TEMP"
                | "LANG"
                | "SYSTEMROOT"
                | "WINDIR"
                | "COMSPEC"
                | "PATHEXT"
                | "APPDATA"
                | "LOCALAPPDATA"
                | "PROGRAMDATA"
                | "DISPLAY"
                | "XDG_RUNTIME_DIR"
                | "XDG_SESSION_TYPE"
                | "DBUS_SESSION_BUS_ADDRESS"
                | "XAUTHORITY"
                | "CUA_LOG"
                | "CUA_DRIVER_RS_TELEMETRY_ENABLED"
                | "CUA_TELEMETRY_ENABLED"
                | "CUA_DRIVER_RS_UPDATE_CHECK"
        )
}

// 【補足】管理者が設定する権限関連の環境変数。親プロセスの環境からは引き継ぐが、
// ホストの overrides では上書きできない（merge_safe_environment 参照）。
pub(crate) fn inherited_managed_environment_name(name: &str) -> bool {
    matches!(
        name.to_ascii_uppercase().as_str(),
        "CUA_DRIVER_PERMISSION_MODE"
            | "CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS"
            | "CUA_DRIVER_DISABLE_UNRESTRICTED"
            | "CUA_DRIVER_SESSION_POLICY_FILE"
            | "CUA_DRIVER_SESSION_POLICY_APPROVED"
            | "CUA_DRIVER_CAPABILITY_MANIFEST_FILE"
            | "CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED"
            | "CUA_DRIVER_POLICY_FILE"
            | "CUA_DRIVER_MANAGED_POLICY_FILE"
    )
}

pub(crate) fn safe_environment(
    overrides: &[EmbeddedEnvironmentVariable],
) -> Vec<EmbeddedEnvironmentVariable> {
    merge_safe_environment(std::env::vars(), overrides)
}

// 【補足】親の環境変数（許可リスト＋管理用）とホスト指定の上書き（許可リストのみ）を合成する。
// キーを大文字化した BTreeMap で重複を除くため、Windows の Path と PATH のような表記揺れも 1 つになる。
fn merge_safe_environment(
    inherited: impl IntoIterator<Item = (String, String)>,
    overrides: &[EmbeddedEnvironmentVariable],
) -> Vec<EmbeddedEnvironmentVariable> {
    let mut values = BTreeMap::new();
    for (name, value) in inherited {
        if allowed_environment_name(&name) || inherited_managed_environment_name(&name) {
            let canonical_name = if inherited_managed_environment_name(&name) {
                name.to_ascii_uppercase()
            } else {
                name
            };
            values.insert(
                canonical_name.to_ascii_uppercase(),
                EmbeddedEnvironmentVariable {
                    name: canonical_name,
                    value,
                },
            );
        }
    }
    for variable in overrides {
        if allowed_environment_name(&variable.name) {
            values.insert(variable.name.to_ascii_uppercase(), variable.clone());
        }
    }
    values.into_values().collect()
}

// 【補足】起動したデーモンが本当に自分の子で、互換性があるかを確認する。pid が一致しないと、
// 同じソケットパスで別プロセスが応答している（なりすまし・取り違え）可能性があるため拒否する。
fn validate_metadata(
    metadata: &DaemonMetadata,
    expected_pid: u32,
    host_bundle_id: &str,
) -> Result<(), EmbeddedDriverError> {
    let mismatch = if metadata.pid != expected_pid {
        Some(format!(
            "endpoint pid {} does not match spawned pid {expected_pid}",
            metadata.pid
        ))
    } else if !metadata.embedded {
        Some("daemon did not confirm embedded mode".into())
    } else if metadata.host_bundle_id.as_deref() != Some(host_bundle_id) {
        Some(format!(
            "daemon host bundle id {:?} does not match {host_bundle_id}",
            metadata.host_bundle_id
        ))
    } else if metadata.contract_version != CONTRACT_VERSION {
        Some(format!(
            "contract version {} does not match SDK {CONTRACT_VERSION}",
            metadata.contract_version
        ))
    } else if metadata.tools_list_schema_version != TOOLS_LIST_SCHEMA_VERSION {
        Some(format!(
            "tools-list schema version {} does not match SDK {TOOLS_LIST_SCHEMA_VERSION}",
            metadata.tools_list_schema_version
        ))
    } else if metadata.capability_version != CAPABILITY_VERSION {
        Some(format!(
            "capability version {} does not match SDK {CAPABILITY_VERSION}",
            metadata.capability_version
        ))
    } else if metadata.mcp_protocol_version != MCP_PROTOCOL_VERSION {
        Some(format!(
            "MCP protocol version {} does not match SDK {MCP_PROTOCOL_VERSION}",
            metadata.mcp_protocol_version
        ))
    } else {
        None
    };
    mismatch.map_or(Ok(()), |reason| {
        Err(EmbeddedDriverError::IncompatibleDaemon { reason })
    })
}

// 【補足】既定のソケットパスを生成する（親 pid と世代 UUID の先頭 8 文字を含め一意にする）。
// Unix ソケットのパスは OS により約 104 バイトが上限なので、一時ディレクトリが長ければ /tmp を使う。
fn default_socket_path(generation: &str) -> String {
    #[cfg(target_os = "windows")]
    {
        return format!(
            r"\\.\pipe\qwen-cua-{}-{}",
            std::process::id(),
            &generation[..8]
        );
    }
    #[cfg(not(target_os = "windows"))]
    {
        let filename = format!("qwen-cua-{}-{}.sock", std::process::id(), &generation[..8]);
        let preferred = std::env::temp_dir().join(&filename);
        if preferred.as_os_str().to_string_lossy().len() < 100 {
            preferred.to_string_lossy().into_owned()
        } else {
            format!("/tmp/{filename}")
        }
    }
}

fn validate_socket_path(socket_path: &str) -> Result<(), EmbeddedDriverError> {
    if socket_path.trim().is_empty() {
        return configuration_error("socket_path must not be empty");
    }
    #[cfg(unix)]
    {
        if !std::path::Path::new(socket_path).is_absolute() {
            return configuration_error("Unix socket_path must be absolute");
        }
        if socket_path.len() >= 104 {
            return configuration_error(
                "socket_path exceeds the portable Unix socket length limit",
            );
        }
    }
    #[cfg(target_os = "windows")]
    if !socket_path.starts_with(r"\\.\pipe\") {
        return configuration_error("Windows socket_path must be a named pipe path");
    }
    Ok(())
}

// 【補足】起動前のソケットパスの事前確認（preflight）。Unix では:
//   - 既存のソケットに接続できる → 他プロセスが使用中なので EndpointConflict。
//   - 接続できない古いソケット → 同一性を再確認してから削除（確認中に差し替えられる競合への対策）。
//   - ソケット以外のファイルやシンボリックリンク → 誤削除を避けるため拒否。
fn prepare_endpoint(socket_path: &str) -> Result<(), EmbeddedDriverError> {
    validate_socket_path(socket_path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::{FileTypeExt as _, MetadataExt as _};
        match std::fs::symlink_metadata(socket_path) {
            Ok(metadata) if metadata.file_type().is_socket() => {
                if std::os::unix::net::UnixStream::connect(socket_path).is_ok() {
                    return Err(EmbeddedDriverError::EndpointConflict {
                        path: socket_path.into(),
                        reason: "a process is already accepting connections".into(),
                    });
                }
                let current = std::fs::symlink_metadata(socket_path).map_err(|error| {
                    EmbeddedDriverError::EndpointConflict {
                        path: socket_path.into(),
                        reason: format!("stale socket changed during preflight: {error}"),
                    }
                })?;
                if !current.file_type().is_socket()
                    || current.dev() != metadata.dev()
                    || current.ino() != metadata.ino()
                {
                    return Err(EmbeddedDriverError::EndpointConflict {
                        path: socket_path.into(),
                        reason: "stale socket identity changed during preflight".into(),
                    });
                }
                std::fs::remove_file(socket_path).map_err(|error| {
                    EmbeddedDriverError::EndpointConflict {
                        path: socket_path.into(),
                        reason: format!("cannot remove stale socket: {error}"),
                    }
                })?;
            }
            Ok(_) => {
                return Err(EmbeddedDriverError::EndpointConflict {
                    path: socket_path.into(),
                    reason: "refusing to replace a non-socket path or symlink".into(),
                });
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(EmbeddedDriverError::EndpointConflict {
                    path: socket_path.into(),
                    reason: error.to_string(),
                });
            }
        }
    }
    #[cfg(target_os = "windows")]
    if cua_driver_core::daemon::is_daemon_listening(socket_path) {
        return Err(EmbeddedDriverError::EndpointConflict {
            path: socket_path.into(),
            reason: "a named-pipe server is already listening".into(),
        });
    }
    Ok(())
}

fn endpoint_may_be_ready(socket_path: &str) -> bool {
    #[cfg(unix)]
    {
        std::fs::symlink_metadata(socket_path)
            .ok()
            .is_some_and(|metadata| {
                use std::os::unix::fs::FileTypeExt as _;
                metadata.file_type().is_socket()
            })
    }
    #[cfg(target_os = "windows")]
    {
        cua_driver_core::daemon::is_daemon_listening(socket_path)
    }
    #[cfg(not(any(unix, target_os = "windows")))]
    {
        let _ = socket_path;
        false
    }
}

// 【補足】準備完了後のソケットの同一性を記録する。パーミッションが 0600（所有者のみ読み書き）で
// なければ、他ユーザーが接続できてしまうので拒否する。
fn capture_endpoint_identity(socket_path: &str) -> Result<EndpointIdentity, EmbeddedDriverError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{FileTypeExt as _, MetadataExt as _, PermissionsExt as _};
        let metadata = std::fs::symlink_metadata(socket_path).map_err(|error| {
            EmbeddedDriverError::Lifecycle {
                reason: format!("inspect embedded socket after readiness: {error}"),
            }
        })?;
        if !metadata.file_type().is_socket() || metadata.permissions().mode() & 0o777 != 0o600 {
            return Err(EmbeddedDriverError::Lifecycle {
                reason: "embedded endpoint is not a private 0600 Unix socket".into(),
            });
        }
        Ok(EndpointIdentity {
            device: metadata.dev(),
            inode: metadata.ino(),
        })
    }
    #[cfg(not(unix))]
    {
        let _ = socket_path;
        Ok(EndpointIdentity)
    }
}

fn cleanup_owned_endpoint(socket_path: &str, identity: &EndpointIdentity) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt as _;
        if let Ok(metadata) = std::fs::symlink_metadata(socket_path) {
            if metadata.dev() == identity.device && metadata.ino() == identity.inode {
                let _ = std::fs::remove_file(socket_path);
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = (socket_path, identity);
    }
}

// 【補足】起動途中で失敗・キャンセルした子プロセスを止める。stdin を閉じて 250ms 待ち、
// 終わらなければ kill して回収（wait）する。
async fn terminate_startup_child(child: &mut Child, liveness: &mut ChildStdin) {
    let _ = liveness.shutdown().await;
    if tokio::time::timeout(Duration::from_millis(250), child.wait())
        .await
        .is_err()
    {
        let _ = child.start_kill();
        let _ = child.wait().await;
    }
}

// 【補足】Windows 専用。ホスト自身がコンソールを持たない（GUI アプリ）場合、デーモン起動時に
// 黒いコンソールウィンドウが開かないよう CREATE_NO_WINDOW フラグを付ける。
#[cfg(target_os = "windows")]
fn prevent_console_window(command: &mut Command) {
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetConsoleCP() -> u32;
    }
    if unsafe { GetConsoleCP() } == 0 {
        command.creation_flags(CREATE_NO_WINDOW);
    }
}

// 【補足】オプション検証・環境変数の絞り込み・メタデータ照合・ソケット片付け・状態遷移ガードの単体テスト。
#[cfg(test)]
mod tests {
    use super::*;

    fn options(mode: EmbeddedPermissionMode) -> EmbeddedDriverHostOptions {
        EmbeddedDriverHostOptions {
            binary_path: std::env::current_dir()
                .expect("test working directory")
                .join("qwen-cua-driver")
                .to_string_lossy()
                .into_owned(),
            host_bundle_id: "com.example.host".into(),
            socket_path: None,
            startup_timeout_ms: None,
            shutdown_timeout_ms: None,
            permission_mode: Some(mode),
            capability_manifest_path: None,
            approve_capability_manifest: false,
            session_policy_path: None,
            approve_session_policy: false,
            dangerously_bypass_approvals: false,
            environment: Vec::new(),
            inherit_stderr: false,
        }
    }

    // 【補足】各権限モードで必要な承認フラグ・マニフェストが揃っていないと設定エラーになること。
    #[test]
    fn authorization_modes_require_explicit_acknowledgements() {
        assert!(validate_options(options(EmbeddedPermissionMode::Standard)).is_ok());

        let mut standard_manifest = options(EmbeddedPermissionMode::Standard);
        standard_manifest.capability_manifest_path = Some("capabilities.yaml".into());
        standard_manifest.approve_capability_manifest = true;
        assert!(validate_options(standard_manifest).is_ok());

        let bounded = options(EmbeddedPermissionMode::Bounded);
        assert!(validate_options(bounded).is_err());
        let mut bounded = options(EmbeddedPermissionMode::Bounded);
        bounded.session_policy_path = Some("policy.json".into());
        bounded.approve_session_policy = true;
        assert!(validate_options(bounded).is_ok());

        let unrestricted = options(EmbeddedPermissionMode::Unrestricted);
        assert!(validate_options(unrestricted).is_err());
        let mut unrestricted = options(EmbeddedPermissionMode::Unrestricted);
        unrestricted.dangerously_bypass_approvals = true;
        assert!(validate_options(unrestricted).is_ok());

        let mut unrestricted_manifest = options(EmbeddedPermissionMode::Unrestricted);
        unrestricted_manifest.dangerously_bypass_approvals = true;
        unrestricted_manifest.capability_manifest_path = Some("capabilities.yaml".into());
        unrestricted_manifest.approve_capability_manifest = true;
        assert!(validate_options(unrestricted_manifest).is_ok());
    }

    // 【補足】新旧 2 つのマニフェストパス指定が食い違うと拒否されること。
    #[test]
    fn capability_manifest_aliases_must_not_conflict() {
        let mut options = options(EmbeddedPermissionMode::Standard);
        options.capability_manifest_path = Some("capabilities-v3.yaml".into());
        options.session_policy_path = Some("legacy-v2.yaml".into());
        options.approve_capability_manifest = true;
        assert!(validate_options(options).is_err());
    }

    // 【補足】許可リスト外の環境変数や、ドライバーの権限制御用変数をホストが渡せないこと。
    #[test]
    fn environment_is_allowlisted_and_driver_controls_are_reserved() {
        assert!(allowed_environment_name("PATH"));
        assert!(!allowed_environment_name("WAYLAND_DISPLAY"));
        assert!(!allowed_environment_name("CUA_DRIVER_PERMISSION_MODE"));
        assert!(!allowed_environment_name("LD_PRELOAD"));
        assert!(!allowed_environment_name("NODE_OPTIONS"));
    }

    // 【補足】テレメトリや更新確認の設定はホストが明示した値がデーモンに引き継がれること。
    #[test]
    fn embedded_environment_preserves_explicit_telemetry_and_update_preferences() {
        for name in [
            "CUA_DRIVER_RS_TELEMETRY_ENABLED",
            "CUA_TELEMETRY_ENABLED",
            "CUA_DRIVER_RS_UPDATE_CHECK",
        ] {
            let inherited = [(name.to_owned(), "0".to_owned())];
            let values = merge_safe_environment(inherited.clone(), &[]);
            assert!(values
                .iter()
                .any(|variable| variable.name == name && variable.value == "0"));

            let values = merge_safe_environment(
                inherited,
                &[EmbeddedEnvironmentVariable {
                    name: name.to_owned(),
                    value: "false".to_owned(),
                }],
            );
            assert_eq!(values.len(), 1);
            assert_eq!(values[0].value, "false");
        }
    }

    // 【補足】管理者用の権限変数は大文字小文字に関係なく継承され、ホストの指定では上書きされないこと。
    #[test]
    fn managed_environment_is_inherited_case_insensitively_but_never_overridden() {
        assert!(inherited_managed_environment_name(
            "cua_driver_disable_unrestricted"
        ));
        let values = merge_safe_environment(
            [
                ("Path".into(), "inherited-path".into()),
                (
                    "cua_driver_disable_unrestricted".into(),
                    "inherited-lock".into(),
                ),
            ],
            &[
                EmbeddedEnvironmentVariable {
                    name: "PATH".into(),
                    value: "host-path".into(),
                },
                EmbeddedEnvironmentVariable {
                    name: "CUA_DRIVER_DISABLE_UNRESTRICTED".into(),
                    value: "forged-lock".into(),
                },
            ],
        );
        assert!(values
            .iter()
            .any(|variable| variable.name == "PATH" && variable.value == "host-path"));
        assert!(values.iter().any(|variable| {
            variable.name == "CUA_DRIVER_DISABLE_UNRESTRICTED" && variable.value == "inherited-lock"
        }));
        assert!(!values
            .iter()
            .any(|variable| variable.value == "forged-lock"));
    }

    // 【補足】Linux のデスクトップ操作に必要な DISPLAY や DBUS などのセッション変数が引き継がれること。
    #[test]
    fn interactive_linux_session_environment_is_inherited() {
        let values = merge_safe_environment(
            [
                ("DISPLAY".into(), ":7".into()),
                ("XAUTHORITY".into(), "/tmp/cua-test-cookie".into()),
                ("WAYLAND_DISPLAY".into(), "wayland-7".into()),
                ("XDG_RUNTIME_DIR".into(), "/run/user/1000".into()),
                ("XDG_SESSION_TYPE".into(), "wayland".into()),
                (
                    "DBUS_SESSION_BUS_ADDRESS".into(),
                    "unix:path=/run/user/1000/bus".into(),
                ),
                ("AT_SPI_BUS_ADDRESS".into(), "must-not-leak".into()),
            ],
            &[],
        );

        for (name, value) in [
            ("DISPLAY", ":7"),
            ("XAUTHORITY", "/tmp/cua-test-cookie"),
            ("XDG_RUNTIME_DIR", "/run/user/1000"),
            ("XDG_SESSION_TYPE", "wayland"),
            ("DBUS_SESSION_BUS_ADDRESS", "unix:path=/run/user/1000/bus"),
        ] {
            assert!(values
                .iter()
                .any(|variable| variable.name == name && variable.value == value));
        }
        assert!(!values
            .iter()
            .any(|variable| variable.name == "AT_SPI_BUS_ADDRESS"
                || variable.name == "WAYLAND_DISPLAY"));
    }

    // 【補足】pid・埋め込みモード・バンドル ID・各バージョンが一致しないデーモンを拒否すること。
    #[test]
    fn metadata_validation_requires_same_process_and_contract() {
        let metadata = DaemonMetadata {
            driver_version: env!("CARGO_PKG_VERSION").into(),
            contract_version: CONTRACT_VERSION.into(),
            tools_list_schema_version: TOOLS_LIST_SCHEMA_VERSION.into(),
            capability_version: CAPABILITY_VERSION.into(),
            mcp_protocol_version: MCP_PROTOCOL_VERSION.into(),
            pid: 42,
            embedded: true,
            host_bundle_id: Some("com.example.host".into()),
        };
        assert!(validate_metadata(&metadata, 42, "com.example.host").is_ok());
        assert!(validate_metadata(&metadata, 43, "com.example.host").is_err());
        assert!(validate_metadata(&metadata, 42, "com.other").is_err());
    }

    // 【補足】ソケットでない通常ファイルのパスを指定されたら、削除せずに拒否すること。
    #[cfg(unix)]
    #[test]
    fn endpoint_preflight_refuses_non_socket_paths() {
        let directory = tempfile::tempdir().unwrap();
        let file = directory.path().join("important.txt");
        std::fs::write(&file, "keep").unwrap();
        let error = prepare_endpoint(file.to_str().unwrap()).unwrap_err();
        assert!(matches!(
            error,
            EmbeddedDriverError::EndpointConflict { .. }
        ));
        assert_eq!(std::fs::read_to_string(file).unwrap(), "keep");
    }

    // 【補足】既定ソケットパスが世代ごとに異なり、Unix のパス長上限未満であること。
    #[test]
    fn generated_default_endpoint_is_short_and_unique() {
        let first = default_socket_path("01234567-89ab-cdef-0123-456789abcdef");
        let second = default_socket_path("fedcba98-7654-3210-fedc-ba9876543210");
        assert_ne!(first, second);
        #[cfg(unix)]
        assert!(first.len() < 104);
    }

    // 【補足】停止処理の途中でガードが破棄された（キャンセル）場合でも、状態が Stopped に戻り
    // ソケットファイルが削除されること。実プロセスとして sh の無限ループを使う。
    #[cfg(unix)]
    #[tokio::test]
    async fn cancelled_stop_resets_state_and_cleans_its_endpoint() {
        let host = EmbeddedCuaDriverHost::new(
            "/example/cua-driver".into(),
            "com.example.cancel-stop".into(),
        )
        .unwrap();
        let directory = tempfile::tempdir().unwrap();
        let socket_path = directory.path().join("driver.sock");
        let listener = std::os::unix::net::UnixListener::bind(&socket_path).unwrap();
        std::fs::set_permissions(
            &socket_path,
            std::os::unix::fs::PermissionsExt::from_mode(0o600),
        )
        .unwrap();
        let endpoint_identity = capture_endpoint_identity(socket_path.to_str().unwrap()).unwrap();

        let mut child = Command::new("/bin/sh");
        child
            .args(["-c", "while :; do sleep 1; done"])
            .stdin(Stdio::piped())
            .kill_on_drop(true);
        let mut child = child.spawn().unwrap();
        let liveness = child.stdin.take();
        let generation = "cancelled-stop-generation".to_owned();
        let running = RunningProcess {
            connection: EmbeddedDriverConnection {
                socket_path: socket_path.to_string_lossy().into_owned(),
                pid: child.id().unwrap(),
                generation: generation.clone(),
                driver_version: env!("CARGO_PKG_VERSION").into(),
                contract_version: CONTRACT_VERSION.into(),
                mcp_protocol_version: MCP_PROTOCOL_VERSION.into(),
                mcp: EmbeddedMcpConfiguration {
                    command: "/example/cua-driver".into(),
                    args: Vec::new(),
                    environment: Vec::new(),
                },
            },
            child,
            liveness,
            endpoint_identity,
        };
        host.inner.lock().unwrap().phase = HostPhase::Stopping { generation };

        drop(StopTransitionGuard {
            host: host.clone(),
            running: Some(running),
            armed: true,
        });
        drop(listener);

        assert_eq!(host.state(), EmbeddedDriverHostState::Stopped);
        assert!(!socket_path.exists());
    }

    // 【補足】Windows 専用。ホストがコンソールを持つかどうかに応じて、デーモンのコンソールウィンドウ
    // 有無が切り替わること（テストバイナリ自身を子プロセスとして再実行して確認する）。
    #[cfg(target_os = "windows")]
    #[tokio::test]
    async fn daemon_console_window_follows_the_host_console() {
        use std::os::windows::process::CommandExt as _;

        const ROLE: &str = "CUA_DRIVER_SDK_TEST_CONSOLE_ROLE";
        const HOST_PID: &str = "CUA_DRIVER_SDK_TEST_CONSOLE_HOST_PID";
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn GetConsoleWindow() -> *mut std::ffi::c_void;
            fn GetConsoleProcessList(list: *mut u32, count: u32) -> u32;
        }
        let rerun = [
            "--exact",
            "embedded::tests::daemon_console_window_follows_the_host_console",
            "--nocapture",
        ];
        let assert_probe_passed = |output: std::process::Output| {
            let stdout = String::from_utf8_lossy(&output.stdout);
            assert!(
                output.status.success() && stdout.contains("1 passed"),
                "{stdout}{}",
                String::from_utf8_lossy(&output.stderr)
            );
        };

        match std::env::var(ROLE).as_deref() {
            Ok("probe-without-console") => {
                let window = unsafe { GetConsoleWindow() };
                assert!(
                    window.is_null(),
                    "a console window was opened for the daemon"
                );
            }
            Ok("probe-with-console") => {
                let host: u32 = std::env::var(HOST_PID).unwrap().parse().unwrap();
                let mut attached = [0u32; 64];
                let count = unsafe { GetConsoleProcessList(attached.as_mut_ptr(), 64) } as usize;
                assert!(
                    attached[..count.min(64)].contains(&host),
                    "the daemon left its host's console"
                );
            }
            Ok(host @ ("host-without-console" | "host-with-console")) => {
                let mut probe = Command::new(std::env::current_exe().unwrap());
                probe
                    .args(rerun)
                    .env(ROLE, host.replace("host-", "probe-"))
                    .env(HOST_PID, std::process::id().to_string())
                    .stdin(Stdio::null());
                prevent_console_window(&mut probe);
                assert_probe_passed(probe.output().await.unwrap());
            }
            _ => {
                for (host, flags) in [
                    ("host-without-console", DETACHED_PROCESS),
                    ("host-with-console", CREATE_NO_WINDOW),
                ] {
                    let output = std::process::Command::new(std::env::current_exe().unwrap())
                        .args(rerun)
                        .env(ROLE, host)
                        .creation_flags(flags)
                        .output()
                        .unwrap();
                    assert_probe_passed(output);
                }
            }
        }
    }
}
