//! Hidden process-isolated SDK runtime entry point.
//!
//! This is intentionally not a CLI product surface. A trusted SDK host starts
//! it directly and owns the inherited stdin/stdout channel for the lifetime of
//! one runtime generation.
//!
//! プロセスを分離して SDK ランタイムを起動する非公開のエントリーポイント。
//!
//! 意図的に製品の CLI として公開していない。信頼された SDK ホストが直接起動し、
//! 一つのランタイム世代が存続する間、継承された標準入力と標準出力のチャネルを所有する。

// 【補足】このファイルの役割: 「プライベートワーカー」の子プロセス側の実装。
// - 親（SDK 利用側）は packages/cua-driver/rust/crates/cua-driver-sdk/src/worker.rs の
//   `PrivateWorkerClient::spawn()` で `<binary> __private-worker --generation <UUID>` を起動する。
// - 子側では main.rs の main() 冒頭で `requested_generation()` によってこのモードかを判定し、
//   `run()` を呼ぶ（macOS ではカーソル表示等のため AppKit をメインスレッドに残し、別スレッドで run する）。
// - 通信プロトコル: stdin から `ChannelRequest` を JSON 1 行ずつ読み、stdout に `ChannelResponse` を
//   JSON 1 行で返す（JSON Lines 形式）。最初の 1 行は必ず "initialize" リクエスト。
// - `generation`（起動世代 ID）を全リクエストで照合し、古い世代・別世代宛ての要求を拒否する。
// - ソケット等を開かないため、親プロセス以外が操作を送り込むことはできない。

use cua_driver_sdk::worker::{
    ActionCompletion, ChannelRequest, ChannelResponse, WorkerInitialization,
    PRIVATE_WORKER_PROTOCOL_VERSION,
};
use cua_driver_sdk::{CuaDriver, CuaDriverSession, DriverHostOptions};
use serde_json::Value;
use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::sync::Arc;

// 【補足】初期化結果を main スレッドへ 1 回だけ通知するための小さなラッパー（タプル構造体）。
// - ready() が呼ばれれば true を送る（main 側は AppKit のメインループを開始する）。
// - ready() 前にエラー等で関数を抜けると、Drop（Java の try-finally / AutoCloseable に近い、
//   スコープを抜けたときに自動で呼ばれる後処理）で false を送る。これで main 側の recv() が
//   永久に待ち続けることを防ぐ。`take()` で Option を None にするので二重送信はしない。
struct InitializationSignal(Option<std::sync::mpsc::SyncSender<bool>>);

impl InitializationSignal {
    fn ready(&mut self) {
        if let Some(sender) = self.0.take() {
            let _ = sender.send(true);
        }
    }
}

impl Drop for InitializationSignal {
    fn drop(&mut self) {
        if let Some(sender) = self.0.take() {
            let _ = sender.send(false);
        }
    }
}

// 【補足】コマンドライン引数を見て、プライベートワーカーとして起動されたかを判定する。
// 戻り値:
//   - None: 第 1 引数が `__private-worker` ではない（通常の CLI 起動）
//   - Some(generation): `__private-worker --generation <ID>` で、ID が 1〜128 文字の英数字とハイフン
//   - Some(""): ワーカー起動だが引数が不正。空文字は run() 側でエラーにする
//     （通常 CLI として誤って続行しないよう、None とは区別している）
pub fn requested_generation() -> Option<String> {
    let mut args = std::env::args();
    let _executable = args.next();
    if args.next().as_deref() != Some("__private-worker") {
        return None;
    }
    match (args.next().as_deref(), args.next()) {
        (Some("--generation"), Some(generation))
            if generation.len() <= 128
                && !generation.is_empty()
                && generation
                    .chars()
                    .all(|character| character.is_ascii_alphanumeric() || character == '-') =>
        {
            Some(generation)
        }
        _ => Some(String::new()),
    }
}

// 【補足】ワーカーの同期エントリーポイント。main.rs から呼ばれる。
// tokio（Rust の非同期ランタイム。Java の ExecutorService + CompletableFuture に近い）の
// マルチスレッドランタイムを作り、非同期関数 run_async を完了までブロックして実行する。
pub fn run(
    generation: String,
    initialized: Option<std::sync::mpsc::SyncSender<bool>>,
) -> anyhow::Result<()> {
    if generation.is_empty() {
        anyhow::bail!("private worker requires one valid --generation value");
    }
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    runtime.block_on(run_async(generation, initialized))
}

async fn run_async(
    generation: String,
    initialized: Option<std::sync::mpsc::SyncSender<bool>>,
) -> anyhow::Result<()> {
    // 【補足】処理の流れ:
    //   1. 最初の 1 行を "initialize" リクエストとして読み、プロトコル版・request_id=0・世代・操作名を検証
    //   2. 引数（WorkerInitialization）からホストアプリの bundle ID などを取り出し、ドライバーを生成
    //   3. 初期化完了を main スレッドへ通知し、ready 応答（PID・メタデータ付き）を返す
    //   4. 以降は 1 行ずつリクエストを読み handle_request で処理、"shutdown" 応答か stdin の EOF で終了
    //   5. 全セッションを破棄してドライバーを停止
    // 初期化失敗時はエラー応答を 1 行書いて Ok(()) で終わる（親は応答を読んで失敗を知る）。
    let mut initialized = InitializationSignal(initialized);
    let stdin = std::io::stdin();
    let mut lines = stdin.lock().lines();
    let stdout = std::io::stdout();
    let mut writer = stdout.lock();

    let Some(first_line) = lines.next() else {
        return Ok(());
    };
    let first_line = first_line?;
    let initialization_request: ChannelRequest = serde_json::from_str(&first_line)?;
    if initialization_request.protocol_version != PRIVATE_WORKER_PROTOCOL_VERSION
        || initialization_request.request_id != 0
        || initialization_request.generation != generation
        || initialization_request.operation != "initialize"
    {
        write_response(
            &mut writer,
            &ChannelResponse::error(
                initialization_request.request_id,
                &generation,
                "invalid_initialization",
                "private worker initialization identity mismatch",
                ActionCompletion::NotStarted,
            ),
        )?;
        return Ok(());
    }
    let initialization: WorkerInitialization = serde_json::from_value(
        initialization_request
            .arguments
            .ok_or_else(|| anyhow::anyhow!("private worker initialization omitted options"))?,
    )?;
    if initialization.host_bundle_id.trim().is_empty() {
        write_response(
            &mut writer,
            &ChannelResponse::error(
                0,
                &generation,
                "invalid_initialization",
                "private worker host identity is empty",
                ActionCompletion::NotStarted,
            ),
        )?;
        return Ok(());
    }
    // 【補足】ホストアプリ用の設定でドライバーを生成する。
    // host_owns_permission_ux: true は「権限ダイアログ等の UX はホスト側が担う」ことを意味し、
    // ワーカー自身は権限要求の画面を出さない。check_update の MCP ツールもここで登録する。
    let driver = match CuaDriver::try_create_configured_for_host(
        initialization.configured_driver,
        DriverHostOptions {
            cursor: cursor_overlay::CursorConfig::default(),
            host_owns_permission_ux: true,
            host_bundle_id: Some(initialization.host_bundle_id.clone()),
            claude_code_compatibility: false,
            prepare_desktop_environment: true,
            register_host_tools: Some(crate::check_update_tool::register_into),
            authorization_host: None,
            activity_observer: None,
        },
    ) {
        Ok(driver) => driver,
        Err(error) => {
            write_response(
                &mut writer,
                &ChannelResponse::error(
                    0,
                    &generation,
                    "runtime_initialization_failed",
                    error.to_string(),
                    ActionCompletion::NotStarted,
                ),
            )?;
            return Ok(());
        }
    };
    initialized.ready();
    let metadata = driver.metadata().await?;
    write_response(
        &mut writer,
        &ChannelResponse::ok(
            0,
            &generation,
            serde_json::json!({
                "ready": true,
                "pid": std::process::id(),
                "host_bundle_id": initialization.host_bundle_id,
                "metadata": metadata,
            }),
        ),
    )?;

    // 【補足】bind_session で発行したハンドル（UUID 文字列）→ セッションの対応表。
    // Arc は参照カウント付き共有ポインタ（複数箇所から同じオブジェクトを共有するため）。
    let mut sessions: HashMap<String, Arc<CuaDriverSession>> = HashMap::new();
    while let Some(line) = lines.next() {
        let line = match line {
            Ok(line) => line,
            Err(_) => break,
        };
        let request: ChannelRequest = match serde_json::from_str(&line) {
            Ok(request) => request,
            Err(error) => {
                write_response(
                    &mut writer,
                    &ChannelResponse::error(
                        0,
                        &generation,
                        "invalid_request",
                        format!("parse private worker request: {error}"),
                        ActionCompletion::NotStarted,
                    ),
                )?;
                continue;
            }
        };
        if request.protocol_version != PRIVATE_WORKER_PROTOCOL_VERSION
            || request.generation != generation
        {
            write_response(
                &mut writer,
                &ChannelResponse::error(
                    request.request_id,
                    &generation,
                    "generation_mismatch",
                    "private worker request belongs to another runtime generation",
                    ActionCompletion::NotStarted,
                ),
            )?;
            continue;
        }

        // 【補足】応答の result に "shutdown": true が含まれていれば、応答を書いた後にループを抜ける。
        let response = handle_request(&driver, &mut sessions, &generation, request).await;
        let shutdown = response
            .result
            .as_ref()
            .and_then(|value| value.get("shutdown"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        write_response(&mut writer, &response)?;
        if shutdown {
            break;
        }
    }

    sessions.clear();
    driver.shutdown().await?;
    Ok(())
}

// 【補足】1 件のリクエストを operation 名で振り分けて処理する。対応する操作:
//   - "metadata": ドライバーのメタデータ（バージョン等）を返す
//   - "list": 利用可能な MCP ツール一覧を返す
//   - "sessions_list": ホストのセッション一覧を返す
//   - "call": ツールを実行する。session_handle があればそのセッション経由、無ければ
//             信頼済みアダプター経由で直接呼ぶ
//   - "bind_session": 信頼済みセッションを作りハンドルを返す / "close_session": セッションを閉じる
//   - "shutdown": 全セッションを破棄してドライバーを停止
// 失敗は "worker_request_failed" として返す。ActionCompletion::Completed は「操作自体は実行された
// （試みられた）可能性がある」ことを親に伝え、NotStarted と区別して再試行可否の判断に使わせる【推測】。
async fn handle_request(
    driver: &Arc<CuaDriver>,
    sessions: &mut HashMap<String, Arc<CuaDriverSession>>,
    generation: &str,
    request: ChannelRequest,
) -> ChannelResponse {
    let request_id = request.request_id;
    let result: Result<Value, String> = match request.operation.as_str() {
        "metadata" => driver
            .metadata()
            .await
            .and_then(|metadata| {
                serde_json::to_value(metadata).map_err(|error| {
                    cua_driver_sdk::DriverError::Protocol {
                        reason: error.to_string(),
                    }
                })
            })
            .map_err(|error| error.to_string()),
        "list" => driver
            .list_tools_json()
            .await
            .map_err(|error| error.to_string())
            .and_then(|json| serde_json::from_str(&json).map_err(|error| error.to_string())),
        "sessions_list" => driver
            .list_host_sessions_json()
            .await
            .map_err(|error| error.to_string())
            .and_then(|json| serde_json::from_str(&json).map_err(|error| error.to_string())),
        "call" => {
            let name = request.name.as_deref().unwrap_or("");
            let arguments = request
                .arguments
                .unwrap_or_else(|| Value::Object(serde_json::Map::new()));
            let invocation = if let Some(handle) = request.session_handle.as_deref() {
                match sessions.get(handle) {
                    Some(session) => {
                        session
                            .call_tool(name.to_owned(), arguments.to_string())
                            .await
                    }
                    None => {
                        return ChannelResponse::error(
                            request_id,
                            generation,
                            "session_not_bound",
                            "private worker session handle is not live on this channel",
                            ActionCompletion::NotStarted,
                        );
                    }
                }
            } else {
                driver.call_tool_from_trusted_adapter(name, arguments).await
            };
            invocation
                .map_err(|error| error.to_string())
                .and_then(|result| {
                    serde_json::from_str(&result.raw_json).map_err(|error| error.to_string())
                })
        }
        "bind_session" => {
            let options = request
                .arguments
                .ok_or_else(|| "bind_session omitted options".to_owned())
                .and_then(|value| serde_json::from_value(value).map_err(|error| error.to_string()));
            match options {
                Ok(options) => match driver.create_trusted_session(options) {
                    Ok(session) => {
                        let handle = uuid::Uuid::new_v4().to_string();
                        sessions.insert(handle.clone(), session);
                        Ok(serde_json::json!({"session_handle": handle}))
                    }
                    Err(error) => Err(error.to_string()),
                },
                Err(error) => Err(error),
            }
        }
        "close_session" => {
            let Some(handle) = request.session_handle.as_deref() else {
                return ChannelResponse::error(
                    request_id,
                    generation,
                    "invalid_request",
                    "close_session omitted session_handle",
                    ActionCompletion::NotStarted,
                );
            };
            if let Some(session) = sessions.remove(handle) {
                session.close();
            }
            Ok(serde_json::json!({"closed": true}))
        }
        "shutdown" => {
            sessions.clear();
            match driver.shutdown().await {
                Ok(()) => Ok(serde_json::json!({"shutdown": true})),
                Err(error) => Err(error.to_string()),
            }
        }
        other => Err(format!("unknown private worker operation: {other}")),
    };

    match result {
        Ok(value) => ChannelResponse::ok(request_id, generation, value),
        Err(error) => ChannelResponse::error(
            request_id,
            generation,
            "worker_request_failed",
            error,
            ActionCompletion::Completed,
        ),
    }
}

// 【補足】応答を JSON 1 行 + 改行で書き、すぐ flush する。flush しないとバッファに残り、
// 親プロセスが応答待ちのまま止まってしまう。
fn write_response(writer: &mut impl Write, response: &ChannelResponse) -> anyhow::Result<()> {
    serde_json::to_writer(&mut *writer, response)?;
    writer.write_all(b"\n")?;
    writer.flush()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::requested_generation;

    // 【補足】テストランナーの通常起動（`__private-worker` 引数なし）ではワーカー扱いされないことを確認する。
    // 誤判定すると通常の CLI 起動がワーカーモードに入ってしまうため。
    #[test]
    fn ordinary_process_is_not_a_private_worker() {
        assert!(requested_generation().is_none());
    }
}
