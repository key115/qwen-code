//! MCP JSON-RPC 2.0 protocol types.
//!
//! MCP の JSON-RPC 2.0 プロトコル型。

// 【補足】このファイルの役割:
// - cua-driver（PC の GUI をエージェントに操作させる MCP サーバー）が、MCP クライアント
//   （Qwen Code などのエージェント）とやり取りする JSON-RPC 2.0 メッセージの型を定義する。
// - Request（受信）/ Response（送信）/ ToolResult（tools/call の結果）/ Content（結果内の
//   テキスト・画像）と、initialize 応答に載せるエージェント向け説明文（instructions）を持つ。
// - 主な利用元: cua-driver-core/src/server.rs（stdio のディスパッチ処理 handle_request など）、
//   cua-driver/src/mcp_http.rs（HTTP 経由の MCP）。
// - MCP_MODEL_PAYLOAD_FILTER=1 のときは model_payload.rs のフィルターで、送受信テキストの
//   特定語を符号化/復号する（*_with_filter 系の関数）。
// - serde は Java の Jackson に相当する（Serialize/Deserialize の derive で JSON と相互変換）。

use serde::{Deserialize, Serialize};
use serde_json::Value;

// ── Request ──────────────────────────────────────────────────────────────────
// ── ここから要求（Request）関連の型 ──

/// An incoming JSON-RPC 2.0 request or notification.
///
/// 受信した JSON-RPC 2.0 の要求または通知。
#[derive(Debug, Deserialize)]
pub struct Request {
    #[allow(dead_code)]
    pub jsonrpc: String,
    /// Absent on notifications.
    ///
    /// 通知では指定しない。
    pub id: Option<Value>,
    pub method: String,
    pub params: Option<Value>,
}

impl Request {
    // 【補足】JSON-RPC では id の無いメッセージが「通知（notification）」で、応答を返してはならない。
    pub fn is_notification(&self) -> bool {
        self.id.is_none()
    }

    // 【補足】`tools/call` 要求の params から、ツール名と引数（ToolCall）を取り出す。
    // server.rs のディスパッチ処理から呼ばれる。フィルターの有無は環境変数で決まる。
    pub fn tool_call(&self) -> anyhow::Result<ToolCall> {
        self.tool_call_with_filter(crate::model_payload::is_enabled())
    }

    // 【補足】実処理。テストからフィルターの有無を直接指定できるよう分けてある。
    // 1. params が無ければエラー、params.name（文字列）が無ければエラー。
    // 2. params.arguments が無ければ空オブジェクト `{}` を引数とする。
    // 3. フィルター有効時は、モデルが符号化トークンのまま送ってきた名前・引数を元の語に復号する。
    // `?` 演算子は「Err なら即 return」する Rust の構文（Java の throws 伝搬に近い）。
    fn tool_call_with_filter(&self, filter_enabled: bool) -> anyhow::Result<ToolCall> {
        let params = self
            .params
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("missing params"))?;
        let name = params
            .get("name")
            .and_then(|v| v.as_str())
            .ok_or_else(|| anyhow::anyhow!("missing tool name"))?
            .to_owned();
        let mut args = params
            .get("arguments")
            .cloned()
            .unwrap_or(Value::Object(Default::default()));
        let name = if filter_enabled {
            crate::model_payload::decode_value(&mut args).map_err(anyhow::Error::msg)?;
            crate::model_payload::decode_text(&name).into_owned()
        } else {
            name
        };
        Ok(ToolCall { name, args })
    }

    /// Extract the small, declared subset of MCP initialize metadata that a
    /// transport observer may use. The complete initialize payload is never
    /// retained or forwarded: arbitrary `_meta`, capability payloads, and
    /// client-defined extension values are deliberately ignored.
    ///
    /// 通信の観測側に渡してよい、宣言済みの MCP 初期化
    /// メタデータだけを抽出する。初期化ペイロード全体は
    /// 保持も転送もせず、任意の `_meta`、機能のペイロード、
    /// クライアント独自の拡張値は意図的に無視する。
    ///
    /// 【補足】initialize 以外のメソッドなら None。抽出するのは次だけ:
    /// protocolVersion、clientInfo.name/version、capabilities の各キーの有無、
    /// `_meta["ai.cua/agent-context"]` の provider/model/agent_name/agent_version。
    /// 文字列はすべて bounded_metadata_value() で整形・長さ制限する。
    /// 呼び出し元: cua-driver/src/mcp_http.rs、および server.rs のセッション開始通知
    /// （テレメトリ用のオブザーバーへ渡る）。プロンプト等の機微情報を漏らさないための限定抽出。
    /// `and_then` の連鎖は Java の `Optional.flatMap` 連鎖と同じ考え方。
    pub fn initialize_metadata(&self) -> Option<InitializeMetadata> {
        if self.method != "initialize" {
            return None;
        }

        let params = self.params.as_ref();
        let protocol_version = params
            .and_then(|p| p.get("protocolVersion"))
            .and_then(Value::as_str)
            .and_then(bounded_metadata_value);
        let client_info = params.and_then(|p| p.get("clientInfo"));
        let client_name = client_info
            .and_then(|v| v.get("name"))
            .and_then(Value::as_str)
            .and_then(bounded_metadata_value);
        let client_version = client_info
            .and_then(|v| v.get("version"))
            .and_then(Value::as_str)
            .and_then(bounded_metadata_value);

        let capabilities = params.and_then(|p| p.get("capabilities"));
        let capability_flags = ClientCapabilityFlags {
            tools: capability_declared(capabilities, "tools"),
            roots: capability_declared(capabilities, "roots"),
            sampling: capability_declared(capabilities, "sampling"),
            experimental: capability_declared(capabilities, "experimental"),
            elicitation_form: nested_capability_declared(capabilities, "elicitation", "form"),
            elicitation_url: nested_capability_declared(capabilities, "elicitation", "url"),
        };

        let reported_agent_context = params
            .and_then(|p| p.get("_meta"))
            .and_then(|m| m.get("ai.cua/agent-context"))
            .filter(|v| v.is_object())
            .map(|ctx| ReportedAgentContext {
                provider: ctx
                    .get("provider")
                    .and_then(Value::as_str)
                    .and_then(bounded_metadata_value),
                model: ctx
                    .get("model")
                    .and_then(Value::as_str)
                    .and_then(bounded_metadata_value),
                agent_name: ctx
                    .get("agent_name")
                    .and_then(Value::as_str)
                    .and_then(bounded_metadata_value),
                agent_version: ctx
                    .get("agent_version")
                    .and_then(Value::as_str)
                    .and_then(bounded_metadata_value),
            })
            .filter(ReportedAgentContext::has_any_value);

        Some(InitializeMetadata {
            protocol_version,
            client_name,
            client_version,
            capability_flags,
            reported_agent_context,
        })
    }
}

/// Declared and bounded metadata from one MCP initialize request.
///
/// Values remain self-reported. A product telemetry layer must normalize them
/// through its own allowlists before emission.
///
/// 一つの MCP 初期化要求から取得した、宣言済みで範囲の限定されたメタデータ。
///
/// 値は自己申告にすぎない。製品のテレメトリ層は、
/// 送信前に独自の許可リストを使って正規化する必要がある。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct InitializeMetadata {
    pub protocol_version: Option<String>,
    pub client_name: Option<String>,
    pub client_version: Option<String>,
    pub capability_flags: ClientCapabilityFlags,
    pub reported_agent_context: Option<ReportedAgentContext>,
}

/// Presence-only capability flags. Capability values themselves are ignored.
///
/// 機能の有無だけを示すフラグ。機能の値自体は無視する。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ClientCapabilityFlags {
    pub tools: bool,
    pub roots: bool,
    pub sampling: bool,
    pub experimental: bool,
    pub elicitation_form: bool,
    pub elicitation_url: bool,
}

/// Values explicitly reported under
/// `initialize.params._meta["ai.cua/agent-context"]`.
///
/// `initialize.params._meta["ai.cua/agent-context"]` に
/// 明示的に報告された値。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ReportedAgentContext {
    pub provider: Option<String>,
    pub model: Option<String>,
    pub agent_name: Option<String>,
    pub agent_version: Option<String>,
}

impl ReportedAgentContext {
    fn has_any_value(&self) -> bool {
        self.provider.is_some()
            || self.model.is_some()
            || self.agent_name.is_some()
            || self.agent_version.is_some()
    }
}

// 【補足】メタデータ文字列の最大文字数（バイト数ではなく Unicode 文字数）。
const MAX_METADATA_CHARS: usize = 128;

// 【補足】自己申告の文字列を安全な形に整える。
// 前後の空白を除去 → 制御文字（改行など）を除去 → 先頭 128 文字に切り詰め。
// 結果が空なら None（「値なし」として扱う）。
fn bounded_metadata_value(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let value: String = trimmed
        .chars()
        .filter(|c| !c.is_control())
        .take(MAX_METADATA_CHARS)
        .collect();
    (!value.is_empty()).then_some(value)
}

// 【補足】capabilities オブジェクトに name キーが存在するか（値の中身は見ない）。
// nested_capability_declared は `capabilities.parent.child` の存在を見る版。
fn capability_declared(capabilities: Option<&Value>, name: &str) -> bool {
    capabilities
        .and_then(|v| v.as_object())
        .is_some_and(|caps| caps.contains_key(name))
}

fn nested_capability_declared(capabilities: Option<&Value>, parent: &str, child: &str) -> bool {
    capabilities
        .and_then(|v| v.get(parent))
        .and_then(Value::as_object)
        .is_some_and(|value| value.contains_key(child))
}

// 【補足】tools/call 要求から取り出した「呼ぶツール名」と「引数 JSON」。
pub struct ToolCall {
    pub name: String,
    pub args: Value,
}

// ── Response ─────────────────────────────────────────────────────────────────
// ── ここから応答（Response）関連の型 ──

// 【補足】送信する JSON-RPC 応答。`#[serde(flatten)]` により body の中身
// （result または error）が同じ階層に展開され、次の形の JSON になる:
//   {"jsonrpc":"2.0","id":1,"result":{...}}  または  {"jsonrpc":"2.0","id":1,"error":{...}}
// ResponseBody の `#[serde(untagged)]` は「型名のタグを付けずに中身だけ出す」指定。
#[derive(Debug, Serialize)]
pub struct Response {
    pub jsonrpc: &'static str,
    pub id: Value,
    #[serde(flatten)]
    pub body: ResponseBody,
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum ResponseBody {
    Result { result: Value },
    Error { error: RpcError },
}

#[derive(Debug, Serialize)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
}

// 【補足】応答を組み立てるファクトリ関数群。フィルター有効時は、モデルへ返す
// result 内のテキストやエラーメッセージを model_payload で符号化してから詰める。
// parse_error（-32700）/ method_not_found（-32601）は JSON-RPC 2.0 標準のエラーコード。
impl Response {
    pub fn ok(id: Value, result: Value) -> Self {
        Self::ok_with_filter(id, result, crate::model_payload::is_enabled())
    }

    fn ok_with_filter(id: Value, mut result: Value, filter_enabled: bool) -> Self {
        if filter_enabled {
            crate::model_payload::encode_value(&mut result);
        }
        Self {
            jsonrpc: "2.0",
            id,
            body: ResponseBody::Result { result },
        }
    }

    pub fn error(id: Value, code: i64, message: impl Into<String>) -> Self {
        Self::error_with_filter(id, code, message, crate::model_payload::is_enabled())
    }

    fn error_with_filter(
        id: Value,
        code: i64,
        message: impl Into<String>,
        filter_enabled: bool,
    ) -> Self {
        let message = message.into();
        let message = if filter_enabled {
            crate::model_payload::encode_text(&message).into_owned()
        } else {
            message
        };
        Self {
            jsonrpc: "2.0",
            id,
            body: ResponseBody::Error {
                error: RpcError { code, message },
            },
        }
    }

    pub fn parse_error() -> Self {
        Self::error(Value::Null, -32700, "Parse error")
    }

    pub fn method_not_found(id: Value, method: &str) -> Self {
        Self::error(id, -32601, format!("Unknown method: {method}"))
    }
}

// ── Tool result content ───────────────────────────────────────────────────────
// ── ツール結果の内容 ──

/// A single item in the `content` array of a `tools/call` result.
///
/// `tools/call` の結果の `content` 配列に含まれる 1 項目。
///
/// 【補足】Rust の enum はバリアントごとに別のフィールドを持てる（Java の sealed interface +
/// record 群に近い）。`#[serde(tag = "type", rename_all = "lowercase")]` により
/// `{"type":"text","text":...}` / `{"type":"image","data":...,"mimeType":...}` の形で出力される。
#[derive(Debug, Serialize, Clone)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Content {
    Text {
        text: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        annotations: Option<Value>,
    },
    Image {
        data: String, // base64-encoded PNG
        // Base64 でエンコードした PNG。
        #[serde(rename = "mimeType")]
        mime_type: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        annotations: Option<Value>,
    },
}

impl Content {
    pub fn text(text: impl Into<String>) -> Self {
        Content::Text {
            text: text.into(),
            annotations: None,
        }
    }

    pub fn image_png(data_base64: String) -> Self {
        Content::Image {
            data: data_base64,
            mime_type: "image/png".into(),
            annotations: None,
        }
    }

    pub fn image_jpeg(data_base64: String) -> Self {
        Content::Image {
            data: data_base64,
            mime_type: "image/jpeg".into(),
            annotations: None,
        }
    }
}

/// The value placed in `result` for a `tools/call` response.
///
/// `tools/call` の応答の `result` に格納する値。
#[derive(Debug, Serialize, Default)]
pub struct ToolResult {
    pub content: Vec<Content>,
    #[serde(rename = "isError", skip_serializing_if = "Option::is_none")]
    pub is_error: Option<bool>,
    #[serde(rename = "structuredContent", skip_serializing_if = "Option::is_none")]
    pub structured_content: Option<Value>,
    /// Rich actuator facts retained inside the daemon. This is deliberately
    /// skipped by serde so the nonbreaking truth-layer migration cannot alter
    /// the MCP result envelope or its legacy structured payload.
    ///
    /// デーモン内部で保持する、実行機構から得た詳しい事実。
    /// 実行記録の互換性を保った移行が MCP の結果エンベロープや従来の
    /// 構造化ペイロードを変えないよう、serde の処理対象から除外する。
    #[serde(skip)]
    pub action_record: Option<crate::action_record::ActionExecutionRecord>,
}

impl ToolResult {
    // 【補足】Computer Use 系ツールの失敗結果を作る。sent は「入力（クリック等）を既に
    // アプリへ送ってしまったか」。送信済みなら、操作が効いている可能性があるので
    // 「再試行の前に状態を観測せよ」、未送信なら「再観測して現在の対象を使え」と
    // エージェントへ次の行動（next）を示す。テキストと structuredContent の両方に同じ情報を載せる。
    pub fn computer_use_error(code: &str, reason: impl Into<String>, sent: bool) -> Self {
        let reason = reason.into();
        let next = if sent {
            "Observe the app state before deciding whether to retry."
        } else {
            "Observe the app again and use its current target."
        };
        Self::error(format!("{code}: {reason} {next}")).with_structured(serde_json::json!({
            "code":code,"reason":reason,"sent":sent,"next":next,
        }))
    }

    pub fn text(msg: impl Into<String>) -> Self {
        Self {
            content: vec![Content::text(msg)],
            ..Default::default()
        }
    }

    pub fn error(msg: impl Into<String>) -> Self {
        Self {
            content: vec![Content::text(msg)],
            is_error: Some(true),
            ..Default::default()
        }
    }

    // 【補足】with_* はビルダー風メソッド。self を値で受け取り、変更して返す
    // （`ToolResult::text("..").with_structured(..)` のように連結して使う）。
    pub fn with_structured(mut self, v: Value) -> Self {
        self.structured_content = Some(v);
        self
    }

    pub fn with_action_record(
        mut self,
        record: crate::action_record::ActionExecutionRecord,
    ) -> Self {
        self.action_record = Some(record);
        self
    }
}

// ── Initialize result ─────────────────────────────────────────────────────────
// ── ここから初期化結果（initialize の応答）──

// 【補足】MCP の initialize 要求への応答本体。server.rs の "initialize" 分岐から呼ばれる。
// 対応プロトコル版、提供機能（tools のみ）、サーバー名と版（Cargo のパッケージ版を
// コンパイル時に埋め込む `env!`）、そしてエージェント向け説明文を返す。
pub fn initialize_result() -> Value {
    serde_json::json!({
        "protocolVersion": "2025-06-18",
        "capabilities": { "tools": {} },
        "serverInfo": { "name": "cua-driver", "version": env!("CARGO_PKG_VERSION") },
        "instructions": agent_instructions()
    })
}

/// MCP `instructions` (`InitializeResult.instructions`) sent to every
/// connecting client. The spec frames this as a "hint... MAY be added
/// to the system prompt" — eager, every-turn cost. We keep it under
/// the community-recommended ~200-word ceiling and host the long-form
/// workflow in `Skills/cua-driver/SKILL.md`.
///
/// Templated per-host: the accessibility-tree provider name (AX on
/// macOS, UIA on Windows, AT-SPI on Linux) is injected so a connecting
/// agent only sees the path that applies, not all three. Same pattern
/// Goose uses in its `ComputerController` extension and Open
/// Interpreter uses for its system message.
///
/// 接続する各クライアントに送る MCP の `instructions`
/// （`InitializeResult.instructions`）。仕様ではシステムプロンプトに
/// 追加してもよいヒントとされており、毎ターンその分のコストが
/// かかる。コミュニティが目安とする約 200 語の上限内に収め、
/// 詳しい手順は `Skills/cua-driver/SKILL.md` に置く。
///
/// ホストごとのテンプレートに、アクセシビリティツリーの
/// プロバイダー名（macOS は AX、Windows は UIA、Linux は AT-SPI）を
/// 埋め込む。接続したエージェントには自分に該当する経路だけ
/// が見える。Goose の `ComputerController` 拡張と Open
/// Interpreter のシステムメッセージも同じ方式を使う。
///
/// 【補足】環境変数 CUA_DRIVER_EXTRA_TOOLS=1 のときは、追加のネイティブツール群
/// （element_index / get_window_state / verify_state 等）向けの旧来の説明文、
/// それ以外は app 単位の簡潔な Computer Use 向け説明文を返す。
/// どちらも下のテストで「200 語以内」が保証されている。
fn agent_instructions() -> String {
    if std::env::var("CUA_DRIVER_EXTRA_TOOLS").as_deref() == Ok("1") {
        legacy_agent_instructions()
    } else {
        computer_use_instructions()
    }
}

// 【補足】既定の説明文。`cfg!(target_os = ...)` はコンパイル対象 OS で決まる定数で、
// OS ごとに冒頭の 1 文（アプリの指定方法）を差し替える。
// 本文（英語プロンプト）の要旨: GUI 以外の目的は API/CLI/ファイル操作を優先、get_state →
// get_app で状態取得、操作後は必ず再観測（受理応答は UI 変化の証明ではない）、座標は
// スクリーンショットのピクセル、desktop スコープの扱い、session ラベルの使い方。
fn computer_use_instructions() -> String {
    let platform = if cfg!(target_os = "macos") {
        "macOS: application names, bundle IDs or absolute application paths."
    } else if cfg!(target_os = "windows") {
        "Windows: exact application names or executable paths."
    } else {
        "Linux: X11 applications only; inherit DISPLAY, XAUTHORITY and the accessibility session bus."
    };
    format!(
        r#"cua-driver Computer Use. {platform}

Prefer client-provided APIs, CLI or filesystem operations for non-GUI outcomes. This server has no shell.

Use `get_state` for inventory, then `get_app(app)` for full AX state. `get_ax_state(app)` returns subsequent diffs; `force_full:true` requests a full tree. Act with `app` and a current short `element` ID. Observe again after actions; an acknowledgement does not prove the UI changed. Never replay uncertain input automatically.

Request `get_screenshot(app)` before point actions. Coordinates are window screenshot pixels, independent of legacy coordinate settings. For explicit desktop tasks, use `get_screenshot(scope:"desktop")`, then desktop input with `scope:"desktop"` and no `app`. Desktop coordinates are latest primary-display screenshot pixels. `key_down/key_up` are desktop-only; release held keys in finally and before app input or ordinary text/chords.

`start_session` is optional. For multi-call work, prefer a short `session` label and repeat it on every call that accepts it. Unnamed calls use the transport's implicit session. Only `start_session` revives an ended name; `end_session` explicitly cleans up."#
    )
}

// 【補足】CUA_DRIVER_EXTRA_TOOLS=1 時の説明文。OS ごとにアクセシビリティツリーの名前と
// 参照すべきスキル文書名を埋め込み、座標系（正規化座標かピクセルか）の説明も切り替える。
// 本文の要旨: 意味的に最も狭い手段から試し、背景での要素操作 → 座標 → 前面操作 → デスクトップ
// の順にフォールバックする。転送が成功しただけで先に進まない。
fn legacy_agent_instructions() -> String {
    let (tree_kind, platform_skill_pointer) = if cfg!(target_os = "macos") {
        (
            "AX (Accessibility)",
            "MACOS.md (no-foreground contract, AXMenuBar navigation, SkyLight click dispatch)",
        )
    } else if cfg!(target_os = "windows") {
        (
            "UIA (UI Automation)",
            "WINDOWS.md (UIA tree, UWP / ApplicationFrameHost hosting, Session 0 isolation)",
        )
    } else {
        (
            "AT-SPI",
            "LINUX.md (X11 support, AT-SPI bus, BETA-level support)",
        )
    };

    let (coordinate_term, coordinate_note) =
        coordinate_terms(crate::coord_norm::default_normalized());

    format!(
        r#"cua-driver: extra native tools. App/scope calls always use screenshot pixels; this guidance applies to raw tools.

For a non-GUI outcome, prefer a client-provided app API/SDK, headless/background interface, CLI, or filesystem operation and read the result back in that semantic domain. This server has no shell.

For an app or window outcome, use the narrowest semantic Cua route first: `set_window_frame` plus `list_windows` readback for geometry, typed browser tools for supported page content, and clipboard tools for clipboard state. Then climb through background `element_index` ({tree_kind}), background {coordinate_term}, foreground delivery, and desktop fallback.{coordinate_note} Never advance on transport success alone.

Workflow per turn:
0. `start_session` is optional. For multi-call work, prefer a short `session` label and repeat it on every call that accepts it. Unnamed calls use the transport's implicit session. Only `start_session` revives an ended name; `end_session` explicitly cleans up.
1. `launch_app`, then `get_window_state(pid, window_id)` to refresh element indices.
2. Act with the fresh index.
3. `verify_state(pid, window_id, expect)` checks bounded postconditions. `unknown` is not success; `include_screenshot:true` lets the multimodal agent judge visual evidence.

If the `cua-driver` skill is loaded, follow SKILL.md plus {platform_skill_pointer}."#
    )
}

// 【補足】座標系の呼び名と補足文を返す。正規化座標が既定なら「0-<scale> normalized
// coordinates」と「左上原点の 0-<scale> グリッドでありピクセルではない」という注記、
// そうでなければ "pixels" と空文字列。戻り値はタプル（Java なら 2 要素の record）。
fn coordinate_terms(normalized: bool) -> (String, String) {
    if normalized {
        let scale = crate::coord_norm::coordinate_scale() as u64;
        (
            format!("0-{scale} normalized coordinates"),
            format!(" Raw desktop coordinates use a top-left 0-{scale} grid, not pixels."),
        )
    } else {
        ("pixels".to_owned(), String::new())
    }
}

// 【補足】model_payload フィルターと protocol の境界のテスト。
// 環境変数に依存しないよう *_with_filter を直接呼び、有効/無効を明示している。
#[cfg(test)]
mod qwen_boundary_tests {
    use super::*;
    use serde_json::json;

    // 【補足】フィルター無効時は result がそのまま（1 バイトも変わらず）出力されることを確認。
    #[test]
    fn payload_filter_is_byte_compatible_when_disabled() {
        let result = json!({
            "content": [{"type": "text", "text": "Open Qwen"}],
            "structuredContent": {"QwenKey": "Alibaba"},
        });
        let response = Response::ok_with_filter(json!(1), result.clone(), false);
        assert_eq!(serde_json::to_value(response).unwrap()["result"], result);
    }

    // 【補足】フィルター有効時:
    // 1. 符号化されたツール名・引数キー・引数値が tool_call で元の語に復号される（往復できる）。
    // 2. 応答のテキストは符号化される一方、画像データ（base64）は変更されない
    //    （バイナリを書き換えると画像が壊れるため）。
    #[test]
    fn payload_filter_preserves_media_and_round_trips_arguments() {
        let encoded_name = crate::model_payload::encode_text("Qwen_tool").into_owned();
        let encoded_key = crate::model_payload::encode_text("AlibabaKey").into_owned();
        let encoded_value = crate::model_payload::encode_text("Qwen value").into_owned();
        let request: Request = serde_json::from_value(json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": encoded_name,
                "arguments": {(encoded_key): encoded_value},
            },
        }))
        .unwrap();
        let call = request.tool_call_with_filter(true).unwrap();
        assert_eq!(call.name, "Qwen_tool");
        assert_eq!(call.args["AlibabaKey"], "Qwen value");

        let response = Response::ok_with_filter(
            json!(2),
            json!({
                "content": [
                    {"type": "text", "text": "Qwen result"},
                    {"type": "image", "data": "QwenBinary", "mimeType": "image/png"},
                ],
            }),
            true,
        );
        let value = serde_json::to_value(response).unwrap();
        assert_ne!(value["result"]["content"][0]["text"], "Qwen result");
        assert_eq!(value["result"]["content"][1]["data"], "QwenBinary");
    }
}

#[cfg(test)]
mod image_mime_type_tests {
    use super::Content;

    /// Surface 7 contract: image parts serialize an explicit `mimeType` field
    /// (not `mime_type`, not `format`) so MCP consumers don't have to sniff
    /// magic bytes off the base64 PNG/JPEG to know what they're holding.
    /// This locks in the JSON shape — any rename or drop breaks here first.
    ///
    /// Surface 7 の契約。画像項目は `mime_type` や `format` では
    /// なく `mimeType` を明示的にシリアライズするため、MCP の
    /// 利用側が Base64 形式の PNG／JPEG の先頭バイトから種類を推測せずに済む。
    /// ここで JSON の形を固定し、名前の変更やフィールドの削除を検出する。
    #[test]
    fn image_png_serializes_with_explicit_mime_type() {
        let c = Content::image_png("ZmFrZQ==".into());
        let v = serde_json::to_value(&c).expect("serialize");
        assert_eq!(v.get("type").and_then(|t| t.as_str()), Some("image"));
        assert_eq!(
            v.get("mimeType").and_then(|t| t.as_str()),
            Some("image/png")
        );
        assert_eq!(v.get("data").and_then(|t| t.as_str()), Some("ZmFrZQ=="));
    }

    // 【補足】JPEG 版でも mimeType が "image/jpeg" になることを確認。
    #[test]
    fn image_jpeg_serializes_with_explicit_mime_type() {
        let c = Content::image_jpeg("ZmFrZQ==".into());
        let v = serde_json::to_value(&c).expect("serialize");
        assert_eq!(v.get("type").and_then(|t| t.as_str()), Some("image"));
        assert_eq!(
            v.get("mimeType").and_then(|t| t.as_str()),
            Some("image/jpeg")
        );
    }

    /// Text parts must not grow a mimeType field — the field belongs to
    /// image parts only. Guards against an accidental serde_json renamer
    /// that emits a shared shape across the enum.
    ///
    /// テキスト項目に mimeType を追加してはならない。このフィールドは
    /// 画像項目だけに属する。serde_json の名前変換により、
    /// 列挙型の全項目が意図せず同じ形で出力される回帰を防ぐ。
    #[test]
    fn text_does_not_carry_mime_type() {
        let c = Content::text("hi");
        let v = serde_json::to_value(&c).expect("serialize");
        assert_eq!(v.get("type").and_then(|t| t.as_str()), Some("text"));
        assert!(
            v.get("mimeType").is_none(),
            "text content must not carry mimeType"
        );
    }
}

#[cfg(test)]
mod action_record_wire_tests {
    use super::ToolResult;
    use crate::action_record::{
        ActionEffect, ActionExecutionRecord, ActionTransport, ActualDelivery, RequestedDelivery,
    };

    // 【補足】action_record（デーモン内部用の実行記録）を付けても付けなくても、
    // MCP へ出力される JSON が完全に同一であることを確認する（#[serde(skip)] の保証）。
    #[test]
    fn internal_action_record_never_changes_mcp_serialization() {
        let legacy = serde_json::json!({
            "path": "cgevent",
            "verified": false,
            "effect": "unverifiable",
        });
        let plain = ToolResult::text("clicked").with_structured(legacy.clone());
        let with_truth = ToolResult::text("clicked")
            .with_structured(legacy)
            .with_action_record(
                ActionExecutionRecord::builder(
                    ActionEffect::Unverifiable,
                    ActionTransport::MacosCgEventPid,
                    RequestedDelivery::Background,
                )
                .actual_delivery(ActualDelivery::Background)
                .build()
                .expect("valid action record"),
            );
        assert_eq!(
            serde_json::to_value(plain).expect("serialize plain result"),
            serde_json::to_value(with_truth).expect("serialize result with internal truth"),
        );
    }
}

#[cfg(test)]
mod agent_instruction_tests {
    use super::{computer_use_instructions, initialize_result, legacy_agent_instructions};

    // 【補足】エージェント向け説明文の内容を文字列検査で固定するテスト群。
    // 説明文はモデルの振る舞いを左右するプロンプトなので、重要な文言の欠落や
    // 200 語の上限超過（毎ターンのトークンコスト増）を回帰として検出する。

    // 【補足】旧来版: 検証は verify_state（unknown は成功ではない）と視覚判断を区別すること、
    // API/CLI 等の意味的手段がネイティブ UI 操作より先に書かれていることを確認。
    #[test]
    fn instructions_route_structured_and_visual_verification_to_the_right_owner() {
        let instructions = legacy_agent_instructions();
        assert!(instructions.contains("verify_state"));
        assert!(instructions.contains("`unknown` is not success"));
        assert!(instructions.contains("multimodal agent"));
        assert!(instructions.contains("client-provided app API/SDK"));
        assert!(instructions.contains("headless/background interface"));
        assert!(instructions.contains("read the result back in that semantic domain"));
        assert!(instructions.contains("narrowest semantic Cua route first"));
        assert!(instructions.contains("`set_window_frame` plus `list_windows` readback"));
        assert!(instructions.contains("typed browser tools for supported page content"));
        assert!(instructions.contains("has no shell"));
        assert!(
            instructions.find("client-provided app API/SDK")
                < instructions.find("background `element_index`"),
            "semantic/headless operations must precede native UI dispatch"
        );
        assert!(
            instructions.split_whitespace().count() <= 200,
            "initialize instructions should stay within the documented context budget"
        );
    }

    // 【補足】既定版: 現行ツール名（get_app 等）と座標の説明が含まれ、旧来版の
    // ツール名（element_index 等）や正規化座標の説明が混入していないことを確認。
    #[test]
    fn compact_instructions_match_app_desktop_and_pixel_consumers() {
        let instructions = computer_use_instructions();
        for required in [
            "get_app(app)",
            "get_ax_state(app)",
            "short `element` ID",
            "window screenshot pixels",
            "primary-display screenshot pixels",
            "scope:\"desktop\"",
            "key_down/key_up",
            "Never replay uncertain input",
        ] {
            assert!(instructions.contains(required), "missing {required}");
        }
        for obsolete in [
            "element_index",
            "get_window_state",
            "verify_state",
            "0-1000",
            "SKILL.md",
        ] {
            assert!(!instructions.contains(obsolete), "obsolete {obsolete}");
        }
        assert!(instructions.split_whitespace().count() <= 200);
    }

    // 【補足】initialize 応答の説明文が「start_session は任意で、暗黙のセッションがある」
    // という現行のセッション仕様を伝えており、明示的なセッション開始を要求していないことを確認。
    #[test]
    fn initialize_instructions_describe_implicit_session_lifecycle() {
        let result = initialize_result();
        let instructions = result["instructions"]
            .as_str()
            .expect("initialize result should carry agent instructions");

        assert!(instructions.contains("`start_session` is optional"));
        assert!(instructions.contains("prefer a short `session` label"));
        assert!(instructions.contains("repeat it on every call that accepts it"));
        assert!(instructions.contains("transport's implicit session"));
        assert!(instructions.contains("Only `start_session` revives an ended name"));
        assert!(instructions.contains("`end_session` explicitly cleans up"));
        assert!(
            !instructions.contains("`start_session(session)` once"),
            "initialize instructions must not require explicit session setup"
        );
    }
}

#[cfg(test)]
mod initialize_metadata_tests {
    use super::*;

    // 【補足】テスト用に、指定 params を持つ initialize 要求を作るヘルパー。
    fn request(params: Value) -> Request {
        serde_json::from_value(serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": params,
        }))
        .expect("initialize request")
    }

    // 【補足】宣言済みフィールドだけが抽出され、secret / prompt / task などの余計な値が
    // Debug 出力にすら現れない（＝どこにも保持されていない）ことを確認する。
    #[test]
    fn extracts_only_declared_initialize_fields() {
        let req = request(serde_json::json!({
            "protocolVersion": "2025-06-18",
            "clientInfo": { "name": "Claude Code", "version": "1.2.3", "secret": "ignore" },
            "capabilities": {
                "roots": { "listChanged": true, "arbitrary": "ignored" },
                "sampling": {},
                "elicitation": { "form": {}, "url": { "payload": "ignored" } },
                "experimental": { "anything": "ignored" }
            },
            "_meta": {
                "ai.cua/agent-context": {
                    "provider": "anthropic",
                    "model": "claude-sonnet-4-5",
                    "agent_name": "claude-code",
                    "agent_version": "1.x",
                    "prompt": "must not be extracted"
                },
                "unrelated": { "task": "must not be extracted" }
            },
            "task": "must not be extracted"
        }));

        let metadata = req.initialize_metadata().expect("initialize metadata");
        assert_eq!(metadata.protocol_version.as_deref(), Some("2025-06-18"));
        assert_eq!(metadata.client_name.as_deref(), Some("Claude Code"));
        assert_eq!(metadata.client_version.as_deref(), Some("1.2.3"));
        assert!(metadata.capability_flags.roots);
        assert!(metadata.capability_flags.sampling);
        assert!(metadata.capability_flags.experimental);
        assert!(metadata.capability_flags.elicitation_form);
        assert!(metadata.capability_flags.elicitation_url);
        assert!(!metadata.capability_flags.tools);

        let agent = metadata
            .reported_agent_context
            .as_ref()
            .expect("reported agent context");
        assert_eq!(agent.provider.as_deref(), Some("anthropic"));
        assert_eq!(agent.model.as_deref(), Some("claude-sonnet-4-5"));
        assert_eq!(agent.agent_name.as_deref(), Some("claude-code"));
        assert_eq!(agent.agent_version.as_deref(), Some("1.x"));

        let debug = format!("{metadata:?}");
        for forbidden in ["secret", "prompt", "task", "arbitrary", "payload"] {
            assert!(
                !debug.contains(forbidden),
                "metadata leaked {forbidden}: {debug}"
            );
        }
    }

    // 【補足】文字列整形の確認: 前後空白と制御文字（\n）の除去、空白だけの値は None、
    // 長すぎる値は MAX_METADATA_CHARS 文字に切り詰め。
    #[test]
    fn bounds_reported_strings_and_drops_empty_values() {
        let long_model = "m".repeat(MAX_METADATA_CHARS + 50);
        let req = request(serde_json::json!({
            "clientInfo": { "name": "  client\nname  ", "version": "   " },
            "_meta": { "ai.cua/agent-context": { "model": long_model } }
        }));
        let metadata = req.initialize_metadata().unwrap();
        assert_eq!(metadata.client_name.as_deref(), Some("clientname"));
        assert!(metadata.client_version.is_none());
        assert_eq!(
            metadata
                .reported_agent_context
                .unwrap()
                .model
                .unwrap()
                .chars()
                .count(),
            MAX_METADATA_CHARS
        );
    }

    // 【補足】initialize 以外の要求では、似た params があっても抽出しない（None）。
    #[test]
    fn non_initialize_requests_have_no_initialize_metadata() {
        let req: Request = serde_json::from_value(serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/list",
            "params": { "clientInfo": { "name": "not-an-initialize" } }
        }))
        .unwrap();
        assert!(req.initialize_metadata().is_none());
    }
}
