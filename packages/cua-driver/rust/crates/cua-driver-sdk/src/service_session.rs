//! Authenticated, connection-bound session client for an explicit service.
//!
//! The accepted service connection owns exactly one trusted session. Authority
//! is never returned as a bearer value and cannot move to another connection.
//!
//! 明示したサービス用の、認証済みの接続に紐付いたセッションクライアント。
//!
//! サービスが受け付けた接続は、信頼済みのセッションをちょうど一つ所有する。
//! 権限を bearer 値として返すことはなく、別の接続に移すこともできない。
//!
//! 【補足】このファイルの役割:
//! - SDK が「別プロセスで動くデーモン（サービス）」に接続して信頼済みセッションを使う場合の
//!   クライアント実装。lib.rs の `CuaDriver::create_trusted_session()` 系で、バックエンドが
//!   `DriverBackend::Daemon` のときに `ServiceSessionClient::connect_and_bind()` が呼ばれる。
//! - 通信は Unix ドメインソケット（Windows では名前付きパイプ）上の「1 行 1 JSON」形式。
//!   リクエストは `DaemonRequest`、レスポンスは `DaemonResponse`（cua_driver_core::daemon）。
//! - メソッドの流れ: `trusted_session_begin`（接続とセッションを結び付け、再開用資格情報を受け取る）→
//!   `trusted_session_call`（ツール呼び出し）→ `trusted_session_end`（終了）。
//!   接続が切れた場合は `trusted_session_resume` で 1 回限りの資格情報を提示して再接続する。
//! - 「bearer 値として返さない」とは、権限をトークン文字列として外に渡さず、接続そのものに
//!   結び付けておくという意味（トークン漏えいによる権限の横取りを防ぐ）。

use crate::{DriverError, TrustedSessionOptions};
use cua_driver_core::daemon::{DaemonClientKind, DaemonRequest, DaemonResponse};
use serde_json::Value;
use std::io::{BufRead, BufReader, Write};
use std::sync::{Arc, Mutex};
use std::time::Duration;
#[cfg(unix)]
use std::time::Instant;

// 【補足】定数の意味:
// - SERVICE_REQUEST_DEADLINE: 1 リクエストの送受信全体にかける上限時間（Unix のみ）。
//   ソケット自体の読み取りタイムアウト（10 秒）は「待機のポーリング間隔」にすぎず、
//   この期限を超えるまでは読み直しを続ける（read_response_line() 参照）。
// - RESUME_REGISTRATION_RETRIES / DELAY: 再接続時に、デーモン側がまだ前の接続の切断を
//   記録していない競合状態で「利用不能」と返されたときの再試行回数と間隔。
#[cfg(unix)]
const SERVICE_REQUEST_DEADLINE: Duration = Duration::from_secs(120);
const RESUME_REGISTRATION_RETRIES: usize = 20;
const RESUME_REGISTRATION_DELAY: Duration = Duration::from_millis(10);

// 【補足】OS ごとの接続の型。Unix ではソケット、Windows では名前付きパイプをファイルとして開く。
#[cfg(unix)]
type ServiceStream = std::os::unix::net::UnixStream;
#[cfg(target_os = "windows")]
type ServiceStream = std::fs::File;

// 【補足】1 本の接続の状態。reader / writer は同じ接続を複製した読み書き用ハンドル。
// closed は「接続が使えなくなった（次の要求前に再開が必要）」を表し、
// resume_credential は再接続時に提示する 1 回限りの資格情報（再開のたびに新しい値へ更新される）。
struct ServiceConnection {
    reader: BufReader<ServiceStream>,
    writer: ServiceStream,
    closed: bool,
    resume_credential: String,
}

// 【補足】接続は Mutex で守られており、同時に 1 リクエストだけが送受信される
// （1 行 1 JSON の要求・応答が混ざらないようにするため）。
pub(crate) struct ServiceSessionClient {
    socket_path: String,
    connection: Mutex<ServiceConnection>,
}

impl ServiceSessionClient {
    // 【補足】接続してセッションを結び付ける。手順:
    // 1. 別接続でデーモンのメタデータを取得し、互換性を検証する（validate_daemon_metadata）。
    // 2. 本接続を開き、読み書き用にハンドルを複製する。
    // 3. `trusted_session_begin` でセッション設定を送り、再開用資格情報を受け取って保存する。
    //    資格情報が無い応答はプロトコル違反としてエラーにする。
    pub(crate) fn connect_and_bind(
        socket_path: String,
        options: TrustedSessionOptions,
        client_kind: DaemonClientKind,
    ) -> Result<Arc<Self>, DriverError> {
        let metadata =
            cua_driver_core::daemon::request_daemon_metadata(&socket_path).map_err(|error| {
                DriverError::Transport {
                    socket_path: socket_path.clone(),
                    reason: format!("read service compatibility metadata: {error}"),
                }
            })?;
        crate::validate_daemon_metadata(&metadata)?;
        let stream = connect(&socket_path)?;
        let writer = stream.try_clone().map_err(|error| DriverError::Transport {
            socket_path: socket_path.clone(),
            reason: format!("clone trusted service connection: {error}"),
        })?;
        let client = Arc::new(Self {
            socket_path,
            connection: Mutex::new(ServiceConnection {
                reader: BufReader::new(stream),
                writer,
                closed: false,
                resume_credential: String::new(),
            }),
        });
        let arguments = serde_json::to_value(options).map_err(|error| DriverError::Protocol {
            reason: format!("serialize trusted service session options: {error}"),
        })?;
        let bound = client.request(DaemonRequest {
            method: "trusted_session_begin".into(),
            name: None,
            args: Some(arguments),
            session_id: None,
            observation_origin: None,
            client_kind: Some(client_kind),
        })?;
        let resume_credential = bound
            .get("resume_credential")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| DriverError::Protocol {
                reason: "trusted service bind omitted resume credential".into(),
            })?;
        client.connection.lock().unwrap().resume_credential = resume_credential.to_owned();
        Ok(client)
    }

    // 【補足】ツール呼び出し。通信は同期（ブロッキング）I/O なので、spawn_blocking で
    // 専用スレッドに逃がし、tokio の非同期ワーカースレッドを塞がないようにしている。
    pub(crate) async fn invoke(
        self: &Arc<Self>,
        name: &str,
        arguments: Value,
    ) -> Result<Value, DriverError> {
        let client = self.clone();
        let name = name.to_owned();
        tokio::task::spawn_blocking(move || {
            client.request(DaemonRequest {
                method: "trusted_session_call".into(),
                name: Some(name),
                args: Some(arguments),
                session_id: None,
                observation_origin: None,
                client_kind: None,
            })
        })
        .await
        .map_err(|error| DriverError::Protocol {
            reason: format!("join trusted service request: {error}"),
        })?
    }

    // 【補足】正常終了。接続が切れていれば先に再開を試み（失敗したら諦める）、
    // `trusted_session_end` を送って応答を 1 行読む。結果は無視する（ベストエフォート）。
    pub(crate) fn close(&self) {
        let mut connection = self.connection.lock().unwrap();
        if connection.closed {
            if self.resume_connection(&mut connection).is_err() {
                return;
            }
        }
        let request = DaemonRequest {
            method: "trusted_session_end".into(),
            name: None,
            args: None,
            session_id: None,
            observation_origin: None,
            client_kind: None,
        };
        let _ = write_request(&mut connection.writer, &request);
        let _ = read_response_line(&mut connection.reader);
        connection.closed = true;
    }

    // 【補足】終了メッセージを送らずに見捨てる（Drop から呼ばれる）。lock() が失敗する
    // （他スレッドがロック保持中にパニックした「毒された」状態）場合でもパニックしない。
    pub(crate) fn abandon(&self) {
        if let Ok(mut connection) = self.connection.lock() {
            connection.closed = true;
        }
    }

    // 【補足】1 回の要求・応答の往復。手順:
    // 1. 接続が閉じていれば先に再開（resume_connection）する。
    // 2. 要求を書き、応答を 1 行読む。途中で失敗したら closed = true にして次回再開させる。
    // 3. 失敗の種類の扱い:
    //    - 操作呼び出し（trusted_session_call）中の通信断・解析失敗は ActionInterrupted（完了状態 Unknown）。
    //      操作がデーモン側で実行されたかどうか分からないため、SDK は自動再試行しない
    //      （クリックの二重実行などを避ける）。呼び出し元が状態を確認してから判断する。
    //    - それ以外（begin/end など）は Transport / Protocol エラー。
    // 4. ok=false の応答はツールエラー（DriverError::Tool）として返す。
    fn request(&self, request: DaemonRequest) -> Result<Value, DriverError> {
        let mut connection = self.connection.lock().unwrap();
        if connection.closed {
            self.resume_connection(&mut connection)?;
        }
        let action_call = request.method == "trusted_session_call";
        write_request(&mut connection.writer, &request).map_err(|error| {
            connection.closed = true;
            self.connection_failure(
                action_call,
                format!("write trusted service request: {error}"),
            )
        })?;
        let line = read_response_line(&mut connection.reader).map_err(|error| {
            connection.closed = true;
            self.connection_failure(
                action_call,
                format!("read trusted service response: {error}"),
            )
        })?;
        let Some(line) = line else {
            connection.closed = true;
            return Err(
                self.connection_failure(action_call, "trusted service connection closed".into())
            );
        };
        let response: DaemonResponse = serde_json::from_str(&line).map_err(|error| {
            connection.closed = true;
            if action_call {
                DriverError::ActionInterrupted {
                    completion: crate::worker::ActionCompletion::Unknown,
                    reason: format!("parse trusted service response: {error}"),
                }
            } else {
                DriverError::Protocol {
                    reason: format!("parse trusted service response: {error}"),
                }
            }
        })?;
        if !response.ok {
            return Err(DriverError::Tool {
                tool: request.name.unwrap_or_else(|| request.method.clone()),
                message: response
                    .error
                    .unwrap_or_else(|| "trusted service request failed".into()),
                error_code: response
                    .exit_code
                    .map(|code| code.to_string())
                    .unwrap_or_default(),
            });
        }
        Ok(response.result.unwrap_or(Value::Null))
    }

    // 【補足】切れた接続を再開する。手順:
    // 1. 資格情報が空（既に使い切った・失効した）なら Shutdown エラー。
    // 2. 新しい接続を開いてハンドルを差し替え、`trusted_session_resume` で資格情報を提示する。
    // 3. 成功したら、応答に含まれる新しい（ローテーションされた）資格情報に置き換えて終了。
    // 4. 「unavailable or already used」はデーモンがまだ旧接続の切断を処理していない競合の
    //    可能性があるため、資格情報を保持したまま少し待って再試行する（最大 20 回）。
    // 5. それ以外の失敗、または再試行を使い切ったら資格情報を消して Transport エラー。
    fn resume_connection(&self, connection: &mut ServiceConnection) -> Result<(), DriverError> {
        if connection.resume_credential.is_empty() {
            return Err(DriverError::Shutdown);
        }
        let credential = connection.resume_credential.clone();
        for attempt in 0..=RESUME_REGISTRATION_RETRIES {
            let stream = connect(&self.socket_path)?;
            let writer = stream.try_clone().map_err(|error| DriverError::Transport {
                socket_path: self.socket_path.clone(),
                reason: format!("clone resumed trusted service connection: {error}"),
            })?;

            // Replace both handles before presenting the credential. Dropping
            // the old client handles makes the daemon observe EOF and publish
            // the detachable lease on Unix sockets and Windows named pipes.
            // 資格情報を提示する前に、両方のハンドルを置き換える。古いクライアントハンドルを
            // 破棄すれば、Unix ソケットでも Windows 名前付きパイプでも、
            // デーモン側で EOF を観測して切り離し可能なリースを公開できる。
            connection.reader = BufReader::new(stream);
            connection.writer = writer;
            let request = DaemonRequest {
                method: "trusted_session_resume".into(),
                name: None,
                args: Some(serde_json::json!({
                    "resume_credential": credential,
                })),
                session_id: None,
                observation_origin: None,
                client_kind: None,
            };
            write_request(&mut connection.writer, &request).map_err(|error| {
                DriverError::Transport {
                    socket_path: self.socket_path.clone(),
                    reason: format!("write trusted session resume: {error}"),
                }
            })?;
            let line = read_response_line(&mut connection.reader)
                .map_err(|error| DriverError::Transport {
                    socket_path: self.socket_path.clone(),
                    reason: format!("read trusted session resume: {error}"),
                })?
                .ok_or_else(|| DriverError::Transport {
                    socket_path: self.socket_path.clone(),
                    reason: "trusted service closed during resume".into(),
                })?;
            let response: DaemonResponse =
                serde_json::from_str(&line).map_err(|error| DriverError::Protocol {
                    reason: format!("parse trusted session resume response: {error}"),
                })?;
            if response.ok {
                let rotated = response
                    .result
                    .as_ref()
                    .and_then(|value| value.get("resume_credential"))
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                    .ok_or_else(|| DriverError::Protocol {
                        reason: "trusted session resume omitted rotated credential".into(),
                    })?;
                connection.resume_credential = rotated.to_owned();
                connection.closed = false;
                return Ok(());
            }

            let reason = response
                .error
                .unwrap_or_else(|| "trusted session resume failed".into());
            let registration_race = reason.contains("unavailable or already used")
                && attempt < RESUME_REGISTRATION_RETRIES;
            if registration_race {
                std::thread::sleep(RESUME_REGISTRATION_DELAY);
                continue;
            }
            connection.resume_credential.clear();
            return Err(DriverError::Transport {
                socket_path: self.socket_path.clone(),
                reason,
            });
        }
        unreachable!("bounded resume loop returns on its final attempt")
    }

    // 【補足】通信失敗を、操作呼び出し中なら ActionInterrupted（完了不明）、それ以外なら Transport に変換する。
    fn connection_failure(&self, action_call: bool, reason: String) -> DriverError {
        if action_call {
            DriverError::ActionInterrupted {
                completion: crate::worker::ActionCompletion::Unknown,
                reason,
            }
        } else {
            DriverError::Transport {
                socket_path: self.socket_path.clone(),
                reason,
            }
        }
    }
}

impl Drop for ServiceSessionClient {
    fn drop(&mut self) {
        self.abandon();
    }
}

// 【補足】要求を JSON 1 行（末尾に改行）として書き込む。Unix 版は書き込みタイムアウトで
// 中断されても期限まで再試行する write_all_with_retry を使う。
#[cfg(unix)]
fn write_request(writer: &mut impl Write, request: &DaemonRequest) -> std::io::Result<()> {
    let mut frame = serde_json::to_vec(request).map_err(std::io::Error::other)?;
    frame.push(b'\n');
    cua_driver_core::socket_io::write_all_with_retry(
        writer,
        &frame,
        Instant::now() + SERVICE_REQUEST_DEADLINE,
    )
}

#[cfg(target_os = "windows")]
fn write_request(writer: &mut impl Write, request: &DaemonRequest) -> std::io::Result<()> {
    serde_json::to_writer(&mut *writer, request).map_err(std::io::Error::other)?;
    writer.write_all(b"\n")?;
    writer.flush()
}

// 【補足】応答を 1 行読む。Ok(None) は相手が何も送らずに接続を閉じた（EOF）ことを表す。
// ソケットの読み取りタイムアウト（WouldBlock / TimedOut）は「まだ届いていない」だけとみなし、
// 120 秒の期限まで読み直す。途中まで読んだバイト列は bytes に保持したまま続きを読むので、
// UTF-8 の多バイト文字が途中で分割されて届いても壊れない（テスト参照）。
#[cfg(unix)]
fn read_response_line(reader: &mut BufReader<ServiceStream>) -> std::io::Result<Option<String>> {
    let deadline = Instant::now() + SERVICE_REQUEST_DEADLINE;
    let mut bytes = Vec::new();
    loop {
        match reader.read_until(b'\n', &mut bytes) {
            Ok(0) if bytes.is_empty() => return Ok(None),
            Ok(0) | Ok(_) => {
                return String::from_utf8(bytes)
                    .map(Some)
                    .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error));
            }
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) =>
            {
                if Instant::now() >= deadline {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::TimedOut,
                        "timed out after 120s waiting for trusted service response",
                    ));
                }
            }
            Err(error) => return Err(error),
        }
    }
}

#[cfg(target_os = "windows")]
fn read_response_line(reader: &mut BufReader<ServiceStream>) -> std::io::Result<Option<String>> {
    let mut line = String::new();
    match reader.read_line(&mut line)? {
        0 => Ok(None),
        _ => Ok(Some(line)),
    }
}

// 【補足】Unix: ソケットに接続し、読み取り 10 秒・書き込み 5 秒のタイムアウトを設定する。
// Windows: 名前付きパイプが使用中などで開けない場合、3 秒間 50ms 間隔で再試行する。
#[cfg(unix)]
fn connect(socket_path: &str) -> Result<ServiceStream, DriverError> {
    let stream = std::os::unix::net::UnixStream::connect(socket_path).map_err(|error| {
        DriverError::Transport {
            socket_path: socket_path.to_owned(),
            reason: format!("connect trusted service session: {error}"),
        }
    })?;
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .and_then(|()| stream.set_write_timeout(Some(Duration::from_secs(5))))
        .map_err(|error| DriverError::Transport {
            socket_path: socket_path.to_owned(),
            reason: format!("configure trusted service session timeout: {error}"),
        })?;
    Ok(stream)
}

#[cfg(target_os = "windows")]
fn connect(socket_path: &str) -> Result<ServiceStream, DriverError> {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    loop {
        match std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(socket_path)
        {
            Ok(pipe) => return Ok(pipe),
            Err(_) if std::time::Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            Err(error) => {
                return Err(DriverError::Transport {
                    socket_path: socket_path.to_owned(),
                    reason: format!("connect trusted service named pipe: {error}"),
                });
            }
        }
    }
}

#[cfg(not(any(unix, target_os = "windows")))]
fn connect(socket_path: &str) -> Result<ServiceStream, DriverError> {
    Err(DriverError::Transport {
        socket_path: socket_path.to_owned(),
        reason: "trusted service sessions are unsupported on this platform".into(),
    })
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::{SessionPermissionMode, TrustedSessionOptions};
    use std::os::unix::net::UnixListener;

    // 【補足】テスト用の偽デーモン側処理。最初の接続で "metadata" 要求を受け、現在の
    // デーモンと同じ互換メタデータを返す（connect_and_bind() の手順 1 を通すため）。
    fn serve_compatible_metadata(listener: &UnixListener) {
        let (stream, _) = listener.accept().unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        let request: DaemonRequest = serde_json::from_str(&line).unwrap();
        assert_eq!(request.method, "metadata");
        let mut writer = stream;
        writeln!(
            writer,
            "{}",
            serde_json::to_string(&DaemonResponse::ok(
                serde_json::to_value(cua_driver_core::daemon::current_daemon_metadata()).unwrap()
            ))
            .unwrap()
        )
        .unwrap();
    }

    // 【補足】「€」（UTF-8 で 3 バイト）の 1 バイト目だけを送り、読み取りタイムアウト（20ms）を
    // 何度か挟んでから残りを送る。途中のバイトを捨てずに 1 文字として復元できることを検証する。
    #[test]
    fn response_reader_preserves_partial_utf8_across_poll_timeouts() {
        let (reader, mut writer) = std::os::unix::net::UnixStream::pair().unwrap();
        reader
            .set_read_timeout(Some(Duration::from_millis(20)))
            .unwrap();
        let server = std::thread::spawn(move || {
            writer.write_all(&[0xe2]).unwrap();
            std::thread::sleep(Duration::from_millis(80));
            writer.write_all(&[0x82, 0xac, b'\n']).unwrap();
        });

        let mut reader = BufReader::new(reader);
        assert_eq!(
            read_response_line(&mut reader).unwrap().as_deref(),
            Some("€\n")
        );
        server.join().unwrap();
    }

    // 【補足】偽デーモンが操作要求を受け取った直後に応答せず接続を閉じた場合、
    // クライアントが ActionInterrupted（完了状態 Unknown）を返すことを検証する。
    #[tokio::test]
    async fn lost_action_response_is_reported_with_unknown_completion() {
        let directory = tempfile::tempdir().unwrap();
        let socket = directory.path().join("service.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        let server = std::thread::spawn(move || {
            serve_compatible_metadata(&listener);
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut writer = stream;

            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let begin: DaemonRequest = serde_json::from_str(&line).unwrap();
            assert_eq!(begin.method, "trusted_session_begin");
            writeln!(
                writer,
                "{}",
                serde_json::to_string(&DaemonResponse::ok(serde_json::json!({
                    "resume_credential": "resume-test-1"
                })))
                .unwrap()
            )
            .unwrap();

            line.clear();
            reader.read_line(&mut line).unwrap();
            let call: DaemonRequest = serde_json::from_str(&line).unwrap();
            assert_eq!(call.method, "trusted_session_call");
            // Closing the accepted connection after reading the action leaves
            // its completion unknown to the client.
            // 操作を読み込んだ後にサービスが接続を閉じると、
            // クライアントからはその操作の完了結果が分からない。
        });

        let client = ServiceSessionClient::connect_and_bind(
            socket.to_string_lossy().into_owned(),
            TrustedSessionOptions {
                public_session: "lost-response".into(),
                mode: SessionPermissionMode::Standard,
                ttl_seconds: 60,
                idle_ttl_seconds: 30,
                capability_manifest_path: None,
                bounded_manifest_path: None,
            },
            DaemonClientKind::Unknown,
        )
        .unwrap();
        assert!(matches!(
            client
                .invoke("click", serde_json::json!({"x": 1, "y": 1}))
                .await,
            Err(DriverError::ActionInterrupted {
                completion: crate::worker::ActionCompletion::Unknown,
                ..
            })
        ));
        server.join().unwrap();
    }

    // 【補足】接続断の後、次の呼び出しで自動的に再開されることを検証する。シナリオ:
    // 1. begin → 操作要求に応答せず切断（クライアントは ActionInterrupted を受け、再試行しない）。
    // 2. 次の呼び出しで resume が来るが、1 回目は「unavailable or already used」を返す（競合を再現）。
    // 3. 2 回目の resume では元の資格情報がそのまま提示されること（消費されていないこと）を確認し、
    //    新しい資格情報を返す。続く操作要求に応答し、呼び出しが成功する。
    #[tokio::test]
    async fn next_call_resumes_with_single_use_host_credential_after_disconnect() {
        let directory = tempfile::tempdir().unwrap();
        let socket = directory.path().join("resumable-service.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        let server = std::thread::spawn(move || {
            serve_compatible_metadata(&listener);
            {
                let (stream, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut writer = stream;
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let begin: DaemonRequest = serde_json::from_str(&line).unwrap();
                assert_eq!(begin.method, "trusted_session_begin");
                writeln!(
                    writer,
                    "{}",
                    serde_json::to_string(&DaemonResponse::ok(serde_json::json!({
                        "resume_credential": "resume-original"
                    })))
                    .unwrap()
                )
                .unwrap();

                line.clear();
                reader.read_line(&mut line).unwrap();
                let call: DaemonRequest = serde_json::from_str(&line).unwrap();
                assert_eq!(call.method, "trusted_session_call");
                // Drop without a response. The SDK must not retry this action.
                // 応答せず接続を破棄する。SDK はこの操作を再試行してはならない。
            }

            // The reconnect can beat the daemon task that records EOF from the
            // previous connection. A transient unavailable response must keep
            // the single-use credential intact and retry on a fresh socket.
            // 再接続が、前の接続の EOF を記録するデーモン側タスクより先に
            // 進むことがある。一時的な利用不能応答では 1 回限りの
            // 資格情報を消費せず、新しいソケットで再試行する必要がある。
            {
                let (stream, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut writer = stream;
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let resume: DaemonRequest = serde_json::from_str(&line).unwrap();
                assert_eq!(resume.method, "trusted_session_resume");
                writeln!(
                    writer,
                    "{}",
                    serde_json::to_string(&DaemonResponse::err(
                        "trusted session resume credential is unavailable or already used",
                        77,
                    ))
                    .unwrap()
                )
                .unwrap();
            }

            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut writer = stream;
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let resume: DaemonRequest = serde_json::from_str(&line).unwrap();
            assert_eq!(resume.method, "trusted_session_resume");
            assert_eq!(resume.args.unwrap()["resume_credential"], "resume-original");
            writeln!(
                writer,
                "{}",
                serde_json::to_string(&DaemonResponse::ok(serde_json::json!({
                    "resume_credential": "resume-rotated"
                })))
                .unwrap()
            )
            .unwrap();

            line.clear();
            reader.read_line(&mut line).unwrap();
            let call: DaemonRequest = serde_json::from_str(&line).unwrap();
            assert_eq!(call.method, "trusted_session_call");
            writeln!(
                writer,
                "{}",
                serde_json::to_string(&DaemonResponse::ok(serde_json::json!({
                    "resumed": true
                })))
                .unwrap()
            )
            .unwrap();
        });

        let client = ServiceSessionClient::connect_and_bind(
            socket.to_string_lossy().into_owned(),
            TrustedSessionOptions {
                public_session: "resume-test".into(),
                mode: SessionPermissionMode::Standard,
                ttl_seconds: 60,
                idle_ttl_seconds: 30,
                capability_manifest_path: None,
                bounded_manifest_path: None,
            },
            DaemonClientKind::Unknown,
        )
        .unwrap();
        assert!(matches!(
            client.invoke("click", serde_json::json!({})).await,
            Err(DriverError::ActionInterrupted {
                completion: crate::worker::ActionCompletion::Unknown,
                ..
            })
        ));
        let resumed = client
            .invoke("get_session", serde_json::json!({}))
            .await
            .unwrap();
        assert_eq!(resumed["resumed"], true);
        server.join().unwrap();
    }

    // 【補足】読み取りタイムアウトを 20ms に縮め、偽デーモンが 80ms 遅れて応答しても
    // 呼び出しが失敗しない（タイムアウトはポーリング間隔であり操作の期限ではない）ことを検証する。
    #[tokio::test]
    async fn transient_read_timeouts_are_poll_intervals_not_action_deadlines() {
        let directory = tempfile::tempdir().unwrap();
        let socket = directory.path().join("delayed-service.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        let server = std::thread::spawn(move || {
            serve_compatible_metadata(&listener);
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut writer = stream;

            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            writeln!(
                writer,
                "{}",
                serde_json::to_string(&DaemonResponse::ok(serde_json::json!({
                    "resume_credential": "resume-test-2"
                })))
                .unwrap()
            )
            .unwrap();

            line.clear();
            reader.read_line(&mut line).unwrap();
            let call: DaemonRequest = serde_json::from_str(&line).unwrap();
            assert_eq!(call.method, "trusted_session_call");
            std::thread::sleep(Duration::from_millis(80));
            writeln!(
                writer,
                "{}",
                serde_json::to_string(&DaemonResponse::ok(serde_json::json!({
                    "content": [{"type": "text", "text": "completed"}],
                    "isError": false,
                })))
                .unwrap()
            )
            .unwrap();
        });

        let client = ServiceSessionClient::connect_and_bind(
            socket.to_string_lossy().into_owned(),
            TrustedSessionOptions {
                public_session: "delayed-response".into(),
                mode: SessionPermissionMode::Standard,
                ttl_seconds: 60,
                idle_ttl_seconds: 30,
                capability_manifest_path: None,
                bounded_manifest_path: None,
            },
            DaemonClientKind::Unknown,
        )
        .unwrap();
        client
            .connection
            .lock()
            .unwrap()
            .reader
            .get_ref()
            .set_read_timeout(Some(Duration::from_millis(20)))
            .unwrap();

        let result = client
            .invoke("health_report", serde_json::json!({}))
            .await
            .unwrap();
        assert_eq!(result["content"][0]["text"], "completed");
        server.join().unwrap();
    }
}
