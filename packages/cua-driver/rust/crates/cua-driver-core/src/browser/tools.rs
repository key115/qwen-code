//! Browser state, preparation, navigation, input, and page-owned dialog tools.
//!
//! Schemas, annotations, and exact-or-refused semantics live here; OS
//! identity comes from the [`BrowserPlatform`] adapter; CDP mechanics
//! from [`super::engine`]. All structured outputs share the shape
//! `{"status": "ok" | "refused", ...}`.
//!
//! ブラウザーの状態照会、準備、ナビゲーション、
//! 入力、ページ自身が開くダイアログのためのツール。
//!
//! ここでスキーマ、アノテーション、厳密に対象を確認できなければ拒否する
//! 動作を定義する。OS が持つ識別情報は [`BrowserPlatform`] アダプター、
//! CDP 固有の仕組みは [`super::engine`] が提供する。すべての
//! 構造化出力は `{"status": "ok" | "refused", ...}` という共通形式を使う。

// 【補足】このファイルの役割: AI エージェント（MCP クライアント）から呼べる「ブラウザー操作ツール」群の
// 定義と実装。各ツールは `Tool` トレイト（Java のインターフェースに相当）を実装した構造体で、
//   - `new()` でツール名・説明文・JSON Schema（入力引数の仕様）を `ToolDef` に詰め、
//   - `invoke()` で引数を検証 → エンジン（engine.rs の BrowserEngine）経由で CDP を操作 → 結果を返す。
// 収録ツール: get_browser_state（状態取得・バインド）、browser_prepare（CDP を使える状態にする準備）、
// browser_navigate（ページ移動）、browser_click、browser_type（文字入力）、browser_dialog
// （alert/confirm 等への応答）、browser_set_input_files（ファイルアップロード）。
// download.rs / pointer.rs のツールも `register_browser_tools()` でまとめて登録する。
// 呼び出し元: 各 OS クレート（platform-macos/src/tools/mod.rs、platform-linux/src/tools/impl_.rs、
// platform-windows/src/tools/impl_.rs）が `register_browser_tools()` を呼ぶ。
// 共通方針: 対象（ターゲット・タブ・要素参照）が厳密に確認できない場合は推測せず
// `{"status": "refused", "code": ...}` を返し、AI 側に get_browser_state のやり直し等を促す。
// Rust 構文メモ: `async fn` + `#[async_trait]` はトレイト内で非同期メソッドを書くためのマクロ。
// `match x { Ok(v) => v, Err(e) => return e }` は「エラーなら即座にそれを返す」定型句で多用される。

use std::sync::Arc;

use async_trait::async_trait;
use serde_json::{json, Value};

use crate::protocol::{Content, ToolResult};
use crate::tool::{ProtectedResourceOwnership, Tool, ToolDef, ToolRegistry};
use crate::tool_args::ArgsExt;

use super::cdp_ws::CdpConnection;
use super::download::BrowserDownloadTool;
use super::engine::{BrowserEngine, BrowserTabScreenshot};
use super::platform::{BrowserVisualActionKind, PrepareProfile, PrepareRequest, PrepareStrategy};
use super::pointer::BrowserPointerTool;
use super::refusal::{BrowserRefusal, BrowserRefusalCode};
use super::session_schema as schema_session;
use super::store::BrowserActionKind;
use super::types::BindingQuality;

/// Register the complete browser surface against one shared engine. Platform
/// crates call this from their `register_all` after constructing the
/// engine with their adapter.
///
/// ブラウザーツール一式を一つの共通エンジンに登録する。プラットフォーム別クレートは、
/// アダプターを使ってエンジンを構築後、自身の `register_all` からこの関数を呼ぶ。
pub fn register_browser_tools(engine: &Arc<BrowserEngine>, registry: &mut ToolRegistry) {
    registry.register(Box::new(GetBrowserStateTool::new(engine.clone())));
    registry.register(Box::new(BrowserPrepareTool::new(engine.clone())));
    registry.register(Box::new(BrowserNavigateTool::new(engine.clone())));
    registry.register(Box::new(BrowserClickTool::new(engine.clone())));
    registry.register(Box::new(BrowserTypeTool::new(engine.clone())));
    registry.register(Box::new(BrowserDialogTool::new(engine.clone())));
    registry.register(Box::new(BrowserSetInputFilesTool::new(engine.clone())));
    registry.register(Box::new(BrowserDownloadTool::new(engine.clone())));
    registry.register(Box::new(BrowserPointerTool::new(engine.clone())));
}

// ── Shared helpers ───────────────────────────────────────────────────────────
// 共通の補助関数。

/// The public caller session id, falling back to the daemon's internal mirror.
///
/// 呼び出し元の公開セッション ID。指定がなければ
/// デーモン内部に保持した対応する ID を使う。
fn session_of(args: &Value) -> String {
    args.opt_str("session")
        .or_else(|| args.opt_str("_session_id"))
        .unwrap_or_else(|| "default".into())
}

/// Target/ref minting requires an explicit (non-default) session so the
/// capability namespace has a real owner whose end event cleans it up.
///
/// ターゲットや参照の発行には、明示的に指定した既定以外の
/// セッションを必要とする。権限の名前空間の所有者を確定し、その
/// セッションの終了イベントで後片付けできるようにするためである。
fn require_explicit_session(args: &Value) -> Result<String, ToolResult> {
    let sid = session_of(args);
    if sid.is_empty() || sid == "default" {
        return Err(ToolResult::error(
            "Browser targets and page refs are session-scoped capabilities — declare an \
             explicit session (start_session) and pass its id on this call.",
        ));
    }
    Ok(sid)
}

// 【補足】以下の schema_* は複数ツールの JSON Schema で共有する引数定義。説明文（description）は
// LLM が読むので、「不透明な ID であり CDP の ID ではない」等の使い方の注意を含めている。
fn schema_target_id() -> Value {
    json!({
        "type": "string",
        "description": "Opaque browser target id minted by get_browser_state \
            (session-scoped; never a CDP id)."
    })
}

fn schema_tab_id() -> Value {
    json!({
        "type": "string",
        "description": "Opaque tab id from get_browser_state (session-scoped)."
    })
}

fn schema_ref() -> Value {
    json!({
        "type": "string",
        "description": "Page element ref in the p<snapshot>:<index> namespace from \
            get_browser_state. Refs are invalidated by navigation and by newer \
            snapshots of the same tab."
    })
}

// 【補足】保護リソース（ログイン済みブラウザーなど、ユーザーの同意が必要なもの）の所有者判定。
// `Tool::protected_resource_ownership()` の実装として各ツールから呼ばれ、同意（consent）機構が
// 「ユーザーの確認を省略してよいか」を決めるのに使う。
// - 対象 PID がこのセッションでドライバー自身が起動した使い捨てブラウザーなら DriverOwned（確認省略可）。
// - それ以外（session 未指定、ターゲット不明、ユーザーの既存ブラウザー）は安全側に倒して UserOwned。
// PID は引数の pid、なければ target_id をストアから引いて得る。`let ... else { return ... };` は
// パターンに合わなければ早期リターンする Rust の構文。
pub(crate) fn browser_resource_ownership(
    engine: &BrowserEngine,
    args: &Value,
) -> ProtectedResourceOwnership {
    let Some(session) = args
        .get("session")
        .and_then(Value::as_str)
        .filter(|session| !session.is_empty())
    else {
        return ProtectedResourceOwnership::UserOwned;
    };
    let runtime_session = crate::tool::current_dispatch_authorization_context()
        .map(|context| context.runtime_session_key(session))
        .unwrap_or_else(|| session.to_owned());
    let pid = args.get("pid").and_then(Value::as_i64).or_else(|| {
        args.get("target_id")
            .and_then(Value::as_str)
            .and_then(|target_id| engine.store.get_target(&runtime_session, target_id).ok())
            .map(|target| target.pid)
    });
    if pid.is_some_and(|pid| {
        engine.is_driver_owned_pid_for_session(&runtime_session, pid)
            || engine.is_driver_owned_pid_for_session(session, pid)
    }) {
        ProtectedResourceOwnership::DriverOwned
    } else {
        ProtectedResourceOwnership::UserOwned
    }
}

// 【補足】同意を求める／検証する対象リソースの「範囲（scope）」を JSON で組み立てる。
// `Tool::protected_resource_scope()` の実装として get_browser_state / browser_navigate / browser_click /
// browser_type / browser_dialog などから呼ばれる。手順:
//   1. session・target_id・tab_id がすべて明示されていなければエラー（範囲を確定できないため）。
//   2. engine.attest_protected_tab() で、そのタブが今も同じブラウザー・同じ文書であることを確認し、
//      現在のオリジン（live_origin）を取得する。
//   3. ナビゲーションなら移動先 URL のオリジン（requested_origin）も含める。
//   4. ツール名から操作の分類（action_class: 閲覧 / 遷移 / ダイアログ応答 / 入力）を決める。
// こうして作った JSON がユーザーへの承認要求や承認済み範囲との照合に使われ、承認後に別タブ・
// 別サイトへ操作が流用されることを防ぐ。
pub(crate) async fn browser_protected_resource_scope(
    engine: &BrowserEngine,
    args: &Value,
    tool_name: &str,
) -> Result<Option<Value>, String> {
    let session = args
        .get("session")
        .and_then(Value::as_str)
        .filter(|session| !session.is_empty())
        .ok_or_else(|| "the browser operation requires an explicit session".to_owned())?;
    let target_id = args
        .get("target_id")
        .and_then(Value::as_str)
        .filter(|target| !target.is_empty())
        .ok_or_else(|| "the browser operation requires an exact target_id".to_owned())?;
    let tab_id = args
        .get("tab_id")
        .and_then(Value::as_str)
        .filter(|tab| !tab.is_empty())
        .ok_or_else(|| "the browser operation requires an exact tab_id".to_owned())?;
    let runtime_session = crate::tool::current_dispatch_authorization_context()
        .map(|context| context.runtime_session_key(session))
        .unwrap_or_else(|| session.to_owned());
    let (validated, live_origin) = engine
        .attest_protected_tab(&runtime_session, target_id, tab_id)
        .await
        .map_err(|error| error.message)?;
    let target = validated.record;
    let tab = validated.tab;
    let requested_origin = if tool_name == "browser_navigate" {
        let requested = args
            .get("url")
            .and_then(Value::as_str)
            .ok_or_else(|| "browser_navigate requires a destination URL".to_owned())?;
        if requested.to_ascii_lowercase().starts_with("about:") {
            Some("about:".to_owned())
        } else {
            let parsed = url::Url::parse(requested)
                .map_err(|_| "the destination URL is invalid".to_owned())?;
            Some(parsed.origin().ascii_serialization())
        }
    } else {
        None
    };
    let action_class = match tool_name {
        "get_browser_state" => "page_observation",
        "browser_navigate" => "navigation",
        "browser_dialog" => "page_dialog_resolution",
        _ => "page_input",
    };
    let mut resource = json!({
        "kind": "authenticated_browser_tab",
        "target_id": target_id,
        "tab_id": tab_id,
        "pid": target.pid,
        "process_fingerprint": target.fingerprint,
        "binding_generation": target.generation,
        "cdp_target_id": tab.cdp_target_id,
        "tab_generation": tab.generation,
        "live_origin": live_origin,
        "requested_origin": requested_origin,
        "action_class": action_class,
    });
    if tool_name == "browser_dialog" {
        resource["dialog_id"] = args.get("dialog_id").cloned().unwrap_or(Value::Null);
        resource["dialog_action"] = args.get("action").cloned().unwrap_or(Value::Null);
        resource["delivery_mode"] = Value::String(
            args.get("delivery_mode")
                .and_then(Value::as_str)
                .unwrap_or("background")
                .to_owned(),
        );
        resource["prompt_text_present"] =
            Value::Bool(args.get("prompt_text").and_then(Value::as_str).is_some());
    }
    Ok(Some(resource))
}

// 【補足】semantic_v2 スナップショットの 1 要素を AI 向けの JSON に変換する。内部の backendNodeId は
// 含めず、外部参照 `ref`・役割（role）・名前・可能な操作などだけを公開する。
fn semantic_ref_value(listed: &super::engine::SemanticListedRef) -> Value {
    json!({
        "ref": listed.external,
        "role": listed.node.role,
        "name": listed.node.name,
        "value": listed.node.value,
        "states": listed.node.states,
        "actions": listed.node.actions.iter().map(|action| action.as_str()).collect::<Vec<_>>(),
        "frame": listed.node.frame.kind.as_str(),
        "visibility": listed.node.visibility.as_str(),
    })
}

// 【補足】include_screenshot 指定時に、ツール結果へタブのスクリーンショット（PNG）を付け加える。
// 画像は content の先頭に入れ、構造化出力には座標系（ビューポートの CSS ピクセル）や
// 画像ピクセル→CSS ピクセルの倍率を載せる。AI が画像上の位置を操作座標に換算するために必要。
// "tab_activation": "not_requested" は、撮影のためにタブ切替や前面化をしていないことの明示。
fn with_tab_screenshot(mut result: ToolResult, screenshot: BrowserTabScreenshot) -> ToolResult {
    if let Some(structured) = result.structured_content.as_mut() {
        structured["screenshot"] = json!({
            "source": "cdp_tab",
            "scope": "viewport",
            "mime_type": "image/png",
            "width": screenshot.width,
            "height": screenshot.height,
            "coordinate_space": "viewport_css_px",
            "viewport_css_width": screenshot.viewport_css_width,
            "viewport_css_height": screenshot.viewport_css_height,
            "pixel_to_css_scale_x": screenshot.pixel_to_css_scale_x,
            "pixel_to_css_scale_y": screenshot.pixel_to_css_scale_y,
            "tab_activation": "not_requested",
            "window_foregrounding": "not_requested",
        });
        structured["screenshot_width"] = json!(screenshot.width);
        structured["screenshot_height"] = json!(screenshot.height);
        structured["screenshot_mime_type"] = json!("image/png");
    }
    result
        .content
        .insert(0, Content::image_png(screenshot.data_base64));
    result
}

// ── get_browser_state ────────────────────────────────────────────────────────
// ブラウザーの状態を取得する get_browser_state。

// 【補足】get_browser_state ツール。ブラウザー操作の入口で、2 つのモードがある。
//   - バインドモード（pid + window_id）: ネイティブウィンドウを CDP ターゲットに対応付け、
//     セッション限定の target_id と tab_id 群を発行する。以降のツールはこれらの ID を使う。
//   - スナップショットモード（target_id + tab_id）: ページ内の操作可能な要素を列挙し、
//     `p<snapshot>:<index>` 形式の参照（ref）を発行する。browser_click などはこの ref を受け取る。
// 読み取り専用（read_only: true）で、CDP が使えない場合も自動セットアップはせず
// browser_requires_setup で拒否し、browser_prepare の利用を促す。
pub struct GetBrowserStateTool {
    def: ToolDef,
    engine: Arc<BrowserEngine>,
}

impl GetBrowserStateTool {
    pub fn new(engine: Arc<BrowserEngine>) -> Self {
        let def = ToolDef {
            name: "get_browser_state".into(),
            description: "Read-only browser inspection. Mode 1 (bind): pass pid + \
                window_id of a native browser window to classify it, correlate it to \
                a CDP target (exact-or-refuse), and mint a session-scoped target id \
                plus tab ids. Mode 2 (snapshot): pass target_id + tab_id. The \
                dom_refs_v1 compatibility format returns composed DOM refs. \
                semantic_v2 joins accessibility, DOM, layout, and viewport state; \
                ranks visible content before retained/offscreen state; and returns a \
                semantic outline, typed action refs, content refs, scoped reads, and \
                opaque continuation. Never performs setup — a missing \
                endpoint is a structured browser_requires_setup refusal pointing at \
                browser_prepare."
                .into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "pid": { "type": "integer", "description": "Native browser process id (bind mode)." },
                    "window_id": { "type": "integer", "description": "Native window id owned by pid (bind mode)." },
                    "target_id": schema_target_id(),
                    "tab_id": schema_tab_id(),
                    "session": schema_session(),
                    "snapshot_format": {
                        "type": "string",
                        "enum": ["dom_refs_v1", "semantic_v2"],
                        "description": "Versioned snapshot contract. dom_refs_v1 remains the compatibility default."
                    },
                    "scope_ref": {
                        "type": "string",
                        "description": "Current semantic/content ref whose subtree should be observed."
                    },
                    "query": {
                        "type": "string",
                        "description": "Read-only semantic match over role, accessible name, and visible text."
                    },
                    "continuation": {
                        "type": "string",
                        "description": "Opaque continuation minted by an earlier semantic_v2 response."
                    },
                    "include_screenshot": {
                        "type": "boolean",
                        "default": false,
                        "description": "Capture the exact tab viewport as PNG through CDP without selecting the tab or foregrounding its native window. The request refuses if capture cannot be completed."
                    },
                },
                "additionalProperties": true
            }),
            read_only: true,
            destructive: false,
            idempotent: true,
            open_world: false,
        };
        Self { def, engine }
    }
}

#[async_trait]
impl Tool for GetBrowserStateTool {
    fn def(&self) -> &ToolDef {
        &self.def
    }

    async fn protected_resource_ownership(
        &self,
        adapter_id: &str,
        args: &Value,
    ) -> ProtectedResourceOwnership {
        if adapter_id == "private_observation" {
            browser_resource_ownership(&self.engine, args)
        } else {
            ProtectedResourceOwnership::UserOwned
        }
    }

    async fn protected_resource_scope(
        &self,
        adapter_id: &str,
        args: &Value,
    ) -> Result<Option<Value>, String> {
        // 【補足】閲覧も保護対象とするアダプター（private_observation）で、かつスナップショットモード
        // （target_id あり）のときだけ同意範囲を返す。バインドモードや通常アダプターでは範囲なし（None）。
        if adapter_id == "private_observation"
            && args.get("target_id").and_then(Value::as_str).is_some()
        {
            browser_protected_resource_scope(&self.engine, args, "get_browser_state").await
        } else {
            Ok(None)
        }
    }

    async fn invoke(&self, args: Value) -> ToolResult {
        // Snapshot mode: target_id (+ tab_id) — uses existing capabilities.
        // スナップショットモードでは target_id と任意の tab_id を指定し、既存の権限を使う。
        if let Some(target_id) = args.opt_str("target_id") {
            let session = match require_explicit_session(&args) {
                Ok(s) => s,
                Err(e) => return e,
            };
            let tab_id = match args.opt_str("tab_id") {
                Some(t) => t,
                None => {
                    return BrowserRefusal::new(
                        BrowserRefusalCode::BrowserTabRequired,
                        "snapshot mode requires a tab_id from a prior bind",
                    )
                    .to_tool_result()
                }
            };
            // 【補足】スナップショット形式の選択と引数検証。
            // - dom_refs_v1（既定・互換用）: 操作可能な DOM 要素の平坦なリスト。
            // - semantic_v2: アクセシビリティ情報・レイアウト・可視性を統合したアウトラインと型付き ref。
            //   scope_ref（部分木に限定）、query（名前やテキストで絞り込み）、continuation（続きの取得）は
            //   semantic_v2 専用なので、v1 で指定されたらエラーにする。
            let snapshot_format = args
                .opt_str("snapshot_format")
                .unwrap_or_else(|| "dom_refs_v1".into());
            let include_screenshot = match args.get("include_screenshot") {
                None => false,
                Some(Value::Bool(include)) => *include,
                Some(_) => {
                    return ToolResult::error(
                        "Field include_screenshot has wrong type: expected boolean",
                    )
                }
            };
            if snapshot_format != "dom_refs_v1" && snapshot_format != "semantic_v2" {
                return ToolResult::error(format!(
                    "snapshot_format must be \"dom_refs_v1\" or \"semantic_v2\", got {snapshot_format:?}"
                ));
            }
            if snapshot_format == "dom_refs_v1"
                && (args.opt_str("scope_ref").is_some()
                    || args.opt_str("query").is_some()
                    || args.opt_str("continuation").is_some())
            {
                return ToolResult::error(
                    "scope_ref, query, and continuation require snapshot_format=\"semantic_v2\"",
                );
            }
            if snapshot_format == "semantic_v2" {
                let snapshot = match self
                    .engine
                    .snapshot_tab_semantic(
                        &session,
                        &target_id,
                        &tab_id,
                        args.opt_str("scope_ref").as_deref(),
                        args.opt_str("query").as_deref(),
                        args.opt_str("continuation").as_deref(),
                    )
                    .await
                {
                    Ok(outcome) => {
                        let refs = outcome
                            .refs
                            .iter()
                            .map(semantic_ref_value)
                            .collect::<Vec<_>>();
                        let content_refs = outcome
                            .content_refs
                            .iter()
                            .map(semantic_ref_value)
                            .collect::<Vec<_>>();
                        ToolResult::text(format!(
                            "semantic snapshot p{} of {}: {} action ref(s), {} content ref(s)",
                            outcome.snapshot_id,
                            outcome.url,
                            refs.len(),
                            content_refs.len()
                        ))
                        .with_structured(json!({
                            "status": "ok",
                            "mode": "snapshot",
                            "target_id": target_id,
                            "tab_id": tab_id,
                            "snapshot": {
                                "id": format!("p{}", outcome.snapshot_id),
                                "format": "semantic_v2",
                                "complete": outcome.complete,
                                "scope": outcome.scope,
                                "selected_nodes": outcome.selected_nodes,
                                "total_nodes": outcome.total_nodes,
                                "node_budget": super::semantic::DEFAULT_SEMANTIC_NODE_BUDGET,
                                "omitted": {
                                    "css_hidden": outcome.omissions.css_hidden,
                                    "offscreen": outcome.omissions.offscreen,
                                    "page_occluded": outcome.omissions.page_occluded,
                                    "no_layout": outcome.omissions.no_layout,
                                    "unknown": outcome.omissions.unknown,
                                    "budget": outcome.omissions.budget,
                                    "unprovable_frame": outcome.omissions.unprovable_frame,
                                },
                                "continuation": outcome.continuation,
                            },
                            "page": {
                                "url": outcome.url,
                                "title": outcome.title,
                            },
                            "outline": outcome.outline,
                            "refs": refs,
                            "content_refs": content_refs,
                            "oopif": {
                                "status": outcome.oopif.as_str(),
                                "frames": outcome.oopif.frames(),
                            },
                        }))
                    }
                    Err(refusal) => return refusal.to_tool_result(),
                };
                if include_screenshot {
                    return match self
                        .engine
                        .capture_tab_screenshot(&session, &target_id, &tab_id)
                        .await
                    {
                        Ok(screenshot) => with_tab_screenshot(snapshot, screenshot),
                        Err(refusal) => refusal.to_tool_result(),
                    };
                }
                return snapshot;
            }
            let snapshot = match self
                .engine
                .snapshot_tab(&session, &target_id, &tab_id)
                .await
            {
                Ok(outcome) => {
                    let ref_list: Vec<Value> = outcome
                        .refs
                        .iter()
                        .map(|(ext, entry)| {
                            json!({
                                "ref": ext,
                                "node": entry.node_name,
                                "label": entry.label,
                                "frame": entry.frame.kind.as_str(),
                            })
                        })
                        .collect();
                    ToolResult::text(format!(
                        "snapshot p{} of {}: {} interactive element(s)",
                        outcome.snapshot_id,
                        outcome.url,
                        ref_list.len()
                    ))
                    .with_structured(json!({
                        "status": "ok",
                        "mode": "snapshot",
                        "target_id": target_id,
                        "tab_id": tab_id,
                        "snapshot_id": format!("p{}", outcome.snapshot_id),
                        "url": outcome.url,
                        "refs": ref_list,
                        "truncated": outcome.truncated,
                        "oopif": {
                            "status": outcome.oopif.as_str(),
                            "frames": outcome.oopif.frames(),
                        },
                    }))
                }
                Err(refusal) => return refusal.to_tool_result(),
            };
            if include_screenshot {
                return match self
                    .engine
                    .capture_tab_screenshot(&session, &target_id, &tab_id)
                    .await
                {
                    Ok(screenshot) => with_tab_screenshot(snapshot, screenshot),
                    Err(refusal) => refusal.to_tool_result(),
                };
            }
            return snapshot;
        }

        // Bind mode: pid + window_id.
        // バインドモードでは pid と window_id を指定する。
        let pid = match args.require_i64("pid") {
            Ok(v) => v,
            Err(e) => return e,
        };
        let window_id = match args.require_u64("window_id") {
            Ok(v) => v,
            Err(e) => return e,
        };
        let session = match require_explicit_session(&args) {
            Ok(s) => s,
            Err(e) => return e,
        };

        // 【補足】engine.bind_native() がネイティブウィンドウと CDP ウィンドウを照合してターゲットを発行する。
        // 結果の binding_quality が "exact" のときだけ mutation_allowed=true（クリック等が可能）。
        // "heuristic"（タイトル一致のみ）は読み取り専用。binding_route は CDP のウィンドウ単位で対応付けたか、
        // 埋め込み型の単一ページ（Electron 等）として対応付けたかを示す。
        let transport_session = args.opt_str("_transport_session_id");
        match self
            .engine
            .bind_native(&session, transport_session.as_deref(), pid, window_id)
            .await
        {
            Ok((target_id, record)) => {
                let tabs: Vec<Value> = record
                    .tabs
                    .values()
                    .map(|t| {
                        json!({
                            "tab_id": t.tab_id,
                            "title": t.title,
                            "url": t.url,
                            "active": t.active,
                        })
                    })
                    .collect();
                let quality = match record.quality {
                    BindingQuality::Exact => "exact",
                    BindingQuality::Heuristic => "heuristic",
                };
                let binding_route = if record.cdp_window_id.is_some() {
                    "native_cdp_window"
                } else {
                    "embedded_single_page"
                };
                ToolResult::text(format!(
                    "bound target {target_id} ({quality}) with {} tab(s)",
                    tabs.len()
                ))
                .with_structured(json!({
                    "status": "ok",
                    "mode": "bind",
                    "target_id": target_id,
                    "binding_quality": quality,
                    "binding_route": binding_route,
                    "mutation_allowed": record.quality == BindingQuality::Exact,
                    "native_title": record.native_title,
                    "tabs": tabs,
                }))
            }
            Err(refusal) => refusal.to_tool_result(),
        }
    }
}

// ── browser_prepare ──────────────────────────────────────────────────────────
// ブラウザーを準備する browser_prepare。

// 【補足】browser_prepare ツール。対象ブラウザーで CDP（DevTools エンドポイント）を使える状態にする。
// get_browser_state が browser_requires_setup で拒否したときに AI が呼ぶ想定。方式は大きく 3 つ:
//   1. 既にエンドポイントがあれば、副作用なしで検出して返す。
//   2. allow_launch=true なら、ユーザーのプロファイルに触れず分離プロファイルの別ブラウザーを起動する。
//   3. strategy.kind=existing_profile なら、ユーザーの既存プロファイルに接続する。これは起動時の
//      明示的な許可（--grant existing-profile 等）が必要で、MCP 側の通常の承認だけでは許可されない。
// 画面に見える副作用（タブを開いた等）はすべて side_effects として報告し、曖昧な状況は拒否する。
// destructive: true / open_world: true は MCP のツール注釈で、クライアントに注意喚起させるための宣言。
pub struct BrowserPrepareTool {
    def: ToolDef,
    engine: Arc<BrowserEngine>,
}

impl BrowserPrepareTool {
    pub fn new(engine: Arc<BrowserEngine>) -> Self {
        let def = ToolDef {
            name: "browser_prepare".into(),
            description: "Explicitly prepare an owned DevTools endpoint for a browser \
                pid. Existing endpoints are detected without side effects. Acting setup \
                for an isolated profile follows the runtime permission mode and optional \
                capability manifest. It requires allow_launch=true, launches a separate browser, and never \
                copies, modifies, or terminates the requested user profile. Existing-profile \
                attachment is explicit and follows the runtime's immutable permission mode: \
                standard requires an explicit --grant existing-profile launch grant or an \
                embedding authorization host, bounded requires a launch-approved exact resource \
                manifest, and unrestricted requires explicit trusted startup risk acceptance. \
                Ordinary MCP transport approval never proves profile authorization. On proven platforms, an \
                authorized request also permits one bounded exact-window setup: \
                open the recognized browser product's fixed remote-debugging page, toggle \
                its uniquely matched per-instance checkbox, prove the PID-owned loopback \
                endpoint, and close the temporary tab. Every visible effect is reported; \
                ambiguity is refused."
                .into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "pid": { "type": "integer", "description": "Browser process id to prepare." },
                    "window_id": { "type": "integer", "description": "Exact native window approval anchor; required for strategy.kind=existing_profile." },
                    "allow_launch": {
                        "type": "boolean",
                        "description": "Allow a separate driver-owned isolated Chromium process to be launched (default false)."
                    },
                    "profile": {
                        "type": "object",
                        "properties": {
                            "mode": { "type": "string", "enum": ["isolated_new", "isolated_named"] },
                            "name": { "type": "string", "description": "Required only for isolated_named; 1-64 path-safe ASCII characters." }
                        },
                        "required": ["mode"],
                        "additionalProperties": false
                    },
                    "strategy": {
                        "type": "object",
                        "properties": {
                            "kind": { "type": "string", "enum": ["existing_profile"] }
                        },
                        "required": ["kind"],
                        "additionalProperties": false
                    },
                    "session": schema_session(),
                },
                "required": ["pid"],
                "additionalProperties": true
            }),
            read_only: false,
            destructive: true,
            idempotent: false,
            open_world: true,
        };
        Self { def, engine }
    }
}

#[async_trait]
impl Tool for BrowserPrepareTool {
    fn def(&self) -> &ToolDef {
        &self.def
    }

    async fn invoke(&self, args: Value) -> ToolResult {
        let pid = match args.require_i64("pid") {
            Ok(v) => v,
            Err(e) => return e,
        };
        let session = match require_explicit_session(&args) {
            Ok(session) => session,
            Err(error) => return error,
        };
        // 【補足】profile / strategy は任意の JSON オブジェクト。`serde_json::from_value` で platform.rs の
        // 型付き構造体（PrepareProfile / PrepareStrategy）へ変換し、形が不正なら即エラーにする
        // （Java で Jackson の readValue に失敗したら 400 を返すのと同じ発想）。
        let profile = match args.get("profile") {
            None | Some(Value::Null) => None,
            Some(value) => match serde_json::from_value::<PrepareProfile>(value.clone()) {
                Ok(profile) => Some(profile),
                Err(error) => {
                    return ToolResult::error(format!("invalid browser profile request: {error}"))
                }
            },
        };
        let strategy = match args.get("strategy") {
            None | Some(Value::Null) => None,
            Some(value) => match serde_json::from_value::<PrepareStrategy>(value.clone()) {
                Ok(strategy) => Some(strategy),
                Err(error) => {
                    return ToolResult::error(format!(
                        "invalid browser preparation strategy: {error}"
                    ))
                }
            },
        };
        let request = PrepareRequest {
            pid,
            window_id: args.opt_u64("window_id"),
            session,
            transport_session: args.opt_str("_transport_session_id"),
            strategy,
            profile,
            allow_launch: args.opt_bool("allow_launch").unwrap_or(false),
        };
        // 【補足】実際の準備処理（検出・起動・既存プロファイル接続の判断）は engine.rs の prepare_browser() が行う。
        // allow_launch は未指定なら false（勝手にブラウザーを起動しない安全側の既定値）。
        match self.engine.prepare_browser(request).await {
            Ok(outcome) => {
                let prepared = outcome.endpoint.is_some();
                ToolResult::text(format!(
                    "browser_prepare: {} — {}",
                    if prepared {
                        "endpoint available"
                    } else {
                        "no endpoint"
                    },
                    outcome.message
                ))
                .with_structured(json!({
                    "status": "ok",
                    "prepared": prepared,
                    "action": outcome.action,
                    "message": outcome.message,
                    // The ws_url itself stays internal; expose only proof metadata.
                    // ws_url 自体は内部に留め、外部には確認の根拠となるメタデータだけを公開する。
                    "endpoint_ownership": outcome.endpoint.map(|e| e.ownership),
                    "prepared_pid": outcome.prepared_pid,
                    "side_effects": outcome.side_effects,
                    "attachment": outcome.attachment,
                }))
            }
            Err(refusal) => refusal.to_tool_result(),
        }
    }
}

// ── browser_navigate ─────────────────────────────────────────────────────────
// ブラウザーのページを移動する browser_navigate。

// 【補足】browser_navigate ツール。厳密にバインド済みのタブを指定 URL に移動させる（CDP の Page.navigate）。
// 移動すると古い文書の要素参照は無意味になるため、成功時にそのタブのスナップショットを全破棄する。
pub struct BrowserNavigateTool {
    def: ToolDef,
    engine: Arc<BrowserEngine>,
}

impl BrowserNavigateTool {
    pub fn new(engine: Arc<BrowserEngine>) -> Self {
        let def = ToolDef {
            name: "browser_navigate".into(),
            description: "Navigate one tab of an exactly-bound browser target to a \
                new URL (http/https/about only). Refused for heuristic bindings. \
                Navigation invalidates all p<snapshot>:<index> refs for the tab."
                .into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "target_id": schema_target_id(),
                    "tab_id": schema_tab_id(),
                    "url": { "type": "string", "description": "Destination URL (http:, https:, or about:)." },
                    "session": schema_session(),
                },
                "required": ["target_id", "tab_id", "url"],
                "additionalProperties": true
            }),
            read_only: false,
            destructive: false,
            idempotent: false,
            open_world: true,
        };
        Self { def, engine }
    }
}

#[async_trait]
impl Tool for BrowserNavigateTool {
    fn def(&self) -> &ToolDef {
        &self.def
    }

    async fn protected_resource_ownership(
        &self,
        adapter_id: &str,
        args: &Value,
    ) -> ProtectedResourceOwnership {
        if adapter_id == "browser_bound_input" {
            browser_resource_ownership(&self.engine, args)
        } else {
            ProtectedResourceOwnership::UserOwned
        }
    }

    async fn protected_resource_scope(
        &self,
        adapter_id: &str,
        args: &Value,
    ) -> Result<Option<Value>, String> {
        // 【補足】同意・承認の仕組みで「ブラウザー入力」を保護対象とするアダプター（browser_bound_input）の
        // 場合だけ、所有者判定・承認範囲を返す。他のアダプターでは保護リソースとして扱わない。
        if adapter_id == "browser_bound_input" {
            browser_protected_resource_scope(&self.engine, args, "browser_navigate").await
        } else {
            Ok(None)
        }
    }

    async fn invoke(&self, args: Value) -> ToolResult {
        let (target_id, tab_id, url) = match (
            args.require_str("target_id"),
            args.require_str("tab_id"),
            args.require_str("url"),
        ) {
            (Ok(t), Ok(tab), Ok(u)) => (t, tab, u),
            (Err(e), _, _) | (_, Err(e), _) | (_, _, Err(e)) => return e,
        };
        let session = match require_explicit_session(&args) {
            Ok(s) => s,
            Err(e) => return e,
        };
        // 【補足】スキームを http/https/about に限定する。file: や javascript: などを許すと、ローカルファイルの
        // 読み取りやページ内スクリプト実行に悪用されうるため（セキュリティ上の制限）。
        let lower = url.to_ascii_lowercase();
        if !(lower.starts_with("http://")
            || lower.starts_with("https://")
            || lower.starts_with("about:"))
        {
            return ToolResult::error(format!(
                "browser_navigate only accepts http/https/about URLs, got: {url}"
            ));
        }

        // 【補足】変更系ツール共通の 2 段階チェック。
        //   1. lock_mutation(): 実際の CDP ターゲット単位で「再検証→送信→確認」を直列化するロックを取る。戻り値のガードは変数 `_mutation` が
        //      スコープを抜けるまで保持され、関数終了時に自動解放される（RAII）。`_` 始まりの名前は
        //      「使わないが保持はする」意味で、`_` 単体にすると即座に破棄されてしまうので注意。
        //   2. revalidate_for_mutation(): バインド時の証拠（PID・プロセス同一性・エンドポイント所有者・
        //      ウィンドウ対応・exact 品質）を再確認し、CDP 接続とタブのセッションを得る。
        let _mutation = match self
            .engine
            .lock_mutation(&session, &target_id, &tab_id)
            .await
        {
            Ok(guard) => guard,
            Err(refusal) => return refusal.to_tool_result(),
        };
        let validated = match self
            .engine
            .revalidate_for_mutation(&session, &target_id, Some(&tab_id))
            .await
        {
            Ok(v) => v,
            Err(refusal) => return refusal.to_tool_result(),
        };

        match validated
            .conn
            .call(
                Some(&validated.cdp_session),
                "Page.navigate",
                json!({ "url": url }),
            )
            .await
        {
            Ok(result) => {
                if let Some(err_text) = result.get("errorText").and_then(Value::as_str) {
                    return ToolResult::error(format!("navigation failed: {err_text}"));
                }
                // Refs die with the old document.
                // 元の文書が失効すると、その参照も失効する。
                self.engine
                    .store
                    .invalidate_tab_snapshots(&session, &target_id, &tab_id);
                ToolResult::text(format!("navigated {tab_id} to {url}")).with_structured(json!({
                    "status": "ok",
                    "target_id": target_id,
                    "tab_id": tab_id,
                    "url": url,
                    "refs_invalidated": true,
                }))
            }
            Err(e) => ToolResult::error(format!("Page.navigate failed: {e}")),
        }
    }
}

// ── browser_click ────────────────────────────────────────────────────────────
// ブラウザー上でクリックする browser_click。

// 【補足】browser_click ツール。要素参照（ref）か座標（x, y）でクリックする。入力経路は 2 種類:
//   - trusted（既定）: CDP の Input.dispatchMouseEvent で、人が操作したのと同じ「信頼された」イベントを送る。
//     ブラウザーを前面に出さないと届かない環境では、前面化せずに拒否する（ユーザーの作業を邪魔しないため）。
//   - dom_event: JavaScript の el.click() を呼ぶ合成イベント。バックグラウンドで確実に送れるが、
//     isTrusted=false なので無視するコントロールもあり、「送った」ことしか保証しない。
// どちらも ref を使う場合は、フレーム/文書の同一性を再確認してから操作する。
pub struct BrowserClickTool {
    def: ToolDef,
    engine: Arc<BrowserEngine>,
}

impl BrowserClickTool {
    pub fn new(engine: Arc<BrowserEngine>) -> Self {
        let def = ToolDef {
            name: "browser_click".into(),
            description: "Click a page element (by ref) or viewport coordinates in an \
                exactly-bound tab. Default route is trusted hardware-like input \
                (Input.dispatchMouseEvent), and refuses where that route cannot \
                preserve standalone-browser background posture. \
                input_route=\"dom_event\" (synthetic \
                el.click(), ref required) is used only when explicitly requested; \
                it proves dispatch, not control activation, because trust-gated \
                controls may ignore synthetic events. \
                Refused for heuristic bindings."
                .into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "target_id": schema_target_id(),
                    "tab_id": schema_tab_id(),
                    "session": schema_session(),
                    "ref": schema_ref(),
                    "x": { "type": "number", "description": "Viewport x (CSS px) — alternative to ref." },
                    "y": { "type": "number", "description": "Viewport y (CSS px) — alternative to ref." },
                    "input_route": {
                        "type": "string",
                        "enum": ["trusted", "dom_event"],
                        "description": "\"trusted\" (default): Input.dispatchMouseEvent. \
                            It refuses rather than foregrounding a standalone browser. \
                            \"dom_event\": synthetic full-background DOM click, only \
                            when explicitly requested. Dispatch does not prove the \
                            control activated; refresh page state and verify the \
                            expected postcondition."
                    },
                },
                "required": ["target_id", "tab_id"],
                "additionalProperties": true
            }),
            read_only: false,
            destructive: false,
            idempotent: false,
            open_world: true,
        };
        Self { def, engine }
    }
}

#[async_trait]
impl Tool for BrowserClickTool {
    fn def(&self) -> &ToolDef {
        &self.def
    }

    async fn protected_resource_ownership(
        &self,
        adapter_id: &str,
        args: &Value,
    ) -> ProtectedResourceOwnership {
        if adapter_id == "browser_bound_input" {
            browser_resource_ownership(&self.engine, args)
        } else {
            ProtectedResourceOwnership::UserOwned
        }
    }

    async fn protected_resource_scope(
        &self,
        adapter_id: &str,
        args: &Value,
    ) -> Result<Option<Value>, String> {
        if adapter_id == "browser_bound_input" {
            browser_protected_resource_scope(&self.engine, args, "browser_click").await
        } else {
            Ok(None)
        }
    }

    async fn invoke(&self, args: Value) -> ToolResult {
        let (target_id, tab_id) = match (args.require_str("target_id"), args.require_str("tab_id"))
        {
            (Ok(t), Ok(tab)) => (t, tab),
            (Err(e), _) | (_, Err(e)) => return e,
        };
        let session = match require_explicit_session(&args) {
            Ok(s) => s,
            Err(e) => return e,
        };
        // 【補足】引数の組み合わせ検証。ref と座標のどちらか（両方でも可、その場合 ref 優先）が必須で、
        // 座標は x と y をそろえる。dom_event は要素オブジェクトが必要なので ref 必須。
        let route = args
            .opt_str("input_route")
            .unwrap_or_else(|| "trusted".into());
        if route != "trusted" && route != "dom_event" {
            return ToolResult::error(format!(
                "input_route must be \"trusted\" or \"dom_event\", got {route:?}"
            ));
        }
        let ext_ref = args.opt_str("ref");
        let coords = match (args.opt_f64("x"), args.opt_f64("y")) {
            (Some(x), Some(y)) => Some((x, y)),
            (None, None) => None,
            _ => return ToolResult::error("pass both x and y, or neither"),
        };
        if ext_ref.is_none() && coords.is_none() {
            return ToolResult::error("browser_click needs a ref or x/y coordinates");
        }
        if route == "dom_event" && ext_ref.is_none() {
            return ToolResult::error("input_route=dom_event requires a ref");
        }

        // Resolve the ref BEFORE revalidation? No — revalidate first so a
        // stale binding refuses before we touch the page at all.
        // 参照を解決する前に再検証を行う。バインディングが
        // 古ければ、ページに一切触れる前に拒否するためである。
        let _mutation = match self
            .engine
            .lock_mutation(&session, &target_id, &tab_id)
            .await
        {
            Ok(guard) => guard,
            Err(refusal) => return refusal.to_tool_result(),
        };
        let validated = match self
            .engine
            .revalidate_for_mutation(&session, &target_id, Some(&tab_id))
            .await
        {
            Ok(v) => v,
            Err(refusal) => return refusal.to_tool_result(),
        };
        // 【補足】独立したブラウザーウィンドウ（cdp_window_id あり）に trusted 入力を送るとき、プラットフォームが
        // 「背面のままでは信頼入力を届けられない」制約を報告したら、送信を試みる前に拒否する。
        // 拒否の detail で代替手段（dom_event + ref）を提示し、AI が自分で切り替えられるようにする。
        if route == "trusted" && validated.record.cdp_window_id.is_some() {
            if let Some(limitation) = self
                .engine
                .platform
                .standalone_trusted_input_background_limitation()
            {
                return BrowserRefusal::new(
                    BrowserRefusalCode::BrowserInputTrustUnavailable,
                    format!(
                        "{limitation}; use input_route=\"dom_event\" with a ref for a synthetic full-background click"
                    ),
                )
                .with_detail(json!({
                    "requested_route": "trusted",
                    "limitation": limitation,
                    "alternative_route": "dom_event",
                    "alternative_requires_ref": true,
                    "trusted_delivery_attempted": false,
                }))
                .to_tool_result();
            }
        }

        // Ref path: re-prove the ref's frame/document identity and get
        // the session (tab or contained OOPIF child) its node lives in.
        // 参照を使う経路では、フレームと文書の識別情報を再確認し、ノードの
        // 属するセッション（タブ自身か、その配下の OOPIF の子）を取得する。
        let (backend_node_id, frame_kind, cdp_session) = match &ext_ref {
            Some(r) => {
                let entry = match self
                    .engine
                    .store
                    .resolve_ref(&session, &target_id, &tab_id, r)
                {
                    Ok(entry) => entry,
                    Err(refusal) => return refusal.to_tool_result(),
                };
                // 【補足】semantic_v2 の ref は「可能な操作」を宣言している。click を宣言していない要素
                // （例: ただの見出しテキスト）へのクリックは誤操作とみなして拒否する。旧形式の ref は制限なし。
                if entry.semantic && !entry.actions.contains(&BrowserActionKind::Click) {
                    return BrowserRefusal::new(
                        BrowserRefusalCode::BrowserActionUnavailable,
                        format!("semantic ref {r} does not declare the click action"),
                    )
                    .to_tool_result();
                }
                let frame_session = match self
                    .engine
                    .frame_session_for_mutation(
                        &session,
                        &target_id,
                        &tab_id,
                        &validated,
                        &entry.frame,
                    )
                    .await
                {
                    Ok(s) => s,
                    Err(refusal) => return refusal.to_tool_result(),
                };
                (
                    Some(entry.backend_node_id),
                    Some(entry.frame.kind.as_str()),
                    frame_session,
                )
            }
            None => (None, None, validated.cdp_session.clone()),
        };

        let conn = &validated.conn;
        let cdp = cdp_session.as_str();

        // dom_event route: explicit opt-in only.
        // dom_event の経路は明示的に選択した場合に限る。
        if route == "dom_event" {
            // 【補足】dom_event 経路の手順:
            //   1. DOM.resolveNode で backendNodeId を JavaScript オブジェクト（objectId）に変換。失敗なら stale。
            //   2. （視覚効果のみ）要素を画面内にスクロールし、中心座標にカーソル演出を表示。
            //   3. Runtime.callFunctionOn でその要素の this.click() を実行。
            // 結果は effect: "unverifiable" とし、AI に状態を取り直して結果を確認するよう促す。
            let backend = backend_node_id.expect("checked above");
            let resolved = match conn
                .call(
                    Some(cdp),
                    "DOM.resolveNode",
                    json!({ "backendNodeId": backend }),
                )
                .await
            {
                Ok(v) => v,
                Err(_) => {
                    return BrowserRefusal::new(
                        BrowserRefusalCode::BrowserRefStale,
                        "the ref's node no longer resolves in the live page",
                    )
                    .to_tool_result()
                }
            };
            let object_id = match resolved
                .get("object")
                .and_then(|o| o.get("objectId"))
                .and_then(Value::as_str)
            {
                Some(o) => o.to_owned(),
                None => {
                    return BrowserRefusal::new(
                        BrowserRefusalCode::BrowserRefStale,
                        "the ref's node has no live object in the page",
                    )
                    .to_tool_result()
                }
            };
            // Cursor feedback is best-effort and visual-only. A missing box
            // must not turn a valid DOM-event action into a refusal.
            // カーソル表示は可能な範囲で行う視覚的なフィードバックに限られる。
            // 境界が得られなくても、有効な DOM イベント操作を拒否してはならない。
            let _ = conn
                .call(
                    Some(cdp),
                    "DOM.scrollIntoViewIfNeeded",
                    json!({ "backendNodeId": backend }),
                )
                .await;
            if let Ok(box_model) = conn
                .call(
                    Some(cdp),
                    "DOM.getBoxModel",
                    json!({ "backendNodeId": backend }),
                )
                .await
            {
                if let Some((x, y)) = quad_center(&box_model) {
                    self.engine
                        .visualize_browser_action(
                            &session,
                            &validated,
                            cdp,
                            x,
                            y,
                            BrowserVisualActionKind::Click,
                        )
                        .await;
                }
            }
            return match conn
                .call(
                    Some(cdp),
                    "Runtime.callFunctionOn",
                    json!({
                        "objectId": object_id,
                        "functionDeclaration": "function() { this.click(); }",
                    }),
                )
                .await
            {
                Ok(_) => ToolResult::text(format!(
                    "dispatched synthetic DOM click on {} in {tab_id}; application effect not \
                     verified (trust-gated controls may ignore untrusted events). Refresh page \
                     state and verify the expected postcondition",
                    ext_ref.as_deref().unwrap_or("?")
                ))
                .with_structured(json!({
                    "status": "ok",
                    "effect": "unverifiable",
                    "route": "dom_event",
                    "target_id": target_id,
                    "tab_id": tab_id,
                    "ref": ext_ref,
                    "frame": frame_kind,
                    "escalation": {
                        "recommended": "page",
                        "reason": "synthetic DOM dispatch cannot prove control activation; refresh page state and verify the expected postcondition",
                    },
                })),
                Err(e) => ToolResult::error(format!("DOM click failed: {e}")),
            };
        }

        // Trusted route: resolve a click point, then Input.dispatchMouseEvent.
        // 信頼された入力経路では、クリック位置を解決してから Input.dispatchMouseEvent を呼ぶ。
        let (x, y) = match (backend_node_id, coords) {
            (Some(backend), _) => {
                // Best effort scroll-into-view; ignore failure (older Chromium).
                // 対象が見える位置まで可能な範囲でスクロールする。古い Chromium で失敗しても無視する。
                let _ = conn
                    .call(
                        Some(cdp),
                        "DOM.scrollIntoViewIfNeeded",
                        json!({ "backendNodeId": backend }),
                    )
                    .await;
                let box_model = match conn
                    .call(
                        Some(cdp),
                        "DOM.getBoxModel",
                        json!({ "backendNodeId": backend }),
                    )
                    .await
                {
                    Ok(v) => v,
                    Err(_) => {
                        return BrowserRefusal::new(
                            BrowserRefusalCode::BrowserRefStale,
                            "the ref's node has no layout box — it left the DOM or is hidden",
                        )
                        .to_tool_result()
                    }
                };
                match quad_center(&box_model) {
                    Some(pt) => pt,
                    None => {
                        return BrowserRefusal::new(
                            BrowserRefusalCode::BrowserRefStale,
                            "the ref's node returned an unusable layout box",
                        )
                        .to_tool_result()
                    }
                }
            }
            (None, Some(pt)) => pt,
            (None, None) => unreachable!("validated above"),
        };

        // 【補足】trusted 経路の手順:
        //   1. クリック位置にカーソル演出を表示（ユーザーに何をしたか見せるため）。
        //   2. Emulation.setFocusEmulationEnabled(true) で、背面のタブでもフォーカスがあるように振る舞わせる。
        //      25ms 待ってから送信する（設定の反映待ち）。
        //   3. mousePressed → mouseReleased の 2 イベントを送る（＝1 回の左クリック）。
        //   4. 成否にかかわらずフォーカスエミュレーションを解除する（Java の finally に相当する後片付け）。
        //   5. 送信失敗なら拒否（合成イベントへ勝手に切り替えない）。解除だけ失敗した場合は、クリックが
        //      届いたか不明なので retryable: false で返し、二重クリックの自動再試行を防ぐ。
        self.engine
            .visualize_browser_action(
                &session,
                &validated,
                cdp,
                x,
                y,
                BrowserVisualActionKind::Click,
            )
            .await;

        if let Err(error) = conn
            .call(
                Some(cdp),
                "Emulation.setFocusEmulationEnabled",
                json!({ "enabled": true }),
            )
            .await
        {
            return BrowserRefusal::new(
                BrowserRefusalCode::BrowserInputTrustUnavailable,
                format!(
                    "the target tab could not enter CDP focus emulation for trusted input: {error}"
                ),
            )
            .to_tool_result();
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;

        let mut delivery_error = None;
        for (event_type, click_count) in [("mousePressed", 1), ("mouseReleased", 1)] {
            if let Err(error) = conn
                .call(
                    Some(cdp),
                    "Input.dispatchMouseEvent",
                    json!({
                        "type": event_type,
                        "x": x,
                        "y": y,
                        "button": "left",
                        "clickCount": click_count,
                    }),
                )
                .await
            {
                delivery_error = Some(error);
                break;
            }
        }
        let cleanup_error = conn
            .call(
                Some(cdp),
                "Emulation.setFocusEmulationEnabled",
                json!({ "enabled": false }),
            )
            .await
            .err();
        if let Some(error) = delivery_error {
            // Trusted input is the contract; we never silently fall back to
            // synthetic events. Focus emulation has already been unwound.
            // 契約上、信頼された入力を用い、合成イベントへ暗黙に切り替えることは
            // ない。ここに来るまでにフォーカスのエミュレーションは元に戻してある。
            return BrowserRefusal::new(
                BrowserRefusalCode::BrowserInputTrustUnavailable,
                format!(
                    "trusted Input route failed ({error}) — re-run with \
                     input_route=\"dom_event\" to explicitly request a synthetic click"
                ),
            )
            .to_tool_result();
        }
        if let Some(error) = cleanup_error {
            return BrowserRefusal::new(
                BrowserRefusalCode::BrowserInputTrustUnavailable,
                format!(
                    "trusted click was acknowledged but CDP focus emulation could not be restored ({error}); delivery is unknown and must not be retried automatically"
                ),
            )
            .with_detail(json!({ "delivery": "unknown", "retryable": false }))
            .to_tool_result();
        }
        ToolResult::text(format!("clicked ({x:.0}, {y:.0}) in {tab_id}")).with_structured(json!({
            "status": "ok",
            "route": "trusted",
            "target_id": target_id,
            "tab_id": tab_id,
            "ref": ext_ref,
            "frame": frame_kind,
            "x": x,
            "y": y,
        }))
    }
}

/// Center of the content quad from a `DOM.getBoxModel` result.
///
/// `DOM.getBoxModel` の結果に含まれる、コンテンツ領域を表す四角形の中心。
///
/// 【補足】CDP の content クアッドは [x1, y1, x2, y2, x3, y3, x4, y4] の 8 数値（4 頂点）。4 点の平均を
/// 中心とする（要素が回転・変形していても概ね中央を指す）。形式が想定外なら None。
fn quad_center(box_model: &Value) -> Option<(f64, f64)> {
    let quad = box_model.get("model")?.get("content")?.as_array()?;
    if quad.len() < 8 {
        return None;
    }
    let nums: Vec<f64> = quad.iter().filter_map(Value::as_f64).collect();
    if nums.len() < 8 {
        return None;
    }
    let xs = [nums[0], nums[2], nums[4], nums[6]];
    let ys = [nums[1], nums[3], nums[5], nums[7]];
    Some((xs.iter().sum::<f64>() / 4.0, ys.iter().sum::<f64>() / 4.0))
}

// ── browser_type ─────────────────────────────────────────────────────────────
// ブラウザーでテキスト入力を行う browser_type。

/// Editability check evaluated ON the ref's node (`this`), so focus is
/// verified against the node's own root — Document or ShadowRoot — and
/// behaves the same in the main frame, composed shadow DOM,
/// same-process iframes, and OOPIF child documents.
///
/// 編集可能かどうかは、参照先のノードそのもの（`this`）に対して調べる。ノード自身の
/// ルート（Document または ShadowRoot）を基準にフォーカスを検証するため、メインフレーム、
/// 合成されたシャドウ DOM、同一プロセスの iframe、OOPIF の子文書で同様に動作する。
///
/// 【補足】これは Rust 側の文字列定数で、中身はブラウザー内で実行される JavaScript 関数。
/// CDP の Runtime.callFunctionOn に渡すと、`this` が対象要素になる。true を返す条件は
/// 「その要素にフォーカスがあり、かつ編集可能（contentEditable、または無効/読取専用でない
/// textarea・テキスト系 input）」。行末の `\` は Rust の文字列内改行の継続記号。
const EDITABLE_AND_FOCUSED_CHECK: &str = "function() { \
    const root = this.getRootNode(); \
    const active = ('activeElement' in root) ? root.activeElement : null; \
    if (active !== this) return false; \
    if (this.isContentEditable) return true; \
    if (this.tagName === 'TEXTAREA') return !this.disabled && !this.readOnly; \
    if (this.tagName !== 'INPUT') return false; \
    return !this.disabled && !this.readOnly && \
        !['button','checkbox','color','file','hidden','image','radio','range','reset','submit']\
        .includes((this.type || 'text').toLowerCase()); \
}";

// 【補足】enter_focus_emulation() のポーリングで使う JavaScript。文書自体がフォーカスを持ち（hasFocus）、
// かつ対象要素がアクティブ要素になっていれば true。背面タブでも入力を受け付ける準備ができた合図。
const FOCUS_EMULATION_READY_CHECK: &str = "function() { \
    const root = this.getRootNode(); \
    const active = ('activeElement' in root) ? root.activeElement : null; \
    return document.hasFocus() && active === this; \
}";

// Select the element's whole content so the next insertion replaces it instead
// of appending. Returns the number of characters selected, or -1 when the node
// is not a shape we know how to select. Selection is the only clearing path
// that keeps input semantics intact: assigning `value` directly would skip the
// beforeinput/input events that frameworks bind their state to.
// 次に挿入するテキストが追記でなく置換になるよう、要素の内容全体を選択する。
// 選択した文字数を返し、選択方法が不明な種類のノードなら -1 を返す。入力時の
// 動作を保って既存の内容を消せるのは選択を使う方法だけで、`value` に直接代入すると
// フレームワークが状態の更新に利用する beforeinput と input のイベントが発生しなくなる。
const SELECT_ALL_IN_ELEMENT: &str = "function() { \
    if (this.tagName === 'INPUT' || this.tagName === 'TEXTAREA') { \
        const value = this.value || ''; \
        try { this.setSelectionRange(0, value.length); } catch (e) { \
            try { this.select(); } catch (_) { return -1; } \
        } \
        if (this.selectionStart !== 0 || this.selectionEnd !== value.length) return -1; \
        return Array.from(value).length; \
    } \
    if (this.isContentEditable) { \
        const root = this.getRootNode(); \
        const owner = ('getSelection' in root) ? root : this.ownerDocument; \
        const selection = owner.getSelection(); \
        if (!selection) return -1; \
        const range = this.ownerDocument.createRange(); \
        range.selectNodeContents(this); \
        selection.removeAllRanges(); \
        selection.addRange(range); \
        return Array.from(this.textContent || '').length; \
    } \
    return -1; \
}";

/// Put the element's entire content into the selection.
///
/// `browser_type` delivers through `Input.insertText` and the trusted key path,
/// and both insert at the caret. Without an explicit selection there is no way
/// to *set* a field that already holds text — a caller who tries ends up with
/// the old and the new value concatenated. Both delivery paths replace the
/// current selection, so selecting everything first turns "insert" into "set".
///
/// 要素の内容すべてを選択範囲に含める。
///
/// `browser_type` は `Input.insertText` と信頼されたキー入力の経路で配送し、
/// どちらもキャレットの位置に挿入する。明示的に選択しなければ、すでにテキストを
/// 含むフィールドの値を設定できず、新しい値は古い値の後ろにつながる。どちらの経路も
/// 現在の選択部分は置換するため、あらかじめ全選択すれば、挿入操作で値全体を設定できる。
///
/// 【補足】browser_type で replace=true のときに呼ばれる。戻り値は選択した文字数（Ok）か、
/// 選択できない要素だったときのエラー文（Err）。`Result<T, String>` は Java の
/// 「値を返すか例外を投げる」を戻り値で表したもの。`?` はエラーなら即座に呼び出し元へ返す。
async fn select_all_in_element(
    conn: &CdpConnection,
    cdp: &str,
    object_id: &str,
) -> Result<usize, String> {
    let selected = conn
        .call(
            Some(cdp),
            "Runtime.callFunctionOn",
            json!({
                "objectId": object_id,
                "functionDeclaration": SELECT_ALL_IN_ELEMENT,
                "returnByValue": true,
            }),
        )
        .await
        .map_err(|error| error.to_string())?;
    match selected["result"]["value"].as_i64() {
        Some(n) if n >= 0 => Ok(n as usize),
        _ => Err("the ref is not a text input, textarea, or contenteditable \
                  element, so its content cannot be selected for replacement"
            .into()),
    }
}

/// Establish Chromium's trusted-input focus state for an inactive tab.
///
/// Selection alone is not durable in a fully occluded window: without focus
/// emulation Chromium can accept `Input.insertText` while discarding the
/// selection, silently turning replacement back into append.
///
/// 非アクティブなタブで、Chromium の信頼された入力に必要なフォーカス状態を確立する。
///
/// 完全に隠れたウィンドウでは、選択を設定するだけでは維持できない。
/// フォーカスのエミュレーションなしでは、Chromium が `Input.insertText` を
/// 受け付けても選択を取り消し、置換のつもりの操作が暗黙の追記に戻ることがある。
///
/// 【補足】手順:
///   1. Emulation.setFocusEmulationEnabled(true) を有効化。
///   2. 最大 20 回（25ms 間隔）、DOM.focus で要素にフォーカスを当て、FOCUS_EMULATION_READY_CHECK で確認。
///   3. 準備完了なら 100ms 待ってからもう一度 DOM.focus して Ok を返す（状態の定着を待つ）。
///   4. 失敗やタイムアウトならエミュレーションを解除してから Err を返す（後片付けを残さない）。
/// 成功時のエミュレーション解除は呼び出し元（BrowserTypeTool::invoke）の責任。
async fn enter_focus_emulation(
    conn: &CdpConnection,
    cdp: &str,
    backend_node_id: i64,
    object_id: &str,
) -> Result<(), String> {
    conn.call(
        Some(cdp),
        "Emulation.setFocusEmulationEnabled",
        json!({ "enabled": true }),
    )
    .await
    .map_err(|error| error.to_string())?;

    let mut focus_error = None;
    for _ in 0..20 {
        if let Err(error) = conn
            .call(
                Some(cdp),
                "DOM.focus",
                json!({ "backendNodeId": backend_node_id }),
            )
            .await
        {
            focus_error = Some(error.to_string());
            break;
        }
        let ready = conn
            .call(
                Some(cdp),
                "Runtime.callFunctionOn",
                json!({
                    "objectId": object_id,
                    "functionDeclaration": FOCUS_EMULATION_READY_CHECK,
                    "returnByValue": true,
                }),
            )
            .await;
        if matches!(
            ready,
            Ok(ref value) if value["result"]["value"].as_bool() == Some(true)
        ) {
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            if let Err(error) = conn
                .call(
                    Some(cdp),
                    "DOM.focus",
                    json!({ "backendNodeId": backend_node_id }),
                )
                .await
            {
                focus_error = Some(error.to_string());
                break;
            }
            return Ok(());
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }

    let _ = conn
        .call(
            Some(cdp),
            "Emulation.setFocusEmulationEnabled",
            json!({ "enabled": false }),
        )
        .await;
    Err(format!(
        "the exact editable ref did not become focus-ready under CDP emulation{}",
        focus_error
            .map(|error| format!(": {error}"))
            .unwrap_or_default()
    ))
}

// 【補足】browser_type ツール。ref で指定した編集可能要素に文字を入力する。
//   - mode=insert_text（既定）: Input.insertText で一括挿入（IME 確定入力に近い）。
//   - mode=keystrokes: 1 文字ずつキーイベントを送る（キー入力に反応するページ向け）。
//   - replace=true: 先に内容を全選択してから入力し、値を「置き換え」る（空文字なら消去）。
// value への直接代入をしないのは、React 等のフレームワークが input イベントで状態を管理しており、
// 直接代入では画面上の値と内部状態がずれるため。
pub struct BrowserTypeTool {
    def: ToolDef,
    engine: Arc<BrowserEngine>,
}

impl BrowserTypeTool {
    pub fn new(engine: Arc<BrowserEngine>) -> Self {
        let def = ToolDef {
            name: "browser_type".into(),
            description: "Type text into an exactly-bound tab via the Input domain. \
                mode=\"insert_text\" (default) uses Input.insertText; \
                mode=\"keystrokes\" dispatches per-character key events. Both insert \
                at the caret, so typing into a field that already holds text appends \
                to it; pass replace=true to set the field instead, or to clear it by \
                typing an empty string. Pass a ref to an editable element from the \
                latest snapshot. A ref is required; heuristic bindings are refused."
                .into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "target_id": schema_target_id(),
                    "tab_id": schema_tab_id(),
                    "session": schema_session(),
                    "text": { "type": "string", "description": "Text to type." },
                    "ref": schema_ref(),
                    "mode": {
                        "type": "string",
                        "enum": ["insert_text", "keystrokes"],
                        "description": "insert_text (default): bulk Input.insertText. \
                            keystrokes: per-character Input.dispatchKeyEvent."
                    },
                    "replace": {
                        "type": "boolean",
                        "description": "false (default): insert at the caret, appending \
                            to whatever the field already holds. true: select the \
                            element's whole content first so the text replaces it — \
                            with an empty text this clears the field. Replacement goes \
                            through the selection, so beforeinput/input still fire and \
                            framework state stays consistent."
                    },
                },
                "required": ["target_id", "tab_id", "ref", "text"],
                "additionalProperties": true
            }),
            read_only: false,
            destructive: false,
            idempotent: false,
            open_world: true,
        };
        Self { def, engine }
    }
}

#[async_trait]
impl Tool for BrowserTypeTool {
    fn def(&self) -> &ToolDef {
        &self.def
    }

    async fn protected_resource_ownership(
        &self,
        adapter_id: &str,
        args: &Value,
    ) -> ProtectedResourceOwnership {
        if adapter_id == "browser_bound_input" {
            browser_resource_ownership(&self.engine, args)
        } else {
            ProtectedResourceOwnership::UserOwned
        }
    }

    async fn protected_resource_scope(
        &self,
        adapter_id: &str,
        args: &Value,
    ) -> Result<Option<Value>, String> {
        if adapter_id == "browser_bound_input" {
            browser_protected_resource_scope(&self.engine, args, "browser_type").await
        } else {
            Ok(None)
        }
    }

    async fn invoke(&self, args: Value) -> ToolResult {
        let (target_id, tab_id, text) = match (
            args.require_str("target_id"),
            args.require_str("tab_id"),
            args.require_str("text"),
        ) {
            (Ok(t), Ok(tab), Ok(x)) => (t, tab, x),
            (Err(e), _, _) | (_, Err(e), _) | (_, _, Err(e)) => return e,
        };
        let session = match require_explicit_session(&args) {
            Ok(s) => s,
            Err(e) => return e,
        };
        let mode = args.opt_str("mode").unwrap_or_else(|| "insert_text".into());
        if mode != "insert_text" && mode != "keystrokes" {
            return ToolResult::error(format!(
                "mode must be \"insert_text\" or \"keystrokes\", got {mode:?}"
            ));
        }
        let replace = args.opt_bool("replace").unwrap_or(false);

        let _mutation = match self
            .engine
            .lock_mutation(&session, &target_id, &tab_id)
            .await
        {
            Ok(guard) => guard,
            Err(refusal) => return refusal.to_tool_result(),
        };
        let validated = match self
            .engine
            .revalidate_for_mutation(&session, &target_id, Some(&tab_id))
            .await
        {
            Ok(v) => v,
            Err(refusal) => return refusal.to_tool_result(),
        };

        // 【補足】browser_type の全体の流れ:
        //   1. ロック取得と再検証（browser_navigate と同じ）。
        //   2. ref を解決し、semantic ref なら type 操作が宣言されているか確認。
        //   3. フレームの同一性を再確認し、要素が属する CDP セッション（タブ or OOPIF 子）を得る。
        //   4. DOM.focus → EDITABLE_AND_FOCUSED_CHECK で「フォーカス済みの編集可能要素」であることを確認。
        //   5. mode に応じて入力（insert_text / keystrokes）。replace なら事前に全選択。
        //   6. 届いた文字数（delivered_chars）を含めて結果を返す。途中失敗は retryable: false の拒否。
        let ext_ref = match args.require_str("ref") {
            Ok(value) => value,
            Err(error) => return error,
        };
        let entry = match self
            .engine
            .store
            .resolve_ref(&session, &target_id, &tab_id, &ext_ref)
        {
            Ok(e) => e,
            Err(refusal) => return refusal.to_tool_result(),
        };
        if entry.semantic && !entry.actions.contains(&BrowserActionKind::Type) {
            return BrowserRefusal::new(
                BrowserRefusalCode::BrowserActionUnavailable,
                format!("semantic ref {ext_ref} does not declare the type action"),
            )
            .to_tool_result();
        }
        // Re-prove the ref's frame identity; typing routes to the frame's
        // own session (tab, or the contained OOPIF child session).
        // 参照が属するフレームを再確認する。入力はそのフレーム自身の
        // セッション（タブか、その配下の OOPIF 子セッション）に送る。
        let cdp_session = match self
            .engine
            .frame_session_for_mutation(&session, &target_id, &tab_id, &validated, &entry.frame)
            .await
        {
            Ok(s) => s,
            Err(refusal) => return refusal.to_tool_result(),
        };
        let conn = &validated.conn;
        let cdp = cdp_session.as_str();

        if let Err(_e) = conn
            .call(
                Some(cdp),
                "DOM.focus",
                json!({ "backendNodeId": entry.backend_node_id }),
            )
            .await
        {
            return BrowserRefusal::new(
                BrowserRefusalCode::BrowserRefStale,
                "the ref's node can no longer be focused — re-snapshot the tab",
            )
            .to_tool_result();
        }
        // Frame- and shadow-aware editability check: evaluated on the
        // ref's own node so it works identically for the main document,
        // shadow roots (getRootNode().activeElement), same-process
        // iframes, and OOPIF child documents.
        // フレームとシャドウ DOM を考慮して編集可能かを確かめる。参照先のノードそのもの
        // に対して評価するため、メイン文書、シャドウルート（getRootNode().activeElement）、
        // 同一プロセスの iframe、OOPIF の子文書で同様に動作する。
        let object_id = match conn
            .call(
                Some(cdp),
                "DOM.resolveNode",
                json!({ "backendNodeId": entry.backend_node_id }),
            )
            .await
            .ok()
            .and_then(|resolved| {
                resolved
                    .get("object")
                    .and_then(|o| o.get("objectId"))
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            }) {
            Some(o) => o,
            None => {
                return BrowserRefusal::new(
                    BrowserRefusalCode::BrowserRefStale,
                    "the ref's node no longer resolves in the live page",
                )
                .to_tool_result()
            }
        };
        let editable = conn
            .call(
                Some(cdp),
                "Runtime.callFunctionOn",
                json!({
                    "objectId": object_id,
                    "functionDeclaration": EDITABLE_AND_FOCUSED_CHECK,
                    "returnByValue": true,
                }),
            )
            .await;
        if !matches!(
            editable,
            Ok(ref value) if value["result"]["value"].as_bool() == Some(true)
        ) {
            return BrowserRefusal::new(
                BrowserRefusalCode::BrowserInputTrustUnavailable,
                "the requested ref is not a focused editable element",
            )
            .to_tool_result();
        }

        // Give the recording a visual target before text delivery. Keep this
        // best-effort: editability/input semantics never depend on the overlay.
        // テキストを届ける前に、記録に表示できる視覚的な目標を与える。オーバーレイは
        // 可能な範囲で表示し、編集可否や入力の挙動がそれに依存することはない。
        let _ = conn
            .call(
                Some(cdp),
                "DOM.scrollIntoViewIfNeeded",
                json!({ "backendNodeId": entry.backend_node_id }),
            )
            .await;
        if let Ok(box_model) = conn
            .call(
                Some(cdp),
                "DOM.getBoxModel",
                json!({ "backendNodeId": entry.backend_node_id }),
            )
            .await
        {
            if let Some((x, y)) = quad_center(&box_model) {
                self.engine
                    .visualize_browser_action(
                        &session,
                        &validated,
                        cdp,
                        x,
                        y,
                        BrowserVisualActionKind::Type,
                    )
                    .await;
            }
        }

        // 【補足】文字数は `chars()`（Unicode のコードポイント単位）で数える。`len()` はバイト数なので
        // 日本語などのマルチバイト文字で数がずれる（Java の String.length() は UTF-16 単位なのでこれとも異なる）。
        // insert_text 分岐: replace ならフォーカスエミュレーション → 全選択 → 挿入（または Delete キー）→ 解除。
        let requested_chars = text.chars().count();
        let mut replaced_chars = 0usize;
        let (typed, delivered_chars) = if mode == "insert_text" {
            if replace {
                if let Err(detail) =
                    enter_focus_emulation(conn, cdp, entry.backend_node_id, &object_id).await
                {
                    return BrowserRefusal::new(
                        BrowserRefusalCode::BrowserInputTrustUnavailable,
                        format!(
                            "the inactive tab could not prepare trusted replacement input: {detail}"
                        ),
                    )
                    .to_tool_result();
                }
                match select_all_in_element(conn, cdp, &object_id).await {
                    Ok(n) => replaced_chars = n,
                    Err(detail) => {
                        let _ = conn
                            .call(
                                Some(cdp),
                                "Emulation.setFocusEmulationEnabled",
                                json!({ "enabled": false }),
                            )
                            .await;
                        return BrowserRefusal::new(
                            BrowserRefusalCode::BrowserActionUnavailable,
                            format!("replace=true could not select the ref's content: {detail}"),
                        )
                        .to_tool_result();
                    }
                }
            }
            // An empty insertText is a no-op, so "clear the field" needs an
            // explicit deletion of the selection we just made. Delete keeps the
            // same event path as typing; it is not a value assignment.
            // 空の insertText は何も変更しない。フィールドを空にするには、
            // 直前に選択した内容を明示的に削除する必要がある。Delete は通常の
            // テキスト入力と同じイベント経路を通り、値への直接代入にはならない。
            let mut call = if replace && text.is_empty() {
                if replaced_chars == 0 {
                    Ok(json!({}))
                } else {
                    match conn
                        .call(
                            Some(cdp),
                            "Input.dispatchKeyEvent",
                            json!({
                                "type": "keyDown",
                                "key": "Delete",
                                "code": "Delete",
                                "windowsVirtualKeyCode": 46,
                                "nativeVirtualKeyCode": 46,
                            }),
                        )
                        .await
                    {
                        Ok(_) => {
                            conn.call(
                                Some(cdp),
                                "Input.dispatchKeyEvent",
                                json!({
                                    "type": "keyUp",
                                    "key": "Delete",
                                    "code": "Delete",
                                    "windowsVirtualKeyCode": 46,
                                    "nativeVirtualKeyCode": 46,
                                }),
                            )
                            .await
                        }
                        Err(error) => Err(error),
                    }
                }
            } else {
                conn.call(Some(cdp), "Input.insertText", json!({ "text": text }))
                    .await
            };
            if replace {
                if let Err(error) = conn
                    .call(
                        Some(cdp),
                        "Emulation.setFocusEmulationEnabled",
                        json!({ "enabled": false }),
                    )
                    .await
                {
                    call = Err(error);
                }
            }
            match call {
                Ok(_) => (Ok(()), requested_chars),
                Err(error) => (Err(error), 0),
            }
        } else {
            // 【補足】ここから keystrokes 分岐。enter_focus_emulation() と同様のフォーカス準備を行い、
            // その後 1 文字ずつ keyDown → char → keyUp の 3 イベントを 15ms 間隔で送る。
            // 改行文字 '\n' は Enter キー（text は "\r"）として送る。途中で失敗したら、そこまでに届いた
            // 文字数（delivered）を記録して中断し、最後に必ずエミュレーションを解除する。
            if let Err(error) = conn
                .call(
                    Some(cdp),
                    "Emulation.setFocusEmulationEnabled",
                    json!({ "enabled": true }),
                )
                .await
            {
                return BrowserRefusal::new(
                    BrowserRefusalCode::BrowserInputTrustUnavailable,
                    format!(
                        "the inactive tab could not enter CDP focus emulation for trusted keystrokes: {error}"
                    ),
                )
                .to_tool_result();
            }
            let mut focus_ready = false;
            let mut focus_error = None;
            for _ in 0..20 {
                if let Err(error) = conn
                    .call(
                        Some(cdp),
                        "DOM.focus",
                        json!({ "backendNodeId": entry.backend_node_id }),
                    )
                    .await
                {
                    focus_error = Some(error);
                    break;
                }
                let ready = conn
                    .call(
                        Some(cdp),
                        "Runtime.callFunctionOn",
                        json!({
                            "objectId": object_id,
                            "functionDeclaration": FOCUS_EMULATION_READY_CHECK,
                            "returnByValue": true,
                        }),
                    )
                    .await;
                if matches!(
                    ready,
                    Ok(ref value) if value["result"]["value"].as_bool() == Some(true)
                ) {
                    focus_ready = true;
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
            if !focus_ready {
                let _ = conn
                    .call(
                        Some(cdp),
                        "Emulation.setFocusEmulationEnabled",
                        json!({ "enabled": false }),
                    )
                    .await;
                return BrowserRefusal::new(
                    BrowserRefusalCode::BrowserInputTrustUnavailable,
                    format!(
                        "the exact editable ref did not become focus-ready under CDP emulation{}",
                        focus_error
                            .as_ref()
                            .map(|error| format!(": {error}"))
                            .unwrap_or_default()
                    ),
                )
                .to_tool_result();
            }
            // Chromium acknowledges focus emulation before every renderer's
            // trusted-input path is ready. Edge on Linux can otherwise drop
            // the first one or two characters while still returning success.
            // Chromium はすべてのレンダラーの信頼された入力経路が使えるようになる前に、
            // フォーカスのエミュレーションを有効にした旨を返す。Linux の Edge では、
            // これを考慮しないと成功を返しながら最初の1～2文字を取りこぼすことがある。
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            if let Err(error) = conn
                .call(
                    Some(cdp),
                    "DOM.focus",
                    json!({ "backendNodeId": entry.backend_node_id }),
                )
                .await
            {
                let _ = conn
                    .call(
                        Some(cdp),
                        "Emulation.setFocusEmulationEnabled",
                        json!({ "enabled": false }),
                    )
                    .await;
                return BrowserRefusal::new(
                    BrowserRefusalCode::BrowserRefStale,
                    format!("the exact editable ref became stale before trusted typing: {error}"),
                )
                .to_tool_result();
            }
            // Select AFTER the last DOM.focus above: re-focusing a node drops
            // the selection again, so selecting any earlier would silently
            // degrade replace=true back to append.
            // 上で最後に DOM.focus を呼んだ後に選択する。ノードへフォーカスを移し直すと
            // 選択が解除されるので、先に選択してしまうと replace=true が実際には追記になる。
            if replace {
                match select_all_in_element(conn, cdp, &object_id).await {
                    Ok(n) => replaced_chars = n,
                    Err(detail) => {
                        // Leave focus emulation the way we found it, exactly as
                        // the other early returns in this branch do.
                        // この分岐のほかの早期 return と同様に、フォーカスのエミュレーションを元の状態に戻す。
                        let _ = conn
                            .call(
                                Some(cdp),
                                "Emulation.setFocusEmulationEnabled",
                                json!({ "enabled": false }),
                            )
                            .await;
                        return BrowserRefusal::new(
                            BrowserRefusalCode::BrowserActionUnavailable,
                            format!("replace=true could not select the ref's content: {detail}"),
                        )
                        .to_tool_result();
                    }
                }
            }
            let mut result = Ok(());
            let mut delivered = 0;
            // No characters to type means the selection has to go away by
            // itself; the loop below would leave the old content selected but
            // present, and "cleared" would be a false report.
            // 入力する文字が一つもない場合には、選択範囲を別途削除する必要がある。後続の
            // ループだけでは古い内容が選択されたまま残り、「消去した」という報告が誤りになる。
            if replace && text.is_empty() && replaced_chars > 0 {
                for phase in ["keyDown", "keyUp"] {
                    if let Err(error) = conn
                        .call(
                            Some(cdp),
                            "Input.dispatchKeyEvent",
                            json!({
                                "type": phase,
                                "key": "Delete",
                                "code": "Delete",
                                "windowsVirtualKeyCode": 46,
                                "nativeVirtualKeyCode": 46,
                            }),
                        )
                        .await
                    {
                        result = Err(error);
                        break;
                    }
                }
            }
            for ch in text.chars() {
                let (key, key_text) = if ch == '\n' {
                    ("Enter".to_string(), "\r".to_string())
                } else {
                    (ch.to_string(), ch.to_string())
                };
                let down = conn
                    .call(
                        Some(cdp),
                        "Input.dispatchKeyEvent",
                        json!({ "type": "keyDown", "key": key }),
                    )
                    .await;
                let character = if down.is_ok() {
                    conn.call(
                        Some(cdp),
                        "Input.dispatchKeyEvent",
                        json!({
                            "type": "char",
                            "key": key,
                            "text": key_text,
                            "unmodifiedText": key_text,
                        }),
                    )
                    .await
                } else {
                    Ok(json!({}))
                };
                let up = conn
                    .call(
                        Some(cdp),
                        "Input.dispatchKeyEvent",
                        json!({ "type": "keyUp", "key": key }),
                    )
                    .await;
                if let Err(e) = down.and(character).and(up) {
                    result = Err(e);
                    break;
                }
                delivered += 1;
                tokio::time::sleep(std::time::Duration::from_millis(15)).await;
            }
            if let Err(error) = conn
                .call(
                    Some(cdp),
                    "Emulation.setFocusEmulationEnabled",
                    json!({ "enabled": false }),
                )
                .await
            {
                result = Err(error);
            }
            (result, delivered)
        };

        match typed {
            Ok(()) => ToolResult::text(if replace {
                format!(
                    "typed {requested_chars} char(s) into {tab_id}, replacing \
                     {replaced_chars} char(s)"
                )
            } else {
                format!("typed {requested_chars} char(s) into {tab_id}")
            })
            .with_structured(json!({
                "status": "ok",
                "target_id": target_id,
                "tab_id": tab_id,
                "ref": ext_ref,
                "frame": entry.frame.kind.as_str(),
                "mode": mode,
                "chars": requested_chars,
                "requested_chars": requested_chars,
                "delivered_chars": delivered_chars,
                // Report what was displaced, not just what was sent: a caller
                // that asked to replace needs to distinguish "set an empty
                // field" from "overwrote something" without re-reading the page.
                // 送った内容だけでなく、置き換えた内容についても報告する。置換を
                // 要求した呼び出し元は、ページを読み直さずに、空だったフィールドを
                // 設定したのか、既存の内容を上書きしたのかを区別する必要がある。
                "replace": replace,
                "replaced_chars": replaced_chars,
            })),
            Err(e) => BrowserRefusal::new(
                BrowserRefusalCode::BrowserInputIncomplete,
                format!(
                    "trusted Input typing stopped after {delivered_chars} of {requested_chars} character(s): {e}"
                ),
            )
            .with_detail(json!({
                "requested_chars": requested_chars,
                "delivered_chars": delivered_chars,
                "retryable": false,
            }))
            .to_tool_result(),
        }
    }
}

// ── browser_dialog ──────────────────────────────────────────────────────────
// ブラウザーページのダイアログを扱う browser_dialog。

// 【補足】browser_dialog ツール。ページの JavaScript が出す alert / confirm / prompt / beforeunload
// ダイアログを調べたり（inspect）、OK（accept）/ キャンセル（dismiss）で閉じたりする。
// ダイアログが開いている間はページ操作が止まるため、AI がこれを解消できないと先へ進めない。
// 二段階の使い方: inspect で dialog_id（"dialog-<世代番号>"）を受け取り、accept/dismiss でその id を渡す。
// id が現在のダイアログと一致しなければ拒否し、別のダイアログを誤って閉じる事故を防ぐ。
// ブラウザー自体の権限確認 UI やファイル選択ダイアログは対象外。
pub struct BrowserDialogTool {
    def: ToolDef,
    engine: Arc<BrowserEngine>,
}

impl BrowserDialogTool {
    pub fn new(engine: Arc<BrowserEngine>) -> Self {
        Self {
            def: ToolDef {
                name: "browser_dialog".into(),
                description: "Inspect or resolve a page-owned JavaScript alert, confirm, prompt, or beforeunload dialog on one exactly-bound tab. This never handles browser permission UI, extension UI, native dialogs, or file pickers. Inspect returns an opaque dialog_id; accept/dismiss require that exact current id. Resolution defaults to background delivery; Linux callers must explicitly request foreground delivery because Chromium's native modal cannot be resolved there without changing foreground posture.".into(),
                input_schema: json!({
                    "type": "object",
                    "properties": {
                        "target_id": schema_target_id(),
                        "tab_id": schema_tab_id(),
                        "session": schema_session(),
                        "action": { "type": "string", "enum": ["inspect", "accept", "dismiss"] },
                        "dialog_id": { "type": "string", "description": "Opaque current dialog generation returned by action=inspect." },
                        "prompt_text": { "type": "string", "description": "Sensitive response text, valid only when accepting a prompt dialog." },
                        "delivery_mode": {
                            "type": "string",
                            "enum": ["background", "foreground"],
                            "default": "background",
                            "description": "Requested foreground posture for accept/dismiss. Linux Chromium requires foreground; inspect is read-only."
                        }
                    },
                    "required": ["target_id", "tab_id", "action"],
                    "additionalProperties": true
                }),
                read_only: false,
                destructive: false,
                idempotent: false,
                open_world: true,
            },
            engine,
        }
    }
}

#[async_trait]
impl Tool for BrowserDialogTool {
    fn def(&self) -> &ToolDef {
        &self.def
    }

    async fn protected_resource_ownership(
        &self,
        adapter_id: &str,
        args: &Value,
    ) -> ProtectedResourceOwnership {
        if matches!(
            adapter_id,
            "private_observation" | "browser_consequential_action"
        ) {
            browser_resource_ownership(&self.engine, args)
        } else {
            ProtectedResourceOwnership::UserOwned
        }
    }

    async fn protected_resource_scope(
        &self,
        adapter_id: &str,
        args: &Value,
    ) -> Result<Option<Value>, String> {
        if matches!(
            adapter_id,
            "private_observation" | "browser_consequential_action"
        ) {
            browser_protected_resource_scope(&self.engine, args, "browser_dialog").await
        } else {
            Ok(None)
        }
    }

    async fn invoke(&self, args: Value) -> ToolResult {
        let (target_id, tab_id, action) = match (
            args.require_str("target_id"),
            args.require_str("tab_id"),
            args.require_str("action"),
        ) {
            (Ok(target), Ok(tab), Ok(action)) => (target, tab, action),
            (Err(error), _, _) | (_, Err(error), _) | (_, _, Err(error)) => return error,
        };
        if !matches!(action.as_str(), "inspect" | "accept" | "dismiss") {
            return ToolResult::error("action must be inspect, accept, or dismiss");
        }
        let delivery_mode = args
            .opt_str("delivery_mode")
            .unwrap_or_else(|| "background".into());
        if !matches!(delivery_mode.as_str(), "background" | "foreground") {
            return ToolResult::error("delivery_mode must be background or foreground");
        }
        let session = match require_explicit_session(&args) {
            Ok(session) => session,
            Err(error) => return error,
        };
        let _mutation = match self
            .engine
            .lock_mutation(&session, &target_id, &tab_id)
            .await
        {
            Ok(guard) => guard,
            Err(refusal) => return refusal.to_tool_result(),
        };
        let validated = match self
            .engine
            .revalidate_for_mutation(&session, &target_id, Some(&tab_id))
            .await
        {
            Ok(validated) => validated,
            Err(refusal) => return refusal.to_tool_result(),
        };
        // 【補足】`cfg!(target_os = "linux")` はコンパイル対象 OS が Linux なら true になる定数式。
        // Linux の Chromium ではネイティブのモーダルを前面化なしに閉じられないため、background 指定なら拒否し、
        // foreground を明示して再試行するよう促す（ユーザーの画面を勝手に切り替えないため）。
        if cfg!(target_os = "linux") && action != "inspect" && delivery_mode == "background" {
            return BrowserRefusal::new(
                BrowserRefusalCode::BrowserInputTrustUnavailable,
                "Chromium's native JavaScript modal cannot be resolved on Linux without changing foreground posture; retry with delivery_mode=\"foreground\"",
            )
            .with_detail(json!({ "supported_delivery_mode": "foreground" }))
            .to_tool_result();
        }
        let conn = &validated.conn;
        let cdp_session = validated.cdp_session.as_str();
        let cdp_target_id = validated.tab.cdp_target_id.as_str();
        // 【補足】ダイアログの開閉は CDP のイベント（Page.javascriptDialogOpening 等）でしか分からない。
        // そのため初回はこのタブをダイアログ監視対象として登録し、Page.enable でイベント配信を有効にする。
        // 以降は cdp_ws.rs の接続がイベントを受けてダイアログ状態（dialog_state）を更新している。
        // yield_now() は他の非同期タスクに一度実行を譲り、受信済みイベントの処理を先に進めさせるため。
        if conn.dialog_state(cdp_target_id).is_none() && !conn.has_dialog_session(cdp_target_id) {
            // Register before Page.enable so an opening event delivered before
            // the command reply is still attributed to the exact target.
            // Page.enable の前に登録し、コマンドの応答より先に届いたダイアログの
            // 開始イベントも、指定されたターゲットに正しく対応付ける。
            conn.register_dialog_session(cdp_session, cdp_target_id);
            if let Err(error) = conn.call(Some(cdp_session), "Page.enable", json!({})).await {
                if conn.dialog_state(cdp_target_id).is_none() {
                    conn.unregister_dialog_session(cdp_session, cdp_target_id);
                    return BrowserRefusal::new(
                        BrowserRefusalCode::BrowserActionUnavailable,
                        format!("the exact tab does not expose JavaScript dialog events: {error}"),
                    )
                    .to_tool_result();
                }
            }
            tokio::task::yield_now().await;
        }

        // 【補足】ダイアログがない場合: inspect なら present: false を正常応答、accept/dismiss なら拒否。
        let Some(dialog) = conn.dialog_state(cdp_target_id) else {
            return if action == "inspect" {
                ToolResult::text(format!(
                    "no page-owned JavaScript dialog is open in {tab_id}"
                ))
                .with_structured(json!({
                    "status": "ok", "target_id": target_id, "tab_id": tab_id,
                    "present": false
                }))
            } else {
                BrowserRefusal::new(
                    BrowserRefusalCode::BrowserActionUnavailable,
                    "no current page-owned JavaScript dialog exists on the exact tab",
                )
                .to_tool_result()
            };
        };
        let dialog_id = format!("dialog-{}", dialog.generation);
        if action == "inspect" {
            return ToolResult::text(format!("{} dialog is open in {tab_id}", dialog.kind))
                .with_structured(json!({
                    "status": "ok", "target_id": target_id, "tab_id": tab_id,
                    "present": true, "dialog_id": dialog_id, "kind": dialog.kind
                }));
        }

        let supplied_id = match args.require_str("dialog_id") {
            Ok(id) => id,
            Err(error) => return error,
        };
        if supplied_id != dialog_id {
            return BrowserRefusal::new(
                BrowserRefusalCode::BrowserActionUnavailable,
                "the dialog capability is stale or belongs to another dialog",
            )
            .to_tool_result();
        }
        // 【補足】prompt_text は prompt ダイアログを accept するときだけ有効（入力欄に入れる文字列）。
        // CDP の Page.handleJavaScriptDialog で閉じ、成功したらその世代のダイアログ状態を消去する。
        let prompt_text = args.opt_str("prompt_text");
        if prompt_text.is_some() && (action != "accept" || dialog.kind != "prompt") {
            return ToolResult::error("prompt_text is valid only when accepting a prompt dialog");
        }
        let mut params = json!({ "accept": action == "accept" });
        if let Some(text) = prompt_text {
            params["promptText"] = Value::String(text);
        }
        match conn
            .call(
                Some(&dialog.session_id),
                "Page.handleJavaScriptDialog",
                params,
            )
            .await
        {
            Ok(_) => {
                conn.clear_dialog_state(cdp_target_id, dialog.generation);
                ToolResult::text(format!("{action}ed {} dialog in {tab_id}", dialog.kind))
                    .with_structured(json!({
                        "status": "ok", "target_id": target_id, "tab_id": tab_id,
                        "dialog_id": dialog_id, "kind": dialog.kind, "action": action
                    }))
            }
            Err(error) => BrowserRefusal::new(
                BrowserRefusalCode::BrowserActionUnavailable,
                format!("the exact JavaScript dialog could not be resolved: {error}"),
            )
            .to_tool_result(),
        }
    }
}

// ── browser_set_input_files ─────────────────────────────────────────────────
// ファイル入力を設定する browser_set_input_files。

// 【補足】browser_set_input_files ツール。`<input type=file>` 要素に、ローカルファイルを CDP の
// DOM.setFileInputFiles で直接設定する（OS のファイル選択ダイアログを開かずにアップロード準備ができる）。
// 任意のファイルをブラウザーに渡せる強い操作なので、パスの検証（validated_upload_paths）と
// 要素が本当に file input かの確認を厳しく行う。結果にはローカルパスを含めない（情報漏えい防止）。
pub struct BrowserSetInputFilesTool {
    def: ToolDef,
    engine: Arc<BrowserEngine>,
}

impl BrowserSetInputFilesTool {
    pub fn new(engine: Arc<BrowserEngine>) -> Self {
        Self {
            def: ToolDef {
                name: "browser_set_input_files".into(),
                description: "Assign one or more explicit absolute local files to an exact live <input type=file> ref through CDP. This bypasses native file pickers, rejects symlinks and non-regular files, and never returns local paths.".into(),
                input_schema: json!({
                    "type": "object",
                    "properties": {
                        "target_id": schema_target_id(),
                        "tab_id": schema_tab_id(),
                        "session": schema_session(),
                        "ref": schema_ref(),
                        "files": {
                            "type": "array", "minItems": 1, "maxItems": 32,
                            "items": { "type": "string", "description": "Absolute path to one local regular file." }
                        }
                    },
                    "required": ["target_id", "tab_id", "ref", "files"],
                    "additionalProperties": true
                }),
                read_only: false,
                destructive: false,
                idempotent: false,
                open_world: true,
            },
            engine,
        }
    }
}

// 【補足】アップロード対象パスの検証。条件:
//   1. files は 1〜32 件の文字列配列。
//   2. 各パスは絶対パスで、実在する通常ファイル（シンボリックリンクやディレクトリは不可）。
//      symlink_metadata はリンクをたどらずにリンク自身の情報を返すので、リンクを確実に検出できる。
//   3. canonicalize で正規化した絶対パス（.. などを解決したもの）を返す。
// シンボリックリンクを拒否するのは、許可したつもりのパスから別の機密ファイルへ誘導される攻撃を防ぐため。
// 戻り値の `.collect()` は `Iterator<Item = Result<..>>` を `Result<Vec<..>>` にまとめ、1 件でも
// Err があればその Err を返す（Rust の便利な変換）。
fn validated_upload_paths(args: &Value) -> Result<Vec<String>, ToolResult> {
    let Some(files) = args.get("files").and_then(Value::as_array) else {
        return Err(ToolResult::error(
            "files must be a non-empty array of absolute paths",
        ));
    };
    if files.is_empty() || files.len() > 32 {
        return Err(ToolResult::error(
            "files must contain between 1 and 32 paths",
        ));
    }
    files
        .iter()
        .map(|value| {
            let raw = value
                .as_str()
                .ok_or_else(|| ToolResult::error("every files entry must be a string"))?;
            let path = std::path::Path::new(raw);
            if !path.is_absolute() {
                return Err(ToolResult::error("every upload path must be absolute"));
            }
            let metadata = std::fs::symlink_metadata(path)
                .map_err(|_| ToolResult::error("an approved upload path does not exist"))?;
            if metadata.file_type().is_symlink() || !metadata.is_file() {
                return Err(ToolResult::error(
                    "upload paths must name regular files directly, not links or directories",
                ));
            }
            std::fs::canonicalize(path)
                .map(|path| path.to_string_lossy().into_owned())
                .map_err(|_| ToolResult::error("an upload path could not be canonicalized"))
        })
        .collect()
}

#[async_trait]
impl Tool for BrowserSetInputFilesTool {
    fn def(&self) -> &ToolDef {
        &self.def
    }

    async fn invoke(&self, args: Value) -> ToolResult {
        let (target_id, tab_id, ext_ref) = match (
            args.require_str("target_id"),
            args.require_str("tab_id"),
            args.require_str("ref"),
        ) {
            (Ok(target), Ok(tab), Ok(ext_ref)) => (target, tab, ext_ref),
            (Err(error), _, _) | (_, Err(error), _) | (_, _, Err(error)) => return error,
        };
        let files = match validated_upload_paths(&args) {
            Ok(files) => files,
            Err(error) => return error,
        };
        let session = match require_explicit_session(&args) {
            Ok(session) => session,
            Err(error) => return error,
        };
        let _mutation = match self
            .engine
            .lock_mutation(&session, &target_id, &tab_id)
            .await
        {
            Ok(guard) => guard,
            Err(refusal) => return refusal.to_tool_result(),
        };
        let validated = match self
            .engine
            .revalidate_for_mutation(&session, &target_id, Some(&tab_id))
            .await
        {
            Ok(validated) => validated,
            Err(refusal) => return refusal.to_tool_result(),
        };
        let entry = match self
            .engine
            .store
            .resolve_ref(&session, &target_id, &tab_id, &ext_ref)
        {
            Ok(entry) => entry,
            Err(refusal) => return refusal.to_tool_result(),
        };
        if entry.semantic && !entry.actions.contains(&BrowserActionKind::Upload) {
            return BrowserRefusal::new(
                BrowserRefusalCode::BrowserActionUnavailable,
                "the semantic ref is not a file-upload control",
            )
            .to_tool_result();
        }
        let cdp_session = match self
            .engine
            .frame_session_for_mutation(&session, &target_id, &tab_id, &validated, &entry.frame)
            .await
        {
            Ok(session) => session,
            Err(refusal) => return refusal.to_tool_result(),
        };
        let described = match validated
            .conn
            .call(
                Some(&cdp_session),
                "DOM.describeNode",
                json!({ "backendNodeId": entry.backend_node_id }),
            )
            .await
        {
            Ok(node) => node,
            Err(_) => {
                return BrowserRefusal::new(
                    BrowserRefusalCode::BrowserRefStale,
                    "the upload ref no longer resolves in the live page",
                )
                .to_tool_result()
            }
        };
        // 【補足】DOM.describeNode の attributes は ["name1", "value1", "name2", "value2", ...] という平坦な配列。
        // chunks_exact(2) で 2 個ずつ組にして type="file" があるかを調べる。タグ名・属性は大小文字を区別しない。
        // semantic ref の宣言だけでなく、実際のライブ DOM でも file input であることを確認する二重チェック。
        let node = &described["node"];
        let attributes = node["attributes"].as_array().cloned().unwrap_or_default();
        let is_file_input = node["nodeName"]
            .as_str()
            .is_some_and(|name| name.eq_ignore_ascii_case("input"))
            && attributes.chunks_exact(2).any(|pair| {
                pair[0]
                    .as_str()
                    .is_some_and(|name| name.eq_ignore_ascii_case("type"))
                    && pair[1]
                        .as_str()
                        .is_some_and(|value| value.eq_ignore_ascii_case("file"))
            });
        if !is_file_input {
            return BrowserRefusal::new(
                BrowserRefusalCode::BrowserActionUnavailable,
                "the live ref is not an input[type=file] element",
            )
            .to_tool_result();
        }
        match validated
            .conn
            .call(
                Some(&cdp_session),
                "DOM.setFileInputFiles",
                json!({ "backendNodeId": entry.backend_node_id, "files": files }),
            )
            .await
        {
            Ok(_) => ToolResult::text(format!("assigned {} file(s) in {tab_id}", files.len()))
                .with_structured(json!({
                    "status": "ok", "target_id": target_id, "tab_id": tab_id,
                    "ref": ext_ref, "frame": entry.frame.kind.as_str(), "file_count": files.len()
                })),
            Err(error) => BrowserRefusal::new(
                BrowserRefusalCode::BrowserActionUnavailable,
                format!("the browser refused the exact file input assignment: {error}"),
            )
            .to_tool_result(),
        }
    }
}

// 【補足】単体テスト。実ブラウザーは使わず、MockPlatform（偽の OS アダプター）と BrowserEngine を組み合わせ、
// 「CDP 通信に進む前の段階」で正しく拒否・エラーになるかを中心に検証する。
// 拒否（refusal）は `structured_content["refusal"]["code"]` に入る安定したコードで判定する。
// `#[tokio::test]` は非同期テストを tokio ランタイム上で実行する指定（async fn をテストできるようにする）。
#[cfg(test)]
mod tests {
    use super::*;
    use crate::browser::platform::{BrowserPlatform, PrepareOutcome, PrepareRequest};
    use crate::browser::types::{
        BrowserClassification, BrowserEngineFamily, BrowserProduct, NativeWindowInfo,
        OwnedEndpoint, ProcessFingerprint,
    };

    /// Minimal adapter: pid 1 is a CDP-capable browser with no endpoint
    /// (setup required); pid 2 is not a browser; pid 3 is Safari-like
    /// (browser, no CDP). Prepare requires consent.
    ///
    /// 最小限のテスト用アダプター。PID 1 は CDP に対応するがエンドポイントが
    /// なく、セットアップが必要なブラウザー。PID 2 はブラウザー以外、
    /// PID 3 は Safari に似た CDP 非対応のブラウザーである。準備には同意が必要。
    struct MockPlatform;

    #[async_trait]
    impl BrowserPlatform for MockPlatform {
        async fn classify_browser(
            &self,
            pid: i64,
        ) -> Result<BrowserClassification, BrowserRefusal> {
            Ok(match pid {
                1 => BrowserClassification {
                    is_browser: true,
                    engine: BrowserEngineFamily::Chromium,
                    product_kind: BrowserProduct::GoogleChrome,
                    product: Some("MockChrome".into()),
                    channel: Some("stable".into()),
                    supports_cdp: true,
                },
                3 => BrowserClassification {
                    is_browser: true,
                    engine: BrowserEngineFamily::Webkit,
                    product_kind: BrowserProduct::Safari,
                    product: Some("MockSafari".into()),
                    channel: None,
                    supports_cdp: false,
                },
                4 => BrowserClassification {
                    is_browser: true,
                    engine: BrowserEngineFamily::Gecko,
                    product_kind: BrowserProduct::Firefox,
                    product: Some("MockFirefox".into()),
                    channel: None,
                    supports_cdp: false,
                },
                _ => BrowserClassification {
                    is_browser: false,
                    engine: BrowserEngineFamily::Unknown,
                    product_kind: BrowserProduct::Other,
                    product: None,
                    channel: None,
                    supports_cdp: false,
                },
            })
        }

        async fn native_window(
            &self,
            pid: i64,
            window_id: u64,
        ) -> Result<NativeWindowInfo, BrowserRefusal> {
            assert!(
                !matches!(pid, 3 | 4),
                "unsupported browser engines must refuse before native-window probing"
            );
            use crate::browser::types::{NativeOwnershipMethod, NativeOwnershipProof, Rect};
            Ok(NativeWindowInfo {
                pid,
                window_id,
                title: "Mock - Chrome".into(),
                bounds: Rect::new(0.0, 0.0, 800.0, 600.0),
                geometry_exact: true,
                ownership: NativeOwnershipProof {
                    method: NativeOwnershipMethod::WindowServerOwner,
                    owner_pid: pid,
                    detail: None,
                },
            })
        }

        async fn is_only_exact_native_window(
            &self,
            _pid: i64,
            _window_id: u64,
        ) -> Result<Option<bool>, BrowserRefusal> {
            Ok(Some(true))
        }

        async fn discover_owned_endpoint(
            &self,
            _pid: i64,
        ) -> Result<Option<OwnedEndpoint>, BrowserRefusal> {
            Ok(None)
        }

        async fn process_fingerprint(
            &self,
            pid: i64,
        ) -> Result<ProcessFingerprint, BrowserRefusal> {
            Ok(ProcessFingerprint {
                pid,
                start_time: Some(1),
                executable: None,
            })
        }

        async fn prepare_endpoint(
            &self,
            _request: PrepareRequest,
        ) -> Result<PrepareOutcome, BrowserRefusal> {
            Err(BrowserRefusal::new(
                BrowserRefusalCode::BrowserRequiresSetup,
                "mock endpoint needs acting setup",
            ))
        }
    }

    fn engine() -> Arc<BrowserEngine> {
        BrowserEngine::new(Arc::new(MockPlatform))
    }

    fn structured(result: &ToolResult) -> &Value {
        result
            .structured_content
            .as_ref()
            .expect("structured content")
    }

    // 【補足】MCP のツール注釈（read_only / destructive / idempotent / open_world）とスキーマの既定値を検証する。
    // 注釈はクライアントが承認 UI を出すかの判断に使うため、変更系ツールが read_only を名乗らないことが重要。
    // browser_prepare に consent / approval_token 等の引数がないこと＝許可は引数でなく実行時の権限で決まることも確認する。
    #[test]
    fn tool_annotations_and_schemas() {
        let e = engine();
        let state = GetBrowserStateTool::new(e.clone());
        assert!(
            state.def().read_only,
            "get_browser_state must be strictly read-only"
        );
        assert!(state.def().idempotent);
        assert_eq!(
            state.def().input_schema["properties"]["include_screenshot"]["default"],
            false
        );

        let prepare = BrowserPrepareTool::new(e.clone());
        assert!(prepare.def().destructive);
        assert!(!prepare.def().idempotent);
        let prepare_properties = prepare.def().input_schema["properties"]
            .as_object()
            .expect("browser_prepare properties");
        assert!(!prepare_properties.contains_key("consent"));
        assert!(!prepare_properties.contains_key("allow_restart"));
        assert!(!prepare_properties.contains_key("approval_token"));

        let dialog = BrowserDialogTool::new(e.clone());
        assert_eq!(
            dialog.def().input_schema["properties"]["delivery_mode"]["default"],
            "background"
        );

        for (def, name) in [
            (
                BrowserPrepareTool::new(e.clone()).def().clone(),
                "browser_prepare",
            ),
            (
                BrowserNavigateTool::new(e.clone()).def().clone(),
                "browser_navigate",
            ),
            (
                BrowserClickTool::new(e.clone()).def().clone(),
                "browser_click",
            ),
            (
                BrowserTypeTool::new(e.clone()).def().clone(),
                "browser_type",
            ),
            (
                BrowserDialogTool::new(e.clone()).def().clone(),
                "browser_dialog",
            ),
            (
                BrowserSetInputFilesTool::new(e.clone()).def().clone(),
                "browser_set_input_files",
            ),
            (
                BrowserDownloadTool::new(e.clone()).def().clone(),
                "browser_download",
            ),
            (
                BrowserPointerTool::new(e.clone()).def().clone(),
                "browser_pointer",
            ),
        ] {
            assert_eq!(def.name, name);
            assert!(!def.read_only, "{name} is a mutation");
            assert!(def.input_schema["properties"].is_object(), "{name} schema");
        }
        // Every browser mutation can affect web or browser state outside the
        // client, even when the immediate delivery route is local CDP.
        // ブラウザーでの変更は、直近の配送経路がローカルの CDP であっても、
        // クライアントの外にある Web またはブラウザーの状態に影響し得る。
        for def in [
            BrowserPrepareTool::new(e.clone()).def().clone(),
            BrowserNavigateTool::new(e.clone()).def().clone(),
            BrowserClickTool::new(e.clone()).def().clone(),
            BrowserTypeTool::new(e.clone()).def().clone(),
            BrowserDialogTool::new(e.clone()).def().clone(),
            BrowserSetInputFilesTool::new(e.clone()).def().clone(),
            BrowserDownloadTool::new(e.clone()).def().clone(),
            BrowserPointerTool::new(e.clone()).def().clone(),
        ] {
            assert!(def.open_world, "{} can affect open-world state", def.name);
        }
        assert!(BrowserDownloadTool::new(e.clone()).def().destructive);
    }

    // 【補足】register_browser_tools() が 9 ツールすべてを決まった順序で登録することを確認する。
    #[test]
    fn registration_registers_all_browser_tools() {
        let e = engine();
        let mut registry = ToolRegistry::new();
        register_browser_tools(&e, &mut registry);
        let names: Vec<&str> = registry.tool_names().collect();
        assert_eq!(
            names,
            vec![
                "get_browser_state",
                "browser_prepare",
                "browser_navigate",
                "browser_click",
                "browser_type",
                "browser_dialog",
                "browser_set_input_files",
                "browser_download",
                "browser_pointer"
            ]
        );
    }

    // 【補足】一時ファイル（絶対パス）は受け付け、相対パスは拒否することを確認する。
    #[test]
    fn upload_paths_are_absolute_regular_files_and_outputs_need_no_path() {
        let path = std::env::temp_dir().join(format!("cua-upload-{}.txt", uuid::Uuid::new_v4()));
        std::fs::write(&path, b"fixture").unwrap();
        let args = json!({ "files": [path.to_string_lossy()] });
        let validated = validated_upload_paths(&args).unwrap();
        assert_eq!(validated.len(), 1);
        assert!(std::path::Path::new(&validated[0]).is_absolute());
        assert!(validated_upload_paths(&json!({ "files": ["relative.txt"] })).is_err());
        std::fs::remove_file(path).unwrap();
    }

    // 【補足】セッション未指定や "default" ではバインドできない（発行した ID の後片付け先がなくなるため）。
    #[tokio::test]
    async fn bind_requires_an_explicit_session() {
        let e = engine();
        let tool = GetBrowserStateTool::new(e);
        for args in [
            json!({ "pid": 1, "window_id": 7 }),
            json!({ "pid": 1, "window_id": 7, "_session_id": "default" }),
        ] {
            let result = tool.invoke(args).await;
            assert_eq!(result.is_error, Some(true));
        }
    }

    // 【補足】include_screenshot に文字列 "yes" を渡すと型エラーになる（暗黙の型変換をしない）。
    #[tokio::test]
    async fn snapshot_rejects_non_boolean_include_screenshot() {
        let result = GetBrowserStateTool::new(engine())
            .invoke(json!({
                "target_id": "bt-fixture",
                "tab_id": "tab-fixture",
                "session": "browser-run",
                "include_screenshot": "yes"
            }))
            .await;
        assert_eq!(result.is_error, Some(true));
        assert!(matches!(
            &result.content[0],
            Content::Text { text, .. } if text.contains("expected boolean")
        ));
    }

    // 【補足】公開フィールド `session` だけでもセッション検証を通過することを確認する（PID 2 は非ブラウザーなので
    // 結果は route_unavailable の拒否だが、エラーではなく拒否であることがポイント）。
    #[tokio::test]
    async fn public_session_field_is_the_primary_capability_namespace() {
        let tool = GetBrowserStateTool::new(engine());
        let result = tool
            .invoke(json!({ "pid": 2, "window_id": 7, "session": "public-run" }))
            .await;
        assert_eq!(
            structured(&result)["refusal"]["code"],
            "browser_route_unavailable"
        );
        assert_ne!(
            result.is_error,
            Some(true),
            "public session must pass capability-namespace validation"
        );
    }

    // 【補足】ブラウザーでないプロセス（PID 2）は browser_route_unavailable で拒否される。
    #[tokio::test]
    async fn non_browser_pid_refuses_route_unavailable() {
        let tool = GetBrowserStateTool::new(engine());
        let result = tool
            .invoke(json!({ "pid": 2, "window_id": 7, "_session_id": "run-1" }))
            .await;
        assert_eq!(
            structured(&result)["refusal"]["code"],
            "browser_route_unavailable"
        );
    }

    // 【補足】CDP 非対応の Safari 相当（PID 3）は拒否され、detail にエンジン・製品・制約の理由が入る。
    #[tokio::test]
    async fn cdp_less_browser_refuses_route_unavailable() {
        let tool = GetBrowserStateTool::new(engine());
        let result = tool
            .invoke(json!({ "pid": 3, "window_id": 7, "_session_id": "run-1" }))
            .await;
        assert_eq!(
            structured(&result)["refusal"]["code"],
            "browser_route_unavailable"
        );
        assert_eq!(
            structured(&result)["refusal"]["detail"]["engine_family"],
            "webkit"
        );
        assert_eq!(
            structured(&result)["refusal"]["detail"]["product"],
            "safari"
        );
        assert_eq!(
            structured(&result)["refusal"]["detail"]["limitation"],
            "no_attachable_runtime_endpoint"
        );
    }

    // 【補足】Firefox（PID 4）は WebDriver BiDi が必要で起動時に有効化が要る、という理由付きで拒否される。
    #[tokio::test]
    async fn firefox_refusal_names_the_required_protocol_without_probing_the_window() {
        let tool = GetBrowserStateTool::new(engine());
        let result = tool
            .invoke(json!({ "pid": 4, "window_id": 7, "_session_id": "run-1" }))
            .await;
        let refusal = &structured(&result)["refusal"];
        assert_eq!(refusal["code"], "browser_route_unavailable");
        assert_eq!(refusal["detail"]["engine_family"], "gecko");
        assert_eq!(refusal["detail"]["product"], "firefox");
        assert_eq!(refusal["detail"]["required_protocol"], "webdriver_bidi");
        assert_eq!(
            refusal["detail"]["limitation"],
            "remote_agent_requires_launch_time_enablement"
        );
    }

    // 【補足】CDP 対応だがエンドポイントがない場合、get_browser_state は自動準備せず browser_requires_setup を返す。
    #[tokio::test]
    async fn missing_endpoint_refuses_requires_setup_without_preparing() {
        let tool = GetBrowserStateTool::new(engine());
        let result = tool
            .invoke(json!({ "pid": 1, "window_id": 7, "_session_id": "run-1" }))
            .await;
        let s = structured(&result);
        assert_eq!(s["status"], "refused");
        assert_eq!(s["refusal"]["code"], "browser_requires_setup");
    }

    // 【補足】分離プロファイルでの起動要求がトークン不要で処理され、同意エラーにならないことを確認する。
    // 【推測】MockPlatform は分離起動に対応していないため、結果は browser_route_unavailable になる。
    #[tokio::test]
    async fn isolated_prepare_uses_runtime_authorization_without_a_token() {
        let tool = BrowserPrepareTool::new(engine());
        let result = tool
            .invoke(json!({
                "pid": 1,
                "allow_launch": true,
                "profile": { "mode": "isolated_new" },
                "session": "run-1"
            }))
            .await;
        assert_eq!(
            structured(&result)["refusal"]["code"],
            "browser_route_unavailable"
        );
    }

    // 【補足】既存プロファイルへの接続は、起動時の許可がなければ browser_consent_required で拒否される。
    #[tokio::test]
    async fn existing_profile_requires_runtime_authorization() {
        let tool = BrowserPrepareTool::new(engine());
        let result = tool
            .invoke(json!({
                "pid": 1,
                "window_id": 7,
                "strategy": { "kind": "existing_profile" },
                "session": "existing-profile-run"
            }))
            .await;
        let structured = structured(&result);
        assert_eq!(structured["refusal"]["code"], "browser_consent_required");
        assert_eq!(
            structured["refusal"]["detail"]["authorization_required"],
            true
        );
    }

    // 【補足】existing_profile と isolated_new を同時指定しても、プラットフォームの準備処理に進む前に拒否される。
    #[tokio::test]
    async fn existing_strategy_conflicts_fail_before_platform_setup() {
        let tool = BrowserPrepareTool::new(engine());
        let result = tool
            .invoke(json!({
                "pid": 1,
                "window_id": 7,
                "strategy": { "kind": "existing_profile" },
                "profile": { "mode": "isolated_new" },
                "session": "existing-conflict"
            }))
            .await;
        assert_eq!(
            structured(&result)["refusal"]["code"],
            "browser_consent_required"
        );
    }

    // 【補足】未知のターゲット ID への変更操作は、エラーではなく browser_binding_stale の拒否になる
    // （AI が get_browser_state をやり直せば回復できる状況であることを伝えるため）。
    #[tokio::test]
    async fn mutations_on_unknown_targets_refuse_binding_stale() {
        let e = engine();
        for result in [
            BrowserNavigateTool::new(e.clone())
                .invoke(json!({
                    "target_id": "bt999", "tab_id": "tab1",
                    "url": "https://example.test", "_session_id": "run-1"
                    // 【補足】存在しないターゲット bt999 なので、URL は使われる前に拒否される。
                }))
                .await,
            BrowserClickTool::new(e.clone())
                .invoke(json!({
                    "target_id": "bt999", "tab_id": "tab1", "ref": "p1:0",
                    "_session_id": "run-1"
                }))
                .await,
            BrowserTypeTool::new(e)
                .invoke(json!({
                    "target_id": "bt999", "tab_id": "tab1", "text": "hi",
                    "_session_id": "run-1"
                }))
                .await,
        ] {
            assert_eq!(
                structured(&result)["refusal"]["code"],
                "browser_binding_stale",
                "unknown capability must refuse, not error"
            );
        }
    }

    // 【補足】file: URL や未知の input_route は、ターゲットの検証より前に引数エラーになる。
    #[tokio::test]
    async fn mutations_reject_bad_url_and_bad_route_before_binding() {
        let e = engine();
        let nav = BrowserNavigateTool::new(e.clone())
            .invoke(json!({
                "target_id": "bt1", "tab_id": "tab1", "url": "file:///etc/passwd",
                // 【補足】file: スキームはローカルファイル読み取りに悪用されうるため、バインド確認より前にエラーになるべき。
                "_session_id": "run-1"
            }))
            .await;
        assert_eq!(nav.is_error, Some(true));

        let click = BrowserClickTool::new(e)
            .invoke(json!({
                "target_id": "bt1", "tab_id": "tab1", "ref": "p1:0",
                "input_route": "sneaky", "_session_id": "run-1"
            }))
            .await;
        assert_eq!(click.is_error, Some(true));
    }

    // 【補足】heuristic 品質のバインディングをストアに直接作り、browser_type が wrong_target で拒否されることを確認する。
    #[tokio::test]
    async fn heuristic_bindings_refuse_mutation() {
        use crate::browser::types::{BindingQuality, Rect};
        use std::collections::HashMap;

        let e = engine();
        // Seed a heuristic binding directly into the store.
        // 推定に基づくバインディングをストアへ直接設定する。
        let mut tabs = HashMap::new();
        let tab_id = e.store.mint_tab_id();
        tabs.insert(
            tab_id.clone(),
            crate::browser::store::TabRecord {
                tab_id: tab_id.clone(),
                cdp_target_id: "CDPX".into(),
                title: "Mock".into(),
                url: "https://example.test".into(),
                // 【補足】テスト用のダミー URL（.test は実在しない予約ドメイン）。
                active: Some(true),
                generation: 0,
                snapshots: HashMap::new(),
            },
        );
        let target_id = e.store.mint_target(
            "run-1",
            crate::browser::store::TargetRecord {
                target_id: String::new(),
                pid: 1,
                window_id: 7,
                ws_url: "ws://127.0.0.1:9222/devtools/browser/x".into(),
                // 【補足】ダミーの接続先。heuristic なので CDP 接続に進む前に拒否され、実際には接続しない。
                endpoint_owner_pid: 1,
                generation: 0,
                grant_transport_session: None,
                fingerprint: ProcessFingerprint {
                    pid: 1,
                    start_time: Some(1),
                    executable: None,
                },
                native_title: "Mock - Chrome".into(),
                native_bounds: Rect::new(0.0, 0.0, 800.0, 600.0),
                cdp_target_id: "CDPX".into(),
                cdp_window_id: Some(5),
                quality: BindingQuality::Heuristic,
                tabs,
            },
        );

        let result = BrowserTypeTool::new(e)
            .invoke(json!({
                "target_id": target_id, "tab_id": tab_id, "text": "hi",
                "_session_id": "run-1"
            }))
            .await;
        assert_eq!(
            structured(&result)["refusal"]["code"],
            "browser_wrong_target_refused",
            "heuristic bindings are read-only"
        );
    }

    // 【補足】バインド時と現在でプロセスの開始時刻が違う（PID 再利用の疑い）場合、CDP 通信の前に拒否する。
    #[tokio::test]
    async fn stale_fingerprint_refuses_before_any_cdp_traffic() {
        use crate::browser::types::{BindingQuality, Rect};
        use std::collections::HashMap;

        let e = engine();
        let mut tabs = HashMap::new();
        let tab_id = e.store.mint_tab_id();
        tabs.insert(
            tab_id.clone(),
            crate::browser::store::TabRecord {
                tab_id: tab_id.clone(),
                cdp_target_id: "CDPX".into(),
                title: "Mock".into(),
                url: "https://example.test".into(),
                // 【補足】テスト用のダミー URL。
                active: Some(true),
                generation: 0,
                snapshots: HashMap::new(),
            },
        );
        // Bound fingerprint has start_time 999; MockPlatform now reports 1.
        // バインド時に記録した識別情報の start_time は 999 だが、現在 MockPlatform は 1 を返す。
        let target_id = e.store.mint_target(
            "run-1",
            crate::browser::store::TargetRecord {
                target_id: String::new(),
                pid: 1,
                window_id: 7,
                ws_url: "ws://127.0.0.1:9222/devtools/browser/x".into(),
                // 【補足】ダミーの接続先。指紋の不一致で CDP 通信の前に拒否されることを検証する。
                endpoint_owner_pid: 1,
                generation: 0,
                grant_transport_session: None,
                fingerprint: ProcessFingerprint {
                    pid: 1,
                    start_time: Some(999),
                    executable: None,
                },
                native_title: "Mock - Chrome".into(),
                native_bounds: Rect::new(0.0, 0.0, 800.0, 600.0),
                cdp_target_id: "CDPX".into(),
                cdp_window_id: Some(5),
                quality: BindingQuality::Exact,
                tabs,
            },
        );

        let result = BrowserNavigateTool::new(e)
            .invoke(json!({
                "target_id": target_id, "tab_id": tab_id,
                "url": "https://example.test", "_session_id": "run-1"
                // 【補足】指紋（start_time）が変わっているので、ナビゲーションは送られず binding_stale になる想定。
            }))
            .await;
        assert_eq!(
            structured(&result)["refusal"]["code"],
            "browser_binding_stale"
        );
    }

    // 【補足】セッション終了イベント（fire_session_end）でストアからそのセッションのターゲットが消えることを確認する。
    #[tokio::test]
    async fn session_end_hook_drops_the_capability_namespace() {
        use crate::browser::types::{BindingQuality, Rect};
        use std::collections::HashMap;

        let e = engine();
        let sid = "browser-store-cleanup-session-771";
        e.store.mint_target(
            sid,
            crate::browser::store::TargetRecord {
                target_id: String::new(),
                pid: 1,
                window_id: 7,
                ws_url: "ws://127.0.0.1:9222/devtools/browser/x".into(),
                // 【補足】ダミーの接続先。このテストはストアの後片付けだけを確認する。
                endpoint_owner_pid: 1,
                generation: 0,
                grant_transport_session: None,
                fingerprint: ProcessFingerprint {
                    pid: 1,
                    start_time: Some(1),
                    executable: None,
                },
                native_title: "T".into(),
                native_bounds: Rect::new(0.0, 0.0, 1.0, 1.0),
                cdp_target_id: "C".into(),
                cdp_window_id: Some(1),
                quality: BindingQuality::Exact,
                tabs: HashMap::new(),
            },
        );
        assert_eq!(e.store.target_count(sid), 1);
        crate::session::fire_session_end(sid);
        assert_eq!(
            e.store.target_count(sid),
            0,
            "session end must clean the store"
        );
    }
}
