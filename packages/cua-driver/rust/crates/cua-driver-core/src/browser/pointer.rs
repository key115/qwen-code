//! Extended browser pointer actions.
//!
//! This module deliberately shares the exact-or-refused posture of the
//! original browser click tool. Every mutation is serialized by the real CDP
//! tab, then revalidates the native window, endpoint, tab, and (for refs) frame
//! identity before dispatch. It never activates a target or brings a page to
//! the foreground.
//!
//! ブラウザーで使えるポインター操作の拡張。
//!
//! 従来のブラウザーのクリックツールと同様に、対象を厳密に確認できなければ
//! 操作を拒否する。実際の CDP タブ単位で各変更を直列化し、送信前に
//! ネイティブウィンドウ、エンドポイント、タブ、参照を使う場合はフレームの識別情報も
//! 再検証する。対象をアクティブにしたり、ページを最前面に出したりはしない。

// 【補足】このファイルの役割: MCP ツール `browser_pointer` の実装。ホバー・右クリック・ダブルクリック・
// スクロール・ドラッグを、厳密にバインド済みのブラウザータブへ送る（通常のクリックは別ツール）。
// - 登録元: tools.rs の register_browser_tools() が `BrowserPointerTool::new(engine.clone())` を登録する。
// - 処理の流れ（invoke()）:
//   1. 引数を検証（target_id / tab_id / 明示的な session / action 等を parse_request() で解析）。
//   2. engine.lock_mutation() でタブ単位の変更ロックを取り、engine.revalidate_for_mutation() で
//      ウィンドウ・エンドポイント・タブが今も同一であることを再確認する。
//   3. 参照（ref, 例 `p3:12`）が指定されていれば store から要素を解決し、フレームの CDP セッションを得る。
//   4. 入力経路（input_route）に応じて送信する:
//      - trusted（既定）: CDP の `Input.dispatchMouseEvent` で本物に近いマウス入力を送る。
//      - dom_event: ページ内で JavaScript を実行し、PointerEvent/MouseEvent 等を合成して dispatch する。
//   5. 成功時は success_json() の構造化結果、失敗時は BrowserRefusal（refusal.rs）を返す。
// - 「対象を前面に出さない（フォーカスを奪わない）」ことが重要な方針で、ユーザーの作業を邪魔しないための設計。

use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Value};

use crate::protocol::ToolResult;
use crate::tool::{ProtectedResourceOwnership, Tool, ToolDef};
use crate::tool_args::ArgsExt;

use super::cdp_ws::CdpConnection;
use super::engine::{BrowserEngine, ValidatedTab};
use super::platform::BrowserVisualActionKind;
use super::refusal::{BrowserRefusal, BrowserRefusalCode};
use super::required_session_schema;
use super::store::{BrowserActionKind, FrameKind, FrameRef};
use super::tools::{browser_protected_resource_scope, browser_resource_ownership};

// 【補足】ツール引数 `action` の取りうる値。parse() で文字列から変換し、as_str() で結果 JSON 用の文字列に戻す。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PointerAction {
    Hover,
    RightClick,
    DoubleClick,
    Scroll,
    Drag,
}

impl PointerAction {
    fn parse(value: &str) -> Result<Self, String> {
        match value {
            "hover" => Ok(Self::Hover),
            "right_click" => Ok(Self::RightClick),
            "double_click" => Ok(Self::DoubleClick),
            "scroll" => Ok(Self::Scroll),
            "drag" => Ok(Self::Drag),
            _ => Err(format!(
                "action must be hover, right_click, double_click, scroll, or drag, got {value:?}"
            )),
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Hover => "hover",
            Self::RightClick => "right_click",
            Self::DoubleClick => "double_click",
            Self::Scroll => "scroll",
            Self::Drag => "drag",
        }
    }
}

// 【補足】画面上に操作位置を可視化する（engine.visualize_browser_action）ための種類に変換する。
fn visual_kind(action: PointerAction) -> BrowserVisualActionKind {
    match action {
        PointerAction::Hover => BrowserVisualActionKind::Hover,
        PointerAction::RightClick => BrowserVisualActionKind::RightClick,
        PointerAction::DoubleClick => BrowserVisualActionKind::DoubleClick,
        PointerAction::Scroll => BrowserVisualActionKind::Scroll,
        PointerAction::Drag => BrowserVisualActionKind::Drag,
    }
}

// 【補足】意味的な要素参照（semantic ref）が、この操作を許可しているかを判定する。
// scroll だけは Scroll 能力でも Pointer 能力でも可。それ以外（hover/drag 等）は Pointer 能力が必須。
// 例: スクロール専用の領域に対して右クリックを送る、といった宣言外の操作を防ぐ。
fn ref_declares_pointer_action(actions: &[BrowserActionKind], action: PointerAction) -> bool {
    match action {
        PointerAction::Scroll => actions
            .iter()
            .any(|kind| matches!(kind, BrowserActionKind::Scroll | BrowserActionKind::Pointer)),
        _ => actions.contains(&BrowserActionKind::Pointer),
    }
}

// 【補足】入力の送り方。
// - Trusted: CDP Input ドメイン経由。ブラウザーから見て「信頼された（isTrusted=true）」ユーザー入力になる。
// - DomEvent: JavaScript でイベントを合成（isTrusted=false）。サイトによっては無視されるが、
//   バックグラウンドのままでも届けられる。呼び出し側が明示的に選んだときだけ使い、自動フォールバックはしない。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InputRoute {
    Trusted,
    DomEvent,
}

impl InputRoute {
    fn parse(value: &str) -> Result<Self, String> {
        match value {
            "trusted" => Ok(Self::Trusted),
            "dom_event" => Ok(Self::DomEvent),
            _ => Err(format!(
                "input_route must be \"trusted\" or \"dom_event\", got {value:?}"
            )),
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Trusted => "trusted",
            Self::DomEvent => "dom_event",
        }
    }
}

// 【補足】操作位置の指定方法。ページ参照（ref 文字列）か、ビューポート上の CSS ピクセル座標 (x, y) のどちらか。
// Rust の enum はデータを持てる（Java の sealed interface + record に近い）。
#[derive(Debug, Clone, PartialEq)]
enum Location {
    Ref(String),
    Coordinates(f64, f64),
}

// 【補足】parse_request() で検証済みのリクエスト。destination は drag のときだけ Some、
// delta_x / delta_y は scroll のときだけ意味を持つ（それ以外は 0.0）。
#[derive(Debug, Clone, PartialEq)]
struct PointerRequest {
    action: PointerAction,
    route: InputRoute,
    origin: Location,
    destination: Option<Location>,
    delta_x: f64,
    delta_y: f64,
}

// 【補足】セッション ID を取り出す。`session` 引数がなければ `_session_id`（上位層が注入する値）を使う。
// ブラウザーのターゲット ID や ref はセッション単位で発行される権限なので、"default" や空文字は拒否する。
// 戻り値の Err は ToolResult（そのままツール結果として返せるエラー）である点に注意。
fn explicit_session(args: &Value) -> Result<String, ToolResult> {
    let session = args
        .opt_str("session")
        .or_else(|| args.opt_str("_session_id"))
        .unwrap_or_else(|| "default".into());
    if session.is_empty() || session == "default" {
        return Err(ToolResult::error(
            "Browser targets and page refs are session-scoped capabilities - declare an explicit session (start_session) and pass its id on this call.",
        ));
    }
    Ok(session)
}

// 【補足】x/y のような座標ペアを取り出す。両方なし→None、両方あり→Some((x, y))、片方だけ→エラー。
// NaN や無限大は CDP に渡すと不正動作の原因になるため is_finite() で弾く。
fn finite_pair(args: &Value, x_name: &str, y_name: &str) -> Result<Option<(f64, f64)>, String> {
    match (args.opt_f64(x_name), args.opt_f64(y_name)) {
        (None, None) => Ok(None),
        (Some(x), Some(y)) if x.is_finite() && y.is_finite() => Ok(Some((x, y))),
        (Some(_), Some(_)) => Err(format!("{x_name} and {y_name} must be finite numbers")),
        _ => Err(format!("pass both {x_name} and {y_name}, or neither")),
    }
}

// 【補足】「ref」か「座標ペア」のどちらか一方だけを受け付けて Location に変換する。両方指定はエラー、両方なしは None。
// 起点（ref / x / y）と、ドラッグ先（destination_ref / to_x / to_y）の両方でこの関数を使い回す。
fn one_location(
    args: &Value,
    ref_name: &str,
    x_name: &str,
    y_name: &str,
) -> Result<Option<Location>, String> {
    let reference = args.opt_str(ref_name);
    let coords = finite_pair(args, x_name, y_name)?;
    match (reference, coords) {
        (Some(_), Some(_)) => Err(format!(
            "pass either {ref_name} or {x_name}/{y_name}, not both"
        )),
        (Some(reference), None) => Ok(Some(Location::Ref(reference))),
        (None, Some((x, y))) => Ok(Some(Location::Coordinates(x, y))),
        (None, None) => Ok(None),
    }
}

// 【補足】ツール引数 JSON を検証して PointerRequest を作る。検証ルール:
//   1. action は必須。input_route は省略時 "trusted"。
//   2. 起点（ref か x/y）は必須。
//   3. dom_event 経路は ref 必須（JS でイベントを発火する対象要素が必要なため）。
//   4. drag はドラッグ先が必須、drag 以外はドラッグ先を指定してはいけない。
//   5. delta_x / delta_y は scroll 専用で、少なくとも一方が 0 以外の有限値でなければならない。
// Err(String) はユーザー向けエラーメッセージで、invoke() で ToolResult::error に変換される。
fn parse_request(args: &Value) -> Result<PointerRequest, String> {
    let action = PointerAction::parse(
        args.get("action")
            .and_then(Value::as_str)
            .ok_or_else(|| "missing required string field: action".to_owned())?,
    )?;
    let route = InputRoute::parse(
        args.get("input_route")
            .and_then(Value::as_str)
            .unwrap_or("trusted"),
    )?;
    let origin = one_location(args, "ref", "x", "y")?
        .ok_or_else(|| "browser_pointer needs a ref or x/y coordinates".to_owned())?;
    let destination = one_location(args, "destination_ref", "to_x", "to_y")?;

    if route == InputRoute::DomEvent && !matches!(origin, Location::Ref(_)) {
        return Err("input_route=dom_event requires a ref".into());
    }
    if action == PointerAction::Drag && destination.is_none() {
        return Err("action=drag requires destination_ref or to_x/to_y".into());
    }
    if action != PointerAction::Drag && destination.is_some() {
        return Err("destination_ref and to_x/to_y are valid only for action=drag".into());
    }

    let delta_x = args.opt_f64("delta_x").unwrap_or(0.0);
    let delta_y = args.opt_f64("delta_y").unwrap_or(0.0);
    if !delta_x.is_finite() || !delta_y.is_finite() {
        return Err("delta_x and delta_y must be finite numbers".into());
    }
    if action == PointerAction::Scroll && delta_x == 0.0 && delta_y == 0.0 {
        return Err("action=scroll requires a non-zero delta_x or delta_y".into());
    }
    if action != PointerAction::Scroll
        && (args.get("delta_x").is_some() || args.get("delta_y").is_some())
    {
        return Err("delta_x and delta_y are valid only for action=scroll".into());
    }

    Ok(PointerRequest {
        action,
        route,
        origin,
        destination,
        delta_x,
        delta_y,
    })
}

// 【補足】store から解決した ref の情報。
// - external: エージェントが指定した ref 文字列（座標指定のときは空文字）。
// - backend_node_id: CDP 上の DOM ノード ID（DOM.resolveNode 等に渡す）。
// - frame: どのフレーム（メイン / 同一プロセス iframe / OOPIF）に属するかと文書の識別情報。
// - cdp_session: そのフレームに CDP コマンドを送るためのセッション ID。
struct ResolvedRef {
    external: String,
    backend_node_id: i64,
    frame: FrameRef,
    cdp_session: String,
}

// 【補足】2 つの ref が「同じ生きた文書」に属するかを判定する。frame の種類と OOPIF ターゲット ID に加え、
// 文書の識別情報（フレーム ID＋ローダー ID）まで比べるので、同じ iframe でもナビゲーション後なら別扱いになる。
fn same_exact_frame(left: &FrameRef, right: &FrameRef) -> bool {
    left.kind == right.kind
        && left.oopif_target_id == right.oopif_target_id
        && left.identity == right.identity
}

// 【補足】ref が古くなった（ページ側でノードが消えた等）ときの拒否結果を作る小さなヘルパー。
fn stale(message: impl Into<String>) -> ToolResult {
    BrowserRefusal::new(BrowserRefusalCode::BrowserRefStale, message).to_tool_result()
}

// 【補足】backend_node_id から、ページ内 JavaScript で扱えるリモートオブジェクト ID（objectId）を得る。
// dom_event 経路で `Runtime.callFunctionOn` を呼ぶときの `this` として使う。ノードが消えていれば BrowserRefStale。
async fn resolve_object(
    conn: &CdpConnection,
    cdp_session: &str,
    backend_node_id: i64,
) -> Result<String, ToolResult> {
    let resolved = conn
        .call(
            Some(cdp_session),
            "DOM.resolveNode",
            json!({ "backendNodeId": backend_node_id }),
        )
        .await
        .map_err(|_| stale("the ref's node no longer resolves in the live page"))?;
    resolved
        .get("object")
        .and_then(|object| object.get("objectId"))
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| stale("the ref's node has no live object in the page"))
}

// 【補足】ref の要素の中心座標（ビューポート座標）を求める。
//   1. DOM.scrollIntoViewIfNeeded で画面内へスクロール（失敗しても続行するので結果は `let _ =` で捨てる）。
//   2. DOM.getBoxModel でレイアウト上の矩形（4 頂点）を取得する。
//   3. quad_center() で 4 頂点の平均を中心点とする。
async fn point_for_ref(
    conn: &CdpConnection,
    cdp_session: &str,
    backend_node_id: i64,
) -> Result<(f64, f64), ToolResult> {
    let _ = conn
        .call(
            Some(cdp_session),
            "DOM.scrollIntoViewIfNeeded",
            json!({ "backendNodeId": backend_node_id }),
        )
        .await;
    let model = conn
        .call(
            Some(cdp_session),
            "DOM.getBoxModel",
            json!({ "backendNodeId": backend_node_id }),
        )
        .await
        .map_err(|_| stale("the ref's node has no live layout box"))?;
    quad_center(&model).ok_or_else(|| stale("the ref's node returned an unusable layout box"))
}

// 【補足】CDP の BoxModel の `content` は [x1,y1,x2,y2,x3,y3,x4,y4] の 8 要素（四角形の 4 頂点）。
// その平均を中心点として返す。要素数不足や数値でない値があれば None（`?` 演算子で早期 return）。
// `collect::<Option<Vec<_>>>()` は「全要素が Some なら Some(Vec)、1 つでも None なら None」にまとめる Rust の定番表現。
fn quad_center(box_model: &Value) -> Option<(f64, f64)> {
    let quad = box_model.get("model")?.get("content")?.as_array()?;
    if quad.len() < 8 {
        return None;
    }
    let values = quad
        .iter()
        .take(8)
        .map(Value::as_f64)
        .collect::<Option<Vec<_>>>()?;
    Some((
        (values[0] + values[2] + values[4] + values[6]) / 4.0,
        (values[1] + values[3] + values[5] + values[7]) / 4.0,
    ))
}

// 【補足】`browser_pointer` ツール本体。def はツール名・説明・入力スキーマ（JSON Schema）などの定義、
// engine はブラウザー接続・バインディング・ref ストアを管理する共有オブジェクト（engine.rs）。
pub struct BrowserPointerTool {
    def: ToolDef,
    engine: Arc<BrowserEngine>,
}

impl BrowserPointerTool {
    pub fn new(engine: Arc<BrowserEngine>) -> Self {
        Self {
            def: ToolDef {
                name: "browser_pointer".into(),
                description: "Perform hover, right-click, double-click, scroll, or drag in an exactly-bound browser tab. Semantic refs must declare pointer for hover, right-click, double-click, and drag; scroll accepts a scroll or pointer capability. The trusted route uses CDP Input events and refuses if standalone background posture cannot be preserved. The explicit dom_event route requires a page ref and synthesizes full-background DOM events. Never activates or brings a tab to the foreground.".into(),
                input_schema: json!({
                    "type": "object",
                    "properties": {
                        "target_id": { "type": "string", "description": "Opaque target id minted by get_browser_state." },
                        "tab_id": { "type": "string", "description": "Opaque tab id minted by get_browser_state." },
                        "session": required_session_schema(),
                        "action": { "type": "string", "enum": ["hover", "right_click", "double_click", "scroll", "drag"] },
                        "input_route": { "type": "string", "enum": ["trusted", "dom_event"], "default": "trusted" },
                        "ref": { "type": "string", "description": "Origin page ref. Alternative to x/y." },
                        "x": { "type": "number", "description": "Origin viewport x in CSS pixels." },
                        "y": { "type": "number", "description": "Origin viewport y in CSS pixels." },
                        "destination_ref": { "type": "string", "description": "Drag destination page ref in the exact same frame." },
                        "to_x": { "type": "number", "description": "Drag destination viewport x in CSS pixels." },
                        "to_y": { "type": "number", "description": "Drag destination viewport y in CSS pixels." },
                        "delta_x": { "type": "number", "description": "Horizontal scroll delta in CSS pixels." },
                        "delta_y": { "type": "number", "description": "Vertical scroll delta in CSS pixels." }
                    },
                    "required": ["target_id", "tab_id", "session", "action"],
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

    // 【補足】ref 文字列を store で解決し、操作可能かを確認したうえで ResolvedRef を返す。
    //   1. store.resolve_ref(): セッション・ターゲット・タブの名前空間で ref を引く（無効なら拒否）。
    //   2. semantic な ref なら、要求 action を宣言しているか確認（していなければ BrowserActionUnavailable）。
    //   3. engine.frame_session_for_mutation(): フレームの識別情報を再証明し、変更操作用の CDP セッションを得る。
    async fn resolve_ref(
        &self,
        session: &str,
        target_id: &str,
        tab_id: &str,
        validated: &ValidatedTab,
        external: &str,
        action: PointerAction,
    ) -> Result<ResolvedRef, ToolResult> {
        let entry = self
            .engine
            .store
            .resolve_ref(session, target_id, tab_id, external)
            .map_err(|refusal| refusal.to_tool_result())?;
        let declared = ref_declares_pointer_action(&entry.actions, action);
        if entry.semantic && !declared {
            let required = if action == PointerAction::Scroll {
                "scroll or pointer"
            } else {
                "pointer"
            };
            return Err(BrowserRefusal::new(
                BrowserRefusalCode::BrowserActionUnavailable,
                format!("semantic ref {external} does not declare the {required} action"),
            )
            .to_tool_result());
        }
        let cdp_session = self
            .engine
            .frame_session_for_mutation(session, target_id, tab_id, validated, &entry.frame)
            .await
            .map_err(|refusal| refusal.to_tool_result())?;
        Ok(ResolvedRef {
            external: external.to_owned(),
            backend_node_id: entry.backend_node_id,
            frame: entry.frame,
            cdp_session,
        })
    }

    // 【補足】trusted 経路がバックグラウンドのまま実行できないプラットフォーム制約があるかを確認する。
    // 対象が独立ウィンドウ（cdp_window_id あり）で、プラットフォームアダプターが制約を報告した場合は、
    // 前面化してまで送ることはせず、dom_event 経路の利用を案内する拒否を返す（detail に代替手段を記載）。
    // 制約がなければ None（＝続行してよい）。
    fn trusted_background_refusal(&self, validated: &ValidatedTab) -> Option<ToolResult> {
        if validated.record.cdp_window_id.is_some() {
            if let Some(limitation) = self
                .engine
                .platform
                .standalone_trusted_input_background_limitation()
            {
                return Some(
                    BrowserRefusal::new(
                        BrowserRefusalCode::BrowserInputTrustUnavailable,
                        format!(
                            "{limitation}; use input_route=\"dom_event\" with refs to explicitly request synthetic full-background pointer delivery"
                        ),
                    )
                    .with_detail(json!({
                        "requested_route": "trusted",
                        "limitation": limitation,
                        "alternative_route": "dom_event",
                        "alternative_requires_ref": true,
                        "trusted_delivery_attempted": false,
                    }))
                    .to_tool_result(),
                );
            }
        }
        None
    }

    // 【補足】dom_event 経路: ページ内で JavaScript 関数を実行してイベントを合成する。
    //   1. 起点要素の objectId を取得し、可能なら位置を可視化する（可視化の失敗は無視）。
    //   2. action ごとに、発火するイベント列を記述した JS 関数文字列と引数を選ぶ。
    //      例: right_click は pointerdown → mousedown → mouseup → pointerup → contextmenu の順。
    //      scroll は wheel イベント後、最も近いスクロール可能な祖先を実際に scrollBy し、動いたかを返す。
    //      drag は DragEvent 列（dragstart → dragenter → dragover → drop → dragend）を同一文書内で送る。
    //   3. `Runtime.callFunctionOn` で起点要素を `this` として実行する。
    //   4. 結果判定: ページ側例外があれば BrowserActionUnavailable。scroll/drag で JS が false を返した場合は
    //      「届いたことを証明できない」として拒否する（成功を装わない）。
    async fn dom_event(
        &self,
        session: &str,
        request: &PointerRequest,
        validated: &ValidatedTab,
        origin: &ResolvedRef,
        destination: Option<&ResolvedRef>,
    ) -> ToolResult {
        let conn = &validated.conn;
        let object_id =
            match resolve_object(conn, &origin.cdp_session, origin.backend_node_id).await {
                Ok(id) => id,
                Err(result) => return result,
            };

        if let Ok((x, y)) = point_for_ref(conn, &origin.cdp_session, origin.backend_node_id).await {
            self.engine
                .visualize_browser_action(
                    session,
                    validated,
                    &origin.cdp_session,
                    x,
                    y,
                    visual_kind(request.action),
                )
                .await;
        }

        let (function, arguments) = match request.action {
            PointerAction::Hover => (
                "function() { const o={bubbles:true,composed:true,view:this.ownerDocument.defaultView}; this.dispatchEvent(new PointerEvent('pointerover',o)); this.dispatchEvent(new PointerEvent('pointerenter',{...o,bubbles:false})); this.dispatchEvent(new MouseEvent('mouseover',o)); this.dispatchEvent(new MouseEvent('mouseenter',{...o,bubbles:false})); return true; }",
                json!([]),
            ),
            PointerAction::RightClick => (
                "function() { const o={bubbles:true,cancelable:true,composed:true,button:2,buttons:2,view:this.ownerDocument.defaultView}; this.dispatchEvent(new PointerEvent('pointerdown',o)); this.dispatchEvent(new MouseEvent('mousedown',o)); this.dispatchEvent(new MouseEvent('mouseup',{...o,buttons:0})); this.dispatchEvent(new PointerEvent('pointerup',{...o,buttons:0})); this.dispatchEvent(new MouseEvent('contextmenu',{...o,buttons:0})); return true; }",
                json!([]),
            ),
            PointerAction::DoubleClick => (
                "function() { const o={bubbles:true,cancelable:true,composed:true,button:0,view:this.ownerDocument.defaultView}; for (let detail=1; detail<=2; detail++) { this.dispatchEvent(new PointerEvent('pointerdown',{...o,buttons:1,detail})); this.dispatchEvent(new MouseEvent('mousedown',{...o,buttons:1,detail})); this.dispatchEvent(new MouseEvent('mouseup',{...o,buttons:0,detail})); this.dispatchEvent(new PointerEvent('pointerup',{...o,buttons:0,detail})); this.dispatchEvent(new MouseEvent('click',{...o,buttons:0,detail})); } this.dispatchEvent(new MouseEvent('dblclick',{...o,buttons:0,detail:2})); return true; }",
                json!([]),
            ),
            PointerAction::Scroll => (
                "function(dx,dy) { const o={deltaX:dx,deltaY:dy,bubbles:true,cancelable:true,composed:true,view:this.ownerDocument.defaultView}; this.dispatchEvent(new WheelEvent('wheel',o)); let n=this; while (n && n !== this.ownerDocument.documentElement) { const s=this.ownerDocument.defaultView.getComputedStyle(n); if (/(auto|scroll)/.test(s.overflow+s.overflowX+s.overflowY)) break; n=n.parentElement; } const target=n || this.ownerDocument.scrollingElement || this.ownerDocument.documentElement; const beforeX=target.scrollLeft; const beforeY=target.scrollTop; target.scrollBy(dx,dy); const changed=target.scrollLeft !== beforeX || target.scrollTop !== beforeY; if (changed) target.dispatchEvent(new Event('scroll')); return changed; }",
                json!([{ "value": request.delta_x }, { "value": request.delta_y }]),
            ),
            PointerAction::Drag => {
                let destination_argument = if let Some(destination) = destination {
                    let object_id = match resolve_object(
                        conn,
                        &destination.cdp_session,
                        destination.backend_node_id,
                    )
                    .await
                    {
                        Ok(id) => id,
                        Err(result) => return result,
                    };
                    json!([{ "objectId": object_id }, { "value": Value::Null }, { "value": Value::Null }])
                } else if let Some(Location::Coordinates(x, y)) = &request.destination {
                    if origin.frame.kind != FrameKind::Main {
                        return BrowserRefusal::new(
                            BrowserRefusalCode::BrowserWrongTargetRefused,
                            "coordinate drag destinations are only provably in the same frame for a main-frame origin; use destination_ref for iframe or OOPIF drag",
                        )
                        .to_tool_result();
                    }
                    json!([{ "value": Value::Null }, { "value": x }, { "value": y }])
                } else {
                    unreachable!("drag destination validated")
                };
                (
                    "function(destination,x,y) { const doc=this.ownerDocument; const dest=destination || doc.elementFromPoint(x,y); if (!dest || dest.ownerDocument !== doc) return false; let data=null; try { data=new DataTransfer(); } catch (_) {} const common={bubbles:true,cancelable:true,composed:true}; this.dispatchEvent(new PointerEvent('pointerdown',{...common,button:0,buttons:1})); this.dispatchEvent(new MouseEvent('mousedown',{...common,button:0,buttons:1})); this.dispatchEvent(new DragEvent('dragstart',{...common,dataTransfer:data})); dest.dispatchEvent(new DragEvent('dragenter',{...common,dataTransfer:data})); dest.dispatchEvent(new DragEvent('dragover',{...common,dataTransfer:data})); dest.dispatchEvent(new DragEvent('drop',{...common,dataTransfer:data})); this.dispatchEvent(new DragEvent('dragend',{...common,dataTransfer:data})); dest.dispatchEvent(new MouseEvent('mouseup',{...common,button:0,buttons:0})); dest.dispatchEvent(new PointerEvent('pointerup',{...common,button:0,buttons:0})); return true; }",
                    destination_argument,
                )
            }
        };

        // 【補足】`returnByValue: true` で JS の戻り値（true/false）を JSON として受け取る。
        // 下の match のガード条件: 例外がなく、かつ（scroll/drag 以外、または戻り値が false でない）なら成功。
        match conn
            .call(
                Some(&origin.cdp_session),
                "Runtime.callFunctionOn",
                json!({
                    "objectId": object_id,
                    "functionDeclaration": function,
                    "arguments": arguments,
                    "returnByValue": true,
                }),
            )
            .await
        {
            Ok(value)
                if value.get("exceptionDetails").is_none()
                    && (!matches!(request.action, PointerAction::Scroll | PointerAction::Drag)
                        || value.pointer("/result/value").and_then(Value::as_bool)
                            != Some(false)) =>
            {
                ToolResult::text(format!(
                    "dispatched synthetic {} in {}",
                    request.action.as_str(),
                    validated.tab.tab_id
                ))
                .with_structured(self.success_json(
                    request,
                    validated,
                    origin,
                    destination,
                    None,
                    None,
                ))
            }
            Ok(value) if value.get("exceptionDetails").is_some() => BrowserRefusal::new(
                BrowserRefusalCode::BrowserActionUnavailable,
                format!(
                    "synthetic {} raised a page-side exception and delivery was not proven",
                    request.action.as_str()
                ),
            )
            .to_tool_result(),
            Ok(_) if request.action == PointerAction::Drag => BrowserRefusal::new(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                "the drag destination did not resolve in the origin ref's exact document",
            )
            .to_tool_result(),
            Ok(_) => BrowserRefusal::new(
                BrowserRefusalCode::BrowserActionUnavailable,
                "the synthetic scroll target did not move, so delivery was not proven",
            )
            .to_tool_result(),
            Err(error) => ToolResult::error(format!(
                "synthetic {} failed: {error}",
                request.action.as_str()
            )),
        }
    }

    // 【補足】成功時の structuredContent を組み立てる。値のない項目は JSON の null になる。
    // `cond.then_some(v)` は「cond が true なら Some(v)、false なら None」（scroll 以外では delta を null にする）。
    fn success_json(
        &self,
        request: &PointerRequest,
        validated: &ValidatedTab,
        origin: &ResolvedRef,
        destination: Option<&ResolvedRef>,
        origin_point: Option<(f64, f64)>,
        destination_point: Option<(f64, f64)>,
    ) -> Value {
        let external_ref = (!origin.external.is_empty()).then_some(origin.external.as_str());
        json!({
            "status": "ok",
            "action": request.action.as_str(),
            "route": request.route.as_str(),
            "target_id": validated.record.target_id,
            "tab_id": validated.tab.tab_id,
            "ref": external_ref,
            "frame": origin.frame.kind.as_str(),
            "destination_ref": destination.map(|value| value.external.as_str()),
            "x": origin_point.map(|point| point.0),
            "y": origin_point.map(|point| point.1),
            "to_x": destination_point.map(|point| point.0),
            "to_y": destination_point.map(|point| point.1),
            "delta_x": (request.action == PointerAction::Scroll).then_some(request.delta_x),
            "delta_y": (request.action == PointerAction::Scroll).then_some(request.delta_y),
        })
    }

    // 【補足】trusted 経路: CDP の Input ドメインで本物に近いマウス入力を送る。
    //   1. 起点・ドラッグ先の座標を決める（ref なら point_for_ref で要素中心を計算）。
    //   2. 操作位置を可視化する。
    //   3. `Emulation.setFocusEmulationEnabled(true)` で、タブを前面化せずに「フォーカスがある」状態を擬似的に作る
    //      （バックグラウンドタブでも hover 等が正しく処理されるようにするため）。25ms 待って反映させる。
    //   4. dispatch_trusted() で入力を送り、成否にかかわらずフォーカスエミュレーションを解除する。
    //   5. 送信失敗なら拒否（合成イベントへの自動フォールバックはしない）。解除失敗なら
    //      「届いたか不明・自動再試行不可」として拒否する（二重送信を避けるため）。
    async fn trusted(
        &self,
        session: &str,
        request: &PointerRequest,
        validated: &ValidatedTab,
        origin_ref: Option<&ResolvedRef>,
        destination_ref: Option<&ResolvedRef>,
    ) -> ToolResult {
        let conn = &validated.conn;
        let cdp_session = origin_ref
            .map(|reference| reference.cdp_session.as_str())
            .unwrap_or(validated.cdp_session.as_str());
        let origin = match (&request.origin, origin_ref) {
            (Location::Coordinates(x, y), None) => (*x, *y),
            (Location::Ref(_), Some(reference)) => {
                match point_for_ref(conn, &reference.cdp_session, reference.backend_node_id).await {
                    Ok(point) => point,
                    Err(result) => return result,
                }
            }
            _ => unreachable!("origin resolution matches request"),
        };
        let destination = match (&request.destination, destination_ref) {
            (Some(Location::Coordinates(x, y)), None) => Some((*x, *y)),
            (Some(Location::Ref(_)), Some(reference)) => {
                match point_for_ref(conn, &reference.cdp_session, reference.backend_node_id).await {
                    Ok(point) => Some(point),
                    Err(result) => return result,
                }
            }
            (None, None) => None,
            _ => unreachable!("destination resolution matches request"),
        };

        self.engine
            .visualize_browser_action(
                session,
                validated,
                cdp_session,
                origin.0,
                origin.1,
                visual_kind(request.action),
            )
            .await;

        if let Err(error) = conn
            .call(
                Some(cdp_session),
                "Emulation.setFocusEmulationEnabled",
                json!({ "enabled": true }),
            )
            .await
        {
            return BrowserRefusal::new(
                BrowserRefusalCode::BrowserInputTrustUnavailable,
                format!("the target tab could not enter CDP focus emulation: {error}"),
            )
            .to_tool_result();
        }
        tokio::time::sleep(Duration::from_millis(25)).await;

        let delivery = self
            .dispatch_trusted(conn, cdp_session, request, origin, destination)
            .await;
        let cleanup = conn
            .call(
                Some(cdp_session),
                "Emulation.setFocusEmulationEnabled",
                json!({ "enabled": false }),
            )
            .await;
        if let Err(error) = delivery {
            return BrowserRefusal::new(
                BrowserRefusalCode::BrowserInputTrustUnavailable,
                format!(
                    "trusted {} failed ({error}); no synthetic fallback was attempted",
                    request.action.as_str()
                ),
            )
            .to_tool_result();
        }
        if let Err(error) = cleanup {
            return BrowserRefusal::new(
                BrowserRefusalCode::BrowserInputTrustUnavailable,
                format!(
                    "trusted {} was acknowledged but focus emulation could not be restored ({error}); delivery is unknown and must not be retried automatically",
                    request.action.as_str()
                ),
            )
            .with_detail(json!({ "delivery": "unknown", "retryable": false }))
            .to_tool_result();
        }

        let synthetic_origin = ResolvedRef {
            external: match &request.origin {
                Location::Ref(reference) => reference.clone(),
                Location::Coordinates(_, _) => String::new(),
            },
            backend_node_id: origin_ref.map_or(0, |reference| reference.backend_node_id),
            frame: origin_ref
                .map(|reference| reference.frame.clone())
                .unwrap_or_else(FrameRef::main_unproven),
            cdp_session: cdp_session.to_owned(),
        };
        ToolResult::text(format!(
            "dispatched trusted {} in {}",
            request.action.as_str(),
            validated.tab.tab_id
        ))
        .with_structured(self.success_json(
            request,
            validated,
            &synthetic_origin,
            destination_ref,
            Some(origin),
            destination,
        ))
    }

    // 【補足】action ごとに `Input.dispatchMouseEvent` の列を送る。
    // - hover: mouseMoved 1 回。right_click: 右ボタンの押下→解放。double_click: clickCount 1 と 2 で押下→解放を 2 回。
    // - scroll: mouseWheel 1 回。drag: 起点へ移動→押下→8 段階で線形補間しながら移動→ドラッグ先で解放。
    //   途中の mouseMoved を刻むのは、ページ側の dragover/mousemove ハンドラーが移動を検知できるようにするため。
    // 途中で 1 つでも失敗すれば `?` で即座に Err を返す。
    async fn dispatch_trusted(
        &self,
        conn: &CdpConnection,
        cdp_session: &str,
        request: &PointerRequest,
        origin: (f64, f64),
        destination: Option<(f64, f64)>,
    ) -> anyhow::Result<()> {
        let call = |params: Value| conn.call(Some(cdp_session), "Input.dispatchMouseEvent", params);
        match request.action {
            PointerAction::Hover => {
                call(
                    json!({ "type": "mouseMoved", "x": origin.0, "y": origin.1, "button": "none" }),
                )
                .await?;
            }
            PointerAction::RightClick => {
                for kind in ["mousePressed", "mouseReleased"] {
                    call(json!({ "type": kind, "x": origin.0, "y": origin.1, "button": "right", "clickCount": 1 })).await?;
                }
            }
            PointerAction::DoubleClick => {
                for click_count in [1, 2] {
                    for kind in ["mousePressed", "mouseReleased"] {
                        call(json!({ "type": kind, "x": origin.0, "y": origin.1, "button": "left", "clickCount": click_count })).await?;
                    }
                }
            }
            PointerAction::Scroll => {
                call(json!({ "type": "mouseWheel", "x": origin.0, "y": origin.1, "deltaX": request.delta_x, "deltaY": request.delta_y })).await?;
            }
            PointerAction::Drag => {
                let destination = destination.expect("drag destination validated");
                call(
                    json!({ "type": "mouseMoved", "x": origin.0, "y": origin.1, "button": "none" }),
                )
                .await?;
                call(json!({ "type": "mousePressed", "x": origin.0, "y": origin.1, "button": "left", "buttons": 1, "clickCount": 1 })).await?;
                for step in 1..=8 {
                    let progress = f64::from(step) / 8.0;
                    let x = origin.0 + (destination.0 - origin.0) * progress;
                    let y = origin.1 + (destination.1 - origin.1) * progress;
                    call(json!({ "type": "mouseMoved", "x": x, "y": y, "button": "left", "buttons": 1 })).await?;
                }
                call(json!({ "type": "mouseReleased", "x": destination.0, "y": destination.1, "button": "left", "buttons": 0, "clickCount": 1 })).await?;
            }
        }
        Ok(())
    }
}

// 【補足】共通の Tool トレイト（Java のインターフェースに相当、crate::tool）の実装。
// `#[async_trait]` はトレイトに async メソッドを書けるようにするマクロ。
#[async_trait]
impl Tool for BrowserPointerTool {
    fn def(&self) -> &ToolDef {
        &self.def
    }

    // 【補足】保護リソース（ユーザーのブラウザー等）の所有判定と範囲。"browser_bound_input" アダプター経由の
    // 呼び出しのときだけ、tools.rs の共通関数でバインド済みブラウザーの所有者（UserOwned / DriverOwned）と
    // スコープを返す。それ以外は安全側に倒して UserOwned（ユーザー所有）とする。
    // 【推測】保護リソースへのアクセス可否を判定する上位レイヤー（crate::tool 周辺）が参照する。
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
            browser_protected_resource_scope(&self.engine, args, "browser_pointer").await
        } else {
            Ok(None)
        }
    }

    // 【補足】ツールの入口。ファイル冒頭の「処理の流れ」を参照。
    // `_mutation` はロックのガードで、関数を抜けるまで保持される（変数名に `_` を付けても `let _ =` と違い即時 drop されない）。
    async fn invoke(&self, args: Value) -> ToolResult {
        let target_id = match args.require_str("target_id") {
            Ok(value) => value,
            Err(error) => return error,
        };
        let tab_id = match args.require_str("tab_id") {
            Ok(value) => value,
            Err(error) => return error,
        };
        let session = match explicit_session(&args) {
            Ok(value) => value,
            Err(error) => return error,
        };
        let request = match parse_request(&args) {
            Ok(value) => value,
            Err(error) => return ToolResult::error(error),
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
            Ok(value) => value,
            Err(refusal) => return refusal.to_tool_result(),
        };
        if request.route == InputRoute::Trusted {
            if let Some(refusal) = self.trusted_background_refusal(&validated) {
                return refusal;
            }
        }

        let origin_ref = match &request.origin {
            Location::Ref(external) => match self
                .resolve_ref(
                    &session,
                    &target_id,
                    &tab_id,
                    &validated,
                    external,
                    request.action,
                )
                .await
            {
                Ok(reference) => Some(reference),
                Err(result) => return result,
            },
            Location::Coordinates(_, _) => None,
        };
        let destination_ref = match &request.destination {
            Some(Location::Ref(external)) => match self
                .resolve_ref(
                    &session,
                    &target_id,
                    &tab_id,
                    &validated,
                    external,
                    request.action,
                )
                .await
            {
                Ok(reference) => Some(reference),
                Err(result) => return result,
            },
            _ => None,
        };

        // 【補足】ドラッグの起点と終点が同じ文書にあることを証明できない組み合わせを拒否する:
        //   - ref 同士: 同じフレーム（識別情報まで一致）かつ同じ CDP セッションであること。
        //   - 座標起点＋ref 終点: 起点がどのフレームか証明できないので拒否。
        //   - iframe 内の ref 起点＋座標終点: 座標がどのフレームに当たるか証明できないので拒否（メインフレームなら可）。
        if let (Some(origin), Some(destination)) = (&origin_ref, &destination_ref) {
            if !same_exact_frame(&origin.frame, &destination.frame)
                || origin.cdp_session != destination.cdp_session
            {
                return BrowserRefusal::new(
                    BrowserRefusalCode::BrowserWrongTargetRefused,
                    "drag origin and destination refs must belong to the exact same live frame",
                )
                .to_tool_result();
            }
        }
        if request.action == PointerAction::Drag
            && origin_ref.is_none()
            && destination_ref.is_some()
        {
            return BrowserRefusal::new(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                "a coordinate drag origin cannot prove it shares a frame with destination_ref; use two refs or two coordinate pairs",
            )
            .to_tool_result();
        }
        if request.action == PointerAction::Drag
            && matches!(&request.destination, Some(Location::Coordinates(_, _)))
            && origin_ref
                .as_ref()
                .is_some_and(|reference| reference.frame.kind != FrameKind::Main)
        {
            return BrowserRefusal::new(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                "a viewport-coordinate drag destination is only in the same provable frame as a main-frame ref; use destination_ref for iframe or OOPIF drag",
            )
            .to_tool_result();
        }

        match request.route {
            InputRoute::DomEvent => {
                self.dom_event(
                    &session,
                    &request,
                    &validated,
                    origin_ref.as_ref().expect("dom route requires ref"),
                    destination_ref.as_ref(),
                )
                .await
            }
            InputRoute::Trusted => {
                self.trusted(
                    &session,
                    &request,
                    &validated,
                    origin_ref.as_ref(),
                    destination_ref.as_ref(),
                )
                .await
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】以下は parse_request() などの純粋関数の単体テスト（CDP 接続不要）。
    // hover/right_click/double_click が座標起点で解析でき、input_route の既定値が trusted であることを確認する。
    #[test]
    fn parses_every_action_and_coordinate_origin() {
        for action in ["hover", "right_click", "double_click"] {
            let parsed = parse_request(&json!({
                "action": action,
                "x": 12.5,
                "y": 8,
            }))
            .unwrap();
            assert_eq!(parsed.origin, Location::Coordinates(12.5, 8.0));
            assert_eq!(parsed.route, InputRoute::Trusted);
        }
    }

    // 【補足】dom_event 経路で座標だけを指定するとエラーになること（JS の発火対象要素が必要なため）を確認する。
    #[test]
    fn dom_event_requires_a_ref() {
        let error = parse_request(&json!({
            "action": "hover",
            "input_route": "dom_event",
            "x": 1,
            "y": 2,
        }))
        .unwrap_err();
        assert!(error.contains("requires a ref"), "{error}");
    }

    // 【補足】drag はドラッグ先が必須で、destination_ref と to_x/to_y の両方指定は不可であることを確認する。
    #[test]
    fn drag_requires_exactly_one_destination_shape() {
        assert!(parse_request(&json!({ "action": "drag", "ref": "p1:0" }))
            .unwrap_err()
            .contains("requires destination"));
        assert!(parse_request(&json!({
            "action": "drag",
            "ref": "p1:0",
            "destination_ref": "p1:1",
            "to_x": 3,
            "to_y": 4,
        }))
        .unwrap_err()
        .contains("not both"));
    }

    // 【補足】scroll は delta が 0 だとエラー、delta_y を与えれば正しく解析されることを確認する。
    #[test]
    fn scroll_requires_a_nonzero_finite_delta() {
        assert!(parse_request(&json!({ "action": "scroll", "ref": "p1:0" }))
            .unwrap_err()
            .contains("non-zero"));
        let parsed = parse_request(&json!({
            "action": "scroll",
            "ref": "p1:0",
            "delta_y": 240,
        }))
        .unwrap();
        assert_eq!(parsed.delta_y, 240.0);
    }

    // 【補足】Scroll 能力しか持たない ref では hover/右クリック等を許可せず、Pointer 能力なら scroll も含め許可することを確認する。
    // 能力宣言の範囲を超えた操作を防ぐ安全性のテスト。
    #[test]
    fn scroll_capability_does_not_authorize_other_pointer_actions() {
        let scroll_only = [BrowserActionKind::Scroll];
        assert!(ref_declares_pointer_action(
            &scroll_only,
            PointerAction::Scroll
        ));
        for action in [
            PointerAction::Hover,
            PointerAction::RightClick,
            PointerAction::DoubleClick,
            PointerAction::Drag,
        ] {
            assert!(!ref_declares_pointer_action(&scroll_only, action));
        }

        let pointer = [BrowserActionKind::Pointer];
        assert!(ref_declares_pointer_action(&pointer, PointerAction::Scroll));
        assert!(ref_declares_pointer_action(
            &pointer,
            PointerAction::RightClick
        ));
    }

    // 【補足】正しい 8 要素の矩形なら中心 (5,10) を返し、要素不足なら None を返すことを確認する。
    #[test]
    fn quad_center_rejects_malformed_models() {
        assert_eq!(
            quad_center(&json!({ "model": { "content": [0, 0, 10, 0, 10, 20, 0, 20] } })),
            Some((5.0, 10.0))
        );
        assert_eq!(
            quad_center(&json!({ "model": { "content": [0, 0] } })),
            None
        );
    }

    // 【補足】同じメインフレームでも、ローダー ID（＝ナビゲーション後の別文書）が異なれば別フレームと判定されることを確認する。
    // ナビゲーション前に取得した ref で、新しいページへドラッグしてしまう誤操作を防ぐため。
    #[test]
    fn exact_frame_comparison_includes_document_identity() {
        let first = FrameRef::main_unproven();
        let second = FrameRef::main_unproven();
        assert!(same_exact_frame(&first, &second));

        let navigated = FrameRef {
            kind: FrameKind::Main,
            oopif_target_id: None,
            identity: Some(super::super::store::FrameIdentity {
                frame_id: "main".into(),
                loader_id: "new-loader".into(),
            }),
        };
        assert!(!same_exact_frame(&first, &navigated));
    }
}
