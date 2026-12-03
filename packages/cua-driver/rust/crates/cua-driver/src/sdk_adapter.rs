//! Transport-facing adapter over the public Cua Driver SDK contract.
//!
//! The daemon, MCP transports, and finite CLI inspection commands all consume
//! this adapter. Platform registries remain private to `cua-driver-sdk`.
//!
//! 公開の Cua Driver SDK の仕様をトランスポート側から利用するためのアダプター。
//!
//! デーモン、各 MCP トランスポート、実行後に終了する CLI の照会コマンドは、いずれもこの
//! アダプターを使用する。プラットフォーム別レジストリは `cua-driver-sdk` の内部に留める。

// 【補足】このファイルの役割: `cua_driver_sdk::CuaDriver`（実際のツール実行エンジン）を、
// 各トランスポート（Unix ソケットのデーモン = serve.rs、MCP over HTTP = mcp_http.rs、MCP stdio、
// CLI）から共通に使えるようにする薄いラッパー `SdkAdapter`。主な機能:
// - ツール一覧（MCP の tools/list 形式）を起動時に 1 回読み込みキャッシュする
// - ツール呼び出し（invoke_raw）を SDK に渡し、結果 JSON を返す
// - 「どのセッションが終了済みか（tombstone = 墓標）」「キャプチャ範囲（capture scope）」の写しを
//   アダプター内に持ち、serve.rs の旧ソケット経路で終了済みセッションへの呼び出しを早期に拒否する
// - 旧デーモン形式のツール一覧（snake_case キー）への変換
// 「runtime_prefix」は 1 つのドライバーランタイムに属する内部セッション ID の接頭辞
// （例: "__cua_runtime_<scope>:"）。公開ラベル "foo" は内部的には "<prefix>foo" として扱われ、
// 同じプロセスに複数ランタイムがあっても同名セッションが混ざらないようにしている。

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

use cua_driver_core::{server::ToolProvider, CaptureScope};
use cua_driver_sdk::{CuaDriver, CuaDriverSession, TrustedSessionOptions};
use serde_json::{json, Value};

// 【補足】公開セッションラベル単位の状態の写し。
// - scopes: セッションごとのキャプチャ範囲（ウィンドウ単位か自動か等）
// - ended: 終了済みセッション → 墓標番号（marker）。番号を持たせるのは、後で取り消す（rollback）とき
//   「自分が付けた印か」を確認するため（並行で別の終了処理が上書きしていたら取り消さない）
// - next_tombstone: 墓標番号の採番カウンター
#[derive(Default)]
struct PublicSessionState {
    scopes: HashMap<String, CaptureScope>,
    ended: HashMap<String, u64>,
    next_tombstone: u64,
}

impl PublicSessionState {
    // 【補足】終了済みの印を付け、採番した墓標番号を返す。wrapping_add(1).max(1) は
    // オーバーフローしても 0 にならない（0 を使わない）ようにする工夫。
    fn mark_ended(&mut self, session: &str) -> u64 {
        self.next_tombstone = self.next_tombstone.wrapping_add(1).max(1);
        let marker = self.next_tombstone;
        self.ended.insert(session.to_owned(), marker);
        marker
    }

    // 【補足】end_session が失敗したときに印を元に戻す。現在の印が自分の marker と一致する場合だけ、
    // 以前の状態（previous: 以前の印、または印なし）に復元する。
    fn rollback_ended(&mut self, session: &str, marker: u64, previous: Option<u64>) {
        if self.ended.get(session).copied() != Some(marker) {
            return;
        }
        match previous {
            Some(previous) => {
                self.ended.insert(session.to_owned(), previous);
            }
            None => {
                self.ended.remove(session);
            }
        }
    }
}

// 【補足】フィールドの役割:
// - driver: 実際のツール実行を行う SDK のドライバー（Arc = 参照カウント付き共有ポインタ）
// - tools_list: 起動時に読み込んだ MCP 形式のツール一覧のキャッシュ
// - runtime_prefix / runtime_scope: このランタイムの内部セッション ID 接頭辞と、そこから取り出したスコープ名
// - _session_end_hook / _session_revive_hook: コアに登録したフックの登録解除用ハンドル。
//   先頭 `_` は「読まないが保持が必要」という意味。この構造体が破棄（drop）されるとフックも解除される
//   （Java でいうと close() で listener を外すのを自動化したもの）
// - session_lifecycle: start_session / end_session を直列化するための非同期 Mutex
pub struct SdkAdapter {
    driver: Arc<CuaDriver>,
    tools_list: Value,
    // Runtime-adapter-local mirror used only for the legacy socket's early
    // resurrection refusal. Core owns the authoritative runtime-private
    // tombstone; keeping this mirror on the adapter preserves the loud
    // transport error without reintroducing process-global public session IDs.
    // 従来のソケットが終了済みセッションの復活を早い段階で拒否するためにだけ
    // 使う、ランタイムアダプター内の写し。正式な終了記録はコアがランタイムの
    // 内部で所有する。写しをアダプターに置くことで、プロセス全体で共有する
    // 公開セッション ID を再導入せず、トランスポートから明示的にエラーを返せる。
    public_sessions: Arc<Mutex<PublicSessionState>>,
    runtime_prefix: String,
    runtime_scope: String,
    _session_end_hook: cua_driver_core::session::SessionEndHookRegistration,
    _session_revive_hook: cua_driver_core::session::SessionReviveHookRegistration,
    session_lifecycle: tokio::sync::Mutex<()>,
}

impl SdkAdapter {
    // 【補足】アダプターを生成する。手順:
    //   1. ドライバーからツール一覧 JSON を取得し、"tools" 配列があることを検証
    //   2. ランタイム接頭辞 "__cua_runtime_<scope>:" からスコープ名を取り出す（埋め込みランタイム必須）
    //   3. コアに「セッション終了フック」と「セッション復活フック」を登録する。
    //      アイドルタイムアウト等、invoke_raw を経由せずにコア側でセッションが終了・復活した場合も
    //      写し（public_sessions）を同期させるため。自分の接頭辞を持つセッションだけを対象にする。
    // 呼び出し元: serve.rs のデーモン起動処理、proxy.rs（MCP stdio 経路）など。
    pub async fn load(driver: Arc<CuaDriver>) -> anyhow::Result<Arc<Self>> {
        let tools_json = driver
            .list_tools_json()
            .await
            .map_err(|error| anyhow::anyhow!("load SDK tool inventory: {error}"))?;
        let tools_list: Value = serde_json::from_str(&tools_json)
            .map_err(|error| anyhow::anyhow!("parse SDK tool inventory: {error}"))?;
        if !tools_list.get("tools").is_some_and(Value::is_array) {
            anyhow::bail!("SDK tool inventory omitted tools array");
        }
        let runtime_prefix = driver.runtime_scope_prefix().ok_or_else(|| {
            anyhow::anyhow!("SDK adapter requires a directly owned embedded runtime")
        })?;
        let runtime_scope = runtime_prefix
            .strip_prefix("__cua_runtime_")
            .and_then(|value| value.strip_suffix(':'))
            .filter(|value| !value.is_empty())
            .ok_or_else(|| anyhow::anyhow!("SDK adapter received an invalid runtime scope"))?
            .to_owned();
        let public_sessions = Arc::new(Mutex::new(PublicSessionState::default()));
        let hook_sessions = public_sessions.clone();
        let hook_prefix = runtime_prefix.clone();
        let session_end_hook =
            cua_driver_core::session::register_scoped_session_end_hook(move |session| {
                let Some(public) = session.strip_prefix(&hook_prefix) else {
                    return;
                };
                if public.is_empty() || public == "default" {
                    return;
                }
                let mut sessions = hook_sessions.lock().unwrap();
                sessions.scopes.entry(public.to_owned()).or_default();
                sessions.mark_ended(public);
            });
        let revive_sessions = public_sessions.clone();
        let revive_prefix = runtime_prefix.clone();
        let session_revive_hook =
            cua_driver_core::session::register_scoped_session_revive_hook(move |session| {
                if let Some(public) = session.strip_prefix(&revive_prefix) {
                    revive_sessions.lock().unwrap().ended.remove(public);
                }
            });
        Ok(Arc::new(Self {
            driver,
            tools_list,
            public_sessions,
            runtime_prefix,
            runtime_scope,
            _session_end_hook: session_end_hook,
            _session_revive_hook: session_revive_hook,
            session_lifecycle: tokio::sync::Mutex::new(()),
        }))
    }

    pub fn tools_list(&self) -> Value {
        self.tools_list.clone()
    }

    // 【補足】ツール名が既知か。セッション操作系 3 種は一覧に無くても既知扱いにする。
    pub fn is_known_tool(&self, name: &str) -> bool {
        matches!(name, "type_text_chars" | "start_session" | "end_session")
            || self
                .tools_list
                .get("tools")
                .and_then(Value::as_array)
                .is_some_and(|tools| {
                    tools
                        .iter()
                        .any(|tool| tool.get("name").and_then(Value::as_str) == Some(name))
                })
    }

    // 【補足】CLI の照会コマンド向けに、指定ツールの名前・説明・入力スキーマだけを返す。
    pub fn describe(&self, name: &str) -> Option<Value> {
        self.tools_list
            .get("tools")?
            .as_array()?
            .iter()
            .find(|tool| tool.get("name").and_then(Value::as_str) == Some(name))
            .map(|tool| {
                json!({
                    "name": tool.get("name").cloned().unwrap_or(Value::Null),
                    "description": tool.get("description").cloned().unwrap_or(Value::String(String::new())),
                    "input_schema": tool.get("inputSchema").cloned().unwrap_or_else(|| json!({"type": "object"})),
                })
            })
    }

    /// Legacy daemon inventory shape consumed by released socket clients.
    ///
    /// リリース済みのソケットクライアントが読み取る、従来のデーモンの一覧形式。
    pub fn daemon_tools_list(&self) -> Value {
        daemon_tools_list_from(&self.tools_list)
    }

    // 【補足】ツールを実行して結果 JSON（MCP の CallToolResult 形式）を返す中心メソッド。手順:
    //   1. start_session / end_session なら session_lifecycle をロックし、同時実行による状態の食い違いを防ぐ
    //   2. 引数の "session"（公開ラベル）または "_session_id"（トランスポート発行 ID）から写しのキーを決める
    //   3. end_session なら SDK 呼び出しの前に終了済みの印を付ける（下の英語コメント参照）
    //   4. SDK でツールを実行。呼び出し失敗・JSON 不正・isError=true のときは 3 の印を取り消す
    //   5. 成功時: start_session なら終了済みの印を外し、結果の capture_scope を写しに記録する
    // `?` 演算子はエラーなら即座に呼び出し元へ Err を返す（Java の throws の伝播に近い）。
    pub async fn invoke_raw(&self, name: &str, arguments: Value) -> Result<Value, String> {
        let _lifecycle = if matches!(name, "start_session" | "end_session") {
            Some(self.session_lifecycle.lock().await)
        } else {
            None
        };
        let public_session = arguments
            .get("session")
            .and_then(Value::as_str)
            .filter(|session| !session.is_empty() && *session != "default")
            .map(str::to_owned);
        // The socket adapter's compatibility tombstone is keyed by the value
        // its early guard sees. Explicit sessions use their public label;
        // unnamed sessions use the transport-minted lifecycle id. Tracking
        // both shapes lets an explicit start_session revive either episode.
        // ソケットアダプターの互換用終了記録には、初期の判定が参照する値をキーに
        // する。明示的に指定したセッションでは公開ラベル、無名のセッションでは
        // トランスポートが発行したライフサイクル ID を使う。両方の形式を記録する
        // ことで、明示的な start_session によりどちらのセッションも再開できる。
        let mirror_session = public_session.clone().or_else(|| {
            arguments
                .get("_session_id")
                .and_then(Value::as_str)
                .filter(|session| !session.is_empty() && *session != "default")
                .map(str::to_owned)
        });
        let ending_session = (name == "end_session")
            .then_some(mirror_session.as_deref())
            .flatten();
        if let Some(session) = &mirror_session {
            self.public_sessions
                .lock()
                .unwrap()
                .scopes
                .entry(session.clone())
                .or_default();
        }
        let ending_tombstone = ending_session.map(|session| {
            // Mark before dispatch so a concurrently arriving legacy socket
            // call cannot slip through after teardown has begun.
            // 終了処理の開始後に並行して到着した旧ソケットからの
            // 呼び出しが判定をすり抜けないよう、配送前に印を付ける。
            let mut sessions = self.public_sessions.lock().unwrap();
            let previous = sessions.ended.get(session).copied();
            let marker = sessions.mark_ended(session);
            (session, marker, previous)
        });

        let result = self
            .driver
            .call_tool_from_trusted_adapter(name, arguments)
            .await
            .map_err(|error| {
                if let Some((session, marker, previous)) = ending_tombstone {
                    self.public_sessions
                        .lock()
                        .unwrap()
                        .rollback_ended(session, marker, previous);
                }
                error.to_string()
            })?;
        let value: Value = serde_json::from_str(&result.raw_json).map_err(|error| {
            if let Some((session, marker, previous)) = ending_tombstone {
                self.public_sessions
                    .lock()
                    .unwrap()
                    .rollback_ended(session, marker, previous);
            }
            format!("{name} returned invalid SDK result JSON: {error}")
        })?;
        let failed = value.get("isError").and_then(Value::as_bool) == Some(true);
        if failed {
            if let Some((session, marker, previous)) = ending_tombstone {
                self.public_sessions
                    .lock()
                    .unwrap()
                    .rollback_ended(session, marker, previous);
            }
        } else if let Some(session) = mirror_session.as_deref() {
            let capture_scope = value
                .pointer("/structuredContent/capture_scope")
                .cloned()
                .and_then(|scope| serde_json::from_value(scope).ok());
            let mut sessions = self.public_sessions.lock().unwrap();
            if name == "start_session" {
                sessions.ended.remove(session);
            }
            if let Some(capture_scope) = capture_scope {
                sessions.scopes.insert(session.to_owned(), capture_scope);
            }
        }
        Ok(value)
    }

    // 【補足】serve.rs の旧ソケット経路が、ツール実行前に「終了済みセッションへの呼び出しか」を
    // 判定するために呼ぶ。終了の印があっても、コアが「次回呼び出しで再作成する」状態
    // （アイドル退避された暗黙セッション等）なら拒否しない（false を返す）。
    pub fn is_session_ended(&self, session: &str) -> bool {
        if !self
            .public_sessions
            .lock()
            .unwrap()
            .ended
            .contains_key(session)
        {
            return false;
        }
        let internal = format!("{}{session}", self.runtime_prefix);
        !cua_driver_core::session::recreates_on_next_call(&internal, &internal)
    }

    pub fn mark_all_sessions_ended(&self) {
        let mut sessions = self.public_sessions.lock().unwrap();
        let known = sessions.scopes.keys().cloned().collect::<Vec<_>>();
        for session in known {
            sessions.mark_ended(&session);
        }
    }

    // 【補足】このランタイムの全セッションを強制的に失効させ、失効数を返す。serve.rs のデーモン要求から呼ばれる。
    // 先にランタイムスコープを一時停止して新しいセッション作成を止めてから失効させる。
    pub async fn revoke_all_sessions(&self) -> usize {
        let _lifecycle = self.session_lifecycle.lock().await;
        cua_driver_core::session::suspend_runtime_scope(&self.runtime_scope);
        let count = cua_driver_core::session::revoke_sessions_with_prefix(&self.runtime_prefix);
        self.mark_all_sessions_ended();
        count
    }

    // 【補足】ツール呼び出しの開始をコアのセッション管理に通知し、呼び出しコンテキストを得る。
    // 公開セッション名があれば写しの状態（終了済みか・キャプチャ範囲）も渡す。
    // serve.rs と mcp_http.rs から呼ばれる。
    pub fn begin_tool_call(
        &self,
        name: &str,
        arguments: &Value,
        transport: cua_driver_core::session::SessionTransport,
        client_kind: cua_driver_core::session::SessionClientKind,
    ) -> Option<cua_driver_core::session::SessionToolContext> {
        let observed_state = arguments
            .get("session")
            .and_then(Value::as_str)
            .filter(|session| !session.is_empty() && *session != "default")
            .map(|session| self.public_session_observation_state(session));
        cua_driver_core::session::begin_tool_call_with_state(
            name,
            arguments,
            self.is_known_tool(name),
            transport,
            client_kind,
            observed_state,
        )
    }

    fn public_session_observation_state(
        &self,
        session: &str,
    ) -> cua_driver_core::session::SessionObservationState {
        let sessions = self.public_sessions.lock().unwrap();
        cua_driver_core::session::SessionObservationState {
            ended: sessions.ended.contains_key(session),
            capture_scope: sessions.scopes.get(session).copied().unwrap_or_default(),
        }
    }

    pub async fn end_session(&self, session: &str) -> Result<(), String> {
        self.invoke_raw("end_session", json!({"session": session}))
            .await
            .map(|_| ())
    }

    // 【補足】接続（トランスポートセッション）が切れたときに、その接続が所有していたセッションを
    // まとめて終了させる（理由は ProcessExit 扱い）。終了させた数を返す。
    pub fn end_transport_sessions(&self, transport_session: &str) -> usize {
        let owner = format!("{}{}", self.runtime_prefix, transport_session);
        cua_driver_core::session::end_sessions_for_owner(
            &owner,
            cua_driver_core::session::SessionEndReason::ProcessExit,
        )
    }

    // 【補足】運用者向けのセッション一覧 JSON を作る（serve.rs のセッション一覧要求から呼ばれる）。
    // owner_short_id は所有トランスポート ID の英数字の末尾 8 文字（ID 全体を出さないための短縮表示）。
    // enum を文字列に変換して、状態・経過秒数・カーソル表示/録画中かなどを返す。
    pub fn operator_sessions_json(&self) -> Value {
        let sessions = cua_driver_core::session::list_session_snapshots_with_prefix(
            &self.runtime_prefix,
            cua_driver_core::session::DEFAULT_SESSION_IDLE_TTL,
        )
        .into_iter()
        .map(|session| {
            let owner_short_id = session
                .owner_transport
                .chars()
                .filter(|ch| ch.is_ascii_alphanumeric())
                .rev()
                .take(8)
                .collect::<String>()
                .chars()
                .rev()
                .collect::<String>();
            let transport = match session.transport {
                cua_driver_core::session::SessionTransport::Cli => "cli",
                cua_driver_core::session::SessionTransport::Daemon => "daemon",
                cua_driver_core::session::SessionTransport::McpStdio => "mcp_stdio",
                cua_driver_core::session::SessionTransport::McpHttp => "mcp_http",
            };
            let client_kind = match session.client_kind {
                cua_driver_core::session::SessionClientKind::Cli => "cli",
                cua_driver_core::session::SessionClientKind::Direct => "direct",
                cua_driver_core::session::SessionClientKind::Mcp => "mcp",
                cua_driver_core::session::SessionClientKind::PythonSdk => "python_sdk",
                cua_driver_core::session::SessionClientKind::TypescriptSdk => "typescript_sdk",
            };
            json!({
                "session": session.public_label.as_deref().and_then(cursor_overlay::sanitize_session_label),
                "implicit": session.implicit,
                "state": if session.ending { "ending" } else { "active" },
                "client_kind": client_kind,
                "transport": transport,
                "owner_short_id": owner_short_id,
                "cursor_visible": cua_driver_core::session::cursor_visible(&session.runtime_id),
                "recording_active": cua_driver_core::session::recording_active(&session.runtime_id),
                "started_seconds_ago": session.started_for.as_secs(),
                "idle_seconds": session.idle.as_secs(),
                "expires_in_seconds": session.expires_in.as_secs(),
            })
        })
        .collect::<Vec<_>>();
        let count = sessions.len();
        json!({
            "sessions": sessions,
            "count": count,
        })
    }

    pub fn create_trusted_session_for_transport(
        &self,
        options: TrustedSessionOptions,
        transport_session: &str,
    ) -> Result<Arc<CuaDriverSession>, String> {
        self.driver
            .create_trusted_session_for_transport(options, transport_session)
            .map_err(|error| error.to_string())
    }

    pub async fn shutdown(&self) -> Result<(), String> {
        self.driver
            .shutdown()
            .await
            .map_err(|error| error.to_string())
    }
}

// 【補足】MCP 形式（camelCase、annotations 内のヒント）のツール一覧を、旧デーモン形式
// （snake_case、read_only / destructive などをトップレベルに展開）に変換する。
// 例: {"inputSchema":..., "annotations":{"readOnlyHint":true}} → {"input_schema":..., "read_only":true}
// 値が無い項目は false / 空配列 / null を既定値にする。outputSchema は存在する場合だけ追加する。
fn daemon_tools_list_from(tools_list: &Value) -> Value {
    let tools = tools_list
            .get("tools")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .map(|tool| {
                let annotations = tool.get("annotations").unwrap_or(&Value::Null);
                let mut daemon_tool = json!({
                    "name": tool.get("name").cloned().unwrap_or(Value::Null),
                    "description": tool.get("description").cloned().unwrap_or(Value::String(String::new())),
                    "input_schema": tool.get("inputSchema").cloned().unwrap_or_else(|| json!({"type": "object"})),
                    "read_only": annotations.get("readOnlyHint").cloned().unwrap_or(Value::Bool(false)),
                    "destructive": annotations.get("destructiveHint").cloned().unwrap_or(Value::Bool(false)),
                    "idempotent": annotations.get("idempotentHint").cloned().unwrap_or(Value::Bool(false)),
                    "open_world": annotations.get("openWorldHint").cloned().unwrap_or(Value::Bool(false)),
                    "capabilities": tool.get("capabilities").cloned().unwrap_or_else(|| json!([])),
                    "risk": tool.get("risk").cloned().unwrap_or(Value::Null),
                });
                if let Some(output_schema) = tool.get("outputSchema") {
                    daemon_tool
                        .as_object_mut()
                        .expect("daemon tool entry is an object")
                        .insert("output_schema".into(), output_schema.clone());
                }
                daemon_tool
            })
            .collect::<Vec<_>>();
    json!({
        "tools": tools,
        "capability_version": tools_list.get("capability_version").cloned().unwrap_or(Value::Null),
        "schema_version": tools_list.get("schema_version").cloned().unwrap_or(Value::Null),
        "enforcement_adapters": tools_list.get("enforcement_adapters").cloned().unwrap_or_else(|| json!([])),
        "tool_observation_owner": "daemon",
    })
}

// 【補足】コアの MCP サーバー（cua_driver_core::server）が要求するインターフェース ToolProvider の実装。
// Rust のトレイトは Java の interface に相当。`async_trait` はトレイト内で async fn を使うためのマクロ。
#[async_trait::async_trait]
impl ToolProvider for SdkAdapter {
    fn tools_list(&self) -> Value {
        self.tools_list()
    }

    async fn invoke_tool(&self, name: &str, arguments: Value) -> Result<Value, String> {
        self.invoke_raw(name, arguments).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】テスト用ドライバー。カーソル表示・デスクトップ準備を無効にし、画面に影響を与えずに
    // セッション管理のロジックだけを検証できるようにしている。
    fn host_driver() -> Arc<cua_driver_sdk::CuaDriver> {
        cua_driver_sdk::CuaDriver::create_for_host(cua_driver_sdk::DriverHostOptions {
            cursor: cursor_overlay::CursorConfig {
                enabled: false,
                ..cursor_overlay::CursorConfig::default()
            },
            host_owns_permission_ux: false,
            host_bundle_id: None,
            claude_code_compatibility: false,
            prepare_desktop_environment: false,
            register_host_tools: None,
            authorization_host: None,
            activity_observer: None,
        })
    }

    // 【補足】旧デーモン形式の一覧が MCP 形式から正しく変換されること（キー名の変換、
    // outputSchema・annotations・enforcement_adapters の引き継ぎ）を確認する。
    // リリース済みソケットクライアントとの互換性を守るため。
    #[test]
    fn daemon_shape_is_derived_from_canonical_mcp_inventory() {
        let tools_list = json!({
            "tools": [{
                "name": "probe",
                "description": "Probe.",
                "inputSchema": {"type": "object"},
                "annotations": {
                    "readOnlyHint": true,
                    "destructiveHint": false,
                    "idempotentHint": true,
                    "openWorldHint": false
                },
                "capabilities": ["probe.read"],
                "risk": {"level": "low"},
                "outputSchema": {
                    "type": "object",
                    "required": ["value"],
                    "properties": {"value": {"type": "string"}}
                }
            }],
            "capability_version": "1",
            "schema_version": "1",
            "enforcement_adapters": [{
                "id": "browser_prepare.existing_profile",
                "state": "active"
            }]
        });
        let daemon = daemon_tools_list_from(&tools_list);
        assert_eq!(daemon["tools"][0]["input_schema"]["type"], "object");
        assert_eq!(
            daemon["tools"][0]["output_schema"]["required"],
            json!(["value"])
        );
        assert_eq!(daemon["tools"][0]["read_only"], true);
        assert_eq!(
            daemon["enforcement_adapters"][0]["id"],
            "browser_prepare.existing_profile"
        );
        assert_eq!(daemon["tool_observation_owner"], "daemon");
    }

    // 【補足】名前付きセッションで、開始時に capture_scope が記録され、終了で印が付き、
    // 再度 start_session すると印が外れる（復活）ことを確認する。
    // test_runtime_lock は、コアのグローバルなセッション状態を共有するテスト同士を直列化するためのロック。
    #[tokio::test]
    async fn public_observation_mirror_tracks_scope_end_and_revival() {
        let _runtime_guard = crate::test_runtime_lock().lock().await;
        let sdk = SdkAdapter::load(host_driver()).await.expect("SDK adapter");
        let session = "adapter-observation-scope";

        let started = sdk
            .invoke_raw(
                "start_session",
                json!({"session": session, "capture_scope": "window"}),
            )
            .await
            .expect("start session");
        assert_ne!(started["isError"], true);
        assert_eq!(
            sdk.public_session_observation_state(session),
            cua_driver_core::session::SessionObservationState {
                ended: false,
                capture_scope: CaptureScope::Window,
            }
        );

        sdk.end_session(session).await.expect("end session");
        assert!(sdk.public_session_observation_state(session).ended);

        sdk.invoke_raw(
            "start_session",
            json!({"session": session, "capture_scope": "window"}),
        )
        .await
        .expect("revive session");
        assert!(!sdk.public_session_observation_state(session).ended);

        sdk.shutdown().await.expect("shutdown");
    }

    // 【補足】名前の無い（暗黙の）セッションでも、"_session_id" をキーに終了・復活が写しに反映されることを確認する。
    #[tokio::test]
    async fn public_observation_mirror_revives_an_implicit_transport_session() {
        let _runtime_guard = crate::test_runtime_lock().lock().await;
        let sdk = SdkAdapter::load(host_driver()).await.expect("SDK adapter");
        let transport_session = "adapter-implicit-transport";
        let implicit_args = || {
            json!({
                "_session_id": transport_session,
                "_transport_session_id": transport_session,
            })
        };

        let started = sdk
            .invoke_raw("start_session", implicit_args())
            .await
            .expect("start implicit session");
        assert_ne!(started["isError"], true);

        let ended = sdk
            .invoke_raw("end_session", implicit_args())
            .await
            .expect("end implicit session");
        assert_ne!(ended["isError"], true);
        assert!(sdk.is_session_ended(transport_session));

        let revived = sdk
            .invoke_raw("start_session", implicit_args())
            .await
            .expect("revive implicit session");
        assert_ne!(revived["isError"], true);
        assert_eq!(revived["structuredContent"]["revived"], true);
        assert!(
            !sdk.is_session_ended(transport_session),
            "successful implicit revival must clear the adapter's early tombstone"
        );

        sdk.shutdown().await.expect("shutdown");
    }

    // 【補足】アイドルで退避（evict）された暗黙セッションは、写しでは終了扱いでも is_session_ended は false
    // （コアが次回呼び出しで再作成するため）になり、実際に再作成されると印が外れることを確認する。
    // 一方、明示的に end_session した後は呼び出しが "session_ended" で拒否されることも確認する。
    #[tokio::test]
    async fn idle_implicit_recreation_updates_the_daemon_mirror() {
        let _runtime_guard = crate::test_runtime_lock().lock().await;
        let sdk = SdkAdapter::load(host_driver()).await.expect("SDK adapter");
        let transport = "g08-adapter-idle-transport";
        let args = || json!({"_session_id": transport, "_transport_session_id": transport});
        let first = sdk.invoke_raw("get_config", args()).await.unwrap();
        assert_ne!(first["isError"], true, "{first}");
        let internal = format!("{}{transport}", sdk.runtime_prefix);
        assert_eq!(
            cua_driver_core::session::evict_idle_with_prefix(std::time::Duration::ZERO, &internal),
            [internal]
        );
        assert!(sdk.public_session_observation_state(transport).ended);
        assert!(
            !sdk.is_session_ended(transport),
            "early daemon guard permits core recreation"
        );
        let next = sdk.invoke_raw("get_config", args()).await.unwrap();
        assert_ne!(next["isError"], true, "{next}");
        assert!(!sdk.public_session_observation_state(transport).ended);
        let ended = sdk.invoke_raw("end_session", args()).await.unwrap();
        assert_ne!(ended["isError"], true, "{ended}");
        assert!(sdk.is_session_ended(transport));
        let refused = sdk.invoke_raw("get_config", args()).await.unwrap();
        assert_eq!(
            refused["structuredContent"]["refusal"]["code"],
            "session_ended"
        );
        sdk.shutdown().await.unwrap();
    }

    // 【補足】同じプロセスに 2 つのアダプター（ランタイム）があり、同じ公開ラベルのセッションを持つ場合でも、
    // 終了フック・一括失効が自分のランタイムにしか影響しないことを確認する（接頭辞による分離の検証）。
    // 最後に、escalate_session で実効範囲が広がっても記録上の capture_scope（ポリシー）は Auto のままであることも確認する。
    #[tokio::test]
    async fn runtime_owned_end_hook_updates_only_its_adapter() {
        let _runtime_guard = crate::test_runtime_lock().lock().await;
        let first = SdkAdapter::load(host_driver())
            .await
            .expect("first SDK adapter");
        let second = SdkAdapter::load(host_driver())
            .await
            .expect("second SDK adapter");
        let session = "same-public-label";

        for sdk in [&first, &second] {
            sdk.invoke_raw(
                "start_session",
                json!({"session": session, "capture_scope": "auto"}),
            )
            .await
            .expect("start same-label session");
        }

        let evicted = cua_driver_core::session::evict_idle_with_prefix(
            std::time::Duration::ZERO,
            &first.runtime_prefix,
        );
        assert_eq!(evicted, vec![format!("{}{session}", first.runtime_prefix)]);
        assert!(first.public_session_observation_state(session).ended);
        assert!(
            !second.public_session_observation_state(session).ended,
            "a private end hook must not tombstone another runtime's same public label"
        );

        first
            .invoke_raw(
                "start_session",
                json!({"session": session, "capture_scope": "auto"}),
            )
            .await
            .expect("revive first session");
        assert_eq!(first.revoke_all_sessions().await, 1);
        assert!(first.public_session_observation_state(session).ended);
        assert!(
            !second.public_session_observation_state(session).ended,
            "bulk revoke must remain scoped to the owning runtime"
        );

        second
            .invoke_raw(
                "escalate_session",
                json!({"session": session, "reason": "no_window_target"}),
            )
            .await
            .expect("escalate second session");
        assert_eq!(
            second
                .public_session_observation_state(session)
                .capture_scope,
            CaptureScope::Auto,
            "capture policy remains auto while its effective scope escalates"
        );

        first.shutdown().await.expect("shutdown first");
        second.shutdown().await.expect("shutdown second");
    }

    // 【補足】shutdown など invoke_raw 外（out-of-band）で付いた終了の印が、その後失敗した end_session の
    // 取り消し処理（rollback）で誤って消されないことを確認する（marker 照合の意味の検証）。
    #[tokio::test]
    async fn failed_end_preserves_an_existing_out_of_band_tombstone() {
        let _runtime_guard = crate::test_runtime_lock().lock().await;
        let sdk = SdkAdapter::load(host_driver()).await.expect("SDK adapter");
        let session = "failed-end-preserves-tombstone";
        sdk.invoke_raw(
            "start_session",
            json!({"session": session, "capture_scope": "auto"}),
        )
        .await
        .expect("start session");

        sdk.shutdown().await.expect("shutdown");
        assert!(sdk.public_session_observation_state(session).ended);
        assert!(sdk.end_session(session).await.is_err());
        assert!(
            sdk.public_session_observation_state(session).ended,
            "a failed in-band end must not erase an out-of-band tombstone"
        );
    }
}
