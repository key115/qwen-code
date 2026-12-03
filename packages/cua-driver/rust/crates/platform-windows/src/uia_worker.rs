use std::os::windows::io::AsRawHandle;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use cua_driver_core::protocol::{Content, ToolResult};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::windows::named_pipe::ClientOptions;

// 【補足】このファイルの役割: UIAccess ワーカー（qwen-cua-driver-uia.exe）へのツール呼び出し転送。
// Windows では、管理者権限で動くアプリや UAC ダイアログなどへの入力は、通常のプロセスからは拒否される
// （UIPI: User Interface Privilege Isolation）。UIAccess 権限付きで署名された別の実行ファイルを起動し、
// 名前付きパイプ（named pipe）経由で get_window_state / click / type_text などの処理を代わりに実行させる。
// 環境変数 CUA_DRIVER_USE_UIACCESS=1 のときだけ有効（forward_required を参照）。
// 呼び出し元: platform-windows/src/tools/impl_.rs の get_window_state・click・type_text 実装の先頭。
// 通信形式: 1 行 1 JSON（改行区切り）。要求 {"method":"call","name":...,"args":...}、応答は PipeResponse。

// 【補足】STARTUP_TIMEOUT はワーカー起動後にパイプが開けるまで待つ最大時間。
// WORKER_PATH_ENV は開発用（local ビルド）でワーカーの場所を上書きする環境変数。
const STARTUP_TIMEOUT: Duration = Duration::from_secs(5);
const WORKER_PATH_ENV: &str = "QWEN_CUA_UIACCESS_WORKER_PATH";

// 【補足】ワーカーからの応答 1 行分（serde で JSON から自動変換）。ok=false なら error にメッセージ。
// restart_required=true は「ワーカーの UIA が劣化した（プロバイダーのタイムアウト等）ので、応答後に作り直してほしい」という合図。
#[derive(Deserialize)]
struct PipeResponse {
    ok: bool,
    result: Option<Value>,
    error: Option<String>,
    #[serde(default)]
    restart_required: bool,
}

// 【補足】パイプの相手（サーバー側＝ワーカー）のプロセス ID を OS に問い合わせる。
// 後でワーカーを終了させる（再起動させる）ときに使う。
// `extern "system"` ブロックは Win32 API の直接宣言（Java の JNI/JNA に相当する FFI）。
fn pipe_server_process_id(pipe: std::os::windows::io::RawHandle) -> std::io::Result<u32> {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetNamedPipeServerProcessId(pipe: *mut core::ffi::c_void, process_id: *mut u32) -> i32;
    }

    let mut process_id = 0;
    if unsafe { GetNamedPipeServerProcessId(pipe, &mut process_id) } == 0 || process_id == 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(process_id)
    }
}

// 【補足】restart_required の応答を受けたとき、劣化したワーカーを強制終了する。
// 終了コード 75 で TerminateProcess し、最大 5 秒終了を待つ。次回の呼び出しで ensure_pipe が新しいワーカーを起動する。
fn terminate_worker_process(process_id: u32) -> std::io::Result<()> {
    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(
            desired_access: u32,
            inherit_handle: i32,
            process_id: u32,
        ) -> *mut core::ffi::c_void;
        fn TerminateProcess(process: *mut core::ffi::c_void, exit_code: u32) -> i32;
        fn WaitForSingleObject(handle: *mut core::ffi::c_void, milliseconds: u32) -> u32;
        fn CloseHandle(handle: *mut core::ffi::c_void) -> i32;
    }

    const PROCESS_TERMINATE: u32 = 0x0001;
    const SYNCHRONIZE: u32 = 0x0010_0000;
    const WAIT_OBJECT_0: u32 = 0;
    const RESTART_EXIT_CODE: u32 = 75;
    const TERMINATION_TIMEOUT_MS: u32 = 5_000;

    let process = unsafe { OpenProcess(PROCESS_TERMINATE | SYNCHRONIZE, 0, process_id) };
    if process.is_null() {
        return Err(std::io::Error::last_os_error());
    }
    let terminated = unsafe { TerminateProcess(process, RESTART_EXIT_CODE) };
    if terminated == 0 {
        let error = std::io::Error::last_os_error();
        let _ = unsafe { CloseHandle(process) };
        return Err(error);
    }
    let wait = unsafe { WaitForSingleObject(process, TERMINATION_TIMEOUT_MS) };
    let _ = unsafe { CloseHandle(process) };
    if wait != WAIT_OBJECT_0 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::TimedOut,
            format!("UIAccess worker {process_id} did not terminate after restart response"),
        ));
    }
    Ok(())
}

// 【補足】ワーカー起動を直列化する非同期ロック（tokio::sync::Mutex は await 中も保持できる）。
// 複数のツール呼び出しが同時にワーカー不在を検知しても、起動は 1 回にするため。
fn launch_gate() -> &'static tokio::sync::Mutex<()> {
    static GATE: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    GATE.get_or_init(|| tokio::sync::Mutex::new(()))
}

// 【補足】このコードを含むモジュール（exe または DLL）自身のファイルパスを取得する。
// 自分の関数のアドレスを渡して GetModuleHandleExW で所属モジュールを特定し、GetModuleFileNameW でパスを得る。
// 実行ファイル名で「ワーカー自身か」「local インストールか」を判定するために使う。
fn module_path() -> anyhow::Result<PathBuf> {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetModuleHandleExW(
            flags: u32,
            address: *const u16,
            module: *mut *mut core::ffi::c_void,
        ) -> i32;
        fn GetModuleFileNameW(module: *mut core::ffi::c_void, path: *mut u16, size: u32) -> u32;
    }
    const FROM_ADDRESS: u32 = 0x0000_0004;
    const UNCHANGED_REFCOUNT: u32 = 0x0000_0002;
    let mut module = std::ptr::null_mut();
    let address = module_path as *const () as *const u16;
    if unsafe { GetModuleHandleExW(FROM_ADDRESS | UNCHANGED_REFCOUNT, address, &mut module) } == 0 {
        anyhow::bail!("resolve cua-driver module handle");
    }
    let mut buffer = vec![0_u16; 32_768];
    let length = unsafe { GetModuleFileNameW(module, buffer.as_mut_ptr(), buffer.len() as u32) };
    if length == 0 || length as usize >= buffer.len() {
        anyhow::bail!("resolve cua-driver module path");
    }
    Ok(PathBuf::from(String::from_utf16_lossy(
        &buffer[..length as usize],
    )))
}

// 【補足】自分がワーカー（ファイル名に "cua-driver-uia" を含む）なら true。ワーカーが自分自身へ転送して
// 無限ループにならないようにするための判定。テストビルドでは常に true にして転送を無効化している。
pub(crate) fn is_worker_process() -> bool {
    if cfg!(test) {
        return true;
    }
    module_path()
        .ok()
        .and_then(|path| {
            path.file_name()
                .map(|name| name.to_string_lossy().into_owned())
        })
        .is_some_and(|name| name.to_ascii_lowercase().contains("cua-driver-uia"))
}

// 【補足】起動するワーカー exe の場所を決める。
// - local ビルド（ファイル名に "local"）: 環境変数で指定があればそれ、なければ同じフォルダの qwen-cua-driver-uia-local.exe。
// - 通常インストール: %ProgramFiles%\Qwen\CuaDriver\<バージョン>\qwen-cua-driver-uia.exe。
//   UIAccess は署名済みで保護された場所（Program Files 等）にある exe にしか許可されないため、固定パスにしている。
fn worker_path(module: &Path) -> anyhow::Result<PathBuf> {
    let local = module
        .file_name()
        .map(|name| {
            name.to_string_lossy()
                .to_ascii_lowercase()
                .contains("local")
        })
        .unwrap_or(false);
    if local {
        if let Some(path) = std::env::var_os(WORKER_PATH_ENV) {
            return Ok(PathBuf::from(path));
        }
        return module
            .parent()
            .map(|directory| directory.join("qwen-cua-driver-uia-local.exe"))
            .ok_or_else(|| anyhow::anyhow!("cua-driver module has no parent directory"));
    }
    let program_files = std::env::var_os("ProgramFiles")
        .ok_or_else(|| anyhow::anyhow!("ProgramFiles is unavailable"))?;
    Ok(PathBuf::from(program_files)
        .join("Qwen")
        .join("CuaDriver")
        .join(env!("CARGO_PKG_VERSION"))
        .join("qwen-cua-driver-uia.exe"))
}

// 【補足】接続先パイプ名。親（このドライバー）の PID を名前に含め、ドライバープロセスごとに専用のワーカーと通信する。
fn pipe_path(module: &Path, parent_pid: u32) -> String {
    let local = module
        .file_name()
        .map(|name| {
            name.to_string_lossy()
                .to_ascii_lowercase()
                .contains("local")
        })
        .unwrap_or(false);
    if local {
        format!(r"\\.\pipe\qwen-cua-driver-local-uia-{parent_pid}")
    } else {
        format!(r"\\.\pipe\qwen-cua-driver-uia-{parent_pid}")
    }
}

// 【補足】ShellExecuteW でワーカーを起動する（UIAccess 付き exe の起動には ShellExecute を使う必要がある【推測】）。
// 引数 --authorized-parent-pid で自分の PID を渡し、ワーカーはその親からの接続だけを受け付ける【推測】。
// 文字列は Win32 API 用に UTF-16 + 末尾 0 に変換する。ShellExecuteW は 32 以下の戻り値でエラーを表す。
fn launch_worker(path: &Path) -> anyhow::Result<()> {
    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: *mut core::ffi::c_void,
            operation: *const u16,
            file: *const u16,
            parameters: *const u16,
            directory: *const u16,
            show: i32,
        ) -> *mut core::ffi::c_void;
    }
    if !path.is_file() {
        anyhow::bail!(
            "required signed UIAccess worker is missing from its secure path: {}",
            path.display()
        );
    }
    let wide = |value: &str| {
        value
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect::<Vec<_>>()
    };
    let operation = wide("open");
    let file = wide(&path.to_string_lossy());
    let parameters = wide(&format!("--authorized-parent-pid {}", std::process::id()));
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            operation.as_ptr(),
            file.as_ptr(),
            parameters.as_ptr(),
            std::ptr::null(),
            0,
        )
    } as isize;
    if result <= 32 {
        anyhow::bail!("launch UIAccess worker failed with ShellExecute code {result}");
    }
    Ok(())
}

async fn open_pipe(
    path: &str,
) -> std::io::Result<tokio::net::windows::named_pipe::NamedPipeClient> {
    ClientOptions::new().open(path)
}

// 【補足】ワーカーへのパイプ接続を確保する。手順:
// 1. まず接続を試す（ワーカーが既に動いていれば成功）。
// 2. 失敗したら起動ロックを取り、もう一度接続を試す（ロック待ちの間に他の呼び出しが起動済みかもしれない）。
// 3. それでも失敗ならワーカーを起動し、最大 5 秒間 50ms 間隔で接続を再試行する。
async fn ensure_pipe(
    module: &Path,
) -> anyhow::Result<tokio::net::windows::named_pipe::NamedPipeClient> {
    let pipe = pipe_path(module, std::process::id());
    if let Ok(client) = open_pipe(&pipe).await {
        return Ok(client);
    }
    let _gate = launch_gate().lock().await;
    if let Ok(client) = open_pipe(&pipe).await {
        return Ok(client);
    }
    launch_worker(&worker_path(module)?)?;
    let deadline = Instant::now() + STARTUP_TIMEOUT;
    loop {
        match open_pipe(&pipe).await {
            Ok(client) => return Ok(client),
            Err(error) if Instant::now() < deadline => {
                tokio::time::sleep(Duration::from_millis(50)).await;
                let _ = error;
            }
            Err(error) => anyhow::bail!("UIAccess worker did not open {pipe}: {error}"),
        }
    }
}

// 【補足】ワーカーが返した JSON（MCP の ToolResult 形式）を Rust の ToolResult 構造体に戻す。
// content の text/image を復元し、非公開フィールド _uiaccessActionRecord（操作の実行記録）も引き継ぐ。
fn decode_tool_result(value: Value) -> anyhow::Result<ToolResult> {
    let mut content = Vec::new();
    for item in value
        .get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        match item.get("type").and_then(Value::as_str) {
            Some("text") => content.push(Content::text(
                item.get("text").and_then(Value::as_str).unwrap_or_default(),
            )),
            Some("image") => content.push(Content::Image {
                data: item
                    .get("data")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
                mime_type: item
                    .get("mimeType")
                    .and_then(Value::as_str)
                    .unwrap_or("image/png")
                    .to_owned(),
                annotations: None,
            }),
            _ => {}
        }
    }
    let action_record = value
        .get("_uiaccessActionRecord")
        .map(cua_driver_core::action_record::ActionExecutionRecord::from_private_json)
        .transpose()
        .map_err(anyhow::Error::msg)?;
    Ok(ToolResult {
        content,
        is_error: value.get("isError").and_then(Value::as_bool),
        structured_content: value.get("structuredContent").cloned(),
        action_record,
    })
}

// 【補足】応答を ToolResult に変換し、restart_required ならワーカーを退役（終了）させる。
// 重要なのは順序: 先に結果をデコードしてから退役させるので、劣化していても部分的な結果は呼び出し元に返る。
// retire_worker をクロージャで受け取るのは、テストで実プロセスを終了させずに検証するため。
fn finish_response<F>(
    name: &str,
    response: PipeResponse,
    worker_process_id: u32,
    retire_worker: F,
) -> anyhow::Result<ToolResult>
where
    F: FnOnce() -> std::io::Result<()>,
{
    let result = if response.ok {
        decode_tool_result(response.result.unwrap_or(Value::Null))
    } else {
        Err(anyhow::anyhow!(
            "{}",
            response
                .error
                .unwrap_or_else(|| format!("UIAccess {name} failed"))
        ))
    };
    if response.restart_required {
        if let Err(error) = retire_worker() {
            tracing::warn!(
                "failed to retire UIAccess worker {worker_process_id} after degraded response: {error}"
            );
        }
    }
    result
}

// 【補足】ワーカーへ 1 回のツール呼び出しを行う。要求を 1 行 JSON で書き込み、応答 1 行を最大 20 秒待つ。
// タイムアウト時は「入力が送られた可能性がある」と明示する（再試行で二重入力にならないよう、まず観測を促す）。
// block_in_place は、非同期ランタイム上でブロッキング処理（プロセス終了待ち）を安全に実行するための tokio の関数。
async fn call_worker(name: &str, args: Value) -> anyhow::Result<ToolResult> {
    let module = module_path()?;
    let mut client = ensure_pipe(&module).await?;
    let worker_process_id = pipe_server_process_id(client.as_raw_handle())?;
    let request = json!({"method":"call", "name":name, "args":args});
    client
        .write_all(format!("{}\n", serde_json::to_string(&request)?).as_bytes())
        .await?;
    client.flush().await?;
    let mut line = String::new();
    let mut reader = BufReader::new(client);
    let read = tokio::time::timeout(
        std::time::Duration::from_secs(20),
        reader.read_line(&mut line),
    )
    .await
    .map_err(|_| {
        anyhow::anyhow!(
            "UIAccess worker response timed out; input may have been sent; observe before retrying"
        )
    })??;
    if read == 0 {
        anyhow::bail!("UIAccess worker closed before returning {name}");
    }
    let response: PipeResponse = serde_json::from_str(&line)?;
    finish_response(name, response, worker_process_id, || {
        tokio::task::block_in_place(|| terminate_worker_process(worker_process_id))
    })
}

/// UIAccess is an explicit optional route. Once selected, failure never falls back.
///
/// UIAccess は呼び出し元が明示的に選ぶ任意の経路。
/// 一度選んだ後は、失敗してもほかの経路には切り替えない。
pub(crate) async fn forward_required(name: &str, args: Value) -> Option<ToolResult> {
    // 【補足】None を返すと呼び出し元は通常（このプロセス内）の処理を続ける。
    // Some を返すとワーカーの結果（失敗時もエラー結果）をそのまま使い、通常経路にはフォールバックしない。
    if is_worker_process() || std::env::var("CUA_DRIVER_USE_UIACCESS").as_deref() != Ok("1") {
        return None;
    }
    Some(call_worker(name, args).await.unwrap_or_else(|error| {
        ToolResult::error(format!("UIAccess worker required for {name}: {error}")).with_structured(
            json!({
                "code": "uiaccess_worker_unavailable",
                "tool": name,
            }),
        )
    }))
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};

    use super::*;

    #[test]
    // 【補足】restart_required 付きの劣化応答でも、内容（テキスト・degraded フラグ）が正しくデコードされて返り、
    // かつワーカー退役処理が呼ばれることを検証する。
    fn degraded_response_is_decoded_before_worker_retirement() {
        let retired = AtomicBool::new(false);
        let response: PipeResponse = serde_json::from_value(json!({
            "ok": true,
            "result": {
                "content": [{"type": "text", "text": "partial accessibility state"}],
                "structuredContent": {
                    "degraded": true,
                    "degradedReason": "uia_provider_timeout"
                }
            },
            "restart_required": true
        }))
        .unwrap();

        let result = finish_response("get_window_state", response, 4242, || {
            retired.store(true, Ordering::SeqCst);
            Ok(())
        })
        .unwrap();

        assert!(retired.load(Ordering::SeqCst));
        assert_eq!(
            result
                .structured_content
                .as_ref()
                .and_then(|value| value.get("degraded"))
                .and_then(Value::as_bool),
            Some(true)
        );
        assert_eq!(
            result.content.first().and_then(|content| match content {
                Content::Text { text, .. } => Some(text.as_str()),
                _ => None,
            }),
            Some("partial accessibility state")
        );
    }

    #[test]
    // 【補足】通常の応答ではワーカーを終了させない（不要な再起動をしない）ことを検証する。
    fn ordinary_response_does_not_retire_worker() {
        let retired = AtomicBool::new(false);
        let response: PipeResponse = serde_json::from_value(json!({
            "ok": true,
            "result": {"content": [], "structuredContent": {"ok": true}}
        }))
        .unwrap();

        finish_response("list_windows", response, 4242, || {
            retired.store(true, Ordering::SeqCst);
            Ok(())
        })
        .unwrap();

        assert!(!retired.load(Ordering::SeqCst));
    }
}
