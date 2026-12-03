//! Shared Cua Driver daemon wire protocol and synchronous client.
//!
//! The daemon, CLI, MCP proxy, and imported SDK all use these exact request,
//! response, probing, timeout, and framing rules. Keeping them outside the
//! binary crate prevents language bindings from growing an independent
//! implementation of the native transport.
//!
//! Cua Driver デーモンで共用する通信プロトコルと同期クライアント。
//!
//! デーモン、CLI、MCP プロキシ、読み込まれた SDK は、
//! この要求・応答、接続確認、タイムアウト、フレーム区切りの
//! 規則を共用する。バイナリクレートの外に置くことで、
//! 言語バインディングがネイティブ通信の別実装を持たずに済む。

use serde::{Deserialize, Serialize};

// 【補足】このファイルの役割:
// 常駐プロセス（デーモン）とクライアント（CLI・MCP プロキシ・Python/TypeScript SDK）の間の
// 通信仕様と、同期（ブロッキング）クライアント関数を定義する。
// 通信方式: macOS/Linux は Unix ドメインソケット、Windows は名前付きパイプ。
// フレーム形式: 「JSON 1 個 + 改行」を 1 メッセージとし、1 接続につき要求 1 つ・応答 1 つ。
//   要求例: {"method":"call","name":"click","args":{...}}
//   応答例: {"ok":true,"result":{...}} / {"ok":false,"error":"...","exit_code":64}
// serde の `#[derive(Serialize, Deserialize)]` は Java の Jackson アノテーションのように
// 構造体と JSON を自動変換する。`skip_serializing_if = "Option::is_none"` は None のフィールドを
// JSON に出力しない指定、`default` は JSON に無いフィールドを None として読む指定で、
// 新旧バージョン間の互換性（古い相手は未知フィールドを無視できる）を保つために使っている。

/// Versioned identity returned by the daemon before an imported SDK or an MCP
/// proxy is allowed to treat an endpoint as ready.
///
/// 読み込まれた SDK や MCP プロキシが接続先を準備完了と
/// みなす前に、デーモンが返すバージョン付きの識別情報。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DaemonMetadata {
    pub driver_version: String,
    pub contract_version: String,
    pub tools_list_schema_version: String,
    pub capability_version: String,
    pub mcp_protocol_version: String,
    pub pid: u32,
    pub embedded: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host_bundle_id: Option<String>,
}

// 【補足】このプロセス自身のメタデータを組み立てる（デーモンが "metadata" 要求に応答するときに使う）。
// `env!("CARGO_PKG_VERSION")` はコンパイル時に Cargo.toml のバージョン文字列を埋め込むマクロ。
// host_bundle_id は環境変数が空や未設定なら None になる。
pub fn current_daemon_metadata() -> DaemonMetadata {
    DaemonMetadata {
        driver_version: env!("CARGO_PKG_VERSION").to_owned(),
        contract_version: cua_driver_contract::CONTRACT_VERSION.to_owned(),
        tools_list_schema_version: cua_driver_contract::TOOLS_LIST_SCHEMA_VERSION.to_owned(),
        capability_version: cua_driver_contract::CAPABILITY_VERSION.to_owned(),
        mcp_protocol_version: cua_driver_contract::MCP_PROTOCOL_VERSION.to_owned(),
        pid: std::process::id(),
        embedded: crate::embedded_mode(),
        host_bundle_id: std::env::var(crate::HOST_BUNDLE_ID_ENV)
            .ok()
            .filter(|value| !value.is_empty()),
    }
}

// 【補足】ツール呼び出しがどこから来たか（MCP プロキシ経由か、直接接続か）。JSON では
// rename_all により "mcp_proxy" / "direct" という snake_case 文字列になる。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolObservationOrigin {
    McpProxy,
    Direct,
}

/// Closed, content-free identity for a direct daemon client. This is carried
/// separately from `observation_origin` so older daemons safely ignore the
/// additive field instead of rejecting a newer enum variant.
///
/// デーモンに直接接続したクライアントの識別情報。定められた値だけを使い、利用者の
/// コンテンツは含まない。`observation_origin` とは別フィールドにすることで、
/// 旧デーモンが未知の列挙値として拒否せず、追加フィールドを安全に無視できる。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DaemonClientKind {
    Cli,
    PythonSdk,
    TypescriptSdk,
    Unknown,
}

// 【補足】クライアント→デーモンの要求 1 件。method は "call"（ツール実行）、"list"、"metadata" など。
// name はツール名、args はツール引数（任意の JSON）。
#[derive(Debug, Serialize, Deserialize)]
pub struct DaemonRequest {
    pub method: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub args: Option<serde_json::Value>,
    /// Transport-owned connection identity. Public session identity remains
    /// in `args.session`; callers must not use this field to select policy.
    ///
    /// 通信層が所有する接続の識別情報。公開セッションの識別情報は `args.session` に
    /// 置く。呼び出し元はこのフィールドでポリシーを選んではならない。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// Bounded internal routing metadata for exactly-once completion
    /// observation. Older peers ignore this additive field.
    ///
    /// 完了を一度だけ観測するために使う、範囲を限った内部の
    /// 経路情報。古い通信相手は追加フィールドを無視する。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observation_origin: Option<ToolObservationOrigin>,
    /// Privacy-bounded direct-client identity used only for aggregate product
    /// telemetry. Raw package names, application names, and host identifiers
    /// are never accepted here.
    ///
    /// 製品テレメトリの集計にだけ使う、プライバシー上の
    /// 範囲を限定した直接接続クライアントの識別情報。生の
    /// パッケージ名、アプリ名、ホストの識別子は受け付けない。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_kind: Option<DaemonClientKind>,
}

// 【補足】デーモン→クライアントの応答 1 件。成功時は ok=true と result、失敗時は ok=false と
// error メッセージ・exit_code（CLI がプロセス終了コードとして使う想定【推測】）を持つ。
// 生成は下の ok()/err() ヘルパー（Java の static ファクトリメソッドに相当）で行う。
#[derive(Debug, Serialize, Deserialize)]
pub struct DaemonResponse {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
}

impl DaemonResponse {
    pub fn ok(result: serde_json::Value) -> Self {
        Self {
            ok: true,
            result: Some(result),
            error: None,
            exit_code: None,
        }
    }

    pub fn err(message: impl Into<String>, exit_code: i32) -> Self {
        Self {
            ok: false,
            result: None,
            error: Some(message.into()),
            exit_code: Some(exit_code),
        }
    }
}

/// Perform the daemon identity/version handshake used by embedded startup and
/// imported SDK diagnostics. Unlike a connect-only probe, this proves the
/// endpoint speaks the expected Cua wire protocol.
///
/// 組み込み時の起動処理と、読み込まれた SDK の診断で使う、デーモンの
/// 識別情報とバージョンのハンドシェイクを行う。接続可否だけでなく、
/// 接続先が期待する Cua の通信プロトコルに対応することを確認できる。
pub fn request_daemon_metadata(socket_path: &str) -> anyhow::Result<DaemonMetadata> {
    let response = send_request(
        socket_path,
        &DaemonRequest {
            method: "metadata".into(),
            name: None,
            args: None,
            session_id: None,
            observation_origin: None,
            client_kind: None,
        },
    )?;
    if !response.ok {
        anyhow::bail!(
            "daemon metadata request failed: {}",
            response.error.unwrap_or_else(|| "unknown error".into())
        );
    }
    serde_json::from_value(
        response
            .result
            .ok_or_else(|| anyhow::anyhow!("daemon metadata response omitted result"))?,
    )
    .map_err(Into::into)
}

/// Return the platform socket or pipe path for an installed-product namespace.
/// The executable chooses its release/local namespace; imported SDKs use the
/// release namespace unless the caller supplies an explicit path.
///
/// インストール済み製品の名前空間に対応する、OS ごとのソケットまたは
/// パイプのパスを返す。実行ファイル自身はリリース用かローカル用かを選ぶ。
/// 読み込まれた SDK は、明示的にパスを渡さない限りリリース用の名前空間を使う。
// 【補足】例（namespace="cua-driver"）:
// - macOS: ~/Library/Caches/cua-driver/cua-driver.sock
// - Linux: ~/.cache/cua-driver/cua-driver.sock
// - Windows: \\.\pipe\cua-driver
// `#[cfg(...)]` ブロックはビルド対象 OS のものだけがコンパイルされ、そのブロックの値が戻り値になる。
pub fn socket_path_for_namespace(namespace: &str) -> String {
    #[cfg(target_os = "macos")]
    {
        let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".into());
        format!("{home}/Library/Caches/{namespace}/{namespace}.sock")
    }
    #[cfg(target_os = "linux")]
    {
        let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".into());
        format!("{home}/.cache/{namespace}/{namespace}.sock")
    }
    #[cfg(target_os = "windows")]
    {
        format!(r"\\.\pipe\{namespace}")
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        format!("/tmp/{namespace}.sock")
    }
}

/// Probe whether a daemon is listening on `socket_path`.
///
/// On Windows this uses `WaitNamedPipeW` without consuming a pipe instance.
/// Unix probes with the protocol's read-only `list` request.
///
/// `socket_path` でデーモンが待ち受けているか確認する。
///
/// Windows は `WaitNamedPipeW` でパイプのインスタンスを消費せずに
/// 調べる。Unix はプロトコルの読み取り専用の `list` 要求で確認する。
pub fn is_daemon_listening(socket_path: &str) -> bool {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::ffi::OsStrExt;

        #[link(name = "kernel32")]
        extern "system" {
            fn WaitNamedPipeW(lp_named_pipe_name: *const u16, timeout_ms: u32) -> i32;
        }

        let wide: Vec<u16> = std::ffi::OsStr::new(socket_path)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        // NMPWAIT_NOWAIT == 1.
        // NMPWAIT_NOWAIT は 1（待たずに即座に結果を返す指定）。
        unsafe { WaitNamedPipeW(wide.as_ptr(), 1) != 0 }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let request = DaemonRequest {
            method: "list".into(),
            name: None,
            args: None,
            session_id: None,
            observation_origin: None,
            client_kind: None,
        };
        send_request(socket_path, &request)
            .ok()
            .is_some_and(|response| response.ok)
    }
}

/// Send one newline-delimited request and read one response.
///
/// Unix reads and writes retry transient timeouts until a 120-second overall
/// deadline so slow accessibility walks and large screenshots are supported.
///
/// 改行で区切った要求を一つ送り、応答を一つ読み取る。
///
/// Unix では読み取り・書き込みの一時的なタイムアウトを、全体で 120 秒の期限まで再試行する。
/// 遅いアクセシビリティツリーの走査や大きなスクリーンショットにも対応するためである。
#[cfg(unix)]
pub fn send_request(socket_path: &str, request: &DaemonRequest) -> anyhow::Result<DaemonResponse> {
    use std::io::Read;
    use std::os::unix::net::UnixStream;
    use std::time::{Duration, Instant};

    // 【補足】処理の流れ:
    // 1. ソケットへ接続し、1 回の書き込み 5 秒・読み取り 10 秒のタイムアウトを設定する。
    // 2. 要求を JSON + 改行で書き込む（一時的なタイムアウトは 120 秒の期限まで再試行）。
    // 3. 64KB ずつ読み、改行が現れるまでバッファに貯める。改行までを応答 1 行とする。
    //    - 何も受け取らずに接続が閉じられたらエラー、途中まで受け取って閉じられたらそこまでを応答とする。
    //    - 読み取りタイムアウト（WouldBlock/TimedOut）は 120 秒の全体期限までループで待ち続ける。
    //      1 回のタイムアウトを短くしつつ、遅い処理（大きなツリー走査など）も待てるようにするため。
    //    - シグナル割り込み（Interrupted）は単に再試行する。
    // 4. 応答行を DaemonResponse に JSON デシリアライズして返す。
    let mut stream = UnixStream::connect(socket_path)
        .map_err(|error| anyhow::anyhow!("connect to {socket_path}: {error}"))?;
    stream.set_write_timeout(Some(Duration::from_secs(5)))?;
    stream.set_read_timeout(Some(Duration::from_secs(10)))?;

    let mut writer = stream.try_clone()?;
    let line = serde_json::to_string(request)? + "\n";
    let write_deadline = Instant::now() + Duration::from_secs(120);
    crate::socket_io::write_all_with_retry(&mut writer, line.as_bytes(), write_deadline)?;

    let overall_deadline = Instant::now() + Duration::from_secs(120);
    let mut buffer = Vec::with_capacity(64 * 1024);
    let mut chunk = [0_u8; 64 * 1024];
    let response_line = loop {
        if let Some(newline) = buffer.iter().position(|&byte| byte == b'\n') {
            break String::from_utf8_lossy(&buffer[..newline]).into_owned();
        }
        match stream.read(&mut chunk) {
            Ok(0) if buffer.is_empty() => {
                anyhow::bail!("daemon closed connection without response");
            }
            Ok(0) => break String::from_utf8_lossy(&buffer).into_owned(),
            Ok(read) => buffer.extend_from_slice(&chunk[..read]),
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) =>
            {
                if Instant::now() >= overall_deadline {
                    anyhow::bail!(
                        "timed out after 120s waiting for daemon response (received {} bytes so far)",
                        buffer.len()
                    );
                }
            }
            Err(error) => return Err(error.into()),
        }
    };

    Ok(serde_json::from_str(&response_line)?)
}

#[cfg(not(unix))]
pub fn send_request(socket_path: &str, request: &DaemonRequest) -> anyhow::Result<DaemonResponse> {
    #[cfg(target_os = "windows")]
    {
        use std::io::{BufRead, BufReader, Write};
        use std::time::Duration;

        // 【補足】Windows 版: パイプは同時接続数に限りがあり、使用中だと open が失敗するため、
        // 3 秒間は 50ms 間隔で接続を再試行する。接続後は要求 1 行を書いて応答 1 行を読む。
        // Unix 版のような 120 秒の読み取り期限は無く、応答が来るまでブロックする。
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        let pipe = loop {
            match std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(socket_path)
            {
                Ok(pipe) => break pipe,
                Err(_) if std::time::Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(50));
                }
                Err(error) => anyhow::bail!("connect to named pipe {socket_path}: {error}"),
            }
        };

        let mut writer = pipe.try_clone()?;
        writer.write_all((serde_json::to_string(request)? + "\n").as_bytes())?;
        writer.flush()?;

        let response_line = BufReader::new(pipe)
            .lines()
            .next()
            .ok_or_else(|| anyhow::anyhow!("daemon closed connection without response"))??;
        Ok(serde_json::from_str(&response_line)?)
    }
    #[cfg(not(target_os = "windows"))]
    {
        anyhow::bail!("daemon client not supported on this platform (socket path: {socket_path})");
    }
}

// 【補足】テスト: ソケットパスに名前空間が含まれること、追加フィールドの無い旧形式の要求も
// 読めること（後方互換）、client_kind が snake_case で余計な識別情報を含まないこと（プライバシー）、
// 応答ヘルパーの形、メタデータが契約バージョンと自プロセスの pid を持つことを確認する。
#[cfg(test)]
mod tests {
    use super::{
        current_daemon_metadata, socket_path_for_namespace, DaemonClientKind, DaemonRequest,
        DaemonResponse, ToolObservationOrigin,
    };

    #[test]
    fn socket_path_keeps_the_selected_namespace() {
        let path = socket_path_for_namespace("cua-driver-test");
        assert!(path.contains("cua-driver-test"));
    }

    #[test]
    fn legacy_request_without_additive_fields_deserializes() {
        let request: DaemonRequest = serde_json::from_value(serde_json::json!({
            "method": "call",
            "name": "get_screen_size",
            "args": {}
        }))
        .unwrap();
        assert_eq!(request.session_id, None);
        assert_eq!(request.observation_origin, None);
        assert_eq!(request.client_kind, None);
    }

    #[test]
    fn direct_client_kind_is_bounded_and_snake_case() {
        let request = DaemonRequest {
            method: "call".into(),
            name: Some("start_session".into()),
            args: None,
            session_id: None,
            observation_origin: Some(ToolObservationOrigin::Direct),
            client_kind: Some(DaemonClientKind::TypescriptSdk),
        };
        let value = serde_json::to_value(request).unwrap();
        assert_eq!(value["client_kind"], "typescript_sdk");
        assert!(value.get("application_name").is_none());
        assert!(value.get("package_name").is_none());
    }

    #[test]
    fn response_helpers_preserve_wire_shape() {
        let ok = DaemonResponse::ok(serde_json::json!({"value": 1}));
        assert!(ok.ok);
        assert_eq!(ok.result.unwrap()["value"], 1);

        let error = DaemonResponse::err("nope", 64);
        assert!(!error.ok);
        assert_eq!(error.error.as_deref(), Some("nope"));
        assert_eq!(error.exit_code, Some(64));
    }

    #[test]
    fn observation_origin_is_snake_case() {
        assert_eq!(
            serde_json::to_value(ToolObservationOrigin::McpProxy).unwrap(),
            "mcp_proxy"
        );
    }

    #[test]
    fn metadata_is_versioned_and_process_bound() {
        let metadata = current_daemon_metadata();
        assert_eq!(metadata.pid, std::process::id());
        assert_eq!(
            metadata.contract_version,
            cua_driver_contract::CONTRACT_VERSION
        );
        assert_eq!(
            metadata.mcp_protocol_version,
            cua_driver_contract::MCP_PROTOCOL_VERSION
        );
    }
}
